//! Резервное копирование и восстановление базы данных.
//!
//! Копирование использует SQLite Online Backup API (feature `backup` rusqlite),
//! поэтому копия консистентна даже при активном WAL. Перед восстановлением
//! текущая база автоматически сохраняется в файл `.pre-restore`.

use std::path::{Path, PathBuf};

use rusqlite::backup::Backup;
use rusqlite::Connection;

use crate::error::{MonetaError, MonetaResult};
use crate::migrations;

/// Создаёт полную резервную копию базы в указанный файл.
///
/// Если файл назначения существует, он будет перезаписан; сама база при этом
/// не изменяется.
pub fn backup_to(conn: &Connection, target: &Path) -> MonetaResult<()> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut dst = Connection::open(target)?;
    let backup = Backup::new(conn, &mut dst)?;
    backup
        .run_to_completion(64, std::time::Duration::from_millis(10), None)
        .map_err(|e| MonetaError::msg(format!("Не удалось создать копию: {e}")))?;
    Ok(())
}

/// Результат восстановления.
pub struct RestoreReport {
    pub pre_restore_backup: PathBuf,
}

/// Восстанавливает базу из файла копии.
///
/// 1. Проверяет, что в копии корректная база Moneta (миграции применяются
///    к копии, не трогая пользовательскую базу).
/// 2. Сохраняет текущую базу в `<db>.pre-restore` — на случай отката.
/// 3. Копирует данные из резервной базы в текущую в одной транзакции
///    (table-by-table через backup API нельзя частично — используем
///    файловое копирование подготовленной копии).
pub fn restore_from(live_path: &Path, backup_path: &Path) -> MonetaResult<RestoreReport> {
    if !backup_path.exists() {
        return Err(MonetaError::msg("Файл резервной копии не найден"));
    }

    // 1. Проверяем копию на отдельном подключении.
    let verify_conn = Connection::open(backup_path)?;
    migrate_verify_only(&verify_conn)?;

    // 2. Автоматический бэкап текущей базы перед перезаписью.
    let pre_restore = live_path.with_extension("db.pre-restore");
    backup_file_to_file(live_path, &pre_restore)?;

    // 3. Восстановление через backup API: содержимое копии переносится в
    //    живую базу целиком, консистентно.
    let src = Connection::open(backup_path)?;
    let mut dst = Connection::open(live_path)?;
    let backup = Backup::new(&src, &mut dst)?;
    backup
        .run_to_completion(64, std::time::Duration::from_millis(10), None)
        .map_err(|e| MonetaError::msg(format!("Не удалось восстановить базу: {e}")))?;

    Ok(RestoreReport {
        pre_restore_backup: pre_restore,
    })
}

/// Копирует файл базы в файл напрямую (для pre-restore достаточно
/// консистентной копии через backup API на живом подключении).
fn backup_file_to_file(live_path: &Path, target: &Path) -> MonetaResult<()> {
    let live = Connection::open(live_path)?;
    backup_to(&live, target)
}

/// Проверка, что файл — валидная база Moneta: читаемая схема нужной версии.
pub fn migrate_verify_only(conn: &Connection) -> MonetaResult<()> {
    let version: u32 = conn
        .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
        .map(|v| v.max(0) as u32)?;
    if version == 0 {
        // Могла ли это быть база Moneta без миграций? Нет: v1 проставляет 1.
        return Err(MonetaError::msg(
            "Файл не похож на базу Moneta (нет версии схемы). Возможно, файл повреждён.",
        ));
    }
    if version > migrations::SCHEMA_VERSION {
        return Err(MonetaError::msg(format!(
            "Копия создана более новой версией Moneta (схема {version}) и не может быть восстановлена"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::budget;
    use crate::migrations::open_and_migrate;
    use crate::transactions::{self, TransactionInput};

    fn add_expense(conn: &Connection, amount: &str) {
        let food: i64 = conn
            .query_row(
                "SELECT id FROM categories WHERE name='Продукты' AND type='expense'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        transactions::create(
            conn,
            &TransactionInput {
                tx_type: "expense".into(),
                category_id: food,
                amount_rubles: amount.into(),
                date: "2026-12-01".into(),
                note: "".into(),

                account_id: None,
            },
        )
        .unwrap();
    }

    #[test]
    fn backup_and_restore_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("moneta.db");
        let backup_file = dir.path().join("backup.db");

        {
            let conn = open_and_migrate(&live).unwrap();
            add_expense(&conn, "100");
            budget::set_total_limit(&conn, "2026-12", "40000").unwrap();
            backup_to(&conn, &backup_file).unwrap();
        }

        // Пользователь работает дальше: новые данные в live, в копии — старые.
        {
            let conn = open_and_migrate(&live).unwrap();
            add_expense(&conn, "200");
            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
                .unwrap();
            assert_eq!(count, 2);
        }

        let report = restore_from(&live, &backup_file).unwrap();
        assert!(report.pre_restore_backup.exists());

        let conn = open_and_migrate(&live).unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1); // восстановлено состояние копии
        let budget = budget::overview(&conn, "2026-12").unwrap();
        assert_eq!(budget.total_limit_minor, 4_000_000);
    }

    #[test]
    fn restore_rejects_garbage() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("moneta.db");
        let garbage = dir.path().join("garbage.db");
        std::fs::write(&garbage, b"this is not sqlite").unwrap();
        let result = restore_from(&live, &garbage);
        assert!(result.is_err());
    }

    #[test]
    fn pre_restore_backup_survives_failed_restore() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("moneta.db");
        {
            let conn = open_and_migrate(&live).unwrap();
            add_expense(&conn, "300");
        }
        // «Копия» от более новой версии схемы.
        let newer = dir.path().join("newer.db");
        {
            let conn = open_and_migrate(&newer).unwrap();
            conn.execute_batch("PRAGMA user_version = 999;").unwrap();
        }
        assert!(restore_from(&live, &newer).is_err());
        // Живая база не пострадала.
        let conn = open_and_migrate(&live).unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }
}
