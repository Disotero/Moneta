//! Категории: создание, переименование, смена иконки/цвета, скрытие, удаление
//! с безопасным переносом операций в другую категорию.

use rusqlite::{params, Connection, Row};
use serde::{Deserialize, Serialize};

use crate::error::{MonetaError, MonetaResult};
use crate::validation;

/// Категория в представлении frontend.
#[derive(Debug, Serialize)]
pub struct Category {
    pub id: i64,
    pub name: String,
    #[serde(rename = "type")]
    pub cat_type: String,
    pub icon: String,
    pub color: String,
    pub is_default: bool,
    pub is_hidden: bool,
    pub sort_order: i64,
}

/// Данные для создания/изменения категории.
#[derive(Debug, Deserialize)]
pub struct CategoryInput {
    pub name: String,
    #[serde(rename = "type")]
    pub cat_type: String,
    pub icon: String,
    pub color: String,
}

/// Порядок сортировки для интерфейса: по `sort_order`, затем по имени.
const ORDER_BY: &str = " ORDER BY sort_order, name";

fn map_category(row: &Row<'_>) -> rusqlite::Result<Category> {
    Ok(Category {
        id: row.get(0)?,
        name: row.get(1)?,
        cat_type: row.get(2)?,
        icon: row.get(3)?,
        color: row.get(4)?,
        is_default: row.get::<_, i64>(5)? != 0,
        is_hidden: row.get::<_, i64>(6)? != 0,
        sort_order: row.get(7)?,
    })
}

const CATEGORY_COLUMNS: &str = "id, name, type, icon, color, is_default, is_hidden, sort_order";

/// Все категории (включая скрытые — управлению категориями они нужны).
pub fn list(conn: &Connection) -> MonetaResult<Vec<Category>> {
    let sql = format!("SELECT {CATEGORY_COLUMNS} FROM categories{ORDER_BY}");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], map_category)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

/// Категории одного типа для интерфейса, исключая скрытые.
pub fn list_visible(conn: &Connection, cat_type: &str) -> MonetaResult<Vec<Category>> {
    validation::validate_type(cat_type)?;
    let sql = format!(
        "SELECT {CATEGORY_COLUMNS} FROM categories WHERE type = ?1 AND is_hidden = 0{ORDER_BY}"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![cat_type], map_category)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

fn get_by_id(conn: &Connection, id: i64) -> MonetaResult<Category> {
    let sql = format!("SELECT {CATEGORY_COLUMNS} FROM categories WHERE id = ?1");
    conn.query_row(&sql, params![id], map_category)
        .map_err(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => MonetaError::msg("Категория не найдена"),
            other => other.into(),
        })
}

/// Создаёт категорию. Дубликаты названий одного типа запрещены.
pub fn create(conn: &Connection, input: &CategoryInput) -> MonetaResult<Category> {
    let name = validation::validate_category_name(&input.name)?;
    validation::validate_type(&input.cat_type)?;
    let icon = validation::validate_icon(&input.icon)?;
    let color = validation::validate_color(&input.color)?;
    ensure_unique_name(conn, &name, &input.cat_type, None)?;

    let next_order: i64 = conn.query_row(
        "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM categories",
        [],
        |r| r.get(0),
    )?;
    conn.execute(
        "INSERT INTO categories (name, type, icon, color, is_default, sort_order) \
         VALUES (?1, ?2, ?3, ?4, 0, ?5)",
        params![name, input.cat_type, icon, color, next_order],
    )?;
    get_by_id(conn, conn.last_insert_rowid())
}

/// Переименовывает категорию и/или меняет иконку и цвет.
pub fn update(conn: &Connection, id: i64, input: &CategoryInput) -> MonetaResult<Category> {
    let existing = get_by_id(conn, id)?;
    let name = validation::validate_category_name(&input.name)?;
    let icon = validation::validate_icon(&input.icon)?;
    let color = validation::validate_color(&input.color)?;

    // Тип менять нельзя: на категорию могут ссылаться операции.
    if input.cat_type != existing.cat_type {
        return Err(MonetaError::msg(
            "Тип существующей категории изменить нельзя",
        ));
    }
    ensure_unique_name(conn, &name, &existing.cat_type, Some(id))?;

    conn.execute(
        "UPDATE categories SET name = ?1, icon = ?2, color = ?3 WHERE id = ?4",
        params![name, icon, color, id],
    )?;
    get_by_id(conn, id)
}

/// Скрывает/возвращает категорию в интерфейсах выбора.
pub fn set_hidden(conn: &Connection, id: i64, hidden: bool) -> MonetaResult<Category> {
    let affected = conn.execute(
        "UPDATE categories SET is_hidden = ?1 WHERE id = ?2",
        params![hidden as i64, id],
    )?;
    if affected == 0 {
        return Err(MonetaError::msg("Категория не найдена"));
    }
    get_by_id(conn, id)
}

/// Результат попытки удаления категории.
#[derive(Debug, Serialize)]
pub struct DeleteCheck {
    /// Можно ли удалить категорию без переноса операций и правил.
    pub can_delete: bool,
    /// Число операций и повторяющихся правил, ссылающихся на категорию.
    pub usage_count: i64,
}

/// Проверяет, что мешает удалению категории: операции и повторяющиеся правила.
pub fn delete_check(conn: &Connection, id: i64) -> MonetaResult<DeleteCheck> {
    let tx_usage: i64 = conn.query_row(
        "SELECT COUNT(*) FROM transactions WHERE category_id = ?1",
        params![id],
        |r| r.get(0),
    )?;
    let recurring_usage: i64 = conn.query_row(
        "SELECT COUNT(*) FROM recurring_transactions WHERE category_id = ?1",
        params![id],
        |r| r.get(0),
    )?;
    let usage = tx_usage + recurring_usage;
    Ok(DeleteCheck {
        can_delete: usage == 0,
        usage_count: usage,
    })
}

/// Удаляет категорию; операции (если есть) переносятся в категорию `move_to`.
///
/// Весь перенос выполняется одной транзакцией: либо всё, либо ничего.
pub fn delete_with_move(conn: &Connection, id: i64, move_to: Option<i64>) -> MonetaResult<()> {
    let existing = get_by_id(conn, id)?;
    let usage = delete_check(conn, id)?.usage_count;

    if usage > 0 {
        let target = match move_to {
            Some(target_id) => target_id,
            None => {
                return Err(MonetaError::msg(format!(
                    "На категорию «{}» ссылаются {} записей (операции и повторяющиеся правила). Выберите категорию для переноса.",
                    existing.name, usage
                )));
            }
        };
        if target == id {
            return Err(MonetaError::msg(
                "Нельзя переносить операции в удаляемую категорию",
            ));
        }
        let target_type: String = conn
            .query_row(
                "SELECT type FROM categories WHERE id = ?1",
                params![target],
                |r| r.get(0),
            )
            .map_err(|err| match err {
                rusqlite::Error::QueryReturnedNoRows => {
                    MonetaError::msg("Категория для переноса не найдена")
                }
                other => other.into(),
            })?;
        if target_type != existing.cat_type {
            return Err(MonetaError::msg(
                "Переносить операции можно только в категорию того же типа",
            ));
        }
        conn.execute_batch("BEGIN")?;
        let result = (|| -> MonetaResult<()> {
            conn.execute(
                "UPDATE transactions SET category_id = ?1 WHERE category_id = ?2",
                params![target, id],
            )?;
            // Повторяющиеся правила ссылаются на категорию с ON DELETE RESTRICT,
            // поэтому переносим и их в одну транзакцию.
            conn.execute(
                "UPDATE recurring_transactions SET category_id = ?1 WHERE category_id = ?2",
                params![target, id],
            )?;
            conn.execute("DELETE FROM categories WHERE id = ?1", params![id])?;
            Ok(())
        })();
        match result {
            Ok(()) => conn.execute_batch("COMMIT")?,
            Err(err) => {
                conn.execute_batch("ROLLBACK")?;
                return Err(err);
            }
        }
    } else {
        conn.execute("DELETE FROM categories WHERE id = ?1", params![id])?;
    }
    Ok(())
}

fn ensure_unique_name(
    conn: &Connection,
    name: &str,
    cat_type: &str,
    exclude_id: Option<i64>,
) -> MonetaResult<()> {
    let count: i64 = match exclude_id {
        Some(id) => conn.query_row(
            "SELECT COUNT(*) FROM categories WHERE name = ?1 AND type = ?2 AND id != ?3",
            params![name, cat_type, id],
            |r| r.get(0),
        )?,
        None => conn.query_row(
            "SELECT COUNT(*) FROM categories WHERE name = ?1 AND type = ?2",
            params![name, cat_type],
            |r| r.get(0),
        )?,
    };
    if count > 0 {
        return Err(MonetaError::msg(format!(
            "Категория «{name}» уже существует ({cat_type})"
        )));
    }
    Ok(())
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

    fn cafe_id(conn: &Connection) -> i64 {
        conn.query_row(
            "SELECT id FROM categories WHERE name='Кафе' AND type='expense'",
            [],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn input(name: &str, cat_type: &str) -> CategoryInput {
        CategoryInput {
            name: name.into(),
            cat_type: cat_type.into(),
            icon: "tag".into(),
            color: "blue".into(),
        }
    }

    #[test]
    fn create_update_duplicate_rejected() {
        let conn = open_in_memory().unwrap();
        let created = create(&conn, &input("Хобби", "expense")).unwrap();
        assert!(!created.is_default);

        // Дубликат по имени и типу запрещён.
        assert!(create(&conn, &input("Хобби", "expense")).is_err());
        // Одноимённая категория другого типа разрешена.
        assert!(create(&conn, &input("Хобби", "income")).is_ok());

        let updated = update(&conn, created.id, &input("Хобби и спорт", "expense")).unwrap();
        assert_eq!(updated.name, "Хобби и спорт");
        // Смена типа запрещена.
        assert!(update(&conn, created.id, &input("Хобби", "income")).is_err());
    }

    #[test]
    fn delete_without_usage_and_with_move() {
        let conn = open_in_memory().unwrap();
        let hobby = create(&conn, &input("Хобби", "expense")).unwrap();

        // Без операций удаление свободное.
        let check = delete_check(&conn, hobby.id).unwrap();
        assert!(check.can_delete);
        assert_eq!(check.usage_count, 0);
        delete_with_move(&conn, hobby.id, None).unwrap();

        // С операциями требуется перенос.
        let food = food_id(&conn);
        transactions::create(
            &conn,
            &TransactionInput {
                tx_type: "expense".into(),
                category_id: food,
                amount_rubles: "100".into(),
                date: "2026-12-01".into(),
                note: "".into(),

                account_id: None,
            },
        )
        .unwrap();
        let check = delete_check(&conn, food).unwrap();
        assert!(!check.can_delete);
        assert_eq!(check.usage_count, 1);
        // Перенос в категорию другого типа запрещён.
        let salary = conn
            .query_row(
                "SELECT id FROM categories WHERE name='Зарплата'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(delete_with_move(&conn, food, Some(salary)).is_err());
        // Успешный перенос.
        delete_with_move(&conn, food, Some(cafe_id(&conn))).unwrap();
        let moved: String = conn
            .query_row(
                "SELECT c.name FROM transactions t JOIN categories c ON c.id=t.category_id",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(moved, "Кафе");
    }

    #[test]
    fn recurring_references_block_and_move() {
        let conn = open_in_memory().unwrap();
        let food = food_id(&conn);
        let cafe = cafe_id(&conn);
        // Правило ссылается на категорию без операций — просто так удалить нельзя.
        crate::recurring::create(
            &conn,
            &crate::recurring::RecurringInput {
                tx_type: "expense".into(),
                category_id: food,
                amount_rubles: "1000".into(),
                note: "".into(),
                frequency: "monthly".into(),
                start_date: "2026-12-01".into(),

                account_id: None,
            },
        )
        .unwrap();
        let check = delete_check(&conn, food).unwrap();
        assert!(!check.can_delete);
        assert_eq!(check.usage_count, 1);

        // Удаление без переноса отклоняется с понятным сообщением.
        assert!(delete_with_move(&conn, food, None).is_err());

        // Перенос в другую категорию того же типа переносит и правило.
        delete_with_move(&conn, food, Some(cafe)).unwrap();
        let rule = crate::recurring::list(&conn).unwrap();
        assert_eq!(rule[0].category_name, "Кафе");
    }

    #[test]
    fn hidden_categories_are_filtered() {
        let conn = open_in_memory().unwrap();
        let visible_before = list_visible(&conn, "expense").unwrap().len();
        set_hidden(&conn, cafe_id(&conn), true).unwrap();
        let visible_after = list_visible(&conn, "expense").unwrap().len();
        assert_eq!(visible_before - visible_after, 1);
        // В полном списке категория остаётся.
        assert_eq!(list(&conn).unwrap().len(), visible_before + 7);
        set_hidden(&conn, cafe_id(&conn), false).unwrap();
        assert_eq!(
            list_visible(&conn, "expense").unwrap().len(),
            visible_before
        );
    }
}
