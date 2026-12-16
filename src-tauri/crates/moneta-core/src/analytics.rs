//! Аналитика: итоги периода, доли категорий, динамика по дням, сравнение
//! с предыдущим аналогичным периодом. Все цифры считаются в SQL из базы,
//! прототипные значения не используются.

use rusqlite::{params, Connection};
use serde::Serialize;

use crate::error::{MonetaError, MonetaResult};
use crate::validation;

/// Итоги за период.
#[derive(Debug, Serialize)]
pub struct PeriodTotals {
    pub income_minor: i64,
    pub expense_minor: i64,
    /// income - expense.
    pub net_minor: i64,
    pub income_rubles: f64,
    pub expense_rubles: f64,
    pub net_rubles: f64,
}

/// Доля категории в расходах (или доходах) периода.
#[derive(Debug, Serialize)]
pub struct CategoryShare {
    pub category_id: i64,
    pub name: String,
    pub icon: String,
    pub color: String,
    pub amount_minor: i64,
    pub amount_rubles: f64,
    /// Целые проценты от 0 до 100 (по расходам прототип округлял так же).
    pub percent: i64,
}

/// Одна точка динамики (день/неделя/месяц в зависимости от группировки).
#[derive(Debug, Serialize)]
pub struct TrendPoint {
    /// Метка точки (YYYY-MM-DD либо YYYY-MM).
    pub bucket: String,
    pub income_minor: i64,
    pub expense_minor: i64,
}

/// Сравнение текущего периода с предыдущим аналогичным.
#[derive(Debug, Serialize)]
pub struct PeriodComparison {
    pub current_expense_minor: i64,
    pub previous_expense_minor: i64,
    /// Процент изменения расходов: положительный — расходы выросли.
    pub expense_change_percent: Option<f64>,
    pub current_income_minor: i64,
    pub previous_income_minor: i64,
    pub income_change_percent: Option<f64>,
    /// Границы предыдущего периода (для подписей в интерфейсе).
    pub previous_date_from: String,
    pub previous_date_to: String,
}

/// Способ группировки динамики.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Grouping {
    Day,
    Week,
    Month,
}

/// Итоги доходов/расходов/разницы за период `[from, to]`.
pub fn totals(conn: &Connection, from: &str, to: &str) -> MonetaResult<PeriodTotals> {
    validation::validate_date(from)?;
    validation::validate_date(to)?;
    let (income, expense) = conn.query_row(
        "SELECT \
            COALESCE(SUM(CASE WHEN type='income' THEN amount_minor ELSE 0 END), 0), \
            COALESCE(SUM(CASE WHEN type='expense' THEN amount_minor ELSE 0 END), 0) \
         FROM transactions WHERE transaction_date BETWEEN ?1 AND ?2",
        params![from, to],
        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
    )?;
    Ok(totals_of(income, expense))
}

fn totals_of(income: i64, expense: i64) -> PeriodTotals {
    PeriodTotals {
        income_minor: income,
        expense_minor: expense,
        net_minor: income - expense,
        income_rubles: income as f64 / 100.0,
        expense_rubles: expense as f64 / 100.0,
        net_rubles: (income - expense) as f64 / 100.0,
    }
}

/// Суммы и доли по категориям за период.
///
/// `tx_type` выбирает, что раскладываем: expense для расходов, income для доходов.
pub fn category_shares(
    conn: &Connection,
    from: &str,
    to: &str,
    tx_type: &str,
) -> MonetaResult<Vec<CategoryShare>> {
    validation::validate_date(from)?;
    validation::validate_date(to)?;
    validation::validate_type(tx_type)?;
    let total: i64 = conn.query_row(
        "SELECT COALESCE(SUM(amount_minor), 0) FROM transactions \
         WHERE type = ?1 AND transaction_date BETWEEN ?2 AND ?3",
        params![tx_type, from, to],
        |r| r.get(0),
    )?;

    let mut stmt = conn.prepare(
        "SELECT c.id, c.name, c.icon, c.color, SUM(t.amount_minor) AS sum_minor \
         FROM transactions t JOIN categories c ON c.id = t.category_id \
         WHERE t.type = ?1 AND t.transaction_date BETWEEN ?2 AND ?3 \
         GROUP BY c.id ORDER BY sum_minor DESC",
    )?;
    let rows = stmt.query_map(params![tx_type, from, to], |row| {
        let amount_minor: i64 = row.get(4)?;
        Ok(CategoryShare {
            category_id: row.get(0)?,
            name: row.get(1)?,
            icon: row.get(2)?,
            color: row.get(3)?,
            amount_minor,
            amount_rubles: amount_minor as f64 / 100.0,
            percent: if total > 0 {
                ((amount_minor as f64 / total as f64) * 100.0).round() as i64
            } else {
                0
            },
        })
    })?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

/// Динамика доходов и расходов по дням/неделям/месяцам за период.
///
/// Неделя начинается с понедельника. Дни и месяцы без операций заполняются
/// нулями, чтобы график не «сливал» соседние точки: пустая неделя занимает
/// своё место на оси, а не исчезает. Если операций за период нет вовсе,
/// возвращается пустой список (интерфейс показывает заглушку).
pub fn trend(
    conn: &Connection,
    from: &str,
    to: &str,
    grouping: Grouping,
) -> MonetaResult<Vec<TrendPoint>> {
    validation::validate_date(from)?;
    validation::validate_date(to)?;

    let (expr, _bucket_is_month) = match grouping {
        Grouping::Day => ("t.transaction_date", false),
        // ISO-неделя: strftime('%G-W%V') даёт год недели и номер недели.
        Grouping::Week => ("strftime('%G-W%V', t.transaction_date)", false),
        Grouping::Month => ("strftime('%Y-%m', t.transaction_date)", true),
    };
    let sql = format!(
        "SELECT {expr} AS bucket, \
            COALESCE(SUM(CASE WHEN t.type='income' THEN t.amount_minor ELSE 0 END), 0), \
            COALESCE(SUM(CASE WHEN t.type='expense' THEN t.amount_minor ELSE 0 END), 0) \
         FROM transactions t \
         WHERE t.transaction_date BETWEEN ?1 AND ?2 \
         GROUP BY bucket ORDER BY bucket",
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![from, to], |row| {
        Ok(TrendPoint {
            bucket: row.get(0)?,
            income_minor: row.get(1)?,
            expense_minor: row.get(2)?,
        })
    })?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    if items.is_empty() {
        return Ok(items);
    }
    match grouping {
        Grouping::Day => fill_days(items, from, to),
        Grouping::Month => fill_months(items, from, to),
        Grouping::Week => Ok(items),
    }
}

/// Проставляет нулевые точки для дней без операций.
fn fill_days(items: Vec<TrendPoint>, from: &str, to: &str) -> MonetaResult<Vec<TrendPoint>> {
    let mut by_bucket = std::collections::BTreeMap::new();
    for point in items {
        by_bucket.insert(point.bucket.clone(), point);
    }
    let mut out = Vec::new();
    let mut day = days_from_epoch(from)?;
    let last = days_from_epoch(to)?;
    while day <= last {
        let bucket = date_from_epoch(day);
        out.push(by_bucket.remove(&bucket).unwrap_or(TrendPoint {
            bucket,
            income_minor: 0,
            expense_minor: 0,
        }));
        day += 1;
    }
    Ok(out)
}

/// Проставляет нулевые точки для месяцев без операций.
fn fill_months(items: Vec<TrendPoint>, from: &str, to: &str) -> MonetaResult<Vec<TrendPoint>> {
    let mut by_bucket = std::collections::BTreeMap::new();
    for point in items {
        by_bucket.insert(point.bucket.clone(), point);
    }
    let mut out = Vec::new();
    let (mut y, mut m) = (civil_parts(from).0, civil_parts(from).1);
    let (ty, tm) = (civil_parts(to).0, civil_parts(to).1);
    while (y, m) <= (ty, tm) {
        let bucket = format!("{y:04}-{m:02}");
        out.push(by_bucket.remove(&bucket).unwrap_or(TrendPoint {
            bucket,
            income_minor: 0,
            expense_minor: 0,
        }));
        // Переход к следующему месяцу; месяц 1-based, поэтому сначала
        // вычитаем 1, а после деления возвращаем.
        let zero_based = y * 12 + (m as i64 - 1) + 1;
        y = zero_based.div_euclid(12);
        m = (zero_based.rem_euclid(12) + 1) as u32;
    }
    Ok(out)
}

/// Сравнивает период `[from, to]` с непосредственно предшествующим ему
/// периодом той же длины (в днях).
pub fn compare_with_previous(
    conn: &Connection,
    from: &str,
    to: &str,
) -> MonetaResult<PeriodComparison> {
    validation::validate_date(from)?;
    validation::validate_date(to)?;
    let (prev_from, prev_to) = previous_period(from, to)?;
    let current = totals(conn, from, to)?;
    let previous = totals(conn, &prev_from, &prev_to)?;

    Ok(PeriodComparison {
        current_expense_minor: current.expense_minor,
        previous_expense_minor: previous.expense_minor,
        expense_change_percent: change_percent(previous.expense_minor, current.expense_minor),
        current_income_minor: current.income_minor,
        previous_income_minor: previous.income_minor,
        income_change_percent: change_percent(previous.income_minor, current.income_minor),
        previous_date_from: prev_from,
        previous_date_to: prev_to,
    })
}

/// Процент изменения; None, если в прошлом периоде не было операций.
fn change_percent(old: i64, new: i64) -> Option<f64> {
    if old == 0 {
        None
    } else {
        Some((new - old) as f64 / old as f64 * 100.0)
    }
}

/// Предыдущий аналогичный период.
///
/// Если период выровнен по календарным месяцам (полный месяц или несколько),
/// предыдущим считаем предыдущие календарные месяцы — так декабрь сравнивается
/// с ноябрём. Для прочих периодов (неделя, произвольный диапазон) используется
/// окно той же длины непосредственно перед текущим.
fn previous_period(from: &str, to: &str) -> MonetaResult<(String, String)> {
    let from_days = days_from_epoch(from)?;
    let to_days = days_from_epoch(to)?;
    if to_days < from_days {
        return Err(MonetaError::msg("Некорректные границы периода"));
    }
    if let Some(shifted) = previous_calendar_months(from, to) {
        return Ok(shifted);
    }
    let length = to_days - from_days + 1;
    Ok((
        date_from_epoch(from_days - length),
        date_from_epoch(to_days - length),
    ))
}

/// Сдвиг выровненного по месяцам периода на его длину в календарных месяцах.
fn previous_calendar_months(from: &str, to: &str) -> Option<(String, String)> {
    let (fy, fm, fd) = civil_parts(from);
    let (ty, tm, td) = civil_parts(to);
    let last_day = crate::validation::days_in_month(ty as i32, tm);
    if fd != 1 || td != last_day {
        return None; // не выровнен по месяцам
    }
    let months_span = (ty * 12 + tm as i64) - (fy * 12 + fm as i64) + 1;
    // Предыдущий период заканчивается за день до начала текущего.
    let (ey, em) = shift_months(fy, fm, -1); // месяц перед началом текущего периода
    let end_prev = format!(
        "{:04}-{:02}-{:02}",
        ey,
        em,
        crate::validation::days_in_month(ey as i32, em)
    );
    let (sy, sm) = shift_months(fy, fm, -months_span);
    Some((format!("{:04}-{:02}-01", sy, sm), end_prev))
}

fn civil_parts(date: &str) -> (i64, u32, u32) {
    let year: i64 = date[0..4].parse().unwrap_or(0);
    let month: u32 = date[5..7].parse().unwrap_or(0);
    let day: u32 = date[8..10].parse().unwrap_or(0);
    (year, month, day)
}

fn shift_months(year: i64, month: u32, delta: i64) -> (i64, u32) {
    let total = year * 12 + (month as i64 - 1) + delta;
    (total.div_euclid(12), (total.rem_euclid(12) + 1) as u32)
}

/// Дни с 1970-01-01 (григорианский календарь, валидация даты уже выполнена).
pub fn days_from_epoch(date: &str) -> MonetaResult<i64> {
    let year: i64 = date[0..4]
        .parse()
        .map_err(|_| MonetaError::msg("Некорректная дата"))?;
    let month: i64 = date[5..7]
        .parse()
        .map_err(|_| MonetaError::msg("Некорректная дата"))?;
    let day: i64 = date[8..10]
        .parse()
        .map_err(|_| MonetaError::msg("Некорректная дата"))?;
    Ok(days_from_civil(year, month, day))
}

/// Обратное преобразование дней от эпохи в YYYY-MM-DD.
pub fn date_from_epoch(days: i64) -> String {
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

/// Алгоритм Говарда Хиннанта: дни от эпохи для григорианской даты.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// Обратный алгоритм Хиннанта: григорианская дата из дней от эпохи.
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::open_in_memory;
    use crate::transactions::{self, TransactionInput};

    fn seed(conn: &Connection) {
        let food: i64 = conn
            .query_row(
                "SELECT id FROM categories WHERE name='Продукты'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let cafe: i64 = conn
            .query_row("SELECT id FROM categories WHERE name='Кафе'", [], |r| {
                r.get(0)
            })
            .unwrap();
        let salary: i64 = conn
            .query_row(
                "SELECT id FROM categories WHERE name='Зарплата'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        for (cat, amount, date) in [
            (food, "1000", "2026-12-01"),
            (food, "500", "2026-12-02"),
            (cafe, "300", "2026-12-02"),
            (salary, "50000", "2026-12-05"),
            (food, "700", "2026-11-20"),
        ] {
            transactions::create(
                conn,
                &TransactionInput {
                    tx_type: if cat == salary { "income" } else { "expense" }.into(),
                    category_id: cat,
                    amount_rubles: amount.into(),
                    date: date.into(),
                    note: "".into(),

                    account_id: None,
                },
            )
            .unwrap();
        }
    }

    #[test]
    fn totals_period_and_comparison() {
        let conn = open_in_memory().unwrap();
        seed(&conn);
        let t = totals(&conn, "2026-12-01", "2026-12-31").unwrap();
        assert_eq!(t.income_minor, 5_000_000);
        assert_eq!(t.expense_minor, 180_000);
        assert_eq!(t.net_minor, 4_820_000);

        let cmp = compare_with_previous(&conn, "2026-12-01", "2026-12-31").unwrap();
        assert_eq!(cmp.previous_expense_minor, 70_000);
        assert_eq!(cmp.current_expense_minor, 180_000);
        let change = cmp.expense_change_percent.unwrap();
        assert!((change - 157.142857).abs() < 0.01);
        // Границы предыдущего периода приходят в ответе для подписей UI.
        assert_eq!(cmp.previous_date_from, "2026-11-01");
        assert_eq!(cmp.previous_date_to, "2026-11-30");

        // Период без операций корректен.
        let empty = totals(&conn, "2025-01-01", "2025-01-31").unwrap();
        assert_eq!(empty.income_minor, 0);
        assert_eq!(empty.expense_minor, 0);
        assert_eq!(empty.net_minor, 0);
        let empty_cmp = compare_with_previous(&conn, "2025-01-01", "2025-01-31").unwrap();
        assert!(empty_cmp.expense_change_percent.is_none());
    }

    #[test]
    fn shares_sum_to_hundred() {
        let conn = open_in_memory().unwrap();
        seed(&conn);
        let shares = category_shares(&conn, "2026-12-01", "2026-12-31", "expense").unwrap();
        assert_eq!(shares.len(), 2);
        assert_eq!(shares[0].name, "Продукты"); // сортировка по сумме
        let sum: i64 = shares.iter().map(|s| s.percent).sum();
        assert_eq!(sum, 100);
        assert_eq!(shares[0].amount_minor, 150_000);
    }

    #[test]
    fn trend_day_week_month() {
        let conn = open_in_memory().unwrap();
        seed(&conn);
        let daily = trend(&conn, "2026-11-01", "2026-12-31", Grouping::Day).unwrap();
        // Дни без операций заполняются нулями — весь диапазон целиком.
        assert_eq!(daily.len(), 61); // 30 дней ноября + 31 день декабря
        assert_eq!(daily[0].bucket, "2026-11-01");
        assert_eq!(daily[0].expense_minor, 0);
        let monthly = trend(&conn, "2026-11-01", "2026-12-31", Grouping::Month).unwrap();
        assert_eq!(monthly.len(), 2);
        assert_eq!(monthly[0].bucket, "2026-11");
        assert_eq!(monthly[0].expense_minor, 70_000);
        // 2026-12-01 — понедельник, обе декабрьские даты в одной неделе ISO.
        let weekly = trend(&conn, "2026-11-01", "2026-12-31", Grouping::Week).unwrap();
        assert_eq!(weekly.len(), 2); // W47 (20 ноя) и W49 (декабрь)
        let buckets: Vec<&str> = weekly.iter().map(|p| p.bucket.as_str()).collect();
        assert_eq!(buckets, vec!["2026-W47", "2026-W49"]);
        assert_eq!(weekly[1].expense_minor, 180_000);
    }

    /// Д-6: неделя без операций не исчезает с графика — точки идут по всем
    /// дням периода, пустые заполнены нулями.
    #[test]
    fn trend_fills_empty_days_with_zeros() {
        let conn = open_in_memory().unwrap();
        seed(&conn);
        // В данных есть траты 1–2 и 5 декабря; 3 и 4 декабря операций нет.
        let daily = trend(&conn, "2026-12-01", "2026-12-08", Grouping::Day).unwrap();
        assert_eq!(daily.len(), 8);
        let buckets: Vec<&str> = daily.iter().map(|p| p.bucket.as_str()).collect();
        assert_eq!(
            buckets,
            vec![
                "2026-12-01",
                "2026-12-02",
                "2026-12-03",
                "2026-12-04",
                "2026-12-05",
                "2026-12-06",
                "2026-12-07",
                "2026-12-08"
            ]
        );
        // Пустые дни — нули, а не «пропавшая» точка.
        assert_eq!(daily[2].expense_minor, 0);
        assert_eq!(daily[3].expense_minor, 0);
        assert_eq!(daily[0].expense_minor, 100_000);
        // Месяцы тоже заполняются: между ноябрём и декабрём разрывов нет.
        let monthly = trend(&conn, "2026-10-01", "2026-12-31", Grouping::Month).unwrap();
        let buckets: Vec<&str> = monthly.iter().map(|p| p.bucket.as_str()).collect();
        assert_eq!(buckets, vec!["2026-10", "2026-11", "2026-12"]);
        assert_eq!(monthly[0].expense_minor, 0);
        // Период без операций вовсе — пустой список (не нули на каждый день).
        assert!(trend(&conn, "2025-01-01", "2025-01-31", Grouping::Day)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn previous_period_math() {
        // Календарный месяц сравнивается с предыдущим календарным месяцем.
        let (from, to) = previous_period("2026-12-01", "2026-12-31").unwrap();
        assert_eq!((from.as_str(), to.as_str()), ("2026-11-01", "2026-11-30"));
        // Переход через високосный февраль.
        let (from, to) = previous_period("2024-03-01", "2024-03-31").unwrap();
        assert_eq!((from.as_str(), to.as_str()), ("2024-02-01", "2024-02-29"));
        // Квартал сравнивается с предыдущим кварталом.
        let (from, to) = previous_period("2026-10-01", "2026-12-31").unwrap();
        assert_eq!((from.as_str(), to.as_str()), ("2026-07-01", "2026-09-30"));
        // Несмонтированный период — окно той же длины.
        let (from, to) = previous_period("2026-12-07", "2026-12-13").unwrap();
        assert_eq!((from.as_str(), to.as_str()), ("2026-11-30", "2026-12-06"));
    }

    #[test]
    fn empty_periods_everywhere() {
        let conn = open_in_memory().unwrap();
        assert!(
            totals(&conn, "2026-01-01", "2026-01-31")
                .unwrap()
                .expense_minor
                == 0
        );
        assert!(
            category_shares(&conn, "2026-01-01", "2026-01-31", "expense")
                .unwrap()
                .is_empty()
        );
        assert!(trend(&conn, "2026-01-01", "2026-01-31", Grouping::Day)
            .unwrap()
            .is_empty());
    }
}
