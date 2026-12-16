//! `moneta-core` — доменная логика приложения Moneta.
//!
//! Крейт не знает про Tauri и может использоваться в любом окружении:
//! CLI, тесты, будущий сервер. Всё, что видит frontend, считается здесь
//! и приходит из SQLite.

pub mod accounts;
pub mod analytics;
pub mod backup;
pub mod budget;
pub mod categories;
pub mod csv_io;
pub mod debts;
pub mod error;
pub mod goals;
pub mod migrations;
pub mod recurring;
pub mod security;
pub mod settings;
pub mod transactions;
pub mod validation;

pub use error::{ErrorPayload, MonetaError, MonetaResult};
