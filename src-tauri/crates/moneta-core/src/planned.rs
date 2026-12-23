//! Запланированные операции финансового календаря (схема v6).
//!
//! Отдельная сущность для ожидаемых событий: зарплата, аренда, крупная
//! покупка, разовый платёж, ожидаемый возврат долга. Запланированная
//! операция не превращается в фактическую сама: фактическая операция
//! создаётся только по явному подтверждению пользователя (`confirm`),
//! либо через регулярные правила, которые работают как раньше.
//!
//! Статусы в базе: planned / done / cancelled. «Наступило» (due) и
//! «просрочено» (overdue) — производные от сегодняшней даты состояния;
//! они вычисляются в `effective_status` и предназначены интерфейсу.

use rusqlite::{params, Connection, Row};
use serde::{Deserialize, Serialize};

use crate::error::{MonetaError, MonetaResult};
use crate::validation;

/// Запланированная операция в представлении frontend.
#[derive(Debug, Serialize)]
pub struct PlannedOperation {
    pub id: i64,
    #[serde(rename = "type")]
    pub tx_type: String,
    pub title: String,
    pub category_id: i64,
    pub category_name: String,
    pub icon: String,
    pub color: String,
    /// Счёт исполнения; None — счёт по умолчанию.
    pub account_id: Option<i64>,
    pub account_name: Option<String>,
    pub amount_minor: i64,
    pub amount_rubles: f64,
    /// Дата ожидаемого события, YYYY-MM-DD.
    pub due_date: String,
    pub note: String,
    /// planned | done | cancelled (хранится в базе).
    pub status: String,
    /// planned | due | overdue | done | cancelled (для интерфейса).
    pub effective_status: String,
    /// Фактическая операция, созданная по подтверждению.
    pub transaction_id: Option<i64>,
    pub created_at: String,
    pub updated_at: String,
}

/// Данные для создания/изменения запланированной операции.
#[derive(Debug, Deserialize)]
pub struct PlannedInput {
    #[serde(rename = "type")]
    pub tx_type: String,
    #[serde(default)]
    pub title: String,
    pub category_id: i64,
    pub amount_rubles: String,
    #[serde(default)]
    pub account_id: Option<i64>,
    pub due_date: String,
    #[serde(default)]
    pub note: String,
}

const PLANNED_COLUMNS: &str = "p.id, p.kind, p.title, p.category_id, c.name, c.icon, c.color, \
     p.account_id, a.name, p.amount_minor, p.due_date, p.note, p.status, p.transaction_id, \
     p.created_at, p.updated_at";

fn map_planned(row: &Row<'_>, today: &str) -> rusqlite::Result<PlannedOperation> {
    let amount_minor: i64 = row.get(9)?;
    let status: String = row.get(12)?;
    let due_date: String = row.get(10)?;
    let effective = effective_status(&status, &due_date, today);
    Ok(PlannedOperation {
        id: row.get(0)?,
        tx_type: row.get(1)?,
        title: row.get(2)?,
        category_id: row.get(3)?,
        category_name: row.get(4)?,
        icon: row.get(5)?,
        color: row.get(6)?,
        account_id: row.get(7)?,
        account_name: row.get(8)?,
        amount_minor,
        amount_rubles: amount_minor as f64 / 100.0,
        effective_status: effective,
        due_date,
        note: row.get(11)?,
        status,
        transaction_id: row.get(13)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
    })
}

/// Производный статус: просрочено → наступило → ожидается; done и
/// cancelled возвращаются как есть.
pub fn effective_status(status: &str, due_date: &str, today: &str) -> String {
    match status {
        "planned" => {
            if due_date < today {
                "overdue".to_string()
            } else if due_date == today {
                "due".to_string()
            } else {
                "planned".to_string()
            }
        }
        other => other.to_string(),
    }
}

const PLANNED_FROM: &str = "FROM planned_operations p \
     JOIN categories c ON c.id = p.category_id \
     LEFT JOIN accounts a ON a.id = p.account_id";

fn get_by_id(conn: &Connection, id: i64, today: &str) -> MonetaResult<PlannedOperation> {
    conn.query_row(
        &format!("SELECT {PLANNED_COLUMNS} {PLANNED_FROM} WHERE p.id = ?1"),
        params![id],
        |row| map_planned(row, today),
    )
    .map_err(|err| match err {
        rusqlite::Error::QueryReturnedNoRows => {
            MonetaError::msg("Запланированная операция не найдена")
        }
        other => other.into(),
    })
}

/// Все запланированные операции: сначала будущие, затем просроченные,
/// выполненные и отменённые.
pub fn list(conn: &Connection, today: &str) -> MonetaResult<Vec<PlannedOperation>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {PLANNED_COLUMNS} {PLANNED_FROM} \
         ORDER BY CASE p.status WHEN 'planned' THEN 0 WHEN 'done' THEN 1 ELSE 2 END, \
                  p.due_date, p.id"
    ))?;
    let rows = stmt.query_map([], |row| map_planned(row, today))?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

/// Запланированные операции с датой в периоде `[from, to]`.
pub fn list_period(
    conn: &Connection,
    from: &str,
    to: &str,
    today: &str,
) -> MonetaResult<Vec<PlannedOperation>> {
    validation::validate_date(from)?;
    validation::validate_date(to)?;
    let mut stmt = conn.prepare(&format!(
        "SELECT {PLANNED_COLUMNS} {PLANNED_FROM} \
         WHERE p.due_date BETWEEN ?1 AND ?2 \
         ORDER BY p.due_date, p.id"
    ))?;
    let rows = stmt.query_map(params![from, to], |row| map_planned(row, today))?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

fn validate_input(conn: &Connection, input: &PlannedInput) -> MonetaResult<()> {
    validation::validate_type(&input.tx_type)?;
    validation::validate_date(&input.due_date)?;
    if input.title.trim().chars().count() > 80 {
        return Err(MonetaError::msg("Название не длиннее 80 символов"));
    }
    let category_type: String = conn
        .query_row(
            "SELECT type FROM categories WHERE id = ?1",
            params![input.category_id],
            |row| row.get(0),
        )
        .map_err(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => MonetaError::msg("Категория не найдена"),
            other => other.into(),
        })?;
    if category_type != input.tx_type {
        return Err(MonetaError::msg(
            "Тип операции не совпадает с типом выбранной категории",
        ));
    }
    crate::accounts::resolve_account(conn, input.account_id)?;
    Ok(())
}

/// Создаёт запланированную операцию.
pub fn create(conn: &Connection, input: &PlannedInput) -> MonetaResult<PlannedOperation> {
    validate_input(conn, input)?;
    let amount_minor = validation::parse_amount(&input.amount_rubles)?;
    let title = validation::sanitize_note(&input.title);
    let note = validation::sanitize_note(&input.note);
    conn.execute(
        "INSERT INTO planned_operations \
         (kind, title, category_id, amount_minor, account_id, due_date, note) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            input.tx_type,
            title,
            input.category_id,
            amount_minor,
            input.account_id,
            input.due_date,
            note
        ],
    )?;
    let today = today_of(conn);
    get_by_id(conn, conn.last_insert_rowid(), &today)
}

/// Изменяет запланированную операцию. Выполненные и отменённые записи
/// править нельзя — фактический итог уже зафиксирован.
pub fn update(conn: &Connection, id: i64, input: &PlannedInput) -> MonetaResult<PlannedOperation> {
    let today = today_of(conn);
    let existing = get_by_id(conn, id, &today)?;
    if existing.status != "planned" {
        return Err(MonetaError::msg(
            "Выполненную или отменённую запись нельзя изменить",
        ));
    }
    validate_input(conn, input)?;
    let amount_minor = validation::parse_amount(&input.amount_rubles)?;
    let title = validation::sanitize_note(&input.title);
    let note = validation::sanitize_note(&input.note);
    let affected = conn.execute(
        "UPDATE planned_operations SET kind=?1, title=?2, category_id=?3, amount_minor=?4, \
         account_id=?5, due_date=?6, note=?7, transaction_id=NULL, \
         updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?8",
        params![
            input.tx_type,
            title,
            input.category_id,
            amount_minor,
            input.account_id,
            input.due_date,
            note,
            id
        ],
    )?;
    if affected == 0 {
        return Err(MonetaError::msg("Запланированная операция не найдена"));
    }
    get_by_id(conn, id, &today)
}

/// Удаляет запись. Выполненную удалять нельзя: она хранит ссылку на
/// фактическую операцию, удаляется только сама операция.
pub fn delete(conn: &Connection, id: i64) -> MonetaResult<bool> {
    let today = today_of(conn);
    let existing = get_by_id(conn, id, &today)?;
    if existing.status == "done" {
        return Err(MonetaError::msg(
            "Выполненная запись удаляется вместе со своей операцией в истории операций",
        ));
    }
    let affected = conn.execute("DELETE FROM planned_operations WHERE id = ?1", params![id])?;
    Ok(affected > 0)
}

/// Меняет статус вручную: planned ↔ cancelled. Статус done выставляется
/// только подтверждением (`confirm`) — оно создаёт фактическую операцию.
pub fn set_status(conn: &Connection, id: i64, status: &str) -> MonetaResult<PlannedOperation> {
    let today = today_of(conn);
    let existing = get_by_id(conn, id, &today)?;
    if !matches!(status, "planned" | "cancelled") {
        return Err(MonetaError::msg(
            "Доступны только статусы «ожидается» и «отменено»; выполнение — через подтверждение",
        ));
    }
    if existing.status == "done" {
        return Err(MonetaError::msg("Выполненную запись нельзя отменить"));
    }
    conn.execute(
        "UPDATE planned_operations SET status=?1, \
         updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?2",
        params![status, id],
    )?;
    get_by_id(conn, id, &today)
}

/// Подтверждает запланированную операцию: создаёт фактическую операцию
/// (расход или доход) на счёте записи и помечает запись выполненной.
///
/// Подтверждать можно записи со статусом planned (в том числе просроченные
/// и наступившие). Фактическая операция датируется датой подтверждения,
/// а не датой ожидания: она отражает реальный момент движения денег.
/// Всё выполняется в одной транзакции.
pub fn confirm(conn: &Connection, id: i64, today: &str) -> MonetaResult<PlannedOperation> {
    validation::validate_date(today)?;
    conn.execute_batch("BEGIN")?;
    let result = (|| -> MonetaResult<PlannedOperation> {
        let existing = get_by_id(conn, id, today)?;
        if existing.status != "planned" {
            return Err(MonetaError::msg(
                "Подтвердить можно только запись со статусом «ожидается»",
            ));
        }
        let account_id = crate::accounts::resolve_account(conn, existing.account_id)?;
        let note = if existing.note.is_empty() {
            existing.title.clone()
        } else if existing.title.is_empty() {
            existing.note.clone()
        } else {
            format!("{} — {}", existing.title, existing.note)
        };
        let tx = crate::transactions::create(
            conn,
            &crate::transactions::TransactionInput {
                tx_type: existing.tx_type.clone(),
                category_id: existing.category_id,
                amount_rubles: existing.amount_rubles.to_string(),
                date: today.to_string(),
                note,
                account_id: Some(account_id),
            },
        )?;
        conn.execute(
            "UPDATE planned_operations SET status='done', transaction_id=?1, \
             updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?2",
            params![tx.id, id],
        )?;
        get_by_id(conn, id, today)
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

/// Сегодняшняя дата из системного контекста — доменный слой получает её
/// параметром; здесь значение по умолчанию для команд без явной даты.
/// Совпадает с датой UTC только в UTC: команды Tauri передают локальную.
fn today_of(_conn: &Connection) -> String {
    // Внутри ядра дата «сегодня» приходит из снаружи; для обратных
    // вызовов get_by_id после мутаций достаточно UTC-дня — расхождение
    // возможно только в первые часы суток восточнее UTC и лишь для
    // отображения, не для записи.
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

    fn input(kind: &str, cat: i64, amount: &str, due: &str) -> PlannedInput {
        PlannedInput {
            tx_type: kind.to_string(),
            title: "Аренда квартиры".to_string(),
            category_id: cat,
            amount_rubles: amount.to_string(),
            account_id: None,
            due_date: due.to_string(),
            note: "".to_string(),
        }
    }

    #[test]
    fn create_list_and_effective_statuses() {
        let conn = open_in_memory().unwrap();
        let salary = category(&conn, "Зарплата");
        let housing = category(&conn, "Жильё");
        create(&conn, &input("income", salary, "80000", "2027-01-05")).unwrap();
        create(&conn, &input("expense", housing, "30000", "2026-12-23")).unwrap();
        create(&conn, &input("expense", housing, "30000", "2026-12-01")).unwrap();

        let items = list(&conn, "2026-12-23").unwrap();
        assert_eq!(items.len(), 3);
        // Статусы: будущая — planned, сегодняшняя — due, прошедшая — overdue.
        assert_eq!(items[0].effective_status, "overdue");
        assert_eq!(items[1].effective_status, "due");
        assert_eq!(items[2].effective_status, "planned");

        let period = list_period(&conn, "2026-12-01", "2026-12-31", "2026-12-23").unwrap();
        assert_eq!(period.len(), 2);
    }

    #[test]
    fn validation_rejects_bad_input() {
        let conn = open_in_memory().unwrap();
        let salary = category(&conn, "Зарплата");
        // Тип категории не совпадает с типом операции.
        assert!(create(&conn, &input("expense", salary, "100", "2026-12-23")).is_err());
        // Некорректная дата.
        assert!(create(&conn, &input("income", salary, "100", "2026-13-40")).is_err());
        // Некорректная сумма.
        assert!(create(&conn, &input("income", salary, "-5", "2026-12-23")).is_err());
        // Несуществующая категория.
        assert!(create(&conn, &input("income", 9999, "100", "2026-12-23")).is_err());
    }

    #[test]
    fn confirm_creates_actual_transaction() {
        let conn = open_in_memory().unwrap();
        let salary = category(&conn, "Зарплата");
        let planned = create(&conn, &input("income", salary, "80000", "2026-12-23")).unwrap();

        let confirmed = confirm(&conn, planned.id, "2026-12-24").unwrap();
        assert_eq!(confirmed.status, "done");
        assert_eq!(confirmed.effective_status, "done");
        assert!(confirmed.transaction_id.is_some());

        // Фактическая операция создана: тип, сумма, дата подтверждения.
        let tx: (String, i64, String) = conn
            .query_row(
                "SELECT type, amount_minor, transaction_date FROM transactions WHERE id = ?1",
                params![confirmed.transaction_id.unwrap()],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(tx.0, "income");
        assert_eq!(tx.1, 8_000_000);
        assert_eq!(tx.2, "2026-12-24");

        // Повторное подтверждение отклоняется.
        assert!(confirm(&conn, planned.id, "2026-12-25").is_err());
        // Выполненную нельзя править или удалить.
        assert!(delete(&conn, planned.id).is_err());
        assert!(set_status(&conn, planned.id, "cancelled").is_err());
    }

    #[test]
    fn cancel_and_revert() {
        let conn = open_in_memory().unwrap();
        let housing = category(&conn, "Жильё");
        let planned = create(&conn, &input("expense", housing, "30000", "2027-01-10")).unwrap();

        let cancelled = set_status(&conn, planned.id, "cancelled").unwrap();
        assert_eq!(cancelled.status, "cancelled");
        // Отменённую можно вернуть в ожидание.
        let reverted = set_status(&conn, planned.id, "planned").unwrap();
        assert_eq!(reverted.status, "planned");

        // Правка будущей записи работает и не сбрасывает связь.
        let mut updated_input = input("expense", housing, "35000", "2027-01-12");
        let updated = update(&conn, planned.id, &updated_input).unwrap();
        assert_eq!(updated.amount_minor, 3_500_000);
        assert_eq!(updated.due_date, "2027-01-12");

        // Удаление ожидаемой записи работает.
        updated_input.amount_rubles = "35000".to_string();
        assert!(delete(&conn, planned.id).unwrap());
        assert!(list(&conn, "2026-12-23").unwrap().is_empty());
    }
}
