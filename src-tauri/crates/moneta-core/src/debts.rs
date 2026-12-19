//! Долги, займы и вклады: активные записи и архив (схема v5).
//!
//! Четыре типа записей и их денежная логика (без двойного учёта):
//! - `bank_credit` — банковский кредит. Получение кредита — не доход;
//!   платёж делится на тело долга (не расход, уменьшает остаток) и
//!   проценты (расход, создаёт операцию из категории «Проценты по
//!   кредитам»).
//! - `personal_debt` — «я должен». Полученные деньги — не доход,
//!   возврат — не расход: баланс счёта меняется, аналитика нет.
//! - `receivable` — «мне должны». Выдача — не расход, возврат — не
//!   доход; полученные проценты — доход.
//! - `deposit` — вклад. Пополнение и снятие — перемещения денег, не
//!   расходы и не доходы; начисленные проценты капитализируются в сумме
//!   вклада и не создают движений по счёту до снятия.
//!
//! Статусы записи:
//! - `active` — в работе, показывается на главной;
//! - `completed` — фактически завершена (долг выплачен, вклад снят или
//!   отмечено вручную); с главной исчезает, попадает в архивный раздел;
//! - `archived` — архивирована (автоматически при конвертации старых
//!   закрытых записей или вручную, в том числе с остатком).
//!
//! Архив хранит все данные бессрочно и никогда не чистится автоматически.
//! Каждая запись при создании получает стартовую строку истории
//! (получение кредита / открытие вклада), поэтому платёжная история
//! показывает движение денег с самого начала.

use rusqlite::{params, Connection, Row};
use serde::{Deserialize, Serialize};

use crate::error::{MonetaError, MonetaResult};
use crate::validation;

/// Банковский кредит.
pub const KIND_BANK_CREDIT: &str = "bank_credit";
/// Личный долг: «я должен».
pub const KIND_PERSONAL_DEBT: &str = "personal_debt";
/// Долг мне: «мне должны».
pub const KIND_RECEIVABLE: &str = "receivable";
/// Вклад.
pub const KIND_DEPOSIT: &str = "deposit";

/// Типы движений в истории платежей.
const PT_DISBURSEMENT: &str = "disbursement"; // получение кредита / выдача долга / открытие вклада
const PT_PAYMENT: &str = "payment"; // платёж по кредиту/долгу
const PT_TOPUP: &str = "topup"; // пополнение вклада
const PT_WITHDRAWAL: &str = "withdrawal"; // снятие с вклада
const PT_INTEREST: &str = "interest"; // начисление процентов на вклад

/// Категория расходов для процентов по кредитам.
const CATEGORY_INTEREST_EXPENSE: &str = "Проценты по кредитам";
/// Категория доходов для процентов по вкладам и выданным займам.
const CATEGORY_INTEREST_INCOME: &str = "Проценты по вкладам и займам";

/// Запись (кредит, долг, займ или вклад) в представлении frontend.
#[derive(Debug, Serialize)]
pub struct Debt {
    pub id: i64,
    /// bank_credit | personal_debt | receivable | deposit.
    pub kind: String,
    pub name: String,
    /// Контрагент для личных долгов и займов («Сергей П.»).
    pub person: String,
    /// Первоначальная сумма: долг или сумма вклада, копейки.
    pub principal_minor: i64,
    pub principal_rubles: f64,
    /// Годовая ставка, сотые доли процента (1250 = 12.50%).
    pub annual_rate_bp: i64,
    /// Ставка в процентах для отображения.
    pub annual_rate_percent: f64,
    pub start_date: String,
    /// День платежа (1–31) для кредитов и долгов; NULL для вклада.
    pub payment_day: Option<i64>,
    /// Обязательный платёж, копейки (общая сумма: тело + проценты).
    pub payment_minor: Option<i64>,
    pub note: String,
    pub icon: String,
    pub color: String,
    /// Счёт, через который идут движения денег (может быть NULL).
    pub account_id: Option<i64>,
    pub account_name: Option<String>,
    /// active | completed | archived.
    pub status: String,
    /// Совместимость: true для completed и archived.
    pub is_closed: bool,
    /// Дата фактического закрытия (последний платёж или ручное завершение).
    pub closed_at: Option<String>,
    /// Дата архивации.
    pub archived_at: Option<String>,
    /// Кредит/долг: выплачено тела. Вклад: внесено всего (с открытием).
    pub paid_principal_minor: i64,
    /// Кредит: уплачено процентов. Вклад: начислено. Займ: получено.
    pub paid_interest_minor: i64,
    /// Вклад: снято.
    pub withdrawn_minor: i64,
    /// Кредит/долг: остаток. Вклад: текущая сумма вклада с процентами.
    pub remaining_minor: i64,
    pub remaining_rubles: f64,
    /// Всего денег прошло через запись (без стартового движения).
    pub total_paid_minor: i64,
    /// Вклад: начисленные (капитализированные) проценты.
    pub accrued_interest_minor: i64,
    /// Расчётная дата следующего платежа (кредиты и долги в работе).
    pub next_payment_date: Option<String>,
}

/// Данные для создания/изменения записи.
#[derive(Debug, Clone, Deserialize)]
pub struct DebtInput {
    pub kind: String,
    pub name: String,
    /// Контрагент (для личных долгов и займов; для остальных — пусто).
    #[serde(default)]
    pub person: String,
    pub principal_rubles: String,
    /// Ставка в процентах строкой («12.5»).
    pub annual_rate_percent: String,
    pub start_date: String,
    #[serde(default)]
    pub payment_day: Option<i64>,
    /// Обязательный платёж строкой (общая сумма: тело + проценты).
    #[serde(default)]
    pub payment_rubles: Option<String>,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub icon: String,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub account_id: Option<i64>,
}

/// Платёж/движение по записи.
#[derive(Debug, Deserialize)]
pub struct DebtPaymentInput {
    pub payment_date: String,
    /// Кредит/долг: часть в тело или сумма возврата. Вклад: пополнение.
    #[serde(default)]
    pub principal_rubles: String,
    /// Кредит: уплаченные проценты. Вклад: начисленные проценты.
    #[serde(default)]
    pub interest_rubles: String,
    /// Вклад: снятие.
    #[serde(default)]
    pub withdrawal_rubles: String,
    /// Счёт движения; по умолчанию — счёт записи.
    #[serde(default)]
    pub account_id: Option<i64>,
    #[serde(default)]
    pub note: String,
}

/// Строка истории платежей в представлении frontend.
#[derive(Debug, Serialize)]
pub struct DebtPayment {
    pub id: i64,
    pub debt_id: i64,
    pub payment_date: String,
    /// disbursement | payment | topup | withdrawal | interest.
    pub payment_type: String,
    /// Тело платежа / пополнение / полученная сумма.
    pub principal_part_minor: i64,
    /// Проценты (уплаченные или начисленные).
    pub interest_part_minor: i64,
    /// Снятие с вклада.
    pub withdrawal_part_minor: i64,
    /// Счёт движения (если движение отражено на счёте).
    pub account_id: Option<i64>,
    /// Подписанный эффект на баланс счёта, копейки.
    pub account_delta_minor: i64,
    /// Сумма движения для отображения, копейки.
    pub total_minor: i64,
    /// Остаток (сумма вклада) после этого движения.
    pub remaining_after_minor: i64,
    pub note: String,
}

/// Колонки выборки записи с агрегатами истории.
const DEBT_COLUMNS: &str = "d.id, d.kind, d.name, d.person, d.principal_minor, d.annual_rate_bp, \
     d.start_date, d.payment_day, d.payment_minor, d.note, d.icon, d.color, d.account_id, a.name, \
     d.status, d.closed_at, d.archived_at, \
     COALESCE((SELECT SUM(p.principal_part_minor) FROM debt_payments p \
         WHERE p.debt_id = d.id AND p.payment_type = 'payment'), 0), \
     COALESCE((SELECT SUM(p.interest_part_minor) FROM debt_payments p \
         WHERE p.debt_id = d.id), 0), \
     COALESCE((SELECT SUM(p.withdrawal_part_minor) FROM debt_payments p \
         WHERE p.debt_id = d.id AND p.payment_type = 'withdrawal'), 0), \
     COALESCE((SELECT SUM(p.principal_part_minor) FROM debt_payments p \
         WHERE p.debt_id = d.id AND p.payment_type = 'topup'), 0), \
     (SELECT MAX(p.payment_date) FROM debt_payments p \
         WHERE p.debt_id = d.id AND p.payment_type = 'payment')";

fn map_debt(row: &Row<'_>) -> rusqlite::Result<Debt> {
    let principal_minor: i64 = row.get(4)?;
    let rate_bp: i64 = row.get(5)?;
    let kind: String = row.get(1)?;
    let start_date: String = row.get(6)?;
    let payment_day: Option<i64> = row.get(7)?;
    let status: String = row.get(14)?;
    let paid_principal: i64 = row.get(17)?; // Σ тела платежей (кредиты/долги)
    let paid_interest: i64 = row.get(18)?; // Σ процентов по всем строкам
    let withdrawn: i64 = row.get(19)?; // Σ снятий
    let topups: i64 = row.get(20)?; // Σ пополнений (вклад, с открытием)
    let last_payment: Option<String> = row.get(21)?;
    let is_closed = status != "active";

    // Остаток: кредит/долг — долг минус выплаченное тело; вклад —
    // внесённое (включая открытие) плюс начисленные проценты минус снятия.
    let remaining_minor = if kind == KIND_DEPOSIT {
        (topups + paid_interest - withdrawn).max(0)
    } else {
        (principal_minor - paid_principal).max(0)
    };

    let next_payment_date = if kind != KIND_DEPOSIT && !is_closed {
        payment_day.map(|day| {
            // Следующая дата — месяц спустя последнего фактического платежа
            // (или открытия), с днём платежа из записи.
            let base = last_payment.unwrap_or_else(|| start_date.clone());
            next_payment_after(&base, day)
        })
    } else {
        None
    };

    let total_paid_minor = if kind == KIND_DEPOSIT {
        paid_interest
    } else {
        paid_principal + paid_interest
    };
    let accrued = if kind == KIND_DEPOSIT {
        paid_interest
    } else {
        0
    };
    let contributed = if kind == KIND_DEPOSIT {
        topups
    } else {
        paid_principal
    };

    Ok(Debt {
        id: row.get(0)?,
        kind,
        name: row.get(2)?,
        person: row.get(3)?,
        principal_minor,
        principal_rubles: principal_minor as f64 / 100.0,
        annual_rate_bp: rate_bp,
        annual_rate_percent: rate_bp as f64 / 100.0,
        start_date,
        payment_day,
        payment_minor: row.get(8)?,
        note: row.get(9)?,
        icon: row.get(10)?,
        color: row.get(11)?,
        account_id: row.get(12)?,
        account_name: row.get(13)?,
        status,
        is_closed,
        closed_at: row.get(15)?,
        archived_at: row.get(16)?,
        paid_principal_minor: contributed,
        paid_interest_minor: paid_interest,
        withdrawn_minor: withdrawn,
        remaining_minor,
        remaining_rubles: remaining_minor as f64 / 100.0,
        total_paid_minor,
        accrued_interest_minor: accrued,
        next_payment_date,
    })
}

/// Ближайшая дата платежа: месяц после базовой даты, день — из записи.
fn next_payment_after(base_date: &str, payment_day: i64) -> String {
    let (y, m, _) = match civil(base_date) {
        Ok(parts) => parts,
        Err(_) => return base_date.to_string(),
    };
    let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
    let day = payment_day
        .min(validation::days_in_month(ny as i32, nm) as i64)
        .max(1);
    format!("{ny:04}-{nm:02}-{day:02}")
}

fn civil(date: &str) -> MonetaResult<(i64, u32, u32)> {
    let year: i64 = date[0..4]
        .parse()
        .map_err(|_| MonetaError::msg("Некорректная дата"))?;
    let month: u32 = date[5..7]
        .parse()
        .map_err(|_| MonetaError::msg("Некорректная дата"))?;
    let day: u32 = date[8..10]
        .parse()
        .map_err(|_| MonetaError::msg("Некорректная дата"))?;
    Ok((
        year,
        month,
        day.min(validation::days_in_month(year as i32, month)),
    ))
}

fn valid_kind(kind: &str) -> MonetaResult<()> {
    match kind {
        KIND_BANK_CREDIT | KIND_PERSONAL_DEBT | KIND_RECEIVABLE | KIND_DEPOSIT => Ok(()),
        other => Err(MonetaError::msg(format!("Неизвестный тип записи: {other}"))),
    }
}

/// Все записи: сначала активные, затем завершённые и архивные — по дате
/// закрытия/архивации. Архивные записи никогда не удаляются.
pub fn list(conn: &Connection) -> MonetaResult<Vec<Debt>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {DEBT_COLUMNS} FROM debts d \
         LEFT JOIN accounts a ON a.id = d.account_id \
         ORDER BY CASE d.status WHEN 'active' THEN 0 ELSE 1 END, \
                  CASE WHEN d.status = 'active' THEN d.id END, \
                  COALESCE(d.closed_at, d.archived_at, d.updated_at) DESC, d.id DESC"
    ))?;
    let rows = stmt.query_map([], map_debt)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

fn get_by_id(conn: &Connection, id: i64) -> MonetaResult<Debt> {
    conn.query_row(
        &format!(
            "SELECT {DEBT_COLUMNS} FROM debts d \
             LEFT JOIN accounts a ON a.id = d.account_id WHERE d.id = ?1"
        ),
        params![id],
        map_debt,
    )
    .map_err(|err| match err {
        rusqlite::Error::QueryReturnedNoRows => MonetaError::msg("Запись не найдена"),
        other => other.into(),
    })
}

/// Проверяет входные данные записи.
fn validate_input(conn: &Connection, input: &DebtInput) -> MonetaResult<()> {
    valid_kind(&input.kind)?;
    if let Some(day) = input.payment_day {
        if !(1..=31).contains(&day) {
            return Err(MonetaError::msg("День платежа должен быть от 1 до 31"));
        }
    }
    if let Some(ref payment) = input.payment_rubles {
        if input.kind != KIND_DEPOSIT && !payment.trim().is_empty() {
            validation::parse_amount(payment)?;
        }
    }
    validation::validate_date(&input.start_date)?;
    if let Some(account_id) = input.account_id {
        crate::accounts::resolve_account(conn, Some(account_id))?;
    }
    Ok(())
}

/// Парсит ставку в сотые доли процента («12.5» → 1250).
fn parse_rate(text: &str) -> MonetaResult<i64> {
    let normalized = text.trim().replace(',', ".");
    if normalized.is_empty() {
        return Ok(0);
    }
    let value: f64 = normalized
        .parse()
        .map_err(|_| MonetaError::msg("Некорректная ставка"))?;
    if !(0.0..=100.0).contains(&value) {
        return Err(MonetaError::msg("Ставка должна быть от 0 до 100%"));
    }
    Ok((value * 100.0).round() as i64)
}

/// Копейки → строка «1234.56» для передачи в операции.
fn minor_to_string(minor: i64) -> String {
    format!("{}.{:02}", minor / 100, minor % 100)
}

/// Транзакция с откатом при ошибке внутри замыкания.
fn in_tx<F>(conn: &Connection, f: F) -> MonetaResult<()>
where
    F: FnOnce() -> MonetaResult<()>,
{
    conn.execute_batch("BEGIN IMMEDIATE")?;
    match f() {
        Ok(()) => conn.execute_batch("COMMIT").map_err(MonetaError::from),
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(err)
        }
    }
}

/// Находит или создаёт категорию по названию и типу.
fn interest_category(conn: &Connection, name: &str, tx_type: &str) -> MonetaResult<i64> {
    let existing: Option<i64> = conn
        .query_row(
            "SELECT id FROM categories WHERE lower(name) = lower(?1) AND type = ?2",
            params![name, tx_type],
            |r| r.get(0),
        )
        .map(Some)
        .or_else(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(other),
        })?;
    if let Some(id) = existing {
        return Ok(id);
    }
    let color = if tx_type == "expense" { "red" } else { "green" };
    conn.execute(
        "INSERT INTO categories (name, type, icon, color, is_default, sort_order) \
         VALUES (?1, ?2, 'percent', ?3, 0, \
                 (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM categories WHERE type = ?2))",
        params![name, tx_type, color],
    )?;
    Ok(conn.last_insert_rowid())
}

/// Создаёт запись и стартовую строку истории (получение кредита, открытие
/// вклада). Если указан счёт, стартовое движение сразу отражается на его
/// балансе: получение кредита/денг в долг — приход, выдача займа и
/// открытие вклада — расход баланса (но не аналитики).
pub fn create(conn: &Connection, input: &DebtInput) -> MonetaResult<Debt> {
    validate_input(conn, input)?;
    let principal_minor = validation::parse_amount(&input.principal_rubles)?;
    let rate_bp = parse_rate(&input.annual_rate_percent)?;
    let name = validation::validate_category_name(&input.name)?;
    let person: String = input.person.trim().chars().take(60).collect();
    let note = validation::sanitize_note(&input.note);
    let icon = validation::validate_icon(if input.icon.is_empty() {
        match input.kind.as_str() {
            KIND_BANK_CREDIT => "landmark",
            KIND_PERSONAL_DEBT => "hand-coins",
            KIND_RECEIVABLE => "handshake",
            _ => "piggy-bank",
        }
    } else {
        &input.icon
    })?;
    let color = validation::validate_color(if input.color.is_empty() {
        match input.kind.as_str() {
            KIND_BANK_CREDIT | KIND_PERSONAL_DEBT => "red",
            KIND_RECEIVABLE => "blue",
            _ => "green",
        }
    } else {
        &input.color
    })?;
    let payment_minor = match input.payment_rubles.as_deref() {
        Some(text) if !text.trim().is_empty() && input.kind != KIND_DEPOSIT => {
            Some(validation::parse_amount(text)?)
        }
        _ => None,
    };

    let mut id = 0i64;
    in_tx(conn, || {
        conn.execute(
            "INSERT INTO debts (kind, name, person, principal_minor, annual_rate_bp, \
             start_date, payment_day, payment_minor, note, icon, color, status, account_id) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'active', ?12)",
            params![
                input.kind,
                name,
                person,
                principal_minor,
                rate_bp,
                input.start_date,
                if input.kind == KIND_DEPOSIT {
                    None
                } else {
                    input.payment_day
                },
                if input.kind == KIND_DEPOSIT {
                    None
                } else {
                    payment_minor
                },
                note,
                icon,
                color,
                input.account_id
            ],
        )?;
        id = conn.last_insert_rowid();
        // Стартовое движение: приход/расход баланса только при привязанном счёте.
        let delta = match (input.kind.as_str(), input.account_id) {
            (KIND_BANK_CREDIT, Some(_)) | (KIND_PERSONAL_DEBT, Some(_)) => principal_minor,
            (KIND_RECEIVABLE, Some(_)) => -principal_minor,
            (KIND_DEPOSIT, Some(_)) => -principal_minor,
            _ => 0,
        };
        let payment_type = if input.kind == KIND_DEPOSIT {
            PT_TOPUP
        } else {
            PT_DISBURSEMENT
        };
        conn.execute(
            "INSERT INTO debt_payments (debt_id, payment_date, principal_part_minor, \
             interest_part_minor, note, payment_type, account_id, account_delta_minor) \
             VALUES (?1, ?2, ?3, 0, '', ?4, ?5, ?6)",
            params![
                id,
                input.start_date,
                principal_minor,
                payment_type,
                input.account_id,
                delta
            ],
        )?;
        Ok(())
    })?;
    get_by_id(conn, id)
}

/// Изменяет запись. Тип записи нельзя менять, если по ней уже есть
/// движения (кроме стартовой строки) — формула остатка зависит от типа.
pub fn update(conn: &Connection, id: i64, input: &DebtInput) -> MonetaResult<Debt> {
    validate_input(conn, input)?;
    let existing = get_by_id(conn, id)?;
    let principal_minor = validation::parse_amount(&input.principal_rubles)?;
    let rate_bp = parse_rate(&input.annual_rate_percent)?;
    let name = validation::validate_category_name(&input.name)?;
    let person: String = input.person.trim().chars().take(60).collect();
    let note = validation::sanitize_note(&input.note);
    let icon = validation::validate_icon(if input.icon.is_empty() {
        &existing.icon
    } else {
        &input.icon
    })?;
    let color = validation::validate_color(if input.color.is_empty() {
        &existing.color
    } else {
        &input.color
    })?;
    let payment_minor = match input.payment_rubles.as_deref() {
        Some(text) if !text.trim().is_empty() && input.kind != KIND_DEPOSIT => {
            Some(validation::parse_amount(text)?)
        }
        _ => None,
    };

    // Стартовая строка истории записи.
    let opening_id: Option<i64> = conn
        .query_row(
            "SELECT id FROM debt_payments WHERE debt_id = ?1 AND payment_type = ?2 \
             ORDER BY payment_date ASC, id ASC LIMIT 1",
            params![
                id,
                if existing.kind == KIND_DEPOSIT {
                    PT_TOPUP
                } else {
                    PT_DISBURSEMENT
                }
            ],
            |r| r.get(0),
        )
        .map(Some)
        .or_else(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(other),
        })?;
    if input.kind != existing.kind && opening_id.is_some() {
        let history: i64 = conn.query_row(
            "SELECT COUNT(*) FROM debt_payments WHERE debt_id = ?1 AND id != ?2",
            params![id, opening_id],
            |r| r.get(0),
        )?;
        if history > 0 {
            return Err(MonetaError::msg(
                "Нельзя менять тип записи с историей платежей: создайте новую запись",
            ));
        }
    }

    in_tx(conn, || {
        let affected = conn.execute(
            "UPDATE debts SET kind=?1, name=?2, person=?3, principal_minor=?4, annual_rate_bp=?5, \
             start_date=?6, payment_day=?7, payment_minor=?8, note=?9, icon=?10, color=?11, \
             account_id=?12, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?13",
            params![
                input.kind,
                name,
                person,
                principal_minor,
                rate_bp,
                input.start_date,
                if input.kind == KIND_DEPOSIT {
                    None
                } else {
                    input.payment_day
                },
                if input.kind == KIND_DEPOSIT {
                    None
                } else {
                    payment_minor
                },
                note,
                icon,
                color,
                input.account_id,
                id
            ],
        )?;
        if affected == 0 {
            return Err(MonetaError::msg("Запись не найдена"));
        }
        // Стартовая строка хранит первоначальную сумму — синхронизируем.
        if let Some(opening_id) = opening_id {
            conn.execute(
                "UPDATE debt_payments SET principal_part_minor = ?1, \
                 account_delta_minor = ?2, account_id = ?3 WHERE id = ?4",
                params![
                    principal_minor,
                    match (existing.kind.as_str(), input.account_id) {
                        (KIND_BANK_CREDIT, Some(_)) | (KIND_PERSONAL_DEBT, Some(_)) =>
                            principal_minor,
                        (KIND_RECEIVABLE, Some(_)) | (KIND_DEPOSIT, Some(_)) => -principal_minor,
                        _ => 0,
                    },
                    input.account_id,
                    opening_id
                ],
            )?;
        }
        Ok(())
    })?;
    get_by_id(conn, id)
}

/// Удаляет запись вместе с историей и связанными операциями процентов.
pub fn delete(conn: &Connection, id: i64) -> MonetaResult<bool> {
    let mut removed = false;
    in_tx(conn, || {
        conn.execute(
            "DELETE FROM transactions WHERE id IN \
             (SELECT transaction_id FROM debt_payments WHERE debt_id = ?1 \
              AND transaction_id IS NOT NULL)",
            params![id],
        )?;
        conn.execute("DELETE FROM debt_payments WHERE debt_id = ?1", params![id])?;
        let affected = conn.execute("DELETE FROM debts WHERE id = ?1", params![id])?;
        removed = affected > 0;
        Ok(())
    })?;
    Ok(removed)
}

/// Отмечает запись завершённой вручную (подтверждение — на frontend).
pub fn set_completed(conn: &Connection, id: i64, closed_date: &str) -> MonetaResult<Debt> {
    validation::validate_date(closed_date)?;
    let affected = conn.execute(
        "UPDATE debts SET status='completed', closed_at=?1, is_closed=1, \
         updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') \
         WHERE id=?2 AND status != 'archived'",
        params![closed_date, id],
    )?;
    if affected == 0 {
        return Err(MonetaError::msg(
            "Запись не найдена или уже в архиве: сначала восстановите её",
        ));
    }
    get_by_id(conn, id)
}

/// Архивирует запись вручную — в том числе с остатком долга: запись
/// исчезает из активных, но долг не считается выплаченным.
pub fn set_archived(conn: &Connection, id: i64, archived_date: &str) -> MonetaResult<Debt> {
    validation::validate_date(archived_date)?;
    let affected = conn.execute(
        "UPDATE debts SET status='archived', archived_at=?1, is_closed=1, \
         updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') \
         WHERE id=?2 AND status != 'archived'",
        params![archived_date, id],
    )?;
    if affected == 0 {
        return Err(MonetaError::msg("Запись не найдена или уже в архиве"));
    }
    get_by_id(conn, id)
}

/// Возвращает запись из архива или из завершённых. Завершённая с нулевым
/// остатком восстанавливается как завершённая (долг-то выплачен), с
/// остатком — как активная.
pub fn reopen(conn: &Connection, id: i64) -> MonetaResult<Debt> {
    let debt = get_by_id(conn, id)?;
    if debt.status == "active" {
        return Err(MonetaError::msg("Запись уже в работе"));
    }
    // Завершённую запись пользователь открыл осознанно — она всегда
    // возвращается в работу. Из архива запись с нулевым остатком
    // восстанавливается как завершённая (долг выплачен), с остатком —
    // как активная.
    let new_status = if debt.status == "completed" || debt.remaining_minor > 0 {
        "active"
    } else {
        "completed"
    };
    conn.execute(
        "UPDATE debts SET status=?1, closed_at=CASE WHEN ?1='active' THEN NULL ELSE closed_at END, \
         archived_at=NULL, is_closed=CASE WHEN ?1='active' THEN 0 ELSE 1 END, \
         updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?2",
        params![new_status, id],
    )?;
    get_by_id(conn, id)
}

/// Проверяет входные данные движения и определяет его тип.
fn resolve_payment(
    debt: &Debt,
    input: &DebtPaymentInput,
) -> MonetaResult<(&'static str, i64, i64, i64)> {
    let principal = match input.principal_rubles.trim() {
        "" | "0" | "0.00" | "0,00" => 0,
        text => validation::parse_amount(text)?,
    };
    let interest = match input.interest_rubles.trim() {
        "" | "0" | "0.00" | "0,00" => 0,
        text => validation::parse_amount(text)?,
    };
    let withdrawal = match input.withdrawal_rubles.trim() {
        "" | "0" | "0.00" | "0,00" => 0,
        text => validation::parse_amount(text)?,
    };
    validation::validate_date(&input.payment_date)?;

    let (payment_type, principal, interest, withdrawal) = if debt.kind == KIND_DEPOSIT {
        // Вклад: ровно одно движение за раз — пополнение, снятие или проценты.
        let filled = [principal > 0, withdrawal > 0, interest > 0]
            .iter()
            .filter(|x| **x)
            .count();
        if filled != 1 {
            return Err(MonetaError::msg(
                "Укажите одно движение: пополнение, снятие или проценты",
            ));
        }
        if withdrawal > 0 {
            if withdrawal > debt.remaining_minor {
                return Err(MonetaError::msg(format!(
                    "Снятие {:.2} ₽ больше суммы вклада ({:.2} ₽)",
                    withdrawal as f64 / 100.0,
                    debt.remaining_minor as f64 / 100.0
                )));
            }
            (PT_WITHDRAWAL, 0, 0, withdrawal)
        } else if principal > 0 {
            (PT_TOPUP, principal, 0, 0)
        } else {
            (PT_INTEREST, 0, interest, 0)
        }
    } else if principal == 0 && interest == 0 {
        return Err(MonetaError::msg("Укажите сумму платежа"));
    } else if principal > debt.remaining_minor {
        return Err(MonetaError::msg(format!(
            "Платёж в тело долга ({:.2} ₽) больше остатка ({:.2} ₽)",
            principal as f64 / 100.0,
            debt.remaining_minor as f64 / 100.0
        )));
    } else {
        (PT_PAYMENT, principal, interest, 0)
    };
    Ok((payment_type, principal, interest, withdrawal))
}

/// Подписанный эффект движения на баланс счёта (без процентных частей —
/// они отражаются операциями дохода/расхода).
fn account_delta(kind: &str, payment_type: &str, principal: i64, withdrawal: i64) -> i64 {
    match (kind, payment_type) {
        // Получение кредита или денег в долг — приход.
        (KIND_BANK_CREDIT, PT_DISBURSEMENT) | (KIND_PERSONAL_DEBT, PT_DISBURSEMENT) => principal,
        // Выдача займа и открытие вклада — расход баланса.
        (KIND_RECEIVABLE, PT_DISBURSEMENT) => -principal,
        // Платёж по кредиту/долгу — уменьшение баланса.
        (KIND_BANK_CREDIT, PT_PAYMENT) | (KIND_PERSONAL_DEBT, PT_PAYMENT) => -principal,
        // Возврат долга мне — приход.
        (KIND_RECEIVABLE, PT_PAYMENT) => principal,
        // Пополнение и снятие вклада.
        (KIND_DEPOSIT, PT_TOPUP) => -principal,
        (KIND_DEPOSIT, PT_WITHDRAWAL) => withdrawal,
        // Начисленные проценты живут внутри вклада, счёт не двигают.
        _ => 0,
    }
}

/// Добавляет движение: платёж по кредиту/долгу, пополнение или снятие
/// вклада, начисление процентов. Движения с привязанным счётом меняют его
/// баланс; проценты по кредиту и полученные проценты по займу создают
/// операцию расхода/дохода (без двойного учёта: их в delta нет).
pub fn add_payment(
    conn: &Connection,
    debt_id: i64,
    input: &DebtPaymentInput,
) -> MonetaResult<Debt> {
    let debt = get_by_id(conn, debt_id)?;
    if debt.status != "active" {
        return Err(MonetaError::msg(
            "Запись завершена или в архиве: сначала верните её в работу",
        ));
    }
    let (payment_type, principal, interest, withdrawal) = resolve_payment(&debt, input)?;
    // Движение раньше даты открытия ломает бегущий остаток истории записи
    // (остаток уходит в минус и клампится в ноль) — запрещаем сразу.
    if input.payment_date < debt.start_date {
        return Err(MonetaError::msg(
            "Дата движения не может быть раньше даты открытия записи",
        ));
    }
    // Счёт движения: из ввода или из записи; движение без счёта —
    // только в истории записи (старое поведение для отвязанных записей).
    let account_id = match input.account_id.or(debt.account_id) {
        Some(acc) => {
            crate::accounts::resolve_account(conn, Some(acc))?;
            Some(acc)
        }
        None => None,
    };
    let delta = if account_id.is_some() {
        account_delta(&debt.kind, payment_type, principal, withdrawal)
    } else {
        0
    };

    let mut tx_id: Option<i64> = None;
    in_tx(conn, || {
        // Проценты по кредиту и долгу «я должен» — расход; полученные
        // проценты по займу — доход (без двойного учёта: их в delta нет).
        if interest > 0 && account_id.is_some() && debt.kind != KIND_DEPOSIT {
            let (tx_type, category) =
                if debt.kind == KIND_BANK_CREDIT || debt.kind == KIND_PERSONAL_DEBT {
                    ("expense", CATEGORY_INTEREST_EXPENSE)
                } else {
                    ("income", CATEGORY_INTEREST_INCOME)
                };
            let category_id = interest_category(conn, category, tx_type)?;
            let created = crate::transactions::create(
                conn,
                &crate::transactions::TransactionInput {
                    tx_type: tx_type.into(),
                    category_id,
                    amount_rubles: minor_to_string(interest),
                    date: input.payment_date.clone(),
                    note: format!("Проценты по «{}»", debt.name),
                    account_id,
                },
            )?;
            tx_id = Some(created.id);
        }

        conn.execute(
            "INSERT INTO debt_payments (debt_id, payment_date, principal_part_minor, \
             interest_part_minor, withdrawal_part_minor, note, payment_type, \
             account_id, account_delta_minor, transaction_id) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                debt_id,
                input.payment_date,
                principal,
                interest,
                withdrawal,
                validation::sanitize_note(&input.note),
                payment_type,
                account_id,
                delta,
                tx_id
            ],
        )?;

        // Полное погашение/снятие — запись автоматически завершается.
        let updated = get_by_id(conn, debt_id)?;
        if updated.remaining_minor == 0 {
            conn.execute(
                "UPDATE debts SET status='completed', closed_at=?1, is_closed=1, \
                 updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?2",
                params![input.payment_date, debt_id],
            )?;
        }
        Ok(())
    })?;
    get_by_id(conn, debt_id)
}

/// История движений записи: от старых к новым с бегущим остатком,
/// наружу — свежие первыми. Доступна и для архивных записей.
pub fn list_payments(conn: &Connection, debt_id: i64) -> MonetaResult<Vec<DebtPayment>> {
    let debt = get_by_id(conn, debt_id)?;
    let mut stmt = conn.prepare(
        "SELECT id, debt_id, payment_date, principal_part_minor, interest_part_minor, \
         withdrawal_part_minor, note, payment_type, account_id, account_delta_minor \
         FROM debt_payments WHERE debt_id = ?1 ORDER BY payment_date ASC, id ASC",
    )?;
    let rows = stmt
        .query_map(params![debt_id], |row| {
            Ok(DebtPayment {
                id: row.get(0)?,
                debt_id: row.get(1)?,
                payment_date: row.get(2)?,
                principal_part_minor: row.get(3)?,
                interest_part_minor: row.get(4)?,
                withdrawal_part_minor: row.get(5)?,
                note: row.get(6)?,
                payment_type: row.get(7)?,
                account_id: row.get(8)?,
                account_delta_minor: row.get(9)?,
                total_minor: 0,
                remaining_after_minor: 0,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    // Бегущий остаток: долг уменьшается платежами, вклад меняется
    // пополнениями, процентами и снятиями.
    let mut remaining = if debt.kind == KIND_DEPOSIT {
        0i64
    } else {
        debt.principal_minor
    };
    let mut payments = rows;
    for p in payments.iter_mut() {
        match p.payment_type.as_str() {
            PT_DISBURSEMENT => {
                p.total_minor = p.principal_part_minor;
                p.remaining_after_minor = remaining;
            }
            PT_PAYMENT => {
                remaining = (remaining - p.principal_part_minor).max(0);
                p.total_minor = p.principal_part_minor + p.interest_part_minor;
                p.remaining_after_minor = remaining;
            }
            PT_TOPUP => {
                remaining += p.principal_part_minor;
                p.total_minor = p.principal_part_minor;
                p.remaining_after_minor = remaining;
            }
            PT_WITHDRAWAL => {
                remaining = (remaining - p.withdrawal_part_minor).max(0);
                p.total_minor = p.withdrawal_part_minor;
                p.remaining_after_minor = remaining;
            }
            PT_INTEREST => {
                remaining += p.interest_part_minor;
                p.total_minor = p.interest_part_minor;
                p.remaining_after_minor = remaining;
            }
            _ => {
                p.total_minor = p.principal_part_minor + p.interest_part_minor;
                p.remaining_after_minor = remaining;
            }
        }
    }
    payments.reverse();
    Ok(payments)
}

/// Удаляет движение (например, ошибочное). Стартовую строку удалить
/// нельзя; связанная операция процентов удаляется вместе с движением.
/// Завершённая запись с появившимся остатком автоматически возвращается
/// в работу.
pub fn delete_payment(conn: &Connection, payment_id: i64) -> MonetaResult<bool> {
    let row: Option<(i64, String, String, i64, Option<i64>)> = conn
        .query_row(
            "SELECT debt_id, payment_type, payment_date, principal_part_minor, transaction_id \
             FROM debt_payments WHERE id = ?1",
            params![payment_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .map(Some)
        .or_else(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(other),
        })?;
    let (debt_id, payment_type, payment_date, principal_part, transaction_id) =
        row.ok_or_else(|| MonetaError::msg("Движение не найдено"))?;
    let debt = get_by_id(conn, debt_id)?;

    // Стартовое движение удалять нельзя — оно держит первоначальную сумму.
    if payment_type == PT_DISBURSEMENT {
        return Err(MonetaError::msg("Стартовую запись истории удалить нельзя"));
    }
    if debt.kind == KIND_DEPOSIT
        && payment_type == PT_TOPUP
        && payment_date == debt.start_date
        && principal_part == debt.principal_minor
    {
        return Err(MonetaError::msg("Стартовую запись истории удалить нельзя"));
    }

    in_tx(conn, || {
        conn.execute(
            "DELETE FROM debt_payments WHERE id = ?1",
            params![payment_id],
        )?;
        if let Some(tx_id) = transaction_id {
            conn.execute("DELETE FROM transactions WHERE id = ?1", params![tx_id])?;
        }
        // Запись могла быть завершена автоматически этим движением.
        let updated = get_by_id(conn, debt_id)?;
        if updated.status == "completed" && updated.remaining_minor > 0 {
            conn.execute(
                "UPDATE debts SET status='active', closed_at=NULL, is_closed=0, \
                 updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?1",
                params![debt_id],
            )?;
        }
        Ok(())
    })?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::open_in_memory;

    fn input(kind: &str, name: &str, principal: &str, rate: &str) -> DebtInput {
        DebtInput {
            kind: kind.into(),
            name: name.into(),
            person: "".into(),
            principal_rubles: principal.into(),
            annual_rate_percent: rate.into(),
            start_date: "2026-01-15".into(),
            payment_day: None,
            payment_rubles: None,
            note: "".into(),
            icon: "".into(),
            color: "".into(),
            account_id: None,
        }
    }

    fn pay(principal: &str, interest: &str) -> DebtPaymentInput {
        DebtPaymentInput {
            payment_date: "2026-02-15".into(),
            principal_rubles: principal.into(),
            interest_rubles: interest.into(),
            withdrawal_rubles: "".into(),
            account_id: None,
            note: "".into(),
        }
    }

    fn cash_id(conn: &Connection) -> i64 {
        conn.query_row(
            "SELECT id FROM accounts WHERE name='Наличные'",
            [],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn balance(conn: &Connection, account: i64) -> i64 {
        crate::accounts::list(conn, true)
            .unwrap()
            .into_iter()
            .find(|a| a.id == account)
            .unwrap()
            .balance_minor
    }

    #[test]
    fn bank_credit_lifecycle_with_account() {
        let conn = open_in_memory().unwrap();
        let cash = cash_id(&conn);
        let mut input = input(KIND_BANK_CREDIT, "Ипотека", "5000000", "8.5");
        input.payment_day = Some(15);
        input.payment_rubles = Some("45000".into());
        input.account_id = Some(cash);
        let credit = create(&conn, &input).unwrap();

        // Стартовое движение: получение кредита — приход на счёт, не доход.
        assert_eq!(credit.remaining_minor, 500_000_000);
        assert_eq!(balance(&conn, cash), 500_000_000);
        let totals = crate::analytics::totals(&conn, "1900-01-01", "9999-12-31").unwrap();
        assert_eq!(totals.income_minor, 0, "получение кредита не доход");
        assert_eq!(totals.expense_minor, 0);

        let history = list_payments(&conn, credit.id).unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].payment_type, "disbursement");
        assert_eq!(history[0].account_delta_minor, 500_000_000);

        // Платёж: 35 000 тело + 10 000 проценты. Баланс −35 000 (тело),
        // проценты — расход-операция на 10 000: всего со счёта −45 000.
        let updated = add_payment(&conn, credit.id, &pay("35000", "10000")).unwrap();
        assert_eq!(updated.remaining_minor, 496_500_000);
        assert_eq!(updated.paid_interest_minor, 1_000_000);
        assert_eq!(balance(&conn, cash), 500_000_000 - 4_500_000);
        let totals = crate::analytics::totals(&conn, "1900-01-01", "9999-12-31").unwrap();
        assert_eq!(
            totals.expense_minor, 1_000_000,
            "проценты по кредиту — расход"
        );
        assert_eq!(totals.income_minor, 0, "тело долга не расход");

        // Тело платежа больше остатка — ошибка.
        assert!(add_payment(&conn, credit.id, &pay("99999999", "0")).is_err());

        // Полное погашение: 4 965 000 тело, запись завершается сама.
        let closed = add_payment(&conn, credit.id, &pay("4965000", "0")).unwrap();
        assert_eq!(closed.remaining_minor, 0);
        assert_eq!(closed.status, "completed");
        assert_eq!(closed.closed_at.as_deref(), Some("2026-02-15"));
        assert!(closed.is_closed);

        // Платёж в завершённую запись невозможен.
        assert!(add_payment(&conn, credit.id, &pay("1000", "0")).is_err());

        // Явное подтверждение reopening: завершённая снова в работе.
        let reopened = reopen(&conn, credit.id).unwrap();
        assert_eq!(reopened.status, "active");
        assert!(!reopened.is_closed);
        assert!(reopened.closed_at.is_none());
        assert_eq!(reopened.remaining_minor, 0);

        // Ручная архивация: возможна и с нулевым остатком.
        let archived = set_archived(&conn, credit.id, "2026-03-01").unwrap();
        assert_eq!(archived.status, "archived");
        assert_eq!(archived.remaining_minor, 0);
        assert!(archived.archived_at.is_some());
        assert!(add_payment(&conn, credit.id, &pay("1000", "0")).is_err());
        assert!(set_archived(&conn, credit.id, "2026-03-02").is_err());

        // Восстановление из архива с нулевым остатком → завершённая.
        let restored = reopen(&conn, credit.id).unwrap();
        assert_eq!(restored.status, "completed");
        assert!(restored.archived_at.is_none());

        // Удаление последнего платежа возвращает остаток и активный статус.
        let history = list_payments(&conn, credit.id).unwrap();
        let last = history
            .iter()
            .find(|p| p.payment_type == "payment")
            .unwrap();
        assert!(delete_payment(&conn, last.id).unwrap());
        let after = get_by_id_public(&conn, credit.id);
        assert_eq!(after.remaining_minor, 496_500_000);
        assert_eq!(after.status, "active");
    }

    fn get_by_id_public(conn: &Connection, id: i64) -> Debt {
        list(conn)
            .unwrap()
            .into_iter()
            .find(|d| d.id == id)
            .unwrap()
    }

    #[test]
    fn personal_debt_interest_is_expense_not_income() {
        let conn = open_in_memory().unwrap();
        let cash = cash_id(&conn);

        // «Я должен»: долг с процентами — я плачу сверх тела, это расход.
        let mut owed = input(KIND_PERSONAL_DEBT, "Долг Ивану", "20000", "20");
        owed.person = "Иван".into();
        owed.account_id = Some(cash);
        let debt = create(&conn, &owed).unwrap();
        assert_eq!(balance(&conn, cash), 2_000_000);

        // Возврат 10 000 тела + 1 000 процентов: со счёта должно уйти 11 000,
        // проценты — операция расхода, а не дохода.
        let updated = add_payment(&conn, debt.id, &pay("10000", "1000")).unwrap();
        assert_eq!(updated.paid_interest_minor, 100_000);
        assert_eq!(balance(&conn, cash), 2_000_000 - 1_100_000);
        let totals = crate::analytics::totals(&conn, "1900-01-01", "9999-12-31").unwrap();
        assert_eq!(
            totals.expense_minor, 100_000,
            "проценты по личному долгу — расход"
        );
        assert_eq!(
            totals.income_minor, 0,
            "проценты по личному долгу — не доход"
        );
    }

    #[test]
    fn payment_before_start_date_is_rejected() {
        let conn = open_in_memory().unwrap();
        let cash = cash_id(&conn);
        let mut owed = input(KIND_PERSONAL_DEBT, "Долг Сергею", "20000", "0");
        owed.person = "Сергей".into();
        owed.account_id = Some(cash);
        let debt = create(&conn, &owed).unwrap();
        // create() ставит start_date из input: "2026-01-15".

        // Движение «задним числом» раньше открытия записи ломает бегущий
        // остаток — должно быть отклонено.
        let mut backdated = pay("1000", "0");
        backdated.payment_date = "2026-01-01".into();
        let err = add_payment(&conn, debt.id, &backdated).unwrap_err();
        assert!(err.to_string().contains("раньше даты открытия"));

        // Ровно дата открытия допустима (стартовое движение и так ей равно).
        let mut on_start = pay("1000", "0");
        on_start.payment_date = "2026-01-15".into();
        assert!(add_payment(&conn, debt.id, &on_start).is_ok());
    }

    #[test]
    fn personal_debt_and_receivable_flow() {
        let conn = open_in_memory().unwrap();
        let cash = cash_id(&conn);

        // «Я должен»: взял 20 000 у Сергея, вернул 20 000.
        let mut owed = input(KIND_PERSONAL_DEBT, "Долг Сергею", "20000", "0");
        owed.person = "Сергей".into();
        owed.account_id = Some(cash);
        let debt = create(&conn, &owed).unwrap();
        assert_eq!(debt.person, "Сергей");
        assert_eq!(balance(&conn, cash), 2_000_000);
        let totals = crate::analytics::totals(&conn, "1900-01-01", "9999-12-31").unwrap();
        assert_eq!(totals.income_minor, 0);

        add_payment(&conn, debt.id, &pay("12000", "0")).unwrap();
        assert_eq!(balance(&conn, cash), 800_000);
        let totals = crate::analytics::totals(&conn, "1900-01-01", "9999-12-31").unwrap();
        assert_eq!(totals.expense_minor, 0, "возврат долга не расход");
        let debt = get_by_id_public(&conn, debt.id);
        assert_eq!(debt.remaining_minor, 800_000);

        add_payment(&conn, debt.id, &pay("8000", "0")).unwrap();
        let debt = get_by_id_public(&conn, debt.id);
        assert_eq!(debt.status, "completed");

        // «Мне должны»: выдал 30 000 Анне, вернули 30 000 + 500 процентов.
        let mut lent = input(KIND_RECEIVABLE, "Займ Анне", "30000", "0");
        lent.person = "Анна".into();
        lent.account_id = Some(cash);
        let loan = create(&conn, &lent).unwrap();
        // Перед выдачей баланс обнулился полным возвратом долга.
        assert_eq!(
            balance(&conn, cash),
            -3_000_000,
            "выдача займа уменьшила баланс"
        );
        let totals = crate::analytics::totals(&conn, "1900-01-01", "9999-12-31").unwrap();
        assert_eq!(totals.expense_minor, 0, "выдача займа не расход");

        let mut returned = pay("30000", "500");
        returned.payment_date = "2026-03-10".into();
        add_payment(&conn, loan.id, &returned).unwrap();
        assert_eq!(
            balance(&conn, cash),
            50_000,
            "возврат долга вернул деньги с процентами"
        );
        let totals = crate::analytics::totals(&conn, "1900-01-01", "9999-12-31").unwrap();
        assert_eq!(totals.income_minor, 50_000, "полученные проценты — доход");
        assert_eq!(totals.expense_minor, 0);
        let loan = get_by_id_public(&conn, loan.id);
        assert_eq!(loan.status, "completed");
        assert_eq!(loan.paid_interest_minor, 50_000);
    }

    #[test]
    fn deposit_flow_with_topups_and_withdrawals() {
        let conn = open_in_memory().unwrap();
        let cash = cash_id(&conn);
        let mut input = input(KIND_DEPOSIT, "Копилка", "100000", "16");
        input.account_id = Some(cash);
        let deposit = create(&conn, &input).unwrap();

        // Открытие вклада: деньги ушли со счёта, но это не расход.
        assert_eq!(deposit.remaining_minor, 10_000_000);
        assert_eq!(balance(&conn, cash), -10_000_000);
        let totals = crate::analytics::totals(&conn, "1900-01-01", "9999-12-31").unwrap();
        assert_eq!(totals.expense_minor, 0);

        // Пополнение.
        let mut topup = pay("50000", "0");
        topup.payment_date = "2026-03-01".into();
        add_payment(&conn, deposit.id, &topup).unwrap();
        let deposit = get_by_id_public(&conn, deposit.id);
        assert_eq!(deposit.remaining_minor, 15_000_000);
        assert_eq!(deposit.paid_principal_minor, 15_000_000);

        // Начисление процентов — капитализация внутри вклада.
        let mut interest = pay("", "1333.33");
        interest.payment_date = "2026-04-01".into();
        add_payment(&conn, deposit.id, &interest).unwrap();
        let deposit = get_by_id_public(&conn, deposit.id);
        assert_eq!(deposit.accrued_interest_minor, 133_333);
        assert_eq!(deposit.remaining_minor, 15_133_333);
        assert_eq!(
            balance(&conn, cash),
            -15_000_000,
            "проценты не двигают счёт"
        );

        // Снятие больше вклада — ошибка; частичное снятие работает.
        let mut over = pay("", "");
        over.withdrawal_rubles = "999999".into();
        assert!(add_payment(&conn, deposit.id, &over).is_err());
        let mut partial = pay("", "");
        partial.withdrawal_rubles = "5000".into();
        partial.payment_date = "2026-05-01".into();
        add_payment(&conn, deposit.id, &partial).unwrap();
        let deposit = get_by_id_public(&conn, deposit.id);
        assert_eq!(deposit.remaining_minor, 14_633_333);
        assert_eq!(deposit.withdrawn_minor, 500_000);
        let totals = crate::analytics::totals(&conn, "1900-01-01", "9999-12-31").unwrap();
        assert_eq!(totals.income_minor, 0, "снятие с вклада не доход");

        // Два движения за раз — ошибка.
        let mut both = pay("1000", "100");
        both.withdrawal_rubles = "1000".into();
        assert!(add_payment(&conn, deposit.id, &both).is_err());

        // Полное снятие — вклад завершается автоматически.
        let mut all = pay("", "");
        all.withdrawal_rubles = "146333.33".into();
        all.payment_date = "2026-06-01".into();
        let closed = add_payment(&conn, deposit.id, &all).unwrap();
        assert_eq!(closed.remaining_minor, 0);
        assert_eq!(closed.status, "completed");
        assert_eq!(balance(&conn, cash), 133_333, "деньги вернулись на счёт");

        // Удаление снятия возвращает вклад в работу.
        let history = list_payments(&conn, deposit.id).unwrap();
        let withdrawal = history
            .iter()
            .find(|p| p.payment_type == "withdrawal")
            .unwrap();
        delete_payment(&conn, withdrawal.id).unwrap();
        let deposit = get_by_id_public(&conn, deposit.id);
        assert_eq!(deposit.status, "active");
        assert_eq!(deposit.remaining_minor, 14_633_333);
    }

    #[test]
    fn next_payment_uses_last_payment_date() {
        let conn = open_in_memory().unwrap();
        let mut input = input(KIND_BANK_CREDIT, "Кредит", "100000", "10");
        input.payment_day = Some(20);
        let credit = create(&conn, &input).unwrap();
        // Без платежей следующая дата — через месяц после открытия.
        assert_eq!(credit.next_payment_date.as_deref(), Some("2026-02-20"));

        let mut p = pay("10000", "0");
        p.payment_date = "2026-03-07".into();
        add_payment(&conn, credit.id, &p).unwrap();
        let credit = get_by_id_public(&conn, credit.id);
        assert_eq!(credit.next_payment_date.as_deref(), Some("2026-04-20"));
    }

    #[test]
    fn interest_transactions_are_removed_with_payment() {
        let conn = open_in_memory().unwrap();
        let cash = cash_id(&conn);
        let mut input = input(KIND_BANK_CREDIT, "Кредит", "100000", "10");
        input.account_id = Some(cash);
        let credit = create(&conn, &input).unwrap();
        add_payment(&conn, credit.id, &pay("10000", "500")).unwrap();
        let tx_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(tx_count, 1, "проценты создали операцию расхода");

        let history = list_payments(&conn, credit.id).unwrap();
        let payment = history
            .iter()
            .find(|p| p.payment_type == "payment")
            .unwrap();
        delete_payment(&conn, payment.id).unwrap();
        let tx_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(tx_count, 0, "операция процентов удалена вместе с платежом");
        assert_eq!(balance(&conn, cash), 10_000_000);
    }

    #[test]
    fn update_rules_and_opening_row_sync() {
        let conn = open_in_memory().unwrap();
        let mut base_input = input(KIND_DEPOSIT, "Вклад", "100000", "12");
        base_input.account_id = Some(cash_id(&conn));
        let deposit = create(&conn, &base_input).unwrap();

        // Переименование и смена ставки.
        let mut renamed = base_input.clone();
        renamed.name = "Вклад Сбер".into();
        renamed.annual_rate_percent = "17.5".into();
        renamed.principal_rubles = "150000".into();
        let renamed = update(&conn, deposit.id, &renamed).unwrap();
        assert_eq!(renamed.name, "Вклад Сбер");
        assert_eq!(renamed.principal_minor, 15_000_000);
        assert_eq!(
            renamed.remaining_minor, 15_000_000,
            "стартовая строка синхронизирована"
        );

        // Тип записи с историей менять нельзя.
        let mut topup = pay("1000", "0");
        topup.payment_date = "2026-02-01".into();
        add_payment(&conn, deposit.id, &topup).unwrap();
        let mut wrong_kind = base_input.clone();
        wrong_kind.kind = KIND_BANK_CREDIT.into();
        assert!(update(&conn, deposit.id, &wrong_kind).is_err());

        // Тип без истории менять можно.
        let mut fresh = input(KIND_DEPOSIT, "Новый", "50000", "0");
        fresh.account_id = Some(cash_id(&conn));
        let fresh = create(&conn, &fresh).unwrap();
        let mut as_credit = input(KIND_BANK_CREDIT, "Новый", "50000", "0");
        as_credit.account_id = Some(cash_id(&conn));
        let changed = update(&conn, fresh.id, &as_credit).unwrap();
        assert_eq!(changed.kind, KIND_BANK_CREDIT);
    }

    #[test]
    fn validation_rejects_bad_input() {
        let conn = open_in_memory().unwrap();
        assert!(create(&conn, &input(KIND_BANK_CREDIT, "X", "0", "10")).is_err());
        assert!(create(&conn, &input(KIND_BANK_CREDIT, "X", "1000", "101")).is_err());
        assert!(create(&conn, &input(KIND_BANK_CREDIT, "X", "1000", "abc")).is_err());
        let mut bad_kind = input("mortgage", "X", "1000", "10");
        bad_kind.kind = "mortgage".into();
        assert!(create(&conn, &bad_kind).is_err());
        let mut bad_day = input(KIND_BANK_CREDIT, "X", "1000", "10");
        bad_day.payment_day = Some(0);
        assert!(create(&conn, &bad_day).is_err());
        // Платёж без сумм отклоняется.
        let mut credit = input(KIND_BANK_CREDIT, "X", "1000", "10");
        credit.account_id = Some(cash_id(&conn));
        let credit = create(&conn, &credit).unwrap();
        assert!(add_payment(&conn, credit.id, &pay("", "")).is_err());
    }

    #[test]
    fn archive_keeps_history_and_manual_archive_with_balance() {
        let conn = open_in_memory().unwrap();
        let mut input = input(KIND_PERSONAL_DEBT, "Долг", "30000", "0");
        input.account_id = Some(cash_id(&conn));
        let debt = create(&conn, &input).unwrap();
        add_payment(&conn, debt.id, &pay("10000", "0")).unwrap();

        // Ручная архивация активной записи с остатком.
        let archived = set_archived(&conn, debt.id, "2026-04-01").unwrap();
        assert_eq!(archived.status, "archived");
        assert_eq!(archived.remaining_minor, 2_000_000);

        // История доступна и в архиве.
        let history = list_payments(&conn, debt.id).unwrap();
        assert_eq!(history.len(), 2);

        // Список: активные первыми, архивные по дате закрытия.
        let reopened = reopen(&conn, debt.id).unwrap();
        assert_eq!(reopened.status, "active");

        // Завершение вручную с остатком (прощение долга) и повторное открытие.
        let completed = set_completed(&conn, debt.id, "2026-05-01").unwrap();
        assert_eq!(completed.status, "completed");
        assert_eq!(completed.remaining_minor, 2_000_000);
        let back = reopen(&conn, debt.id).unwrap();
        assert_eq!(back.status, "active");
    }

    /// Закрытые и архивные записи уходят с главной (status != active),
    /// но карточка, история платежей и физически связанные операции
    /// процентов остаются нетронутыми.
    #[test]
    fn closed_and_archived_keep_card_payments_and_linked_transactions() {
        let conn = open_in_memory().unwrap();
        let cash = cash_id(&conn);
        let mut credit_input = input(KIND_BANK_CREDIT, "Кредит с процентами", "100000", "10");
        credit_input.account_id = Some(cash);
        let credit = create(&conn, &credit_input).unwrap();
        add_payment(&conn, credit.id, &pay("60000", "500")).unwrap();

        let tx_count = |conn: &Connection| -> i64 {
            conn.query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
                .unwrap()
        };
        assert_eq!(tx_count(&conn), 1, "проценты создали операцию расхода");

        // Полное погашение: запись автоматически завершена.
        let closed = add_payment(&conn, credit.id, &pay("40000", "0")).unwrap();
        assert_eq!(closed.status, "completed");
        assert_eq!(tx_count(&conn), 1, "автозавершение не удаляет операции");

        // История доступна и после завершения: разбивка и остатки целы.
        let history = list_payments(&conn, credit.id).unwrap();
        assert_eq!(history.len(), 3);
        let interest_payment = history.iter().find(|p| p.interest_part_minor > 0).unwrap();
        assert_eq!(interest_payment.principal_part_minor, 6_000_000);
        assert_eq!(interest_payment.interest_part_minor, 50_000);
        assert_eq!(interest_payment.total_minor, 6_050_000);
        assert_eq!(interest_payment.remaining_after_minor, 4_000_000);
        assert_eq!(interest_payment.account_delta_minor, -6_000_000);
        assert_eq!(
            history[0].remaining_after_minor, 0,
            "последний платёж закрыл долг"
        );

        // Ручная архивация: карточка и история остаются, операции целы.
        let archived = set_archived(&conn, credit.id, "2026-04-01").unwrap();
        assert_eq!(archived.status, "archived");
        assert_eq!(list_payments(&conn, credit.id).unwrap().len(), 3);
        assert_eq!(
            tx_count(&conn),
            1,
            "архивация не удаляет связанные операции"
        );

        // В списке запись не активна — главная показывает только active.
        let all = list(&conn).unwrap();
        let listed = all.iter().find(|d| d.id == credit.id).unwrap();
        assert_ne!(listed.status, "active");
        assert!(listed.is_closed);

        // Вклад: полное снятие завершает запись, история остаётся доступной.
        let mut dep_input = input(KIND_DEPOSIT, "Вклад до закрытия", "50000", "0");
        dep_input.account_id = Some(cash);
        let deposit = create(&conn, &dep_input).unwrap();
        let mut withdraw_all = pay("", "");
        withdraw_all.withdrawal_rubles = "50000".into();
        withdraw_all.payment_date = "2026-03-01".into();
        let closed_deposit = add_payment(&conn, deposit.id, &withdraw_all).unwrap();
        assert_eq!(closed_deposit.status, "completed");
        let dep_history = list_payments(&conn, deposit.id).unwrap();
        assert_eq!(dep_history.len(), 2);
        assert_eq!(dep_history[0].payment_type, "withdrawal");
        assert_eq!(dep_history[0].remaining_after_minor, 0);
    }

    /// Разбивка истории вклада: пополнение / проценты / снятие отражают
    /// фактические записанные суммы и бегущий остаток (без выдуманной формулы).
    #[test]
    fn deposit_history_split_matches_recorded_amounts() {
        let conn = open_in_memory().unwrap();
        let cash = cash_id(&conn);
        let mut dep_input = input(KIND_DEPOSIT, "Вклад разбивка", "100000", "16");
        dep_input.account_id = Some(cash);
        let deposit = create(&conn, &dep_input).unwrap();

        let mut topup = pay("50000", "0");
        topup.payment_date = "2026-03-01".into();
        add_payment(&conn, deposit.id, &topup).unwrap();
        let mut interest = pay("", "1333.33");
        interest.payment_date = "2026-04-01".into();
        add_payment(&conn, deposit.id, &interest).unwrap();
        let mut withdrawal = pay("", "");
        withdrawal.withdrawal_rubles = "5000".into();
        withdrawal.payment_date = "2026-05-01".into();
        add_payment(&conn, deposit.id, &withdrawal).unwrap();

        let history = list_payments(&conn, deposit.id).unwrap();
        assert_eq!(history.len(), 4);
        // Свежие первыми: снятие, проценты, пополнение, открытие.
        let w = &history[0];
        assert_eq!(w.payment_type, "withdrawal");
        assert_eq!(w.withdrawal_part_minor, 500_000);
        assert_eq!(w.total_minor, 500_000);
        assert_eq!(w.remaining_after_minor, 14_633_333);
        assert_eq!(w.account_delta_minor, 500_000);
        let i = &history[1];
        assert_eq!(i.payment_type, "interest");
        assert_eq!(i.interest_part_minor, 133_333);
        assert_eq!(i.total_minor, 133_333);
        assert_eq!(i.remaining_after_minor, 15_133_333);
        assert_eq!(i.account_delta_minor, 0, "проценты не двигают счёт");
        let t = &history[2];
        assert_eq!(t.payment_type, "topup");
        assert_eq!(t.principal_part_minor, 5_000_000);
        assert_eq!(t.total_minor, 5_000_000);
        assert_eq!(t.remaining_after_minor, 15_000_000);
        assert_eq!(t.account_delta_minor, -5_000_000);
        let opening = &history[3];
        assert_eq!(opening.payment_type, "topup");
        assert_eq!(opening.remaining_after_minor, 10_000_000);
    }

    #[test]
    fn payment_without_account_stays_ledger_only() {
        let conn = open_in_memory().unwrap();
        // Запись без счёта: платежи живут только в истории записи.
        let credit = create(&conn, &input(KIND_BANK_CREDIT, "Без счёта", "50000", "0")).unwrap();
        let updated = add_payment(&conn, credit.id, &pay("5000", "0")).unwrap();
        assert_eq!(updated.remaining_minor, 4_500_000);
        let tx_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(tx_count, 0);
        let accounts = crate::accounts::list(&conn, false).unwrap();
        assert!(accounts.iter().all(|a| a.balance_minor == 0));
    }
}
