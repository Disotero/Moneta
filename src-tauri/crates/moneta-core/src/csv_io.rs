//! CSV: экспорт операций с корректным экранированием UTF-8 и импорт с
//! предварительной проверкой, отчётом об ошибках и подтверждением до записи.
//!
//! Формат соответствует прототипу: разделитель `;`, заголовок
//! `date;type;category;amount;note`, суммы с запятой или точкой.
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
}

/// Экспортирует операции в CSV (UTF-8 с BOM, разделитель `;`).
///
/// `from`/`to` (YYYY-MM-DD, включительно) задают период; `None` — без границы.
/// Возвращает число записанных строк данных (без заголовка).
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
        "SELECT t.transaction_date, t.type, c.name, t.amount_minor, t.note \
         FROM transactions t JOIN categories c ON c.id = t.category_id WHERE 1=1",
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
        ))
    })?;

    let file = std::fs::File::create(path)?;
    let mut writer = std::io::BufWriter::new(file);
    writer.write_all(&[0xEF, 0xBB, 0xBF])?; // BOM UTF-8
    writer.write_all(b"date;type;category;amount;note\n")?;
    let mut count = 0usize;
    for row in rows {
        let (date, tx_type, category, amount_minor, note) = row?;
        let line = format!(
            "{};{};{};{};{}\n",
            date,
            tx_type,
            escape_field(&category),
            minor_to_csv(amount_minor),
            escape_field(&note),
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
/// Возвращает `None` для пустых строк. Разделитель — `;`, внутри кавычек
/// разделители и переводы строк не считаются границами поля.
fn parse_csv_line(line: &str) -> Option<Vec<String>> {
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
        } else if c == ';' {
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

    let mut valid_rows = Vec::new();
    let mut errors = Vec::new();
    let mut new_categories = Vec::new();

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
                valid_rows.push(ValidRowDto {
                    tx_type: row.tx_type.clone(),
                    category_name: row.category_name.clone(),
                    amount_minor: row.amount_minor,
                    amount_rubles: row.amount_minor as f64 / 100.0,
                    date: row.date.clone(),
                    note: row.note.clone(),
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

    Ok(ImportPreview {
        valid_rows,
        errors,
        new_categories,
    })
}

fn is_header(fields: &[String]) -> bool {
    fields.len() >= 4
        && fields[0].trim().eq_ignore_ascii_case("date")
        && fields[1].trim().eq_ignore_ascii_case("type")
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
        },
        needed,
    ))
}

/// Применяет проверенный импорт: создаёт недостающие категории и вставляет
/// операции в одной транзакции. `rows` — результат `preview_import` (валидные).
pub fn apply_import(
    conn: &Connection,
    rows: &[ValidRowDto],
    new_categories: &[NewCategory],
) -> MonetaResult<ImportResult> {
    if rows.is_empty() {
        return Err(MonetaError::msg("Нет строк для импорта"));
    }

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

        let mut stmt = conn.prepare(
            "INSERT INTO transactions (type, category_id, amount_minor, transaction_date, note) \
             VALUES (?1, ?2, ?3, ?4, ?5)",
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
            stmt.execute(params![
                row.tx_type,
                category_id,
                row.amount_minor,
                row.date,
                row.note
            ])?;
            imported += 1;
        }
        Ok(ImportResult {
            imported,
            created_categories: created,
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

        let result = apply_import(&conn, &preview.valid_rows, &preview.new_categories).unwrap();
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
        let result2 = apply_import(&conn, &preview2.valid_rows, &preview2.new_categories).unwrap();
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
        let result = apply_import(&conn, &preview.valid_rows, &preview.new_categories).unwrap();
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
        let result = apply_import(&conn, &preview.valid_rows, &preview.new_categories).unwrap();
        assert_eq!(result.imported, 1);
        let minor: i64 = conn
            .query_row("SELECT amount_minor FROM transactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(minor, 9_999_999_999);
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
}
