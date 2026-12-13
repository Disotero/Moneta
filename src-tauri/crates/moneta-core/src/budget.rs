//! Бюджет: общий месячный лимит, лимиты по категориям, прогресс и
//! предупреждение о превышении. Все лимиты хранятся в SQLite и живут
//! между перезапусками приложения.

use rusqlite::{params, Connection};
use serde::Serialize;

use crate::error::{MonetaError, MonetaResult};
use crate::validation;

/// Общий бюджет месяца.
#[derive(Debug, Serialize)]
pub struct BudgetOverview {
    /// YYYY-MM.
    pub month: String,
    pub total_limit_minor: i64,
    pub spent_minor: i64,
    pub left_minor: i64,
    /// Процент использования, 0..100 (ограничен сверху 100 для прогресс-бара).
    pub used_percent: f64,
    /// Небезакрытый процент (может быть > 100).
    pub used_percent_raw: f64,
    pub exceeded: bool,
    pub total_limit_rubles: f64,
    pub spent_rubles: f64,
    pub left_rubles: f64,
}

/// Лимит одной категории на месяц вместе с фактическими тратами.
#[derive(Debug, Serialize)]
pub struct CategoryBudget {
    pub category_id: i64,
    pub name: String,
    pub icon: String,
    pub color: String,
    /// Лимит в копейках; 0 означает «лимит не задан».
    pub limit_minor: i64,
    pub spent_minor: i64,
    /// Процент от лимита; None, если лимит не задан.
    pub used_percent: Option<f64>,
    pub exceeded: bool,
    pub limit_rubles: f64,
    pub spent_rubles: f64,
}

/// Первая и последняя дата месяца YYYY-MM.
pub fn month_bounds(month: &str) -> MonetaResult<(String, String)> {
    validation::validate_month(month)?;
    let year: i64 = month[0..4]
        .parse()
        .map_err(|_| MonetaError::msg("Некорректный месяц"))?;
    let month_num: u32 = month[5..7]
        .parse()
        .map_err(|_| MonetaError::msg("Некорректный месяц"))?;
    let last_day = validation::days_in_month(year as i32, month_num);
    Ok((format!("{month}-01"), format!("{month}-{last_day:02}")))
}

/// Сводка бюджета месяца: лимит, потрачено, осталось, проценты.
pub fn overview(conn: &Connection, month: &str) -> MonetaResult<BudgetOverview> {
    validation::validate_month(month)?;
    let limit: Option<i64> = conn
        .query_row(
            "SELECT total_limit FROM budgets WHERE month = ?1",
            params![month],
            |r| r.get(0),
        )
        .map(Some)
        .or_else(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(other),
        })?;
    let limit = limit.unwrap_or(0);

    let (from, to) = month_bounds(month)?;
    let spent: i64 = conn.query_row(
        "SELECT COALESCE(SUM(amount_minor), 0) FROM transactions \
         WHERE type = 'expense' AND transaction_date BETWEEN ?1 AND ?2",
        params![from, to],
        |r| r.get(0),
    )?;

    let left = (limit - spent).max(0);
    let used_percent_raw = if limit > 0 {
        spent as f64 / limit as f64 * 100.0
    } else {
        0.0
    };
    Ok(BudgetOverview {
        month: month.to_string(),
        total_limit_minor: limit,
        spent_minor: spent,
        left_minor: if limit >= spent { limit - spent } else { 0 },
        used_percent: used_percent_raw.min(100.0),
        used_percent_raw,
        exceeded: limit > 0 && spent > limit,
        total_limit_rubles: limit as f64 / 100.0,
        spent_rubles: spent as f64 / 100.0,
        left_rubles: left as f64 / 100.0,
    })
}

/// Устанавливает общий месячный лимит (0 — убрать лимит).
pub fn set_total_limit(
    conn: &Connection,
    month: &str,
    amount_rubles: &str,
) -> MonetaResult<BudgetOverview> {
    validation::validate_month(month)?;
    let minor = parse_limit(amount_rubles)?;
    conn.execute(
        "INSERT INTO budgets (month, total_limit) VALUES (?1, ?2) \
         ON CONFLICT(month) DO UPDATE SET total_limit = ?2, \
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        params![month, minor],
    )?;
    overview(conn, month)
}

fn parse_limit(text: &str) -> MonetaResult<i64> {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed == "0" {
        return Ok(0); // нет лимита — валидное состояние
    }
    let minor = crate::validation::parse_amount(trimmed)?;
    Ok(minor)
}

/// Лимиты категорий месяца вместе с фактическими тратами.
///
/// Показываются только категории, для которых задан лимит (как в прототипе:
/// раздел называется «Лимиты по категориям»).
pub fn category_budgets(conn: &Connection, month: &str) -> MonetaResult<Vec<CategoryBudget>> {
    let (from, to) = month_bounds(month)?;
    let mut stmt = conn.prepare(
        "SELECT c.id, c.name, c.icon, c.color, cb.amount, \
            COALESCE((SELECT SUM(t.amount_minor) FROM transactions t \
                WHERE t.category_id = c.id AND t.type = 'expense' \
                AND t.transaction_date BETWEEN ?2 AND ?3), 0) AS spent \
         FROM category_budgets cb \
         JOIN categories c ON c.id = cb.category_id \
         WHERE cb.month = ?1 AND c.is_hidden = 0 \
         ORDER BY c.sort_order, c.name",
    )?;
    let rows = stmt.query_map(params![month, from, to], |row| {
        let limit: Option<i64> = row.get(4)?;
        let spent: i64 = row.get(5)?;
        Ok(CategoryBudget {
            category_id: row.get(0)?,
            name: row.get(1)?,
            icon: row.get(2)?,
            color: row.get(3)?,
            limit_minor: limit.unwrap_or(0),
            spent_minor: spent,
            used_percent: limit
                .filter(|l| *l > 0)
                .map(|l| spent as f64 / l as f64 * 100.0),
            exceeded: limit.map(|l| spent > l).unwrap_or(false),
            limit_rubles: limit.unwrap_or(0) as f64 / 100.0,
            spent_rubles: spent as f64 / 100.0,
        })
    })?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

/// Устанавливает лимит категории на месяц. 0 — снять лимит.
pub fn set_category_limit(
    conn: &Connection,
    month: &str,
    category_id: i64,
    amount_rubles: &str,
) -> MonetaResult<Vec<CategoryBudget>> {
    validation::validate_month(month)?;
    let minor = parse_limit(amount_rubles)?;
    let cat_type: String = conn
        .query_row(
            "SELECT type FROM categories WHERE id = ?1",
            params![category_id],
            |r| r.get(0),
        )
        .map_err(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => MonetaError::msg("Категория не найдена"),
            other => other.into(),
        })?;
    if cat_type != "expense" {
        return Err(MonetaError::msg(
            "Лимиты можно задавать только для категорий расходов",
        ));
    }
    if minor == 0 {
        conn.execute(
            "DELETE FROM category_budgets WHERE category_id = ?1 AND month = ?2",
            params![category_id, month],
        )?;
    } else {
        conn.execute(
            "INSERT INTO category_budgets (category_id, month, amount) VALUES (?1, ?2, ?3) \
             ON CONFLICT(category_id, month) DO UPDATE SET amount = ?3",
            params![category_id, month, minor],
        )?;
    }
    category_budgets(conn, month)
}

/// Результат копирования бюджета на другой месяц.
#[derive(Debug, Serialize)]
pub struct BudgetCopyResult {
    /// Скопирован ли общий лимит (в целевом месяце его не было).
    pub total_copied: bool,
    /// Сколько лимитов категорий скопировано (существующие не затираются).
    pub category_limits_copied: usize,
}

/// Копирует бюджет месяца `from` в месяц `to` (например, на следующий).
///
/// Уже заданные в целевом месяце лимиты не перезаписываются — копируются
/// только отсутствующие. Вся операция атомарна.
pub fn copy_month(conn: &Connection, from: &str, to: &str) -> MonetaResult<BudgetCopyResult> {
    validation::validate_month(from)?;
    validation::validate_month(to)?;
    if from == to {
        return Err(MonetaError::msg("Нельзя копировать бюджет того же месяца"));
    }
    let has_source: i64 = conn.query_row(
        "SELECT COUNT(*) FROM budgets WHERE month = ?1",
        params![from],
        |r| r.get(0),
    )?;
    let has_source_limits: i64 = conn.query_row(
        "SELECT COUNT(*) FROM category_budgets WHERE month = ?1",
        params![from],
        |r| r.get(0),
    )?;
    if has_source == 0 && has_source_limits == 0 {
        return Err(MonetaError::msg("В месяце-источнике нет ни одного лимита"));
    }

    conn.execute_batch("BEGIN")?;
    let result = (|| -> MonetaResult<BudgetCopyResult> {
        let total_rows = conn.execute(
            "INSERT INTO budgets (month, total_limit) \
             SELECT ?2, total_limit FROM budgets WHERE month = ?1 \
             ON CONFLICT(month) DO NOTHING",
            params![from, to],
        )?;
        let category_rows = conn.execute(
            "INSERT INTO category_budgets (category_id, month, amount) \
             SELECT category_id, ?2, amount FROM category_budgets WHERE month = ?1 \
             ON CONFLICT(category_id, month) DO NOTHING",
            params![from, to],
        )?;
        Ok(BudgetCopyResult {
            total_copied: total_rows > 0,
            category_limits_copied: category_rows,
        })
    })();
    match result {
        Ok(value) => {
            conn.execute_batch("COMMIT")?;
            Ok(value)
        }
        Err(err) => {
            conn.execute_batch("ROLLBACK")?;
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::open_in_memory;
    use crate::transactions::{self, TransactionInput};

    fn food_id(conn: &Connection) -> i64 {
        conn.query_row(
            "SELECT id FROM categories WHERE name='Продукты' AND type='expense'",
            [],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn add_expense(conn: &Connection, cat: i64, amount: &str, date: &str) {
        transactions::create(
            conn,
            &TransactionInput {
                tx_type: "expense".into(),
                category_id: cat,
                amount_rubles: amount.into(),
                date: date.into(),
                note: "".into(),

                account_id: None,
            },
        )
        .unwrap();
    }

    #[test]
    fn month_bounds_math() {
        assert_eq!(
            month_bounds("2026-02").unwrap(),
            ("2026-02-01".into(), "2026-02-28".into())
        );
        assert_eq!(
            month_bounds("2024-02").unwrap(),
            ("2024-02-01".into(), "2024-02-29".into())
        );
        assert_eq!(
            month_bounds("2026-12").unwrap(),
            ("2026-12-01".into(), "2026-12-31".into())
        );
        assert!(month_bounds("2026-13").is_err());
    }

    #[test]
    fn total_limit_persistence_and_progress() {
        let conn = open_in_memory().unwrap();
        // Лимит по умолчанию отсутствует.
        let empty = overview(&conn, "2026-12").unwrap();
        assert_eq!(empty.total_limit_minor, 0);
        assert_eq!(empty.spent_minor, 0);
        assert!(!empty.exceeded);

        let set = set_total_limit(&conn, "2026-12", "40000").unwrap();
        assert_eq!(set.total_limit_minor, 4_000_000);

        add_expense(&conn, food_id(&conn), "26000", "2026-12-05");
        add_expense(&conn, food_id(&conn), "250", "2026-11-30"); // прошлый месяц — не считается

        let state = overview(&conn, "2026-12").unwrap();
        assert_eq!(state.spent_minor, 2_600_000);
        assert_eq!(state.left_minor, 1_400_000);
        assert!((state.used_percent - 65.0).abs() < 1e-9);
        assert!(!state.exceeded);

        // Превышение.
        set_total_limit(&conn, "2026-12", "10000").unwrap();
        let over = overview(&conn, "2026-12").unwrap();
        assert!(over.exceeded);
        assert_eq!(over.left_minor, 0);
        assert!((over.used_percent_raw - 260.0).abs() < 1e-9);
        assert_eq!(over.used_percent, 100.0);

        // Лимит хранится в базе (имитация перезапуска — новое подключение к файлу).
        drop(state);
        let file = tempfile::tempdir().unwrap();
        let db_path = file.path().join("moneta.db");
        let conn2 = crate::migrations::open_and_migrate(&db_path).unwrap();
        set_total_limit(&conn2, "2026-12", "40000").unwrap();
        drop(conn2);
        let conn3 = crate::migrations::open_and_migrate(&db_path).unwrap();
        let again = overview(&conn3, "2026-12").unwrap();
        assert_eq!(again.total_limit_minor, 4_000_000);
    }

    #[test]
    fn category_limits() {
        let conn = open_in_memory().unwrap();
        let food = food_id(&conn);
        add_expense(&conn, food, "5000", "2026-12-01");

        set_category_limit(&conn, "2026-12", food, "15000").unwrap();
        let budgets = category_budgets(&conn, "2026-12").unwrap();
        assert_eq!(budgets.len(), 1);
        assert_eq!(budgets[0].name, "Продукты");
        assert_eq!(budgets[0].limit_minor, 1_500_000);
        assert!((budgets[0].used_percent.unwrap() - (1.0 / 3.0) * 100.0).abs() < 1e-6);

        // Категории без лимита в списке не появляются, сколько бы ни тратили.
        let cafe: i64 = conn
            .query_row("SELECT id FROM categories WHERE name='Кафе'", [], |r| {
                r.get(0)
            })
            .unwrap();
        add_expense(&conn, cafe, "300", "2026-12-02");
        let budgets = category_budgets(&conn, "2026-12").unwrap();
        assert_eq!(budgets.len(), 1);

        // Снятие лимита удаляет строку.
        set_category_limit(&conn, "2026-12", food, "0").unwrap();
        let budgets = category_budgets(&conn, "2026-12").unwrap();
        assert!(budgets.is_empty());

        // Лимит для категории доходов запрещён.
        let salary: i64 = conn
            .query_row(
                "SELECT id FROM categories WHERE name='Зарплата'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(set_category_limit(&conn, "2026-12", salary, "1000").is_err());
    }

    #[test]
    fn copy_month_copies_only_missing_limits() {
        let conn = open_in_memory().unwrap();
        let food = food_id(&conn);
        let cafe: i64 = conn
            .query_row("SELECT id FROM categories WHERE name='Кафе'", [], |r| {
                r.get(0)
            })
            .unwrap();

        set_total_limit(&conn, "2026-12", "40000").unwrap();
        set_category_limit(&conn, "2026-12", food, "15000").unwrap();
        set_category_limit(&conn, "2026-12", cafe, "5000").unwrap();

        // В январе пользователь уже задал свой лимит кафе и общий лимит.
        set_total_limit(&conn, "2027-01", "60000").unwrap();
        set_category_limit(&conn, "2027-01", cafe, "9000").unwrap();

        let result = copy_month(&conn, "2026-12", "2027-01").unwrap();
        assert!(!result.total_copied); // общий лимит января не тронут
        assert_eq!(result.category_limits_copied, 1); // скопирован только Продукты

        let january = overview(&conn, "2027-01").unwrap();
        assert_eq!(january.total_limit_minor, 6_000_000); // не 40000, а свой
        let limits = category_budgets(&conn, "2027-01").unwrap();
        let by_name: std::collections::HashMap<&str, i64> = limits
            .iter()
            .map(|l| (l.name.as_str(), l.limit_minor))
            .collect();
        assert_eq!(by_name["Продукты"], 1_500_000);
        assert_eq!(by_name["Кафе"], 900_000); // пользовательский лимит не перезаписан

        // Источник без лимитов и копирование самого в себя отклоняются.
        assert!(copy_month(&conn, "2027-05", "2027-06").is_err());
        assert!(copy_month(&conn, "2026-12", "2026-12").is_err());
    }
}
