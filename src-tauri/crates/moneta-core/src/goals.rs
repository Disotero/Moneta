//! Цели накоплений: имя, целевая сумма, накоплено, дедлайн.
//!
//! Цель — самостоятельный конверт накоплений (как в платных приложениях):
//! «пополнить»/«снять» двигают только накопленную сумму внутри цели,
//! основной учёт операций пользователь ведёт самостоятельно.

use rusqlite::{params, Connection, Row};
use serde::{Deserialize, Serialize};

use crate::error::{MonetaError, MonetaResult};
use crate::validation;

/// Цель в представлении frontend.
#[derive(Debug, Serialize)]
pub struct Goal {
    pub id: i64,
    pub name: String,
    pub target_minor: i64,
    pub saved_minor: i64,
    /// Осталось накопить (0, если цель достигнута).
    pub left_minor: i64,
    /// YYYY-MM-DD либо null.
    pub deadline: Option<String>,
    pub note: String,
    pub icon: String,
    pub color: String,
    /// Накоплено / цель * 100 (может быть больше 100).
    pub percent: f64,
    pub done: bool,
    pub target_rubles: f64,
    pub saved_rubles: f64,
    pub left_rubles: f64,
    pub created_at: String,
    pub updated_at: String,
}

/// Данные для создания/изменения цели.
#[derive(Debug, Deserialize)]
pub struct GoalInput {
    pub name: String,
    pub target_rubles: String,
    /// YYYY-MM-DD либо null/пусто — без срока.
    pub deadline: Option<String>,
    #[serde(default)]
    pub note: String,
    pub icon: String,
    pub color: String,
}

const GOAL_COLUMNS: &str =
    "id, name, target_minor, saved_minor, deadline, note, icon, color, created_at, updated_at";

fn map_goal(row: &Row<'_>) -> rusqlite::Result<Goal> {
    let target_minor: i64 = row.get(2)?;
    let saved_minor: i64 = row.get(3)?;
    Ok(Goal {
        id: row.get(0)?,
        name: row.get(1)?,
        target_minor,
        saved_minor,
        left_minor: (target_minor - saved_minor).max(0),
        deadline: row.get(4)?,
        note: row.get(5)?,
        icon: row.get(6)?,
        color: row.get(7)?,
        percent: if target_minor > 0 {
            saved_minor as f64 / target_minor as f64 * 100.0
        } else {
            0.0
        },
        done: saved_minor >= target_minor,
        target_rubles: target_minor as f64 / 100.0,
        saved_rubles: saved_minor as f64 / 100.0,
        left_rubles: (target_minor - saved_minor).max(0) as f64 / 100.0,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
    })
}

fn get_by_id(conn: &Connection, id: i64) -> MonetaResult<Goal> {
    conn.query_row(
        &format!("SELECT {GOAL_COLUMNS} FROM goals WHERE id = ?1"),
        params![id],
        map_goal,
    )
    .map_err(|err| match err {
        rusqlite::Error::QueryReturnedNoRows => MonetaError::msg("Цель не найдена"),
        other => other.into(),
    })
}

/// Все цели в порядке создания.
pub fn list(conn: &Connection) -> MonetaResult<Vec<Goal>> {
    let mut stmt = conn.prepare(&format!("SELECT {GOAL_COLUMNS} FROM goals ORDER BY id"))?;
    let rows = stmt.query_map([], map_goal)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

fn parse_deadline(deadline: Option<&str>) -> MonetaResult<Option<String>> {
    match deadline.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(None),
        Some(value) => {
            validation::validate_date(value)?;
            Ok(Some(value.to_string()))
        }
    }
}

/// Создаёт цель.
pub fn create(conn: &Connection, input: &GoalInput) -> MonetaResult<Goal> {
    let name = validation::validate_category_name(&input.name)?;
    let target_minor = validation::parse_amount(&input.target_rubles)?;
    let deadline = parse_deadline(input.deadline.as_deref())?;
    let note = validation::sanitize_note(&input.note);
    let icon = validation::validate_icon(&input.icon)?;
    let color = validation::validate_color(&input.color)?;

    conn.execute(
        "INSERT INTO goals (name, target_minor, deadline, note, icon, color) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![name, target_minor, deadline, note, icon, color],
    )?;
    get_by_id(conn, conn.last_insert_rowid())
}

/// Изменяет параметры цели (накопленное сохраняется).
pub fn update(conn: &Connection, id: i64, input: &GoalInput) -> MonetaResult<Goal> {
    let name = validation::validate_category_name(&input.name)?;
    let target_minor = validation::parse_amount(&input.target_rubles)?;
    let deadline = parse_deadline(input.deadline.as_deref())?;
    let note = validation::sanitize_note(&input.note);
    let icon = validation::validate_icon(&input.icon)?;
    let color = validation::validate_color(&input.color)?;
    let affected = conn.execute(
        "UPDATE goals SET name=?1, target_minor=?2, deadline=?3, note=?4, icon=?5, \
         color=?6, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?7",
        params![name, target_minor, deadline, note, icon, color, id],
    )?;
    if affected == 0 {
        return Err(MonetaError::msg("Цель не найдена"));
    }
    get_by_id(conn, id)
}

/// Пополняет цель. Возвращает обновлённую цель.
pub fn deposit(conn: &Connection, id: i64, amount_rubles: &str) -> MonetaResult<Goal> {
    let amount = validation::parse_amount(amount_rubles)?;
    let affected = conn.execute(
        "UPDATE goals SET saved_minor = saved_minor + ?1, \
         updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?2",
        params![amount, id],
    )?;
    if affected == 0 {
        return Err(MonetaError::msg("Цель не найдена"));
    }
    get_by_id(conn, id)
}

/// Снимает накопления. Сумма не может превышать накопленное.
pub fn withdraw(conn: &Connection, id: i64, amount_rubles: &str) -> MonetaResult<Goal> {
    let amount = validation::parse_amount(amount_rubles)?;
    let goal = get_by_id(conn, id)?;
    if amount > goal.saved_minor {
        let rubles = goal.saved_minor as f64 / 100.0;
        return Err(MonetaError::msg(format!(
            "Нельзя снять больше накопленного: в цели {rubles:.2} ₽"
        )));
    }
    conn.execute(
        "UPDATE goals SET saved_minor = saved_minor - ?1, \
         updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?2",
        params![amount, id],
    )?;
    get_by_id(conn, id)
}

/// Удаляет цель.
pub fn delete(conn: &Connection, id: i64) -> MonetaResult<bool> {
    let affected = conn.execute("DELETE FROM goals WHERE id = ?1", params![id])?;
    Ok(affected > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::open_in_memory;

    fn goal_input(name: &str, target: &str, deadline: Option<&str>) -> GoalInput {
        GoalInput {
            name: name.to_string(),
            target_rubles: target.to_string(),
            deadline: deadline.map(str::to_string),
            note: "".to_string(),
            icon: "piggy-bank".to_string(),
            color: "green".to_string(),
        }
    }

    #[test]
    fn create_deposit_withdraw_progress() {
        let conn = open_in_memory().unwrap();
        let goal = create(&conn, &goal_input("Отпуск", "100000", Some("2027-06-01"))).unwrap();
        assert_eq!(goal.target_minor, 10_000_000);
        assert_eq!(goal.saved_minor, 0);
        assert!(!goal.done);
        assert_eq!(goal.deadline.as_deref(), Some("2027-06-01"));

        let after = deposit(&conn, goal.id, "40000").unwrap();
        assert_eq!(after.saved_minor, 4_000_000);
        assert!((after.percent - 40.0).abs() < 1e-9);
        assert!(!after.done);

        let full = deposit(&conn, goal.id, "60000").unwrap();
        assert!(full.done);
        assert_eq!(full.left_minor, 0);
        assert!((full.percent - 100.0).abs() < 1e-9);

        let after = withdraw(&conn, goal.id, "25000").unwrap();
        assert_eq!(after.saved_minor, 7_500_000);

        // Снять больше накопленного нельзя.
        assert!(withdraw(&conn, goal.id, "80000").is_err());
        assert!(withdraw(&conn, 999, "10").is_err());
    }

    #[test]
    fn update_keeps_saved_amount() {
        let conn = open_in_memory().unwrap();
        let goal = create(&conn, &goal_input("Квартира", "5000000", None)).unwrap();
        deposit(&conn, goal.id, "100000").unwrap();
        let updated = update(
            &conn,
            goal.id,
            &goal_input("Новая квартира", "6000000", Some("2028-01-31")),
        )
        .unwrap();
        assert_eq!(updated.name, "Новая квартира");
        assert_eq!(updated.target_minor, 600_000_000);
        assert_eq!(updated.saved_minor, 10_000_000); // накопление не потерялось
        assert!((updated.percent - (1.0 / 60.0) * 100.0).abs() < 1e-9);
    }

    #[test]
    fn validation_and_delete() {
        let conn = open_in_memory().unwrap();
        assert!(create(&conn, &goal_input("   ", "100", None)).is_err());
        assert!(create(&conn, &goal_input("X", "0", None)).is_err());
        assert!(create(&conn, &goal_input("X", "100", Some("2026-13-01"))).is_err());
        let bad_icon = GoalInput {
            icon: "Bad Icon!".into(),
            ..goal_input("X", "100", None)
        };
        assert!(create(&conn, &bad_icon).is_err());

        let goal = create(&conn, &goal_input("Ноутбук", "80000", None)).unwrap();
        assert!(delete(&conn, goal.id).unwrap());
        assert!(!delete(&conn, goal.id).unwrap());
        assert!(list(&conn).unwrap().is_empty());
    }
}
