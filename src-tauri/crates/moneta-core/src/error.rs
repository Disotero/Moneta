//! Модель ошибок `moneta-core`. Все ошибки домена сериализуются в JSON
//! c человеческими сообщениями на русском, чтобы frontend мог показать их пользователю.

use serde::Serialize;

/// Минимальная замена `anyhow::Error` для хранения источника ошибки.
pub type BoxedError = Box<dyn std::error::Error + Send + Sync>;

/// Ошибка доменного слоя. `user_message` — текст для показа в интерфейсе.
#[derive(Debug)]
pub struct MonetaError {
    pub user_message: String,
    pub source: Option<BoxedError>,
}

impl MonetaError {
    pub fn msg(message: impl Into<String>) -> Self {
        Self {
            user_message: message.into(),
            source: None,
        }
    }
}

impl std::fmt::Display for MonetaError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.user_message)
    }
}

impl std::error::Error for MonetaError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.source
            .as_ref()
            .map(|e| e.as_ref() as &(dyn std::error::Error + 'static))
    }
}

impl From<rusqlite::Error> for MonetaError {
    fn from(err: rusqlite::Error) -> Self {
        Self {
            user_message: format!("Ошибка базы данных: {err}"),
            source: Some(Box::new(err)),
        }
    }
}

impl From<std::io::Error> for MonetaError {
    fn from(err: std::io::Error) -> Self {
        Self {
            user_message: format!("Файловая ошибка: {err}"),
            source: Some(Box::new(err)),
        }
    }
}

impl From<serde_json::Error> for MonetaError {
    fn from(err: serde_json::Error) -> Self {
        Self {
            user_message: format!("Ошибка сериализации: {err}"),
            source: Some(Box::new(err)),
        }
    }
}

/// Результат доменной операции.
pub type MonetaResult<T> = Result<T, MonetaError>;

/// Сериализуемое представление ошибки для IPC-границы Tauri.
#[derive(Debug, Serialize)]
pub struct ErrorPayload {
    pub message: String,
}

impl From<MonetaError> for ErrorPayload {
    fn from(err: MonetaError) -> Self {
        Self {
            message: err.user_message,
        }
    }
}
