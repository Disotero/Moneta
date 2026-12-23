//! Финансовые отчёты: сборка данных периода и экспорт в CSV и PDF.
//!
//! PDF — полноценный документ (титульные данные, таблицы, итоги), а не
//! распечатка интерфейса: заголовок отчёта, период, сводка, помесячная
//! динамика, структура расходов, обязательства и цели. Шрифт DejaVu Sans
//! встроен в бинарник (свободная лицензия — assets/DEJAVU-LICENSE.txt),
//! генерация локальная, без сети. CSV экспортирует те же секции
//! текстом с разделителем «;».

use std::path::Path;

use genpdf::Element as _;
use rusqlite::Connection;
use serde::Serialize;

use crate::error::{MonetaError, MonetaResult};
use crate::validation;

/// Данные отчёта за период.
#[derive(Debug, Serialize)]
pub struct ReportData {
    pub title: String,
    pub period_label: String,
    pub from: String,
    pub to: String,
    pub totals: crate::analytics::PeriodTotals,
    /// Помесячная динамика периода (старые месяцы в начале).
    pub months: Vec<ReportMonth>,
    /// Структура расходов периода по категориям.
    pub categories: Vec<crate::analytics::CategoryShare>,
    /// Крупнейшие траты периода (до 10).
    pub top_expenses: Vec<crate::analytics::CategoryShare>,
    /// Активные обязательства на конец периода.
    pub debts: Vec<ReportDebt>,
    /// Цели накоплений с прогрессом.
    pub goals: Vec<ReportGoal>,
}

#[derive(Debug, Serialize)]
pub struct ReportMonth {
    pub month: String,
    pub income_minor: i64,
    pub expense_minor: i64,
    pub net_minor: i64,
}

#[derive(Debug, Serialize)]
pub struct ReportDebt {
    pub name: String,
    pub kind_label: String,
    pub remaining_minor: i64,
}

#[derive(Debug, Serialize)]
pub struct ReportGoal {
    pub name: String,
    pub target_minor: i64,
    pub saved_minor: i64,
    pub deadline: Option<String>,
}

/// Период отчёта: календарный месяц или год.
pub fn period_bounds(kind: &str, value: &str) -> MonetaResult<(String, String, String)> {
    match kind {
        "month" => {
            validation::validate_month(value)?;
            let last = validation::days_in_month(
                value[..4].parse().unwrap_or(2026),
                value[5..7].parse().unwrap_or(1),
            );
            Ok((
                format!("{value}-01"),
                format!("{value}-{last:02}"),
                format!("Месячный отчёт — {}", month_label(value)),
            ))
        }
        "year" => {
            let year: i64 = value
                .parse()
                .map_err(|_| MonetaError::msg("Год задаётся числом, например 2026"))?;
            if !(1990..=2200).contains(&year) {
                return Err(MonetaError::msg("Год должен быть в диапазоне 1990–2200"));
            }
            Ok((
                format!("{year}-01-01"),
                format!("{year}-12-31"),
                format!("Годовой отчёт — {year}"),
            ))
        }
        other => Err(MonetaError::msg(format!("Неизвестный тип отчёта: {other}"))),
    }
}

/// Собирает данные отчёта за период.
pub fn build_report(
    conn: &Connection,
    from: &str,
    to: &str,
    title: &str,
) -> MonetaResult<ReportData> {
    validation::validate_date(from)?;
    validation::validate_date(to)?;
    if from > to {
        return Err(MonetaError::msg("Начало периода не может быть позже конца"));
    }

    let totals = crate::analytics::totals(conn, from, to)?;
    let categories = crate::analytics::category_shares(conn, from, to, "expense")?;

    // Помесячная динамика: календарные месяцы пересечения периода.
    let mut months = Vec::new();
    let mut cursor_y: i64 = from[..4].parse().unwrap_or(2026);
    let mut cursor_m: i64 = from[5..7].parse().unwrap_or(1);
    let end_y: i64 = to[..4].parse().unwrap_or(2026);
    let end_m: i64 = to[5..7].parse().unwrap_or(12);
    loop {
        let month = format!("{cursor_y:04}-{cursor_m:02}");
        let last = validation::days_in_month(cursor_y as i32, cursor_m as u32);
        let m_from = format!("{month}-01");
        let m_to = format!("{month}-{last:02}");
        // Период месяца внутри отчётного интервала.
        let bounds_from = m_from.max(from.to_string());
        let bounds_to = m_to.min(to.to_string());
        let t = crate::analytics::totals(conn, &bounds_from, &bounds_to)?;
        months.push(ReportMonth {
            month,
            income_minor: t.income_minor,
            expense_minor: t.expense_minor,
            net_minor: t.net_minor,
        });
        if (cursor_y, cursor_m) == (end_y, end_m) {
            break;
        }
        cursor_m += 1;
        if cursor_m > 12 {
            cursor_m = 1;
            cursor_y += 1;
        }
    }

    // Крупнейшие траты: операции периода по убыванию суммы.
    let mut stmt = conn.prepare(
        "SELECT c.id, c.name, c.icon, c.color, t.amount_minor \
         FROM transactions t JOIN categories c ON c.id = t.category_id \
         WHERE t.type = 'expense' AND t.transaction_date BETWEEN ?1 AND ?2 \
         ORDER BY t.amount_minor DESC LIMIT 10",
    )?;
    let top_expenses = stmt
        .query_map(rusqlite::params![from, to], |row| {
            let amount_minor: i64 = row.get(4)?;
            Ok(crate::analytics::CategoryShare {
                category_id: row.get(0)?,
                name: row.get(1)?,
                icon: row.get(2)?,
                color: row.get(3)?,
                amount_minor,
                amount_rubles: amount_minor as f64 / 100.0,
                percent: 0,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut debts = Vec::new();
    for debt in crate::debts::list(conn)? {
        if debt.status != "active" || debt.remaining_minor <= 0 {
            continue;
        }
        let kind_label = match debt.kind.as_str() {
            "bank_credit" => "Кредит",
            "personal_debt" => "Я должен",
            "receivable" => "Мне должны",
            "deposit" => "Вклад",
            _ => "Запись",
        };
        debts.push(ReportDebt {
            name: debt.name,
            kind_label: kind_label.to_string(),
            remaining_minor: debt.remaining_minor,
        });
    }

    let mut goals = Vec::new();
    for goal in crate::goals::list(conn)? {
        goals.push(ReportGoal {
            name: goal.name,
            target_minor: goal.target_minor,
            saved_minor: goal.saved_minor,
            deadline: goal.deadline,
        });
    }

    Ok(ReportData {
        title: title.to_string(),
        period_label: format!("{} — {}", fmt_date(from), fmt_date(to)),
        from: from.to_string(),
        to: to.to_string(),
        totals,
        months,
        categories,
        top_expenses,
        debts,
        goals,
    })
}

/// Экспорт отчёта в CSV: секции с итогами, месяцами, категориями,
/// обязательствами и целями.
pub fn export_csv_report(
    conn: &Connection,
    path: &Path,
    from: &str,
    to: &str,
    title: &str,
) -> MonetaResult<usize> {
    let report = build_report(conn, from, to, title)?;
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!(
        "{};{}",
        csv_escape(&report.title),
        csv_escape(&report.period_label)
    ));
    lines.push(String::new());
    lines.push("Сводка;".into());
    lines.push(format!(
        "Доходы;{}\nРасходы;{}\nРазница;{}",
        fmt_minor(report.totals.income_minor),
        fmt_minor(report.totals.expense_minor),
        fmt_minor(report.totals.net_minor)
    ));
    lines.push(String::new());
    lines.push("Месяц;Доходы;Расходы;Остаток".into());
    for m in &report.months {
        lines.push(format!(
            "{};{};{};{}",
            month_label(&m.month),
            fmt_minor(m.income_minor),
            fmt_minor(m.expense_minor),
            fmt_minor(m.net_minor)
        ));
    }
    lines.push(String::new());
    lines.push("Категория;Сумма;Доля".into());
    for c in &report.categories {
        lines.push(format!(
            "{};{};{}%",
            csv_escape(&c.name),
            fmt_minor(c.amount_minor),
            c.percent
        ));
    }
    if !report.debts.is_empty() {
        lines.push(String::new());
        lines.push("Обязательства;Тип;Остаток".into());
        for d in &report.debts {
            lines.push(format!(
                "{};{};{}",
                csv_escape(&d.name),
                csv_escape(&d.kind_label),
                fmt_minor(d.remaining_minor)
            ));
        }
    }
    if !report.goals.is_empty() {
        lines.push(String::new());
        lines.push("Цель;Накоплено;Цель;Дедлайн".into());
        for g in &report.goals {
            lines.push(format!(
                "{};{};{};{}",
                csv_escape(&g.name),
                fmt_minor(g.saved_minor),
                fmt_minor(g.target_minor),
                csv_escape(g.deadline.as_deref().unwrap_or(""))
            ));
        }
    }

    let mut bytes: Vec<u8> = vec![0xEF, 0xBB, 0xBF]; // BOM UTF-8 для Excel
    for line in lines {
        bytes.extend_from_slice(line.as_bytes());
        bytes.push(b'\n');
    }
    std::fs::write(path, bytes)?;
    Ok(report.months.len())
}

/// Экспорт отчёта в PDF: локальная генерация, шрифт берётся из системы
/// (Segoe UI / Arial на Windows, DejaVu / Liberation на Linux).
pub fn export_pdf_report(
    conn: &Connection,
    path: &Path,
    from: &str,
    to: &str,
    title: &str,
) -> MonetaResult<()> {
    let report = build_report(conn, from, to, title)?;

    let (regular_bytes, bold_bytes) = load_font_bytes().ok_or_else(|| {
        MonetaError::msg(
            "Не найден системный шрифт с кириллицей для PDF. \
             Нужен один из: DejaVu Sans, Arial, Segoe UI, Liberation Sans.",
        )
    })?;
    let regular = genpdf::fonts::FontData::new(regular_bytes.0, None).map_err(pdf_error)?;
    let bold = genpdf::fonts::FontData::new(bold_bytes.0, None).map_err(pdf_error)?;
    let italic = genpdf::fonts::FontData::new(regular_bytes.1, None).map_err(pdf_error)?;
    let bold_italic = genpdf::fonts::FontData::new(bold_bytes.1, None).map_err(pdf_error)?;
    let family = genpdf::fonts::FontFamily {
        regular,
        bold,
        italic,
        bold_italic,
    };

    let mut doc = genpdf::Document::new(family);
    doc.set_title(&report.title);
    let mut decorator = genpdf::SimplePageDecorator::new();
    decorator.set_margins(genpdf::Margins::trbl(15, 15, 12, 15));
    // Колонтитул на всех страницах, кроме титульной.
    let header_label = report.period_label.clone();
    decorator.set_header(move |page_no: usize| {
        genpdf::elements::Paragraph::new(if page_no > 1 {
            format!("Moneta — {header_label}")
        } else {
            String::from(" ")
        })
        .styled(genpdf::style::Style::new().with_font_size(9))
    });
    doc.set_page_decorator(decorator);

    // Титульный блок.
    doc.push(
        genpdf::elements::Paragraph::new(&report.title)
            .aligned(genpdf::Alignment::Center)
            .styled(genpdf::style::Style::new().bold().with_font_size(22)),
    );
    doc.push(genpdf::elements::Break::new(6));
    doc.push(
        genpdf::elements::Paragraph::new(&report.period_label)
            .aligned(genpdf::Alignment::Center)
            .styled(genpdf::style::Style::new().with_font_size(12)),
    );
    doc.push(genpdf::elements::Break::new(12));

    // Сводка.
    doc.push(section_title("Сводка"));
    let mut summary = genpdf::elements::TableLayout::new(vec![2, 3]);
    summary.set_cell_decorator(cell_decorator());
    summary_row(
        &mut summary,
        &["Доходы", &fmt_minor(report.totals.income_minor)],
    )?;
    summary_row(
        &mut summary,
        &["Расходы", &fmt_minor(report.totals.expense_minor)],
    )?;
    summary_row(
        &mut summary,
        &[
            "Разница (доходы − расходы)",
            &fmt_minor(report.totals.net_minor),
        ],
    )?;
    doc.push(summary);
    doc.push(genpdf::elements::Break::new(10));

    // Помесячная динамика.
    doc.push(section_title("Помесячная динамика"));
    let mut month_table = genpdf::elements::TableLayout::new(vec![3, 2, 2, 2]);
    month_table.set_cell_decorator(cell_decorator());
    {
        let mut row = month_table.row();
        row.push_element(header_cell("Месяц"));
        row.push_element(header_cell("Доходы"));
        row.push_element(header_cell("Расходы"));
        row.push_element(header_cell("Остаток"));
        row.push().map_err(pdf_error)?;
    };
    for m in &report.months {
        {
            let mut row = month_table.row();
            row.push_element(cell(month_label(&m.month).as_str()));
            row.push_element(cell(&fmt_minor(m.income_minor)));
            row.push_element(cell(&fmt_minor(m.expense_minor)));
            row.push_element(cell(&fmt_minor(m.net_minor)));
            row.push().map_err(pdf_error)?;
        };
    }
    doc.push(month_table);
    doc.push(genpdf::elements::Break::new(10));

    // Структура расходов.
    doc.push(section_title("Структура расходов"));
    if report.categories.is_empty() {
        doc.push(genpdf::elements::Paragraph::new("Расходов за период нет."));
    } else {
        let mut cat_table = genpdf::elements::TableLayout::new(vec![4, 2, 1]);
        cat_table.set_cell_decorator(cell_decorator());
        {
            let mut row = cat_table.row();
            row.push_element(header_cell("Категория"));
            row.push_element(header_cell("Сумма"));
            row.push_element(header_cell("Доля"));
            row.push().map_err(pdf_error)?;
            for c in &report.categories {
                let mut row = cat_table.row();
                row.push_element(cell(&c.name));
                row.push_element(cell(fmt_minor(c.amount_minor).as_str()));
                row.push_element(cell(format!("{}%", c.percent).as_str()));
                row.push().map_err(pdf_error)?;
            }
        }
        doc.push(cat_table);
    }
    doc.push(genpdf::elements::Break::new(10));

    // Крупнейшие траты.
    if !report.top_expenses.is_empty() {
        doc.push(section_title("Крупнейшие траты"));
        let mut list = genpdf::elements::UnorderedList::new();
        for t in report.top_expenses.iter().take(5) {
            list.push(genpdf::elements::Paragraph::new(format!(
                "{} — {}",
                t.name,
                fmt_minor(t.amount_minor)
            )));
        }
        doc.push(list);
        doc.push(genpdf::elements::Break::new(10));
    }

    // Обязательства и цели.
    doc.push(section_title("Обязательства и цели"));
    if report.debts.is_empty() && report.goals.is_empty() {
        doc.push(genpdf::elements::Paragraph::new(
            "Активных обязательств и целей нет.",
        ));
    } else {
        if !report.debts.is_empty() {
            doc.push(
                genpdf::elements::Paragraph::new("Активные обязательства на конец периода:")
                    .styled(genpdf::style::Style::new().bold()),
            );
            let mut debt_table = genpdf::elements::TableLayout::new(vec![4, 2, 2]);
            debt_table.set_cell_decorator(cell_decorator());
            {
                let mut row = debt_table.row();
                row.push_element(header_cell("Запись"));
                row.push_element(header_cell("Тип"));
                row.push_element(header_cell("Остаток"));
                row.push().map_err(pdf_error)?;
                for d in &report.debts {
                    let mut row = debt_table.row();
                    row.push_element(cell(&d.name));
                    row.push_element(cell(&d.kind_label));
                    row.push_element(cell(fmt_minor(d.remaining_minor).as_str()));
                    row.push().map_err(pdf_error)?;
                }
            }
            doc.push(debt_table);
            doc.push(genpdf::elements::Break::new(8));
        }
        if !report.goals.is_empty() {
            doc.push(
                genpdf::elements::Paragraph::new("Цели накоплений:")
                    .styled(genpdf::style::Style::new().bold()),
            );
            let mut goal_table = genpdf::elements::TableLayout::new(vec![4, 2, 2, 2]);
            goal_table.set_cell_decorator(cell_decorator());
            {
                let mut row = goal_table.row();
                row.push_element(header_cell("Цель"));
                row.push_element(header_cell("Накоплено"));
                row.push_element(header_cell("Цель"));
                row.push_element(header_cell("Дедлайн"));
                row.push().map_err(pdf_error)?;
            };
            for g in &report.goals {
                {
                    let mut row = goal_table.row();
                    row.push_element(cell(&g.name));
                    row.push_element(cell(&fmt_minor(g.saved_minor)));
                    row.push_element(cell(&fmt_minor(g.target_minor)));
                    row.push_element(cell(g.deadline.as_deref().unwrap_or("—")));
                    row.push().map_err(pdf_error)?;
                };
            }
            doc.push(goal_table);
        }
    }

    doc.push(genpdf::elements::Break::new(14));
    doc.push(genpdf::elements::Paragraph::new(
        "Отчёт сформирован локально из базы Moneta. Прогнозы и оценки носят справочный характер.",
    ).styled(genpdf::style::Style::new().with_font_size(8)));

    let file = std::fs::File::create(path)?;
    doc.render(file).map_err(pdf_error)?;
    Ok(())
}

fn section_title(text: &str) -> genpdf::elements::StyledElement<genpdf::elements::Paragraph> {
    genpdf::elements::Paragraph::new(text)
        .styled(genpdf::style::Style::new().bold().with_font_size(14))
}

fn header_cell(text: &str) -> genpdf::elements::StyledElement<genpdf::elements::Paragraph> {
    genpdf::elements::Paragraph::new(text)
        .styled(genpdf::style::Style::new().bold().with_font_size(10))
}

fn cell(text: &str) -> genpdf::elements::StyledElement<genpdf::elements::Paragraph> {
    genpdf::elements::Paragraph::new(text).styled(genpdf::style::Style::new().with_font_size(10))
}

fn summary_row(table: &mut genpdf::elements::TableLayout, cells: &[&str]) -> MonetaResult<()> {
    let mut row = table.row();
    for text in cells {
        row.push_element(cell(text));
    }
    row.push().map_err(pdf_error)?;
    Ok(())
}

/// Простая рамка таблиц: линии сетки, чтобы отчёт выглядел документом.
fn cell_decorator() -> genpdf::elements::FrameCellDecorator {
    // Рамки вокруг ячеек: внутренние и внешние линии сетки.
    genpdf::elements::FrameCellDecorator::new(true, true, false)
}

fn pdf_error(err: impl std::fmt::Display) -> MonetaError {
    MonetaError::msg(format!("Не удалось сформировать PDF: {err}"))
}

fn csv_escape(value: &str) -> String {
    if value.contains([';', '"', '\n', '\r']) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
}

fn fmt_minor(minor: i64) -> String {
    let sign = if minor < 0 { "−" } else { "" };
    let rubles = minor.abs() / 100;
    let frac = (minor.abs() % 100) as u32;
    // Разделяем разряды узким неразрывным пробелом.
    let digits = rubles
        .to_string()
        .as_bytes()
        .rchunks(3)
        .map(|chunk| String::from_utf8_lossy(chunk).to_string())
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join("\u{202f}");
    if frac == 0 {
        format!("{sign}{digits} ₽")
    } else {
        format!("{sign}{digits},{frac:02} ₽")
    }
}

fn fmt_date(iso: &str) -> String {
    if iso.len() >= 10 {
        format!("{}.{}.{}", &iso[8..10], &iso[5..7], &iso[0..4])
    } else {
        iso.to_string()
    }
}

fn month_label(month: &str) -> String {
    let names = [
        "январь",
        "февраль",
        "март",
        "апрель",
        "май",
        "июнь",
        "июль",
        "август",
        "сентябрь",
        "октябрь",
        "ноябрь",
        "декабрь",
    ];
    let m: usize = month[5..7].parse().unwrap_or(1);
    format!("{} {}", names[(m - 1).min(11)], &month[..4])
}

// Шрифты встроены в бинарник: приложение остаётся офлайн-ориентированным.
/// Пары (обычный, жирный) системных шрифтов с кириллицей — в порядке
/// предпочтения. Windows несёт Segoe UI и Arial всегда; на Linux/CI
/// обычно есть DejaVu или Liberation. Приложение остаётся
/// офлайн-ориентированным: файл шрифта читается с диска пользователя,
/// скачивать ничего не нужно.
fn font_candidates() -> Vec<(String, String)> {
    let mut list: Vec<(String, String)> = Vec::new();
    if cfg!(target_os = "windows") {
        if let Some(windir) = std::env::var_os("SystemRoot") {
            let fonts = Path::new(&windir).join("Fonts");
            list.push((
                fonts.join("segoeui.ttf").to_string_lossy().into_owned(),
                fonts.join("segoeuib.ttf").to_string_lossy().into_owned(),
            ));
            list.push((
                fonts.join("arial.ttf").to_string_lossy().into_owned(),
                fonts.join("arialbd.ttf").to_string_lossy().into_owned(),
            ));
        }
    }
    list.push((
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf".to_string(),
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf".to_string(),
    ));
    list.push((
        "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf".to_string(),
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf".to_string(),
    ));
    list
}

/// Байты одного шрифта и его копия (для второй стилистики семейства).
type FontBytes = (Vec<u8>, Vec<u8>);

/// Ищет первую доступную пару шрифтов и читает их в память:
/// ((обычные, копия), (жирные, копия)).
fn load_font_bytes() -> Option<(FontBytes, FontBytes)> {
    for (regular, bold) in font_candidates() {
        if let (Ok(reg), Ok(bold_bytes)) = (std::fs::read(&regular), std::fs::read(&bold)) {
            return Some(((reg.clone(), reg), (bold_bytes.clone(), bold_bytes)));
        }
    }
    None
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
    fn report_period_bounds() {
        let (from, to, title) = period_bounds("month", "2026-02").unwrap();
        assert_eq!((from.as_str(), to.as_str()), ("2026-02-01", "2026-02-28"));
        assert!(title.contains("февраль"));
        let (from, to, _) = period_bounds("year", "2026").unwrap();
        assert_eq!((from.as_str(), to.as_str()), ("2026-01-01", "2026-12-31"));
        assert!(period_bounds("month", "2026-13").is_err());
        assert!(period_bounds("year", "abcd").is_err());
        assert!(period_bounds("decade", "2026").is_err());
    }

    #[test]
    fn report_collects_all_sections() {
        let conn = open_in_memory().unwrap();
        let salary = category(&conn, "Зарплата");
        let food = category(&conn, "Продукты");
        tx(&conn, "income", salary, "40000", "2026-11-10");
        tx(&conn, "expense", food, "12000", "2026-11-15");
        tx(&conn, "income", salary, "40000", "2026-12-10");
        tx(&conn, "expense", food, "9000", "2026-12-20");
        let debt = crate::debts::create(
            &conn,
            &crate::debts::DebtInput {
                kind: "bank_credit".into(),
                name: "Кредит отчёта".into(),
                person: "".into(),
                principal_rubles: "30000".into(),
                annual_rate_percent: "12".into(),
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
        let _ = debt;
        crate::goals::create(
            &conn,
            &crate::goals::GoalInput {
                name: "Отпуск".into(),
                target_rubles: "100000".into(),
                deadline: Some("2027-06-01".to_string()),
                note: "".into(),
                icon: "plane".into(),
                color: "blue".into(),
            },
        )
        .unwrap();

        let report = build_report(&conn, "2026-11-01", "2026-12-31", "Тест отчёта").unwrap();
        assert_eq!(report.months.len(), 2);
        assert_eq!(report.months[0].expense_minor, 1_200_000);
        assert_eq!(report.totals.expense_minor, 2_100_000);
        assert_eq!(report.categories.len(), 1);
        assert_eq!(report.debts.len(), 1);
        assert_eq!(report.goals.len(), 1);
        assert!(!report.top_expenses.is_empty());
        assert!(
            report.top_expenses[0].amount_minor >= report.top_expenses.last().unwrap().amount_minor
        );
    }

    #[test]
    fn csv_report_writes_sections() {
        let conn = open_in_memory().unwrap();
        let salary = category(&conn, "Зарплата");
        let food = category(&conn, "Продукты");
        tx(&conn, "income", salary, "40000", "2026-11-10");
        tx(&conn, "expense", food, "12000", "2026-11-15");
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("report.csv");
        let months = export_csv_report(&conn, &path, "2026-11-01", "2026-11-30", "Отчёт").unwrap();
        assert_eq!(months, 1);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.starts_with('\u{feff}'), "BOM для Excel");
        assert!(text.contains("Сводка"));
        assert!(
            text.contains("Помесячная динамика") || text.contains("Месяц;Доходы;Расходы;Остаток")
        );
        let expected = "12\u{202f}000 ₽";
        assert!(
            text.contains(expected),
            "сумма с разрядами должна быть в отчёте; хвост: {:?}",
            text.chars()
                .rev()
                .take(300)
                .collect::<String>()
                .chars()
                .rev()
                .collect::<String>()
        );
    }

    /// PDF действительно генерируется: файл начинается с %PDF и не пуст.
    /// В окружении без системного шрифта с кириллицей тест пропускается —
    /// на целевой платформе (Windows 10/11) Segoe UI и Arial есть всегда.
    #[test]
    fn pdf_report_renders_document() {
        if load_font_bytes().is_none() {
            eprintln!("пропуск: системный шрифт с кириллицей не найден");
            return;
        }
        let conn = open_in_memory().unwrap();
        let salary = category(&conn, "Зарплата");
        let food = category(&conn, "Продукты");
        tx(&conn, "income", salary, "40000", "2026-11-10");
        tx(&conn, "expense", food, "12000", "2026-11-15");
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("report.pdf");
        export_pdf_report(&conn, &path, "2026-11-01", "2026-11-30", "Отчёт за месяц").unwrap();
        let bytes = std::fs::read(&path).unwrap();
        assert!(bytes.len() > 2000, "PDF не пуст: {} байт", bytes.len());
        assert!(bytes.starts_with(b"%PDF"), "это настоящая PDF-структура");
    }
}
