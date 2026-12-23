// Смоук v5: база версии 4 (Moneta 1.4.4) обновляется до v5 без потери
// данных; четыре типа записей, статусы и архив работают поверх
// обновлённой базы, балансы счетов сходятся без двойного учёта.
use moneta_core::accounts;
use moneta_core::debts::{
    self, DebtInput, DebtPaymentInput, KIND_BANK_CREDIT, KIND_DEPOSIT, KIND_PERSONAL_DEBT,
    KIND_RECEIVABLE,
};
use moneta_core::migrations;
use moneta_core::transactions::{self, TransactionInput};

fn debt_input(kind: &str, name: &str, principal: &str, account: Option<i64>) -> DebtInput {
    DebtInput {
        kind: kind.into(),
        name: name.into(),
        person: "".into(),
        principal_rubles: principal.into(),
        annual_rate_percent: "0".into(),
        start_date: "2026-06-01".into(),
        payment_day: None,
        payment_rubles: None,
        note: "".into(),
        icon: "".into(),
        color: "".into(),
        account_id: account,
    }
}

fn pay(date: &str, principal: &str, interest: &str) -> DebtPaymentInput {
    DebtPaymentInput {
        payment_date: date.into(),
        principal_rubles: principal.into(),
        interest_rubles: interest.into(),
        withdrawal_rubles: "".into(),
        account_id: None,
        note: "".into(),
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("upgrade-v4.db");

    // База версии 4 с долгами: открытый кредит и закрытый вклад.
    {
        let conn = rusqlite::Connection::open(&path)?;
        migrations::migrate_v1(&conn)?;
        migrations::migrate_v2(&conn)?;
        migrations::migrate_v3(&conn)?;
        migrations::migrate_v4(&conn)?;
        conn.execute_batch("PRAGMA user_version = 4;")?;
        conn.execute_batch(
            r#"
            INSERT INTO debts (kind, name, principal_minor, annual_rate_bp, start_date, is_closed)
            VALUES ('credit', 'Автокредит', 80000000, 1490, '2026-06-01', 0),
                   ('deposit', 'Вклад Плюс', 10000000, 1600, '2026-01-01', 1);
            INSERT INTO debt_payments (debt_id, payment_date, principal_part_minor, interest_part_minor)
            VALUES ((SELECT id FROM debts WHERE name='Автокредит'), '2026-07-01', 2000000, 500000),
                   ((SELECT id FROM debts WHERE name='Вклад Плюс'), '2026-02-01', 1000000, 130000);
            "#,
        )?;
    }

    // Обновление до v5: резервная копия создана, история не тронута.
    let conn = migrations::open_and_migrate(&path)?;
    let version: i64 = conn.query_row("PRAGMA user_version;", [], |r| r.get(0))?;
    println!("Схема после обновления: v{version}");
    // Схема растёт вместе с приложением: пример проверяет, что база v4
    // доезжает до текущей версии без потери данных.
    assert_eq!(version, migrations::SCHEMA_VERSION as i64);
    let backups = std::fs::read_dir(dir.path())?
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().contains(".backup-v4-"))
        .count();
    println!("Резервных копий перед обновлением: {backups}");
    assert_eq!(backups, 1);

    // Конвертация: кредит → bank_credit/active, закрытый вклад → архив.
    let all = debts::list(&conn)?;
    let credit = all.iter().find(|d| d.name == "Автокредит").unwrap();
    let deposit = all.iter().find(|d| d.name == "Вклад Плюс").unwrap();
    assert_eq!(credit.kind, KIND_BANK_CREDIT);
    assert_eq!(credit.status, "active");
    assert_eq!(credit.remaining_minor, 78_000_000);
    assert_eq!(deposit.kind, KIND_DEPOSIT);
    assert_eq!(deposit.status, "archived");
    // Вклад: 10 000 000 + пополнения (1 000 000) + проценты (130 000) − 0.
    assert_eq!(deposit.remaining_minor, 11_130_000);
    let history = debts::list_payments(&conn, deposit.id)?;
    assert_eq!(history.len(), 2, "старый платёж и стартовая строка");
    println!("Обновление v4→v5: кредит активен, закрытый вклад в архиве, история сохранена");

    // Счёт «Наличные»: получение кредита и гашение с процентами.
    let cash = accounts::default_account_id(&conn)?;
    let mut with_account = debt_input(KIND_PERSONAL_DEBT, "Долг Сергею", "20000", Some(cash));
    with_account.person = "Сергей".into();
    let owed = debts::create(&conn, &with_account)?;
    let bal_after_borrow = accounts::list(&conn, false)?
        .into_iter()
        .find(|a| a.id == cash)
        .unwrap()
        .balance_minor;
    println!("Баланс «Наличные» после получения долга 20 000 ₽: {bal_after_borrow}");
    assert_eq!(
        bal_after_borrow, 2_000_000,
        "получение долга — приход, не доход"
    );
    let totals = moneta_core::analytics::totals(&conn, "1900-01-01", "9999-12-31")?;
    assert_eq!(totals.income_minor, 0);

    debts::add_payment(&conn, owed.id, &pay("2026-07-01", "20000", "0"))?;
    let owed = debts::list(&conn)?
        .into_iter()
        .find(|d| d.id == owed.id)
        .unwrap();
    assert_eq!(
        owed.status, "completed",
        "долг возвращён — запись завершена"
    );
    let totals = moneta_core::analytics::totals(&conn, "1900-01-01", "9999-12-31")?;
    assert_eq!(totals.expense_minor, 0, "возврат долга — не расход");
    println!("«Я должен»: получено → возвращено, запись завершена автоматически");

    // «Мне должны»: выдача уменьшает баланс, возврат возвращает.
    let mut lent = debt_input(KIND_RECEIVABLE, "Займ Анне", "15000", Some(cash));
    lent.person = "Анна".into();
    let loan = debts::create(&conn, &lent)?;
    let bal = accounts::list(&conn, false)?
        .into_iter()
        .find(|a| a.id == cash)
        .unwrap()
        .balance_minor;
    assert_eq!(bal, -1_500_000, "выдача займа — не расход, но деньги ушли");
    let mut returned = pay("2026-08-01", "15000", "300");
    returned.payment_date = "2026-08-01".into();
    debts::add_payment(&conn, loan.id, &returned)?;
    let bal = accounts::list(&conn, false)?
        .into_iter()
        .find(|a| a.id == cash)
        .unwrap()
        .balance_minor;
    assert_eq!(bal, 30_000, "вернулись 15 000 тело + 300 проценты");
    let totals = moneta_core::analytics::totals(&conn, "1900-01-01", "9999-12-31")?;
    assert_eq!(totals.income_minor, 30_000, "проценты по займу — доход");
    println!("«Мне должны»: выдано → возвращено с процентами, аналитика точна");

    // Банковский кредит: проценты — расход-операция, тело — нет.
    let mut credit_input = debt_input(KIND_BANK_CREDIT, "Кредит банка", "100000", Some(cash));
    credit_input.annual_rate_percent = "14.9".into();
    credit_input.payment_day = Some(10);
    credit_input.payment_rubles = Some("12000".into());
    let bank = debts::create(&conn, &credit_input)?;
    debts::add_payment(&conn, bank.id, &pay("2026-07-10", "8000", "4000"))?;
    let totals = moneta_core::analytics::totals(&conn, "1900-01-01", "9999-12-31")?;
    assert_eq!(
        totals.expense_minor, 400_000,
        "проценты по кредиту — расход"
    );
    let bal = accounts::list(&conn, false)?
        .into_iter()
        .find(|a| a.id == cash)
        .unwrap()
        .balance_minor;
    assert_eq!(bal, 30_000 + 10_000_000 - 800_000 - 400_000);
    println!("Банковский кредит: платёж 12 000 ₽ = 8 000 тело + 4 000 проценты (расход)");

    // Вклад с привязанным счётом: пополнение и снятие двигают счёт,
    // проценты капитализируются внутри вклада.
    let mut dep_input = debt_input(KIND_DEPOSIT, "Копилка", "50000", Some(cash));
    dep_input.annual_rate_percent = "16".into();
    let dep = debts::create(&conn, &dep_input)?;
    let mut interest = pay("", "", "");
    interest.interest_rubles = "666.66".into();
    interest.payment_date = "2026-07-15".into();
    debts::add_payment(&conn, dep.id, &interest)?;
    let mut withdrawal = pay("", "", "");
    withdrawal.withdrawal_rubles = "20000".into();
    withdrawal.payment_date = "2026-08-15".into();
    debts::add_payment(&conn, dep.id, &withdrawal)?;
    let dep = debts::list(&conn)?
        .into_iter()
        .find(|d| d.id == dep.id)
        .unwrap();
    assert_eq!(dep.remaining_minor, 5_000_000 + 66_666 - 2_000_000);
    assert_eq!(dep.status, "active", "вклад с остатком не завершается");
    println!(
        "Вклад: остаток {} ₽ с процентами, снятие учтено",
        dep.remaining_rubles
    );

    // Архив: ручная архивация записи с остатком и восстановление.
    let archived = debts::set_archived(&conn, dep.id, "2026-09-01")?;
    assert_eq!(archived.status, "archived");
    let active_count = debts::list(&conn)?
        .iter()
        .filter(|d| d.status == "active")
        .count();
    let archived_count = debts::list(&conn)?
        .iter()
        .filter(|d| d.status == "archived")
        .count();
    println!("Активных записей: {active_count}, в архиве: {archived_count}");
    let restored = debts::reopen(&conn, dep.id)?;
    assert_eq!(restored.status, "active");

    // Операция поверх обновлённой базы работает как раньше.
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
            date: "2026-09-01".into(),
            note: "Пятёрочка".into(),
            account_id: None,
        },
    )?;
    println!("Операция создана: {} ₽ ({})", tx.amount_rubles, tx.note);

    println!("SMOKE OK");
    Ok(())
}
