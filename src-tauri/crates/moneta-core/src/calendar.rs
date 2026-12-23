//! Финансовый календарь: сводка ожидаемых событий на период.
//!
//! Собирает в один список: запланированные операции пользователя,
//! будущие списания регулярных правил, ожидаемые платежи по кредитам
//! и личным долгам, ожидаемые возвраты по займам и дедлайны целей.
//! Вклады не создают событий сами по себе — пополнение вклада это
//! решение пользователя, а не автоматическое списание.
//!
//! Правило против двойного учёта: регулярные правила показываются
//! только для дат строго позже «сегодня» — всё, что наступило, к моменту
//! запроса уже материализовано в фактические операции (при старте
//! приложения) и в календаре как ожидание не показывается. Архивные и
//! завершённые записи долгов исключены: будущих платежей у них нет.

use rusqlite::Connection;
use serde::Serialize;

use crate::error::MonetaResult;
use crate::validation;

/// Одна запись календаря.
#[derive(Debug, Clone, Serialize)]
pub struct CalendarEntry {
    /// Дата события, YYYY-MM-DD.
    pub date: String,
    /// income | expense | info.
    pub kind: String,
    /// Источник: planned | recurring | debt | goal.
    pub source: String,
    /// id записи источника (для действий в интерфейсе).
    pub source_id: i64,
    pub title: String,
    pub category_id: Option<i64>,
    pub amount_minor: i64,
    pub amount_rubles: f64,
    /// Для planned — производный статус (planned/due/overdue/done/cancelled);
    /// для recurring и debt — scheduled; для goal — deadline.
    pub status: String,
}

/// Результат построения календаря за период.
#[derive(Debug, Serialize)]
pub struct CalendarResult {
    pub from: String,
    pub to: String,
    pub entries: Vec<CalendarEntry>,
}

/// Строит календарь на период `[from, to]` относительно «сегодня».
pub fn build(conn: &Connection, from: &str, to: &str, today: &str) -> MonetaResult<CalendarResult> {
    validation::validate_date(from)?;
    validation::validate_date(to)?;
    validation::validate_date(today)?;
    let mut entries = Vec::new();

    entries.extend(planned_entries(conn, from, to, today)?);
    entries.extend(recurring_entries(conn, to, today)?);
    entries.extend(debt_entries(conn, from, to)?);
    entries.extend(goal_entries(conn, from, to)?);

    entries.sort_by(|a, b| {
        a.date
            .cmp(&b.date)
            .then(a.kind.cmp(&b.kind))
            .then(a.source.cmp(&b.source))
            .then(a.source_id.cmp(&b.source_id))
    });

    Ok(CalendarResult {
        from: from.to_string(),
        to: to.to_string(),
        entries,
    })
}

/// Запланированные операции пользователя в периоде.
fn planned_entries(
    conn: &Connection,
    from: &str,
    to: &str,
    today: &str,
) -> MonetaResult<Vec<CalendarEntry>> {
    let planned = crate::planned::list_period(conn, from, to, today)?;
    Ok(planned
        .into_iter()
        .map(|p| CalendarEntry {
            date: p.due_date,
            kind: p.tx_type,
            source: "planned".to_string(),
            source_id: p.id,
            title: if p.title.is_empty() {
                p.category_name
            } else {
                p.title
            },
            category_id: Some(p.category_id),
            amount_minor: p.amount_minor,
            amount_rubles: p.amount_rubles,
            status: p.effective_status,
        })
        .collect())
}

/// Будущие списания регулярных правил: только для дат позже «сегодня».
fn recurring_entries(conn: &Connection, to: &str, today: &str) -> MonetaResult<Vec<CalendarEntry>> {
    let rules = crate::recurring::list(conn)?;
    let mut entries = Vec::new();
    for rule in rules {
        if !rule.is_active {
            continue;
        }
        // К моменту запроса правило материализовано до «сегодня»
        // включительно: первая будущая дата — шаг от next_date.
        let mut next = rule.next_date.clone();
        while next.as_str() <= today {
            next = crate::recurring::advance_date(&next, &rule.frequency)?;
        }
        // Якорный день месяца/года берётся из исходной даты правила:
        // «каждое 31-е» после короткого февраля снова 31-е.
        let anchor: Option<u32> = if matches!(rule.frequency.as_str(), "monthly" | "yearly") {
            rule.start_date[8..10].parse().ok()
        } else {
            None
        };
        // Ограничение на число событий одного правила: горизонт 90 дней
        // даёт максимум ~13 недельных списаний.
        for _ in 0..64 {
            if next.as_str() > to {
                break;
            }
            entries.push(CalendarEntry {
                date: next.clone(),
                kind: rule.tx_type.clone(),
                source: "recurring".to_string(),
                source_id: rule.id,
                title: if rule.note.is_empty() {
                    rule.category_name.clone()
                } else {
                    rule.note.clone()
                },
                category_id: Some(rule.category_id),
                amount_minor: rule.amount_minor,
                amount_rubles: rule.amount_rubles,
                status: "scheduled".to_string(),
            });
            next = crate::recurring::advance_anchored(&next, &rule.frequency, anchor)?;
        }
    }
    Ok(entries)
}

/// Ожидаемые платежи по активным кредитам, личным долгам и займам.
fn debt_entries(conn: &Connection, from: &str, to: &str) -> MonetaResult<Vec<CalendarEntry>> {
    let debts = crate::debts::list(conn)?;
    let mut entries = Vec::new();
    for debt in debts {
        // Только активные записи: у завершённых и архивных будущих платежей нет.
        if debt.status != "active" {
            continue;
        }
        // Вклад не создаёт ожидаемых платежей; займ «мне должны» —
        // ожидаемый возврат (доход), кредит и «я должен» — расход.
        let kind = match debt.kind.as_str() {
            "bank_credit" | "personal_debt" => "expense",
            "receivable" => "income",
            _ => continue,
        };
        let Some(payment_day) = debt.payment_day else {
            continue;
        };
        // Первая ожидаемая дата считается от последнего фактического
        // платежа (поле next_payment_date); если платежей ещё не было,
        // базой служит дата открытия записи.
        let Some(first) = debt.next_payment_date.clone() else {
            continue;
        };
        let mut date = first;
        // Не более 12 ожидаемых платежей на запись: покрывает горизонт 90
        // дней с запасом для помесячных платежей.
        for _ in 0..12 {
            if date.as_str() > to {
                break;
            }
            if date.as_str() >= from && debt.remaining_minor > 0 {
                // Сумма: обязательный платёж, если задан; иначе остаток
                // (информационная оценка «сколько ещё платить»).
                let amount = debt.payment_minor.unwrap_or(debt.remaining_minor);
                entries.push(CalendarEntry {
                    date: date.clone(),
                    kind: kind.to_string(),
                    source: "debt".to_string(),
                    source_id: debt.id,
                    title: format!("Платёж: {}", debt.name),
                    category_id: None,
                    amount_minor: amount,
                    amount_rubles: amount as f64 / 100.0,
                    status: "scheduled".to_string(),
                });
            }
            date = next_month_payment(&date, payment_day);
        }
    }
    Ok(entries)
}

/// Следующий месяц с днём платежа: короткие месяцы клампят день
/// (31-е → 30 апреля), день платежа сохраняется из записи.
fn next_month_payment(date: &str, payment_day: i64) -> String {
    let year: i64 = date[0..4].parse().unwrap_or(0);
    let month: u32 = date[5..7].parse().unwrap_or(1);
    let (ny, nm) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let day = payment_day.clamp(1, validation::days_in_month(ny as i32, nm) as i64);
    format!("{ny:04}-{nm:02}-{day:02}")
}

/// Дедлайны целей с датой в периоде: информационные записи.
fn goal_entries(conn: &Connection, from: &str, to: &str) -> MonetaResult<Vec<CalendarEntry>> {
    let goals = crate::goals::list(conn)?;
    let mut entries = Vec::new();
    for goal in goals {
        let Some(deadline) = goal.deadline else {
            continue;
        };
        if deadline.as_str() < from || deadline.as_str() > to {
            continue;
        }
        let remaining = (goal.target_minor - goal.saved_minor).max(0);
        entries.push(CalendarEntry {
            date: deadline,
            kind: "info".to_string(),
            source: "goal".to_string(),
            source_id: goal.id,
            title: format!("Дедлайн цели: {}", goal.name),
            category_id: None,
            amount_minor: remaining,
            amount_rubles: remaining as f64 / 100.0,
            status: "deadline".to_string(),
        });
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::open_in_memory;

    fn category(conn: &Connection, name: &str) -> i64 {
        conn.query_row(
            "SELECT id FROM categories WHERE name=?1",
            rusqlite::params![name],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn planned_input(
        kind: &str,
        cat: i64,
        amount: &str,
        due: &str,
        title: &str,
    ) -> crate::planned::PlannedInput {
        crate::planned::PlannedInput {
            tx_type: kind.to_string(),
            title: title.to_string(),
            category_id: cat,
            amount_rubles: amount.to_string(),
            account_id: None,
            due_date: due.to_string(),
            note: "".to_string(),
        }
    }

    #[test]
    fn calendar_collects_all_sources() {
        let conn = open_in_memory().unwrap();
        let salary = category(&conn, "Зарплата");
        let food = category(&conn, "Продукты");
        let housing = category(&conn, "Жильё");

        // Запланированная операция в периоде и за его пределами.
        crate::planned::create(
            &conn,
            &planned_input("income", salary, "80000", "2026-12-25", "Зарплата"),
        )
        .unwrap();
        crate::planned::create(
            &conn,
            &planned_input("expense", housing, "5000", "2027-02-01", "Вне периода"),
        )
        .unwrap();

        // Регулярное правило со списанием 26 декабря.
        crate::recurring::create(
            &conn,
            &crate::recurring::RecurringInput {
                tx_type: "expense".to_string(),
                category_id: food,
                amount_rubles: "3000".to_string(),
                note: "Интернет".to_string(),
                frequency: "monthly".to_string(),
                start_date: "2026-12-26".to_string(),
                account_id: None,
            },
        )
        .unwrap();

        // Активный кредит с днём платежа 28-го.
        crate::debts::create(
            &conn,
            &crate::debts::DebtInput {
                kind: "bank_credit".into(),
                name: "Автокредит".into(),
                person: "".into(),
                principal_rubles: "60000".into(),
                annual_rate_percent: "12".into(),
                start_date: "2026-11-01".into(),
                payment_day: Some(28),
                payment_rubles: Some("5000".to_string()),
                note: "".into(),
                icon: "".into(),
                color: "".into(),
                account_id: None,
            },
        )
        .unwrap();

        // Цель с дедлайном 31 декабря.
        crate::goals::create(
            &conn,
            &crate::goals::GoalInput {
                name: "Отпуск".into(),
                target_rubles: "100000".into(),
                deadline: Some("2026-12-31".to_string()),
                note: "".into(),
                icon: "plane".into(),
                color: "blue".into(),
            },
        )
        .unwrap();

        let result = build(&conn, "2026-12-23", "2027-01-10", "2026-12-23").unwrap();

        let by_source = |s: &str| {
            result
                .entries
                .iter()
                .filter(|e| e.source == s)
                .cloned()
                .collect::<Vec<_>>()
        };
        let planned = by_source("planned");
        assert_eq!(
            planned.len(),
            1,
            "операция за пределами периода не попадает"
        );
        assert_eq!(planned[0].date, "2026-12-25");
        assert_eq!(planned[0].status, "planned");

        // Регулярное: первое списание 26.12 внутри периода, второе 26.01 — нет.
        let recurring = by_source("recurring");
        assert_eq!(recurring.len(), 1);
        assert_eq!(recurring[0].date, "2026-12-26");
        assert_eq!(recurring[0].title, "Интернет");

        // Кредит: платёж 28.12 внутри периода (28.01 — уже нет).
        let debt = by_source("debt");
        assert_eq!(debt.len(), 1);
        assert_eq!(debt[0].date, "2026-12-28");
        assert_eq!(debt[0].kind, "expense");
        assert_eq!(debt[0].amount_minor, 500_000);

        // Цель: дедлайн 31.12.
        let goal = by_source("goal");
        assert_eq!(goal.len(), 1);
        assert_eq!(goal[0].kind, "info");
        assert_eq!(goal[0].amount_minor, 10_000_000);

        // Порядок: по дате.
        let dates: Vec<&str> = result.entries.iter().map(|e| e.date.as_str()).collect();
        let mut sorted = dates.clone();
        sorted.sort();
        assert_eq!(dates, sorted);
    }

    /// Регулярное правило не показывает дату «сегодня» и прошедшие даты:
    /// эти операции уже материализованы, ожидание привело бы к двойному учёту.
    #[test]
    fn recurring_entries_start_after_today() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        crate::recurring::create(
            &conn,
            &crate::recurring::RecurringInput {
                tx_type: "expense".to_string(),
                category_id: food,
                amount_rubles: "500".to_string(),
                note: "Абонемент".to_string(),
                frequency: "weekly".to_string(),
                start_date: "2026-12-01".to_string(),
                account_id: None,
            },
        )
        .unwrap();

        let result = build(&conn, "2026-12-01", "2026-12-31", "2026-12-15").unwrap();
        let recurring = result
            .entries
            .iter()
            .filter(|e| e.source == "recurring")
            .collect::<Vec<_>>();
        // Следующие недели после 15.12: 22.12, 29.12.
        let dates: Vec<&str> = recurring.iter().map(|e| e.date.as_str()).collect();
        assert_eq!(dates, vec!["2026-12-22", "2026-12-29"]);
    }

    /// «Каждое 31-е» в календаре: после короткого месяца снова 31-е.
    #[test]
    fn recurring_anchor_day_survives_short_months() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        crate::recurring::create(
            &conn,
            &crate::recurring::RecurringInput {
                tx_type: "expense".to_string(),
                category_id: food,
                amount_rubles: "900".to_string(),
                note: "Хранилище".to_string(),
                frequency: "monthly".to_string(),
                start_date: "2026-01-31".to_string(),
                account_id: None,
            },
        )
        .unwrap();

        let result = build(&conn, "2026-01-31", "2026-04-30", "2026-01-20").unwrap();
        let dates: Vec<&str> = result
            .entries
            .iter()
            .filter(|e| e.source == "recurring")
            .map(|e| e.date.as_str())
            .collect();
        assert_eq!(
            dates,
            vec!["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]
        );
    }

    /// Архивные и завершённые долги не попадают в будущие платежи.
    #[test]
    fn archived_debts_are_excluded() {
        let conn = open_in_memory().unwrap();
        let credit = crate::debts::create(
            &conn,
            &crate::debts::DebtInput {
                kind: "bank_credit".into(),
                name: "Кредит-архив".into(),
                person: "".into(),
                principal_rubles: "30000".into(),
                annual_rate_percent: "0".into(),
                start_date: "2026-10-01".into(),
                payment_day: Some(20),
                payment_rubles: Some("3000".to_string()),
                note: "".into(),
                icon: "".into(),
                color: "".into(),
                account_id: None,
            },
        )
        .unwrap();
        crate::debts::set_archived(&conn, credit.id, "2026-12-23").unwrap();

        let result = build(&conn, "2026-12-23", "2027-01-31", "2026-12-23").unwrap();
        assert!(
            result.entries.iter().all(|e| e.source != "debt"),
            "архивный кредит без платежей"
        );
    }
}
