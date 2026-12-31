/**
 * habits-view.ts — раздел «Привычки и итог месяца» на странице аналитики.
 *
 * Все данные приходят из backend (habits_report): помесячная динамика,
 * растущие категории, необычные операции, повторяющиеся траты, бюджет.
 * Раздел объясняет каждый вывод числами из записей пользователя.
 */

import { api, type HabitsReport } from './services/api';
import { escapeHtml, $, toast, renderIcons } from './ui';
import { money, moneyPlain, monthTitle } from './format';

/** Отрисовка раздела привычек. Вызывается при показе аналитики. */
export async function renderHabits(): Promise<void> {
  const host = $('#habitsSection') as HTMLElement;
  host.innerHTML = `<article class="panel"><div class="empty-state"><i data-lucide="loader-circle"></i>Считаем привычки…</div></article>`;
  try {
    const report = await api.habitsReport();
    host.innerHTML = habitsMarkup(report);
    renderIcons();
  } catch (err) {
    host.innerHTML = `<article class="panel"><div class="empty-state"><i data-lucide="triangle-alert"></i>${escapeHtml(
      err instanceof Error ? err.message : 'Не удалось посчитать привычки',
    )}</div></article>`;
    void toast;
  }
}

function habitsMarkup(report: HabitsReport): string {
  const parts: string[] = [];

  // Итог месяца: выводы с числами.
  parts.push(`<article class="panel habits-summary">
    <b>Итог месяца</b>
    ${report.summary.map((s) => `<p class="dialog-text">${escapeHtml(s)}</p>`).join('')}
  </article>`);

  // Помесячная динамика.
  const monthRows = report.months
    .map((m) => {
      const change =
        m.expense_change_percent == null
          ? ''
          : `<span class="${m.expense_change_percent > 0 ? 'negative' : 'positive'} small">${m.expense_change_percent > 0 ? '+' : '−'}${Math.abs(m.expense_change_percent).toFixed(0).replace('.', ',')}%</span>`;
      return `<tr class="${m.is_current ? 'current-month' : ''}">
        <td>${escapeHtml(monthTitle(m.month))}${m.is_current ? ' <small class="muted">(идёт)</small>' : ''}</td>
        <td class="positive">${moneyPlain(m.income_minor / 100)}</td>
        <td class="negative">${moneyPlain(m.expense_minor / 100)}</td>
        <td class="${m.net_minor >= 0 ? 'positive' : 'negative'}">${moneyPlain(m.net_minor / 100)}</td>
        <td>${change}</td>
      </tr>`;
    })
    .join('');
  parts.push(`<article class="panel">
    <div class="section-title-row"><b>Месяцы</b><small class="muted">В рублях</small></div>
    <div class="habits-table-wrap" role="region" aria-label="Движение средств по месяцам" tabindex="0"><table class="habits-table"><thead><tr><th>Месяц</th><th>Доходы</th><th>Расходы</th><th>Остаток</th><th>Изменение</th></tr></thead><tbody>${monthRows}</tbody></table></div>
  </article>`);

  // Растущие и сокращающиеся категории.
  const trendRow = (t: HabitsReport['growing'][number], up: boolean): string =>
    `<div class="habit-row"><span>${escapeHtml(t.name)}</span><span class="${up ? 'negative' : 'positive'}">${up ? '+' : '−'}${Math.abs(t.change_percent).toFixed(0).replace('.', ',')}% · ${money(t.last_month_minor / 100)} против ${money(t.base_avg_minor / 100)}</span></div>`;
  if (report.growing.length || report.shrinking.length) {
    parts.push(`<article class="panel">
      <b>Категории заметно сдвинулись</b>
      ${report.growing.map((t) => trendRow(t, true)).join('')}
      ${report.shrinking.map((t) => trendRow(t, false)).join('')}
      <p class="dialog-text small muted">Сравнение последнего полного месяца со средним по предыдущим. Порог — 30% и от 1 000 ₽ в месяц.</p>
    </article>`);
  }

  // Необычные операции.
  if (report.unusual.length) {
    parts.push(`<article class="panel">
      <b>Необычные операции месяца</b>
      ${report.unusual
        .map(
          (u) =>
            `<div class="habit-row"><span>${escapeHtml(u.category_name)}${u.note ? ` · ${escapeHtml(u.note)}` : ''}<small class="muted">${escapeHtml(u.reason)}</small></span><b class="negative">${money(u.amount_rubles)}</b></div>`,
        )
        .join('')}
    </article>`);
  }

  // Повторяющиеся необязательные траты.
  if (report.recurring_buys.length) {
    parts.push(`<article class="panel">
      <b>Повторяющиеся траты за 3 месяца</b>
      ${report.recurring_buys
        .map(
          (b) =>
            `<div class="habit-row"><span>«${escapeHtml(b.note)}» · ${escapeHtml(b.category_name)}<small class="muted">${b.count} раз</small></span><b>~${money(b.per_month_minor / 100)} в мес.</b></div>`,
        )
        .join('')}
    </article>`);
  }

  // Бюджет против факта.
  if (report.budget && report.budget.total_limit_minor > 0) {
    const b = report.budget;
    const percent = Math.min(100, Math.round((b.spent_minor / b.total_limit_minor) * 100));
    parts.push(`<article class="panel">
      <b>Бюджет: ${money(b.spent_minor / 100)} из ${money(b.total_limit_minor / 100)}</b>
      <div class="progress-track"><i class="${b.exceeded ? 'over' : ''}" style="width:${percent}%"></i></div>
      ${b.categories_over
        .map(
          (c) =>
            `<div class="habit-row"><span>${escapeHtml(c.category_name)}</span><b class="negative">+${money((c.spent_minor - c.limit_minor) / 100)} сверх лимита</b></div>`,
        )
        .join('')}
    </article>`);
  }

  return parts.join('');
}
