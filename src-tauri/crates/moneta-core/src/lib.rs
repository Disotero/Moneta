//! `moneta-core` — доменная логика приложения Moneta.
//!
//! Крейт не знает про Tauri и может использоваться в любом окружении:
//! CLI, тесты, будущий сервер. Всё, что видит frontend, считается здесь
//! и приходит из SQLite.

pub mod accounts;
pub mod analytics;
pub mod backup;
pub mod budget;
pub mod calendar;
pub mod categories;
pub mod csv_io;
pub mod debts;
pub mod error;
pub mod forecast;
pub mod goals;
pub mod habits;
pub mod migrations;
pub mod planned;
pub mod recurring;
pub mod reports;
pub mod rules;
pub mod scenarios;
pub mod security;
pub mod settings;
pub mod templates;
pub mod transactions;
pub mod validation;

pub use error::{ErrorPayload, MonetaError, MonetaResult};
