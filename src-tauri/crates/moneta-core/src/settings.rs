//! Настройки приложения (key-value в SQLite): валюта и прочие параметры.

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use crate::error::{MonetaError, MonetaResult};

/// Поддерживаемые валюты интерфейса. Первая версия — RUB, как в задании;
/// остальные коды зарезервированы для будущих версий.
pub const SUPPORTED_CURRENCIES: &[(&str, &str)] = &[("RUB", "₽")];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSettings {
    /// Код валюты (RUB).
    pub currency: String,
    /// Символ валюты (₽).
    pub currency_symbol: String,
    /// Тема оформления (dark|light). Сейчас применяется dark.
    pub theme: String,
    /// Напоминания о бюджете.
    pub budget_notifications: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            currency: "RUB".into(),
            currency_symbol: "₽".into(),
            theme: "dark".into(),
            budget_notifications: true,
        }
    }
}

fn symbol_for(code: &str) -> MonetaResult<&'static str> {
    SUPPORTED_CURRENCIES
        .iter()
        .find(|(c, _)| *c == code)
        .map(|(_, s)| *s)
        .ok_or_else(|| MonetaError::msg(format!("Валюта «{code}» не поддерживается")))
}

/// Загружает настройки, дополняя отсутствующие ключи значениями по умолчанию.
pub fn load(conn: &Connection) -> MonetaResult<AppSettings> {
    let mut settings = AppSettings::default();
    let mut stmt = conn.prepare("SELECT key, value FROM app_settings")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (key, value) = row?;
        match key.as_str() {
            "currency" => {
                // Повреждённое значение в БД не должно блокировать запуск
                // приложения: откатываемся к валюте по умолчанию.
                if symbol_for(&value).is_ok() {
                    settings.currency = value.clone();
                    settings.currency_symbol = symbol_for(&value)?.to_string();
                }
            }
            "theme" if value == "dark" || value == "light" => settings.theme = value,
            "budget_notifications" => settings.budget_notifications = value == "true",
            _ => {}
        }
    }
    Ok(settings)
}

/// Сохраняет настройки полностью, одной транзакцией.
pub fn save(conn: &Connection, settings: &AppSettings) -> MonetaResult<()> {
    symbol_for(&settings.currency)?;
    if settings.theme != "dark" && settings.theme != "light" {
        return Err(MonetaError::msg("Тема должна быть dark или light"));
    }
    conn.execute_batch("BEGIN")?;
    let result = (|| -> MonetaResult<()> {
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES ('currency', ?1) \
             ON CONFLICT(key) DO UPDATE SET value = ?1",
            params![settings.currency],
        )?;
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES ('theme', ?1) \
             ON CONFLICT(key) DO UPDATE SET value = ?1",
            params![settings.theme],
        )?;
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES ('budget_notifications', ?1) \
             ON CONFLICT(key) DO UPDATE SET value = ?1",
            params![settings.budget_notifications.to_string()],
        )?;
        Ok(())
    })();
    match result {
        Ok(()) => conn.execute_batch("COMMIT").map_err(Into::into),
        Err(err) => {
            conn.execute_batch("ROLLBACK")?;
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::open_in_memory;

    #[test]
    fn defaults_then_save_then_load() {
        let conn = open_in_memory().unwrap();
        let first = load(&conn).unwrap();
        assert_eq!(first.currency, "RUB");
        assert_eq!(first.currency_symbol, "₽");
        assert!(first.budget_notifications);

        let mut changed = first.clone();
        changed.currency = "USD".into();
        assert!(save(&conn, &changed).is_err()); // неподдерживаемая валюта

        changed.currency = "RUB".into();
        changed.budget_notifications = false;
        save(&conn, &changed).unwrap();
        let reloaded = load(&conn).unwrap();
        assert!(!reloaded.budget_notifications);
        assert_eq!(reloaded.currency, "RUB");
    }

    #[test]
    fn bad_theme_rejected() {
        let conn = open_in_memory().unwrap();
        let mut s = load(&conn).unwrap();
        s.theme = "neon".into();
        assert!(save(&conn, &s).is_err());
    }

    #[test]
    fn corrupted_currency_does_not_break_load() {
        // Испорченное значение в базе откатывается к RUB, а не ломает запуск.
        let conn = open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES ('currency', 'USD')",
            [],
        )
        .unwrap();
        let settings = load(&conn).unwrap();
        assert_eq!(settings.currency, "RUB");
        assert_eq!(settings.currency_symbol, "₽");
    }
}
