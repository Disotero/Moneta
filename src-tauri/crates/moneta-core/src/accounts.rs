//! Счета и переводы: кошельки/карты с балансами, переводы между ними.
//!
//! Баланс счёта = доходы − расходы + входящие переводы − исходящие.
//! Переводы живут отдельно от операций: они не искажают аналитику
//! доходов/расходов и бюджеты (это перемещение денег, а не траты).

use rusqlite::{params, Connection, Row};
use serde::{Deserialize, Serialize};

use crate::error::{MonetaError, MonetaResult};
use crate::validation;

/// Счёт в представлении frontend (с текущим балансом).
#[derive(Debug, Serialize)]
pub struct Account {
    pub id: i64,
    pub name: String,
    pub icon: String,
    pub color: String,
    pub is_archived: bool,
    pub sort_order: i64,
    /// Баланс в копейках: доходы − расходы ± переводы.
    pub balance_minor: i64,
    /// Рубли для отображения.
    pub balance_rubles: f64,
}

/// Данные для создания/изменения счёта.
#[derive(Debug, Deserialize)]
pub struct AccountInput {
    pub name: String,
    pub icon: String,
    pub color: String,
}

/// Перевод между счетами в представлении frontend.
#[derive(Debug, Serialize)]
pub struct Transfer {
    pub id: i64,
    pub from_account_id: i64,
    pub from_account_name: String,
    pub to_account_id: i64,
    pub to_account_name: String,
    pub amount_minor: i64,
    pub amount_rubles: f64,
    /// Дата перевода, YYYY-MM-DD.
    pub date: String,
    pub note: String,
    pub created_at: String,
    pub updated_at: String,
}

/// Данные для создания перевода.
#[derive(Debug, Deserialize, Clone)]
pub struct TransferInput {
    pub from_account_id: i64,
    pub to_account_id: i64,
    /// Строкой, как сумма операции: без float через IPC.
    pub amount_rubles: String,
    pub date: String,
    #[serde(default)]
    pub note: String,
}

/// Список счетов с балансами, отсортированный по порядку.
///
/// Архивные счета скрыты, если `include_archived = false`.
pub fn list(conn: &Connection, include_archived: bool) -> MonetaResult<Vec<Account>> {
    let sql = format!(
        "SELECT {ACCOUNT_COLUMNS} FROM accounts a {} ORDER BY a.sort_order, a.id",
        if include_archived {
            ""
        } else {
            "WHERE a.is_archived = 0"
        }
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], map_account)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

/// Первый неархивный счёт — «счёт по умолчанию» для операций и правил
/// без явного указания счёта.
pub fn default_account_id(conn: &Connection) -> MonetaResult<i64> {
    conn.query_row(
        "SELECT id FROM accounts WHERE is_archived = 0 ORDER BY sort_order, id LIMIT 1",
        [],
        |r| r.get(0),
    )
    .map_err(|err| match err {
        rusqlite::Error::QueryReturnedNoRows => MonetaError::msg("Счета не настроены"),
        other => other.into(),
    })
}

/// Возвращает существующий неархивный счёт `id`.
fn require_account(conn: &Connection, id: i64) -> MonetaResult<()> {
    let archived: Option<i64> = conn
        .query_row(
            "SELECT is_archived FROM accounts WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .map(Some)
        .or_else(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(other),
        })?;
    match archived {
        None => Err(MonetaError::msg("Счёт не найден")),
        Some(1) => Err(MonetaError::msg("Счёт заархивирован")),
        Some(_) => Ok(()),
    }
}

/// Проверяет счёт из входных данных; `None` означает счёт по умолчанию.
pub fn resolve_account(conn: &Connection, account_id: Option<i64>) -> MonetaResult<i64> {
    match account_id {
        Some(id) => {
            require_account(conn, id)?;
            Ok(id)
        }
        None => default_account_id(conn),
    }
}

/// Добавляет счёт и возвращает его с нулевым балансом.
pub fn create(conn: &Connection, input: &AccountInput) -> MonetaResult<Account> {
    let name = validate_name(conn, None, &input.name)?;
    let icon = validation::validate_icon(&input.icon)?;
    let color = validation::validate_color(&input.color)?;
    let sort_order: i64 = conn.query_row(
        "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM accounts",
        [],
        |r| r.get(0),
    )?;
    conn.execute(
        "INSERT INTO accounts (name, icon, color, sort_order) VALUES (?1, ?2, ?3, ?4)",
        params![name, icon, color, sort_order],
    )?;
    get(conn, conn.last_insert_rowid())
}

/// Изменяет название/иконку/цвет счёта.
pub fn update(conn: &Connection, id: i64, input: &AccountInput) -> MonetaResult<Account> {
    let existing: Option<i64> = conn
        .query_row("SELECT id FROM accounts WHERE id = ?1", params![id], |r| {
            r.get(0)
        })
        .map(Some)
        .or_else(no_rows_ok)?;
    if existing.is_none() {
        return Err(MonetaError::msg("Счёт не найден"));
    }
    let name = validate_name(conn, Some(id), &input.name)?;
    let icon = validation::validate_icon(&input.icon)?;
    let color = validation::validate_color(&input.color)?;
    conn.execute(
        "UPDATE accounts SET name = ?1, icon = ?2, color = ?3, \
         created_at = created_at WHERE id = ?4",
        params![name, icon, color, id],
    )?;
    get(conn, id)
}

/// Название счёта: непустое, уникальное (кроме самого счёта при правке).
fn validate_name(conn: &Connection, id: Option<i64>, raw: &str) -> MonetaResult<String> {
    let trimmed: String = raw.trim().chars().take(40).collect();
    if trimmed.is_empty() {
        return Err(MonetaError::msg("Введите название счёта"));
    }
    let taken: i64 = conn.query_row(
        "SELECT COUNT(*) FROM accounts WHERE lower(name) = lower(?1) AND (?2 IS NULL OR id != ?2)",
        params![trimmed, id],
        |r| r.get(0),
    )?;
    if taken > 0 {
        return Err(MonetaError::msg(format!("Счёт «{trimmed}» уже существует")));
    }
    Ok(trimmed)
}

/// Счёт по id.
pub fn get(conn: &Connection, id: i64) -> MonetaResult<Account> {
    let sql = format!("SELECT {ACCOUNT_COLUMNS} FROM accounts a WHERE a.id = ?1");
    conn.query_row(&sql, params![id], map_account)
        .map_err(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => MonetaError::msg("Счёт не найден"),
            other => other.into(),
        })
}

/// Использован ли счёт (операции, переводы, повторяющиеся правила,
/// движения по долгам и вкладам).
pub fn delete_check(conn: &Connection, id: i64) -> MonetaResult<crate::categories::DeleteCheck> {
    let usage: i64 = conn.query_row(
        "SELECT (SELECT COUNT(*) FROM transactions WHERE account_id = ?1) \
              + (SELECT COUNT(*) FROM transfers WHERE from_account_id = ?1 OR to_account_id = ?1) \
              + (SELECT COUNT(*) FROM recurring_transactions WHERE account_id = ?1) \
              + (SELECT COUNT(*) FROM debt_payments WHERE account_id = ?1) \
              + (SELECT COUNT(*) FROM debts WHERE account_id = ?1)",
        params![id],
        |r| r.get(0),
    )?;
    Ok(crate::categories::DeleteCheck {
        can_delete: usage == 0,
        usage_count: usage,
    })
}

/// Удаляет счёт. Использованный счёт удалить нельзя — предложите архивацию.
pub fn delete(conn: &Connection, id: i64) -> MonetaResult<bool> {
    let check = delete_check(conn, id)?;
    if !check.can_delete {
        return Err(MonetaError::msg(format!(
            "Счёт используется в {} записях. Заархивируйте его, чтобы скрыть из интерфейса.",
            check.usage_count
        )));
    }
    let affected = conn.execute("DELETE FROM accounts WHERE id = ?1", params![id])?;
    Ok(affected > 0)
}

/// Скрывает счёт из интерфейсов (или возвращает). История остаётся на счёте.
pub fn set_archived(conn: &Connection, id: i64, archived: bool) -> MonetaResult<Account> {
    let affected = conn.execute(
        "UPDATE accounts SET is_archived = ?1 WHERE id = ?2",
        params![archived as i64, id],
    )?;
    if affected == 0 {
        return Err(MonetaError::msg("Счёт не найден"));
    }
    get(conn, id)
}

/// Создаёт перевод между счетами и возвращает его.
pub fn create_transfer(conn: &Connection, input: &TransferInput) -> MonetaResult<Transfer> {
    if input.from_account_id == input.to_account_id {
        return Err(MonetaError::msg(
            "Перевод между одним счётом не имеет смысла: выберите разные счета",
        ));
    }
    let amount_minor = validation::parse_amount(&input.amount_rubles)?;
    validation::validate_date(&input.date)?;
    let note = validation::sanitize_note(&input.note);
    require_account(conn, input.from_account_id)?;
    require_account(conn, input.to_account_id)?;

    conn.execute(
        "INSERT INTO transfers (from_account_id, to_account_id, amount_minor, transfer_date, note) \
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            input.from_account_id,
            input.to_account_id,
            amount_minor,
            input.date,
            note
        ],
    )?;
    get_transfer(conn, conn.last_insert_rowid())
}

/// Все переводы, свежие первыми.
pub fn list_transfers(conn: &Connection) -> MonetaResult<Vec<Transfer>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {TRANSFER_COLUMNS} FROM transfers x \
         JOIN accounts fa ON fa.id = x.from_account_id \
         JOIN accounts ta ON ta.id = x.to_account_id \
         ORDER BY x.transfer_date DESC, x.id DESC"
    ))?;
    let rows = stmt.query_map([], map_transfer)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

/// Удаляет перевод. Возвращает false, если его уже не было.
pub fn delete_transfer(conn: &Connection, id: i64) -> MonetaResult<bool> {
    let affected = conn.execute("DELETE FROM transfers WHERE id = ?1", params![id])?;
    Ok(affected > 0)
}

fn get_transfer(conn: &Connection, id: i64) -> MonetaResult<Transfer> {
    conn.query_row(
        &format!(
            "SELECT {TRANSFER_COLUMNS} FROM transfers x \
             JOIN accounts fa ON fa.id = x.from_account_id \
             JOIN accounts ta ON ta.id = x.to_account_id WHERE x.id = ?1"
        ),
        params![id],
        map_transfer,
    )
    .map_err(|err| match err {
        rusqlite::Error::QueryReturnedNoRows => MonetaError::msg("Перевод не найден"),
        other => other.into(),
    })
}

fn no_rows_ok<T>(err: rusqlite::Error) -> Result<Option<T>, rusqlite::Error> {
    match err {
        rusqlite::Error::QueryReturnedNoRows => Ok(None),
        other => Err(other),
    }
}

/// Колонки счёта вместе с балансом (подзапросы по операциям и переводам).
/// Баланс счёта = доходы − расходы ± переводы ± движения долгов.
/// Движения долгов (кредиты, займы, вклады) меняют баланс, но не
/// аналитику: проценты по кредитам и полученные проценты по займам
/// попадают в аналитику отдельными операциями, тело долга и перемещения
/// вклада в аналитике не участвуют (это не траты и не доходы).
const ACCOUNT_COLUMNS: &str = "a.id, a.name, a.icon, a.color, a.is_archived, a.sort_order, \
    COALESCE((SELECT SUM(CASE WHEN t.type = 'income' THEN t.amount_minor ELSE -t.amount_minor END) \
        FROM transactions t WHERE t.account_id = a.id), 0) \
  + COALESCE((SELECT SUM(x.amount_minor) FROM transfers x WHERE x.to_account_id = a.id), 0) \
  - COALESCE((SELECT SUM(x.amount_minor) FROM transfers x WHERE x.from_account_id = a.id), 0) \
  + COALESCE((SELECT SUM(p.account_delta_minor) FROM debt_payments p WHERE p.account_id = a.id), 0)";

const TRANSFER_COLUMNS: &str =
    "x.id, x.from_account_id, fa.name, x.to_account_id, ta.name, x.amount_minor, \
     x.transfer_date, x.note, x.created_at, x.updated_at";

fn map_account(row: &Row<'_>) -> rusqlite::Result<Account> {
    let balance_minor: i64 = row.get(6)?;
    Ok(Account {
        id: row.get(0)?,
        name: row.get(1)?,
        icon: row.get(2)?,
        color: row.get(3)?,
        is_archived: row.get::<_, i64>(4)? != 0,
        sort_order: row.get(5)?,
        balance_minor,
        balance_rubles: balance_minor as f64 / 100.0,
    })
}

fn map_transfer(row: &Row<'_>) -> rusqlite::Result<Transfer> {
    let amount_minor: i64 = row.get(5)?;
    Ok(Transfer {
        id: row.get(0)?,
        from_account_id: row.get(1)?,
        from_account_name: row.get(2)?,
        to_account_id: row.get(3)?,
        to_account_name: row.get(4)?,
        amount_minor,
        amount_rubles: amount_minor as f64 / 100.0,
        date: row.get(6)?,
        note: row.get(7)?,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::open_in_memory;
    use crate::transactions::{self, TransactionInput};

    fn account_id(conn: &Connection, name: &str) -> i64 {
        conn.query_row(
            "SELECT id FROM accounts WHERE name = ?1",
            params![name],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn food_category(conn: &Connection) -> i64 {
        conn.query_row(
            "SELECT id FROM categories WHERE name = 'Продукты'",
            [],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn expense(conn: &Connection, amount: &str, account: i64) {
        transactions::create(
            conn,
            &TransactionInput {
                tx_type: "expense".into(),
                category_id: food_category(conn),
                amount_rubles: amount.into(),
                date: "2026-12-10".into(),
                note: "".into(),
                account_id: Some(account),
            },
        )
        .unwrap();
    }

    fn income_category(conn: &Connection) -> i64 {
        conn.query_row(
            "SELECT id FROM categories WHERE name = 'Зарплата'",
            [],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn income(conn: &Connection, amount: &str, account: i64) {
        transactions::create(
            conn,
            &TransactionInput {
                tx_type: "income".into(),
                category_id: income_category(conn),
                amount_rubles: amount.into(),
                date: "2026-12-05".into(),
                note: "".into(),
                account_id: Some(account),
            },
        )
        .unwrap();
    }

    fn input(name: &str, icon: &str, color: &str) -> AccountInput {
        AccountInput {
            name: name.to_string(),
            icon: icon.to_string(),
            color: color.to_string(),
        }
    }

    #[test]
    fn balances_income_expense_and_transfers() {
        let conn = open_in_memory().unwrap();
        let cash = account_id(&conn, "Наличные");
        let card = account_id(&conn, "Карта");

        income(&conn, "5000", cash); // +5000 нал
        expense(&conn, "300", cash); // −300 нал
        income(&conn, "2000", card); // +2000 карта
        expense(&conn, "150", card); // −150 карта
        create_transfer(
            &conn,
            &TransferInput {
                from_account_id: card,
                to_account_id: cash,
                amount_rubles: "1000".into(),
                date: "2026-12-11".into(),
                note: "с карты в наличные".into(),
            },
        )
        .unwrap();

        let accounts = list(&conn, false).unwrap();
        let cash_account = accounts.iter().find(|a| a.id == cash).unwrap();
        let card_account = accounts.iter().find(|a| a.id == card).unwrap();
        // Наличные: +5000 доход, −300 расход, +1000 перевод → 5700 ₽.
        assert_eq!(cash_account.balance_minor, 570_000);
        // Карта: +2000 доход, −150 расход, −1000 перевод → 850 ₽.
        assert_eq!(card_account.balance_minor, 85_000);

        // Перевод не создаёт ни доходов, ни расходов.
        let totals = crate::analytics::totals(&conn, "1900-01-01", "9999-12-31").unwrap();
        assert_eq!(totals.income_minor, 700_000);
        assert_eq!(totals.expense_minor, 45_000);
    }

    #[test]
    fn transfer_validation() {
        let conn = open_in_memory().unwrap();
        let cash = account_id(&conn, "Наличные");
        let card = account_id(&conn, "Карта");
        let base = TransferInput {
            from_account_id: card,
            to_account_id: cash,
            amount_rubles: "100".into(),
            date: "2026-12-11".into(),
            note: "".into(),
        };
        // Один и тот же счёт.
        assert!(create_transfer(
            &conn,
            &TransferInput {
                from_account_id: cash,
                to_account_id: cash,
                ..base.clone()
            }
        )
        .is_err());
        // Несуществующий счёт.
        assert!(create_transfer(
            &conn,
            &TransferInput {
                from_account_id: 999,
                ..base.clone()
            }
        )
        .is_err());
        // Плохая сумма/дата.
        assert!(create_transfer(
            &conn,
            &TransferInput {
                amount_rubles: "0".into(),
                ..base.clone()
            }
        )
        .is_err());
        assert!(create_transfer(
            &conn,
            &TransferInput {
                date: "2026-99-99".into(),
                ..base
            }
        )
        .is_err());

        // Создание, список, удаление.
        let ok = create_transfer(
            &conn,
            &TransferInput {
                from_account_id: card,
                to_account_id: cash,
                amount_rubles: "250.50".into(),
                date: "2026-12-12".into(),
                note: "пополнение".into(),
            },
        )
        .unwrap();
        assert_eq!(ok.from_account_name, "Карта");
        assert_eq!(ok.to_account_name, "Наличные");
        assert_eq!(ok.amount_minor, 25_050);
        assert_eq!(list_transfers(&conn).unwrap().len(), 1);
        assert!(delete_transfer(&conn, ok.id).unwrap());
        assert!(list_transfers(&conn).unwrap().is_empty());
    }

    #[test]
    fn create_update_archive_delete_flow() {
        let conn = open_in_memory().unwrap();
        let created = create(&conn, &input("Копилка", "piggy-bank", "purple")).unwrap();
        assert_eq!(created.name, "Копилка");
        assert_eq!(created.balance_minor, 0);
        assert!(!created.is_archived);

        // Дубликат названия отклоняется (без учёта регистра).
        assert!(create(&conn, &input("копилка", "wallet", "green")).is_err());
        assert!(create(&conn, &input("   ", "wallet", "green")).is_err());
        assert!(create(&conn, &input("Проверка", "Плохая иконка!", "green")).is_err());
        assert!(create(&conn, &input("Проверка", "wallet", "pink")).is_err());

        let updated = update(
            &conn,
            created.id,
            &input("Накопления", "piggy-bank", "blue"),
        )
        .unwrap();
        assert_eq!(updated.name, "Накопления");
        assert_eq!(updated.color, "blue");
        // Своё название при правке не считается дубликатом.
        assert!(update(
            &conn,
            created.id,
            &input("Накопления", "piggy-bank", "blue")
        )
        .is_ok());
        assert!(update(&conn, created.id, &input("Карта", "piggy-bank", "blue")).is_err());

        // Пустой счёт удаляется, используемый — нет.
        assert!(delete(&conn, created.id).unwrap());

        let cash = account_id(&conn, "Наличные");
        expense(&conn, "100", cash);
        let check = delete_check(&conn, cash).unwrap();
        assert!(!check.can_delete);
        assert!(check.usage_count >= 1);
        assert!(delete(&conn, cash).is_err());

        // Архивация скрывает счёт из списков, баланс сохраняется.
        let archived = set_archived(&conn, cash, true).unwrap();
        assert!(archived.is_archived);
        let visible = list(&conn, false).unwrap();
        assert!(visible.iter().all(|a| a.id != cash));
        let all = list(&conn, true).unwrap();
        assert!(all.iter().any(|a| a.id == cash));
        // Операция на архивированный счёт отклоняется.
        let result = transactions::create(
            &conn,
            &TransactionInput {
                tx_type: "expense".into(),
                category_id: food_category(&conn),
                amount_rubles: "50".into(),
                date: "2026-12-12".into(),
                note: "".into(),
                account_id: Some(cash),
            },
        );
        assert!(result.is_err());
    }

    #[test]
    fn default_account_used_when_unset() {
        let conn = open_in_memory().unwrap();
        assert_eq!(
            default_account_id(&conn).unwrap(),
            account_id(&conn, "Наличные")
        );

        // Операция без счёта попадает на счёт по умолчанию.
        let tx = transactions::create(
            &conn,
            &TransactionInput {
                tx_type: "expense".into(),
                category_id: food_category(&conn),
                amount_rubles: "100".into(),
                date: "2026-12-10".into(),
                note: "".into(),
                account_id: None,
            },
        )
        .unwrap();
        assert_eq!(tx.account_name, "Наличные");

        // Если единственный счёт заархивирован, умолчания нет.
        set_archived(&conn, account_id(&conn, "Карта"), true).unwrap();
        set_archived(&conn, account_id(&conn, "Наличные"), true).unwrap();
        assert!(default_account_id(&conn).is_err());
    }
}
