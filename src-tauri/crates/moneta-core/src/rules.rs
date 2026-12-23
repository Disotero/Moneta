//! Правила автокатегоризации и журнал изменений операций.
//!
//! Правила задаются пользователем: подстрока комментария или конкретный
//! счёт подсказывают категорию в форме операции. Правило имеет приоритет
//! над подсказкой по истории операций; подсказка не подменяет выбор при
//! правке. Журнал фиксирует снимок операции при создании, правке и
//! удалении — по нему интерфейс показывает «как было».

use rusqlite::{params, Connection, Row};
use serde::{Deserialize, Serialize};

use crate::error::{MonetaError, MonetaResult};
use crate::validation;

// ---------- Правила автокатегоризации ----------

/// Правило автокатегоризации.
#[derive(Debug, Serialize)]
pub struct CategorizationRule {
    pub id: i64,
    /// note (подстрока комментария) | account (конкретный счёт).
    pub match_kind: String,
    pub pattern: String,
    pub account_id: Option<i64>,
    pub account_name: Option<String>,
    pub category_id: i64,
    pub category_name: String,
    pub category_type: String,
    pub icon: String,
    pub color: String,
    pub priority: i64,
    pub is_active: bool,
    pub created_at: String,
    pub updated_at: String,
}

/// Данные для создания/изменения правила.
#[derive(Debug, Deserialize)]
pub struct RuleInput {
    pub match_kind: String,
    /// Подстрока комментария для note-правила.
    #[serde(default)]
    pub pattern: String,
    /// Счёт для account-правила.
    #[serde(default)]
    pub account_id: Option<i64>,
    pub category_id: i64,
    #[serde(default)]
    pub priority: i64,
}

const RULE_COLUMNS: &str = "r.id, r.match_kind, r.pattern, r.account_id, a.name, \
     r.category_id, c.name, c.type, c.icon, c.color, r.priority, r.is_active, \
     r.created_at, r.updated_at";

fn map_rule(row: &Row<'_>) -> rusqlite::Result<CategorizationRule> {
    Ok(CategorizationRule {
        id: row.get(0)?,
        match_kind: row.get(1)?,
        pattern: row.get(2)?,
        account_id: row.get(3)?,
        account_name: row.get(4)?,
        category_id: row.get(5)?,
        category_name: row.get(6)?,
        category_type: row.get(7)?,
        icon: row.get(8)?,
        color: row.get(9)?,
        priority: row.get(10)?,
        is_active: row.get::<_, i64>(11)? != 0,
        created_at: row.get(12)?,
        updated_at: row.get(13)?,
    })
}

const RULE_FROM: &str = "FROM categorization_rules r \
     JOIN categories c ON c.id = r.category_id \
     LEFT JOIN accounts a ON a.id = r.account_id";

fn get_by_id(conn: &Connection, id: i64) -> MonetaResult<CategorizationRule> {
    conn.query_row(
        &format!("SELECT {RULE_COLUMNS} {RULE_FROM} WHERE r.id = ?1"),
        params![id],
        map_rule,
    )
    .map_err(|err| match err {
        rusqlite::Error::QueryReturnedNoRows => MonetaError::msg("Правило не найдено"),
        other => other.into(),
    })
}

/// Все правила: по приоритету.
pub fn list(conn: &Connection) -> MonetaResult<Vec<CategorizationRule>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {RULE_COLUMNS} {RULE_FROM} ORDER BY r.priority DESC, r.id"
    ))?;
    let rows = stmt.query_map([], map_rule)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

fn validate_input(conn: &Connection, input: &RuleInput) -> MonetaResult<()> {
    if !matches!(input.match_kind.as_str(), "note" | "account") {
        return Err(MonetaError::msg(
            "Правило сопоставляется по комментариям или по счёту",
        ));
    }
    if input.match_kind == "account" && input.account_id.is_none() {
        return Err(MonetaError::msg("Для правила по счёту выберите счёт"));
    }
    if input.match_kind == "note" {
        let pattern = input.pattern.trim();
        if pattern.is_empty() || pattern.chars().count() > 60 {
            return Err(MonetaError::msg(
                "Подстрока комментария — от 1 до 60 символов",
            ));
        }
    }
    // Категория может быть любого типа: правило подсказывает и доход, и расход.
    let exists: i64 = conn.query_row(
        "SELECT COUNT(*) FROM categories WHERE id = ?1",
        params![input.category_id],
        |r| r.get(0),
    )?;
    if exists == 0 {
        return Err(MonetaError::msg("Категория не найдена"));
    }
    if let Some(account_id) = input.account_id {
        crate::accounts::resolve_account(conn, Some(account_id))?;
    }
    Ok(())
}

/// Создаёт правило.
pub fn create(conn: &Connection, input: &RuleInput) -> MonetaResult<CategorizationRule> {
    validate_input(conn, input)?;
    conn.execute(
        "INSERT INTO categorization_rules (match_kind, pattern, account_id, category_id, priority) \
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            input.match_kind,
            validation::sanitize_note(&input.pattern),
            input.account_id,
            input.category_id,
            input.priority
        ],
    )?;
    get_by_id(conn, conn.last_insert_rowid())
}

/// Изменяет правило.
pub fn update(conn: &Connection, id: i64, input: &RuleInput) -> MonetaResult<CategorizationRule> {
    validate_input(conn, input)?;
    let affected = conn.execute(
        "UPDATE categorization_rules SET match_kind=?1, pattern=?2, account_id=?3, category_id=?4, \
         priority=?5, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?6",
        params![
            input.match_kind,
            validation::sanitize_note(&input.pattern),
            input.account_id,
            input.category_id,
            input.priority,
            id
        ],
    )?;
    if affected == 0 {
        return Err(MonetaError::msg("Правило не найдено"));
    }
    get_by_id(conn, id)
}

/// Включает/выключает правило.
pub fn set_active(conn: &Connection, id: i64, active: bool) -> MonetaResult<CategorizationRule> {
    let affected = conn.execute(
        "UPDATE categorization_rules SET is_active=?1, \
         updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?2",
        params![active as i64, id],
    )?;
    if affected == 0 {
        return Err(MonetaError::msg("Правило не найдено"));
    }
    get_by_id(conn, id)
}

/// Удаляет правило.
pub fn delete(conn: &Connection, id: i64) -> MonetaResult<bool> {
    let affected = conn.execute(
        "DELETE FROM categorization_rules WHERE id = ?1",
        params![id],
    )?;
    Ok(affected > 0)
}

/// Лучшее активное правило для операции: по приоритету. Тип категории
/// правила должен совпадать с типом операции.
pub fn best_rule(
    conn: &Connection,
    tx_type: &str,
    note: &str,
    account_id: Option<i64>,
) -> MonetaResult<Option<CategorizationRule>> {
    let rules = list(conn)?;
    let normalized_note = note.trim().to_lowercase();
    for rule in rules {
        if !rule.is_active || rule.category_type != tx_type {
            continue;
        }
        match rule.match_kind.as_str() {
            // Подстрока паттерна встречается в комментарии (без учёта
            // регистра). Пустой паттерн не может пройти валидацию, но
            // защита от «сопоставления со всем подряд» не помешает.
            "note" => {
                let pattern = rule.pattern.trim().to_lowercase();
                if !normalized_note.is_empty()
                    && !pattern.is_empty()
                    && normalized_note.contains(&pattern)
                {
                    return Ok(Some(rule));
                }
            }
            // Тот же счёт, что в правиле (счёт обязательно задан).
            "account" if rule.account_id == account_id && account_id.is_some() => {
                return Ok(Some(rule));
            }
            _ => {}
        }
    }
    Ok(None)
}

// ---------- Журнал изменений операций ----------

/// Запись журнала изменений.
#[derive(Debug, Serialize)]
pub struct TransactionHistoryEntry {
    pub id: i64,
    pub transaction_id: i64,
    /// created | updated | deleted.
    pub action: String,
    /// Снимок состояния операции (JSON структуры Transaction).
    pub snapshot: String,
    pub changed_at: String,
}

/// Записывает снимок операции в журнал.
pub fn record(
    conn: &Connection,
    transaction_id: i64,
    action: &str,
    snapshot: &str,
) -> MonetaResult<()> {
    if !matches!(action, "created" | "updated" | "deleted") {
        return Err(MonetaError::msg("Неизвестное действие журнала"));
    }
    conn.execute(
        "INSERT INTO transaction_history (transaction_id, action, snapshot) VALUES (?1, ?2, ?3)",
        params![transaction_id, action, snapshot],
    )?;
    Ok(())
}

/// История изменений операции: свежие записи первыми.
pub fn list_history(
    conn: &Connection,
    transaction_id: i64,
) -> MonetaResult<Vec<TransactionHistoryEntry>> {
    let mut stmt = conn.prepare(
        "SELECT id, transaction_id, action, snapshot, changed_at \
         FROM transaction_history WHERE transaction_id = ?1 \
         ORDER BY id DESC LIMIT 50",
    )?;
    let rows = stmt.query_map(params![transaction_id], |row| {
        Ok(TransactionHistoryEntry {
            id: row.get(0)?,
            transaction_id: row.get(1)?,
            action: row.get(2)?,
            snapshot: row.get(3)?,
            changed_at: row.get(4)?,
        })
    })?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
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

    #[test]
    fn rules_crud_and_best_match() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        let cafe = category(&conn, "Кафе");

        let note_rule = create(
            &conn,
            &RuleInput {
                match_kind: "note".into(),
                pattern: "пятёрочка".into(),
                account_id: None,
                category_id: food,
                priority: 10,
            },
        )
        .unwrap();
        let card_id: i64 = conn
            .query_row("SELECT id FROM accounts WHERE name='Карта'", [], |r| {
                r.get(0)
            })
            .unwrap();
        let account_rule = create(
            &conn,
            &RuleInput {
                match_kind: "account".into(),
                pattern: "".into(),
                account_id: Some(card_id), // «Карта»
                category_id: cafe,
                priority: 5,
            },
        )
        .unwrap();

        // Правило по заметке срабатывает без учёта регистра.
        let best = best_rule(&conn, "expense", "Пятёрочка молоко", None)
            .unwrap()
            .unwrap();
        assert_eq!(best.id, note_rule.id);
        assert_eq!(best.category_id, food);

        // Правило по счёту срабатывает на его счёт.
        let best = best_rule(&conn, "expense", "кофе", Some(card_id))
            .unwrap()
            .unwrap();
        assert_eq!(best.id, account_rule.id);

        // Сначала приоритет: правило с большим priority выигрывает.
        create(
            &conn,
            &RuleInput {
                match_kind: "note".into(),
                pattern: "пятёрочка".into(),
                account_id: None,
                category_id: cafe,
                priority: 20,
            },
        )
        .unwrap();
        let best = best_rule(&conn, "expense", "пятёрочка", None)
            .unwrap()
            .unwrap();
        assert_eq!(best.category_id, cafe);

        // Отключённое правило не подсказывает.
        set_active(&conn, account_rule.id, false).unwrap();
        assert!(best_rule(&conn, "expense", "кофе", Some(card_id))
            .unwrap()
            .is_none());

        // Валидация.
        assert!(create(
            &conn,
            &RuleInput {
                match_kind: "note".into(),
                pattern: "".into(),
                account_id: None,
                category_id: food,
                priority: 0,
            }
        )
        .is_err());
        assert!(create(
            &conn,
            &RuleInput {
                match_kind: "account".into(),
                pattern: "".into(),
                account_id: None,
                category_id: food,
                priority: 0,
            }
        )
        .is_err());
        assert!(delete(&conn, note_rule.id).unwrap());
    }

    #[test]
    fn history_records_changes() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        let tx = crate::transactions::create(
            &conn,
            &crate::transactions::TransactionInput {
                tx_type: "expense".into(),
                category_id: food,
                amount_rubles: "100".into(),
                date: "2026-12-10".into(),
                note: "было".into(),
                account_id: None,
            },
        )
        .unwrap();

        // Создание записано (в transactions::create).
        let entries = list_history(&conn, tx.id).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].action, "created");
        assert!(entries[0].snapshot.contains("\"amount_minor\":10000"));

        // Правка записывает снимок ДО изменения.
        crate::transactions::update(
            &conn,
            tx.id,
            &crate::transactions::TransactionInput {
                tx_type: "expense".into(),
                category_id: food,
                amount_rubles: "250".into(),
                date: "2026-12-10".into(),
                note: "стало".into(),
                account_id: None,
            },
        )
        .unwrap();
        let entries = list_history(&conn, tx.id).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].action, "updated");
        assert!(
            entries[0].snapshot.contains("\"amount_minor\":10000"),
            "снимок старого значения"
        );
        assert!(entries[1].action == "created");
    }

    #[test]
    fn deletion_records_snapshot() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        let tx = crate::transactions::create(
            &conn,
            &crate::transactions::TransactionInput {
                tx_type: "expense".into(),
                category_id: food,
                amount_rubles: "300".into(),
                date: "2026-12-10".into(),
                note: "к удалению".into(),
                account_id: None,
            },
        )
        .unwrap();
        crate::transactions::delete(&conn, tx.id).unwrap();
        let entries = list_history(&conn, tx.id).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].action, "deleted");
        assert!(entries[0].snapshot.contains("к удалению"));
    }
}
