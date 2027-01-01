//! Сценарии финансового моделирования («Сценарии»).
//!
//! Инструмент «что если»: накопление, досрочное погашение кредита,
//! планирование крупной покупки и изменение расходов. Все расчёты
//! строятся на реальных данных пользователя (остаток записи, ставка,
//! история операций) и явно заданных предположениях; вымышленные
//! финансовые условия не подставляются. Сценарии ничего не пишут в
//! базу: фактический баланс и история операций не изменяются.
//!
//! Модель кредита в Moneta — ручные платежи с явным разделением на тело
//! и проценты, поэтому симуляция досрочного погашения использует
//! классическую схему «проценты за месяц от остатка, платёж гасит их
//! первым»: это явное предположение, а не гарантия банка.

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use crate::error::{MonetaError, MonetaResult};
use crate::validation;

// ---------- 1. Накопление ----------

#[derive(Debug, Deserialize)]
pub struct SavingsScenarioInput {
    pub goal_amount_rubles: String,
    pub initial_amount_rubles: String,
    pub monthly_deposit_rubles: String,
    /// Дата, к которой хочется накопить (опционально).
    pub deadline: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SavingsScenarioResult {
    /// Цель, начальная сумма и пополнение в копейках.
    pub goal_minor: i64,
    pub initial_minor: i64,
    pub monthly_minor: i64,
    /// Сколько месяцев пополнений нужно (0 — цель уже достигнута).
    pub months_needed: i64,
    /// Дата достижения при заданном пополнении.
    pub reach_date: String,
    /// Если задан дедлайн: сколько нужно откладывать в месяц.
    pub required_monthly_minor: Option<i64>,
    /// Если задан дедлайн: сколько не хватит при текущем пополнении.
    pub short_by_minor: Option<i64>,
}

pub fn savings_scenario(input: &SavingsScenarioInput) -> MonetaResult<SavingsScenarioResult> {
    let goal = validation::parse_amount(&input.goal_amount_rubles)?;
    let initial = validation::parse_amount(&input.initial_amount_rubles)?;
    let monthly = validation::parse_amount(&input.monthly_deposit_rubles)?;
    if goal <= 0 {
        return Err(MonetaError::msg("Цель должна быть больше нуля"));
    }
    if initial >= goal {
        return Err(MonetaError::msg(
            "Начальная сумма уже не меньше цели: сценарий не нужен",
        ));
    }

    let months_needed = if monthly > 0 {
        (goal - initial + monthly - 1) / monthly
    } else {
        // Пополнения нет — дойти можно только «сами по себе»: цель недостижима.
        0
    };

    let today = today_local_default();
    let reach_date = crate::analytics::date_from_epoch(
        crate::analytics::days_from_epoch(&today)? + months_needed * 30, // оценка: месяц ≈ 30 дней
    );

    let mut required_monthly = None;
    let mut short_by = None;
    if let Some(deadline) = &input.deadline {
        validation::validate_date(deadline)?;
        let days_left = (crate::analytics::days_from_epoch(deadline)?
            - crate::analytics::days_from_epoch(&today)?)
        .max(0);
        let months_left = ((days_left + 29) / 30).max(1);
        let remaining = goal - initial;
        required_monthly = Some((remaining + months_left - 1) / months_left);
        if monthly > 0 {
            let accumulated = initial + monthly * months_left;
            short_by = Some((goal - accumulated).max(0));
        } else {
            short_by = Some(remaining);
        }
    }

    Ok(SavingsScenarioResult {
        goal_minor: goal,
        initial_minor: initial,
        monthly_minor: monthly,
        months_needed,
        reach_date,
        required_monthly_minor: required_monthly,
        short_by_minor: short_by,
    })
}

// ---------- 2. Досрочное погашение кредита ----------

#[derive(Debug, Deserialize)]
pub struct EarlyRepaymentInput {
    pub debt_id: i64,
    /// Дополнительная сумма к ежемесячному платежу.
    pub extra_payment_rubles: String,
}

#[derive(Debug, Serialize)]
pub struct RepaymentPlan {
    pub months: i64,
    pub total_interest_minor: i64,
    pub end_date: String,
}

#[derive(Debug, Serialize)]
pub struct EarlyRepaymentResult {
    pub debt_name: String,
    pub remaining_minor: i64,
    pub annual_rate_percent: f64,
    pub payment_minor: i64,
    pub extra_minor: i64,
    pub baseline: RepaymentPlan,
    pub with_extra: RepaymentPlan,
    pub interest_saved_minor: i64,
    pub months_saved: i64,
    /// Предупреждение, если платежа не хватает даже на проценты.
    pub warning: Option<String>,
}

/// Симуляция погашения: каждый месяц начисляются проценты от остатка
/// (ставка / 12), платёж сначала гасит проценты, остаток идёт в тело.
/// Явное предположение сценария, не обещание банка.
fn simulate_repayment(
    remaining: i64,
    rate_bp: i64,
    payment: i64,
    today: &str,
) -> MonetaResult<RepaymentPlan> {
    let mut balance = remaining;
    let mut total_interest = 0i64;
    let mut months = 0i64;
    let monthly_rate_num = rate_bp; // bp за год → bp/12 за месяц
    while balance > 0 && months < 12 * 30 {
        // Проценты за месяц: balance × годовая ставка (в сотых процента) / 1200.
        // Ставка хранится в сотых процента (2400 = 24%), поэтому месяц —
        // rate_bp / 100 / 12: balance * rate_bp / 120_000.
        let interest = balance * monthly_rate_num / 120_000;
        total_interest += interest;
        let to_principal = payment - interest;
        if to_principal <= 0 {
            // Платёж не покрывает даже проценты: долг не гасится.
            return Ok(RepaymentPlan {
                months: -1,
                total_interest_minor: total_interest,
                end_date: today.to_string(),
            });
        }
        balance -= to_principal;
        months += 1;
    }
    let end =
        crate::analytics::date_from_epoch(crate::analytics::days_from_epoch(today)? + months * 30);
    Ok(RepaymentPlan {
        months,
        total_interest_minor: total_interest,
        end_date: end,
    })
}

pub fn early_repayment_scenario(
    conn: &Connection,
    input: &EarlyRepaymentInput,
) -> MonetaResult<EarlyRepaymentResult> {
    let extra = validation::parse_amount(&input.extra_payment_rubles)?;
    let debts = crate::debts::list(conn)?;
    let debt = debts
        .into_iter()
        .find(|d| d.id == input.debt_id)
        .ok_or_else(|| MonetaError::msg("Запись не найдена"))?;
    if debt.kind != "bank_credit" && debt.kind != "personal_debt" {
        return Err(MonetaError::msg(
            "Досрочное погашение моделируется для кредита или личного долга",
        ));
    }
    if debt.status != "active" {
        return Err(MonetaError::msg("Запись уже завершена или в архиве"));
    }
    let remaining = debt.remaining_minor;
    if remaining <= 0 {
        return Err(MonetaError::msg("Долг уже погашен"));
    }
    let payment = debt.payment_minor.unwrap_or(remaining / 12);
    if payment <= 0 {
        return Err(MonetaError::msg("Обязательный платёж не задан"));
    }

    let today = today_local_default();
    let baseline = simulate_repayment(remaining, debt.annual_rate_bp, payment, &today)?;
    let with_extra = simulate_repayment(remaining, debt.annual_rate_bp, payment + extra, &today)?;

    let warning = if baseline.months < 0 {
        Some(
            "Обязательного платежа не хватает даже на проценты: долг не погасится. \
             Увеличьте платёж в карточке записи."
                .to_string(),
        )
    } else {
        None
    };

    let interest_saved = if baseline.months < 0 || with_extra.months < 0 {
        0
    } else {
        baseline.total_interest_minor - with_extra.total_interest_minor
    };
    let months_saved = if baseline.months < 0 || with_extra.months < 0 {
        0
    } else {
        baseline.months - with_extra.months
    };

    Ok(EarlyRepaymentResult {
        debt_name: debt.name.clone(),
        remaining_minor: remaining,
        annual_rate_percent: debt.annual_rate_percent,
        payment_minor: payment,
        extra_minor: extra,
        baseline,
        with_extra,
        interest_saved_minor: interest_saved,
        months_saved,
        warning,
    })
}

// ---------- 3. Крупная покупка ----------

#[derive(Debug, Deserialize)]
pub struct PurchaseScenarioInput {
    pub price_rubles: String,
    /// Желаемый размер накоплений к дате покупки (может быть меньше цены).
    pub target_savings_rubles: String,
    /// Предполагаемая дата покупки.
    pub date: String,
    /// Сколько откладывается в месяц.
    pub monthly_deposit_rubles: String,
}

#[derive(Debug, Serialize)]
pub struct PurchaseScenarioResult {
    pub price_minor: i64,
    pub target_minor: i64,
    pub monthly_minor: i64,
    pub purchase_date: String,
    /// Сколько месяцев до покупки.
    pub months_left: i64,
    /// Накопится к дате при текущем пополнении.
    pub saved_by_date_minor: i64,
    /// Сколько не хватит до желаемых накоплений.
    pub short_by_minor: i64,
    /// Сколько нужно откладывать в месяц, чтобы успеть.
    pub required_monthly_minor: i64,
    /// Средний остаток месяца за последние 3 полных месяца (доход − расход):
    /// реальная оценка «сколько реально откладывается».
    pub actual_monthly_savings_minor: i64,
    pub feasible: bool,
}

pub fn purchase_scenario(
    conn: &Connection,
    input: &PurchaseScenarioInput,
) -> MonetaResult<PurchaseScenarioResult> {
    let price = validation::parse_amount(&input.price_rubles)?;
    let target = validation::parse_amount(&input.target_savings_rubles)?;
    let monthly = validation::parse_amount(&input.monthly_deposit_rubles)?;
    validation::validate_date(&input.date)?;
    if price <= 0 {
        return Err(MonetaError::msg("Стоимость должна быть больше нуля"));
    }
    let today = today_local_default();
    if input.date.as_str() <= today.as_str() {
        return Err(MonetaError::msg("Дата покупки должна быть в будущем"));
    }
    let days_left = crate::analytics::days_from_epoch(&input.date)?
        - crate::analytics::days_from_epoch(&today)?;
    let months_left = ((days_left + 29) / 30).max(1);
    let saved_by = monthly * months_left;
    let short_by = (target - saved_by).max(0);
    let required = (target + months_left - 1) / months_left;
    let actual = average_monthly_savings(conn)?;

    Ok(PurchaseScenarioResult {
        price_minor: price,
        target_minor: target,
        monthly_minor: monthly,
        purchase_date: input.date.clone(),
        months_left,
        saved_by_date_minor: saved_by,
        short_by_minor: short_by,
        required_monthly_minor: required,
        actual_monthly_savings_minor: actual,
        feasible: short_by == 0,
    })
}

/// Средний «доход − расход» за три последних полных месяца.
fn average_monthly_savings(conn: &Connection) -> MonetaResult<i64> {
    let today = today_local_default();
    let this_month = &today[..7];
    let (y, m) = (
        this_month[..4].parse::<i64>().unwrap_or(2026),
        this_month[5..7].parse::<i64>().unwrap_or(12),
    );
    let prev_total = y * 12 + m - 1;
    let mut sum = 0i64;
    for back in 1..=3i64 {
        let total = prev_total - back;
        let year = total.div_euclid(12);
        let month = total.rem_euclid(12) + 1;
        let from = format!("{year:04}-{month:02}-01");
        let last = validation::days_in_month(year as i32, month as u32);
        let to = format!("{year:04}-{month:02}-{last:02}");
        let totals = crate::analytics::totals(conn, &from, &to)?;
        sum += totals.net_minor;
    }
    Ok(sum / 3)
}

// ---------- 4. Изменение расходов ----------

#[derive(Debug, Deserialize)]
pub struct ExpenseChangeInput {
    pub category_id: i64,
    /// Процент изменения категории: −80 уменьшение, +50 рост.
    pub change_percent: f64,
    /// Горизонт оценки в месяцах (1..24).
    pub months: i64,
}

#[derive(Debug, Serialize)]
pub struct ExpenseChangeResult {
    pub category_name: String,
    pub icon: String,
    pub color: String,
    /// Средние расходы категории за 3 последних полных месяца.
    pub category_avg_monthly_minor: i64,
    /// Новые расходы в месяц после изменения.
    pub new_monthly_minor: i64,
    /// Изменение в месяц (со знаком).
    pub monthly_delta_minor: i64,
    /// Суммарный эффект за горизонт (со знаком).
    pub total_delta_minor: i64,
}

pub fn expense_change_scenario(
    conn: &Connection,
    input: &ExpenseChangeInput,
) -> MonetaResult<ExpenseChangeResult> {
    if !(-100.0..=500.0).contains(&input.change_percent) || input.change_percent == 0.0 {
        return Err(MonetaError::msg(
            "Изменение задаётся в процентах от −100 до 500 и не равно нулю",
        ));
    }
    if !(1..=24).contains(&input.months) {
        return Err(MonetaError::msg("Горизонт оценки — от 1 до 24 месяцев"));
    }
    let (name, icon, color): (String, String, String) = conn
        .query_row(
            "SELECT name, icon, color FROM categories WHERE id = ?1",
            params![input.category_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|_| MonetaError::msg("Категория не найдена"))?;

    let today = today_local_default();
    let this_month = &today[..7];
    let y: i64 = this_month[..4].parse().unwrap_or(2026);
    let m: i64 = this_month[5..7].parse().unwrap_or(12);
    let prev_total = y * 12 + m - 1;
    let mut sum = 0i64;
    for back in 1..=3i64 {
        let total = prev_total - back;
        let year = total.div_euclid(12);
        let month = total.rem_euclid(12) + 1;
        let from = format!("{year:04}-{month:02}-01");
        let last = validation::days_in_month(year as i32, month as u32);
        let to = format!("{year:04}-{month:02}-{last:02}");
        let shares = crate::analytics::category_shares(conn, &from, &to, "expense")?;
        sum += shares
            .iter()
            .filter(|s| s.category_id == input.category_id)
            .map(|s| s.amount_minor)
            .sum::<i64>();
    }
    let avg = sum / 3;
    let monthly_delta = avg * input.change_percent as i64 / 100;
    Ok(ExpenseChangeResult {
        category_name: name,
        icon,
        color,
        category_avg_monthly_minor: avg,
        new_monthly_minor: avg + monthly_delta,
        monthly_delta_minor: monthly_delta,
        total_delta_minor: monthly_delta * input.months,
    })
}

/// Сегодняшняя дата внутри ядра (команды Tauri передают локальную, но
/// сценарии — чистые функции без состояния).
#[cfg(not(test))]
fn today_local_default() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    crate::analytics::date_from_epoch((secs / 86_400) as i64)
}

#[cfg(test)]
fn today_local_default() -> String {
    // Фиксируем границу года, чтобы три полных месяца всегда были октябрём–декабрём.
    "2027-01-01".into()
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
    fn savings_needs_months_and_deadline() {
        // Цель 100 000, старт 20 000, пополнение 10 000 → 8 месяцев.
        let input = SavingsScenarioInput {
            goal_amount_rubles: "100000".into(),
            initial_amount_rubles: "20000".into(),
            monthly_deposit_rubles: "10000".into(),
            deadline: None,
        };
        let result = savings_scenario(&input).unwrap();
        assert_eq!(result.months_needed, 8);
        assert!(result.required_monthly_minor.is_none());

        // С дедлайном: 10 месяцев → нужно 8 000 в месяц; при 10 000 нехватки нет.
        let input = SavingsScenarioInput {
            goal_amount_rubles: "100000".into(),
            initial_amount_rubles: "20000".into(),
            monthly_deposit_rubles: "10000".into(),
            deadline: Some("2027-10-01".into()),
        };
        let result = savings_scenario(&input).unwrap();
        assert_eq!(result.required_monthly_minor, Some(800_000));
        assert_eq!(result.short_by_minor, Some(0));

        // Некорректный вход отклоняется.
        let bad = SavingsScenarioInput {
            goal_amount_rubles: "0".into(),
            initial_amount_rubles: "20000".into(),
            monthly_deposit_rubles: "10000".into(),
            deadline: None,
        };
        assert!(savings_scenario(&bad).is_err());
    }

    #[test]
    fn early_repayment_saves_interest() {
        let conn = open_in_memory().unwrap();
        let debt = crate::debts::create(
            &conn,
            &crate::debts::DebtInput {
                kind: "bank_credit".into(),
                name: "Потребкредит".into(),
                person: "".into(),
                principal_rubles: "120000".into(),
                annual_rate_percent: "24".into(),
                start_date: "2026-01-01".into(),
                payment_day: Some(10),
                payment_rubles: Some("10000".to_string()),
                note: "".into(),
                icon: "".into(),
                color: "".into(),
                account_id: None,
            },
        )
        .unwrap();

        let input = EarlyRepaymentInput {
            debt_id: debt.id,
            extra_payment_rubles: "5000".into(),
        };
        let result = early_repayment_scenario(&conn, &input).unwrap();
        assert_eq!(result.remaining_minor, 12_000_000);
        assert_eq!(result.payment_minor, 1_000_000);
        assert_eq!(result.extra_minor, 500_000);
        // С доплатой срок короче и процентов меньше.
        assert!(result.with_extra.months < result.baseline.months);
        assert!(result.interest_saved_minor > 0);
        assert_eq!(
            result.months_saved,
            result.baseline.months - result.with_extra.months
        );
        assert!(result.warning.is_none());
    }

    #[test]
    fn early_repayment_rejects_non_credit() {
        let conn = open_in_memory().unwrap();
        let deposit = crate::debts::create(
            &conn,
            &crate::debts::DebtInput {
                kind: "deposit".into(),
                name: "Вклад".into(),
                person: "".into(),
                principal_rubles: "50000".into(),
                annual_rate_percent: "10".into(),
                start_date: "2026-01-01".into(),
                payment_day: None,
                payment_rubles: None,
                note: "".into(),
                icon: "".into(),
                color: "".into(),
                account_id: None,
            },
        )
        .unwrap();
        let input = EarlyRepaymentInput {
            debt_id: deposit.id,
            extra_payment_rubles: "1000".into(),
        };
        assert!(early_repayment_scenario(&conn, &input).is_err());
    }

    #[test]
    fn purchase_compares_with_real_savings() {
        let conn = open_in_memory().unwrap();
        let salary = category(&conn, "Зарплата");
        let food = category(&conn, "Продукты");
        // За три прошлых месяца: +10 000 чистыми в месяц.
        for month in ["2026-10", "2026-11", "2026-12"] {
            tx(&conn, "income", salary, "40000", &format!("{month}-10"));
            tx(&conn, "expense", food, "30000", &format!("{month}-15"));
        }
        let input = PurchaseScenarioInput {
            price_rubles: "90000".into(),
            target_savings_rubles: "90000".into(),
            // Далёкая дата: число месяцев не зависит от текущей даты теста.
            date: "2035-01-01".into(),
            monthly_deposit_rubles: "10000".into(),
        };
        let result = purchase_scenario(&conn, &input).unwrap();
        // 10 000 ₽ в месяц за ~8 лет уверенно набирает 90 000 ₽.
        assert_eq!(
            result.saved_by_date_minor,
            result.monthly_minor * result.months_left
        );
        assert!(result.months_left >= 9);
        assert_eq!(result.short_by_minor, 0);
        assert!(result.feasible);
        assert_eq!(
            result.required_monthly_minor,
            (9_000_000 + result.months_left - 1) / result.months_left
        );
        assert_eq!(result.actual_monthly_savings_minor, 1_000_000);
    }

    #[test]
    fn expense_change_scales_category_average() {
        let conn = open_in_memory().unwrap();
        let food = category(&conn, "Продукты");
        for month in ["2026-10", "2026-11", "2026-12"] {
            tx(&conn, "expense", food, "10000", &format!("{month}-15"));
        }
        let input = ExpenseChangeInput {
            category_id: food,
            change_percent: -30.0,
            months: 12,
        };
        let result = expense_change_scenario(&conn, &input).unwrap();
        assert_eq!(result.category_avg_monthly_minor, 1_000_000);
        assert_eq!(result.monthly_delta_minor, -300_000);
        assert_eq!(result.new_monthly_minor, 700_000);
        assert_eq!(result.total_delta_minor, -3_600_000);
    }
}
