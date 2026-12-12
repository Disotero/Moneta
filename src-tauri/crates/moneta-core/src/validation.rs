//! Валидация входных данных: суммы, даты, типы, названия.
//!
//! Все проверки возвращают ошибку с сообщением на русском — frontend показывает
//! его пользователю как есть.

use crate::error::{MonetaError, MonetaResult};
use crate::transactions::TransactionFilter;

/// Парсит сумму в рублях (строкой!) и возвращает копейки.
///
/// Строка, а не float: пользовательский ввод и IPC не должны вносить
/// погрешность двоичного представления. Разрешены ',' и '.', пробелы-разделители.
pub fn parse_amount(text: &str) -> MonetaResult<i64> {
    let normalized: String = text.trim().replace([' ', '\u{a0}'], "").replace(',', ".");
    if normalized.is_empty() {
        return Err(MonetaError::msg("Введите сумму"));
    }
    let mut parts = normalized.split('.');
    let whole = parts.next().unwrap_or_default();
    let frac = parts.next().unwrap_or_default();
    if parts.next().is_some() {
        return Err(MonetaError::msg("Некорректная сумма"));
    }
    if whole.is_empty() && frac.is_empty() {
        return Err(MonetaError::msg("Введите сумму"));
    }
    if !whole.chars().all(|c| c.is_ascii_digit()) || !frac.chars().all(|c| c.is_ascii_digit()) {
        return Err(MonetaError::msg("Некорректная сумма"));
    }
    if frac.len() > 2 {
        return Err(MonetaError::msg(
            "Слишком много знаков после запятой (максимум 2)",
        ));
    }
    let whole_value: i64 = if whole.is_empty() {
        0
    } else {
        whole
            .parse()
            .map_err(|_| MonetaError::msg("Некорректная сумма"))?
    };
    let frac_value: i64 = if frac.is_empty() {
        0
    } else {
        let padded = format!("{frac}0"); // "5" -> "50", "05" -> "050"[..2]
        padded[..2]
            .parse()
            .map_err(|_| MonetaError::msg("Некорректная сумма"))?
    };
    let minor = whole_value
        .checked_mul(100)
        .and_then(|v| v.checked_add(frac_value))
        .ok_or_else(|| MonetaError::msg("Сумма слишком велика"))?;
    if minor <= 0 {
        return Err(MonetaError::msg("Сумма должна быть больше нуля"));
    }
    if minor > 10_000_000_000 {
        return Err(MonetaError::msg("Сумма не может превышать 100 000 000 ₽"));
    }
    Ok(minor)
}

/// Конвертирует копейки в строку рублей для CSV (без локали, с точкой).
pub fn minor_to_csv(minor: i64) -> String {
    let sign = if minor < 0 { "-" } else { "" };
    let abs = minor.abs();
    format!("{sign}{}.{:02}", abs / 100, abs % 100)
}

/// Проверяет тип операции/категории.
pub fn validate_type(tx_type: &str) -> MonetaResult<()> {
    if tx_type != "income" && tx_type != "expense" {
        return Err(MonetaError::msg(
            "Неверный тип операции: допустимы только income и expense",
        ));
    }
    Ok(())
}

/// Проверяет частоту повторяющейся операции.
pub fn validate_frequency(frequency: &str) -> MonetaResult<()> {
    if !matches!(frequency, "daily" | "weekly" | "monthly" | "yearly") {
        return Err(MonetaError::msg(
            "Некорректная частота: допустимы daily, weekly, monthly, yearly",
        ));
    }
    Ok(())
}

/// Проверяет дату в формате YYYY-MM-DD (включая реальность календаря).
pub fn validate_date(date: &str) -> MonetaResult<()> {
    let bytes = date.as_bytes();
    let ok_shape = bytes.len() == 10
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[7] == b'-'
        && bytes[8..10].iter().all(u8::is_ascii_digit);
    if !ok_shape {
        return Err(MonetaError::msg("Некорректная дата (ожидается ГГГГ-ММ-ДД)"));
    }
    let year: i32 = date[0..4]
        .parse()
        .map_err(|_| MonetaError::msg("Некорректная дата"))?;
    let month: u32 = date[5..7]
        .parse()
        .map_err(|_| MonetaError::msg("Некорректная дата"))?;
    let day: u32 = date[8..10]
        .parse()
        .map_err(|_| MonetaError::msg("Некорректная дата"))?;
    if !(1900..=9999).contains(&year) {
        return Err(MonetaError::msg("Год должен быть в диапазоне 1900–9999"));
    }
    if !(1..=12).contains(&month) {
        return Err(MonetaError::msg("Месяц должен быть от 01 до 12"));
    }
    let max_day = days_in_month(year, month);
    if !(1..=max_day).contains(&day) {
        return Err(MonetaError::msg(format!(
            "День должен быть от 01 до {max_day:02} для {year:04}-{month:02}"
        )));
    }
    Ok(())
}

/// Число дней в месяце (без внешних зависимостей).
pub fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap(year) => 29,
        2 => 28,
        _ => 0,
    }
}

fn is_leap(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

/// Проверяет месяц в формате YYYY-MM.
pub fn validate_month(month: &str) -> MonetaResult<()> {
    let bytes = month.as_bytes();
    let ok_shape = bytes.len() == 7
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && bytes[5..7].iter().all(u8::is_ascii_digit);
    if !ok_shape {
        return Err(MonetaError::msg("Некорректный месяц (ожидается ГГГГ-ММ)"));
    }
    let month: u32 = month[5..7]
        .parse()
        .map_err(|_| MonetaError::msg("Некорректный месяц"))?;
    if !(1..=12).contains(&month) {
        return Err(MonetaError::msg("Месяц должен быть от 01 до 12"));
    }
    Ok(())
}

/// Проверяет границы периода фильтра, если они заданы.
pub fn validate_filter(filter: &TransactionFilter) -> MonetaResult<()> {
    if let Some(from) = &filter.date_from {
        validate_date(from)?;
    }
    if let Some(to) = &filter.date_to {
        validate_date(to)?;
    }
    if let Some(tx_type) = &filter.tx_type {
        validate_type(tx_type)?;
    }
    if let (Some(from), Some(to)) = (&filter.date_from, &filter.date_to) {
        if from > to {
            return Err(MonetaError::msg("Начало периода не может быть позже конца"));
        }
    }
    Ok(())
}

/// Обрезает и нормализует комментарий операции.
pub fn sanitize_note(note: &str) -> String {
    note.trim().chars().take(500).collect()
}

/// Проверяет название категории (непустое, разумная длина).
pub fn validate_category_name(name: &str) -> MonetaResult<String> {
    let trimmed: String = name.trim().chars().take(60).collect();
    if trimmed.is_empty() {
        return Err(MonetaError::msg("Введите название категории"));
    }
    Ok(trimmed)
}

/// Проверяет идентификатор иконки Lucide: только строчные буквы, цифры и дефис.
pub fn validate_icon(icon: &str) -> MonetaResult<String> {
    let trimmed = icon.trim();
    let ok = !trimmed.is_empty()
        && trimmed
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if !ok {
        return Err(MonetaError::msg(
            "Некорректный идентификатор иконки (строчные латинские буквы, цифры и дефис)",
        ));
    }
    Ok(trimmed.to_string())
}

/// Проверяет цвет из палитры приложения.
pub fn validate_color(color: &str) -> MonetaResult<String> {
    const PALETTE: &[&str] = &["green", "blue", "purple", "orange", "red"];
    let trimmed = color.trim();
    if !PALETTE.contains(&trimmed) {
        return Err(MonetaError::msg(
            "Цвет должен быть одним из: green, blue, purple, orange, red",
        ));
    }
    Ok(trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_are_validated() {
        assert!(validate_date("2026-12-10").is_ok());
        assert!(validate_date("2024-02-29").is_ok()); // високосный год
        assert!(validate_date("2026-02-29").is_err()); // 2026 не високосный
        assert!(validate_date("2026-13-01").is_err());
        assert!(validate_date("10.12.2026").is_err());
        assert!(validate_date("").is_err());
    }

    #[test]
    fn months_are_validated() {
        assert!(validate_month("2026-12").is_ok());
        assert!(validate_month("2026-00").is_err());
        assert!(validate_month("2026-13").is_err());
        assert!(validate_month("12.2026").is_err());
    }

    #[test]
    fn names_icons_colors() {
        assert!(validate_category_name("  Кафе  ").unwrap() == "Кафе");
        assert!(validate_category_name("   ").is_err());
        assert!(validate_icon("shopping-cart").is_ok());
        assert!(validate_icon("Bad Icon!").is_err());
        assert!(validate_color("green").is_ok());
        assert!(validate_color("pink").is_err());
    }

    #[test]
    fn csv_amount_formatting() {
        assert_eq!(minor_to_csv(125050), "1250.50");
        assert_eq!(minor_to_csv(5), "0.05");
        assert_eq!(minor_to_csv(-1234), "-12.34");
    }
}
