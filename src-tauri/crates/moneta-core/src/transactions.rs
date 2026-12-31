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
    /// Подстрока в названии категории, комментарии или названии счёта.
    pub search: Option<String>,
    /// Счёт операции.
    pub account_id: Option<i64>,
}

/// Размер страницы по умолчанию для постраничного списка операций.
pub const DEFAULT_PAGE_LIMIT: i64 = 50;
/// Максимальный размер страницы (защита от случайной загрузки всей базы).
pub const MAX_PAGE_LIMIT: i64 = 200;

/// Итоги по всему отфильтрованному набору операций — не по странице.
/// Аналитика и строка «Найдено» используют эти суммы, поэтому пагинация
/// не меняет итоги: сколько страниц ни загрузи, агрегаты одни и те же.
#[derive(Debug, Serialize)]
pub struct FilterTotals {
    /// Всего операций под фильтром.
    pub total: i64,
    pub income_minor: i64,
    pub expense_minor: i64,
}

/// Страница операций со стабильной сортировкой: дата по убыванию,
/// при одинаковых датах — id по убыванию (порядок вставки).
#[derive(Debug, Serialize)]
pub struct TransactionPage {
    pub items: Vec<Transaction>,
    /// Всего операций под фильтром (не только на странице).
    pub total: i64,
    /// Доходы по всему отфильтрованному набору, копейки.
    pub income_minor: i64,
    /// Расходы по всему отфильтрованному набору, копейки.
    pub expense_minor: i64,
    /// Фактический размер страницы (после ограничения 1..=200).
    pub limit: i64,
    /// Фактическое смещение (неотрицательное).
    pub offset: i64,
}

/// Общая выборка операции с именами категории и счёта.
const TX_SELECT: &str = "SELECT t.id, t.type, t.category_id, c.name, c.icon, c.color, \
     t.account_id, a.name, t.amount_minor, t.transaction_date, t.note, t.created_at, t.updated_at \
     FROM transactions t \
     JOIN categories c ON c.id = t.category_id \
     JOIN accounts a ON a.id = t.account_id";

/// WHERE-часть фильтра с параметрами — общая для полного списка,
/// страницы и итогов, чтобы фильтры применялись одинаково до пагинации.
fn filter_clause(filter: &TransactionFilter) -> (String, Vec<Value>) {
    let mut sql = String::new();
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
        // «прод» не находил категорию «Продукты». Ищем по категории,
        // комментарию и названию счёта — как в интерфейсе истории.
        let lowered = search.to_lowercase();
        sql.push_str(
            " AND (lower(c.name) LIKE ? ESCAPE '\\' OR lower(t.note) LIKE ? ESCAPE '\\' \
             OR lower(a.name) LIKE ? ESCAPE '\\')",
        );
        values.push(Value::from(format_like(&lowered)));
        values.push(Value::from(format_like(&lowered)));
        values.push(Value::from(format_like(&lowered)));
    }
    (sql, values)
}

/// Возвращает операции, отсортированные по дате по убыванию, затем по id.
pub fn list(conn: &Connection, filter: &TransactionFilter) -> MonetaResult<Vec<Transaction>> {
    validation::validate_filter(filter)?;
    let (clause, values) = filter_clause(filter);
    let sql = format!("{TX_SELECT} WHERE 1=1{clause} ORDER BY t.transaction_date DESC, t.id DESC");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(values.iter()), map_transaction)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

/// Итоги по всему отфильтрованному набору (количество, доходы, расходы).
/// Считается в SQL по всем строкам фильтра, а не по загруженной странице.
pub fn filter_totals(conn: &Connection, filter: &TransactionFilter) -> MonetaResult<FilterTotals> {
    validation::validate_filter(filter)?;
    let (clause, values) = filter_clause(filter);
    let sql = format!(
        "SELECT COUNT(*), \
         COALESCE(SUM(CASE WHEN t.type='income' THEN t.amount_minor ELSE 0 END), 0), \
         COALESCE(SUM(CASE WHEN t.type='expense' THEN t.amount_minor ELSE 0 END), 0) \
         FROM transactions t \
         JOIN categories c ON c.id = t.category_id \
         JOIN accounts a ON a.id = t.account_id WHERE 1=1{clause}"
    );
    let totals = conn.query_row(&sql, rusqlite::params_from_iter(values.iter()), |row| {
        Ok(FilterTotals {
            total: row.get(0)?,
            income_minor: row.get(1)?,
            expense_minor: row.get(2)?,
        })
    })?;
    Ok(totals)
}

/// Постраничный список операций: фильтры применяются до пагинации,
/// сортировка стабильна (дата ↓, id ↓), итоги — по всему фильтру.
///
/// `limit` ограничивается 1..=200 (по умолчанию 50), `offset` не может
/// быть отрицательным. Смещение стабильно, пока набор не меняется;
/// после мутаций frontend обновляет загруженное окно на месте.
pub fn list_page(
    conn: &Connection,
    filter: &TransactionFilter,
    limit: Option<i64>,
    offset: Option<i64>,
) -> MonetaResult<TransactionPage> {
    validation::validate_filter(filter)?;
    let limit = limit.unwrap_or(DEFAULT_PAGE_LIMIT).clamp(1, MAX_PAGE_LIMIT);
    let offset = offset.unwrap_or(0).max(0);
    let totals = filter_totals(conn, filter)?;

    let (clause, mut values) = filter_clause(filter);
    let sql = format!(
        "{TX_SELECT} WHERE 1=1{clause} ORDER BY t.transaction_date DESC, t.id DESC LIMIT ? OFFSET ?"
    );
    values.push(Value::from(limit));
    values.push(Value::from(offset));
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(values.iter()), map_transaction)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(TransactionPage {
        items,
        total: totals.total,
        income_minor: totals.income_minor,
        expense_minor: totals.expense_minor,
        limit,
        offset,
    })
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
    let tx = get(conn, conn.last_insert_rowid())?;
    // Журнал изменений: снимок созданной операции (схема v7).
    crate::rules::record(
        conn,
        tx.id,
        "created",
        &serde_json::to_string(&tx).unwrap_or_default(),
    )?;
    Ok(tx)
}

/// Обновляет операцию целиком и возвращает обновлённую версию.
pub fn update(conn: &Connection, id: i64, input: &TransactionInput) -> MonetaResult<Transaction> {
    let amount_minor = validation::parse_amount(&input.amount_rubles)?;
    validation::validate_type(&input.tx_type)?;
    validation::validate_date(&input.date)?;
    let note = validation::sanitize_note(&input.note);
    // Журнал изменений: снимок состояния ДО правки (схема v7). Если
    // операции нет, get вернёт ошибку раньше записи в журнал.
    let previous = get(conn, id)?;
    let old_snapshot = serde_json::to_string(&previous).unwrap_or_default();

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
    // Историческую запись можно исправить на её прежнем счёте даже после
    // архивации. Перенос на другой счёт проходит обычную проверку.
    let account_id = match input.account_id {
        Some(id) if id == previous.account_id => id,
        other => crate::accounts::resolve_account(conn, other)?,
    };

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
    crate::rules::record(conn, id, "updated", &old_snapshot)?;
    get(conn, id)
}

/// Удаляет операцию. Возвращает false, если её уже не было.
pub fn delete(conn: &Connection, id: i64) -> MonetaResult<bool> {
    // Журнал: снимок удаляемой операции — по нему можно посмотреть,
    // что именно удалили (схема v7).
    if let Ok(previous) = get(conn, id) {
        let snapshot = serde_json::to_string(&previous).unwrap_or_default();
        crate::rules::record(conn, id, "deleted", &snapshot)?;
    }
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
    /// Откуда подсказка: rule (правило пользователя) | history (история).
    pub source: String,
}

pub fn suggest_category(
    conn: &Connection,
    tx_type: &str,
    note: &str,
    account_id: Option<i64>,
) -> MonetaResult<Option<CategorySuggestion>> {
    validation::validate_type(tx_type)?;
    // Сначала правила пользователя: они точнее статистики истории.
    if let Ok(Some(rule)) = crate::rules::best_rule(conn, tx_type, note, account_id) {
        return Ok(Some(CategorySuggestion {
            category_id: rule.category_id,
            category_name: rule.category_name,
            icon: rule.icon,
            color: rule.color,
            matches: 1,
            source: "rule".to_string(),
        }));
    }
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
        source: "history".to_string(),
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
        let hint = suggest_category(&conn, "expense", "  ПЯТЁРОЧКА ", None)
            .unwrap()
            .unwrap();
        assert_eq!(hint.category_id, food);
        assert_eq!(hint.category_name, "Продукты");
        assert_eq!(hint.matches, 2);

        // Однозначное совпадение — тоже подсказка.
        let hint = suggest_category(&conn, "expense", "кофе", None)
            .unwrap()
            .unwrap();
        assert_eq!(hint.category_id, cafe);
        assert_eq!(hint.matches, 1);

        // Неоднозначная история (ничья 1:1 невозможна здесь, но пустая
        // заметка и незнакомое слово подсказки не дают).
        assert!(suggest_category(&conn, "expense", "", None)
            .unwrap()
            .is_none());
        assert!(suggest_category(&conn, "expense", "азбука вкуса", None)
            .unwrap()
            .is_none());
        // Тип должен учитываться: у доходов своя история.
        assert!(suggest_category(&conn, "income", "кофе", None)
            .unwrap()
            .is_none());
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

    // ---- Постраничная история ----

    fn cash_and_card(conn: &Connection) -> (i64, i64) {
        let cash = conn
            .query_row(
                "SELECT id FROM accounts WHERE name='Наличные'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let card = conn
            .query_row("SELECT id FROM accounts WHERE name='Карта'", [], |r| {
                r.get(0)
            })
            .unwrap();
        (cash, card)
    }

    /// Границы страниц: 120 операций делятся на 50/50/20/0, итоги на
    /// каждой странице одинаковы и равны итогам по всему набору.
    #[test]
    fn page_boundaries_and_totals() {
        let conn = open_in_memory().unwrap();
        let food = first_category(&conn, "expense");
        let salary = first_category(&conn, "income");
        for i in 0..120 {
            let (tx_type, cat, amount) = if i % 6 == 0 {
                ("income", salary, "500")
            } else {
                ("expense", food, "100.01")
            };
            create(
                &conn,
                &TransactionInput {
                    tx_type: tx_type.into(),
                    category_id: cat,
                    amount_rubles: amount.into(),
                    date: format!("2026-{:02}-{:02}", 1 + i / 28, 1 + i % 28),
                    note: format!("операция {i}"),
                    account_id: None,
                },
            )
            .unwrap();
        }
        let full = list(&conn, &TransactionFilter::default()).unwrap();
        assert_eq!(full.len(), 120);
        let income: i64 = full
            .iter()
            .filter(|t| t.tx_type == "income")
            .map(|t| t.amount_minor)
            .sum();
        let expense: i64 = full
            .iter()
            .filter(|t| t.tx_type == "expense")
            .map(|t| t.amount_minor)
            .sum();
        assert_eq!(income, 20 * 50_000);
        assert_eq!(expense, 100 * 10_001);

        let mut seen: Vec<i64> = Vec::new();
        for (offset, expected_len) in [(0, 50), (50, 50), (100, 20), (150, 0)] {
            let page =
                list_page(&conn, &TransactionFilter::default(), Some(50), Some(offset)).unwrap();
            assert_eq!(page.items.len(), expected_len, "offset {offset}");
            assert_eq!(page.total, 120);
            assert_eq!(page.income_minor, income, "итоги не зависят от страницы");
            assert_eq!(page.expense_minor, expense);
            assert_eq!(page.limit, 50);
            assert_eq!(page.offset, offset);
            seen.extend(page.items.iter().map(|t| t.id));
        }
        // Ни одной потерянной или задвоенной операции; порядок как в полном списке.
        let full_ids: Vec<i64> = full.iter().map(|t| t.id).collect();
        assert_eq!(seen, full_ids);
    }

    /// Одинаковые даты: порядок стабилен (id по убыванию), страницы
    /// покрывают все операции без пропусков и повторов.
    #[test]
    fn identical_dates_have_stable_order_across_pages() {
        let conn = open_in_memory().unwrap();
        let food = first_category(&conn, "expense");
        for i in 0..30 {
            create(
                &conn,
                &TransactionInput {
                    tx_type: "expense".into(),
                    category_id: food,
                    amount_rubles: "100".into(),
                    date: "2026-12-10".into(),
                    note: format!("одинаковая дата {i}"),
                    account_id: None,
                },
            )
            .unwrap();
        }
        let full = list(&conn, &TransactionFilter::default()).unwrap();
        // Все даты равны — порядок решает id по убыванию.
        assert!(full.windows(2).all(|w| w[0].id > w[1].id));

        let mut seen: Vec<i64> = Vec::new();
        for offset in (0..30).step_by(7) {
            let page =
                list_page(&conn, &TransactionFilter::default(), Some(7), Some(offset)).unwrap();
            assert_eq!(page.total, 30);
            seen.extend(page.items.iter().map(|t| t.id));
        }
        assert_eq!(seen.len(), 30);
        assert_eq!(seen, full.iter().map(|t| t.id).collect::<Vec<_>>());
        let unique: std::collections::HashSet<i64> = seen.iter().copied().collect();
        assert_eq!(unique.len(), 30);
    }

    /// Фильтры (тип, категория, счёт, поиск, период) применяются ДО
    /// пагинации: total и итоги отражают весь отфильтрованный набор.
    #[test]
    fn archived_account_is_retained_on_edit_but_cannot_be_assigned() {
        let conn = open_in_memory().unwrap();
        let (cash, card) = cash_and_card(&conn);
        let mut input = sample_input("expense", first_category(&conn, "expense"), "135");
        input.account_id = Some(cash);
        let current = create(&conn, &input).unwrap();
        input.account_id = Some(card);
        let old = create(&conn, &input).unwrap();
        crate::accounts::set_archived(&conn, card, true).unwrap();

        input.note = "Исправлено".into();
        let edited = update(&conn, old.id, &input).unwrap();
        assert_eq!(edited.account_id, card);
        assert_eq!(edited.note, input.note);
        assert!(update(&conn, current.id, &input).is_err());
        assert_eq!(get(&conn, current.id).unwrap().account_id, cash);
        assert!(create(&conn, &input).is_err());

        input.account_id = Some(cash);
        assert_eq!(update(&conn, old.id, &input).unwrap().account_id, cash);
    }

    #[test]
    fn filters_apply_before_pagination() {
        let conn = open_in_memory().unwrap();
        let food = first_category(&conn, "expense");
        let cafe = conn
            .query_row("SELECT id FROM categories WHERE name='Кафе'", [], |r| {
                r.get(0)
            })
            .unwrap();
        let salary = first_category(&conn, "income");
        let (cash, card) = cash_and_card(&conn);
        for i in 0..10 {
            create(
                &conn,
                &TransactionInput {
                    tx_type: "expense".into(),
                    category_id: food,
                    amount_rubles: "100".into(),
                    date: format!("2026-12-{:02}", i + 1),
                    note: "обед в магазине".into(),
                    account_id: Some(cash),
                },
            )
            .unwrap();
            create(
                &conn,
                &TransactionInput {
                    tx_type: "expense".into(),
                    category_id: cafe,
                    amount_rubles: "300".into(),
                    date: format!("2026-11-{:02}", i + 1),
                    note: "кофе".into(),
                    account_id: Some(card),
                },
            )
            .unwrap();
        }
        for i in 0..5 {
            create(
                &conn,
                &TransactionInput {
                    tx_type: "income".into(),
                    category_id: salary,
                    amount_rubles: "1000".into(),
                    date: format!("2026-12-{:02}", i + 1),
                    note: "зарплата".into(),
                    account_id: Some(cash),
                },
            )
            .unwrap();
        }

        // Тип + категория: 10 операций, страница 4, глубокая страница 2.
        let filter = TransactionFilter {
            tx_type: Some("expense".into()),
            category_id: Some(food),
            ..Default::default()
        };
        let page = list_page(&conn, &filter, Some(4), Some(0)).unwrap();
        assert_eq!(page.total, 10);
        assert_eq!(page.items.len(), 4);
        assert_eq!(page.expense_minor, 10 * 10_000);
        assert_eq!(page.income_minor, 0);
        assert!(page.items.iter().all(|t| t.category_id == food));
        let deep = list_page(&conn, &filter, Some(4), Some(8)).unwrap();
        assert_eq!(deep.items.len(), 2);
        assert_eq!(deep.total, 10);

        // Поиск по комментарию (кириллица, регистр) — до пагинации.
        let by_search = list_page(
            &conn,
            &TransactionFilter {
                search: Some("ОБЕД".into()),
                ..Default::default()
            },
            Some(3),
            Some(0),
        )
        .unwrap();
        assert_eq!(by_search.total, 10);
        assert_eq!(by_search.items.len(), 3);

        // Поиск по названию счёта — как в интерфейсе истории.
        let by_account_name = list_page(
            &conn,
            &TransactionFilter {
                search: Some("карта".into()),
                ..Default::default()
            },
            Some(50),
            Some(0),
        )
        .unwrap();
        assert_eq!(by_account_name.total, 10);
        assert!(by_account_name.items.iter().all(|t| t.account_id == card));

        // Счёт + период: только декабрьские операции на наличных.
        let by_account_period = list_page(
            &conn,
            &TransactionFilter {
                account_id: Some(cash),
                date_from: Some("2026-12-01".into()),
                date_to: Some("2026-12-31".into()),
                ..Default::default()
            },
            Some(50),
            Some(0),
        )
        .unwrap();
        assert_eq!(by_account_period.total, 15); // 10 расходов + 5 доходов
        assert_eq!(by_account_period.income_minor, 5 * 100_000);
        assert_eq!(by_account_period.expense_minor, 10 * 10_000);

        // Пустой результат: фильтр без совпадений.
        let empty = list_page(
            &conn,
            &TransactionFilter {
                search: Some("несуществующая заметка".into()),
                ..Default::default()
            },
            Some(50),
            Some(0),
        )
        .unwrap();
        assert_eq!(empty.total, 0);
        assert!(empty.items.is_empty());
        assert_eq!(empty.income_minor, 0);
        assert_eq!(empty.expense_minor, 0);
    }

    /// Пустая база и смещение за концом набора.
    #[test]
    fn empty_database_and_offset_past_end() {
        let conn = open_in_memory().unwrap();
        let page = list_page(&conn, &TransactionFilter::default(), None, None).unwrap();
        assert!(page.items.is_empty());
        assert_eq!(page.total, 0);
        assert_eq!(page.income_minor, 0);
        assert_eq!(page.expense_minor, 0);
        assert_eq!(page.limit, DEFAULT_PAGE_LIMIT);
        assert_eq!(page.offset, 0);

        let food = first_category(&conn, "expense");
        create(&conn, &sample_input("expense", food, "100")).unwrap();
        let past = list_page(&conn, &TransactionFilter::default(), Some(50), Some(500)).unwrap();
        assert!(past.items.is_empty());
        assert_eq!(past.total, 1, "total не зависит от смещения");
        assert_eq!(past.expense_minor, 10_000);
    }

    /// Размер страницы ограничивается 1..=200, смещение неотрицательно.
    #[test]
    fn page_limit_and_offset_are_clamped() {
        let conn = open_in_memory().unwrap();
        let food = first_category(&conn, "expense");
        {
            let mut stmt = conn
                .prepare(
                    "INSERT INTO transactions (type, category_id, account_id, amount_minor, transaction_date, note) \
                     VALUES ('expense', ?1, (SELECT id FROM accounts ORDER BY sort_order LIMIT 1), 100, '2026-12-10', '')",
                )
                .unwrap();
            for _ in 0..210 {
                stmt.execute(params![food]).unwrap();
            }
        }
        let zero = list_page(&conn, &TransactionFilter::default(), Some(0), Some(-5)).unwrap();
        assert_eq!(zero.limit, 1);
        assert_eq!(zero.offset, 0);
        assert_eq!(zero.items.len(), 1);
        let huge = list_page(&conn, &TransactionFilter::default(), Some(10_000), None).unwrap();
        assert_eq!(huge.limit, MAX_PAGE_LIMIT);
        assert_eq!(huge.items.len(), 200);
        assert_eq!(huge.total, 210);
    }

    /// Очень длинная история (10 000 операций): обход всех страниц не
    /// теряет и не двоит операции, итоги страниц равны итогам аналитики
    /// за весь период, глубокая страница совпадает с полным списком.
    #[test]
    fn long_history_pages_keep_totals_and_order() {
        let conn = open_in_memory().unwrap();
        let food = first_category(&conn, "expense");
        let salary = first_category(&conn, "income");
        let (cash, card) = cash_and_card(&conn);
        {
            let mut stmt = conn
                .prepare(
                    "INSERT INTO transactions (type, category_id, account_id, amount_minor, transaction_date, note) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )
                .unwrap();
            for i in 0..10_000i64 {
                let income = i % 5 == 0;
                // 400 разных дат по 25 операций — много одинаковых дат.
                let date = crate::analytics::date_from_epoch(18_262 + i % 400);
                stmt.execute(params![
                    if income { "income" } else { "expense" },
                    if income { salary } else { food },
                    if i % 2 == 0 { cash } else { card },
                    1000 + (i % 977),
                    date,
                    format!("заметка {}", i % 13),
                ])
                .unwrap();
            }
        }

        let full = list(&conn, &TransactionFilter::default()).unwrap();
        assert_eq!(full.len(), 10_000);
        let income: i64 = full
            .iter()
            .filter(|t| t.tx_type == "income")
            .map(|t| t.amount_minor)
            .sum();
        let expense: i64 = full
            .iter()
            .filter(|t| t.tx_type == "expense")
            .map(|t| t.amount_minor)
            .sum();

        // Итоги фильтра совпадают с аналитикой за весь период.
        let totals = filter_totals(&conn, &TransactionFilter::default()).unwrap();
        assert_eq!(totals.total, 10_000);
        assert_eq!(totals.income_minor, income);
        assert_eq!(totals.expense_minor, expense);
        let analytics = crate::analytics::totals(&conn, "1900-01-01", "9999-12-31").unwrap();
        assert_eq!(analytics.income_minor, income);
        assert_eq!(analytics.expense_minor, expense);

        // Обход всех страниц по 200: порядок и состав как в полном списке.
        let mut seen: Vec<i64> = Vec::with_capacity(10_000);
        let mut offset = 0i64;
        loop {
            let page = list_page(
                &conn,
                &TransactionFilter::default(),
                Some(200),
                Some(offset),
            )
            .unwrap();
            assert_eq!(page.total, 10_000);
            assert_eq!(page.income_minor, income, "итоги не зависят от страницы");
            assert_eq!(page.expense_minor, expense);
            if page.items.is_empty() {
                break;
            }
            seen.extend(page.items.iter().map(|t| t.id));
            offset += 200;
        }
        assert_eq!(seen.len(), 10_000);
        assert_eq!(seen, full.iter().map(|t| t.id).collect::<Vec<_>>());
        let unique: std::collections::HashSet<i64> = seen.iter().copied().collect();
        assert_eq!(unique.len(), 10_000);

        // Глубокая страница: последние 10 операций полного списка.
        let deep = list_page(&conn, &TransactionFilter::default(), Some(200), Some(9990)).unwrap();
        assert_eq!(deep.items.len(), 10);
        assert_eq!(
            deep.items.iter().map(|t| t.id).collect::<Vec<_>>(),
            full[9990..].iter().map(|t| t.id).collect::<Vec<_>>()
        );

        // Фильтр по типу поверх длинной истории: страницы покрывают ровно
        // отфильтрованный набор, итоги — только его.
        let expense_filter = TransactionFilter {
            tx_type: Some("expense".into()),
            ..Default::default()
        };
        let expense_total = filter_totals(&conn, &expense_filter).unwrap();
        assert_eq!(expense_total.total, 8000);
        assert_eq!(expense_total.income_minor, 0);
        assert_eq!(expense_total.expense_minor, expense);
        let mut filtered_seen = 0i64;
        let mut off = 0i64;
        loop {
            let page = list_page(&conn, &expense_filter, Some(200), Some(off)).unwrap();
            assert_eq!(page.total, 8000);
            assert_eq!(page.expense_minor, expense);
            assert!(page.items.iter().all(|t| t.tx_type == "expense"));
            if page.items.is_empty() {
                break;
            }
            filtered_seen += page.items.len() as i64;
            off += 200;
        }
        assert_eq!(filtered_seen, 8000);

        // Период из одной даты (25 операций с одинаковой датой): страницы
        // 10/10/5, порядок по id, итоги только за эту дату.
        let one_date = crate::analytics::date_from_epoch(18_262);
        let day_filter = TransactionFilter {
            date_from: Some(one_date.clone()),
            date_to: Some(one_date.clone()),
            ..Default::default()
        };
        let day_totals = filter_totals(&conn, &day_filter).unwrap();
        assert_eq!(day_totals.total, 25);
        let mut day_ids: Vec<i64> = Vec::new();
        for off in [0, 10, 20] {
            let page = list_page(&conn, &day_filter, Some(10), Some(off)).unwrap();
            assert_eq!(page.total, 25);
            assert_eq!(page.income_minor, day_totals.income_minor);
            assert_eq!(page.expense_minor, day_totals.expense_minor);
            day_ids.extend(page.items.iter().map(|t| t.id));
        }
        assert_eq!(day_ids.len(), 25);
        assert!(day_ids.windows(2).all(|w| w[0] > w[1]));
    }
}
