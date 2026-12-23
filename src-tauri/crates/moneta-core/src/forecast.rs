//! Прогноз финансового положения: ожидаемые остатки на будущие даты.
//!
//! Прогноз строится от фактического текущего баланса активных счетов и
//! учитывает на каждый день:
//! - списания и поступления регулярных правил (только для дат позже
//!   «сегодня»: всё, что наступило, уже материализовано в фактические
//!   операции и вошло в текущий баланс — двойного учёта нет);
//! - запланированные операции со статусом planned (включая просроченные);
//! - ожидаемые платежи по активным кредитам, личным долгам и займам.
//!
//! Архивные и завершённые обязательства в прогноз не попадают. Цели
//! накоплений не двигают деньги сами — их дедлайны показываются в
//! календаре, а не в прогнозе остатков. Прогноз — оценка на основе
//! текущих данных, а не гарантированный результат.

use rusqlite::Connection;
use serde::Serialize;

use crate::error::MonetaResult;
use crate::validation;

/// Один день прогноза.
#[derive(Debug, Serialize)]
pub struct ForecastDay {
    pub date: String,
    /// Ожидаемые поступления за день.
    pub income_minor: i64,
    /// Ожидаемые списания за день.
    pub expense_minor: i64,
    /// Остаток на конец дня.
    pub end_balance_minor: i64,
    pub end_balance_rubles: f64,
}

/// Результат прогноза.
#[derive(Debug, Serialize)]
pub struct Forecast {
    /// Фактический остаток активных счетов на «сегодня».
    pub start_balance_minor: i64,
    pub start_balance_rubles: f64,
    /// Горизонт в днях (включая «сегодня»).
    pub horizon_days: i64,
    pub days: Vec<ForecastDay>,
    /// Минимальный остаток и его дата (день с наименьшим концом дня).
    pub min_balance_minor: i64,
    pub min_balance_date: String,
    /// Дата первого отрицательного остатка, если прогноз уходит в минус.
    pub deficit_date: Option<String>,
    /// Сумма ожидаемых поступлений за горизонт.
    pub total_income_minor: i64,
    /// Сумма обязательных списаний за горизонт.
    pub total_expense_minor: i64,
    /// Свободные средства: остаток минус обязательные списания горизонта
    /// (без вычета поступлений — консервативная оценка «что можно тратить»).
    pub free_after_mandatory_minor: i64,
    pub free_after_mandatory_rubles: f64,
    /// Ближайшие крупные списания горизонта (до 5 штук, по сумме).
    pub large_payments: Vec<LargePayment>,
}

/// Крупное предстоящее списание.
#[derive(Debug, Serialize)]
pub struct LargePayment {
    pub date: String,
    pub title: String,
    pub amount_minor: i64,
    pub amount_rubles: f64,
}

/// Внутреннее событие прогноза на дату.
#[derive(Debug)]
struct Event {
    date: String,
    kind: String,
    title: String,
    amount_minor: i64,
}

/// Строит прогноз на `horizon_days` дней от «сегодня» (1..=365).
pub fn forecast(conn: &Connection, today: &str, horizon_days: i64) -> MonetaResult<Forecast> {
    validation::validate_date(today)?;
    if !(1..=365).contains(&horizon_days) {
        return Err(crate::error::MonetaError::msg(
            "Горизонт прогноза — от 1 до 365 дней",
        ));
    }
    let to = crate::analytics::date_from_epoch(
        crate::analytics::days_from_epoch(today)? + horizon_days - 1,
    );

    // Текущий остаток активных счетов: та же формула, что и на главной.
    let start_balance: i64 = conn.query_row(
        "SELECT COALESCE(SUM(balance), 0) FROM (
            SELECT COALESCE((SELECT SUM(CASE WHEN t.type='income' THEN t.amount_minor ELSE -t.amount_minor END)
                    FROM transactions t WHERE t.account_id = a.id), 0)
                + COALESCE((SELECT SUM(x.amount_minor) FROM transfers x WHERE x.to_account_id = a.id), 0)
                - COALESCE((SELECT SUM(x.amount_minor) FROM transfers x WHERE x.from_account_id = a.id), 0)
                + COALESCE((SELECT SUM(p.account_delta_minor) FROM debt_payments p WHERE p.account_id = a.id), 0)
                AS balance
            FROM accounts a WHERE a.is_archived = 0
        )",
        [],
        |r| r.get(0),
    )?;

    let mut events = Vec::new();

    // Регулярные правила: даты строго позже «сегодня».
    for rule in crate::recurring::list(conn)? {
        if !rule.is_active {
            continue;
        }
        let mut next = rule.next_date.clone();
        while next.as_str() <= today {
            next = crate::recurring::advance_date(&next, &rule.frequency)?;
        }
        let anchor: Option<u32> = if matches!(rule.frequency.as_str(), "monthly" | "yearly") {
            rule.start_date[8..10].parse().ok()
        } else {
            None
        };
        for _ in 0..64 {
            if next.as_str() > to.as_str() {
                break;
            }
            events.push(Event {
                title: if rule.note.is_empty() {
                    rule.category_name.clone()
                } else {
                    rule.note.clone()
                },
                date: next.clone(),
                kind: rule.tx_type.clone(),
                amount_minor: rule.amount_minor,
            });
            next = crate::recurring::advance_anchored(&next, &rule.frequency, anchor)?;
        }
    }

    // Запланированные операции: только в ожидании, включая просроченные.
    for planned in crate::planned::list(conn, today)? {
        if planned.status != "planned" || planned.due_date.as_str() > to.as_str() {
            continue;
        }
        events.push(Event {
            title: if planned.title.is_empty() {
                planned.category_name
            } else {
                planned.title
            },
            date: planned.due_date,
            kind: planned.tx_type,
            amount_minor: planned.amount_minor,
        });
    }

    // Ожидаемые платежи активных долгов (как в календаре).
    for debt in crate::debts::list(conn)? {
        if debt.status != "active" {
            continue;
        }
        let kind = match debt.kind.as_str() {
            "bank_credit" | "personal_debt" => "expense",
            "receivable" => "income",
            _ => continue,
        };
        let Some(payment_day) = debt.payment_day else {
            continue;
        };
        let Some(first) = debt.next_payment_date.clone() else {
            continue;
        };
        let mut date = first;
        for _ in 0..12 {
            if date.as_str() > to.as_str() {
                break;
            }
            if debt.remaining_minor > 0 {
                let amount = debt.payment_minor.unwrap_or(debt.remaining_minor);
                events.push(Event {
                    date: date.clone(),
                    kind: kind.to_string(),
                    title: format!("Платёж: {}", debt.name),
                    amount_minor: amount,
                });
            }
            let year: i64 = date[0..4].parse().unwrap_or(0);
            let month: u32 = date[5..7].parse().unwrap_or(1);
            let (ny, nm) = if month == 12 {
                (year + 1, 1)
            } else {
                (year, month + 1)
            };
            let day = payment_day.clamp(1, crate::validation::days_in_month(ny as i32, nm) as i64);
            date = format!("{ny:04}-{nm:02}-{day:02}");
        }
    }

    // Разносим события по дням горизонта.
    let mut days = Vec::with_capacity(horizon_days as usize);
    let mut balance = start_balance;
    let mut min_balance = i64::MAX;
    let mut min_date = today.to_string();
    let mut deficit_date: Option<String> = None;
    let mut total_income = 0i64;
    let mut total_expense = 0i64;

    let events_by_date = {
        let mut map = std::collections::BTreeMap::<String, Vec<&Event>>::new();
        for event in &events {
            map.entry(event.date.clone()).or_default().push(event);
        }
        map
    };

    for offset in 0..horizon_days {
        let date =
            crate::analytics::date_from_epoch(crate::analytics::days_from_epoch(today)? + offset);
        let mut day_income = 0i64;
        let mut day_expense = 0i64;
        if let Some(day_events) = events_by_date.get(&date) {
            for event in day_events {
                if event.kind == "income" {
                    day_income += event.amount_minor;
                } else {
                    day_expense += event.amount_minor;
                }
            }
        }
        balance = balance
            .saturating_add(day_income)
            .saturating_sub(day_expense);
        total_income += day_income;
        total_expense += day_expense;
        if balance < min_balance {
            min_balance = balance;
            min_date = date.clone();
        }
        if balance < 0 && deficit_date.is_none() {
            deficit_date = Some(date.clone());
        }
        days.push(ForecastDay {
            date,
            income_minor: day_income,
            expense_minor: day_expense,
            end_balance_minor: balance,
            end_balance_rubles: balance as f64 / 100.0,
        });
    }

    // Свободные средства: остаток минус обязательные списания горизонта.
    let free = start_balance - total_expense;

    // Ближайшие крупные списания: топ-5 по сумме среди расходов горизонта.
    let mut large: Vec<&Event> = events.iter().filter(|e| e.kind == "expense").collect();
    large.sort_by(|a, b| {
        b.amount_minor
            .cmp(&a.amount_minor)
            .then(a.date.cmp(&b.date))
    });
    let large_payments = large
        .into_iter()
        .take(5)
        .map(|e| LargePayment {
            date: e.date.clone(),
            title: e.title.clone(),
            amount_minor: e.amount_minor,
            amount_rubles: e.amount_minor as f64 / 100.0,
        })
        .collect();

    Ok(Forecast {
        start_balance_minor: start_balance,
        start_balance_rubles: start_balance as f64 / 100.0,
        horizon_days,
        min_balance_minor: if days.is_empty() {
            start_balance
        } else {
            min_balance
        },
        min_balance_date: min_date,
        deficit_date,
        total_income_minor: total_income,
        total_expense_minor: total_expense,
        free_after_mandatory_minor: free,
        free_after_mandatory_rubles: free as f64 / 100.0,
        days,
        large_payments,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::open_in_memory;
    use rusqlite::params;

    fn category(conn: &Connection, name: &str) -> i64 {
        conn.query_row(
            "SELECT id FROM categories WHERE name=?1",
            params![name],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn tx(conn: &Connection, kind: &str, cat: i64, amount: &str, date: &str) {
        crate::transactions::create(
            conn,
            &crate::transactions::TransactionInput {
                tx_type: kind.to_string(),
                category_id: cat,
                amount_rubles: amount.to_string(),
                date: date.to_string(),
                note: "".to_string(),
                account_id: None,
            },
        )
        .unwrap();
    }

    #[test]
    fn forecast_basic_flow() {
        let conn = open_in_memory().unwrap();
        let salary = category(&conn, "Зарплата");
        let food = category(&conn, "Продукты");
        // 100 000 на счету, 500 трат в день регулярным правилом,
        // 80 000 зарплата 25-го.
        tx(&conn, "income", salary, "100000", "2026-12-20");
        crate::recurring::create(
            &conn,
            &crate::recurring::RecurringInput {
                tx_type: "expense".to_string(),
                category_id: food,
                amount_rubles: "500".to_string(),
                note: "Транспорт".to_string(),
                frequency: "daily".to_string(),
                start_date: "2026-12-20".to_string(),
                account_id: None,
            },
        )
        .unwrap();
        crate::planned::create(
            &conn,
            &crate::planned::PlannedInput {
                tx_type: "income".to_string(),
                title: "Зарплата".to_string(),
                category_id: salary,
                amount_rubles: "80000".to_string(),
                account_id: None,
                due_date: "2026-12-25".to_string(),
                note: "".to_string(),
            },
        )
        .unwrap();

        let f = forecast(&conn, "2026-12-21", 10).unwrap();
        assert_eq!(f.start_balance_minor, 10_000_000);
        assert_eq!(f.days.len(), 10);

        // День 1 (21.12): правило материализовано до «сегодня» включительно,
        // поэтому за 21-е новых списаний нет.
        assert_eq!(f.days[0].expense_minor, 0);
        assert_eq!(f.days[0].end_balance_minor, 10_000_000);
        // Начиная со 22-го — 500 ₽ в день.
        assert_eq!(f.days[1].expense_minor, 50_000);
        // 25.12: запланированная зарплата пришла.
        let payday = f.days.iter().find(|d| d.date == "2026-12-25").unwrap();
        assert_eq!(payday.income_minor, 8_000_000);
        assert_eq!(
            payday.end_balance_minor,
            10_000_000 + 8_000_000 - 4 * 50_000
        );
        // Минимальный остаток — 24.12 (последний день перед зарплатой).
        assert_eq!(f.min_balance_date, "2026-12-24");
        assert_eq!(f.min_balance_minor, 10_000_000 - 3 * 50_000);
        assert_eq!(f.deficit_date, None);
        assert_eq!(f.total_expense_minor, 9 * 50_000);
        assert_eq!(f.total_income_minor, 8_000_000);
    }

    /// Материализованное сегодня списание не вычитается дважды:
    /// прогноз начинается со следующего дня для регулярных правил.
    #[test]
    fn no_double_count_of_materialized_recurring() {
        let conn = open_in_memory().unwrap();
        let salary = category(&conn, "Зарплата");
        let food = category(&conn, "Продукты");
        tx(&conn, "income", salary, "100000", "2026-12-20");
        crate::recurring::create(
            &conn,
            &crate::recurring::RecurringInput {
                tx_type: "expense".to_string(),
                category_id: food,
                amount_rubles: "100".to_string(),
                note: "Подписка".to_string(),
                frequency: "daily".to_string(),
                start_date: "2026-12-20".to_string(),
                account_id: None,
            },
        )
        .unwrap();
        // Материализация на 21.12: операция за 20 и 21 уже создана,
        // баланс счёта их уже учитывает.
        crate::recurring::materialize_due(&conn, "2026-12-21").unwrap();
        let after: i64 = conn
            .query_row(
                "SELECT COALESCE((SELECT SUM(CASE WHEN t.type='income' THEN t.amount_minor ELSE -t.amount_minor END) FROM transactions t), 0)",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(after, 10_000_000 - 20_000);

        let f = forecast(&conn, "2026-12-21", 3).unwrap();
        assert_eq!(f.start_balance_minor, after);
        // За 22 и 23 декабря по 100 ₽: сегодня (21-е) не вычитается.
        assert_eq!(f.total_expense_minor, 20_000);
        assert_eq!(f.days[0].date, "2026-12-21");
        assert_eq!(f.days[0].expense_minor, 0);
        assert_eq!(f.days[1].expense_minor, 10_000);
    }

    /// Дефицит: первая дата отрицательного остатка фиксируется.
    #[test]
    fn deficit_detected() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        let salary = category(&conn, "Зарплата");
        tx(&conn, "income", salary, "5000", "2026-12-20");
        crate::planned::create(
            &conn,
            &crate::planned::PlannedInput {
                tx_type: "expense".to_string(),
                title: "Крупная покупка".to_string(),
                category_id: food,
                amount_rubles: "7000".to_string(),
                account_id: None,
                due_date: "2026-12-22".to_string(),
                note: "".to_string(),
            },
        )
        .unwrap();
        let f = forecast(&conn, "2026-12-21", 5).unwrap();
        assert_eq!(f.deficit_date, Some("2026-12-22".to_string()));
        assert!(f.min_balance_minor < 0);
    }

    /// Архивные долги и выполненные запланированные операции не попадают в прогноз.
    #[test]
    fn excludes_closed_obligations() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        let salary = category(&conn, "Зарплата");
        tx(&conn, "income", salary, "50000", "2026-12-20");

        let credit = crate::debts::create(
            &conn,
            &crate::debts::DebtInput {
                kind: "bank_credit".into(),
                name: "Погашенный".into(),
                person: "".into(),
                principal_rubles: "20000".into(),
                annual_rate_percent: "0".into(),
                start_date: "2026-10-01".into(),
                payment_day: Some(25),
                payment_rubles: Some("2000".to_string()),
                note: "".into(),
                icon: "".into(),
                color: "".into(),
                account_id: None,
            },
        )
        .unwrap();
        crate::debts::set_completed(&conn, credit.id, "2026-12-21").unwrap();

        let planned = crate::planned::create(
            &conn,
            &crate::planned::PlannedInput {
                tx_type: "expense".to_string(),
                title: "Уже оплачено".to_string(),
                category_id: food,
                amount_rubles: "3000".to_string(),
                account_id: None,
                due_date: "2026-12-22".to_string(),
                note: "".to_string(),
            },
        )
        .unwrap();
        crate::planned::confirm(&conn, planned.id, "2026-12-21").unwrap();

        let f = forecast(&conn, "2026-12-21", 10).unwrap();
        assert_eq!(
            f.total_expense_minor, 0,
            "закрытые обязательства вне прогноза"
        );
        // Остаток по дням неизменен: подтверждённая запись уже стала
        // фактической операцией (50 000 − 3 000 ₽) и учтена в старте.
        assert_eq!(f.start_balance_minor, 4_700_000);
        assert!(f.days.iter().all(|d| d.end_balance_minor == 4_700_000));
    }
}
