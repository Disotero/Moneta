//! Шаблоны операций: быстрые записи для часто повторяющихся покупок.
//!
//! Шаблон хранит тип, категорию, счёт, фиксированную сумму (может быть
//! не задана — тогда сумма спрашивается при применении) и заметку.
//! Применение создаёт фактическую операцию на выбранную дату — шаблон
//! никогда не создаёт операций сам.

use rusqlite::{params, Connection, Row};
use serde::{Deserialize, Serialize};

use crate::error::{MonetaError, MonetaResult};
use crate::validation;

/// Шаблон операции в представлении frontend.
#[derive(Debug, Serialize)]
pub struct OperationTemplate {
    pub id: i64,
    pub name: String,
    #[serde(rename = "type")]
    pub tx_type: String,
    pub category_id: i64,
    pub category_name: String,
    pub icon: String,
    pub color: String,
    pub account_id: Option<i64>,
    pub account_name: Option<String>,
    /// Фиксированная сумма, копейки; None — спрашивать при применении.
    pub amount_minor: Option<i64>,
    pub amount_rubles: Option<f64>,
    pub note: String,
    pub created_at: String,
    pub updated_at: String,
}

/// Данные для создания/изменения шаблона.
#[derive(Debug, Deserialize)]
pub struct TemplateInput {
    pub name: String,
    #[serde(rename = "type")]
    pub tx_type: String,
    pub category_id: i64,
    #[serde(default)]
    pub account_id: Option<i64>,
    /// Сумма строкой; пустая строка — сумма не фиксируется.
    pub amount_rubles: Option<String>,
    #[serde(default)]
    pub note: String,
}

const TEMPLATE_COLUMNS: &str = "t.id, t.name, t.kind, t.category_id, c.name, c.icon, c.color, \
     t.account_id, a.name, t.amount_minor, t.note, t.created_at, t.updated_at";

fn map_template(row: &Row<'_>) -> rusqlite::Result<OperationTemplate> {
    let amount_minor: Option<i64> = row.get(9)?;
    Ok(OperationTemplate {
        id: row.get(0)?,
        name: row.get(1)?,
        tx_type: row.get(2)?,
        category_id: row.get(3)?,
        category_name: row.get(4)?,
        icon: row.get(5)?,
        color: row.get(6)?,
        account_id: row.get(7)?,
        account_name: row.get(8)?,
        amount_minor,
        amount_rubles: amount_minor.map(|m| m as f64 / 100.0),
        note: row.get(10)?,
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
    })
}

const TEMPLATE_FROM: &str = "FROM operation_templates t \
     JOIN categories c ON c.id = t.category_id \
     LEFT JOIN accounts a ON a.id = t.account_id";

fn get_by_id(conn: &Connection, id: i64) -> MonetaResult<OperationTemplate> {
    conn.query_row(
        &format!("SELECT {TEMPLATE_COLUMNS} {TEMPLATE_FROM} WHERE t.id = ?1"),
        params![id],
        map_template,
    )
    .map_err(|err| match err {
        rusqlite::Error::QueryReturnedNoRows => MonetaError::msg("Шаблон не найден"),
        other => other.into(),
    })
}

/// Все шаблоны: по имени.
pub fn list(conn: &Connection) -> MonetaResult<Vec<OperationTemplate>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {TEMPLATE_COLUMNS} {TEMPLATE_FROM} ORDER BY t.name COLLATE NOCASE, t.id"
    ))?;
    let rows = stmt.query_map([], map_template)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

fn validate_input(conn: &Connection, input: &TemplateInput) -> MonetaResult<()> {
    validation::validate_type(&input.tx_type)?;
    let name = input.name.trim();
    if name.is_empty() || name.chars().count() > 60 {
        return Err(MonetaError::msg("Имя шаблона — от 1 до 60 символов"));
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
            "Тип шаблона не совпадает с типом выбранной категории",
        ));
    }
    crate::accounts::resolve_account(conn, input.account_id)?;
    if let Some(amount) = &input.amount_rubles {
        if !amount.trim().is_empty() {
            validation::parse_amount(amount)?;
        }
    }
    Ok(())
}

/// Создаёт шаблон.
pub fn create(conn: &Connection, input: &TemplateInput) -> MonetaResult<OperationTemplate> {
    validate_input(conn, input)?;
    let amount = parse_optional_amount(input.amount_rubles.as_deref())?;
    conn.execute(
        "INSERT INTO operation_templates (name, kind, category_id, account_id, amount_minor, note) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            input.name.trim(),
            input.tx_type,
            input.category_id,
            input.account_id,
            amount,
            validation::sanitize_note(&input.note)
        ],
    )?;
    get_by_id(conn, conn.last_insert_rowid())
}

/// Изменяет шаблон.
pub fn update(
    conn: &Connection,
    id: i64,
    input: &TemplateInput,
) -> MonetaResult<OperationTemplate> {
    validate_input(conn, input)?;
    let amount = parse_optional_amount(input.amount_rubles.as_deref())?;
    let affected = conn.execute(
        "UPDATE operation_templates SET name=?1, kind=?2, category_id=?3, account_id=?4, \
         amount_minor=?5, note=?6, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?7",
        params![
            input.name.trim(),
            input.tx_type,
            input.category_id,
            input.account_id,
            amount,
            validation::sanitize_note(&input.note),
            id
        ],
    )?;
    if affected == 0 {
        return Err(MonetaError::msg("Шаблон не найден"));
    }
    get_by_id(conn, id)
}

fn parse_optional_amount(text: Option<&str>) -> MonetaResult<Option<i64>> {
    match text {
        Some(value) if !value.trim().is_empty() => Ok(Some(validation::parse_amount(value)?)),
        _ => Ok(None),
    }
}

/// Удаляет шаблон.
pub fn delete(conn: &Connection, id: i64) -> MonetaResult<bool> {
    let affected = conn.execute("DELETE FROM operation_templates WHERE id = ?1", params![id])?;
    Ok(affected > 0)
}

/// Данные применения шаблона: фактическая операция на выбранную дату.
#[derive(Debug, Deserialize)]
pub struct ApplyTemplateInput {
    pub template_id: i64,
    /// Дата операции YYYY-MM-DD; по умолчанию — сегодня.
    #[serde(default)]
    pub date: Option<String>,
    /// Сумма, если у шаблона нет фиксированной.
    #[serde(default)]
    pub amount_rubles: Option<String>,
}

/// Применяет шаблон: создаёт фактическую операцию.
pub fn apply(
    conn: &Connection,
    input: &ApplyTemplateInput,
) -> MonetaResult<crate::transactions::Transaction> {
    let template = get_by_id(conn, input.template_id)?;
    let amount_rubles = match (template.amount_minor, input.amount_rubles.as_deref()) {
        (Some(minor), None) => format!("{:.2}", minor as f64 / 100.0),
        (Some(_), Some(text)) if !text.trim().is_empty() => text.trim().to_string(),
        (None, Some(text)) if !text.trim().is_empty() => text.trim().to_string(),
        _ => {
            return Err(MonetaError::msg(
                "У шаблона нет фиксированной суммы — укажите сумму при применении",
            ))
        }
    };
    let date = match &input.date {
        Some(date) => {
            validation::validate_date(date)?;
            date.clone()
        }
        None => {
            let secs = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            crate::analytics::date_from_epoch((secs / 86_400) as i64)
        }
    };
    crate::transactions::create(
        conn,
        &crate::transactions::TransactionInput {
            tx_type: template.tx_type,
            category_id: template.category_id,
            amount_rubles,
            date,
            note: template.note,
            account_id: template.account_id,
        },
    )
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
    fn template_crud_and_apply() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        let input = TemplateInput {
            name: "Кофе с собой".into(),
            tx_type: "expense".into(),
            category_id: food,
            account_id: None,
            amount_rubles: Some("350".into()),
            note: "утренний кофе".into(),
        };
        let template = create(&conn, &input).unwrap();
        assert_eq!(template.amount_minor, Some(35_000));
        assert_eq!(template.category_name, "Продукты");

        // Применение: фактическая операция с суммой шаблона.
        let tx = apply(
            &conn,
            &ApplyTemplateInput {
                template_id: template.id,
                date: Some("2026-12-24".into()),
                amount_rubles: None,
            },
        )
        .unwrap();
        assert_eq!(tx.amount_minor, 35_000);
        assert_eq!(tx.date, "2026-12-24");
        assert_eq!(tx.note, "утренний кофе");

        // Переопределение суммы при применении.
        let tx2 = apply(
            &conn,
            &ApplyTemplateInput {
                template_id: template.id,
                date: None,
                amount_rubles: Some("500,25".into()),
            },
        )
        .unwrap();
        assert_eq!(tx2.amount_minor, 50_025);

        // Правка и удаление.
        let updated = update(
            &conn,
            template.id,
            &TemplateInput {
                name: "Кофе".into(),
                tx_type: "expense".into(),
                category_id: food,
                account_id: None,
                amount_rubles: None,
                note: "".into(),
            },
        )
        .unwrap();
        assert_eq!(updated.amount_minor, None);
        assert!(delete(&conn, template.id).unwrap());
        assert!(list(&conn).unwrap().is_empty());

        // Применение шаблона без суммы требует сумму.
        let no_amount = create(
            &conn,
            &TemplateInput {
                name: "Заправка".into(),
                tx_type: "expense".into(),
                category_id: food,
                account_id: None,
                amount_rubles: None,
                note: "".into(),
            },
        )
        .unwrap();
        let err = apply(
            &conn,
            &ApplyTemplateInput {
                template_id: no_amount.id,
                date: None,
                amount_rubles: None,
            },
        );
        assert!(err.is_err());
    }

    #[test]
    fn validation_rejects_bad_templates() {
        let conn = open_in_memory().unwrap();
        let salary = category(&conn, "Зарплата");
        // Тип категории не совпадает.
        assert!(create(
            &conn,
            &TemplateInput {
                name: "Премия".into(),
                tx_type: "expense".into(),
                category_id: salary,
                account_id: None,
                amount_rubles: None,
                note: "".into(),
            }
        )
        .is_err());
        // Пустое имя.
        assert!(create(
            &conn,
            &TemplateInput {
                name: "".into(),
                tx_type: "income".into(),
                category_id: salary,
                account_id: None,
                amount_rubles: None,
                note: "".into(),
            }
        )
        .is_err());
    }
}
