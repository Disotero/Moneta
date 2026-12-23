//! Повторяющиеся операции: регулярные платежи (подписки, аренда, зарплата).
//!
//! Правило описывает сумму, категорию и частоту (день/неделя/месяц/год).
//! `materialize_due` создаёт операции за все наступившие даты — вызывается
//! при старте приложения и по кнопке «Применить» в интерфейсе.

use rusqlite::{params, Connection, Row};
use serde::{Deserialize, Serialize};

use crate::error::{MonetaError, MonetaResult};
use crate::validation;

/// Повторяющаяся операция в представлении frontend.
#[derive(Debug, Serialize)]
pub struct RecurringTransaction {
    pub id: i64,
    #[serde(rename = "type")]
    pub tx_type: String,
    pub category_id: i64,
    pub category_name: String,
    pub icon: String,
    pub color: String,
    /// Счёт списания/поступления; None — счёт по умолчанию.
    pub account_id: Option<i64>,
    pub account_name: Option<String>,
    pub amount_minor: i64,
    pub amount_rubles: f64,
    pub note: String,
    /// daily | weekly | monthly | yearly.
    pub frequency: String,
    pub start_date: String,
    pub next_date: String,
    pub is_active: bool,
    pub created_at: String,
    pub updated_at: String,
}

/// Данные для создания/изменения правила.
#[derive(Debug, Deserialize)]
pub struct RecurringInput {
    #[serde(rename = "type")]
    pub tx_type: String,
    pub category_id: i64,
    pub amount_rubles: String,
    #[serde(default)]
    pub note: String,
    pub frequency: String,
    pub start_date: String,
    /// Счёт операции; None — счёт по умолчанию.
    #[serde(default)]
    pub account_id: Option<i64>,
}

const RECURRING_COLUMNS: &str = "r.id, r.type, r.category_id, c.name, c.icon, c.color, \
     r.account_id, a.name, r.amount_minor, r.note, r.frequency, r.start_date, r.next_date, \
     r.is_active, r.created_at, r.updated_at";

fn map_recurring(row: &Row<'_>) -> rusqlite::Result<RecurringTransaction> {
    let amount_minor: i64 = row.get(8)?;
    Ok(RecurringTransaction {
        id: row.get(0)?,
        tx_type: row.get(1)?,
        category_id: row.get(2)?,
        category_name: row.get(3)?,
        icon: row.get(4)?,
        color: row.get(5)?,
        account_id: row.get(6)?,
        account_name: row.get(7)?,
        amount_minor,
        amount_rubles: amount_minor as f64 / 100.0,
        note: row.get(9)?,
        frequency: row.get(10)?,
        start_date: row.get(11)?,
        next_date: row.get(12)?,
        is_active: row.get::<_, i64>(13)? != 0,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
    })
}

fn get_by_id(conn: &Connection, id: i64) -> MonetaResult<RecurringTransaction> {
    conn.query_row(
        &format!(
            "SELECT {RECURRING_COLUMNS} FROM recurring_transactions r \
             JOIN categories c ON c.id = r.category_id \
             LEFT JOIN accounts a ON a.id = r.account_id WHERE r.id = ?1"
        ),
        params![id],
        map_recurring,
    )
    .map_err(|err| match err {
        rusqlite::Error::QueryReturnedNoRows => MonetaError::msg("Правило не найдено"),
        other => other.into(),
    })
}

/// Все правила, отсортированные по дате следующего списания.
pub fn list(conn: &Connection) -> MonetaResult<Vec<RecurringTransaction>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {RECURRING_COLUMNS} FROM recurring_transactions r \
         JOIN categories c ON c.id = r.category_id \
         LEFT JOIN accounts a ON a.id = r.account_id \
         ORDER BY r.is_active DESC, r.next_date, r.id"
    ))?;
    let rows = stmt.query_map([], map_recurring)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

/// Проверяет входные данные правила.
fn validate_input(conn: &Connection, input: &RecurringInput) -> MonetaResult<()> {
    validation::validate_type(&input.tx_type)?;
    validation::validate_frequency(&input.frequency)?;
    validation::validate_date(&input.start_date)?;
    let category_type: String = conn
        .query_row(
            "SELECT type FROM categories WHERE id = ?1",
            params![input.category_id],
            |row| row.get(0),
        )
        .map_err(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => MonetaError::msg("Категория не найдена"),
            other => other.into(),
        })?;
    if category_type != input.tx_type {
        return Err(MonetaError::msg(
            "Тип операции не совпадает с типом выбранной категории",
        ));
    }
    crate::accounts::resolve_account(conn, input.account_id)?;
    Ok(())
}

/// Создаёт правило. Первое списание — в дату `start_date`.
pub fn create(conn: &Connection, input: &RecurringInput) -> MonetaResult<RecurringTransaction> {
    validate_input(conn, input)?;
    let amount_minor = validation::parse_amount(&input.amount_rubles)?;
    let note = validation::sanitize_note(&input.note);

    conn.execute(
        "INSERT INTO recurring_transactions \
         (type, category_id, amount_minor, note, frequency, start_date, next_date, account_id) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7)",
        params![
            input.tx_type,
            input.category_id,
            amount_minor,
            note,
            input.frequency,
            input.start_date,
            input.account_id
        ],
    )?;
    get_by_id(conn, conn.last_insert_rowid())
}

/// Изменяет правило. Дата следующего списания не откатывается к дате
/// начала: правка суммы или категории не создаёт пропущенные операции
/// задним числом. При смене частоты следующая дата считается вперёд от
/// уже назначенной (и не раньше нового начала), а не заново от начала.
pub fn update(
    conn: &Connection,
    id: i64,
    input: &RecurringInput,
    today: &str,
) -> MonetaResult<RecurringTransaction> {
    validate_input(conn, input)?;
    validation::validate_date(today)?;
    let existing = get_by_id(conn, id)?;
    let amount_minor = validation::parse_amount(&input.amount_rubles)?;
    let note = validation::sanitize_note(&input.note);

    let next_date = if existing.frequency == input.frequency {
        // Частота прежняя: расписание не меняется вовсе — правка суммы
        // или категории не должна двигать дату следующего списания.
        existing.next_date.clone()
    } else {
        // Частота новая: идём вперёд от уже назначенной даты (и не раньше
        // нового начала), пропущенные даты не восполняются.
        let mut next = existing.next_date.clone();
        if next.as_str() < input.start_date.as_str() {
            next = input.start_date.clone();
        }
        while next.as_str() <= today {
            next = advance_date(&next, &input.frequency)?;
        }
        next
    };

    let affected = conn.execute(
        "UPDATE recurring_transactions SET type=?1, category_id=?2, amount_minor=?3, \
         note=?4, frequency=?5, start_date=?6, next_date=?7, account_id=?8, \
         updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?9",
        params![
            input.tx_type,
            input.category_id,
            amount_minor,
            note,
            input.frequency,
            input.start_date,
            next_date,
            input.account_id,
            id
        ],
    )?;
    if affected == 0 {
        return Err(MonetaError::msg("Правило не найдено"));
    }
    get_by_id(conn, id)
}

/// Включает/приостанавливает правило.
///
/// При возобновлении можно передать `today`: пропущенные во время паузы
/// даты пропускаются — следующее списание будет в будущем (не задним числом).
pub fn set_active(
    conn: &Connection,
    id: i64,
    active: bool,
    today: Option<&str>,
) -> MonetaResult<RecurringTransaction> {
    let affected = conn.execute(
        "UPDATE recurring_transactions SET is_active=?1, \
         updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?2",
        params![active as i64, id],
    )?;
    if affected == 0 {
        return Err(MonetaError::msg("Правило не найдено"));
    }
    if !active {
        return get_by_id(conn, id);
    }
    if let Some(today) = today {
        validation::validate_date(today)?;
        let rule = get_by_id(conn, id)?;
        if rule.is_active && rule.next_date.as_str() <= today {
            let mut next = rule.next_date.clone();
            while next.as_str() <= today {
                next = advance_date(&next, &rule.frequency)?;
            }
            conn.execute(
                "UPDATE recurring_transactions SET next_date=?1 WHERE id=?2",
                params![next, id],
            )?;
        }
    }
    get_by_id(conn, id)
}

/// Удаляет правило. Созданные ранее операции не трогаются.
pub fn delete(conn: &Connection, id: i64) -> MonetaResult<bool> {
    let affected = conn.execute(
        "DELETE FROM recurring_transactions WHERE id = ?1",
        params![id],
    )?;
    Ok(affected > 0)
}

/// Сдвигает дату на один шаг частоты. Длина месяца учитывается
/// (31 января → 28/29 февраля). Для правил вида «каждое 31-е число»
/// используйте `advance_anchored` — он помнит исходный день месяца.
pub fn advance_date(date: &str, frequency: &str) -> MonetaResult<String> {
    advance_anchored(date, frequency, None)
}

/// Сдвигает дату с «якорным» днём месяца/года: правило, созданное на 31-е
/// число, после короткого февраля снова списывается 31-го, а не 28-го.
/// Публично: финансовый календарь и прогноз перебирают будущие даты
/// правил с тем же якорем.
pub fn advance_anchored(
    date: &str,
    frequency: &str,
    anchor_day: Option<u32>,
) -> MonetaResult<String> {
    match frequency {
        "daily" => Ok(crate::analytics::date_from_epoch(
            crate::analytics::days_from_epoch(date)? + 1,
        )),
        "weekly" => Ok(crate::analytics::date_from_epoch(
            crate::analytics::days_from_epoch(date)? + 7,
        )),
        "monthly" => {
            let (y, m, d) = civil(date)?;
            let (ny, nm) = shift_month(y, m, 1);
            let last = validation::days_in_month(ny as i32, nm);
            let wanted = anchor_day.map(|a| a.max(d)).unwrap_or(d);
            Ok(format!("{ny:04}-{nm:02}-{:02}", wanted.min(last)))
        }
        "yearly" => {
            let (y, m, d) = civil(date)?;
            let ny = y + 1;
            let last = validation::days_in_month(ny as i32, m);
            let wanted = anchor_day.map(|a| a.max(d)).unwrap_or(d);
            Ok(format!("{ny:04}-{:02}-{:02}", m, wanted.min(last)))
        }
        other => Err(MonetaError::msg(format!("Неизвестная частота: {other}"))),
    }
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
    Ok((year, month, day))
}

fn shift_month(year: i64, month: u32, delta: i64) -> (i64, u32) {
    let total = year * 12 + (month as i64 - 1) + delta;
    (total.div_euclid(12), (total.rem_euclid(12) + 1) as u32)
}

/// Создаёт операции за все наступившие даты активных правил.
///
/// Всё выполняется в одной транзакции: либо созданы все операции, либо ничего.
/// Возвращает число созданных операций.
pub fn materialize_due(conn: &Connection, today: &str) -> MonetaResult<usize> {
    validation::validate_date(today)?;
    conn.execute_batch("BEGIN")?;
    let result = (|| -> MonetaResult<usize> {
        let mut created = 0usize;
        let ids: Vec<i64> = {
            let mut stmt = conn.prepare(
                "SELECT id FROM recurring_transactions \
                 WHERE is_active = 1 AND next_date <= ?1 ORDER BY next_date",
            )?;
            let rows = stmt.query_map(params![today], |row| row.get::<_, i64>(0))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            out
        };
        for id in ids {
            let rule = get_by_id(conn, id)?;
            // Счёт правила; при его отсутствии — счёт по умолчанию.
            let account_id = crate::accounts::resolve_account(conn, rule.account_id)?;
            // Якорный день месяца из start_date: «каждое 31-е» остаётся 31-м
            // и после короткого февраля.
            let anchor = civil(&rule.start_date)
                .ok()
                .map(|(_, _, d)| d)
                .filter(|_| matches!(rule.frequency.as_str(), "monthly" | "yearly"));
            let mut next = rule.next_date.clone();
            while next.as_str() <= today {
                conn.execute(
                    "INSERT INTO transactions (type, category_id, account_id, amount_minor, \
                     transaction_date, note) VALUES (?1, ?2, ?6, ?3, ?4, ?5)",
                    params![
                        rule.tx_type,
                        rule.category_id,
                        rule.amount_minor,
                        next,
                        rule.note,
                        account_id
                    ],
                )?;
                created += 1;
                next = advance_anchored(&next, &rule.frequency, anchor)?;
            }
            conn.execute(
                "UPDATE recurring_transactions SET next_date=?1, \
                 updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?2",
                params![next, id],
            )?;
        }
        Ok(created)
    })();
    match result {
        Ok(n) => {
            conn.execute_batch("COMMIT")?;
            Ok(n)
        }
        Err(err) => {
            conn.execute_batch("ROLLBACK")?;
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::open_in_memory;

    fn category(conn: &Connection, name: &str) -> i64 {
        conn.query_row(
            "SELECT id FROM categories WHERE name=?1",
            params![name],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn input(
        tx_type: &str,
        cat: i64,
        amount: &str,
        frequency: &str,
        start: &str,
    ) -> RecurringInput {
        RecurringInput {
            tx_type: tx_type.to_string(),
            category_id: cat,
            amount_rubles: amount.to_string(),
            note: "регулярный".to_string(),
            frequency: frequency.to_string(),
            start_date: start.to_string(),
            account_id: None,
        }
    }

    #[test]
    fn create_list_update_pause_delete() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        let rule = create(
            &conn,
            &input("expense", food, "3000", "monthly", "2026-12-01"),
        )
        .unwrap();
        assert_eq!(rule.next_date, "2026-12-01");
        assert!(rule.is_active);
        assert_eq!(rule.category_name, "Продукты");

        let paused = set_active(&conn, rule.id, false, None).unwrap();
        assert!(!paused.is_active);

        // Правка при приостановленном правиле: частота меняется, дата
        // следующего списания пересчитывается вперёд от прежнего расписания
        // (2026-12-01 → ближайшая будущая дата с недельной частотой).
        let updated = update(
            &conn,
            rule.id,
            &input("expense", food, "3500", "weekly", "2026-12-15"),
            "2026-12-10",
        )
        .unwrap();
        assert_eq!(updated.amount_minor, 350_000);
        assert_eq!(updated.frequency, "weekly");
        // 2026-12-01 уже наступила к 2026-12-10: считаем вперёд от неё
        // недельными шагами → первое будущее списание 2026-12-15+ … нет:
        // от 01.12 шагами по 7 дней: 08.12, 15.12 — 15.12 > 10.12, стоп.
        assert_eq!(updated.next_date, "2026-12-15");
        // Частота обновилась, но правило так и осталось приостановленным.
        assert!(!updated.is_active);

        assert!(set_active(&conn, rule.id, true, None).unwrap().is_active);
        assert!(delete(&conn, rule.id).unwrap());
        assert!(list(&conn).unwrap().is_empty());
    }

    #[test]
    fn input_validation() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        let salary = category(&conn, "Зарплата");
        assert!(create(
            &conn,
            &input("expense", salary, "10", "daily", "2026-12-01")
        )
        .is_err());
        assert!(create(&conn, &input("expense", food, "0", "daily", "2026-12-01")).is_err());
        assert!(create(&conn, &input("expense", food, "10", "hourly", "2026-12-01")).is_err());
        assert!(create(&conn, &input("expense", food, "10", "daily", "2026-13-01")).is_err());
        assert!(create(&conn, &input("expense", 999, "10", "daily", "2026-12-01")).is_err());
    }

    #[test]
    fn monthly_materialize_with_clamp() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        // Правило с 31 января: февральская дата клампится к 28.
        create(
            &conn,
            &input("expense", food, "500", "monthly", "2026-01-31"),
        )
        .unwrap();
        let created = materialize_due(&conn, "2026-03-15").unwrap();
        // 31.01, 28.02 — две операции (15.03 ещё не наступило).
        assert_eq!(created, 2);
        let dates: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT transaction_date FROM transactions ORDER BY id")
                .unwrap();
            let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
            rows.map(|r| r.unwrap()).collect()
        };
        assert_eq!(dates, vec!["2026-01-31", "2026-02-28"]);
        // Следующее списание — 31 марта (день месяца восстанавливается).
        let rules = list(&conn).unwrap();
        assert_eq!(rules[0].next_date, "2026-03-31");
    }

    #[test]
    fn weekly_and_daily_materialize() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        create(
            &conn,
            &input("expense", food, "100", "weekly", "2026-12-01"),
        )
        .unwrap();
        let created = materialize_due(&conn, "2026-12-15").unwrap();
        // 01, 08, 15 декабря.
        assert_eq!(created, 3);
        let next = list(&conn).unwrap()[0].next_date.clone();
        assert_eq!(next, "2026-12-22");

        create(&conn, &input("expense", food, "10", "daily", "2026-12-10")).unwrap();
        let created = materialize_due(&conn, "2026-12-12").unwrap();
        assert_eq!(created, 3); // 10, 11 и 12 декабря
    }

    #[test]
    fn paused_rules_are_not_materialized() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        let rule = create(&conn, &input("expense", food, "100", "daily", "2026-12-01")).unwrap();
        set_active(&conn, rule.id, false, None).unwrap();
        assert_eq!(materialize_due(&conn, "2026-12-10").unwrap(), 0);
        // Возобновление с датой пропускает пропущенные дни: операции
        // задним числом не создаются, следующее списание — в будущем.
        let resumed = set_active(&conn, rule.id, true, Some("2026-12-10")).unwrap();
        assert_eq!(resumed.next_date, "2026-12-11");
        assert_eq!(materialize_due(&conn, "2026-12-10").unwrap(), 0);
        assert_eq!(list(&conn).unwrap()[0].next_date, "2026-12-11");
    }

    #[test]
    fn yearly_advance_handles_leap_day() {
        assert_eq!(advance_date("2024-02-29", "yearly").unwrap(), "2025-02-28");
        assert_eq!(advance_date("2026-12-01", "yearly").unwrap(), "2027-12-01");
        assert_eq!(advance_date("2026-01-31", "monthly").unwrap(), "2026-02-28");
        assert_eq!(advance_date("2024-01-31", "monthly").unwrap(), "2024-02-29");
    }

    /// Д-1: правка правила не откатывает дату следующего списания и не
    /// создаёт операции задним числом за пропущенные месяцы.
    #[test]
    fn edit_does_not_backfill_or_rewind_next_date() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        // Правило с 1 сентября, операции за сентябрь–ноябрь уже созданы.
        let rule = create(
            &conn,
            &input("expense", food, "3000", "monthly", "2026-09-01"),
        )
        .unwrap();
        materialize_due(&conn, "2026-11-15").unwrap(); // сен, окт, ноя
        let next_before = list(&conn).unwrap()[0].next_date.clone();
        assert_eq!(next_before, "2026-12-01");

        // Пользователь правит сумму и категорию (частота та же):
        // дата следующего списания не должна сдвинуться к дате начала.
        let updated = update(
            &conn,
            rule.id,
            &input("expense", food, "3500", "monthly", "2026-09-01"),
            "2026-11-15",
        )
        .unwrap();
        assert_eq!(updated.next_date, "2026-12-01");
        // materialize не создаёт ничего нового до наступления даты.
        assert_eq!(materialize_due(&conn, "2026-11-30").unwrap(), 0);

        // Смена частоты: считаем вперёд от текущего расписания, не назад.
        let switched = update(
            &conn,
            rule.id,
            &input("expense", food, "3500", "weekly", "2026-09-01"),
            "2026-11-15",
        )
        .unwrap();
        // От 2026-12-01 назад к последней наступившей недельной дате:
        // ближайшее будущее после 15.11 при шаге от 01.12 — 2026-12-01
        // уже в будущем, поэтому остаётся как есть.
        assert_eq!(switched.next_date, "2026-12-01");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            count, 3,
            "правка не должна создавать операции задним числом"
        );
    }
}
