//! IPC-команды Tauri — тонкая обвязка над `moneta-core`.
//!
//! Каждая команда: берёт блокировку БД, вызывает доменную функцию и
//! возвращает `Result<T, ErrorPayload>`, где сообщение ошибки уже на русском.

use tauri::State;

use moneta_core::accounts::{self, AccountInput, TransferInput};
use moneta_core::categories::{self, CategoryInput};
use moneta_core::csv_io::{self, ImportPreview, ImportResult};
use moneta_core::debts::{self, DebtInput, DebtPaymentInput};
use moneta_core::error::{ErrorPayload, MonetaResult};
use moneta_core::goals::{self, GoalInput};
use moneta_core::recurring::{self, RecurringInput};
use moneta_core::settings::AppSettings;
use moneta_core::transactions::{TransactionFilter, TransactionInput};
use moneta_core::{analytics, backup, budget, MonetaError};

use crate::state::AppState;

/// Вызывает `f` с подключением к базе под мьютексом.
fn with_db<T, F>(state: &State<'_, AppState>, f: F) -> Result<T, ErrorPayload>
where
    F: FnOnce(&rusqlite::Connection) -> MonetaResult<T>,
{
    let guard = state
        .db
        .lock()
        .map_err(|_| MonetaError::msg("База данных недоступна (внутренняя ошибка блокировки)"))?;
    f(&guard).map_err(ErrorPayload::from)
}

/// Сегодняшняя дата в локальном часовом поясе пользователя (YYYY-MM-DD).
///
/// Календарные даты регулярных платежей, закрытия долгов и прогнозов не
/// должны зависеть от UTC: восточнее UTC+0 «сегодня» наступает в полночь
/// по местному времени, а не в 00:00 UTC — иначе списание за новую дату
/// появлялось бы в первые часы утра (для МСК — после 03:00). Часовой пояс
/// и переходы на летнее/зимнее время обрабатывает chrono.
///
/// Сама логика расписаний живёт в moneta-core и работает со строками
/// YYYY-MM-DD; здесь вычисляется только «сегодня».
pub fn today_local() -> String {
    chrono::Local::now()
        .date_naive()
        .format("%Y-%m-%d")
        .to_string()
}

// ---------- Операции ----------

#[tauri::command]
pub fn list_transactions(
    state: State<'_, AppState>,
    filter: Option<TransactionFilter>,
) -> Result<Vec<moneta_core::transactions::Transaction>, ErrorPayload> {
    let filter = filter.unwrap_or_default();
    with_db(&state, |conn| {
        moneta_core::transactions::list(conn, &filter)
    })
}

/// Постраничная история операций: фильтры применяются до пагинации,
/// сортировка стабильна (дата ↓, id ↓), итоги — по всему отфильтрованному
/// набору, а не по загруженной странице. limit по умолчанию 50, максимум 200.
#[tauri::command]
pub fn list_transactions_page(
    state: State<'_, AppState>,
    filter: Option<TransactionFilter>,
    limit: Option<i64>,
    offset: Option<i64>,
) -> Result<moneta_core::transactions::TransactionPage, ErrorPayload> {
    let filter = filter.unwrap_or_default();
    with_db(&state, |conn| {
        moneta_core::transactions::list_page(conn, &filter, limit, offset)
    })
}

/// Итоги (количество, доходы, расходы) по всему отфильтрованному набору
/// операций — для строки «Найдено» без загрузки строк.
#[tauri::command]
pub fn transactions_filter_totals(
    state: State<'_, AppState>,
    filter: Option<TransactionFilter>,
) -> Result<moneta_core::transactions::FilterTotals, ErrorPayload> {
    let filter = filter.unwrap_or_default();
    with_db(&state, |conn| {
        moneta_core::transactions::filter_totals(conn, &filter)
    })
}

#[tauri::command]
pub fn create_transaction(
    state: State<'_, AppState>,
    input: TransactionInput,
) -> Result<moneta_core::transactions::Transaction, ErrorPayload> {
    with_db(&state, |conn| {
        moneta_core::transactions::create(conn, &input)
    })
}

#[tauri::command]
pub fn update_transaction(
    state: State<'_, AppState>,
    id: i64,
    input: TransactionInput,
) -> Result<moneta_core::transactions::Transaction, ErrorPayload> {
    with_db(&state, |conn| {
        moneta_core::transactions::update(conn, id, &input)
    })
}

#[tauri::command]
pub fn delete_transaction(state: State<'_, AppState>, id: i64) -> Result<bool, ErrorPayload> {
    with_db(&state, |conn| moneta_core::transactions::delete(conn, id))
}

/// Автокатегории: подсказка категории по истории заметок (П-18).
#[tauri::command]
pub fn suggest_category(
    state: State<'_, AppState>,
    tx_type: String,
    note: String,
    account_id: Option<i64>,
) -> Result<Option<moneta_core::transactions::CategorySuggestion>, ErrorPayload> {
    with_db(&state, |conn| {
        moneta_core::transactions::suggest_category(conn, &tx_type, &note, account_id)
    })
}

// ---------- Счета и переводы ----------

#[tauri::command]
pub fn list_accounts(
    state: State<'_, AppState>,
    include_archived: Option<bool>,
) -> Result<Vec<accounts::Account>, ErrorPayload> {
    with_db(&state, |conn| {
        accounts::list(conn, include_archived.unwrap_or(false))
    })
}

#[tauri::command]
pub fn create_account(
    state: State<'_, AppState>,
    input: AccountInput,
) -> Result<accounts::Account, ErrorPayload> {
    with_db(&state, |conn| accounts::create(conn, &input))
}

#[tauri::command]
pub fn update_account(
    state: State<'_, AppState>,
    id: i64,
    input: AccountInput,
) -> Result<accounts::Account, ErrorPayload> {
    with_db(&state, |conn| accounts::update(conn, id, &input))
}

#[tauri::command]
pub fn delete_account_check(
    state: State<'_, AppState>,
    id: i64,
) -> Result<categories::DeleteCheck, ErrorPayload> {
    with_db(&state, |conn| accounts::delete_check(conn, id))
}

#[tauri::command]
pub fn delete_account(state: State<'_, AppState>, id: i64) -> Result<bool, ErrorPayload> {
    with_db(&state, |conn| accounts::delete(conn, id))
}

/// Скрывает счёт из интерфейсов (история остаётся на счёте).
#[tauri::command]
pub fn set_account_archived(
    state: State<'_, AppState>,
    id: i64,
    archived: bool,
) -> Result<accounts::Account, ErrorPayload> {
    with_db(&state, |conn| accounts::set_archived(conn, id, archived))
}

#[tauri::command]
pub fn create_transfer(
    state: State<'_, AppState>,
    input: TransferInput,
) -> Result<accounts::Transfer, ErrorPayload> {
    with_db(&state, |conn| accounts::create_transfer(conn, &input))
}

#[tauri::command]
pub fn list_transfers(state: State<'_, AppState>) -> Result<Vec<accounts::Transfer>, ErrorPayload> {
    with_db(&state, accounts::list_transfers)
}

#[tauri::command]
pub fn delete_transfer(state: State<'_, AppState>, id: i64) -> Result<bool, ErrorPayload> {
    with_db(&state, |conn| accounts::delete_transfer(conn, id))
}

// ---------- Категории ----------

#[tauri::command]
pub fn list_categories(
    state: State<'_, AppState>,
    cat_type: Option<String>,
) -> Result<Vec<moneta_core::categories::Category>, ErrorPayload> {
    with_db(&state, |conn| match cat_type.as_deref() {
        Some(t) if !t.is_empty() => categories::list_visible(conn, t),
        _ => categories::list(conn),
    })
}

#[tauri::command]
pub fn create_category(
    state: State<'_, AppState>,
    input: CategoryInput,
) -> Result<moneta_core::categories::Category, ErrorPayload> {
    with_db(&state, |conn| categories::create(conn, &input))
}

#[tauri::command]
pub fn update_category(
    state: State<'_, AppState>,
    id: i64,
    input: CategoryInput,
) -> Result<moneta_core::categories::Category, ErrorPayload> {
    with_db(&state, |conn| categories::update(conn, id, &input))
}

#[tauri::command]
pub fn delete_category_check(
    state: State<'_, AppState>,
    id: i64,
) -> Result<moneta_core::categories::DeleteCheck, ErrorPayload> {
    with_db(&state, |conn| categories::delete_check(conn, id))
}

/// Скрывает или возвращает категорию в интерфейсах выбора.
#[tauri::command]
pub fn set_category_hidden(
    state: State<'_, AppState>,
    id: i64,
    hidden: bool,
) -> Result<moneta_core::categories::Category, ErrorPayload> {
    with_db(&state, |conn| categories::set_hidden(conn, id, hidden))
}

/// Удаляет категорию; операции (если есть) переносятся в `move_to`.
#[tauri::command]
pub fn delete_category(
    state: State<'_, AppState>,
    id: i64,
    move_to: Option<i64>,
) -> Result<(), ErrorPayload> {
    with_db(&state, |conn| {
        categories::delete_with_move(conn, id, move_to)
    })
}

// ---------- Аналитика ----------

#[tauri::command]
pub fn analytics_totals(
    state: State<'_, AppState>,
    date_from: String,
    date_to: String,
) -> Result<analytics::PeriodTotals, ErrorPayload> {
    with_db(&state, |conn| analytics::totals(conn, &date_from, &date_to))
}

#[tauri::command]
pub fn category_shares(
    state: State<'_, AppState>,
    date_from: String,
    date_to: String,
    tx_type: Option<String>,
) -> Result<Vec<analytics::CategoryShare>, ErrorPayload> {
    let tx_type = tx_type.unwrap_or_else(|| "expense".into());
    with_db(&state, |conn| {
        analytics::category_shares(conn, &date_from, &date_to, &tx_type)
    })
}

#[tauri::command]
pub fn trend(
    state: State<'_, AppState>,
    date_from: String,
    date_to: String,
    grouping: String,
) -> Result<Vec<analytics::TrendPoint>, ErrorPayload> {
    let grouping = match grouping.as_str() {
        "day" => analytics::Grouping::Day,
        "week" => analytics::Grouping::Week,
        "month" => analytics::Grouping::Month,
        other => {
            return Err(ErrorPayload {
                message: format!("Неизвестная группировка: {other}"),
            })
        }
    };
    with_db(&state, |conn| {
        analytics::trend(conn, &date_from, &date_to, grouping)
    })
}

#[tauri::command]
pub fn period_comparison(
    state: State<'_, AppState>,
    date_from: String,
    date_to: String,
) -> Result<analytics::PeriodComparison, ErrorPayload> {
    with_db(&state, |conn| {
        analytics::compare_with_previous(conn, &date_from, &date_to)
    })
}

// ---------- Бюджет ----------

#[tauri::command]
pub fn budget_overview(
    state: State<'_, AppState>,
    month: String,
) -> Result<budget::BudgetOverview, ErrorPayload> {
    with_db(&state, |conn| budget::overview(conn, &month))
}

#[tauri::command]
pub fn set_budget_total_limit(
    state: State<'_, AppState>,
    month: String,
    amount_rubles: String,
) -> Result<budget::BudgetOverview, ErrorPayload> {
    with_db(&state, |conn| {
        budget::set_total_limit(conn, &month, &amount_rubles)
    })
}

#[tauri::command]
pub fn category_budgets(
    state: State<'_, AppState>,
    month: String,
) -> Result<Vec<budget::CategoryBudget>, ErrorPayload> {
    with_db(&state, |conn| budget::category_budgets(conn, &month))
}

#[tauri::command]
pub fn set_category_budget_limit(
    state: State<'_, AppState>,
    month: String,
    category_id: i64,
    amount_rubles: String,
) -> Result<Vec<budget::CategoryBudget>, ErrorPayload> {
    with_db(&state, |conn| {
        budget::set_category_limit(conn, &month, category_id, &amount_rubles)
    })
}

// ---------- Запланированные операции и календарь ----------

/// Все запланированные операции (для управления в календаре).
#[tauri::command]
pub fn list_planned(
    state: State<'_, AppState>,
) -> Result<Vec<moneta_core::planned::PlannedOperation>, ErrorPayload> {
    let today = today_local();
    with_db(&state, |conn| moneta_core::planned::list(conn, &today))
}

#[tauri::command]
pub fn create_planned(
    state: State<'_, AppState>,
    input: moneta_core::planned::PlannedInput,
) -> Result<moneta_core::planned::PlannedOperation, ErrorPayload> {
    with_db(&state, |conn| moneta_core::planned::create(conn, &input))
}

#[tauri::command]
pub fn update_planned(
    state: State<'_, AppState>,
    id: i64,
    input: moneta_core::planned::PlannedInput,
) -> Result<moneta_core::planned::PlannedOperation, ErrorPayload> {
    with_db(&state, |conn| {
        moneta_core::planned::update(conn, id, &input)
    })
}

#[tauri::command]
pub fn delete_planned(state: State<'_, AppState>, id: i64) -> Result<bool, ErrorPayload> {
    with_db(&state, |conn| moneta_core::planned::delete(conn, id))
}

/// Смена статуса вручную: «ожидается» ↔ «отменено». Выполнение — только
/// через confirm_planned, оно создаёт фактическую операцию.
#[tauri::command]
pub fn set_planned_status(
    state: State<'_, AppState>,
    id: i64,
    status: String,
) -> Result<moneta_core::planned::PlannedOperation, ErrorPayload> {
    with_db(&state, |conn| {
        moneta_core::planned::set_status(conn, id, &status)
    })
}

/// Подтверждение запланированной операции: создаёт фактическую операцию
/// с локальной датой «сегодня» и помечает запись выполненной.
#[tauri::command]
pub fn confirm_planned(
    state: State<'_, AppState>,
    id: i64,
) -> Result<moneta_core::planned::PlannedOperation, ErrorPayload> {
    let today = today_local();
    with_db(&state, |conn| {
        moneta_core::planned::confirm(conn, id, &today)
    })
}

/// Финансовый календарь за период [from, to].
#[tauri::command]
pub fn calendar_range(
    state: State<'_, AppState>,
    date_from: String,
    date_to: String,
) -> Result<moneta_core::calendar::CalendarResult, ErrorPayload> {
    let today = today_local();
    with_db(&state, |conn| {
        moneta_core::calendar::build(conn, &date_from, &date_to, &today)
    })
}

/// Прогноз остатков на горизонт дней (1..=365).
#[tauri::command]
pub fn forecast_days(
    state: State<'_, AppState>,
    days: Option<i64>,
) -> Result<moneta_core::forecast::Forecast, ErrorPayload> {
    let today = today_local();
    let horizon = days.unwrap_or(30).clamp(1, 365);
    with_db(&state, |conn| {
        moneta_core::forecast::forecast(conn, &today, horizon)
    })
}

// ---------- Шаблоны операций ----------

#[tauri::command]
pub fn list_templates(
    state: State<'_, AppState>,
) -> Result<Vec<moneta_core::templates::OperationTemplate>, ErrorPayload> {
    with_db(&state, moneta_core::templates::list)
}

#[tauri::command]
pub fn create_template(
    state: State<'_, AppState>,
    input: moneta_core::templates::TemplateInput,
) -> Result<moneta_core::templates::OperationTemplate, ErrorPayload> {
    with_db(&state, |conn| moneta_core::templates::create(conn, &input))
}

#[tauri::command]
pub fn update_template(
    state: State<'_, AppState>,
    id: i64,
    input: moneta_core::templates::TemplateInput,
) -> Result<moneta_core::templates::OperationTemplate, ErrorPayload> {
    with_db(&state, |conn| {
        moneta_core::templates::update(conn, id, &input)
    })
}

#[tauri::command]
pub fn delete_template(state: State<'_, AppState>, id: i64) -> Result<bool, ErrorPayload> {
    with_db(&state, |conn| moneta_core::templates::delete(conn, id))
}

/// Применение шаблона: создаёт фактическую операцию на выбранную дату.
#[tauri::command]
pub fn apply_template(
    state: State<'_, AppState>,
    input: moneta_core::templates::ApplyTemplateInput,
) -> Result<moneta_core::transactions::Transaction, ErrorPayload> {
    with_db(&state, |conn| moneta_core::templates::apply(conn, &input))
}

// ---------- Правила автокатегоризации ----------

#[tauri::command]
pub fn list_categorization_rules(
    state: State<'_, AppState>,
) -> Result<Vec<moneta_core::rules::CategorizationRule>, ErrorPayload> {
    with_db(&state, moneta_core::rules::list)
}

#[tauri::command]
pub fn create_categorization_rule(
    state: State<'_, AppState>,
    input: moneta_core::rules::RuleInput,
) -> Result<moneta_core::rules::CategorizationRule, ErrorPayload> {
    with_db(&state, |conn| moneta_core::rules::create(conn, &input))
}

#[tauri::command]
pub fn update_categorization_rule(
    state: State<'_, AppState>,
    id: i64,
    input: moneta_core::rules::RuleInput,
) -> Result<moneta_core::rules::CategorizationRule, ErrorPayload> {
    with_db(&state, |conn| moneta_core::rules::update(conn, id, &input))
}

#[tauri::command]
pub fn set_categorization_rule_active(
    state: State<'_, AppState>,
    id: i64,
    active: bool,
) -> Result<moneta_core::rules::CategorizationRule, ErrorPayload> {
    with_db(&state, |conn| {
        moneta_core::rules::set_active(conn, id, active)
    })
}

#[tauri::command]
pub fn delete_categorization_rule(
    state: State<'_, AppState>,
    id: i64,
) -> Result<bool, ErrorPayload> {
    with_db(&state, |conn| moneta_core::rules::delete(conn, id))
}

// ---------- История изменений операций ----------

/// Журнал изменений операции (снимки «как было»).
#[tauri::command]
pub fn transaction_history(
    state: State<'_, AppState>,
    transaction_id: i64,
) -> Result<Vec<moneta_core::rules::TransactionHistoryEntry>, ErrorPayload> {
    with_db(&state, |conn| {
        moneta_core::rules::list_history(conn, transaction_id)
    })
}

// ---------- Анализ привычек ----------

/// Отчёт о финансовых привычках: динамика месяцев, растущие категории,
/// необычные операции, повторяющиеся траты, бюджет и итог.
#[tauri::command]
pub fn habits_report(
    state: State<'_, AppState>,
) -> Result<moneta_core::habits::HabitsReport, ErrorPayload> {
    let today = today_local();
    with_db(&state, |conn| {
        moneta_core::habits::habits_report(conn, &today)
    })
}

// ---------- Сценарии финансового моделирования ----------

/// Сценарий накопления к цели.
#[tauri::command]
pub fn scenario_savings(
    input: moneta_core::scenarios::SavingsScenarioInput,
) -> Result<moneta_core::scenarios::SavingsScenarioResult, ErrorPayload> {
    moneta_core::scenarios::savings_scenario(&input).map_err(ErrorPayload::from)
}

/// Сценарий досрочного погашения кредита или личного долга.
#[tauri::command]
pub fn scenario_early_repayment(
    state: State<'_, AppState>,
    input: moneta_core::scenarios::EarlyRepaymentInput,
) -> Result<moneta_core::scenarios::EarlyRepaymentResult, ErrorPayload> {
    with_db(&state, |conn| {
        moneta_core::scenarios::early_repayment_scenario(conn, &input)
    })
}

/// Сценарий планирования крупной покупки.
#[tauri::command]
pub fn scenario_purchase(
    state: State<'_, AppState>,
    input: moneta_core::scenarios::PurchaseScenarioInput,
) -> Result<moneta_core::scenarios::PurchaseScenarioResult, ErrorPayload> {
    with_db(&state, |conn| {
        moneta_core::scenarios::purchase_scenario(conn, &input)
    })
}

/// Сценарий изменения расходов по категории.
#[tauri::command]
pub fn scenario_expense_change(
    state: State<'_, AppState>,
    input: moneta_core::scenarios::ExpenseChangeInput,
) -> Result<moneta_core::scenarios::ExpenseChangeResult, ErrorPayload> {
    with_db(&state, |conn| {
        moneta_core::scenarios::expense_change_scenario(conn, &input)
    })
}

// ---------- Повторяющиеся операции ----------

#[tauri::command]
pub fn list_recurring(
    state: State<'_, AppState>,
) -> Result<Vec<moneta_core::recurring::RecurringTransaction>, ErrorPayload> {
    with_db(&state, recurring::list)
}

#[tauri::command]
pub fn create_recurring(
    state: State<'_, AppState>,
    input: RecurringInput,
) -> Result<moneta_core::recurring::RecurringTransaction, ErrorPayload> {
    with_db(&state, |conn| recurring::create(conn, &input))
}

#[tauri::command]
pub fn update_recurring(
    state: State<'_, AppState>,
    id: i64,
    input: RecurringInput,
) -> Result<moneta_core::recurring::RecurringTransaction, ErrorPayload> {
    let today = today_local();
    with_db(&state, |conn| recurring::update(conn, id, &input, &today))
}

/// Включает/приостанавливает правило. При включении пропущенные даты
/// пропускаются — операции задним числом не создаются.
#[tauri::command]
pub fn set_recurring_active(
    state: State<'_, AppState>,
    id: i64,
    active: bool,
) -> Result<moneta_core::recurring::RecurringTransaction, ErrorPayload> {
    let today = if active { Some(today_local()) } else { None };
    with_db(&state, |conn| {
        recurring::set_active(conn, id, active, today.as_deref())
    })
}

#[tauri::command]
pub fn delete_recurring(state: State<'_, AppState>, id: i64) -> Result<bool, ErrorPayload> {
    with_db(&state, |conn| recurring::delete(conn, id))
}

/// Создаёт операции за все наступившие даты активных правил.
#[tauri::command]
pub fn apply_recurring_now(state: State<'_, AppState>) -> Result<usize, ErrorPayload> {
    let today = today_local();
    with_db(&state, |conn| recurring::materialize_due(conn, &today))
}

// ---------- Цели накоплений ----------

#[tauri::command]
pub fn list_goals(
    state: State<'_, AppState>,
) -> Result<Vec<moneta_core::goals::Goal>, ErrorPayload> {
    with_db(&state, goals::list)
}

#[tauri::command]
pub fn create_goal(
    state: State<'_, AppState>,
    input: GoalInput,
) -> Result<moneta_core::goals::Goal, ErrorPayload> {
    with_db(&state, |conn| goals::create(conn, &input))
}

#[tauri::command]
pub fn update_goal(
    state: State<'_, AppState>,
    id: i64,
    input: GoalInput,
) -> Result<moneta_core::goals::Goal, ErrorPayload> {
    with_db(&state, |conn| goals::update(conn, id, &input))
}

#[tauri::command]
pub fn delete_goal(state: State<'_, AppState>, id: i64) -> Result<bool, ErrorPayload> {
    with_db(&state, |conn| goals::delete(conn, id))
}

#[tauri::command]
pub fn deposit_goal(
    state: State<'_, AppState>,
    id: i64,
    amount_rubles: String,
) -> Result<moneta_core::goals::Goal, ErrorPayload> {
    with_db(&state, |conn| goals::deposit(conn, id, &amount_rubles))
}

#[tauri::command]
pub fn withdraw_goal(
    state: State<'_, AppState>,
    id: i64,
    amount_rubles: String,
) -> Result<moneta_core::goals::Goal, ErrorPayload> {
    with_db(&state, |conn| goals::withdraw(conn, id, &amount_rubles))
}

// ---------- Бюджет: копирование на следующий месяц ----------

// ---------- Долги, кредиты и вклады (П-4) ----------

#[tauri::command]
pub fn list_debts(state: State<'_, AppState>) -> Result<Vec<debts::Debt>, ErrorPayload> {
    with_db(&state, debts::list)
}

#[tauri::command]
pub fn create_debt(
    state: State<'_, AppState>,
    input: DebtInput,
) -> Result<debts::Debt, ErrorPayload> {
    with_db(&state, |conn| debts::create(conn, &input))
}

#[tauri::command]
pub fn update_debt(
    state: State<'_, AppState>,
    id: i64,
    input: DebtInput,
) -> Result<debts::Debt, ErrorPayload> {
    with_db(&state, |conn| debts::update(conn, id, &input))
}

#[tauri::command]
pub fn delete_debt(state: State<'_, AppState>, id: i64) -> Result<bool, ErrorPayload> {
    with_db(&state, |conn| debts::delete(conn, id))
}

/// Отмечает запись завершённой вручную (с подтверждением на frontend).
/// Завершённая запись исчезает с главной и попадает в архивный раздел.
#[tauri::command]
pub fn set_debt_completed(
    state: State<'_, AppState>,
    id: i64,
    closed_date: Option<String>,
) -> Result<debts::Debt, ErrorPayload> {
    let date = closed_date.unwrap_or_else(today_local);
    with_db(&state, |conn| debts::set_completed(conn, id, &date))
}

/// Архивирует запись вручную — в том числе с остатком долга.
#[tauri::command]
pub fn set_debt_archived(
    state: State<'_, AppState>,
    id: i64,
    archived_date: Option<String>,
) -> Result<debts::Debt, ErrorPayload> {
    let date = archived_date.unwrap_or_else(today_local);
    with_db(&state, |conn| debts::set_archived(conn, id, &date))
}

/// Возвращает запись из архива или из завершённых (с подтверждением).
#[tauri::command]
pub fn reopen_debt(state: State<'_, AppState>, id: i64) -> Result<debts::Debt, ErrorPayload> {
    with_db(&state, |conn| debts::reopen(conn, id))
}

#[tauri::command]
pub fn add_debt_payment(
    state: State<'_, AppState>,
    debt_id: i64,
    input: DebtPaymentInput,
) -> Result<debts::Debt, ErrorPayload> {
    with_db(&state, |conn| debts::add_payment(conn, debt_id, &input))
}

#[tauri::command]
pub fn list_debt_payments(
    state: State<'_, AppState>,
    debt_id: i64,
) -> Result<Vec<debts::DebtPayment>, ErrorPayload> {
    with_db(&state, |conn| debts::list_payments(conn, debt_id))
}

#[tauri::command]
pub fn delete_debt_payment(
    state: State<'_, AppState>,
    payment_id: i64,
) -> Result<bool, ErrorPayload> {
    with_db(&state, |conn| debts::delete_payment(conn, payment_id))
}

// ---------- Бюджет: копирование на следующий месяц ----------

#[tauri::command]
pub fn copy_budget_month(
    state: State<'_, AppState>,
    from_month: String,
    to_month: String,
) -> Result<budget::BudgetCopyResult, ErrorPayload> {
    with_db(&state, |conn| {
        budget::copy_month(conn, &from_month, &to_month)
    })
}

// ---------- PIN-код ----------

#[tauri::command]
pub fn pin_status(state: State<'_, AppState>) -> Result<bool, ErrorPayload> {
    with_db(&state, moneta_core::security::has_pin)
}

#[tauri::command]
pub fn pin_set(
    state: State<'_, AppState>,
    new_pin: String,
    current: Option<String>,
) -> Result<(), ErrorPayload> {
    with_db(&state, |conn| {
        moneta_core::security::set_pin(conn, &new_pin, current.as_deref())
    })
}

#[tauri::command]
pub fn pin_verify(state: State<'_, AppState>, pin: String) -> Result<bool, ErrorPayload> {
    with_db(&state, |conn| moneta_core::security::verify_pin(conn, &pin))
}

#[tauri::command]
pub fn pin_remove(state: State<'_, AppState>, current: String) -> Result<(), ErrorPayload> {
    with_db(&state, |conn| {
        moneta_core::security::remove_pin(conn, &current)
    })
}

// ---------- Настройки ----------

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> Result<AppSettings, ErrorPayload> {
    with_db(&state, moneta_core::settings::load)
}

#[tauri::command]
pub fn save_settings(
    state: State<'_, AppState>,
    settings: AppSettings,
) -> Result<(), ErrorPayload> {
    with_db(&state, |conn| moneta_core::settings::save(conn, &settings))
}

// ---------- CSV ----------

#[tauri::command]
pub fn export_csv(
    state: State<'_, AppState>,
    path: String,
    date_from: Option<String>,
    date_to: Option<String>,
) -> Result<usize, ErrorPayload> {
    with_db(&state, |conn| {
        csv_io::export_csv(
            conn,
            std::path::Path::new(&path),
            date_from.as_deref(),
            date_to.as_deref(),
        )
    })
}

#[tauri::command]
pub fn import_csv_preview(
    state: State<'_, AppState>,
    path: String,
) -> Result<ImportPreview, ErrorPayload> {
    with_db(&state, |conn| {
        csv_io::preview_import(conn, std::path::Path::new(&path))
    })
}

/// Предпросмотр импорта выписки банка (Т-Банк, Сбер, ДзенМани).
#[tauri::command]
pub fn import_bank_csv_preview(
    state: State<'_, AppState>,
    path: String,
) -> Result<ImportPreview, ErrorPayload> {
    with_db(&state, |conn| {
        csv_io::preview_bank_import(conn, std::path::Path::new(&path))
    })
}

#[tauri::command]
pub fn import_csv_apply(
    state: State<'_, AppState>,
    preview: ImportPreview,
) -> Result<ImportResult, ErrorPayload> {
    with_db(&state, |conn| {
        csv_io::apply_import(
            conn,
            &preview.valid_rows,
            &preview.new_categories,
            &preview.new_accounts,
        )
    })
}

// ---------- Отчёты ----------

/// Экспорт финансового отчёта (месяц или год) в PDF или CSV.
/// Возвращает число месяцев в отчёте.
#[tauri::command]
pub fn export_report(
    state: State<'_, AppState>,
    kind: String,
    value: String,
    format: String,
    path: String,
) -> Result<usize, ErrorPayload> {
    let (from, to, title) =
        moneta_core::reports::period_bounds(&kind, &value).map_err(ErrorPayload::from)?;
    with_db(&state, |conn| match format.as_str() {
        "pdf" => {
            moneta_core::reports::export_pdf_report(
                conn,
                std::path::Path::new(&path),
                &from,
                &to,
                &title,
            )?;
            Ok(0)
        }
        "csv" => moneta_core::reports::export_csv_report(
            conn,
            std::path::Path::new(&path),
            &from,
            &to,
            &title,
        ),
        other => Err(moneta_core::MonetaError::msg(format!(
            "Неизвестный формат отчёта: {other}"
        ))),
    })
}

// ---------- Резервное копирование ----------

#[tauri::command]
pub fn backup_database(state: State<'_, AppState>, path: String) -> Result<(), ErrorPayload> {
    with_db(&state, |conn| {
        backup::backup_to(conn, std::path::Path::new(&path))
    })
}

/// Создаёт зашифрованную резервную копию базы (формат age, парольная).
/// Пароль нигде не сохраняется: без него копия не читается.
#[tauri::command]
pub fn backup_database_encrypted(
    state: State<'_, AppState>,
    path: String,
    password: String,
) -> Result<(), ErrorPayload> {
    with_db(&state, |conn| {
        backup::backup_encrypted_to(conn, std::path::Path::new(&path), &password)
    })
}

/// Восстанавливает базу и перезапускает подключение: кеш страниц старого
/// соединения не должен отдавать устаревшие данные после подмены содержимого.
#[tauri::command]
pub fn restore_database(state: State<'_, AppState>, path: String) -> Result<String, ErrorPayload> {
    let db_path = state.db_path.clone();
    let mut guard = state
        .db
        .lock()
        .map_err(|_| MonetaError::msg("База данных недоступна"))?;
    let report = backup::restore_from(&db_path, std::path::Path::new(&path))?;
    *guard = moneta_core::migrations::open_and_migrate(&db_path)?;
    Ok(report.pre_restore_backup.to_string_lossy().into_owned())
}

/// Восстанавливает базу из зашифрованной копии по паролю и перезапускает
/// подключение. Неверный пароль отклоняется до записи в базу.
#[tauri::command]
pub fn restore_database_encrypted(
    state: State<'_, AppState>,
    path: String,
    password: String,
) -> Result<String, ErrorPayload> {
    let db_path = state.db_path.clone();
    let mut guard = state
        .db
        .lock()
        .map_err(|_| MonetaError::msg("База данных недоступна"))?;
    let report = backup::restore_encrypted_from(&db_path, std::path::Path::new(&path), &password)?;
    *guard = moneta_core::migrations::open_and_migrate(&db_path)?;
    Ok(report.pre_restore_backup.to_string_lossy().into_owned())
}

// ---------- Прочее ----------

#[tauri::command]
pub fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}
