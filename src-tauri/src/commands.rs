//! IPC-команды Tauri — тонкая обвязка над `moneta-core`.
//!
//! Каждая команда: берёт блокировку БД, вызывает доменную функцию и
//! возвращает `Result<T, ErrorPayload>`, где сообщение ошибки уже на русском.

use tauri::State;

use moneta_core::categories::{self, CategoryInput};
use moneta_core::csv_io::{self, ImportPreview, ImportResult};
use moneta_core::error::{ErrorPayload, MonetaResult};
use moneta_core::settings::AppSettings;
use moneta_core::transactions::{TransactionFilter, TransactionInput};
use moneta_core::{analytics, backup, budget, MonetaError};

use crate::state::AppState;

/// Вызывает `f` с подключением к базе под мьютексом.
fn with_db<T>(
    state: &State<'_, AppState>,
    f: impl FnOnce(&rusqlite::Connection) -> MonetaResult<T>,
) -> Result<T, ErrorPayload> {
    let guard = state
        .db
        .lock()
        .map_err(|_| MonetaError::msg("База данных недоступна (внутренняя ошибка блокировки)"))?;
    f(&guard).map_err(ErrorPayload::from)
}

// ---------- Операции ----------

#[tauri::command]
pub fn list_transactions(
    state: State<'_, AppState>,
    filter: Option<TransactionFilter>,
) -> Result<Vec<moneta_core::transactions::Transaction>, ErrorPayload> {
    let filter = filter.unwrap_or_default();
    with_db(&state, |conn| moneta_core::transactions::list(conn, &filter))
}

#[tauri::command]
pub fn create_transaction(
    state: State<'_, AppState>,
    input: TransactionInput,
) -> Result<moneta_core::transactions::Transaction, ErrorPayload> {
    with_db(&state, |conn| moneta_core::transactions::create(conn, &input))
}

#[tauri::command]
pub fn update_transaction(
    state: State<'_, AppState>,
    id: i64,
    input: TransactionInput,
) -> Result<moneta_core::transactions::Transaction, ErrorPayload> {
    with_db(&state, |conn| moneta_core::transactions::update(conn, id, &input))
}

#[tauri::command]
pub fn delete_transaction(state: State<'_, AppState>, id: i64) -> Result<bool, ErrorPayload> {
    with_db(&state, |conn| moneta_core::transactions::delete(conn, id))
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
    with_db(&state, |conn| categories::delete_with_move(conn, id, move_to))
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
    with_db(&state, |conn| analytics::trend(conn, &date_from, &date_to, grouping))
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
pub fn export_csv(state: State<'_, AppState>, path: String) -> Result<usize, ErrorPayload> {
    with_db(&state, |conn| csv_io::export_csv(conn, std::path::Path::new(&path)))
}

#[tauri::command]
pub fn import_csv_preview(
    state: State<'_, AppState>,
    path: String,
) -> Result<ImportPreview, ErrorPayload> {
    with_db(&state, |conn| csv_io::preview_import(conn, std::path::Path::new(&path)))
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
        )
    })
}

// ---------- Резервное копирование ----------

#[tauri::command]
pub fn backup_database(state: State<'_, AppState>, path: String) -> Result<(), ErrorPayload> {
    with_db(&state, |conn| {
        backup::backup_to(conn, std::path::Path::new(&path))
    })
}

#[tauri::command]
pub fn restore_database(
    state: State<'_, AppState>,
    path: String,
) -> Result<String, ErrorPayload> {
    // Backup API открывает собственные подключения, поэтому достаточно
    // удерживать мьютекс, чтобы параллельные команды не трогали базу.
    let db_path = state.db_path.clone();
    let _guard = state
        .db
        .lock()
        .map_err(|_| MonetaError::msg("База данных недоступна"))?;
    let report = backup::restore_from(&db_path, std::path::Path::new(&path))?;
    Ok(report.pre_restore_backup.to_string_lossy().into_owned())
}

// ---------- Прочее ----------

#[tauri::command]
pub fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}
