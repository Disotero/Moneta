//! PIN-код блокировки приложения.
//!
//! PIN хранится в `app_settings` как `v1$<соль hex>$<хеш hex>`: соль 16 байт и
//! SHA-256 с 10 000 итерациями удорожает перебор по файлу базы. Это защита
//! «от чужих глаз» на семейном компьютере, а не криптографический барьер —
//! файл базы остаётся у пользователя на диске, как и во всех локальных
//! приложениях такого рода.

use rusqlite::{params, Connection};
use sha2::{Digest, Sha256};

use crate::error::{MonetaError, MonetaResult};

const PIN_KEY: &str = "security.pin";
const ITERATIONS: u32 = 10_000;

/// Проверяет формат PIN: 4–6 цифр.
fn validate_pin_format(pin: &str) -> MonetaResult<()> {
    let ok = (4..=6).contains(&pin.chars().count()) && pin.chars().all(|c| c.is_ascii_digit());
    if !ok {
        return Err(MonetaError::msg("PIN-код должен состоять из 4–6 цифр"));
    }
    Ok(())
}

/// Хеширует PIN с солью: SHA-256 с 10 000 итераций.
fn hash_pin(pin: &str, salt: &[u8]) -> [u8; 32] {
    let mut acc = Sha256::new();
    acc.update(salt);
    acc.update(pin.as_bytes());
    let mut cur: [u8; 32] = acc.finalize().into();
    for _ in 0..ITERATIONS {
        let mut h = Sha256::new();
        h.update(cur);
        cur = h.finalize().into();
    }
    cur
}

/// Случайная соль из доступной системной энтропии (RandomState в Rust
/// инициализируется случайными данными ОС на каждый вызов).
fn random_salt() -> [u8; 16] {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    use std::time::{SystemTime, UNIX_EPOCH};

    let mut salt = [0u8; 16];
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let a = {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(now.as_secs());
        h.write_u32(now.subsec_nanos());
        h.finish()
    };
    let b = {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(now.as_nanos() as u64);
        h.write_u64(std::process::id() as u64);
        h.finish()
    };
    salt[..8].copy_from_slice(&a.to_ne_bytes());
    salt[8..].copy_from_slice(&b.to_ne_bytes());
    salt
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) || !text.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = Vec::with_capacity(text.len() / 2);
    let chars: Vec<char> = text.chars().collect();
    for pair in chars.chunks(2) {
        let hi = pair[0].to_digit(16)?;
        let lo = pair[1].to_digit(16)?;
        out.push((hi * 16 + lo) as u8);
    }
    Some(out)
}

/// Считывает сохранённые (соль, хеш), если PIN установлен.
fn stored(conn: &Connection) -> MonetaResult<Option<(Vec<u8>, Vec<u8>)>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM app_settings WHERE key = ?1",
            params![PIN_KEY],
            |row| row.get(0),
        )
        .map(Some)
        .or_else(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(other),
        })?;
    let Some(raw) = raw else { return Ok(None) };
    let parts: Vec<&str> = raw.split('$').collect();
    if parts.len() != 3 || parts[0] != "v1" {
        return Err(MonetaError::msg("PIN в базе повреждён"));
    }
    let salt = unhex(parts[1]).ok_or_else(|| MonetaError::msg("PIN в базе повреждён"))?;
    let hash = unhex(parts[2]).ok_or_else(|| MonetaError::msg("PIN в базе повреждён"))?;
    Ok(Some((salt, hash)))
}

/// Установлен ли PIN.
pub fn has_pin(conn: &Connection) -> MonetaResult<bool> {
    Ok(stored(conn)?.is_some())
}

/// Проверяет PIN. `false` — неверный PIN; повреждённая запись — ошибка.
pub fn verify_pin(conn: &Connection, pin: &str) -> MonetaResult<bool> {
    let Some((salt, hash)) = stored(conn)? else {
        return Err(MonetaError::msg("PIN-код не установлен"));
    };
    let computed = hash_pin(pin, &salt);
    Ok(computed.as_slice() == hash.as_slice())
}

/// Устанавливает или меняет PIN. Если PIN уже задан, требуется текущий.
pub fn set_pin(conn: &Connection, new_pin: &str, current: Option<&str>) -> MonetaResult<()> {
    validate_pin_format(new_pin)?;
    if has_pin(conn)? {
        let current = current
            .ok_or_else(|| MonetaError::msg("PIN уже установлен: введите текущий PIN-код"))?;
        if !verify_pin(conn, current)? {
            return Err(MonetaError::msg("Текущий PIN-код неверен"));
        }
    }
    let salt = random_salt();
    let hash = hash_pin(new_pin, &salt);
    conn.execute(
        "INSERT INTO app_settings (key, value) VALUES (?1, ?2) \
         ON CONFLICT(key) DO UPDATE SET value = ?2",
        params![PIN_KEY, format!("v1${}${}", hex(&salt), hex(&hash))],
    )?;
    Ok(())
}

/// Удаляет PIN после проверки текущего.
pub fn remove_pin(conn: &Connection, current: &str) -> MonetaResult<()> {
    if !has_pin(conn)? {
        return Err(MonetaError::msg("PIN-код не установлен"));
    }
    if !verify_pin(conn, current)? {
        return Err(MonetaError::msg("Текущий PIN-код неверен"));
    }
    conn.execute("DELETE FROM app_settings WHERE key = ?1", params![PIN_KEY])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::open_in_memory;

    #[test]
    fn set_verify_remove_flow() {
        let conn = open_in_memory().unwrap();
        assert!(!has_pin(&conn).unwrap());

        // Формат: 4–6 цифр.
        assert!(set_pin(&conn, "12", None).is_err());
        assert!(set_pin(&conn, "1234567", None).is_err());
        assert!(set_pin(&conn, "12a4", None).is_err());

        set_pin(&conn, "4321", None).unwrap();
        assert!(has_pin(&conn).unwrap());
        assert!(verify_pin(&conn, "4321").unwrap());
        assert!(!verify_pin(&conn, "4320").unwrap());
        assert!(!verify_pin(&conn, "43211").unwrap());

        // Смена без текущего PIN невозможна, с неверным — тоже.
        assert!(set_pin(&conn, "9999", None).is_err());
        assert!(set_pin(&conn, "9999", Some("0000")).is_err());
        set_pin(&conn, "9999", Some("4321")).unwrap();
        assert!(verify_pin(&conn, "9999").unwrap());

        // Удаление с неверным PIN невозможно.
        assert!(remove_pin(&conn, "4321").is_err());
        remove_pin(&conn, "9999").unwrap();
        assert!(!has_pin(&conn).unwrap());
        assert!(verify_pin(&conn, "9999").is_err()); // PIN больше не установлен
    }

    #[test]
    fn different_salts_for_same_pin() {
        // Одинаковый PIN у двух баз даёт разные записи (соли разные).
        let conn1 = open_in_memory().unwrap();
        let conn2 = open_in_memory().unwrap();
        set_pin(&conn1, "1111", None).unwrap();
        set_pin(&conn2, "1111", None).unwrap();
        let v1: String = conn1
            .query_row(
                "SELECT value FROM app_settings WHERE key='security.pin'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let v2: String = conn2
            .query_row(
                "SELECT value FROM app_settings WHERE key='security.pin'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_ne!(v1, v2);
    }
}
