//! Состояние приложения: путь к базе + подключение под мьютексом.

use std::path::PathBuf;
use std::sync::Mutex;

use moneta_core::error::MonetaResult;
use moneta_core::migrations::open_and_migrate;

pub struct AppState {
    pub db: Mutex<rusqlite::Connection>,
    pub db_path: PathBuf,
}

impl AppState {
    pub fn new(conn: rusqlite::Connection, db_path: PathBuf) -> Self {
        Self {
            db: Mutex::new(conn),
            db_path,
        }
    }

    /// Создаёт состояние, открывая (и мигрируя) базу в указанном месте.
    pub fn open(db_path: PathBuf) -> MonetaResult<Self> {
        let conn = open_and_migrate(&db_path)?;
        Ok(Self::new(conn, db_path))
    }
}
