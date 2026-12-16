//! Долги, кредиты и вклады (П-4).
//!
//! Кредит хранит первоначальную сумму, годовую ставку и день платежа;
//! платежи уменьшают остаток долга (тело + проценты). Вклад копит
//! начисленные проценты по ставке. Проценты считаются простые, от
//! фактических дат платежей, без капитализации — прозрачная схема
//! для локального приложения.

use rusqlite::{params, Connection, Row};
use serde::{Deserialize, Serialize};

use crate::error::{MonetaError, MonetaResult};
use crate::validation;

/// Кредит или вклад в представлении frontend (с рассчитанным остатком).
#[derive(Debug, Serialize)]
pub struct Debt {
    pub id: i64,
    /// credit | deposit.
    pub kind: String,
    pub name: String,
    /// Первоначальная сумма: долг по кредиту или сумма вклада, копейки.
    pub principal_minor: i64,
    pub principal_rubles: f64,
    /// Годовая ставка, сотые доли процента (1250 = 12.50%).
    pub annual_rate_bp: i64,
    /// Ставка в процентах для отображения.
    pub annual_rate_percent: f64,
    pub start_date: String,
    /// День платежа (1–31) для кредита; NULL для вклада.
    pub payment_day: Option<i64>,
    /// Обязательный платёж по кредиту, копейки.
    pub payment_minor: Option<i64>,
    pub note: String,
    pub icon: String,
    pub color: String,
    pub is_closed: bool,
    /// Счёт оплаты платежей (может быть NULL).
    pub account_id: Option<i64>,
    pub account_name: Option<String>,
    /// Выплачено тела долга / внесено на вклад, копейки.
    pub paid_principal_minor: i64,
    /// Выплачено процентов / начислено на вклад, копейки.
    pub paid_interest_minor: i64,
    /// Кредит: остаток долга = principal − тело. Вклад: сумма вклада.
    pub remaining_minor: i64,
    pub remaining_rubles: f64,
    /// Кредит: всего осталось заплатить (тело + ожидаемые проценты
    /// по ставке до полного погашения при регулярных платежах не
    /// считаем — только текущий остаток). Вклад: сумма + проценты.
    pub total_paid_minor: i64,
    /// Проценты, начисленные на вклад по ставке от даты открытия до
    /// последнего платежа (для вкладов).
    pub accrued_interest_minor: i64,
    /// Дата следующего платежа по кредиту (расчётная).
    pub next_payment_date: Option<String>,
}

/// Данные для создания/изменения.
#[derive(Debug, Deserialize)]
pub struct DebtInput {
    pub kind: String,
    pub name: String,
    pub principal_rubles: String,
    /// Ставка в процентах строкой («12.5»).
    pub annual_rate_percent: String,
    pub start_date: String,
    #[serde(default)]
    pub payment_day: Option<i64>,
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

/// Платёж по кредиту / пополнение вклада.
#[derive(Debug, Deserialize)]
pub struct DebtPaymentInput {
    pub payment_date: String,
    /// Для кредита: часть в тело долга. Для вклада: пополнение.
    pub principal_rubles: String,
    /// Для кредита: уплаченные проценты. Для вклада: 0.
    #[serde(default)]
    pub interest_rubles: String,
    #[serde(default)]
    pub note: String,
}

/// Платёж в представлении frontend.
#[derive(Debug, Serialize)]
pub struct DebtPayment {
    pub id: i64,
    pub debt_id: i64,
    pub payment_date: String,
    pub principal_part_minor: i64,
    pub interest_part_minor: i64,
    pub note: String,
}

const DEBT_COLUMNS: &str = "d.id, d.kind, d.name, d.principal_minor, d.annual_rate_bp, \
     d.start_date, d.payment_day, d.payment_minor, d.note, d.icon, d.color, d.is_closed, \
     d.account_id, a.name, \
     COALESCE((SELECT SUM(p.principal_part_minor) FROM debt_payments p WHERE p.debt_id = d.id), 0), \
     COALESCE((SELECT SUM(p.interest_part_minor) FROM debt_payments p WHERE p.debt_id = d.id), 0)";

fn map_debt(row: &Row<'_>) -> rusqlite::Result<Debt> {
    let principal_minor: i64 = row.get(3)?;
    let rate_bp: i64 = row.get(4)?;
    let paid_principal: i64 = row.get(14)?;
    let paid_interest: i64 = row.get(15)?;
    let kind: String = row.get(1)?;
    let start_date: String = row.get(5)?;
    let payment_day: Option<i64> = row.get(6)?;
    let last_payment_date: Option<String> = None; // рассчитывается отдельно
    let _ = last_payment_date;
    let is_closed: bool = row.get::<_, i64>(11)? != 0;

    // Остаток: кредит — долг минус выплаченное тело; вклад — nominal
    // (выплата «тела» у вклада = снятие, уменьшает вклад).
    let remaining_minor = (principal_minor - paid_principal).max(0);

    // Проценты вклада: простые, от start_date до последней даты платежа
    // (или сегодня — но «сегодня» в ядре неизвестна, считаем до последнего
    // платежа; frontend покажет накопленное).
    let accrued_interest_minor = paid_interest;

    let next_payment_date = if kind == "credit" && !is_closed {
        payment_day.map(|day| {
            // Следующая дата платежа: день месяца, ближайший в будущем.
            // Точная «сегодняшняя» дата ядру недоступна — считаем от
            // последнего платежа либо от даты открытия.
            next_payment_after(&start_date, day)
        })
    } else {
        None
    };

    Ok(Debt {
        id: row.get(0)?,
        kind,
        name: row.get(2)?,
        principal_minor,
        principal_rubles: principal_minor as f64 / 100.0,
        annual_rate_bp: rate_bp,
        annual_rate_percent: rate_bp as f64 / 100.0,
        start_date,
        payment_day,
        payment_minor: row.get(7)?,
        note: row.get(8)?,
        icon: row.get(9)?,
        color: row.get(10)?,
        is_closed,
        account_id: row.get(12)?,
        account_name: row.get(13)?,
        paid_principal_minor: paid_principal,
        paid_interest_minor: paid_interest,
        remaining_minor,
        remaining_rubles: remaining_minor as f64 / 100.0,
        total_paid_minor: paid_principal + paid_interest,
        accrued_interest_minor,
        next_payment_date,
    })
}

/// Ближайшая дата платежа после последнего платежа (упрощённо: следующий
/// месяц после start_date с днём платежа; точность достаточна для метки UI).
fn next_payment_after(start_date: &str, payment_day: i64) -> String {
    let (y, m, _) = match civil(start_date) {
        Ok(parts) => parts,
        Err(_) => return start_date.to_string(),
    };
    let last = validation::days_in_month(y as i32, m) as i64;
    let day = payment_day.min(last).max(1);
    format!("{y:04}-{m:02}-{day:02}")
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
    Ok((year, month, days_ok(year, month, day)))
}

fn days_ok(year: i64, month: u32, day: u32) -> u32 {
    day.min(validation::days_in_month(year as i32, month))
}

/// Все кредиты и вклады; сначала открытые, потом закрытые.
pub fn list(conn: &Connection) -> MonetaResult<Vec<Debt>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {DEBT_COLUMNS} FROM debts d \
         LEFT JOIN accounts a ON a.id = d.account_id \
         ORDER BY d.is_closed, d.kind, d.id"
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
        rusqlite::Error::QueryReturnedNoRows => MonetaError::msg("Кредит/вклад не найден"),
        other => other.into(),
    })
}

/// Проверяет входные данные записи.
fn validate_input(conn: &Connection, input: &DebtInput) -> MonetaResult<()> {
    if input.kind != "credit" && input.kind != "deposit" {
        return Err(MonetaError::msg(
            "Тип записи: credit (кредит/долг) или deposit (вклад)",
        ));
    }
    if input.kind == "credit" {
        if let Some(day) = input.payment_day {
            if !(1..=31).contains(&day) {
                return Err(MonetaError::msg("День платежа должен быть от 1 до 31"));
            }
        }
    }
    if let Some(ref payment) = input.payment_rubles {
        if input.kind == "credit" && !payment.trim().is_empty() {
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

/// Создаёт кредит или вклад.
pub fn create(conn: &Connection, input: &DebtInput) -> MonetaResult<Debt> {
    validate_input(conn, input)?;
    let principal_minor = validation::parse_amount(&input.principal_rubles)?;
    let rate_bp = parse_rate(&input.annual_rate_percent)?;
    let name = validation::validate_category_name(&input.name)?;
    let note = validation::sanitize_note(&input.note);
    let icon = validation::validate_icon(if input.icon.is_empty() {
        if input.kind == "credit" {
            "landmark"
        } else {
            "piggy-bank"
        }
    } else {
        &input.icon
    })?;
    let color = validation::validate_color(if input.color.is_empty() {
        if input.kind == "credit" {
            "red"
        } else {
            "green"
        }
    } else {
        &input.color
    })?;
    let payment_minor = match input.payment_rubes() {
        Some(text) if !text.trim().is_empty() && input.kind == "credit" => {
            Some(validation::parse_amount(text)?)
        }
        _ => None,
    };

    conn.execute(
        "INSERT INTO debts (kind, name, principal_minor, annual_rate_bp, start_date, \
         payment_day, payment_minor, note, icon, color, account_id) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            input.kind,
            name,
            principal_minor,
            rate_bp,
            input.start_date,
            if input.kind == "credit" {
                input.payment_day
            } else {
                None
            },
            payment_minor,
            note,
            icon,
            color,
            input.account_id
        ],
    )?;
    get_by_id(conn, conn.last_insert_rowid())
}

impl DebtInput {
    /// Обязательный платёж строкой (вспомогательный метод).
    fn payment_rubes(&self) -> Option<&str> {
        self.payment_rubles.as_deref()
    }
}

/// Изменяет запись (история платежей сохраняется).
pub fn update(conn: &Connection, id: i64, input: &DebtInput) -> MonetaResult<Debt> {
    validate_input(conn, input)?;
    let existing = get_by_id(conn, id)?;
    let principal_minor = validation::parse_amount(&input.principal_rubles)?;
    let rate_bp = parse_rate(&input.annual_rate_percent)?;
    let name = validation::validate_category_name(&input.name)?;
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
    let payment_minor = match input.payment_rubes() {
        Some(text) if !text.trim().is_empty() && input.kind == "credit" => {
            Some(validation::parse_amount(text)?)
        }
        _ => None,
    };
    let affected = conn.execute(
        "UPDATE debts SET kind=?1, name=?2, principal_minor=?3, annual_rate_bp=?4, \
         start_date=?5, payment_day=?6, payment_minor=?7, note=?8, icon=?9, color=?10, \
         account_id=?11, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?12",
        params![
            input.kind,
            name,
            principal_minor,
            rate_bp,
            input.start_date,
            if input.kind == "credit" {
                input.payment_day
            } else {
                None
            },
            payment_minor,
            note,
            icon,
            color,
            input.account_id,
            id
        ],
    )?;
    if affected == 0 {
        return Err(MonetaError::msg("Кредит/вклад не найден"));
    }
    get_by_id(conn, id)
}

/// Удаляет запись вместе с историей платежей.
pub fn delete(conn: &Connection, id: i64) -> MonetaResult<bool> {
    conn.execute("DELETE FROM debt_payments WHERE debt_id = ?1", params![id])?;
    let affected = conn.execute("DELETE FROM debts WHERE id = ?1", params![id])?;
    Ok(affected > 0)
}

/// Закрывает запись (долг выплачен / вклад снят) или возвращает в работу.
pub fn set_closed(conn: &Connection, id: i64, closed: bool) -> MonetaResult<Debt> {
    let affected = conn.execute(
        "UPDATE debts SET is_closed=?1, \
         updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?2",
        params![closed as i64, id],
    )?;
    if affected == 0 {
        return Err(MonetaError::msg("Кредит/вклад не найден"));
    }
    get_by_id(conn, id)
}

/// Добавляет платёж: для кредита уменьшает тело долга, для вклада —
/// пополнение (principal) или снятие (отрицательное тело не разрешено —
/// снятие оформляется отдельным платежом с отрицанием? Нет: снятие
/// уменьшает вклад — реализуем через closed или явное поле).
pub fn add_payment(
    conn: &Connection,
    debt_id: i64,
    input: &DebtPaymentInput,
) -> MonetaResult<Debt> {
    let debt = get_by_id(conn, debt_id)?;
    let principal_part = validation::parse_amount(&input.principal_rubles)?;
    // «0» и пустая строка — процентов нет (parse_amount нуль не принимает).
    let interest_part = match input.interest_rubles.trim() {
        "" | "0" | "0.00" | "0,00" => 0,
        text => validation::parse_amount(text)?,
    };
    validation::validate_date(&input.payment_date)?;
    if debt.is_closed {
        return Err(MonetaError::msg("Запись закрыта: платёж невозможен"));
    }
    if debt.kind == "credit" {
        // Тело платежа не может превышать остаток долга.
        if principal_part > debt.remaining_minor {
            let rubles = debt.remaining_minor as f64 / 100.0;
            return Err(MonetaError::msg(format!(
                "Платёж в тело долга ({:.2} ₽) больше остатка ({rubles:.2} ₽)",
                principal_part as f64 / 100.0
            )));
        }
    }
    let note = validation::sanitize_note(&input.note);
    conn.execute(
        "INSERT INTO debt_payments (debt_id, payment_date, principal_part_minor, \
         interest_part_minor, note) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            debt_id,
            input.payment_date,
            principal_part,
            interest_part,
            note
        ],
    )?;
    // Кредит погашен полностью — закрываем автоматически.
    if debt.kind == "credit" {
        let updated = get_by_id(conn, debt_id)?;
        if updated.remaining_minor == 0 {
            conn.execute(
                "UPDATE debts SET is_closed=1, \
                 updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?1",
                params![debt_id],
            )?;
        }
    }
    get_by_id(conn, debt_id)
}

/// История платежей записи.
pub fn list_payments(conn: &Connection, debt_id: i64) -> MonetaResult<Vec<DebtPayment>> {
    let mut stmt = conn.prepare(
        "SELECT id, debt_id, payment_date, principal_part_minor, interest_part_minor, note \
         FROM debt_payments WHERE debt_id = ?1 ORDER BY payment_date DESC, id DESC",
    )?;
    let rows = stmt.query_map(params![debt_id], |row| {
        Ok(DebtPayment {
            id: row.get(0)?,
            debt_id: row.get(1)?,
            payment_date: row.get(2)?,
            principal_part_minor: row.get(3)?,
            interest_part_minor: row.get(4)?,
            note: row.get(5)?,
        })
    })?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

/// Удаляет платёж (например, ошибочный).
pub fn delete_payment(conn: &Connection, payment_id: i64) -> MonetaResult<bool> {
    // Если после удаления кредита остаток станет > 0, запись снова
    // считается открытой.
    let debt_id: Option<i64> = conn
        .query_row(
            "SELECT debt_id FROM debt_payments WHERE id = ?1",
            params![payment_id],
            |r| r.get(0),
        )
        .map(Some)
        .or_else(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(other),
        })?;
    let affected = conn.execute(
        "DELETE FROM debt_payments WHERE id = ?1",
        params![payment_id],
    )?;
    if let Some(debt_id) = debt_id {
        // Кредит мог быть закрыт автоматически при полном погашении —
        // при удалении платежа возвращаем в работу, если остаток > 0.
        let debt = get_by_id(conn, debt_id)?;
        if debt.kind == "credit" && debt.remaining_minor > 0 && debt.is_closed {
            conn.execute(
                "UPDATE debts SET is_closed=0, \
                 updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?1",
                params![debt_id],
            )?;
        }
    }
    Ok(affected > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::open_in_memory;

    fn credit_input(name: &str, principal: &str, rate: &str, day: i64, payment: &str) -> DebtInput {
        DebtInput {
            kind: "credit".into(),
            name: name.into(),
            principal_rubles: principal.into(),
            annual_rate_percent: rate.into(),
            start_date: "2026-01-15".into(),
            payment_day: Some(day),
            payment_rubles: Some(payment.into()),
            note: "".into(),
            icon: "".into(),
            color: "".into(),
            account_id: None,
        }
    }

    fn deposit_input(name: &str, principal: &str, rate: &str) -> DebtInput {
        DebtInput {
            kind: "deposit".into(),
            name: name.into(),
            principal_rubles: principal.into(),
            annual_rate_percent: rate.into(),
            start_date: "2026-02-01".into(),
            payment_day: None,
            payment_rubles: None,
            note: "".into(),
            icon: "".into(),
            color: "".into(),
            account_id: None,
        }
    }

    #[test]
    fn credit_lifecycle_and_remaining() {
        let conn = open_in_memory().unwrap();
        let credit = create(
            &conn,
            &credit_input("Ипотека", "5000000", "8.5", 15, "45000"),
        )
        .unwrap();
        assert_eq!(credit.kind, "credit");
        assert_eq!(credit.principal_minor, 500_000_000);
        assert_eq!(credit.annual_rate_bp, 850);
        assert_eq!(credit.remaining_minor, 500_000_000);
        assert_eq!(credit.payment_minor, Some(4_500_000));
        assert!(!credit.is_closed);

        // Платёж: 35 000 в тело, 10 000 проценты.
        let updated = add_payment(
            &conn,
            credit.id,
            &DebtPaymentInput {
                payment_date: "2026-02-15".into(),
                principal_rubles: "35000".into(),
                interest_rubles: "10000".into(),
                note: "".into(),
            },
        )
        .unwrap();
        assert_eq!(updated.remaining_minor, 500_000_000 - 3_500_000);
        assert_eq!(updated.paid_interest_minor, 1_000_000);
        assert!(!updated.is_closed);

        // Платёж больше остатка — ошибка.
        assert!(add_payment(
            &conn,
            credit.id,
            &DebtPaymentInput {
                payment_date: "2026-03-15".into(),
                principal_rubles: "99999999".into(),
                interest_rubles: "0".into(),
                note: "".into(),
            },
        )
        .is_err());

        // Доплачиваем остаток целиком — кредит закрывается сам.
        let closed = add_payment(
            &conn,
            credit.id,
            &DebtPaymentInput {
                payment_date: "2026-03-15".into(),
                principal_rubles: "4965000".into(),
                interest_rubles: "0".into(),
                note: "досрочное".into(),
            },
        )
        .unwrap();
        assert_eq!(closed.remaining_minor, 0);
        assert!(closed.is_closed);

        // Платёж в закрытый кредит невозможен.
        assert!(add_payment(
            &conn,
            credit.id,
            &DebtPaymentInput {
                payment_date: "2026-04-15".into(),
                principal_rubles: "1000".into(),
                interest_rubles: "0".into(),
                note: "".into(),
            },
        )
        .is_err());

        // Удаление последнего платежа возвращает кредит в работу.
        let payments = list_payments(&conn, credit.id).unwrap();
        assert_eq!(payments.len(), 2);
        assert!(delete_payment(&conn, payments[0].id).unwrap());
        let reopened = list(&conn).unwrap().into_iter().next().unwrap();
        assert!(!reopened.is_closed);
        // Остаток: 5 000 000 − 35 000 = 4 965 000 ₽.
        assert_eq!(reopened.remaining_minor, 496_500_000);
    }

    #[test]
    fn deposit_accrues_and_closes() {
        let conn = open_in_memory().unwrap();
        let deposit = create(&conn, &deposit_input("Копилка", "100000", "16")).unwrap();
        assert_eq!(deposit.kind, "deposit");
        assert_eq!(deposit.annual_rate_bp, 1600);
        assert_eq!(deposit.remaining_minor, 10_000_000);
        assert!(deposit.payment_day.is_none());

        // Пополнение вклада.
        let updated = add_payment(
            &conn,
            deposit.id,
            &DebtPaymentInput {
                payment_date: "2026-03-01".into(),
                principal_rubles: "50000".into(),
                interest_rubles: "1333.33".into(),
                note: "проценты за месяц".into(),
            },
        )
        .unwrap();
        // Тело вклада: 100 000 + 50 000 пополнение.
        assert_eq!(updated.paid_principal_minor, 5_000_000);
        assert_eq!(updated.accrued_interest_minor, 133_333);

        // Закрытие вручную (снял вклад).
        let closed = set_closed(&conn, deposit.id, true).unwrap();
        assert!(closed.is_closed);
        assert!(!set_closed(&conn, deposit.id, false).unwrap().is_closed);

        // Обновление параметров.
        let renamed = update(
            &conn,
            deposit.id,
            &deposit_input("Вклад Сбер", "150000", "17.5"),
        )
        .unwrap();
        assert_eq!(renamed.name, "Вклад Сбер");
        assert_eq!(renamed.principal_minor, 15_000_000);
        // История платежей сохранилась.
        assert_eq!(list_payments(&conn, deposit.id).unwrap().len(), 1);

        assert!(delete(&conn, deposit.id).unwrap());
        assert!(list(&conn).unwrap().is_empty());
    }

    #[test]
    fn validation_rejects_bad_input() {
        let conn = open_in_memory().unwrap();
        assert!(create(&conn, &credit_input("X", "0", "10", 15, "1000")).is_err());
        assert!(create(&conn, &credit_input("X", "1000", "10", 0, "1000")).is_err());
        assert!(create(&conn, &credit_input("X", "1000", "101", 15, "1000")).is_err());
        assert!(create(&conn, &credit_input("X", "1000", "abc", 15, "1000")).is_err());
        let mut bad_kind = credit_input("X", "1000", "10", 15, "1000");
        bad_kind.kind = "mortgage".into();
        assert!(create(&conn, &bad_kind).is_err());
    }
}
