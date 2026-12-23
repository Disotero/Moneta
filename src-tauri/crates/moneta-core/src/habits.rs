//! Анализ финансовых привычек: сравнение месяцев, растущие категории,
//! необычные операции, повторяющиеся необязательные траты, бюджет и
//! понятный итог месяца.
//!
//! Все выводы считаются из записей пользователя: средние по месяцам,
//! сравнение с прошлыми периодами, статистика по категориям. Облачный
//! ИИ не используется — только SQL и арифметика над локальной базой.
//! Каждый вывод снабжается обоснованием с числами.

use rusqlite::{params, Connection};
use serde::Serialize;

use crate::error::MonetaResult;
use crate::validation;

/// Отчёт о привычках за последние месяцы.
#[derive(Debug, Serialize)]
pub struct HabitsReport {
    /// Помесячная динамика: старые месяцы в начале.
    pub months: Vec<MonthHabit>,
    /// Категории с заметно выросшими расходами.
    pub growing: Vec<CategoryTrend>,
    /// Категории с заметно снизившимися расходами.
    pub shrinking: Vec<CategoryTrend>,
    /// Необычные операции текущего месяца.
    pub unusual: Vec<UnusualTx>,
    /// Повторяющиеся необязательные траты за последние месяцы.
    pub recurring_buys: Vec<RecurringBuy>,
    /// Бюджет текущего месяца против факта.
    pub budget: Option<BudgetVsActual>,
    /// Итог месяца: понятные объяснения с числами.
    pub summary: Vec<String>,
}

/// Один месяц динамики.
#[derive(Debug, Serialize)]
pub struct MonthHabit {
    pub month: String,
    pub income_minor: i64,
    pub expense_minor: i64,
    pub net_minor: i64,
    /// Изменение расходов к предыдущему месяцу, %.
    pub expense_change_percent: Option<f64>,
    /// Текущий (неполный) месяц — сравнения с ним помечаются.
    pub is_current: bool,
}

/// Динамика категории.
#[derive(Debug, Serialize)]
pub struct CategoryTrend {
    pub category_id: i64,
    pub name: String,
    pub icon: String,
    pub color: String,
    /// Среднее за базовые месяцы.
    pub base_avg_minor: i64,
    /// Расход последнего полного месяца.
    pub last_month_minor: i64,
    /// Изменение к среднему, %.
    pub change_percent: f64,
}

/// Необычная операция: заметно крупнее обычных трат своей категории.
#[derive(Debug, Serialize)]
pub struct UnusualTx {
    pub transaction_id: i64,
    pub date: String,
    pub category_name: String,
    pub note: String,
    pub amount_minor: i64,
    pub amount_rubles: f64,
    /// Средняя трата этой категории за предыдущие месяцы.
    pub usual_avg_minor: i64,
    pub reason: String,
}

/// Повторяющаяся необязательная трата.
#[derive(Debug, Serialize)]
pub struct RecurringBuy {
    pub note: String,
    pub category_name: String,
    /// Сколько раз за горизонт.
    pub count: i64,
    /// Сумма за горизонт.
    pub total_minor: i64,
    /// В среднем в месяц.
    pub per_month_minor: i64,
}

/// Бюджет против факта.
#[derive(Debug, Serialize)]
pub struct BudgetVsActual {
    pub month: String,
    pub total_limit_minor: i64,
    pub spent_minor: i64,
    pub exceeded: bool,
    /// Категории, вышедшие за лимит.
    pub categories_over: Vec<CategoryOver>,
}

#[derive(Debug, Serialize)]
pub struct CategoryOver {
    pub category_name: String,
    pub limit_minor: i64,
    pub spent_minor: i64,
}

/// Горизонт анализа: сколько последних месяцев сравнивается.
const MONTHS_HISTORY: usize = 6;
/// Порог «заметного» роста категории: +30% и минимум 1 000 ₽ в месяц.
const TREND_PERCENT: f64 = 30.0;
const TREND_FLOOR_MINOR: i64 = 100_000;
/// Необычная операция: больше 3× средней траты категории.
const UNUSUAL_FACTOR: i64 = 3;
/// Повторяющаяся трата: минимум 3 раза в 3 месяцах.
const RECURRING_MIN_COUNT: i64 = 3;
/// …и не крупнее 5 000 ₽ раз за разом (мелкие необязательные покупки).
const RECURRING_MAX_SINGLE_MINOR: i64 = 500_000;

/// Строит отчёт о привычках относительно «сегодня».
pub fn habits_report(conn: &Connection, today: &str) -> MonetaResult<HabitsReport> {
    validation::validate_date(today)?;
    let months = month_list(today, MONTHS_HISTORY);
    let current = &months[months.len() - 1];
    let full_months = &months[..months.len() - 1];

    // Помесячная динамика.
    let mut month_habits = Vec::new();
    let mut prev_expense: Option<i64> = None;
    for (index, month) in months.iter().enumerate() {
        let (from, to) = month_bounds(month);
        let totals = crate::analytics::totals(conn, &from, &to)?;
        let change = prev_expense
            .filter(|p| *p > 0)
            .map(|p| (totals.expense_minor - p) as f64 / p as f64 * 100.0);
        month_habits.push(MonthHabit {
            month: month.clone(),
            income_minor: totals.income_minor,
            expense_minor: totals.expense_minor,
            net_minor: totals.net_minor,
            expense_change_percent: change,
            is_current: index == months.len() - 1,
        });
        prev_expense = Some(totals.expense_minor);
    }

    // Растущие и сокращающиеся категории: последний полный месяц против
    // среднего по предыдущим.
    let mut growing = Vec::new();
    let mut shrinking = Vec::new();
    if full_months.len() >= 2 {
        let last_full = &full_months[full_months.len() - 1];
        let (lf_from, lf_to) = month_bounds(last_full);
        let base_months = &full_months[..full_months.len() - 1];
        let mut category_totals: Vec<CategoryTrend> = Vec::new();
        let mut seen: Vec<i64> = Vec::new();
        for month in base_months {
            let (from, to) = month_bounds(month);
            let shares = crate::analytics::category_shares(conn, &from, &to, "expense")?;
            for share in shares {
                if !seen.contains(&share.category_id) {
                    seen.push(share.category_id);
                    category_totals.push(CategoryTrend {
                        category_id: share.category_id,
                        name: share.name.clone(),
                        icon: share.icon.clone(),
                        color: share.color.clone(),
                        base_avg_minor: 0,
                        last_month_minor: 0,
                        change_percent: 0.0,
                    });
                }
            }
        }
        let base_count = base_months.len() as i64;
        for trend in &mut category_totals {
            let mut sum = 0i64;
            for month in base_months {
                let (from, to) = month_bounds(month);
                let shares = crate::analytics::category_shares(conn, &from, &to, "expense")?;
                sum += shares
                    .iter()
                    .filter(|s| s.category_id == trend.category_id)
                    .map(|s| s.amount_minor)
                    .sum::<i64>();
            }
            trend.base_avg_minor = sum / base_count;
            let shares = crate::analytics::category_shares(conn, &lf_from, &lf_to, "expense")?;
            trend.last_month_minor = shares
                .iter()
                .filter(|s| s.category_id == trend.category_id)
                .map(|s| s.amount_minor)
                .sum::<i64>();
            trend.change_percent = if trend.base_avg_minor > 0 {
                (trend.last_month_minor - trend.base_avg_minor) as f64 / trend.base_avg_minor as f64
                    * 100.0
            } else if trend.last_month_minor > 0 {
                100.0
            } else {
                0.0
            };
        }
        for trend in category_totals {
            let significant = trend.base_avg_minor.max(trend.last_month_minor) >= TREND_FLOOR_MINOR;
            if !significant {
                continue;
            }
            if trend.change_percent >= TREND_PERCENT {
                growing.push(trend);
            } else if trend.change_percent <= -TREND_PERCENT {
                shrinking.push(trend);
            }
        }
        growing.sort_by(|a, b| {
            b.change_percent
                .partial_cmp(&a.change_percent)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        shrinking.sort_by(|a, b| {
            a.change_percent
                .partial_cmp(&b.change_percent)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
    }

    // Необычные операции текущего месяца: средняя трата категории за
    // полные месяцы, флаг при превышении в UNUSUAL_FACTOR раза.
    let mut unusual = Vec::new();
    if !full_months.is_empty() {
        let (cur_from, cur_to) = month_bounds(current);
        let mut stmt = conn.prepare(
            "SELECT t.id, t.transaction_date, c.name, t.note, t.amount_minor \
             FROM transactions t JOIN categories c ON c.id = t.category_id \
             WHERE t.type = 'expense' AND t.transaction_date BETWEEN ?1 AND ?2 \
             ORDER BY t.amount_minor DESC LIMIT 50",
        )?;
        let rows = stmt.query_map(params![cur_from, cur_to], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })?;
        for row in rows {
            let (id, date, category_name, note, amount) = row?;
            let avg = category_avg_tx(conn, &category_name, full_months)?;
            if avg > 0 && amount >= avg * UNUSUAL_FACTOR && amount >= TREND_FLOOR_MINOR {
                unusual.push(UnusualTx {
                    transaction_id: id,
                    date,
                    category_name,
                    note,
                    amount_minor: amount,
                    amount_rubles: amount as f64 / 100.0,
                    usual_avg_minor: avg,
                    reason: format!("обычно в этой категории ~{} за операцию", fmt_rub(avg)),
                });
                if unusual.len() >= 5 {
                    break;
                }
            }
        }
    }

    // Повторяющиеся необязательные траты: одинаковые заметки 3+ раза
    // за три последних полных месяца, не крупнее 5 000 ₽ за раз.
    let mut recurring_buys = Vec::new();
    if full_months.len() >= 3 {
        let window = &full_months[full_months.len() - 3..];
        let (from, _) = month_bounds(&window[0]);
        let (_, to) = month_bounds(&window[window.len() - 1]);
        let mut stmt = conn.prepare(
            "SELECT lower(trim(t.note)), c.name, COUNT(*), SUM(t.amount_minor), MAX(t.amount_minor) \
             FROM transactions t JOIN categories c ON c.id = t.category_id \
             WHERE t.type = 'expense' AND t.transaction_date BETWEEN ?1 AND ?2 \
             AND t.note != '' GROUP BY lower(trim(t.note)), c.name \
             HAVING COUNT(*) >= ?3 AND MAX(t.amount_minor) <= ?4 \
             ORDER BY SUM(t.amount_minor) DESC LIMIT 8",
        )?;
        let rows = stmt.query_map(
            params![from, to, RECURRING_MIN_COUNT, RECURRING_MAX_SINGLE_MINOR],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            },
        )?;
        for row in rows {
            let (note, category_name, count, total) = row?;
            recurring_buys.push(RecurringBuy {
                note,
                category_name,
                count,
                total_minor: total,
                per_month_minor: total / window.len() as i64,
            });
        }
    }

    // Бюджет текущего месяца против факта.
    let budget = match crate::budget::overview(conn, current) {
        Ok(overview) => {
            let mut categories_over = Vec::new();
            for limit in crate::budget::category_budgets(conn, current)? {
                if limit.limit_minor > 0 && limit.spent_minor > limit.limit_minor {
                    categories_over.push(CategoryOver {
                        category_name: limit.name.clone(),
                        limit_minor: limit.limit_minor,
                        spent_minor: limit.spent_minor,
                    });
                }
            }
            Some(BudgetVsActual {
                month: current.clone(),
                total_limit_minor: overview.total_limit_minor,
                spent_minor: overview.spent_minor,
                exceeded: overview.exceeded,
                categories_over,
            })
        }
        Err(_) => None,
    };

    // Итог месяца: понятные объяснения с числами.
    let summary = build_summary(conn, &month_habits, &growing, &shrinking, &budget, current)?;

    Ok(HabitsReport {
        months: month_habits,
        growing,
        shrinking,
        unusual,
        recurring_buys,
        budget,
        summary,
    })
}

/// Понятный итог: каждый вывод опирается на конкретные числа из данных.
fn build_summary(
    conn: &Connection,
    months: &[MonthHabit],
    growing: &[CategoryTrend],
    shrinking: &[CategoryTrend],
    budget: &Option<BudgetVsActual>,
    current_month: &str,
) -> MonetaResult<Vec<String>> {
    let mut lines = Vec::new();
    let current = &months[months.len() - 1];
    let month_title = fmt_month(current_month);

    // 1. Расходы против прошлого месяца.
    if let Some(change) = current.expense_change_percent {
        let prev = &months[months.len() - 2];
        let diff = current.expense_minor - prev.expense_minor;
        let sign = if diff >= 0 { '+' } else { '−' };
        lines.push(format!(
            "Расходы {month_title}: {} ({sign}{} к прошлому месяцу).",
            fmt_rub(current.expense_minor),
            fmt_rub(diff.abs())
        ));
        if change > TREND_PERCENT {
            lines.push(String::from("Расходы заметно выросли — проверьте, что из этого разовые покупки, а что войдёт в привычку."));
        } else if change < -TREND_PERCENT {
            lines.push(String::from("Расходы заметно снизились к прошлому месяцу — хороший темп, посмотрите, что именно сократилось."));
        }
    } else {
        lines.push(format!(
            "Расходы {month_title}: {} — данных за прошлый месяц для сравнения нет.",
            fmt_rub(current.expense_minor)
        ));
    }

    // 2. Сальдо месяца.
    if current.net_minor >= 0 {
        lines.push(format!(
            "Доходы превышают расходы на {}: столько осталось в месяце.",
            fmt_rub(current.net_minor)
        ));
    } else {
        lines.push(format!(
            "Расходы превысили доходы на {}: месяц ушёл в минус.",
            fmt_rub((-current.net_minor))
        ));
    }

    // 3. Растущие категории — с числами.
    if let Some(top) = growing.first() {
        lines.push(format!(
            "Категория «{}» выросла на {:.0}% к среднему за прошлые месяцы ({} вместо {}).",
            top.name,
            top.change_percent,
            fmt_rub(top.last_month_minor),
            fmt_rub(top.base_avg_minor)
        ));
    }
    if let Some(top) = shrinking.first() {
        lines.push(format!(
            "Категория «{}» снизилась на {:.0}% к среднему ({} вместо {}).",
            top.name,
            -top.change_percent,
            fmt_rub(top.last_month_minor),
            fmt_rub(top.base_avg_minor)
        ));
    }

    // 4. Бюджет.
    if let Some(budget) = budget {
        if budget.total_limit_minor > 0 {
            if budget.exceeded {
                lines.push(format!(
                    "Бюджет превышен: потрачено {} из лимита {}.",
                    fmt_rub(budget.spent_minor),
                    fmt_rub(budget.total_limit_minor)
                ));
            } else {
                lines.push(format!(
                    "Бюджет держится: {} из {} лимита.",
                    fmt_rub(budget.spent_minor),
                    fmt_rub(budget.total_limit_minor)
                ));
            }
        }
        if !budget.categories_over.is_empty() {
            let names: Vec<String> = budget
                .categories_over
                .iter()
                .map(|c| {
                    format!(
                        "«{}» (+{})",
                        c.category_name,
                        fmt_rub(c.spent_minor - c.limit_minor)
                    )
                })
                .collect();
            lines.push(format!("Лимиты превышены: {}.", names.join(", ")));
        }
    }

    // 5. Необычные операции: считаются по тем же правилам, что и список.
    let unusual = habits_unusual_count_impl(conn, current_month)?;
    if unusual > 0 {
        lines.push(format!(
            "В этом месяце {unusual} необычно крупная трата (или больше) — список ниже."
        ));
    }

    Ok(lines)
}

/// Считает необычные операции месяца (для строки итога).
fn category_avg_tx(
    conn: &Connection,
    category_name: &str,
    full_months: &[String],
) -> MonetaResult<i64> {
    let mut sum = 0i64;
    let mut count = 0i64;
    for month in full_months {
        let (from, to) = month_bounds(month);
        let avg: i64 = conn.query_row(
            "SELECT CAST(COALESCE(AVG(t.amount_minor), 0) AS INTEGER) \
             FROM transactions t JOIN categories c ON c.id = t.category_id \
             WHERE t.type = 'expense' AND c.name = ?1 AND t.transaction_date BETWEEN ?2 AND ?3",
            params![category_name, from, to],
            |r| r.get(0),
        )?;
        if avg > 0 {
            sum += avg;
            count += 1;
        }
    }
    Ok(if count > 0 { sum / count } else { 0 })
}

fn habits_unusual_count_impl(conn: &Connection, current_month: &str) -> MonetaResult<i64> {
    let today = today_default();
    let months = month_list(&today, MONTHS_HISTORY);
    let full_months = &months[..months.len() - 1];
    let (cur_from, cur_to) = month_bounds(current_month);
    let mut stmt = conn.prepare(
        "SELECT t.amount_minor, c.name FROM transactions t \
         JOIN categories c ON c.id = t.category_id \
         WHERE t.type = 'expense' AND t.transaction_date BETWEEN ?1 AND ?2",
    )?;
    let rows = stmt.query_map(params![cur_from, cur_to], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut count = 0i64;
    for row in rows {
        let (amount, category_name) = row?;
        let avg = category_avg_tx(conn, &category_name, full_months)?;
        if avg > 0 && amount >= avg * UNUSUAL_FACTOR && amount >= TREND_FLOOR_MINOR {
            count += 1;
        }
    }
    Ok(count)
}

// ---------- Вспомогательные функции ----------

/// Список последних `count` месяцев YYYY-MM, текущий — последним.
pub fn month_list(today: &str, count: usize) -> Vec<String> {
    let year: i64 = today[..4].parse().unwrap_or(2026);
    let month: i64 = today[5..7].parse().unwrap_or(1);
    let mut out = Vec::new();
    for back in (0..count as i64).rev() {
        let total = year * 12 + (month - 1) - back;
        let y = total.div_euclid(12);
        let m = total.rem_euclid(12) + 1;
        out.push(format!("{y:04}-{m:02}"));
    }
    out
}

/// Границы месяца YYYY-MM.
fn month_bounds(month: &str) -> (String, String) {
    let year: i64 = month[..4].parse().unwrap_or(2026);
    let month_num: u32 = month[5..7].parse().unwrap_or(1);
    let last = validation::days_in_month(year as i32, month_num);
    (format!("{month}-01"), format!("{month}-{last:02}"))
}

/// «48 750 ₽» из копеек.
fn fmt_rub(minor: i64) -> String {
    let rubles = minor as f64 / 100.0;
    let int_part = (rubles.trunc() as i64).abs();
    let frac = ((minor.abs()) % 100) as u32;
    let sign = if minor < 0 { "−" } else { "" };
    let digits = int_part
        .to_string()
        .as_bytes()
        .rchunks(3)
        .map(|c| String::from_utf8_lossy(c).to_string())
        .collect::<Vec<_>>()
        .join(" ");
    if frac == 0 {
        format!("{sign}{digits} ₽")
    } else {
        format!("{sign}{digits},{frac:02} ₽")
    }
}

/// «Декабрь 2026» из YYYY-MM.
fn fmt_month(month: &str) -> String {
    let year = &month[..4];
    let m: u32 = month[5..7].parse().unwrap_or(1);
    let names = [
        "январь",
        "февраль",
        "март",
        "апрель",
        "май",
        "июнь",
        "июль",
        "август",
        "сентябрь",
        "октябрь",
        "ноябрь",
        "декабрь",
    ];
    let name = names[(m as usize - 1).min(11)];
    format!("{name} {year}")
}

fn today_default() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    crate::analytics::date_from_epoch((secs / 86_400) as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::open_in_memory;

    fn category(conn: &Connection, name: &str) -> i64 {
        conn.query_row(
            "SELECT id FROM categories WHERE name=?1",
            params![name],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn tx(conn: &Connection, kind: &str, cat: i64, amount: &str, date: &str, note: &str) {
        crate::transactions::create(
            conn,
            &crate::transactions::TransactionInput {
                tx_type: kind.to_string(),
                category_id: cat,
                amount_rubles: amount.to_string(),
                date: date.to_string(),
                note: note.to_string(),
                account_id: None,
            },
        )
        .unwrap();
    }

    /// Сравнение месяцев: динамика и растущая категория попадают в отчёт.
    #[test]
    fn months_and_growing_category() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        let cafe = category(&conn, "Кафе");
        let salary = category(&conn, "Зарплата");
        // Три полных месяца: продукты 10 000, кафе 5 000, доход 40 000.
        // Июль и август заполнены кафе, чтобы базовое среднее не считалось
        // от нуля (иначе рост с нуля тоже «рост»).
        for month in ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11"] {
            tx(&conn, "income", salary, "40000", &format!("{month}-10"), "");
            tx(
                &conn,
                "expense",
                cafe,
                "5000",
                &format!("{month}-20"),
                "кофе",
            );
        }
        for month in ["2026-09", "2026-10", "2026-11"] {
            tx(&conn, "expense", food, "10000", &format!("{month}-15"), "");
        }
        // Текущий месяц: продукты 25 000 (рост в 2.5 раза).
        tx(&conn, "expense", food, "25000", "2026-12-05", "");
        tx(&conn, "income", salary, "40000", "2026-12-10", "");

        let report = habits_report(&conn, "2026-12-23").unwrap();
        assert_eq!(report.months.len(), MONTHS_HISTORY);
        assert!(report.months[report.months.len() - 1].is_current);
        // Ноябрь против октября: без изменений 0%.
        let november = &report.months[report.months.len() - 2];
        assert!((november.expense_change_percent.unwrap() - 0.0).abs() < 0.01);

        // Продукты — в растущих, кафе — не в них.
        let growing: Vec<&CategoryTrend> = report
            .growing
            .iter()
            .filter(|t| t.name == "Продукты")
            .collect();
        assert_eq!(growing.len(), 1);
        assert!(growing[0].change_percent >= TREND_PERCENT);
        assert!(report.growing.iter().all(|t| t.name != "Кафе"));
        // Итог содержит объяснение роста.
        assert!(report.summary.iter().any(|s| s.contains("Продукты")));
    }

    /// Необычная операция: трата в 3× больше средней категории.
    #[test]
    fn unusual_transactions_detected() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        for month in ["2026-09", "2026-10", "2026-11"] {
            tx(&conn, "expense", food, "8000", &format!("{month}-15"), "");
        }
        // Обычная и необычная траты текущего месяца.
        tx(
            &conn,
            "expense",
            food,
            "9000",
            "2026-12-05",
            "закупка недели",
        );
        tx(
            &conn,
            "expense",
            food,
            "40000",
            "2026-12-08",
            "большая закупка на праздник",
        );

        let report = habits_report(&conn, "2026-12-23").unwrap();
        assert_eq!(report.unusual.len(), 1);
        assert_eq!(report.unusual[0].amount_minor, 4_000_000);
        assert!(report.unusual[0].reason.contains("обычно"));
    }

    /// Повторяющиеся необязательные траты: одинаковые заметки 3+ раза.
    #[test]
    fn recurring_buys_found() {
        let conn = open_in_memory().unwrap();
        let cafe = category(&conn, "Кафе");
        for (month, day) in [
            ("2026-09", "05"),
            ("2026-09", "19"),
            ("2026-10", "03"),
            ("2026-11", "11"),
        ] {
            tx(
                &conn,
                "expense",
                cafe,
                "350",
                &format!("{month}-{day}"),
                "кофе с собой",
            );
        }
        let report = habits_report(&conn, "2026-12-23").unwrap();
        let coffee = report
            .recurring_buys
            .iter()
            .find(|b| b.note == "кофе с собой");
        assert!(coffee.is_some(), "повторяющаяся трата найдена");
        let coffee = coffee.unwrap();
        assert_eq!(coffee.count, 4);
        assert_eq!(coffee.total_minor, 4 * 35_000);
        // Крупные покупки не считаются «необязательными мелкими».
        tx(&conn, "expense", cafe, "12000", "2026-10-25", "банкет");
        let report2 = habits_report(&conn, "2026-12-23").unwrap();
        assert!(report2.recurring_buys.iter().all(|b| b.note != "банкет"));
    }

    /// Бюджет: превышение лимита категории попадает в отчёт.
    #[test]
    fn budget_over_detected() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        crate::budget::set_category_limit(&conn, "2026-12", food, "5000").unwrap();
        tx(&conn, "expense", food, "7000", "2026-12-05", "");

        let report = habits_report(&conn, "2026-12-23").unwrap();
        let budget = report.budget.unwrap();
        assert_eq!(budget.categories_over.len(), 1);
        assert_eq!(budget.categories_over[0].category_name, "Продукты");
        assert_eq!(budget.categories_over[0].spent_minor, 700_000);
    }

    /// Пустая база: отчёт строится без ошибок и без ложных выводов.
    #[test]
    fn empty_database_report() {
        let conn = open_in_memory().unwrap();
        let report = habits_report(&conn, "2026-12-23").unwrap();
        assert!(report.growing.is_empty());
        assert!(report.unusual.is_empty());
        assert!(report.recurring_buys.is_empty());
        assert!(
            !report.summary.is_empty(),
            "итог формулируется даже без данных"
        );
    }
}
