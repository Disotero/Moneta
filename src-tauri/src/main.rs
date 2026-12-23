//! Точка входа Moneta. Инициализирует окно, трей, открывает базу в app data
//! dir и регистрирует все IPC-команды.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod state;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};

use crate::state::AppState;

/// Убирает системный контур и скругление Windows у прозрачного окна,
/// чтобы была видна только собственная рамка приложения.
#[cfg(target_os = "windows")]
fn strip_native_window_frame(window: &tauri::WebviewWindow) {
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE,
        DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND, DWM_WINDOW_CORNER_PREFERENCE,
    };

    let Ok(hwnd) = window.hwnd() else {
        return;
    };

    let border_color = DWMWA_COLOR_NONE;
    let corner_preference = DWMWCP_DONOTROUND;
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            &border_color as *const u32 as *const core::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        );
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &corner_preference as *const DWM_WINDOW_CORNER_PREFERENCE as *const core::ffi::c_void,
            std::mem::size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
        );
    }
}

/// Настраивает иконку в трее: быстрый показ окна и добавление операции.
///
/// Крестик окна завершает приложение; трей живёт, пока приложение работает.
/// Иконка трея — та же, что у окна.
fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Показать Moneta", true, None::<&str>)?;
    let quick_add = MenuItem::with_id(app, "quick_add", "Добавить операцию", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quick_add, &quit])?;

    let mut builder = TrayIconBuilder::with_id("moneta-tray")
        .tooltip("Moneta — личные финансы")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "quick_add" => {
                show_main_window(app);
                // Событие подхватывает main.ts и открывает форму операции.
                let _ = app.emit("quick-add", ());
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                match app.get_webview_window("main") {
                    Some(window) if window.is_visible().unwrap_or(false) => {
                        let _ = window.hide();
                    }
                    _ => show_main_window(app),
                }
            }
        });
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(())
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "windows")]
                strip_native_window_frame(&window);
            }
            let db_path = app.path().app_data_dir()?.join("moneta.db");
            let app_state =
                AppState::open(db_path).map_err(|e| Box::new(e) as Box<dyn std::error::Error>)?;
            // Повторяющиеся операции: создаём записи за все наступившие даты
            // до показа интерфейса, чтобы списки уже были актуальны.
            {
                let conn = app_state
                    .db
                    .lock()
                    .map_err(|_| -> Box<dyn std::error::Error> {
                        moneta_core::MonetaError::msg("База данных недоступна").into()
                    })?;
                let today = commands::today_local();
                moneta_core::recurring::materialize_due(&conn, &today)?;
            }
            app.manage(app_state);
            setup_tray(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_accounts,
            commands::create_account,
            commands::update_account,
            commands::delete_account_check,
            commands::delete_account,
            commands::set_account_archived,
            commands::create_transfer,
            commands::list_transfers,
            commands::delete_transfer,
            commands::list_transactions,
            commands::list_transactions_page,
            commands::transactions_filter_totals,
            commands::create_transaction,
            commands::update_transaction,
            commands::delete_transaction,
            commands::suggest_category,
            commands::list_categories,
            commands::create_category,
            commands::update_category,
            commands::delete_category_check,
            commands::set_category_hidden,
            commands::delete_category,
            commands::analytics_totals,
            commands::category_shares,
            commands::trend,
            commands::period_comparison,
            commands::budget_overview,
            commands::set_budget_total_limit,
            commands::category_budgets,
            commands::set_category_budget_limit,
            commands::copy_budget_month,
            commands::list_planned,
            commands::create_planned,
            commands::update_planned,
            commands::delete_planned,
            commands::set_planned_status,
            commands::confirm_planned,
            commands::calendar_range,
            commands::list_templates,
            commands::create_template,
            commands::update_template,
            commands::delete_template,
            commands::apply_template,
            commands::list_categorization_rules,
            commands::create_categorization_rule,
            commands::update_categorization_rule,
            commands::set_categorization_rule_active,
            commands::delete_categorization_rule,
            commands::transaction_history,
            commands::habits_report,
            commands::scenario_savings,
            commands::scenario_early_repayment,
            commands::scenario_purchase,
            commands::scenario_expense_change,
            commands::forecast_days,
            commands::list_recurring,
            commands::create_recurring,
            commands::update_recurring,
            commands::set_recurring_active,
            commands::delete_recurring,
            commands::apply_recurring_now,
            commands::list_goals,
            commands::create_goal,
            commands::update_goal,
            commands::delete_goal,
            commands::deposit_goal,
            commands::withdraw_goal,
            commands::list_debts,
            commands::create_debt,
            commands::update_debt,
            commands::delete_debt,
            commands::set_debt_completed,
            commands::set_debt_archived,
            commands::reopen_debt,
            commands::add_debt_payment,
            commands::list_debt_payments,
            commands::delete_debt_payment,
            commands::pin_status,
            commands::pin_set,
            commands::pin_verify,
            commands::pin_remove,
            commands::get_settings,
            commands::save_settings,
            commands::export_csv,
            commands::import_csv_preview,
            commands::import_bank_csv_preview,
            commands::import_csv_apply,
            commands::export_report,
            commands::backup_database,
            commands::backup_database_encrypted,
            commands::restore_database,
            commands::restore_database_encrypted,
            commands::app_version,
        ])
        .run(tauri::generate_context!())
        .expect("не удалось запустить Moneta");
}
