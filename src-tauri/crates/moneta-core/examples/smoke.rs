//! Смоук-драйвер: имитирует вызовы Tauri-команд один-к-одному, прогоняя
//! ключевые пользовательские сценарии на реальной файловой базе.
//!
//! Запуск: cargo run -p moneta-core --example smoke

use moneta_core::analytics::{self, Grouping};
use moneta_core::budget;
use moneta_core::categories::{self, CategoryInput};
use moneta_core::csv_io;
use moneta_core::migrations::open_and_migrate;
use moneta_core::settings::{self, AppSettings};
use moneta_core::transactions::{self, TransactionFilter, TransactionInput};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let db_path = dir.path().join("smoke.db");
    let conn = open_and_migrate(&db_path)?;

    let steps = [
        "первый запуск (схема и категории)",
        "добавление дохода",
        "добавление расходов",
        "редактирование операции",
        "фильтры и поиск",
        "аналитика месяца",
        "бюджет и лимиты",
        "настройки",
        "экспорт CSV",
        "импорт CSV (проверка и применение)",
        "резервная копия и восстановление",
        "удаление операции",
        "удаление категории с переносом",
        "перезапуск (повторное открытие базы)",
        "повторяющиеся операции",
        "цели накоплений",
        "копия бюджета на следующий месяц",
        "PIN-код блокировки",
        "счета и переводы",
    ];
    let mut step_no = 0;
    let mut passed = 0;
    macro_rules! step {
        () => {{
            step_no += 1;
            eprintln!(
                "== [{}{}] {}",
                step_no,
                "",
                steps[(step_no - 1) % steps.len()]
            );
        }};
    }
    let _ = steps.len();

    // 1. Первый запуск
    step!();
    let cats = categories::list(&conn)?;
    assert_eq!(
        cats.len(),
        18,
        "должно быть 18 базовых категорий (включая процентные)"
    );
    let salary = cats
        .iter()
        .find(|c| c.name == "Зарплата" && c.cat_type == "income")
        .unwrap();
    let food = cats
        .iter()
        .find(|c| c.name == "Продукты" && c.cat_type == "expense")
        .unwrap();
    let cafe = cats
        .iter()
        .find(|c| c.name == "Кафе" && c.cat_type == "expense")
        .unwrap();
    let transport = cats.iter().find(|c| c.name == "Транспорт").unwrap();
    passed += 1;

    // 2. Доход
    step!();
    let income = transactions::create(
        &conn,
        &TransactionInput {
            tx_type: "income".into(),
            category_id: salary.id,
            amount_rubles: "75000".into(),
            date: "2026-12-05".into(),
            note: "аванс".into(),

            account_id: None,
        },
    )?;
    assert_eq!(income.amount_minor, 7_500_000);
    passed += 1;

    // 3. Расходы
    step!();
    let e1 = transactions::create(
        &conn,
        &TransactionInput {
            tx_type: "expense".into(),
            category_id: food.id,
            amount_rubles: "1250.50".into(),
            date: "2026-12-10".into(),
            note: "магазин".into(),

            account_id: None,
        },
    )?;
    let e2 = transactions::create(
        &conn,
        &TransactionInput {
            tx_type: "expense".into(),
            category_id: cafe.id,
            amount_rubles: "850".into(),
            date: "2026-12-08".into(),
            note: "обед".into(),

            account_id: None,
        },
    )?;
    transactions::create(
        &conn,
        &TransactionInput {
            tx_type: "expense".into(),
            category_id: transport.id,
            amount_rubles: "120,30".into(),
            date: "2026-12-08".into(),
            note: "".into(),

            account_id: None,
        },
    )?;
    passed += 1;

    // 4. Редактирование
    step!();
    let edited = transactions::update(
        &conn,
        e2.id,
        &TransactionInput {
            tx_type: "expense".into(),
            category_id: food.id,
            amount_rubles: "900".into(),
            date: "2026-12-09".into(),
            note: "обед изменён".into(),

            account_id: None,
        },
    )?;
    assert_eq!(edited.amount_minor, 90_000);
    assert_eq!(edited.category_name, "Продукты");
    passed += 1;

    // 5. Фильтры и поиск
    step!();
    let all = transactions::list(&conn, &TransactionFilter::default())?;
    assert_eq!(all.len(), 4);
    let only_income = transactions::list(
        &conn,
        &TransactionFilter {
            tx_type: Some("income".into()),
            ..Default::default()
        },
    )?;
    assert_eq!(only_income.len(), 1);
    let search = transactions::list(
        &conn,
        &TransactionFilter {
            search: Some("обед".into()),
            ..Default::default()
        },
    )?;
    assert_eq!(search.len(), 1);
    let period = transactions::list(
        &conn,
        &TransactionFilter {
            date_from: Some("2026-12-09".into()),
            date_to: Some("2026-12-31".into()),
            ..Default::default()
        },
    )?;
    assert_eq!(period.len(), 2);
    passed += 1;

    // 6. Аналитика
    step!();
    let totals = analytics::totals(&conn, "2026-12-01", "2026-12-31")?;
    assert_eq!(totals.income_minor, 7_500_000);
    assert_eq!(totals.expense_minor, 125_050 + 90_000 + 12_030);
    let shares = analytics::category_shares(&conn, "2026-12-01", "2026-12-31", "expense")?;
    assert_eq!(shares.len(), 2);
    let daily = analytics::trend(&conn, "2026-12-01", "2026-12-31", Grouping::Day)?;
    assert_eq!(daily.len(), 31); // график по датам: дни без операций заполнены нулями
    let cmp = analytics::compare_with_previous(&conn, "2026-12-01", "2026-12-31")?;
    assert_eq!(cmp.previous_expense_minor, 0);
    assert!(cmp.expense_change_percent.is_none());
    passed += 1;

    // 7. Бюджет
    step!();
    let overview = budget::set_total_limit(&conn, "2026-12", "40000")?;
    assert_eq!(overview.spent_minor, 227_080);
    assert!((overview.used_percent_raw - 5.677).abs() < 0.01); // 2270.80 из 40000
    budget::set_category_limit(&conn, "2026-12", food.id, "15000")?;
    let limits = budget::category_budgets(&conn, "2026-12")?;
    assert_eq!(limits.len(), 1);
    assert_eq!(limits[0].spent_minor, 215_050);
    passed += 1;

    // 8. Настройки
    step!();
    let cfg = AppSettings {
        budget_notifications: false,
        ..Default::default()
    };
    settings::save(&conn, &cfg)?;
    let loaded = settings::load(&conn)?;
    assert!(!loaded.budget_notifications);
    passed += 1;

    // 9. Экспорт CSV (за декабрь)
    step!();
    let csv_path = dir.path().join("export.csv");
    let exported = csv_io::export_csv(&conn, &csv_path, Some("2026-12-01"), Some("2026-12-31"))?;
    assert_eq!(exported, 4);
    passed += 1;

    // 10. Импорт CSV с ошибками и подтверждением
    step!();
    let bad_csv = dir.path().join("bad.csv");
    std::fs::write(&bad_csv, "date;type;category;amount;note\n2026-11-01;expense;Питомцы;2000;корм\n2026-99-99;expense;Питомцы;1;плохая дата\n")?;
    let preview = csv_io::preview_import(&conn, &bad_csv)?;
    assert_eq!(preview.valid_rows.len(), 1);
    assert_eq!(preview.errors.len(), 1);
    assert_eq!(preview.new_categories.len(), 1);
    let applied = csv_io::apply_import(
        &conn,
        &preview.valid_rows,
        &preview.new_categories,
        &preview.new_accounts,
    )?;
    assert_eq!(applied.imported, 1);
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))?;
    assert_eq!(count, 5);
    passed += 1;

    // 11. Резервная копия и восстановление
    step!();
    let backup_path = dir.path().join("backup.db");
    moneta_core::backup::backup_to(&conn, &backup_path)?;
    // после копии добавляем операцию, которую восстановление должно убрать
    transactions::create(
        &conn,
        &TransactionInput {
            tx_type: "expense".into(),
            category_id: food.id,
            amount_rubles: "100".into(),
            date: "2026-12-11".into(),
            note: "временная".into(),

            account_id: None,
        },
    )?;
    let report = moneta_core::backup::restore_from(&db_path, &backup_path)?;
    assert!(report.pre_restore_backup.exists());
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))?;
    assert_eq!(count, 5, "после восстановления должно быть 5 операций");
    passed += 1;

    // 12. Удаление операции
    step!();
    assert!(transactions::delete(&conn, e1.id)?);
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))?;
    assert_eq!(count, 4);
    passed += 1;

    // 13. Удаление категории с переносом
    step!();
    // «Питомцы» уже создана импортом CSV, и на неё ссылается операция.
    let cats_now = categories::list(&conn)?;
    let pets_id = match cats_now.iter().find(|c| c.name == "Питомцы") {
        Some(found) => found.id,
        None => {
            categories::create(
                &conn,
                &CategoryInput {
                    name: "Питомцы".into(),
                    cat_type: "expense".into(),
                    icon: "paw-print".into(),
                    color: "blue".into(),
                },
            )?
            .id
        }
    };
    let check = categories::delete_check(&conn, pets_id)?;
    assert_eq!(check.usage_count, 1);
    categories::delete_with_move(&conn, pets_id, Some(food.id))?;
    let moved = transactions::list(
        &conn,
        &TransactionFilter {
            search: Some("корм".into()),
            ..Default::default()
        },
    )?;
    assert_eq!(moved[0].category_name, "Продукты");
    passed += 1;

    // 14. Перезапуск: новое подключение, данные на месте
    step!();
    drop(conn);
    let conn2 = open_and_migrate(&db_path)?;
    let overview = budget::overview(&conn2, "2026-12")?;
    assert_eq!(overview.total_limit_minor, 4_000_000);
    let cats = categories::list(&conn2)?;
    assert!(cats.iter().all(|c| c.name != "Питомцы"));
    passed += 1;

    // 15. Повторяющиеся операции
    step!();
    use moneta_core::goals;
    use moneta_core::recurring;
    let food_now = cats.iter().find(|c| c.name == "Продукты").unwrap().id;
    recurring::create(
        &conn2,
        &recurring::RecurringInput {
            tx_type: "expense".into(),
            category_id: food_now,
            amount_rubles: "2000".into(),
            note: "подписка".into(),
            frequency: "monthly".into(),
            start_date: "2026-11-01".into(),

            account_id: None,
        },
    )?;
    let created = recurring::materialize_due(&conn2, "2026-12-31")?;
    // 1 ноября и 1 декабря.
    assert_eq!(created, 2);
    let rules = recurring::list(&conn2)?;
    assert_eq!(rules[0].next_date, "2027-01-01");
    // Поиск по операции, созданной правилом.
    let found = transactions::list(
        &conn2,
        &TransactionFilter {
            search: Some("подписка".into()),
            ..Default::default()
        },
    )?;
    assert_eq!(found.len(), 2);
    passed += 1;

    // 16. Цели накоплений
    step!();
    let goal = goals::create(
        &conn2,
        &goals::GoalInput {
            name: "Отпуск".into(),
            target_rubles: "50000".into(),
            deadline: Some("2027-06-01".into()),
            note: "".into(),
            icon: "piggy-bank".into(),
            color: "green".into(),
        },
    )?;
    let after = goals::deposit(&conn2, goal.id, "12500.50")?;
    assert_eq!(after.saved_minor, 1_250_050);
    assert!((after.percent - 25.001).abs() < 0.01);
    goals::withdraw(&conn2, goal.id, "0.50")?;
    assert_eq!(goals::list(&conn2)?[0].saved_minor, 1_250_000);
    passed += 1;

    // 17. Копия бюджета на следующий месяц
    step!();
    let copied = budget::copy_month(&conn2, "2026-12", "2027-01")?;
    assert!(copied.total_copied);
    let january = budget::overview(&conn2, "2027-01")?;
    assert_eq!(january.total_limit_minor, 4_000_000);
    assert_eq!(budget::category_budgets(&conn2, "2027-01")?.len(), 1);
    passed += 1;

    // 18. PIN-код
    step!();
    use moneta_core::security;
    assert!(!security::has_pin(&conn2)?);
    security::set_pin(&conn2, "4321", None)?;
    assert!(security::verify_pin(&conn2, "4321")?);
    assert!(!security::verify_pin(&conn2, "1111")?);
    assert!(security::set_pin(&conn2, "1111", Some("0000")).is_err());
    security::remove_pin(&conn2, "4321")?;
    assert!(!security::has_pin(&conn2)?);
    // Категорию с активным правилом нельзя удалить молча.
    let check = categories::delete_check(&conn2, food_now)?;
    assert!(check.usage_count >= 1);
    passed += 1;

    // 19. Счета и переводы
    step!();
    use moneta_core::accounts;
    let accounts_list = accounts::list(&conn2, false)?;
    assert_eq!(accounts_list.len(), 2, "должно быть 2 счёта по умолчанию");
    let cash = accounts_list
        .iter()
        .find(|a| a.name == "Наличные")
        .unwrap()
        .id;
    let card = accounts_list.iter().find(|a| a.name == "Карта").unwrap().id;
    let totals_before = analytics::totals(&conn2, "1900-01-01", "9999-12-31")?;
    let balances_before: Vec<(i64, i64)> = accounts_list
        .iter()
        .map(|a| (a.id, a.balance_minor))
        .collect();
    let transfer = accounts::create_transfer(
        &conn2,
        &accounts::TransferInput {
            from_account_id: card,
            to_account_id: cash,
            amount_rubles: "500".into(),
            date: "2026-12-12".into(),
            note: "с карты в наличные".into(),
        },
    )?;
    assert_eq!(transfer.amount_minor, 50_000);
    assert_eq!(accounts::list_transfers(&conn2)?.len(), 1);
    let balances_after = accounts::list(&conn2, false)?;
    for (id, before) in &balances_before {
        let after = balances_after
            .iter()
            .find(|a| a.id == *id)
            .unwrap()
            .balance_minor;
        let expected = if *id == card {
            before - 50_000
        } else {
            before + 50_000
        };
        assert_eq!(after, expected, "баланс счёта {id} после перевода");
    }
    // Перевод не искажает аналитику доходов/расходов.
    let totals_after = analytics::totals(&conn2, "1900-01-01", "9999-12-31")?;
    assert_eq!(totals_before.income_minor, totals_after.income_minor);
    assert_eq!(totals_before.expense_minor, totals_after.expense_minor);
    // Операция со счётом и фильтр по счёту.
    let tx = transactions::create(
        &conn2,
        &TransactionInput {
            tx_type: "expense".into(),
            category_id: food_now,
            amount_rubles: "222".into(),
            date: "2026-12-13".into(),
            note: "со счёта".into(),
            account_id: Some(card),
        },
    )?;
    assert_eq!(tx.account_name, "Карта");
    let on_card = transactions::list(
        &conn2,
        &TransactionFilter {
            account_id: Some(card),
            ..Default::default()
        },
    )?;
    assert_eq!(on_card.len(), 1);
    // Импорт банковской выписки (Т-Банк, классический формат).
    let bank_csv = dir.path().join("bank.csv");
    std::fs::write(
        &bank_csv,
        "Дата;Время;Категория;MCC;Описание;Сумма;Валюта\n05.12.2026;10:00;Кафе;5812;КОФЕ;-150,00;RUB\n",
    )?;
    let bank_preview = csv_io::preview_bank_import(&conn2, &bank_csv)?;
    assert_eq!(bank_preview.valid_rows.len(), 1);
    let bank_result = csv_io::apply_import(
        &conn2,
        &bank_preview.valid_rows,
        &bank_preview.new_categories,
        &bank_preview.new_accounts,
    )?;
    assert_eq!(bank_result.imported, 1);
    passed += 1;

    println!("SMOKE OK: {}/{} шагов пройдено", passed, 19);
    Ok(())
}
