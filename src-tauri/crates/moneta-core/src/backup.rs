//! Резервное копирование и восстановление базы данных.
//!
//! Копирование использует SQLite Online Backup API (feature `backup` rusqlite),
//! поэтому копия консистентна даже при активном WAL. Перед восстановлением
//! текущая база автоматически сохраняется в файл `.pre-restore`.
//!
//! Зашифрованные копии: файл базы перед записью шифруется форматом age
//! с паролем (scrypt KDF + ChaCha20-Poly1305) — криптография целиком в
//! проверенной библиотеке `age`, собственные алгоритмы не используются.

use std::io::{Read, Write};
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

// ---------- Зашифрованные резервные копии (age) ----------

/// Создаёт зашифрованную резервную копию базы.
///
/// Снимок базы делается через SQLite Backup API во временный файл рядом
/// с назначением, затем шифруется паролем форматом age и записывается в
/// целевой файл; временный файл удаляется. Пароль не сохраняется нигде:
/// без него копия не читается.
pub fn backup_encrypted_to(conn: &Connection, target: &Path, password: &str) -> MonetaResult<()> {
    validate_backup_password(password)?;
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = temp_sibling(target, ".tmp");
    let encrypt_result = (|| -> MonetaResult<()> {
        backup_to(conn, &tmp)?;
        let plain = std::fs::read(&tmp)?;
        let passphrase = age::secrecy::SecretString::from(password.to_string());
        let encryptor = age::Encryptor::with_user_passphrase(passphrase);
        let mut out = std::fs::File::create(target)?;
        let mut writer = encryptor.wrap_output(&mut out)?;
        writer.write_all(&plain)?;
        writer.finish()?;
        out.flush()?;
        Ok(())
    })();
    // Временный снимок не оставляем в любом исходе.
    let _ = std::fs::remove_file(&tmp);
    encrypt_result?;
    Ok(())
}

/// Восстанавливает базу из зашифрованной копии.
///
/// Копия расшифровывается паролем во временный файл, проверяется, что
/// это база Moneta, дальше — обычный сценарий восстановления
/// (со страховочной копией текущей базы).
pub fn restore_encrypted_from(
    live_path: &Path,
    backup_path: &Path,
    password: &str,
) -> MonetaResult<RestoreReport> {
    if !backup_path.exists() {
        return Err(MonetaError::msg("Файл резервной копии не найден"));
    }
    let cipher = std::fs::read(backup_path)?;
    let mut plain = Vec::new();
    let decrypt_result = (|| -> MonetaResult<()> {
        let decryptor = age::Decryptor::new(&cipher[..])
            .map_err(|_| MonetaError::msg("Файл не является зашифрованной копией age"))?;
        let passphrase = age::secrecy::SecretString::from(password.to_string());
        let identity = age::scrypt::Identity::new(passphrase);
        let mut reader = decryptor
            .decrypt(std::iter::once(&identity as &dyn age::Identity))
            .map_err(|_| {
                MonetaError::msg(
                    "Не удалось расшифровать копию: пароль неверный или файл повреждён",
                )
            })?;
        reader.read_to_end(&mut plain)?;
        Ok(())
    })();
    decrypt_result?;

    let tmp = temp_sibling(backup_path, ".dec.tmp");
    let restore_result = (|| -> MonetaResult<RestoreReport> {
        std::fs::write(&tmp, &plain)?;
        restore_from(live_path, &tmp)
    })();
    let _ = std::fs::remove_file(&tmp);
    restore_result
}

/// Минимальная длина пароля зашифрованной копии.
const MIN_PASSWORD_LEN: usize = 4;

/// Пароль короче минимального отклоняется: короткий пароль против scrypt
/// перебирается слишком быстро, а пользователь должен осознавать, что
/// основной пароль — единственный ключ к копии.
fn validate_backup_password(password: &str) -> MonetaResult<()> {
    if password.chars().count() < MIN_PASSWORD_LEN {
        return Err(MonetaError::msg(format!(
            "Пароль копии должен быть не короче {MIN_PASSWORD_LEN} символов"
        )));
    }
    Ok(())
}

/// Путь рядом с файлом с суффиксом: безопасная временная зона внутри
/// того же каталога (файловая система одна, переименование не нужно).
fn temp_sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "moneta-backup".to_string());
    name.push_str(suffix);
    path.with_file_name(name)
}

// ---------- Ротация резервных копий ----------

/// Оставляет только `keep` самых свежих файлов по префиксу и маске
/// расширения в каталоге; остальные удаляются. Возвращает число удалённых.
///
/// Ротация применяется к автоматическим копиям (снимки перед обновлением
/// схемы), чтобы каталог с базой не зарастал файлами после нескольких
/// обновлений подряд.
pub fn rotate_backups(dir: &Path, prefix: &str, keep: usize) -> MonetaResult<usize> {
    if keep == 0 {
        return Err(MonetaError::msg("Ротация: keep должен быть больше нуля"));
    }
    let mut matches: Vec<(PathBuf, std::time::SystemTime)> = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = path.file_name().map(|n| n.to_string_lossy().to_string());
        let Some(name) = name else { continue };
        if !name.starts_with(prefix) {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        matches.push((path, modified));
    }
    // Свежие — в начало.
    matches.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.as_os_str().cmp(b.0.as_os_str())));
    let mut removed = 0usize;
    for (path, _) in matches.into_iter().skip(keep) {
        std::fs::remove_file(path)?;
        removed += 1;
    }
    Ok(removed)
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

    // ---------- Зашифрованные копии ----------

    #[test]
    fn encrypted_backup_roundtrip_and_wrong_password() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("moneta.db");
        let backup_file = dir.path().join("secret.age");

        {
            let conn = open_and_migrate(&live).unwrap();
            add_expense(&conn, "1000");
            budget::set_total_limit(&conn, "2026-12", "50000").unwrap();
            backup_encrypted_to(&conn, &backup_file, "пароль-1234").unwrap();
        }

        // Зашифрованный файл — не SQLite: попытка открыть его как копию
        // отклоняется, шифрование действительно применилось.
        let raw = std::fs::read(&backup_file).unwrap();
        assert!(!raw.starts_with(b"SQLite format 3"));
        assert!(restore_from(&live, &backup_file).is_err());

        // Восстановление с неверным паролем отклоняется, база цела.
        assert!(restore_encrypted_from(&live, &backup_file, "неверный").is_err());
        let conn = open_and_migrate(&live).unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);

        // Восстановление с правильным паролем возвращает состояние копии.
        let report = restore_encrypted_from(&live, &backup_file, "пароль-1234").unwrap();
        assert!(report.pre_restore_backup.exists());
        let conn = open_and_migrate(&live).unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let limit: i64 = conn
            .query_row(
                "SELECT total_limit FROM budgets WHERE month = '2026-12'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(limit, 5_000_000);
    }

    #[test]
    fn encrypted_backup_rejects_short_password() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("moneta.db");
        let conn = open_and_migrate(&live).unwrap();
        let target = dir.path().join("x.age");
        assert!(backup_encrypted_to(&conn, &target, "123").is_err());
        assert!(!target.exists());
    }

    // ---------- Ротация ----------

    #[test]
    fn rotate_keeps_newest_files() {
        use std::time::{Duration, SystemTime};
        let dir = tempfile::tempdir().unwrap();
        let mk = |name: &str, ago: Duration| {
            let path = dir.path().join(name);
            std::fs::write(&path, b"x").unwrap();
            let stamp = SystemTime::now() - ago;
            // Дескриптор с доступом на запись: set_modified на Windows
            // требует FILE_WRITE_ATTRIBUTES, которого нет у File::open
            // (только чтение) — иначе PermissionDenied.
            let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
            file.set_modified(stamp).unwrap();
            path
        };
        mk("moneta.backup-v1-a.db", Duration::from_secs(500));
        mk("moneta.backup-v2-b.db", Duration::from_secs(400));
        mk("moneta.backup-v3-c.db", Duration::from_secs(300));
        mk("moneta.backup-v4-d.db", Duration::from_secs(200));
        mk("прочий-файл.db", Duration::from_secs(100));
        mk("moneta.backup-v5-e.db", Duration::from_secs(50));

        let removed = rotate_backups(dir.path(), "moneta.backup-", 3).unwrap();
        assert_eq!(removed, 2);
        let rest: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert!(rest.contains(&"moneta.backup-v5-e.db".to_string()));
        assert!(rest.contains(&"moneta.backup-v4-d.db".to_string()));
        assert!(rest.contains(&"moneta.backup-v3-c.db".to_string()));
        assert!(rest.contains(&"прочий-файл.db".to_string()));
        assert_eq!(rest.len(), 4, "два старых снимка и только они удалены");
        assert!(rotate_backups(dir.path(), "moneta.backup-", 0).is_err());
    }
}
