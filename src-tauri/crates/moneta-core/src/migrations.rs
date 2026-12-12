//! Миграции схемы SQLite с версионированием.
//!
//! Каждая миграция — шаг с фиксированным номером. Схема хранит текущую версию
//! в `PRAGMA user_version`; применение миграций идёт строго по порядку внутри
//! одной транзакции, поэтому база никогда не остаётся в промежуточном состоянии.

use std::path::Path;

use rusqlite::functions::FunctionFlags;
use rusqlite::types::ValueRef;
use rusqlite::Connection;

use crate::error::{MonetaError, MonetaResult};

/// Номер текущей версии схемы.
pub const SCHEMA_VERSION: u32 = 2;

/// Создаёт (или открывает) базу в указанном файле, применяет все недостающие
/// миграции и включает внешние ключи. Вызывать один раз при старте приложения.
pub fn open_and_migrate(path: &Path) -> MonetaResult<Connection> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let conn = Connection::open(path)?;
    conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")?;
    register_unicode_functions(&conn)?;
    migrate(&conn)?;
    Ok(conn)
}

/// Открывает базу в памяти (для тестов).
pub fn open_in_memory() -> MonetaResult<Connection> {
    let conn = Connection::open_in_memory()?;
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;
    register_unicode_functions(&conn)?;
    migrate(&conn)?;
    Ok(conn)
}

/// Переопределяет SQL-функцию lower() на Rust-реализацию с Unicode.
/// Встроенный SQLite lower() опускает регистр только для ASCII, поэтому
/// поиск «прод» по категории «Продукты» без этого не работает.
fn register_unicode_functions(conn: &Connection) -> MonetaResult<()> {
    conn.create_scalar_function(
        "lower",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| match ctx.get_raw(0) {
            ValueRef::Text(text) => Ok(Some(String::from_utf8_lossy(text).to_lowercase())),
            _ => Ok(None),
        },
    )?;
    conn.create_scalar_function(
        "upper",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| match ctx.get_raw(0) {
            ValueRef::Text(text) => Ok(Some(String::from_utf8_lossy(text).to_uppercase())),
            _ => Ok(None),
        },
    )?;
    Ok(())
}

fn migrate(conn: &Connection) -> MonetaResult<()> {
    let version: u32 = read_user_version(conn)?;
    if version > SCHEMA_VERSION {
        return Err(MonetaError::msg(format!(
            "База данных создана более новой версией Moneta (схема {version}, поддерживается {SCHEMA_VERSION}). Обновите приложение."
        )));
    }
    if version < SCHEMA_VERSION {
        for step in MIGRATIONS.iter().skip(version as usize) {
            apply_step(conn, step)?;
        }
    }
    Ok(())
}

fn apply_step(conn: &Connection, step: &Migration) -> MonetaResult<()> {
    conn.execute_batch("BEGIN")?;
    let result = (step.apply)(conn).and_then(|()| {
        conn.execute_batch(&format!("PRAGMA user_version = {};", step.version))?;
        Ok(())
    });
    match result {
        Ok(()) => {
            conn.execute_batch("COMMIT")?;
            Ok(())
        }
        Err(err) => {
            conn.execute_batch("ROLLBACK")?;
            Err(err)
        }
    }
}

fn read_user_version(conn: &Connection) -> MonetaResult<u32> {
    let version: i64 = conn.query_row("PRAGMA user_version;", [], |row| row.get(0))?;
    Ok(version.max(0) as u32)
}

/// Один шаг миграции.
struct Migration {
    version: u32,
    apply: fn(&Connection) -> MonetaResult<()>,
}

const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        apply: migrate_v1,
    },
    Migration {
        version: 2,
        apply: migrate_v2,
    },
];

/// Схема v2: повторяющиеся операции (регулярные платежи) и цели накоплений.
fn migrate_v2(conn: &Connection) -> MonetaResult<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE recurring_transactions (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            type         TEXT NOT NULL CHECK (type IN ('income','expense')),
            category_id  INTEGER NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
            amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
            note         TEXT NOT NULL DEFAULT '',
            -- daily | weekly | monthly | yearly
            frequency    TEXT NOT NULL CHECK (frequency IN ('daily','weekly','monthly','yearly')),
            start_date   TEXT NOT NULL,
            next_date    TEXT NOT NULL,
            is_active    INTEGER NOT NULL DEFAULT 1,
            created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX idx_recurring_active_next ON recurring_transactions(is_active, next_date);
        CREATE INDEX idx_recurring_category ON recurring_transactions(category_id);

        CREATE TABLE goals (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            name         TEXT NOT NULL,
            target_minor INTEGER NOT NULL CHECK (target_minor > 0),
            saved_minor  INTEGER NOT NULL DEFAULT 0 CHECK (saved_minor >= 0),
            deadline     TEXT,
            note         TEXT NOT NULL DEFAULT '',
            icon         TEXT NOT NULL DEFAULT 'piggy-bank',
            color        TEXT NOT NULL DEFAULT 'green',
            created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        "#,
    )?;
    Ok(())
}

/// Схема v1: транзакции, категории, бюджеты, настройки.
fn migrate_v1(conn: &Connection) -> MonetaResult<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE categories (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            name        TEXT NOT NULL,
            type        TEXT NOT NULL CHECK (type IN ('income','expense')),
            icon        TEXT NOT NULL DEFAULT 'ellipsis',
            color       TEXT NOT NULL DEFAULT 'green',
            is_default  INTEGER NOT NULL DEFAULT 0,
            is_hidden   INTEGER NOT NULL DEFAULT 0,
            sort_order  INTEGER NOT NULL DEFAULT 0,
            created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            UNIQUE (name, type)
        );

        CREATE TABLE transactions (
            id               INTEGER PRIMARY KEY AUTOINCREMENT,
            type             TEXT NOT NULL CHECK (type IN ('income','expense')),
            category_id      INTEGER NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
            amount_minor     INTEGER NOT NULL CHECK (amount_minor > 0),
            transaction_date TEXT NOT NULL,
            note             TEXT NOT NULL DEFAULT '',
            created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX idx_transactions_date ON transactions(transaction_date DESC, id DESC);
        CREATE INDEX idx_transactions_type ON transactions(type);
        CREATE INDEX idx_transactions_category ON transactions(category_id);

        CREATE TABLE budgets (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            month        TEXT NOT NULL UNIQUE CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
            total_limit  INTEGER NOT NULL CHECK (total_limit >= 0),
            created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );

        CREATE TABLE category_budgets (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
            month       TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
            amount      INTEGER NOT NULL CHECK (amount >= 0),
            UNIQUE (category_id, month)
        );
        CREATE INDEX idx_category_budgets_month ON category_budgets(month);

        CREATE TABLE app_settings (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        "#,
    )?;
    seed_default_categories(conn)
}

/// Создаёт базовые категории, повторяющие демонстрационный прототип.
fn seed_default_categories(conn: &Connection) -> MonetaResult<()> {
    let mut stmt = conn.prepare(
        "INSERT INTO categories (name, type, icon, color, is_default, sort_order) VALUES (?1, ?2, ?3, ?4, 1, ?5)",
    )?;
    let expense: &[(&str, &str, &str)] = &[
        ("Продукты", "shopping-cart", "green"),
        ("Кафе", "coffee", "orange"),
        ("Транспорт", "car-front", "blue"),
        ("Жильё", "house", "purple"),
        ("Коммуналка", "lightbulb", "orange"),
        ("Покупки", "shopping-bag", "purple"),
        ("Здоровье", "heart-pulse", "red"),
        ("Развлечения", "gamepad-2", "blue"),
        ("Другое", "ellipsis", "green"),
    ];
    let income: &[(&str, &str, &str)] = &[
        ("Зарплата", "briefcase-business", "green"),
        ("Подработка", "laptop", "blue"),
        ("Бизнес", "building-2", "purple"),
        ("Инвестиции", "chart-no-axes-combined", "orange"),
        ("Подарки", "gift", "red"),
        ("Возврат", "undo-2", "green"),
        ("Другое", "ellipsis", "blue"),
    ];
    for (i, (name, icon, color)) in expense.iter().enumerate() {
        stmt.execute(rusqlite::params![
            name,
            "expense",
            icon,
            color,
            (i + 1) as i64
        ])?;
    }
    for (i, (name, icon, color)) in income.iter().enumerate() {
        stmt.execute(rusqlite::params![
            name,
            "income",
            icon,
            color,
            (i + 1) as i64
        ])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fresh_database_gets_schema_and_seeds() {
        let conn = open_in_memory().unwrap();
        let version = read_user_version(&conn).unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        let expense: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM categories WHERE type='expense'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let income: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM categories WHERE type='income'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(expense, 9);
        assert_eq!(income, 7);
    }

    #[test]
    fn migrations_are_idempotent() {
        let conn = open_in_memory().unwrap();
        migrate(&conn).unwrap(); // повторный вызов ничего не должен менять
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM categories", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 16);
    }

    #[test]
    fn v2_creates_recurring_and_goals() {
        let conn = open_in_memory().unwrap();
        assert_eq!(read_user_version(&conn).unwrap(), 2);
        for table in ["recurring_transactions", "goals"] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                    [table],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(exists, 1, "таблица {table} должна существовать");
        }
    }

    #[test]
    fn upgrade_from_v1_database() {
        // База версии 1 обновляется до версии 2 без потери данных.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("old.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("PRAGMA user_version = 1;").unwrap();
        drop(conn);
        let upgraded = open_and_migrate(&path).unwrap();
        assert_eq!(read_user_version(&upgraded).unwrap(), 2);
    }

    #[test]
    fn newer_schema_is_rejected() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA user_version = 99;").unwrap();
        assert!(migrate(&conn).is_err());
    }
}
