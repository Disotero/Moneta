//! CSV: экспорт операций с корректным экранированием UTF-8 и импорт с
//! предварительной проверкой, отчётом об ошибках и подтверждением до записи.
//!
//! Формат соответствует прототипу: разделитель `;`, заголовок
//! `date;type;category;amount;note`, суммы с запятой или точкой.
//! С 1.4.4 добавлена шестая колонка `account`: без неё восстановление
//! из CSV после переустановки возвращало все операции на счёт по
//! умолчанию («Наличные»), и деньги с «Карты» превращались в наличные.
//! Старые CSV без колонки `account` по-прежнему читаются.
//! Экспорт пишет BOM UTF-8, чтобы Excel корректно открывал файл.

use std::collections::HashMap;
use std::io::Write;
use std::path::Path;

use rusqlite::types::Value;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use crate::error::{MonetaError, MonetaResult};
use crate::validation::{self, minor_to_csv, parse_amount};

/// Проверенная строка импорта, готовая к вставке.
#[derive(Debug, PartialEq)]
pub struct PendingRow {
    pub tx_type: String,
    pub category_name: String,
    pub amount_minor: i64,
    pub date: String,
    pub note: String,
    /// Название счёта из колонки `account`; None — счёт по умолчанию.
    pub account: Option<String>,
}

/// Отчёт предварительной проверки импорта.
#[derive(Debug, Serialize, Deserialize)]
pub struct ImportPreview {
    /// Валидные строки, готовые к записи.
    pub valid_rows: Vec<ValidRowDto>,
    /// Ошибки по строкам (номер строки с 1, включая заголовок).
    pub errors: Vec<RowError>,
    /// Категории, которые будут созданы автоматически.
    pub new_categories: Vec<NewCategory>,
    /// Счета, которые будут созданы автоматически (колонка `account`).
    #[serde(default)]
    pub new_accounts: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ValidRowDto {
    pub tx_type: String,
    pub category_name: String,
    /// Точная сумма в копейках — используется при записи, чтобы не
    /// гонять деньги через float при повторном применении импорта.
    pub amount_minor: i64,
    /// Сумма в рублях для показа в отчёте превью.
    pub amount_rubles: f64,
    pub date: String,
    pub note: String,
    /// Счёт операции из колонки `account`; None — счёт по умолчанию.
    /// Поле опционально: старые CSV без счёта читаются как раньше.
    #[serde(default)]
    pub account: Option<String>,
    /// Совпадение с существующими данными: "new" | "duplicate" | "possible".
    /// None трактуется как "new" (совместимость со старыми превью).
    #[serde(default)]
    pub status: Option<String>,
    /// id существующей операции, с которой совпала строка.
    #[serde(default)]
    pub duplicate_of: Option<i64>,
    /// Пояснение совпадения для отчёта импорта.
    #[serde(default)]
    pub match_info: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct RowError {
    pub line: usize,
    pub message: String,
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct NewCategory {
    pub name: String,
    #[serde(rename = "type")]
    pub cat_type: String,
}

/// Результат применения импорта.
#[derive(Debug, Serialize)]
pub struct ImportResult {
    pub imported: usize,
    pub created_categories: usize,
    /// Сколько счетов создано из колонки `account`.
    pub created_accounts: usize,
}

/// Экспортирует операции в CSV (UTF-8 с BOM, разделитель `;`).
///
/// `from`/`to` (YYYY-MM-DD, включительно) задают период; `None` — без границы.
/// Возвращает число записанных строк данных (без заголовка).
/// В колонке `account` пишется название счёта: при восстановлении из CSV
/// после переустановки операции попадают на свои счета, а не на счёт
/// по умолчанию.
pub fn export_csv(
    conn: &Connection,
    path: &Path,
    from: Option<&str>,
    to: Option<&str>,
) -> MonetaResult<usize> {
    if let Some(from) = from {
        validation::validate_date(from)?;
    }
    if let Some(to) = to {
        validation::validate_date(to)?;
    }
    if let (Some(from), Some(to)) = (from, to) {
        if from > to {
            return Err(MonetaError::msg("Начало периода не может быть позже конца"));
        }
    }

    let mut sql = String::from(
        "SELECT t.transaction_date, t.type, c.name, t.amount_minor, t.note, a.name \
         FROM transactions t \
         JOIN categories c ON c.id = t.category_id \
         JOIN accounts a ON a.id = t.account_id WHERE 1=1",
    );
    let mut values: Vec<Value> = Vec::new();
    if let Some(from) = from {
        sql.push_str(" AND t.transaction_date >= ?");
        values.push(Value::from(from.to_string()));
    }
    if let Some(to) = to {
        sql.push_str(" AND t.transaction_date <= ?");
        values.push(Value::from(to.to_string()));
    }
    sql.push_str(" ORDER BY t.transaction_date DESC, t.id DESC");

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(values.iter()), |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
        ))
    })?;

    let file = std::fs::File::create(path)?;
    let mut writer = std::io::BufWriter::new(file);
    writer.write_all(&[0xEF, 0xBB, 0xBF])?; // BOM UTF-8
    writer.write_all(b"date;type;category;amount;note;account\n")?;
    let mut count = 0usize;
    for row in rows {
        let (date, tx_type, category, amount_minor, note, account) = row?;
        let line = format!(
            "{};{};{};{};{};{}\n",
            date,
            tx_type,
            escape_field(&category),
            minor_to_csv(amount_minor),
            escape_field(&note),
            escape_field(&account),
        );
        writer.write_all(line.as_bytes())?;
        count += 1;
    }
    writer.flush()?;
    Ok(count)
}

/// Экранирование поля CSV: кавычки только при необходимости.
fn escape_field(value: &str) -> String {
    if value.contains([';', '"', '\n', '\r']) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
}

/// Парсит одну логическую строку CSV с учётом кавычек.
///
/// Возвращает `None` для пустых строк. Внутри кавычек разделители и
/// переводы строк не считаются границами поля.
fn parse_csv_line(line: &str) -> Option<Vec<String>> {
    parse_csv_line_with(line, ';')
}

/// То же с явным разделителем (для банковских выписок: `;`, `,` или таб).
fn parse_csv_line_with(line: &str, delim: char) -> Option<Vec<String>> {
    if line.trim().is_empty() {
        return None;
    }
    let mut fields = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    current.push('"');
                    chars.next();
                } else {
                    in_quotes = false;
                }
            } else {
                current.push(c);
            }
        } else if c == '"' && current.is_empty() {
            in_quotes = true;
        } else if c == delim {
            fields.push(std::mem::take(&mut current));
        } else {
            current.push(c);
        }
    }
    fields.push(current);
    Some(fields)
}

/// Читает файл и готовит отчёт импорта. Ничего не пишет в базу.
pub fn preview_import(conn: &Connection, path: &Path) -> MonetaResult<ImportPreview> {
    let bytes = std::fs::read(path)?;
    let text = decode_utf8(&bytes)?;
    let existing = existing_categories(conn)?;
    let existing_accounts = existing_account_names(conn)?;

    let mut valid_rows = Vec::new();
    let mut errors = Vec::new();
    let mut new_categories = Vec::new();
    let mut new_accounts: Vec<String> = Vec::new();

    for (index, line) in text.lines().enumerate() {
        let line_no = index + 1;
        let Some(fields) = parse_csv_line(line) else {
            continue;
        };
        if line_no == 1 && is_header(&fields) {
            continue;
        }
        match parse_row(&fields, &existing) {
            Ok((row, needed_category)) => {
                if let Some(new_cat) = needed_category {
                    if !new_categories.contains(&new_cat) {
                        new_categories.push(new_cat);
                    }
                }
                if let Some(name) = &row.account {
                    if !existing_accounts.contains(&name.to_lowercase())
                        && !new_accounts
                            .iter()
                            .any(|a| a.to_lowercase() == name.to_lowercase())
                    {
                        new_accounts.push(name.clone());
                    }
                }
                valid_rows.push(ValidRowDto {
                    tx_type: row.tx_type.clone(),
                    category_name: row.category_name.clone(),
                    amount_minor: row.amount_minor,
                    amount_rubles: row.amount_minor as f64 / 100.0,
                    date: row.date.clone(),
                    note: row.note.clone(),
                    account: row.account,
                    status: None,
                    duplicate_of: None,
                    match_info: None,
                });
            }
            Err(err) => errors.push(RowError {
                line: line_no,
                message: err.user_message,
            }),
        }
    }

    if valid_rows.is_empty() && errors.is_empty() {
        return Err(MonetaError::msg(
            "Файл не содержит строк с операциями. Ожидается формат: date;type;category;amount;note",
        ));
    }

    let valid_rows = mark_duplicates(conn, valid_rows)?;

    Ok(ImportPreview {
        valid_rows,
        errors,
        new_categories,
        new_accounts,
    })
}

fn is_header(fields: &[String]) -> bool {
    fields.len() >= 4
        && fields[0].trim().eq_ignore_ascii_case("date")
        && fields[1].trim().eq_ignore_ascii_case("type")
}

/// Существующие счета (нижний регистр) — для отчёта о новых счетах.
fn existing_account_names(conn: &Connection) -> MonetaResult<std::collections::HashSet<String>> {
    let mut stmt = conn.prepare("SELECT name FROM accounts")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut set = std::collections::HashSet::new();
    for row in rows {
        set.insert(row?.to_lowercase());
    }
    Ok(set)
}

fn decode_utf8(bytes: &[u8]) -> MonetaResult<String> {
    match std::str::from_utf8(bytes) {
        Ok(text) => Ok(text.trim_start_matches('\u{feff}').to_string()),
        Err(_) => Err(MonetaError::msg(
            "Файл не является корректным UTF-8. Экспортируйте CSV в UTF-8 и повторите.",
        )),
    }
}

type ExistingCategories = std::collections::HashSet<(String, String)>;

fn existing_categories(conn: &Connection) -> MonetaResult<ExistingCategories> {
    let mut stmt = conn.prepare("SELECT name, type FROM categories")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut set = ExistingCategories::new();
    for row in rows {
        let (name, cat_type) = row?;
        set.insert((name.to_lowercase(), cat_type));
    }
    Ok(set)
}

/// Проверяет одну строку. Возвращает строку для вставки и, если категорию
/// придётся создать, её имя и тип.
fn parse_row(
    fields: &[String],
    existing: &ExistingCategories,
) -> MonetaResult<(PendingRow, Option<NewCategory>)> {
    // Внутренний Result несёт сообщение об ошибке строки для отчёта.
    if fields.len() < 4 {
        return Err(MonetaError::msg(format!(
            "ожидалось минимум 4 поля (date;type;category;amount), найдено {}",
            fields.len()
        )));
    }
    let date = fields[0].trim().to_string();
    validation::validate_date(&date).map_err(|e| MonetaError::msg(e.user_message))?;

    let tx_type = fields[1].trim().to_lowercase();
    validation::validate_type(&tx_type).map_err(|e| MonetaError::msg(e.user_message))?;

    let category_name = validation::validate_category_name(&fields[2])?;
    let amount_minor = parse_amount(&fields[3]).map_err(|e| MonetaError::msg(e.user_message))?;
    let note = validation::sanitize_note(fields.get(4).map(String::as_str).unwrap_or(""));

    // Колонка `account` опциональна: старые CSV без неё относятся к счёту
    // по умолчанию. Пустое значение — тоже счёт по умолчанию.
    let account = fields
        .get(5)
        .map(|s| s.trim().chars().take(40).collect::<String>())
        .filter(|s| !s.is_empty());

    let key = (category_name.to_lowercase(), tx_type.clone());
    let needed = if existing.contains(&key) {
        None
    } else {
        Some(NewCategory {
            name: category_name.clone(),
            cat_type: tx_type.clone(),
        })
    };

    Ok((
        PendingRow {
            tx_type,
            category_name,
            amount_minor,
            date,
            note,
            account,
        },
        needed,
    ))
}

/// Применяет проверенный импорт: создаёт недостающие категории и счета,
/// вставляет операции в одной транзакции. `rows` — результат
/// `preview_import` (валидные).
///
/// Операции с колонкой `account` относятся к указанному счёту (по названию,
/// без учёта регистра; отсутствующие счета создаются); строки без счёта —
/// к счёту по умолчанию.
pub fn apply_import(
    conn: &Connection,
    rows: &[ValidRowDto],
    new_categories: &[NewCategory],
    new_accounts: &[String],
) -> MonetaResult<ImportResult> {
    if rows.is_empty() {
        return Err(MonetaError::msg("Нет строк для импорта"));
    }
    let default_account = crate::accounts::default_account_id(conn)?;

    conn.execute_batch("BEGIN")?;
    let result = (|| -> MonetaResult<ImportResult> {
        let mut created = 0usize;
        for cat in new_categories {
            let icon = default_icon_for(&cat.cat_type);
            let inserted = conn.execute(
                "INSERT OR IGNORE INTO categories (name, type, icon, color, is_default, sort_order) \
                 VALUES (?1, ?2, ?3, 'green', 0, 999)",
                params![cat.name, cat.cat_type, icon],
            )?;
            created += inserted;
        }

        // Новые счета из колонки `account`: создаём до вставки операций,
        // чтобы каждая операция попала на свой счёт, а не на «Наличные».
        let mut created_accounts = 0usize;
        let mut sort_order: i64 = conn.query_row(
            "SELECT COALESCE(MAX(sort_order), 0) FROM accounts",
            [],
            |r| r.get(0),
        )?;
        for name in new_accounts {
            let trimmed: String = name.trim().chars().take(40).collect();
            if trimmed.is_empty() {
                continue;
            }
            sort_order += 1;
            let inserted = conn.execute(
                "INSERT OR IGNORE INTO accounts (name, icon, color, sort_order) \
                 VALUES (?1, 'wallet', 'green', ?2)",
                params![trimmed, sort_order],
            )?;
            created_accounts += inserted;
        }

        // Категории сопоставляем без учёта регистра: превью тоже не различает
        // регистр, а имена в базе и CSV могут отличаться написанием. Раньше
        // вставка шла через `WHERE c.name = ?` с точным регистром, и при
        // несовпадении строка молча терялась, хотя отчёт говорил «импортировано».
        let mut category_ids: HashMap<(String, String), i64> = HashMap::new();
        {
            let mut stmt = conn.prepare("SELECT id, name, type FROM categories")?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?;
            for row in rows {
                let (id, name, cat_type) = row?;
                category_ids
                    .entry((name.to_lowercase(), cat_type))
                    .or_insert(id);
            }
        }

        // Счета по нижнему регистру названия. Архивные счета тоже участвуют:
        // операция должна вернуться на тот счёт, где была.
        let mut account_ids: HashMap<String, i64> = HashMap::new();
        {
            let mut stmt = conn.prepare("SELECT id, name FROM accounts")?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })?;
            for row in rows {
                let (id, name) = row?;
                account_ids.entry(name.to_lowercase()).or_insert(id);
            }
        }

        let mut stmt = conn.prepare(
            "INSERT INTO transactions (type, category_id, account_id, amount_minor, transaction_date, note) \
             VALUES (?1, ?2, ?6, ?3, ?4, ?5)",
        )?;
        let mut imported = 0usize;
        for row in rows {
            let key = (row.category_name.to_lowercase(), row.tx_type.clone());
            let category_id = match category_ids.get(&key) {
                Some(id) => *id,
                None => {
                    return Err(MonetaError::msg(format!(
                        "Категория «{}» не найдена — операция от {} не записана",
                        row.category_name, row.date
                    )));
                }
            };
            let account_id = match &row.account {
                Some(name) => account_ids
                    .get(&name.trim().to_lowercase())
                    .copied()
                    .unwrap_or(default_account),
                None => default_account,
            };
            stmt.execute(params![
                row.tx_type,
                category_id,
                row.amount_minor,
                row.date,
                row.note,
                account_id
            ])?;
            imported += 1;
        }
        Ok(ImportResult {
            imported,
            created_categories: created,
            created_accounts,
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

fn default_icon_for(cat_type: &str) -> &'static str {
    if cat_type == "income" {
        "wallet"
    } else {
        "ellipsis"
    }
}

// ---------- Импорт банковских выписок ----------

/// Колонки выписки, распознанные по заголовку.
#[derive(Debug)]
struct BankColumnMap {
    date: usize,
    tx_type: Option<usize>,
    amount: usize,
    category: Option<usize>,
    note: Option<usize>,
}

/// Нормализованное название колонки: нижний регистр без кавычек и пробелов.
fn normalize_col(name: &str) -> String {
    name.trim()
        .trim_matches(|c| c == '"' || c == '«' || c == '»')
        .trim()
        .to_lowercase()
}

fn is_date_col(name: &str) -> bool {
    name == "дата" || name.starts_with("дата") || name.starts_with("date")
}

fn is_type_col(name: &str) -> bool {
    name.starts_with("тип") || name.starts_with("type")
}

fn is_amount_col(name: &str) -> bool {
    name.starts_with("сумма") || name.starts_with("amount")
}

fn is_category_col(name: &str) -> bool {
    name.starts_with("категория") || name.starts_with("category") || name.starts_with("группа")
}

fn is_note_col(name: &str) -> bool {
    name.starts_with("описание")
        || name.starts_with("комментарий")
        || name.starts_with("назначение")
        || name.starts_with("контрагент")
        || name.starts_with("наименование")
        || name.starts_with("получатель")
        || name.starts_with("отправитель")
        || name.starts_with("merchant")
        || name.starts_with("description")
}

/// Определяет разделитель по первой непустой строке: `;`, затем таб, затем `,`.
fn detect_delimiter(lines: &[&str]) -> char {
    for line in lines {
        if line.trim().is_empty() {
            continue;
        }
        if line.matches(';').count() > 0 {
            return ';';
        }
        if line.matches('\t').count() > 0 {
            return '\t';
        }
        if line.matches(',').count() > 0 {
            return ',';
        }
        break;
    }
    ';'
}

/// Ищет строку заголовка среди первых строк файла.
///
/// Заголовком считается строка с колонками «дата», «сумма» и ещё хотя бы
/// одной распознанной (тип/категория/описание). Возвращает карту колонок
/// и индекс строки заголовка.
fn find_bank_header(lines: &[&str], delim: char) -> Option<(BankColumnMap, usize)> {
    for (idx, line) in lines.iter().take(8).enumerate() {
        let Some(fields) = parse_csv_line_with(line, delim) else {
            continue;
        };
        if fields.len() < 3 {
            continue;
        }
        let mut date = None;
        let mut tx_type = None;
        let mut amount = None;
        let mut category = None;
        let mut note = None;
        for (i, field) in fields.iter().enumerate() {
            let name = normalize_col(field);
            if is_date_col(&name) && date.is_none() {
                date = Some(i);
            } else if is_type_col(&name) && tx_type.is_none() {
                tx_type = Some(i);
            } else if is_amount_col(&name) && amount.is_none() {
                amount = Some(i);
            } else if is_category_col(&name) && category.is_none() {
                category = Some(i);
            } else if is_note_col(&name) && note.is_none() {
                note = Some(i);
            }
        }
        let matched = date.is_some() as u8
            + tx_type.is_some() as u8
            + amount.is_some() as u8
            + category.is_some() as u8
            + note.is_some() as u8;
        if let (Some(date), Some(amount)) = (date, amount) {
            if matched >= 3 {
                return Some((
                    BankColumnMap {
                        date,
                        tx_type,
                        amount,
                        category,
                        note,
                    },
                    idx,
                ));
            }
        }
    }
    None
}

/// Дата выписки: DD.MM.YYYY, DD/MM/YYYY или YYYY-MM-DD (со временем).
/// Возвращает YYYY-MM-DD или None.
fn parse_bank_date(raw: &str) -> Option<String> {
    let value = raw.split_whitespace().next()?;
    let parts: Vec<String> = value
        .split(['.', '/', '-'])
        .map(|part| part.chars().take_while(|c| c.is_ascii_digit()).collect())
        .collect();
    if parts.len() < 3 {
        return None;
    }
    let (y, m, d) = if parts[0].len() == 4 {
        (parts[0].clone(), parts[1].clone(), parts[2].clone())
    } else {
        (parts[2].clone(), parts[1].clone(), parts[0].clone())
    };
    let year: i32 = y.parse().ok()?;
    let month: u32 = m.parse().ok()?;
    let day: u32 = d.parse().ok()?;
    if year < 1900 || !(1..=12).contains(&month) || day == 0 {
        return None;
    }
    let iso = format!("{year:04}-{month:02}-{day:02}");
    crate::validation::validate_date(&iso).ok()?;
    Some(iso)
}

/// Сумма выписки со знаком: «-350,00», «+1 234.56 ₽», «(500,00)».
/// Возвращает копейки (отрицательные для списаний) или None.
fn parse_bank_amount(raw: &str) -> Option<i64> {
    let text: String = raw.trim().replace([' ', '\u{a0}'], "");
    if text.is_empty() {
        return None;
    }
    let negative = text.starts_with('-')
        || text.starts_with('\u{2212}')
        || text.starts_with('(')
        || text.starts_with("−");
    let body = text.trim_start_matches(['-', '+', '\u{2212}', '−', '(', ')']);
    let numeric: String = body
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == ',' || *c == '.')
        .collect();
    let normalized = numeric.replace(',', ".");
    let mut parts = normalized.split('.');
    let whole = parts.next().unwrap_or_default();
    let frac = parts.next().unwrap_or_default();
    if parts.next().is_some() || (whole.is_empty() && frac.is_empty()) {
        return None;
    }
    let whole_value: i64 = if whole.is_empty() {
        0
    } else {
        whole.parse().ok()?
    };
    let frac_digits: String = frac.chars().take(2).collect();
    let frac_value: i64 = if frac_digits.is_empty() {
        0
    } else {
        format!("{frac_digits}0")[..2].parse().ok()?
    };
    let minor = whole_value
        .checked_mul(100)
        .and_then(|v| v.checked_add(frac_value))?;
    if minor <= 0 || minor > 10_000_000_000 {
        return None;
    }
    Some(if negative { -minor } else { minor })
}

/// Тип операции: по колонке «Тип операции», иначе по знаку суммы.
fn bank_tx_type(type_cell: Option<&str>, amount_minor: i64) -> String {
    let lowered = type_cell
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    if let Some(value) = lowered {
        let income = [
            "пополнение",
            "зачисление",
            "поступление",
            "возврат",
            "credit",
            "кредит",
        ];
        let expense = ["списание", "оплата", "покупка", "debit", "дебет", "перевод"];
        if income.iter().any(|k| value.contains(k)) {
            return "income".into();
        }
        if expense.iter().any(|k| value.contains(k)) {
            return "expense".into();
        }
        // Нераспознанное значение колонки — решает знак суммы.
    }
    if amount_minor > 0 {
        "income".into()
    } else {
        "expense".into()
    }
}

/// Разобранная строка выписки.
struct BankRow {
    date: String,
    tx_type: String,
    category: String,
    note: String,
    amount_minor: i64,
}

/// Строка с распознанным заголовком.
fn parse_bank_row_header(fields: &[String], map: &BankColumnMap) -> Result<BankRow, String> {
    let date_raw = fields.get(map.date).cloned().unwrap_or_default();
    let date = parse_bank_date(&date_raw)
        .ok_or_else(|| format!("дата не распознана: «{}»", date_raw.trim()))?;
    let amount_raw = fields.get(map.amount).cloned().unwrap_or_default();
    let amount_minor = parse_bank_amount(&amount_raw)
        .ok_or_else(|| format!("сумма не распознана: «{}»", amount_raw.trim()))?;
    let tx_type = bank_tx_type(
        map.tx_type.and_then(|i| fields.get(i)).map(String::as_str),
        amount_minor,
    );
    let category = sanitize_bank_category(map.category.and_then(|i| fields.get(i)));
    let note = map
        .note
        .and_then(|i| fields.get(i))
        .map(|s| crate::validation::sanitize_note(s))
        .unwrap_or_default();
    Ok(BankRow {
        date,
        tx_type,
        category,
        note,
        amount_minor: amount_minor.abs(),
    })
}

/// Классический формат Т-Банка без заголовка:
/// `Дата;Время;Категория;MCC;Описание;Сумма;Валюта`.
fn parse_bank_row_positional(fields: &[String]) -> Result<BankRow, String> {
    if fields.len() < 6 {
        return Err(format!(
            "неизвестный формат строки: ожидалось 6+ колонок, найдено {}",
            fields.len()
        ));
    }
    let date = parse_bank_date(&fields[0])
        .ok_or_else(|| format!("дата не распознана: «{}»", fields[0].trim()))?;
    let amount_minor = parse_bank_amount(&fields[5])
        .ok_or_else(|| format!("сумма не распознана: «{}»", fields[5].trim()))?;
    let tx_type = bank_tx_type(None, amount_minor);
    Ok(BankRow {
        date,
        tx_type,
        category: sanitize_bank_category(fields.get(2)),
        note: crate::validation::sanitize_note(fields.get(4).map(String::as_str).unwrap_or("")),
        amount_minor: amount_minor.abs(),
    })
}

/// Категория из выписки: пустая превращается в «Импорт из банка».
fn sanitize_bank_category(cell: Option<&String>) -> String {
    let trimmed = cell
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("Импорт из банка");
    trimmed.chars().take(60).collect()
}

/// Предпросмотр импорта выписки банка (CSV в UTF-8). Ничего не пишет в базу.
///
/// Поддерживаются форматы с заголовком, где колонки распознаются по
/// названиям («Дата операции», «Сумма», «Категория», «Описание», «Тип
/// операции» — как в выписках Т-Банка, Сбера, ДзенМани), и классический
/// формат Т-Банка без заголовка. Доход/расход определяется колонкой
/// «Тип операции» («Пополнение»/«Списание») или знаком суммы. Категории
/// сопоставляются с существующими по названию без учёта регистра,
/// отсутствующие создаются при применении.
pub fn preview_bank_import(conn: &Connection, path: &Path) -> MonetaResult<ImportPreview> {
    let bytes = std::fs::read(path)?;
    let text = decode_utf8(&bytes)?;
    let existing = existing_categories(conn)?;
    let lines: Vec<&str> = text.lines().collect();
    let delim = detect_delimiter(&lines);

    // Строки до заголовка — титульные: пропускаем.
    let (header, start) = match find_bank_header(&lines, delim) {
        Some((map, idx)) => (Some(map), idx + 1),
        None => (None, 0),
    };

    let mut valid_rows = Vec::new();
    let mut errors = Vec::new();
    let mut new_categories = Vec::new();

    for (offset, line) in lines.iter().enumerate().skip(start) {
        let line_no = offset + 1;
        let Some(fields) = parse_csv_line_with(line, delim) else {
            continue;
        };
        let parsed = match &header {
            Some(map) => parse_bank_row_header(&fields, map),
            None => parse_bank_row_positional(&fields),
        };
        match parsed {
            Ok(row) => {
                let key = (row.category.to_lowercase(), row.tx_type.clone());
                let needed = if existing.contains(&key) {
                    None
                } else {
                    Some(NewCategory {
                        name: row.category.clone(),
                        cat_type: row.tx_type.clone(),
                    })
                };
                if let Some(new_cat) = needed {
                    if !new_categories.contains(&new_cat) {
                        new_categories.push(new_cat);
                    }
                }
                valid_rows.push(ValidRowDto {
                    tx_type: row.tx_type,
                    category_name: row.category,
                    amount_minor: row.amount_minor,
                    amount_rubles: row.amount_minor as f64 / 100.0,
                    date: row.date,
                    note: row.note,
                    // В выписке банка счёт не указывается — импорт на счёт
                    // по умолчанию.
                    account: None,
                    status: None,
                    duplicate_of: None,
                    match_info: None,
                });
            }
            Err(message) => errors.push(RowError {
                line: line_no,
                message,
            }),
        }
    }

    if valid_rows.is_empty() {
        let detail = if errors.is_empty() {
            "строки с операциями не найдены".to_string()
        } else {
            format!("не распознана ни одна операция (ошибок: {})", errors.len())
        };
        return Err(MonetaError::msg(format!(
            "Не удалось разобрать выписку: {detail}. \
             Проверьте, что это CSV-выписка банка (Т-Банк, Сбер, ДзенМани) в кодировке UTF-8."
        )));
    }

    Ok(ImportPreview {
        valid_rows,
        errors,
        new_categories,
        new_accounts: Vec::new(),
    })
}

// ---------- Распознавание дубликатов при импорте ----------

/// Отклонение даты для «возможного» совпадения, дней.
const POSSIBLE_MATCH_WINDOW_DAYS: i64 = 3;

/// Статус совпадения строки импорта с существующими данными.
const STATUS_NEW: &str = "new";
const STATUS_DUPLICATE: &str = "duplicate";
const STATUS_POSSIBLE: &str = "possible";

/// Помечает строки превью совпадениями с уже существующими операциями.
///
/// Сравниваются дата, сумма, тип, счёт и назначение (нормализованное:
/// без лишних пробелов, без учёта регистра). Совпадения двух уровней:
/// - «duplicate» — точное совпадение со строкой базы или с другой строкой
///   этого же файла (той же датой, суммой, счётом и назначением);
/// - «possible» — та же сумма, тип и счёт в пределах ±3 дней, либо та же
///   дата и сумма, но с другим назначением.
///
/// Функция ничего не удаляет и не изменяет: решение по каждой строке
/// остаётся за пользователем в отчёте импорта (галочки в превью).
fn mark_duplicates(
    conn: &Connection,
    mut rows: Vec<ValidRowDto>,
) -> MonetaResult<Vec<ValidRowDto>> {
    let default_account = crate::accounts::default_account_id(conn)?;
    let mut account_ids: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn.prepare("SELECT id, name FROM accounts")?;
        let mapped = stmt.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in mapped {
            let (id, name) = row?;
            account_ids.insert(name.to_lowercase(), id);
        }
    }

    for index in 0..rows.len() {
        let found = {
            let row = &rows[index];
            if row.status.is_some() {
                continue;
            }

            // Повтор той же строки внутри самого файла: та же дата, сумма,
            // тип, счёт и назначение, что у одной из предыдущих строк.
            let inner: Option<String> = rows[..index]
                .iter()
                .find(|other| {
                    other.tx_type == row.tx_type
                        && other.amount_minor == row.amount_minor
                        && other.date == row.date
                        && other.note == row.note
                        && other.account == row.account
                })
                .map(|_| "точно такая же строка уже есть в этом файле".to_string());

            // Счёт, на который строка попадёт при записи: совпадения ищем
            // только на нём. Если счёт ещё не существует (создаётся при
            // импорте) — существующих операций на нём быть не может.
            let account_id = match &row.account {
                Some(name) => account_ids.get(&name.trim().to_lowercase()).copied(),
                None => Some(default_account),
            };

            if let Some(info) = inner {
                (Some(STATUS_DUPLICATE), None, Some(info))
            } else if let Some(account_id) = account_id {
                let note_key = row.note.trim().to_lowercase();

                // Точный дубликат операции в базе.
                let exact: Option<i64> = conn
                    .query_row(
                        "SELECT id FROM transactions \
                         WHERE transaction_date = ?1 AND amount_minor = ?2 AND type = ?3 \
                         AND account_id = ?4 AND lower(trim(note)) = ?5 \
                         ORDER BY id LIMIT 1",
                        params![
                            row.date,
                            row.amount_minor,
                            row.tx_type,
                            account_id,
                            note_key
                        ],
                        |r| r.get(0),
                    )
                    .map(Some)
                    .or_else(|err| match err {
                        rusqlite::Error::QueryReturnedNoRows => Ok(None),
                        other => Err(other),
                    })?;

                if let Some(id) = exact {
                    (
                        Some(STATUS_DUPLICATE),
                        Some(id),
                        Some("совпадает с уже записанной операцией".to_string()),
                    )
                } else {
                    // Возможное совпадение: та же сумма, тип и счёт в
                    // пределах ±3 дней; или та же дата и сумма с другим
                    // назначением. Ближайшая по дате — первая.
                    let start = crate::analytics::date_from_epoch(
                        crate::analytics::days_from_epoch(&row.date)? - POSSIBLE_MATCH_WINDOW_DAYS,
                    );
                    let end = crate::analytics::date_from_epoch(
                        crate::analytics::days_from_epoch(&row.date)? + POSSIBLE_MATCH_WINDOW_DAYS,
                    );
                    let possible: Option<(i64, String)> = conn
                        .query_row(
                            "SELECT id, transaction_date FROM transactions \
                             WHERE amount_minor = ?1 AND type = ?2 AND account_id = ?3 \
                             AND transaction_date BETWEEN ?4 AND ?5 \
                             AND NOT (transaction_date = ?6 AND lower(trim(note)) = ?7) \
                             ORDER BY abs(julianday(transaction_date) - julianday(?6)), id \
                             LIMIT 1",
                            params![
                                row.amount_minor,
                                row.tx_type,
                                account_id,
                                start,
                                end,
                                row.date,
                                note_key
                            ],
                            |r| Ok((r.get(0)?, r.get(1)?)),
                        )
                        .map(Some)
                        .or_else(|err| match err {
                            rusqlite::Error::QueryReturnedNoRows => Ok(None),
                            other => Err(other),
                        })?;
                    match possible {
                        Some((id, date)) => (
                            Some(STATUS_POSSIBLE),
                            Some(id),
                            Some(format!(
                                "похоже на операцию от {} на ту же сумму",
                                format_date_human(&date)
                            )),
                        ),
                        None => (Some(STATUS_NEW), None, None),
                    }
                }
            } else {
                (Some(STATUS_NEW), None, None)
            }
        };
        rows[index].status = found.0.map(str::to_string);
        rows[index].duplicate_of = found.1;
        rows[index].match_info = found.2;
    }
    Ok(rows)
}

/// Дата «13.12.2026» для пояснений в отчёте импорта.
fn format_date_human(iso: &str) -> String {
    if iso.len() >= 10 {
        format!("{}.{}.{}", &iso[8..10], &iso[5..7], &iso[0..4])
    } else {
        iso.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::open_in_memory;
    use std::io::Read;

    fn write_csv(dir: &tempfile::TempDir, name: &str, content: &str) -> std::path::PathBuf {
        let path = dir.path().join(name);
        std::fs::write(&path, content).unwrap();
        path
    }

    #[test]
    fn export_escapes_and_roundtrips() {
        let conn = open_in_memory().unwrap();
        let food: i64 = conn
            .query_row(
                "SELECT id FROM categories WHERE name='Продукты'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        crate::transactions::create(
            &conn,
            &crate::transactions::TransactionInput {
                tx_type: "expense".into(),
                category_id: food,
                amount_rubles: "1250.50".into(),
                date: "2026-12-10".into(),
                note: "хлеб; молоко \"Свежее\"".into(),

                account_id: None,
            },
        )
        .unwrap();

        let dir = tempfile::tempdir().unwrap();
        let csv_path = dir.path().join("export.csv");
        let count = export_csv(&conn, &csv_path, None, None).unwrap();
        assert_eq!(count, 1);

        let mut bytes = Vec::new();
        std::fs::File::open(&csv_path)
            .unwrap()
            .read_to_end(&mut bytes)
            .unwrap();
        assert_eq!(&bytes[..3], &[0xEF, 0xBB, 0xBF]); // BOM
        let text = String::from_utf8(bytes).unwrap();
        assert!(text.contains("date;type;category;amount;note"));
        assert!(
            text.contains("2026-12-10;expense;Продукты;1250.50;\"хлеб; молоко \"\"Свежее\"\"\"")
        );

        // Обратный импорт: кавычки разбираются корректно.
        let import_path = write_csv(&dir, "back.csv", &text);
        let preview = preview_import(&conn, &import_path).unwrap();
        assert_eq!(preview.valid_rows.len(), 1);
        assert!(preview.errors.is_empty());
        assert_eq!(preview.valid_rows[0].note, "хлеб; молоко \"Свежее\"");
    }

    #[test]
    fn preview_reports_errors_without_writing() {
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let bad = "2026-13-01;expense;Продукты;100;\n2026-12-01;expense;Продукты;-50;\n2026-12-01;мусор;Продукты;100;\n2026-12-01;expense;Продукты;300;ок\n";
        let path = write_csv(&dir, "bad.csv", bad);
        let before: i64 = conn
            .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
            .unwrap();

        let preview = preview_import(&conn, &path).unwrap();
        assert_eq!(preview.valid_rows.len(), 1);
        assert_eq!(preview.errors.len(), 3);
        assert_eq!(preview.errors[0].line, 1);
        assert_eq!(preview.errors[1].line, 2);
        assert_eq!(preview.errors[2].line, 3);

        let after: i64 = conn
            .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(before, after); // ничего не записано
    }

    #[test]
    fn apply_creates_categories_and_rows() {
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let csv = "date;type;category;amount;note\n2026-12-05;expense;Питомцы;2000;корм\n2026-12-06;income;Премия;10000;\n";
        let path = write_csv(&dir, "new.csv", csv);
        let preview = preview_import(&conn, &path).unwrap();
        assert_eq!(preview.new_categories.len(), 2);

        let result = apply_import(
            &conn,
            &preview.valid_rows,
            &preview.new_categories,
            &preview.new_accounts,
        )
        .unwrap();
        assert_eq!(result.imported, 2);
        assert_eq!(result.created_categories, 2);

        let pets: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM categories WHERE name='Питомцы'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(pets, 1);

        // Повторный импорт тех же строк создаёт дубликаты операций осознанно:
        // пользователь видел превью и подтвердил.
        let preview2 = preview_import(&conn, &path).unwrap();
        assert!(preview2.new_categories.is_empty());
        let result2 = apply_import(
            &conn,
            &preview2.valid_rows,
            &preview2.new_categories,
            &preview2.new_accounts,
        )
        .unwrap();
        assert_eq!(result2.imported, 2);
    }

    #[test]
    fn non_utf8_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bad.csv");
        std::fs::write(&path, [0xFF, 0xFE, 0x00, 0x01]).unwrap();
        let conn = open_in_memory().unwrap();
        assert!(preview_import(&conn, &path).is_err());
    }

    #[test]
    fn import_matches_category_case_insensitive() {
        let conn = open_in_memory().unwrap();
        // Пользователь переименовал категорию в строчное написание, а CSV
        // приходит с заглавной буквы — строка не должна теряться.
        conn.execute(
            "UPDATE categories SET name = 'продукты' \
             WHERE name = 'Продукты' AND type = 'expense'",
            [],
        )
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let csv = "date;type;category;amount;note\n2026-12-05;expense;Продукты;1500;хлеб\n";
        let path = write_csv(&dir, "case.csv", csv);
        let preview = preview_import(&conn, &path).unwrap();
        assert_eq!(preview.valid_rows.len(), 1);
        assert!(preview.new_categories.is_empty());
        let result = apply_import(
            &conn,
            &preview.valid_rows,
            &preview.new_categories,
            &preview.new_accounts,
        )
        .unwrap();
        assert_eq!(result.imported, 1);
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1, "строка импорта не должна теряться молча");
    }

    #[test]
    fn import_amount_stays_exact() {
        // Копейки не проходят через float при повторном применении превью.
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let csv = "date;type;category;amount;note\n2026-12-05;expense;Продукты;99999999,99;\n";
        let path = write_csv(&dir, "exact.csv", csv);
        let preview = preview_import(&conn, &path).unwrap();
        assert_eq!(preview.valid_rows[0].amount_minor, 9_999_999_999);
        let result = apply_import(
            &conn,
            &preview.valid_rows,
            &preview.new_categories,
            &preview.new_accounts,
        )
        .unwrap();
        assert_eq!(result.imported, 1);
        let minor: i64 = conn
            .query_row("SELECT amount_minor FROM transactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(minor, 9_999_999_999);
    }

    // ---------- Колонка account (счёт операции) ----------

    fn create_tx(conn: &Connection, tx_type: &str, category: &str, amount: &str, account: i64) {
        let category_id: i64 = conn
            .query_row(
                "SELECT id FROM categories WHERE name = ?1 AND type = ?2",
                rusqlite::params![category, tx_type],
                |r| r.get(0),
            )
            .unwrap();
        crate::transactions::create(
            conn,
            &crate::transactions::TransactionInput {
                tx_type: tx_type.into(),
                category_id,
                amount_rubles: amount.into(),
                date: "2026-12-10".into(),
                note: "".into(),
                account_id: Some(account),
            },
        )
        .unwrap();
    }

    fn account_id_by_name(conn: &Connection, name: &str) -> i64 {
        conn.query_row(
            "SELECT id FROM accounts WHERE name = ?1",
            rusqlite::params![name],
            |r| r.get(0),
        )
        .unwrap()
    }

    /// Регрессия: после переустановки/восстановления из CSV деньги с «Карты»
    /// превращались в наличные — все операции падали на счёт по умолчанию.
    /// Теперь экспорт пишет счёт, и импорт в чистую базу возвращает операции
    /// на те же счета.
    #[test]
    fn export_import_roundtrip_keeps_accounts() {
        let source = open_in_memory().unwrap();
        let cash = account_id_by_name(&source, "Наличные");
        let card = account_id_by_name(&source, "Карта");
        create_tx(&source, "income", "Зарплата", "50000", card);
        create_tx(&source, "expense", "Продукты", "1200", card);
        create_tx(&source, "expense", "Кафе", "350", cash);

        let dir = tempfile::tempdir().unwrap();
        let csv_path = dir.path().join("roundtrip.csv");
        assert_eq!(export_csv(&source, &csv_path, None, None).unwrap(), 3);

        let text = std::fs::read_to_string(&csv_path).unwrap();
        assert!(text.contains("date;type;category;amount;note;account"));
        assert!(text.contains(";Карта\n"));
        assert!(text.contains(";Наличные\n"));

        // Чистая база, как после переустановки: те же стартовые счета,
        // операций нет.
        let restored = open_in_memory().unwrap();
        let before: i64 = restored
            .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(before, 0);

        let preview = preview_import(&restored, &csv_path).unwrap();
        assert!(preview.errors.is_empty());
        assert!(preview.new_accounts.is_empty()); // стартовые счета уже есть
        let result = apply_import(
            &restored,
            &preview.valid_rows,
            &preview.new_categories,
            &preview.new_accounts,
        )
        .unwrap();
        assert_eq!(result.imported, 3);
        assert_eq!(result.created_accounts, 0);

        let card_after: i64 = restored
            .query_row(
                "SELECT id FROM accounts WHERE name = 'Карта'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let cash_after: i64 = restored
            .query_row(
                "SELECT id FROM accounts WHERE name = 'Наличные'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let on_card: i64 = restored
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE account_id = ?1",
                [card_after],
                |r| r.get(0),
            )
            .unwrap();
        let on_cash: i64 = restored
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE account_id = ?1",
                [cash_after],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(on_card, 2, "операции по карте должны вернуться на карту");
        assert_eq!(on_cash, 1);

        // Балансы совпадают с исходной базой: карта 48 800 ₽, наличные −350 ₽.
        let accounts = crate::accounts::list(&restored, true).unwrap();
        let card_balance = accounts.iter().find(|a| a.id == card_after).unwrap();
        let cash_balance = accounts.iter().find(|a| a.id == cash_after).unwrap();
        assert_eq!(card_balance.balance_minor, 4_880_000);
        assert_eq!(cash_balance.balance_minor, -35_000);
    }

    #[test]
    fn import_creates_missing_accounts() {
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let csv = "date;type;category;amount;note;account\n\
                   2026-12-05;expense;Продукты;500;покупка;Кредитка\n\
                   2026-12-06;expense;Кафе;200;;\n";
        let path = write_csv(&dir, "accounts.csv", csv);
        let preview = preview_import(&conn, &path).unwrap();
        assert_eq!(preview.new_accounts, vec!["Кредитка".to_string()]);

        let result = apply_import(
            &conn,
            &preview.valid_rows,
            &preview.new_categories,
            &preview.new_accounts,
        )
        .unwrap();
        assert_eq!(result.imported, 2);
        assert_eq!(result.created_accounts, 1);

        // «Кредитка» создана, операция на ней; строка без счёта — на умолчании.
        let credit = account_id_by_name(&conn, "Кредитка");
        let on_credit: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE account_id = ?1",
                [credit],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(on_credit, 1);
        let on_default: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE account_id = \
                 (SELECT id FROM accounts WHERE name = 'Наличные')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(on_default, 1);
    }

    #[test]
    fn import_matches_account_case_insensitive() {
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        // «карта» в нижнем регистре совпадает со стартовым счётом «Карта».
        let csv =
            "date;type;category;amount;note;account\n2026-12-05;expense;Продукты;100;;карта\n";
        let path = write_csv(&dir, "case-acc.csv", csv);
        let preview = preview_import(&conn, &path).unwrap();
        assert!(preview.new_accounts.is_empty());
        let result = apply_import(
            &conn,
            &preview.valid_rows,
            &preview.new_categories,
            &preview.new_accounts,
        )
        .unwrap();
        assert_eq!(result.imported, 1);
        let on_card: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE account_id = \
                 (SELECT id FROM accounts WHERE name = 'Карта')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(on_card, 1);
    }

    /// Старый CSV (без колонки account) читается как раньше: всё на счёте
    /// по умолчанию.
    #[test]
    fn legacy_csv_without_account_still_imports() {
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let csv = "date;type;category;amount;note\n2026-12-05;expense;Продукты;100;старый формат\n";
        let path = write_csv(&dir, "legacy.csv", csv);
        let preview = preview_import(&conn, &path).unwrap();
        assert!(preview.new_accounts.is_empty());
        assert_eq!(preview.valid_rows[0].account, None);
        let result = apply_import(
            &conn,
            &preview.valid_rows,
            &preview.new_categories,
            &preview.new_accounts,
        )
        .unwrap();
        assert_eq!(result.imported, 1);
        let on_cash: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE account_id = \
                 (SELECT id FROM accounts WHERE name = 'Наличные')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(on_cash, 1);
    }

    #[test]
    fn export_respects_period() {
        let conn = open_in_memory().unwrap();
        let food: i64 = conn
            .query_row(
                "SELECT id FROM categories WHERE name='Продукты'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        for date in ["2026-11-15", "2026-12-05", "2026-12-20"] {
            crate::transactions::create(
                &conn,
                &crate::transactions::TransactionInput {
                    tx_type: "expense".into(),
                    category_id: food,
                    amount_rubles: "100".into(),
                    date: date.into(),
                    note: "".into(),

                    account_id: None,
                },
            )
            .unwrap();
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("period.csv");
        // Только декабрь.
        let count = export_csv(&conn, &path, Some("2026-12-01"), Some("2026-12-31")).unwrap();
        assert_eq!(count, 2);
        // Только нижняя граница.
        let count = export_csv(&conn, &path, Some("2026-12-06"), None).unwrap();
        assert_eq!(count, 1);
        // Период с перепутанными границами отклоняется.
        assert!(export_csv(&conn, &path, Some("2026-12-31"), Some("2026-12-01")).is_err());
    }

    #[test]
    fn header_and_crlf_are_handled() {
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let csv =
            "date;type;category;amount;note\r\n2026-12-01;expense;Продукты;100,50;из Windows\r\n";
        let path = write_csv(&dir, "crlf.csv", csv);
        let preview = preview_import(&conn, &path).unwrap();
        assert_eq!(preview.valid_rows.len(), 1);
        assert_eq!(preview.valid_rows[0].amount_rubles, 100.5);
    }

    // ---------- Банковские выписки ----------

    #[test]
    fn bank_import_tbank_classic_with_header() {
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        // Классический формат Т-Банка: минус — расход, плюс — доход.
        let csv = "Дата;Время;Категория;MCC;Описание;Сумма;Валюта\n\
                   05.12.2026;12:34:56;Супермаркеты;5411;ПЯТЁРОЧКА 22;-350,00;RUB\n\
                   05.12.2026;09:10:00;Кафе;5812;КОФЕЙНЯ;−280;RUB\n\
                   05.12.2026;08:00:00;Переводы;0;Пополнение;+5000,00;RUB\n";
        let path = write_csv(&dir, "tbank.csv", csv);
        let preview = preview_bank_import(&conn, &path).unwrap();
        assert!(preview.errors.is_empty());
        assert_eq!(preview.valid_rows.len(), 3);
        assert_eq!(preview.valid_rows[0].tx_type, "expense");
        assert_eq!(preview.valid_rows[0].amount_minor, 35_000);
        assert_eq!(preview.valid_rows[0].date, "2026-12-05");
        assert_eq!(preview.valid_rows[0].note, "ПЯТЁРОЧКА 22");
        // «Кафе» совпадает с существующей категорией, остальные — новые.
        assert_eq!(preview.new_categories.len(), 2);
        // Применение создаёт новые категории и операции на счёте по умолчанию
        // (в выписках банка счёт не указывается).
        let result = apply_import(
            &conn,
            &preview.valid_rows,
            &preview.new_categories,
            &preview.new_accounts,
        )
        .unwrap();
        assert_eq!(result.imported, 3);
        let account_name: String = conn
            .query_row(
                "SELECT a.name FROM transactions t JOIN accounts a ON a.id = t.account_id LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(account_name, "Наличные");
    }

    #[test]
    fn bank_import_sber_style_header_and_type_column() {
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        // Формат с «Тип операции»: слово важнее знака суммы.
        let csv = "Дата операции;Дата платежа;Номер карты;Статус;Сумма операции;Валюта;Сумма в рублях;Тип операции;Категория;MCC;Описание\n\
                   01.12.2026;01.12.2026;**** 1234;SUCCESS;-1500,00;RUB;1500,00;Списание;Продукты;5411;ПЕРЕКРЁСТОК\n\
                   02.12.2026;02.12.2026;**** 1234;SUCCESS;30000,00;RUB;30000,00;Пополнение;Зарплата;0;Перевод от работодателя\n";
        let path = write_csv(&dir, "sber.csv", csv);
        let preview = preview_bank_import(&conn, &path).unwrap();
        assert!(preview.errors.is_empty());
        assert_eq!(preview.valid_rows.len(), 2);
        assert_eq!(preview.valid_rows[0].tx_type, "expense");
        assert_eq!(preview.valid_rows[1].tx_type, "income");
        assert_eq!(preview.valid_rows[1].amount_minor, 3_000_000);
        // «Продукты» и «Зарплата» уже есть — новые категории не нужны.
        assert!(preview.new_categories.is_empty());
    }

    #[test]
    fn bank_import_positional_without_header() {
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        // Без заголовка: классическая раскладка Т-Банка по позициям.
        let csv = "05.12.2026;12:34;Продукты;5411;МАГАЗИН;-100,50;RUB\n06.12.2026;10:00;Транспорт;4121;ТАКСИ;-250;RUB\n";
        let path = write_csv(&dir, "noheader.csv", csv);
        let preview = preview_bank_import(&conn, &path).unwrap();
        assert!(preview.errors.is_empty());
        assert_eq!(preview.valid_rows.len(), 2);
        assert_eq!(preview.valid_rows[0].category_name, "Продукты");
        assert_eq!(preview.valid_rows[1].amount_minor, 25_000);
    }

    #[test]
    fn bank_import_reports_bad_rows() {
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let csv = "Дата;Время;Категория;MCC;Описание;Сумма;Валюта\n\
                   05.13.2026;12:00;Кафе;5812;КОФЕ;-100;RUB\n\
                   05.12.2026;12:00;Кафе;5812;КОФЕ;сто рублей;RUB\n\
                   05.12.2026;12:00;Кафе;5812;КОФЕ;-100;RUB\n";
        let path = write_csv(&dir, "bad-bank.csv", csv);
        let preview = preview_bank_import(&conn, &path).unwrap();
        assert_eq!(preview.valid_rows.len(), 1);
        assert_eq!(preview.errors.len(), 2);
        assert_eq!(preview.errors[0].line, 2);
        assert!(preview.errors[1].message.contains("сумма"));
    }

    #[test]
    fn bank_import_skips_title_lines_and_empty_files_fail() {
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        // Титульные строки банков до заголовка пропускаются.
        let csv = "Отчёт по карте\nНикаких данных тут\nДата;Категория;Описание;Сумма\n05.12.2026;Кафе;КОФЕ;-100\n";
        let path = write_csv(&dir, "titled.csv", csv);
        let preview = preview_bank_import(&conn, &path).unwrap();
        assert_eq!(preview.valid_rows.len(), 1);

        // Файл без операций — понятная ошибка.
        let empty = write_csv(&dir, "empty.csv", "какой-то текст\nбез колонок\n");
        assert!(preview_bank_import(&conn, &empty).is_err());
    }

    #[test]
    fn bank_amount_and_date_parsing() {
        assert_eq!(parse_bank_amount("-350,00"), Some(-35_000));
        assert_eq!(parse_bank_amount("+1 234.56"), Some(123_456));
        assert_eq!(parse_bank_amount("(500,00)"), Some(-50_000));
        assert_eq!(parse_bank_amount("−280"), Some(-28_000));
        assert_eq!(parse_bank_amount("0,00"), None);
        assert_eq!(parse_bank_amount("abc"), None);
        assert_eq!(parse_bank_date("05.12.2026"), Some("2026-12-05".into()));
        assert_eq!(
            parse_bank_date("05.12.2026 12:34:56"),
            Some("2026-12-05".into())
        );
        assert_eq!(
            parse_bank_date("2026-12-05T10:00"),
            Some("2026-12-05".into())
        );
        assert_eq!(parse_bank_date("05/12/2026"), Some("2026-12-05".into()));
        assert_eq!(parse_bank_date("32.12.2026"), None);
        assert_eq!(parse_bank_date(""), None);
    }

    // ---------- Распознавание дубликатов при импорте ----------

    /// Повторный импорт того же файла: строки помечаются точными
    /// дубликатами, но ничего не удаляется и не меняется; пользователь
    /// решает сам.
    #[test]
    fn reimport_marks_exact_duplicates() {
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let csv = "date;type;category;amount;note\n2026-12-05;expense;Продукты;1200;хлеб\n2026-12-06;income;Зарплата;50000;аванс\n";
        let path = write_csv(&dir, "once.csv", csv);
        let first = preview_import(&conn, &path).unwrap();
        assert_eq!(first.valid_rows[0].status.as_deref(), Some("new"));
        assert_eq!(first.valid_rows[0].duplicate_of, None);
        apply_import(
            &conn,
            &first.valid_rows,
            &first.new_categories,
            &first.new_accounts,
        )
        .unwrap();

        // Второй раз: обе строки — точные дубликаты с id существующих операций.
        let second = preview_import(&conn, &path).unwrap();
        for row in &second.valid_rows {
            assert_eq!(
                row.status.as_deref(),
                Some("duplicate"),
                "строка {:?}",
                row.note
            );
            assert!(row.duplicate_of.is_some());
            assert!(row.match_info.as_deref().unwrap().contains("совпадает"));
        }
        // База не изменилась самим превью.
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 2);

        // Пользователь снял дубликаты — импортировать нечего, но применение
        // пустого списка корректно отклоняется.
        assert!(apply_import(&conn, &[], &second.new_categories, &second.new_accounts).is_err());
    }

    /// Повтор той же строки внутри одного файла — тоже дубликат.
    #[test]
    fn in_file_duplicate_row_is_marked() {
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let csv = "date;type;category;amount;note\n2026-12-05;expense;Продукты;100;кофе\n2026-12-05;expense;Продукты;100;кофе\n";
        let path = write_csv(&dir, "twice.csv", csv);
        let preview = preview_import(&conn, &path).unwrap();
        assert_eq!(preview.valid_rows[0].status.as_deref(), Some("new"));
        assert_eq!(preview.valid_rows[1].status.as_deref(), Some("duplicate"));
        assert_eq!(preview.valid_rows[1].duplicate_of, None);
        assert!(preview.valid_rows[1]
            .match_info
            .as_deref()
            .unwrap()
            .contains("в этом файле"));
    }

    /// Та же сумма и счёт в пределах ±3 дней, но другое назначение —
    /// «возможное» совпадение, а не точный дубликат.
    #[test]
    fn near_date_same_amount_is_possible_match() {
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let csv = "date;type;category;amount;note\n2026-12-05;expense;Продукты;900;бензин\n";
        let path = write_csv(&dir, "first.csv", csv);
        let first = preview_import(&conn, &path).unwrap();
        apply_import(
            &conn,
            &first.valid_rows,
            &first.new_categories,
            &first.new_accounts,
        )
        .unwrap();

        let csv2 = "date;type;category;amount;note\n2026-12-07;expense;Транспорт;900;метро\n";
        let path2 = write_csv(&dir, "second.csv", csv2);
        let second = preview_import(&conn, &path2).unwrap();
        let row = &second.valid_rows[0];
        assert_eq!(row.status.as_deref(), Some("possible"));
        assert!(row.duplicate_of.is_some());
        assert!(row.match_info.as_deref().unwrap().contains("05.12.2026"));

        // За пределами окна ±3 дней совпадения нет.
        let csv3 = "date;type;category;amount;note\n2026-12-20;expense;Продукты;900;молоко\n";
        let path3 = write_csv(&dir, "third.csv", csv3);
        let third = preview_import(&conn, &path3).unwrap();
        assert_eq!(third.valid_rows[0].status.as_deref(), Some("new"));
    }

    /// Счёт, которого ещё нет (создаётся при импорте), не даёт ложных
    /// совпадений — на нём нет операций.
    #[test]
    fn unknown_account_has_no_duplicates() {
        let conn = open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let csv = "date;type;category;amount;note;account\n2026-12-05;expense;Продукты;500;кофе;Копилка\n2026-12-05;expense;Продукты;500;кофе;Копилка\n";
        let path = write_csv(&dir, "newacc.csv", csv);
        let preview = preview_import(&conn, &path).unwrap();
        // Счёт «Копилка» ещё не существует: совпадений с базой быть не может.
        // Повтор той же строки внутри файла по-прежнему распознаётся.
        assert_eq!(preview.valid_rows[0].status.as_deref(), Some("new"));
        assert_eq!(preview.valid_rows[1].status.as_deref(), Some("duplicate"));
        assert_eq!(preview.valid_rows[1].duplicate_of, None);
        assert!(preview.valid_rows[1]
            .match_info
            .as_deref()
            .unwrap()
            .contains("в этом файле"));
    }
}
