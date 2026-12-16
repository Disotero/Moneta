//! Операции (транзакции): CRUD, фильтрация по периоду/типу/категории, поиск.
//!
//! Все суммы хранятся целыми копейками (`amount_minor`), поэтому конвертация
//! рублей в копейки идёт через парсинг строки и не касается float-арифметики.

use rusqlite::{params, types::Value, Connection, Row};
use serde::{Deserialize, Serialize};

use crate::error::{MonetaError, MonetaResult};
use crate::validation;

/// Операция в представлении frontend.
#[derive(Debug, Serialize)]
pub struct Transaction {
    pub id: i64,
    #[serde(rename = "type")]
    pub tx_type: String,
    pub category_id: i64,
    pub category_name: String,
    pub icon: String,
    pub color: String,
    /// Счёт операции.
    pub account_id: i64,
    pub account_name: String,
    /// Точная сумма в копейках — источник истины.
    pub amount_minor: i64,
    /// Рубли для отображения (производное от `amount_minor`).
    pub amount_rubles: f64,
    /// Дата операции, YYYY-MM-DD.
    pub date: String,
    pub note: String,
    pub created_at: String,
    pub updated_at: String,
}

/// Данные для создания/редактирования операции.
///
/// `amount_rubles` приходит строкой из интерфейса, чтобы избежать
/// ошибок двоичного представления float при передаче через IPC.
/// `account_id = None` означает счёт по умолчанию.
#[derive(Debug, Deserialize)]
pub struct TransactionInput {
    #[serde(rename = "type")]
    pub tx_type: String,
    pub category_id: i64,
    pub amount_rubles: String,
    /// Дата операции, YYYY-MM-DD.
    pub date: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub account_id: Option<i64>,
}

/// Фильтр списка операций. Поля `None` означают «любое значение».
#[derive(Debug, Default, Deserialize)]
pub struct TransactionFilter {
    /// Начало периода включительно (YYYY-MM-DD).
    pub date_from: Option<String>,
    /// Конец периода включительно (YYYY-MM-DD).
    pub date_to: Option<String>,
    /// income | expense.
    #[serde(rename = "type")]
    pub tx_type: Option<String>,
    pub category_id: Option<i64>,
    /// Подстрока в названии категории или комментарии.
    pub search: Option<String>,
    /// Счёт операции.
    pub account_id: Option<i64>,
}

/// Возвращает операции, отсортированные по дате по убыванию, затем по id.
pub fn list(conn: &Connection, filter: &TransactionFilter) -> MonetaResult<Vec<Transaction>> {
    validation::validate_filter(filter)?;

    let mut sql = String::from(
        "SELECT t.id, t.type, t.category_id, c.name, c.icon, c.color, \
         t.account_id, a.name, t.amount_minor, t.transaction_date, t.note, t.created_at, t.updated_at \
         FROM transactions t \
         JOIN categories c ON c.id = t.category_id \
         JOIN accounts a ON a.id = t.account_id WHERE 1=1",
    );
    let mut values: Vec<Value> = Vec::new();
    fn push(values: &mut Vec<Value>, sql: &mut String, cond: &str, v: Value) {
        sql.push_str(&format!(" AND {cond}"));
        values.push(v);
    }

    if let Some(from) = &filter.date_from {
        push(
            &mut values,
            &mut sql,
            "t.transaction_date >= ?",
            Value::from(from.clone()),
        );
    }
    if let Some(to) = &filter.date_to {
        push(
            &mut values,
            &mut sql,
            "t.transaction_date <= ?",
            Value::from(to.clone()),
        );
    }
    if let Some(tx_type) = &filter.tx_type {
        push(
            &mut values,
            &mut sql,
            "t.type = ?",
            Value::from(tx_type.clone()),
        );
    }
    if let Some(category_id) = filter.category_id {
        push(
            &mut values,
            &mut sql,
            "t.category_id = ?",
            Value::from(category_id),
        );
    }
    if let Some(account_id) = filter.account_id {
        push(
            &mut values,
            &mut sql,
            "t.account_id = ?",
            Value::from(account_id),
        );
    }
    if let Some(search) = filter
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        // SQLite LIKE регистронезависим только для ASCII, поэтому для
        // кириллицы сравниваем через lower() с обеих сторон — иначе поиск
        // «прод» не находил категорию «Продукты».
        let lowered = search.to_lowercase();
        let pattern = Value::from(format_like(&lowered));
        sql.push_str(" AND (lower(c.name) LIKE ? ESCAPE '\\' OR lower(t.note) LIKE ? ESCAPE '\\')");
        values.push(pattern);
        values.push(Value::from(format_like(&lowered)));
    }
    sql.push_str(" ORDER BY t.transaction_date DESC, t.id DESC");

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(values.iter()), map_transaction)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

/// Возвращает операцию по id.
pub fn get(conn: &Connection, id: i64) -> MonetaResult<Transaction> {
    conn.query_row(
        "SELECT t.id, t.type, t.category_id, c.name, c.icon, c.color, \
         t.account_id, a.name, t.amount_minor, t.transaction_date, t.note, t.created_at, t.updated_at \
         FROM transactions t \
         JOIN categories c ON c.id = t.category_id \
         JOIN accounts a ON a.id = t.account_id WHERE t.id = ?1",
        params![id],
        map_transaction,
    )
    .map_err(|err| match err {
        rusqlite::Error::QueryReturnedNoRows => MonetaError::msg("Операция не найдена"),
        other => other.into(),
    })
}

/// Добавляет операцию и возвращает её же с присвоенным id.
pub fn create(conn: &Connection, input: &TransactionInput) -> MonetaResult<Transaction> {
    let amount_minor = validation::parse_amount(&input.amount_rubles)?;
    validation::validate_type(&input.tx_type)?;
    validation::validate_date(&input.date)?;
    let note = validation::sanitize_note(&input.note);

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
    let account_id = crate::accounts::resolve_account(conn, input.account_id)?;

    conn.execute(
        "INSERT INTO transactions (type, category_id, account_id, amount_minor, transaction_date, note) \
         VALUES (?1, ?2, ?6, ?3, ?4, ?5)",
        params![
            input.tx_type,
            input.category_id,
            amount_minor,
            input.date,
            note,
            account_id
        ],
    )?;
    get(conn, conn.last_insert_rowid())
}

/// Обновляет операцию целиком и возвращает обновлённую версию.
pub fn update(conn: &Connection, id: i64, input: &TransactionInput) -> MonetaResult<Transaction> {
    let amount_minor = validation::parse_amount(&input.amount_rubles)?;
    validation::validate_type(&input.tx_type)?;
    validation::validate_date(&input.date)?;
    let note = validation::sanitize_note(&input.note);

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
    let account_id = crate::accounts::resolve_account(conn, input.account_id)?;

    let affected = conn.execute(
        "UPDATE transactions SET type=?1, category_id=?2, account_id=?6, amount_minor=?3, \
         transaction_date=?4, note=?5, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') \
         WHERE id=?7",
        params![
            input.tx_type,
            input.category_id,
            amount_minor,
            input.date,
            note,
            account_id,
            id
        ],
    )?;
    if affected == 0 {
        return Err(MonetaError::msg("Операция не найдена"));
    }
    get(conn, id)
}

/// Удаляет операцию. Возвращает false, если её уже не было.
pub fn delete(conn: &Connection, id: i64) -> MonetaResult<bool> {
    let affected = conn.execute("DELETE FROM transactions WHERE id = ?1", params![id])?;
    Ok(affected > 0)
}

/// Подсказка категории по истории операций (автокатегории, П-18).
///
/// Ищет прошлые операции того же типа с точным совпадением нормализованной
/// заметки и возвращает самую частую категорию, если она встречается
/// строго чаще остальных (однозначное большинство). Скрытые категории
/// не предлагаются. Пустой ответ — «предложить нечего», форма остаётся
/// на выборе пользователя.
#[derive(Debug, Serialize)]
pub struct CategorySuggestion {
    pub category_id: i64,
    pub category_name: String,
    pub icon: String,
    pub color: String,
    /// Сколько операций с такой заметкой попало в категорию.
    pub matches: i64,
}

pub fn suggest_category(
    conn: &Connection,
    tx_type: &str,
    note: &str,
) -> MonetaResult<Option<CategorySuggestion>> {
    validation::validate_type(tx_type)?;
    let needle = normalize_note(note);
    if needle.is_empty() {
        return Ok(None);
    }
    // Один проход по истории того же типа: нормализуем заметку каждой
    // операции и считаем совпадения по категориям. База локальная —
    // такая проверка проще и надёжнее SQL-выражения с lower().
    let mut stmt = conn.prepare(
        "SELECT t.category_id, c.name, c.icon, c.color, c.is_hidden, t.note \
         FROM transactions t JOIN categories c ON c.id = t.category_id \
         WHERE t.type = ?1",
    )?;
    let rows = stmt.query_map(params![tx_type], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, i64>(4)?,
            row.get::<_, String>(5)?,
        ))
    })?;
    let mut history: Vec<(i64, String, String, String, i64, String)> = Vec::new();
    for row in rows {
        history.push(row?);
    }

    let mut counts: std::collections::HashMap<i64, i64> = std::collections::HashMap::new();
    for (category_id, _, _, _, _, note) in &history {
        if normalize_note(note) == needle {
            *counts.entry(*category_id).or_insert(0) += 1;
        }
    }
    if counts.is_empty() {
        return Ok(None);
    }
    // Однозначное большинство: категория-победитель строго чаще второй.
    let mut ranked: Vec<(&i64, &i64)> = counts.iter().collect();
    ranked.sort_by(|a, b| b.1.cmp(a.1).then(a.0.cmp(b.0)));
    if ranked.len() > 1 && ranked[0].1 == ranked[1].1 {
        return Ok(None); // одинаково частые категории — не угадываем
    }
    let (category_id, matches) = (*ranked[0].0, *ranked[0].1);
    let (_, name, icon, color, hidden, _) = history
        .into_iter()
        .find(|(id, _, _, _, _, _)| *id == category_id)
        .ok_or_else(|| MonetaError::msg("Категория не найдена"))?;
    if hidden != 0 {
        return Ok(None); // скрытые категории не предлагаем
    }
    Ok(Some(CategorySuggestion {
        category_id,
        category_name: name,
        icon,
        color,
        matches,
    }))
}

/// Нормализация заметки: нижний регистр, без пробелов по краям, схлопнутые
/// пробелы внутри. «Пятёрочка  receipt» и «пятёрочка» — разные заметки,
/// а «Пятёрочка» и «пятёрочка » — одна.
fn normalize_note(note: &str) -> String {
    let trimmed = note.trim();
    let mut out = String::with_capacity(trimmed.len());
    let mut last_space = false;
    for ch in trimmed.chars() {
        if ch.is_whitespace() {
            if !last_space {
                out.push(' ');
            }
            last_space = true;
        } else {
            out.push(ch.to_lowercase().next().unwrap_or(ch));
            last_space = false;
        }
    }
    out
}

/// Подготовленная строка для `LIKE ? ESCAPE '\'` (экранируем % _ \).
fn format_like(term: &str) -> String {
    format!(
        "%{}%",
        term.replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_")
    )
}

fn map_transaction(row: &Row<'_>) -> rusqlite::Result<Transaction> {
    let amount_minor: i64 = row.get(8)?;
    Ok(Transaction {
        id: row.get(0)?,
        tx_type: row.get(1)?,
        category_id: row.get(2)?,
        category_name: row.get(3)?,
        icon: row.get(4)?,
        color: row.get(5)?,
        account_id: row.get(6)?,
        account_name: row.get(7)?,
        amount_minor,
        amount_rubles: amount_minor as f64 / 100.0,
        date: row.get(9)?,
        note: row.get(10)?,
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::open_in_memory;

    fn sample_input(type_: &str, category_id: i64, amount: &str) -> TransactionInput {
        TransactionInput {
            tx_type: type_.to_string(),
            category_id,
            amount_rubles: amount.to_string(),
            date: "2026-12-10".to_string(),
            note: "тест".to_string(),
            account_id: None,
        }
    }

    fn first_category(conn: &Connection, tx_type: &str) -> i64 {
        conn.query_row(
            "SELECT id FROM categories WHERE type = ?1 ORDER BY sort_order LIMIT 1",
            params![tx_type],
            |r| r.get(0),
        )
        .unwrap()
    }

    /// П-18: автокатегории — подсказка по истории заметок.
    #[test]
    fn suggest_category_by_note_history() {
        let conn = open_in_memory().unwrap();
        let food = first_category(&conn, "expense");
        let cafe = conn
            .query_row("SELECT id FROM categories WHERE name='Кафе'", [], |r| {
                r.get(0)
            })
            .unwrap();
        // История: «Пятёрочка» дважды в Продуктах, один раз в Кафе;
        // «кофе» — один раз в Кафе.
        for (cat, note) in [
            (food, "Пятёрочка"),
            (food, "пятёрочка "),
            (cafe, "Пятёрочка"),
            (cafe, "кофе"),
        ] {
            create(
                &conn,
                &TransactionInput {
                    tx_type: "expense".into(),
                    category_id: cat,
                    amount_rubles: "100".into(),
                    date: "2026-12-01".into(),
                    note: note.into(),
                    account_id: None,
                },
            )
            .unwrap();
        }

        // Доминирующая категория подсказывается; регистр и пробелы не важны.
        let hint = suggest_category(&conn, "expense", "  ПЯТЁРОЧКА ")
            .unwrap()
            .unwrap();
        assert_eq!(hint.category_id, food);
        assert_eq!(hint.category_name, "Продукты");
        assert_eq!(hint.matches, 2);

        // Однозначное совпадение — тоже подсказка.
        let hint = suggest_category(&conn, "expense", "кофе").unwrap().unwrap();
        assert_eq!(hint.category_id, cafe);
        assert_eq!(hint.matches, 1);

        // Неоднозначная история (ничья 1:1 невозможна здесь, но пустая
        // заметка и незнакомое слово подсказки не дают).
        assert!(suggest_category(&conn, "expense", "").unwrap().is_none());
        assert!(suggest_category(&conn, "expense", "азбука вкуса")
            .unwrap()
            .is_none());
        // Тип должен учитываться: у доходов своя история.
        assert!(suggest_category(&conn, "income", "кофе").unwrap().is_none());
    }

    #[test]
    fn create_list_update_delete_roundtrip() {
        let conn = open_in_memory().unwrap();
        let food = first_category(&conn, "expense");
        let salary = first_category(&conn, "income");

        let tx = create(&conn, &sample_input("expense", food, "1250.50")).unwrap();
        assert_eq!(tx.amount_minor, 125050);
        assert_eq!(tx.category_name, "Продукты");

        let created = create(&conn, &sample_input("income", salary, "50000")).unwrap();
        let all = list(&conn, &TransactionFilter::default()).unwrap();
        assert_eq!(all.len(), 2);

        let updated = update(
            &conn,
            created.id,
            &sample_input("income", salary, "51000.99"),
        )
        .unwrap();
        assert_eq!(updated.amount_minor, 5100099);

        assert!(delete(&conn, tx.id).unwrap());
        assert!(!delete(&conn, tx.id).unwrap());
        assert_eq!(list(&conn, &TransactionFilter::default()).unwrap().len(), 1);
    }

    #[test]
    fn filters_and_search() {
        let conn = open_in_memory().unwrap();
        let food = first_category(&conn, "expense");
        let cafe = conn
            .query_row("SELECT id FROM categories WHERE name='Кафе'", [], |r| {
                r.get(0)
            })
            .unwrap();
        create(
            &conn,
            &TransactionInput {
                tx_type: "expense".into(),
                category_id: food,
                amount_rubles: "100".into(),
                date: "2026-12-01".into(),
                note: "овощи".into(),

                account_id: None,
            },
        )
        .unwrap();
        create(
            &conn,
            &TransactionInput {
                tx_type: "expense".into(),
                category_id: cafe,
                amount_rubles: "300".into(),
                date: "2026-11-15".into(),
                note: "обед".into(),

                account_id: None,
            },
        )
        .unwrap();

        let by_period = list(
            &conn,
            &TransactionFilter {
                date_from: Some("2026-12-01".into()),
                date_to: Some("2026-12-31".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(by_period.len(), 1);

        let by_category = list(
            &conn,
            &TransactionFilter {
                category_id: Some(cafe),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(by_category.len(), 1);
        assert_eq!(by_category[0].category_name, "Кафе");

        let by_search = list(
            &conn,
            &TransactionFilter {
                search: Some("обед".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(by_search.len(), 1);

        // Поиск по названию категории тоже работает.
        let by_cat_name = list(
            &conn,
            &TransactionFilter {
                search: Some("Прод".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(by_cat_name.len(), 1);
    }

    #[test]
    fn search_ignores_cyrillic_case() {
        let conn = open_in_memory().unwrap();
        let food = first_category(&conn, "expense");
        create(
            &conn,
            &TransactionInput {
                tx_type: "expense".into(),
                category_id: food,
                amount_rubles: "100".into(),
                date: "2026-12-01".into(),
                note: "Обед в кафе".into(),

                account_id: None,
            },
        )
        .unwrap();
        // Регистронезависимый поиск по категории (кириллица).
        let by_cat = list(
            &conn,
            &TransactionFilter {
                search: Some("прод".into()), // категория «Продукты»
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(by_cat.len(), 1);
        // По комментарию с другим регистром букв.
        let by_note = list(
            &conn,
            &TransactionFilter {
                search: Some("обед в кафе".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(by_note.len(), 1);
    }

    #[test]
    fn validation_rejects_bad_input() {
        let conn = open_in_memory().unwrap();
        let food = first_category(&conn, "expense");
        assert!(create(&conn, &sample_input("expense", food, "0")).is_err());
        assert!(create(&conn, &sample_input("expense", food, "-5")).is_err());
        assert!(create(&conn, &sample_input("expense", food, "abc")).is_err());
        assert!(create(&conn, &sample_input("unknown", food, "10")).is_err());
        assert!(create(&conn, &sample_input("expense", 99999, "10")).is_err());
        // Дата не по формату.
        let mut bad_date = sample_input("expense", food, "10");
        bad_date.date = "10.12.2026".into();
        assert!(create(&conn, &bad_date).is_err());
        // Тип операции должен совпадать с типом категории.
        let salary = first_category(&conn, "income");
        assert!(create(&conn, &sample_input("expense", salary, "10")).is_err());
    }

    #[test]
    fn amount_parsing_is_exact() {
        assert_eq!(validation::parse_amount("0.01").unwrap(), 1);
        assert_eq!(validation::parse_amount("12 345,67").unwrap(), 1234567);
        assert_eq!(validation::parse_amount("1250.5").unwrap(), 125050);
        assert!(validation::parse_amount("1.999").is_err()); // дробные копейки
        assert!(validation::parse_amount("10000000001").is_err()); // > 100 млн руб.
    }
}
