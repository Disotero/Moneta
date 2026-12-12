//! Точка входа Moneta. Инициализирует окно, открывает базу в app data dir
//! и регистрирует все IPC-команды.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod state;

use tauri::Manager;

use crate::state::AppState;

/// Убирает системный контур и скругление Windows у прозрачного окна,
/// чтобы была видна только собственная рамка приложения.
#[cfg(target_os = "windows")]
fn strip_native_window_frame(window: &tauri::WebviewWindow) {
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWM_WINDOW_CORNER_PREFERENCE, DWMWA_BORDER_COLOR,
        DWMWA_COLOR_NONE, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND,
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
            &corner_preference as *const DWM_WINDOW_CORNER_PREFERENCE
                as *const core::ffi::c_void,
            std::mem::size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
        );
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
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
                let today = commands::today_utc();
                moneta_core::recurring::materialize_due(&conn, &today)?;
            }
            app.manage(app_state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_transactions,
            commands::create_transaction,
            commands::update_transaction,
            commands::delete_transaction,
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
            commands::pin_status,
            commands::pin_set,
            commands::pin_verify,
            commands::pin_remove,
            commands::get_settings,
            commands::save_settings,
            commands::export_csv,
            commands::import_csv_preview,
            commands::import_csv_apply,
            commands::backup_database,
            commands::restore_database,
            commands::app_version,
        ])
        .run(tauri::generate_context!())
        .expect("не удалось запустить Moneta");
}
