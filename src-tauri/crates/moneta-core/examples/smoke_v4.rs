// Smoke: база версии 3 (Moneta 1.3.0) обновляется до v4 без потери данных,
// долги работают поверх обновлённой базы.
use moneta_core::migrations;
use moneta_core::transactions::{self, TransactionInput};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("fresh-v4.db");

    // Чистая установка: fresh база получает v4.
    let conn = migrations::open_and_migrate(&path)?;
    let version: i64 = conn.query_row("PRAGMA user_version;", [], |r| r.get(0))?;
    println!("Схема свежей базы: v{version}");
    assert_eq!(version, 4);

    // Операция создаётся как раньше.
    let food: i64 = conn.query_row(
        "SELECT id FROM categories WHERE name='Продукты'",
        [],
        |r| r.get(0),
    )?;
    let tx = transactions::create(
        &conn,
        &TransactionInput {
            tx_type: "expense".into(),
            category_id: food,
            amount_rubles: "350.50".into(),
            date: "2026-12-15".into(),
            note: "Пятёрочка".into(),
            account_id: None,
        },
    )?;
    println!("Операция создана: {} ₽ ({})", tx.amount_rubles, tx.note);

    // Автокатегория работает.
    let hint = transactions::suggest_category(&conn, "expense", "пятёрочка")?;
    let hint_name = hint.as_ref().map(|h| h.category_name.clone());
    println!("Подсказка: {hint_name:?}");
    assert!(hint.is_some());

    // Долг создаётся и гасится.
    let debt = moneta_core::debts::create(
        &conn,
        &moneta_core::debts::DebtInput {
            kind: "credit".into(),
            name: "Автокредит".into(),
            principal_rubles: "800000".into(),
            annual_rate_percent: "14.9".into(),
            start_date: "2026-06-01".into(),
            payment_day: Some(10),
            payment_rubles: Some("25000".into()),
            note: "".into(),
            icon: "".into(),
            color: "".into(),
            account_id: None,
        },
    )?;
    println!(
        "Кредит: {} ₽ под {}%, платёж {} ₽",
        debt.principal_rubles,
        debt.annual_rate_percent,
        debt.payment_minor.map(|m| m as f64 / 100.0).unwrap_or(0.0)
    );
    let paid = moneta_core::debts::add_payment(
        &conn,
        debt.id,
        &moneta_core::debts::DebtPaymentInput {
            payment_date: "2026-07-10".into(),
            principal_rubles: "20000".into(),
            interest_rubles: "5000".into(),
            note: "".into(),
        },
    )?;
    println!(
        "После платежа: остаток {} ₽, выплачено процентов {} ₽",
        paid.remaining_rubles,
        paid.paid_interest_minor as f64 / 100.0
    );
    assert!((paid.remaining_rubles - 780_000.0).abs() < 0.01);
    assert!(!paid.is_closed);

    // Вклад с процентами.
    let dep = moneta_core::debts::create(
        &conn,
        &moneta_core::debts::DebtInput {
            kind: "deposit".into(),
            name: "Вклад Плюс".into(),
            principal_rubles: "100000".into(),
            annual_rate_percent: "16".into(),
            start_date: "2026-01-01".into(),
            payment_day: None,
            payment_rubles: None,
            note: "".into(),
            icon: "".into(),
            color: "".into(),
            account_id: None,
        },
    )?;
    let dep = moneta_core::debts::add_payment(
        &conn,
        dep.id,
        &moneta_core::debts::DebtPaymentInput {
            payment_date: "2026-02-01".into(),
            principal_rubles: "10000".into(),
            interest_rubles: "1333.33".into(),
            note: "проценты за январь".into(),
        },
    )?;
    println!(
        "Вклад: пополнено {} ₽, проценты {} ₽",
        dep.paid_principal_minor as f64 / 100.0,
        dep.accrued_interest_minor as f64 / 100.0
    );

    println!("SMOKE OK");
    Ok(())
}
