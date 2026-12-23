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
pub const SCHEMA_VERSION: u32 = 7;

/// Создаёт (или открывает) базу в указанном файле, применяет все недостающие
/// миграции и включает внешние ключи. Вызывать один раз при старте приложения.
///
/// Перед обновлением существующей базы на новую версию схемы автоматически
/// создаётся резервная копия (`VACUUM INTO`) рядом с файлом базы: если
/// миграция упала, данные можно восстановить из копии без потерь.
pub fn open_and_migrate(path: &Path) -> MonetaResult<Connection> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let conn = Connection::open(path)?;
    conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")?;
    register_unicode_functions(&conn)?;
    let version = read_user_version(&conn)?;
    if (1..SCHEMA_VERSION).contains(&version) {
        backup_before_upgrade(&conn, path, version)?;
    }
    migrate(&conn)?;
    Ok(conn)
}

/// Снимок базы перед обновлением схемы: `<имя>.backup-v<старая>-<метка>.db`.
/// Ошибка копирования прерывает обновление — база остаётся на старой версии.
///
/// После снимка применяется ротация: в каталоге остаются самые свежие
/// копии обновлений (`KEEP_UPGRADE_BACKUPS`), старые удаляются.
fn backup_before_upgrade(conn: &Connection, path: &Path, version: u32) -> MonetaResult<()> {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("moneta");
    let backup_path =
        path.with_file_name(format!("{stem}.backup-v{version}-{}.db", timestamp_stamp()));
    conn.execute(
        "VACUUM INTO ?1",
        rusqlite::params![backup_path.to_string_lossy()],
    )?;
    // Ротация: снимок уже создан, поэтому даже если удалить старые копии
    // не удалось, обновление не должно прерываться — копии накапливаются,
    // данные не страдают.
    let _ = crate::backup::rotate_backups(
        path.parent().unwrap_or(Path::new(".")),
        &format!("{stem}.backup-"),
        KEEP_UPGRADE_BACKUPS,
    );
    Ok(())
}

/// Сколько автоматических снимков перед обновлением схемы хранится.
const KEEP_UPGRADE_BACKUPS: usize = 5;

/// Метка времени YYYYMMDD-HHMMSS (UTC) для имён резервных копий.
fn timestamp_stamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let day = crate::analytics::date_from_epoch((secs / 86_400) as i64).replace('-', "");
    let rest = secs % 86_400;
    format!(
        "{}-{:02}{:02}{:02}",
        day,
        rest / 3600,
        rest % 3600 / 60,
        rest % 60
    )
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
        // Перестройка таблиц с внешними ключами (v5) выполняется при
        // выключенном контроле FK: PRAGMA foreign_keys игнорируется внутри
        // транзакции, а DROP TABLE родительской таблицы при включённых FK
        // каскадно удалил бы всю историю платежей. Контроль возвращается
        // сразу после шагов; существующие данные не перепроверяются и
        // остаются валидными.
        conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
        let result = (|| -> MonetaResult<()> {
            for step in MIGRATIONS.iter().skip(version as usize) {
                apply_step(conn, step)?;
            }
            Ok(())
        })();
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        result?;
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
    Migration {
        version: 3,
        apply: migrate_v3,
    },
    Migration {
        version: 4,
        apply: migrate_v4,
    },
    Migration {
        version: 5,
        apply: migrate_v5,
    },
    Migration {
        version: 6,
        apply: migrate_v6,
    },
    Migration {
        version: 7,
        apply: migrate_v7,
    },
];

/// Схема v6: запланированные операции финансового календаря.
///
/// Отдельная сущность для ожидаемых событий: зарплата, аренда, крупная
/// покупка, возврат долга. Запланированная операция не превращается в
/// фактическую сама: только по подтверждению пользователя (или через
/// регулярные правила, которые работают как раньше). Статусы planned /
/// done / cancelled хранятся в базе; «наступило» и «просрочено» —
/// производные от сегодняшней даты состояния, их вычисляет доменный слой.
pub fn migrate_v6(conn: &Connection) -> MonetaResult<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE planned_operations (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            kind         TEXT NOT NULL CHECK (kind IN ('income','expense')),
            title        TEXT NOT NULL DEFAULT '',
            category_id  INTEGER NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
            amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
            account_id   INTEGER,
            due_date     TEXT NOT NULL,
            note         TEXT NOT NULL DEFAULT '',
            -- planned (ожидается) | done (выполнено) | cancelled (отменено)
            status       TEXT NOT NULL DEFAULT 'planned'
                         CHECK (status IN ('planned','done','cancelled')),
            transaction_id INTEGER,
            created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX idx_planned_due ON planned_operations(due_date, status);
        CREATE INDEX idx_planned_status ON planned_operations(status, due_date);
        CREATE INDEX idx_planned_account ON planned_operations(account_id);
        "#,
    )?;
    Ok(())
}

/// Схема v7: удобство операций — шаблоны, правила автокатегоризации и
/// история изменений операций.
///
/// 1. `operation_templates` — быстрые шаблоны для часто повторяющихся
///    покупок: имя, тип, категория, счёт, фиксированная сумма (может
///    отсутствовать — тогда спрашивается при применении) и заметка.
/// 2. `categorization_rules` — правила пользователя: подстрока комментария
///    или конкретный счёт подсказывают категорию в форме операции.
///    Приоритет выше, чем у подсказки по истории.
/// 3. `transaction_history` — журнал изменений операций: снимок состояния
///    записывается при создании, правке и удалении; по нему показывается
///    «как было» для каждой операции.
pub fn migrate_v7(conn: &Connection) -> MonetaResult<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE operation_templates (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            name         TEXT NOT NULL,
            kind         TEXT NOT NULL CHECK (kind IN ('income','expense')),
            category_id  INTEGER NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
            account_id   INTEGER,
            amount_minor INTEGER CHECK (amount_minor IS NULL OR amount_minor > 0),
            note         TEXT NOT NULL DEFAULT '',
            created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX idx_templates_kind ON operation_templates(kind, name);

        CREATE TABLE categorization_rules (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            -- note (подстрока комментария) | account (конкретный счёт)
            match_kind   TEXT NOT NULL CHECK (match_kind IN ('note','account')),
            -- Подстрока для note (сравнение без учёта регистра).
            pattern      TEXT NOT NULL DEFAULT '',
            -- Счёт для match_kind = 'account'; целостность — доменным слоем.
            account_id   INTEGER,
            category_id  INTEGER NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
            priority     INTEGER NOT NULL DEFAULT 0,
            is_active    INTEGER NOT NULL DEFAULT 1,
            created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX idx_rules_active ON categorization_rules(is_active, priority DESC);

        CREATE TABLE transaction_history (
            id             INTEGER PRIMARY KEY AUTOINCREMENT,
            transaction_id INTEGER NOT NULL,
            -- created | updated | deleted
            action         TEXT NOT NULL CHECK (action IN ('created','updated','deleted')),
            snapshot       TEXT NOT NULL,
            changed_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX idx_tx_history_tx ON transaction_history(transaction_id, changed_at);
        "#,
    )?;
    Ok(())
}

/// Публично для смоук-сценариев обновления (examples/smoke_v5.rs).
///
/// Схема v5: активные записи и архив (кредиты, личные долги, долги мне, вклады).
///
/// Что меняется:
/// 1. Таблица `debts` перестраивается: тип `credit` делится на
///    `bank_credit` (банковский кредит) и `personal_debt` (я должен),
///    добавляется `receivable` (мне должны). Появляются статусы
///    `active` / `completed` / `archived`, имя контрагента (`person`),
///    даты закрытия и архивации. Старые закрытые записи становятся
///    архивными (status = archived), открытые — активными; суммы и
///    история платежей не переписываются.
/// 2. `debt_payments` дополняется типом движения (`disbursement` —
///    выдача/получение, `payment` — платёж, `topup` — пополнение вклада,
///    `withdrawal` — снятие, `interest` — проценты), суммой снятия,
///    связанным счётом и подписанным эффектом на его баланс. История
///    платежей старых записей сохраняется как есть: их движения не были
///    привязаны к счетам, поэтому ничего не дублируется.
/// 3. Для каждой старой записи создаётся стартовая строка истории
///    (получение кредита / открытие вклада) с датой открытия.
/// 4. Добавляются категории для процентов: «Проценты по кредитам»
///    (расход) и «Проценты по вкладам и займам» (доход).
pub fn migrate_v5(conn: &Connection) -> MonetaResult<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE debts_v5 (
            id             INTEGER PRIMARY KEY AUTOINCREMENT,
            -- bank_credit (банковский кредит) | personal_debt (я должен) |
            -- receivable (мне должны) | deposit (вклад)
            kind           TEXT NOT NULL CHECK (kind IN ('bank_credit','personal_debt','receivable','deposit')),
            name           TEXT NOT NULL,
            -- Имя контрагента для личных долгов и займов друзьям.
            person         TEXT NOT NULL DEFAULT '',
            principal_minor INTEGER NOT NULL CHECK (principal_minor > 0),
            annual_rate_bp INTEGER NOT NULL CHECK (annual_rate_bp >= 0),
            start_date     TEXT NOT NULL,
            payment_day    INTEGER CHECK (payment_day IS NULL OR (payment_day BETWEEN 1 AND 31)),
            payment_minor  INTEGER CHECK (payment_minor IS NULL OR payment_minor > 0),
            note           TEXT NOT NULL DEFAULT '',
            icon           TEXT NOT NULL DEFAULT 'landmark',
            color          TEXT NOT NULL DEFAULT 'red',
            -- Совместимость: 1, если запись не активна (completed/archived).
            is_closed      INTEGER NOT NULL DEFAULT 0,
            account_id     INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
            -- active (в работе) | completed (фактически завершена) | archived.
            status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed','archived')),
            -- Дата фактического закрытия (последний платёж / ручное завершение).
            closed_at      TEXT,
            -- Дата архивации (автоматом или вручную).
            archived_at    TEXT,
            created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO debts_v5 (id, kind, name, person, principal_minor, annual_rate_bp,
            start_date, payment_day, payment_minor, note, icon, color, is_closed,
            account_id, status, closed_at, archived_at, created_at, updated_at)
        SELECT id,
            CASE kind WHEN 'credit' THEN 'bank_credit' ELSE 'deposit' END,
            name, '', principal_minor, annual_rate_bp, start_date, payment_day,
            payment_minor, note, icon, color, is_closed, account_id,
            CASE WHEN is_closed = 1 THEN 'archived' ELSE 'active' END,
            CASE WHEN is_closed = 1 THEN updated_at ELSE NULL END,
            CASE WHEN is_closed = 1 THEN updated_at ELSE NULL END,
            created_at, updated_at
        FROM debts;
        DROP TABLE debts;
        ALTER TABLE debts_v5 RENAME TO debts;
        CREATE INDEX idx_debts_status ON debts(status, kind);
        CREATE INDEX idx_debts_account ON debts(account_id);

        ALTER TABLE debt_payments ADD COLUMN payment_type TEXT NOT NULL DEFAULT 'payment'
            CHECK (payment_type IN ('disbursement','payment','topup','withdrawal','interest'));
        ALTER TABLE debt_payments ADD COLUMN withdrawal_part_minor INTEGER NOT NULL DEFAULT 0
            CHECK (withdrawal_part_minor >= 0);
        -- Счёт движения и подписанный эффект на его баланс (копейки):
        -- целостность контролирует доменный слой, как и для операций.
        ALTER TABLE debt_payments ADD COLUMN account_id INTEGER;
        ALTER TABLE debt_payments ADD COLUMN account_delta_minor INTEGER NOT NULL DEFAULT 0;
        -- Операция дохода/расхода для процентных частей, если платёж прошёл через счёт.
        ALTER TABLE debt_payments ADD COLUMN transaction_id INTEGER;
        CREATE INDEX idx_debt_payments_type ON debt_payments(debt_id, payment_type, payment_date);

        -- Старые платежи по вкладам были пополнениями.
        UPDATE debt_payments SET payment_type = 'topup'
         WHERE payment_type = 'payment'
           AND debt_id IN (SELECT id FROM debts WHERE kind = 'deposit');
        "#,
    )?;

    // Стартовые строки истории для старых записей: получение кредита /
    // выдача долга / открытие вклада. Эффект на счёт не проставляется —
    // старые записи не двигали балансы, и переписывать историю нельзя.
    conn.execute_batch(
        r#"
        INSERT INTO debt_payments (debt_id, payment_date, principal_part_minor,
            interest_part_minor, note, payment_type, withdrawal_part_minor,
            account_id, account_delta_minor, transaction_id)
        SELECT id, start_date, principal_minor, 0, '', 'disbursement', 0, NULL, 0, NULL
        FROM debts WHERE kind != 'deposit';

        INSERT INTO debt_payments (debt_id, payment_date, principal_part_minor,
            interest_part_minor, note, payment_type, withdrawal_part_minor,
            account_id, account_delta_minor, transaction_id)
        SELECT id, start_date, principal_minor, 0, '', 'topup', 0, NULL, 0, NULL
        FROM debts WHERE kind = 'deposit';
        "#,
    )?;

    // Категории процентов: расход по кредитам и доход по вкладам/займам.
    seed_interest_categories(conn)?;
    Ok(())
}

/// Создаёт категории для процентных частей, если их ещё нет.
fn seed_interest_categories(conn: &Connection) -> MonetaResult<()> {
    conn.execute(
        "INSERT OR IGNORE INTO categories (name, type, icon, color, is_default, sort_order) \
         VALUES ('Проценты по кредитам', 'expense', 'percent', 'red', 0, \
                 (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM categories WHERE type = 'expense'))",
        [],
    )?;
    conn.execute(
        "INSERT OR IGNORE INTO categories (name, type, icon, color, is_default, sort_order) \
         VALUES ('Проценты по вкладам и займам', 'income', 'percent', 'green', 0, \
                 (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM categories WHERE type = 'income'))",
        [],
    )?;
    Ok(())
}

/// Схема v4: долги, кредиты и вклады (П-4).
///
/// Запись — кредит (долг) или вклад. У кредита хранится первоначальная
/// сумма, годовая ставка и дата платежа; платежи уменьшают остаток долга.
/// У вклада хранится сумма и ставка; начисленные проценты считаются
/// по датам пополнений/платежей. Платежи хранятся отдельно и ссылаются
/// на операцию, если она создана.
/// Публично для смоук-сценариев обновления (examples/smoke_v5.rs).
///
pub fn migrate_v4(conn: &Connection) -> MonetaResult<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE debts (
            id             INTEGER PRIMARY KEY AUTOINCREMENT,
            -- credit (долг/кредит) | deposit (вклад)
            kind           TEXT NOT NULL CHECK (kind IN ('credit','deposit')),
            name           TEXT NOT NULL,
            -- Сумма долга (для кредита) или сумма вклада, копейки.
            principal_minor INTEGER NOT NULL CHECK (principal_minor > 0),
            -- Годовая ставка, проценты, умноженные на 100 (12.5% -> 1250).
            annual_rate_bp INTEGER NOT NULL CHECK (annual_rate_bp >= 0),
            -- Дата открытия (выдачи кредита / открытия вклада).
            start_date     TEXT NOT NULL,
            -- Для кредита: день платежа следующего месяца (1–31).
            payment_day    INTEGER CHECK (payment_day IS NULL OR (payment_day BETWEEN 1 AND 31)),
            -- Обязательный платёж по кредиту, копейки (аннуитет или минимум).
            payment_minor  INTEGER CHECK (payment_minor IS NULL OR payment_minor > 0),
            note           TEXT NOT NULL DEFAULT '',
            icon           TEXT NOT NULL DEFAULT 'landmark',
            color          TEXT NOT NULL DEFAULT 'red',
            is_closed      INTEGER NOT NULL DEFAULT 0,
            -- Счёт, с которым связан кредит/вклад (оплата платежей).
            account_id     INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
            created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX idx_debts_kind ON debts(kind, is_closed);

        CREATE TABLE debt_payments (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            debt_id     INTEGER NOT NULL REFERENCES debts(id) ON DELETE CASCADE,
            -- Дата платежа.
            payment_date TEXT NOT NULL,
            -- Для кредита: часть платежа, ушедшая в тело долга; для вклада
            -- пополняется при пополнении вклада.
            principal_part_minor INTEGER NOT NULL DEFAULT 0 CHECK (principal_part_minor >= 0),
            -- Процентная часть: проценты по кредиту или начисленные на вклад.
            interest_part_minor  INTEGER NOT NULL DEFAULT 0 CHECK (interest_part_minor >= 0),
            note        TEXT NOT NULL DEFAULT '',
            created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX idx_debt_payments_debt ON debt_payments(debt_id, payment_date);
        "#,
    )?;
    Ok(())
}

/// Схема v3: счета, переводы между счетами и привязка операций к счёту.
///
/// Существующие операции и правила достаются первому счёту («Наличные»):
/// до v3 понятия счёта не существовало, и пользователь волен перенести
/// историю на другие счета позже.
/// Публично для смоук-сценариев обновления (examples/smoke_v5.rs).
///
pub fn migrate_v3(conn: &Connection) -> MonetaResult<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE accounts (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            name         TEXT NOT NULL UNIQUE,
            icon         TEXT NOT NULL DEFAULT 'wallet',
            color        TEXT NOT NULL DEFAULT 'green',
            is_archived  INTEGER NOT NULL DEFAULT 0,
            sort_order   INTEGER NOT NULL DEFAULT 0,
            created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );

        CREATE TABLE transfers (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            from_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
            to_account_id   INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
            amount_minor    INTEGER NOT NULL CHECK (amount_minor > 0),
            transfer_date   TEXT NOT NULL,
            note            TEXT NOT NULL DEFAULT '',
            created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX idx_transfers_date ON transfers(transfer_date DESC, id DESC);
        CREATE INDEX idx_transfers_from ON transfers(from_account_id);
        CREATE INDEX idx_transfers_to ON transfers(to_account_id);
        "#,
    )?;

    // Стартовые счета: «Наличные» — счёт по умолчанию для истории до v3.
    conn.execute(
        "INSERT INTO accounts (name, icon, color, sort_order) VALUES (?1, ?2, ?3, 1), (?4, ?5, ?6, 2)",
        rusqlite::params!["Наличные", "wallet", "green", "Карта", "credit-card", "blue"],
    )?;
    let default_account: i64 = conn.query_row(
        "SELECT id FROM accounts WHERE name = 'Наличные'",
        [],
        |r| r.get(0),
    )?;

    // ALTER TABLE с REFERENCES при включённых внешних ключах требует
    // DEFAULT NULL, поэтому целостность account_id контролируется доменным
    // слоем: create/update всегда проверяют существование счёта.
    conn.execute_batch(&format!(
        r#"
        ALTER TABLE transactions ADD COLUMN account_id INTEGER NOT NULL DEFAULT {default_account};
        ALTER TABLE recurring_transactions ADD COLUMN account_id INTEGER;
        CREATE INDEX idx_transactions_account ON transactions(account_id);
        CREATE INDEX idx_recurring_account ON recurring_transactions(account_id);
        "#
    ))?;
    Ok(())
}

/// Схема v2: повторяющиеся операции (регулярные платежи) и цели накоплений.
/// Публично для смоук-сценариев обновления (examples/smoke_v5.rs).
///
pub fn migrate_v2(conn: &Connection) -> MonetaResult<()> {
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
/// Публично для смоук-сценариев обновления (examples/smoke_v5.rs).
///
pub fn migrate_v1(conn: &Connection) -> MonetaResult<()> {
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
        assert_eq!(expense, 10);
        assert_eq!(income, 8);
    }

    #[test]
    fn migrations_are_idempotent() {
        let conn = open_in_memory().unwrap();
        migrate(&conn).unwrap(); // повторный вызов ничего не должен менять
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM categories", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 18);
    }

    #[test]
    fn v2_creates_recurring_and_goals() {
        let conn = open_in_memory().unwrap();
        assert_eq!(read_user_version(&conn).unwrap(), SCHEMA_VERSION);
        for table in ["recurring_transactions", "goals", "accounts", "transfers"] {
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
    fn v3_seeds_accounts_and_binds_history() {
        let conn = open_in_memory().unwrap();
        let accounts: i64 = conn
            .query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get(0))
            .unwrap();
        assert_eq!(accounts, 2);
        // Новая база: счета по умолчанию созданы миграцией.
        let names: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT name FROM accounts ORDER BY sort_order")
                .unwrap();
            let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
            rows.map(|r| r.unwrap()).collect()
        };
        assert_eq!(names, vec!["Наличные", "Карта"]);

        // Операция без явного счёта попадает на счёт по умолчанию.
        let food: i64 = conn
            .query_row(
                "SELECT id FROM categories WHERE name='Продукты'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let tx = crate::transactions::create(
            &conn,
            &crate::transactions::TransactionInput {
                tx_type: "expense".into(),
                category_id: food,
                amount_rubles: "100".into(),
                date: "2026-12-10".into(),
                note: "".into(),
                account_id: None,
            },
        )
        .unwrap();
        let account_name: String = conn
            .query_row(
                "SELECT a.name FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.id = ?1",
                rusqlite::params![tx.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(account_name, "Наличные");
    }

    #[test]
    fn upgrade_from_v1_database() {
        // База версии 1 (со схемой v1) обновляется до актуальной без потери данных.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("old.db");
        let conn = Connection::open(&path).unwrap();
        migrate_v1(&conn).unwrap();
        conn.execute_batch("PRAGMA user_version = 1;").unwrap();
        drop(conn);
        let upgraded = open_and_migrate(&path).unwrap();
        assert_eq!(read_user_version(&upgraded).unwrap(), SCHEMA_VERSION);
        // Все таблицы на месте после апгрейда.
        for table in [
            "categories",
            "transactions",
            "budgets",
            "recurring_transactions",
            "goals",
            "accounts",
        ] {
            let exists: i64 = upgraded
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
    fn upgrade_from_v2_keeps_history_on_default_account() {
        // База версии 2 (без счетов) обновляется: операции сохраняются
        // и относятся к счёту по умолчанию «Наличные».
        let conn = Connection::open_in_memory().unwrap();
        migrate_v1(&conn).unwrap();
        migrate_v2(&conn).unwrap();
        conn.execute_batch("PRAGMA user_version = 2;").unwrap();
        let food: i64 = conn
            .query_row(
                "SELECT id FROM categories WHERE name='Продукты'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        conn.execute(
            "INSERT INTO transactions (type, category_id, amount_minor, transaction_date, note) \
             VALUES ('expense', ?1, 10000, '2026-11-20', 'до счетов')",
            rusqlite::params![food],
        )
        .unwrap();

        migrate(&conn).unwrap();
        assert_eq!(read_user_version(&conn).unwrap(), SCHEMA_VERSION);
        let account_name: String = conn
            .query_row(
                "SELECT a.name FROM transactions t JOIN accounts a ON a.id = t.account_id \
                 WHERE t.note = 'до счетов'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(account_name, "Наличные");
    }

    #[test]
    fn upgrade_from_v3_adds_debts() {
        // База версии 3 (Moneta 1.3.0) обновляется до v4: все данные
        // сохраняются, таблицы долгов появляются, долги работают.
        let conn = Connection::open_in_memory().unwrap();
        migrate_v1(&conn).unwrap();
        migrate_v2(&conn).unwrap();
        migrate_v3(&conn).unwrap();
        conn.execute_batch("PRAGMA user_version = 3;").unwrap();
        let food: i64 = conn
            .query_row(
                "SELECT id FROM categories WHERE name='Продукты'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        conn.execute(
            "INSERT INTO transactions (type, category_id, account_id, amount_minor, \
             transaction_date, note) VALUES ('expense', ?1, \
             (SELECT id FROM accounts ORDER BY sort_order LIMIT 1), 5000, '2026-11-01', 'до долгов')",
            rusqlite::params![food],
        )
        .unwrap();

        migrate(&conn).unwrap();
        assert_eq!(read_user_version(&conn).unwrap(), SCHEMA_VERSION);

        // Операция сохранилась.
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE note = 'до долгов'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);

        // Таблицы долгов на месте и пусты.
        for table in ["debts", "debt_payments"] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                    [table],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(exists, 1, "таблица {table} должна существовать");
        }
        let debts: i64 = conn
            .query_row("SELECT COUNT(*) FROM debts", [], |r| r.get(0))
            .unwrap();
        assert_eq!(debts, 0);

        // Долг создаётся поверх обновлённой базы.
        let credit = crate::debts::create(
            &conn,
            &crate::debts::DebtInput {
                kind: "bank_credit".into(),
                name: "Микрозайм".into(),
                person: "".into(),
                principal_rubles: "15000".into(),
                annual_rate_percent: "0".into(),
                start_date: "2026-11-01".into(),
                payment_day: Some(20),
                payment_rubles: None,
                note: "".into(),
                icon: "".into(),
                color: "".into(),
                account_id: None,
            },
        )
        .unwrap();
        assert_eq!(credit.remaining_minor, 1_500_000);
    }

    #[test]
    fn upgrade_from_v4_converts_debts_and_keeps_history() {
        // База версии 4 (Moneta 1.4.4) обновляется до v5: старый «credit»
        // становится «bank_credit», закрытые записи уходят в архив,
        // история платежей сохраняется полностью.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("v4.db");
        {
            let conn = Connection::open(&path).unwrap();
            migrate_v1(&conn).unwrap();
            migrate_v2(&conn).unwrap();
            migrate_v3(&conn).unwrap();
            migrate_v4(&conn).unwrap();
            conn.execute_batch("PRAGMA user_version = 4;").unwrap();
            // Открытый кредит, закрытый вклад, два платежа.
            conn.execute_batch(
                r#"
                INSERT INTO debts (kind, name, principal_minor, annual_rate_bp, start_date,
                    payment_day, payment_minor, is_closed)
                VALUES ('credit', 'Автокредит', 60000000, 900, '2025-06-01', 10, 2500000, 0),
                       ('deposit', 'Вклад', 30000000, 1400, '2025-01-10', NULL, NULL, 1);
                INSERT INTO debt_payments (debt_id, payment_date, principal_part_minor, interest_part_minor)
                VALUES ((SELECT id FROM debts WHERE name='Автокредит'), '2025-07-10', 1500000, 450000),
                       ((SELECT id FROM debts WHERE name='Вклад'), '2025-02-10', 500000, 35000);
                "#,
            )
            .unwrap();
            drop(conn);
        }
        let upgraded = open_and_migrate(&path).unwrap();
        assert_eq!(read_user_version(&upgraded).unwrap(), SCHEMA_VERSION);

        // Резервная копия создана рядом с базой.
        let backup_count = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".backup-v4-"))
            .count();
        assert_eq!(backup_count, 1, "должен появиться файл резервной копии");

        // Открытый кредит: новый тип, активный статус, стартовая строка.
        let (credit_id, credit_kind, credit_status): (i64, String, String) = upgraded
            .query_row(
                "SELECT id, kind, status FROM debts WHERE name = 'Автокредит'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(credit_kind, "bank_credit");
        assert_eq!(credit_status, "active");
        let disbursement: i64 = upgraded
            .query_row(
                "SELECT COUNT(*) FROM debt_payments WHERE debt_id = ?1 \
                 AND payment_type = 'disbursement' AND principal_part_minor = 60000000",
                [credit_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(disbursement, 1);

        // Закрытый вклад: архив, даты закрытия и архивации заполнены.
        let (deposit_id, deposit_status, closed_at, archived_at): (i64, String, String, String) =
            upgraded
                .query_row(
                    "SELECT id, status, closed_at, archived_at FROM debts WHERE name = 'Вклад'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .unwrap();
        assert_eq!(deposit_status, "archived");
        assert!(!closed_at.is_empty() && !archived_at.is_empty());

        // История платежей: старые платежи на месте, вкладные стали «topup».
        let payments: i64 = upgraded
            .query_row("SELECT COUNT(*) FROM debt_payments", [], |r| r.get(0))
            .unwrap();
        assert_eq!(payments, 4); // 2 старых + 2 стартовых
        let topups: i64 = upgraded
            .query_row(
                "SELECT COUNT(*) FROM debt_payments WHERE debt_id = ?1 AND payment_type = 'topup'",
                [deposit_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(topups, 2); // старый платёж + стартовая строка открытия

        // Категории процентов добавлены.
        for (name, ty) in [
            ("Проценты по кредитам", "expense"),
            ("Проценты по вкладам и займам", "income"),
        ] {
            let found: i64 = upgraded
                .query_row(
                    "SELECT COUNT(*) FROM categories WHERE name = ?1 AND type = ?2",
                    [name, ty],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(found, 1, "категория {name} должна существовать");
        }

        // История операций не задвоена: расчёт баланса счёта не изменился.
        let balance: i64 = upgraded
            .query_row(
                "SELECT COALESCE((SELECT SUM(CASE WHEN t.type='income' THEN t.amount_minor ELSE -t.amount_minor END) FROM transactions t), 0)",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(balance, 0);
    }

    #[test]
    fn newer_schema_is_rejected() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA user_version = 99;").unwrap();
        assert!(migrate(&conn).is_err());
    }

    #[test]
    fn upgrade_from_v6_adds_templates_rules_history() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("v6.db");
        {
            let conn = Connection::open(&path).unwrap();
            migrate_v1(&conn).unwrap();
            migrate_v2(&conn).unwrap();
            migrate_v3(&conn).unwrap();
            migrate_v4(&conn).unwrap();
            migrate_v5(&conn).unwrap();
            migrate_v6(&conn).unwrap();
            conn.execute_batch("PRAGMA user_version = 6;").unwrap();
            drop(conn);
        }
        let upgraded = open_and_migrate(&path).unwrap();
        assert_eq!(read_user_version(&upgraded).unwrap(), SCHEMA_VERSION);
        for table in [
            "operation_templates",
            "categorization_rules",
            "transaction_history",
        ] {
            let exists: i64 = upgraded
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
    fn upgrade_from_v5_adds_planned_operations() {
        // База версии 5 (1.6.0) обновляется до v6: все данные сохраняются,
        // появляется таблица запланированных операций.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("v5.db");
        {
            let conn = Connection::open(&path).unwrap();
            migrate_v1(&conn).unwrap();
            migrate_v2(&conn).unwrap();
            migrate_v3(&conn).unwrap();
            migrate_v4(&conn).unwrap();
            migrate_v5(&conn).unwrap();
            conn.execute_batch("PRAGMA user_version = 5;").unwrap();
            let food: i64 = conn
                .query_row(
                    "SELECT id FROM categories WHERE name='Продукты'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            conn.execute(
                "INSERT INTO transactions (type, category_id, account_id, amount_minor, \
                 transaction_date, note) VALUES ('expense', ?1, \
                 (SELECT id FROM accounts ORDER BY sort_order LIMIT 1), 25000, '2026-12-20', 'до календаря')",
                rusqlite::params![food],
            )
            .unwrap();
            drop(conn);
        }
        let upgraded = open_and_migrate(&path).unwrap();
        assert_eq!(read_user_version(&upgraded).unwrap(), SCHEMA_VERSION);

        // Операция сохранилась, долги и категории на месте.
        let txs: i64 = upgraded
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE note='до календаря'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(txs, 1);
        let debts: i64 = upgraded
            .query_row("SELECT COUNT(*) FROM debts", [], |r| r.get(0))
            .unwrap();
        assert_eq!(debts, 0);

        // Запланированные операции работают поверх обновлённой базы.
        let salary: i64 = upgraded
            .query_row(
                "SELECT id FROM categories WHERE name='Зарплата'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let created = crate::planned::create(
            &upgraded,
            &crate::planned::PlannedInput {
                tx_type: "income".into(),
                title: "Зарплата за декабрь".into(),
                category_id: salary,
                amount_rubles: "80000".into(),
                account_id: None,
                due_date: "2027-01-05".into(),
                note: "".into(),
            },
        )
        .unwrap();
        assert_eq!(created.amount_minor, 8_000_000);
        assert_eq!(created.effective_status, "planned");
    }
}
