/**
 * render.ts — функции рендеринга экранов из данных store.
 *
 * Разметка следует структуре прототипа (те же классы), но графики
 * построены на SVG (пончик с ховером сегментов, сглаженный график
 * с тултипом), списки появляются каскадом, а суммы «накручиваются».
 */

import type { Account, CategoryShare, Goal, PeriodTotals, Transaction, Transfer, TrendPoint } from './services/api';
import { api } from './services/api';
import { analyticsRange, currentMonth, formatDate, formatDateFull, monthBounds, monthTitle, money, percent, previousAnalyticsRange, shiftMonth, shortBucketLabel, signedMoney, todayIso } from './format';
import { budgetFor, categoryBudgetsFor, sharesFor, store, totalsFor, trendFor, visibleCategories } from './store';
import { applyFilter, history, historyHasMore, periodBounds, type HistoryFilter, type HistoryPeriod } from './history';
import { $, $$, emptyState, escapeHtml, renderIcons } from './ui';
import { animateProgress, countUp } from './motion';
import { dayBudgetInsight, forecastInsight, insightMarkup, runwayInsight, upcomingThisMonth } from './insights';

const COLOR_VARS = ['green', 'blue', 'purple', 'orange', 'red'] as const;

/** Месяц тепловой карты (Д-7): пользователь может листать назад, */
/** чтобы посмотреть прошлые месяцы, и вперёд — до текущего. */
let heatmapMonth = currentMonth();

/** Цвет иконки операции — из категории, с мягкой подложкой. */
function iconStyle(color: string): string {
  return `color:var(--${color});background:color-mix(in srgb, var(--${color}) 16%, var(--bg4))`;
}

/** Строка операции. */
export function transactionMarkup(t: Transaction, showDate = false): string {
  const sign = t.type === 'income' ? '+' : '−';
  const detail = [showDate ? formatDate(t.date) : '', showDate && store.accounts.filter((account) => !account.is_archived).length === 1 ? '' : t.account_name, t.note].filter(Boolean).map(escapeHtml).join(' · ');
  return `<button type="button" class="transaction-row" data-id="${t.id}">
    <span class="transaction-icon" style="${iconStyle(t.color)}"><i data-lucide="${escapeHtml(t.icon)}"></i></span>
    <span class="transaction-info"><b>${escapeHtml(t.category_name)}</b><small>${detail}</small></span>
    <strong class="transaction-amount ${t.type === 'income' ? 'positive' : 'negative'}">${sign}${money(t.amount_rubles)}</strong>
  </button>`;
}

/** Строка перевода между счетами. */
export function transferMarkup(x: Transfer, showDate = false): string {
  const note = x.note ? ` · ${escapeHtml(x.note)}` : '';
  return `<button type="button" class="transaction-row" data-transfer-id="${x.id}">
    <span class="transaction-icon transfer"><i data-lucide="arrow-left-right"></i></span>
    <span class="transaction-info"><b>Перевод</b><small>${showDate ? `${formatDate(x.date)} · ` : ''}${escapeHtml(x.from_account_name)} → ${escapeHtml(x.to_account_name)}${note}</small></span>
    <strong class="transaction-amount transfer-amount">${money(x.amount_rubles)}</strong>
  </button>`;
}

let homeRequest = 0;

/** Сводка: общий баланс по счетам, доходы и расходы за текущий месяц. */
export async function renderHome(): Promise<void> {
  const request = ++homeRequest;
  const month = currentMonth();
  const today = todayIso();
  const [monthFrom] = monthBounds(month);
  const [monthTotals, shares, latestPage] = await Promise.all([
    totalsFor(monthFrom, today),
    sharesFor(monthFrom, today),
    api.listTransactionsPage({}, 3, 0).catch(() => null),
  ]);
  if (request !== homeRequest) return;
  // «Общий баланс» — сумма текущих балансов активных счетов, как в карточках
  // ниже и в подсказках («денег хватит до»). Баланс счёта уже включает
  // движения по кредитам и вкладам; прежняя метрика «доходы − расходы за всё
  // время» их не видела и противоречила сумме карточек. Суммируем копейки —
  // и переводим в рубли один раз в конце.
  const activeAccounts = store.accounts.filter((a) => !a.is_archived);
  const totalBalanceMinor = activeAccounts.reduce((sum, a) => sum + a.balance_minor, 0);
  countUp($('#totalBalance') as HTMLElement, totalBalanceMinor / 100);
  $('#homePeriod').textContent = monthTitle(month);
  $('#homeIncome').textContent = money(monthTotals.income_rubles);
  $('#homeExpense').textContent = money(monthTotals.expense_rubles);

  // График и легенда используют один и тот же набор категорий.
  const legend = $('#homeLegend');
  const donut = $<HTMLElement>('#homeDonut');
  donut.hidden = !shares.length;
  legend.closest('.category-overview')?.classList.toggle('is-empty', !shares.length);
  const total = shares.reduce((sum, share) => sum + share.amount_minor, 0);
  const visibleShares = shares.length > 4 ? shares.slice(0, 3) : shares;
  if (visibleShares.length < shares.length) {
    const other = total - visibleShares.reduce((sum, share) => sum + share.amount_minor, 0);
    visibleShares.push({
      ...shares[3]!,
      name: 'Остальные категории',
      color: 'muted',
      amount_rubles: other / 100,
      amount_minor: other,
      percent: total > 0 ? other * 100 / total : 0,
    });
  }
  legend.innerHTML = visibleShares.length
    ? `<p class="legend-total"><span>Всего за месяц</span><strong>${money(total / 100)}</strong></p>` +
      visibleShares.map((share) => `<div class="legend-row"><i class="legend-dot ${share.color}"></i><span>${escapeHtml(share.name)}</span><b>${money(share.amount_rubles)}</b><span class="legend-share">${percent(share.percent, 0)}</span></div>`).join('')
    : emptyState('pie-chart', 'В этом месяце расходов пока нет');
  renderDonutSvg(donut, visibleShares);

  renderHomeAccounts();

  if (latestPage) store.recentTransactions = latestPage.items;
  const recent = recentFeed(3);
  const recentBox = $<HTMLElement>('#recentTransactions');
  const recentFocus = transactionFocus(recentBox);
  recentBox.innerHTML = latestPage
    ? recent.length
      ? recent.map((row) => row.kind === 'tx' ? transactionMarkup(row.tx, true) : transferMarkup(row.transfer, true)).join('')
      : emptyState('receipt', 'Добавьте первую операцию кнопкой «+»')
    : emptyState('triangle-alert', 'Не удалось загрузить последние операции');
  if (recentFocus) restoreTransactionFocus(recentBox, recentFocus);

  await renderHomeInsights();
  await renderHomePayments();

  await renderHomeGoals();
  await renderHomeDebts();
  renderIcons();
}

/** Активные счета и их текущие балансы. */
function renderHomeAccounts(): void {
  const accounts = store.accounts.filter((account) => !account.is_archived);
  $('#accountStrip').innerHTML = accounts.length
    ? accounts.map(accountChipMarkup).join('')
    : emptyState('wallet', 'Создайте счёт в управлении счетами');
}

function accountChipMarkup(a: Account): string {
  return `<button class="account-chip" data-account="${a.id}" title="Операции счёта ${escapeHtml(a.name)}">
    <span class="transaction-icon" style="${iconStyle(a.color)}"><i data-lucide="${escapeHtml(a.icon)}"></i></span>
    <span class="account-chip-name">${escapeHtml(a.name)}</span>
    <strong class="account-balance ${a.balance_rubles < 0 ? 'negative' : ''}">${money(a.balance_rubles)}</strong>
  </button>`;
}

/** Подсказки: дневной бюджет, прогноз, «денег хватит до…». */
async function renderHomeInsights(): Promise<void> {
  const box = $('#homeInsights');
  const today = todayIso();
  const monthFrom = monthBounds(currentMonth())[0];
  const [monthTotals, budget, rules, accounts] = await Promise.all([
    totalsFor(monthFrom, today),
    budgetFor(currentMonth()).catch(() => null),
    api.listRecurring().catch(() => []),
    api.listAccounts().catch(() => [] as Account[]),
  ]);
  const upcoming = upcomingThisMonth(rules, today);
  const parts: string[] = [];
  const dayBudget = dayBudgetInsight(budget, today);
  if (dayBudget) parts.push(insightMarkup(dayBudget));
  const forecast = forecastInsight(monthTotals.expense_rubles, budget, upcoming, today);
  if (forecast) parts.push(insightMarkup(forecast));
  const runway = runwayInsight(accounts, monthTotals.expense_rubles, upcoming, today);
  if (runway) parts.push(insightMarkup(runway));
  box.innerHTML = parts.join('');
}

/** Платёжный календарь: регулярные списания месяца; доходы — отдельной строкой. */
async function renderHomePayments(): Promise<void> {
  const section = $('#paymentsSection');
  const panel = $('#paymentsPanel');
  const rules = await api.listRecurring().catch(() => []);
  const today = todayIso();
  const upcoming = upcomingThisMonth(rules, today);
  if (!upcoming.length) {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');
  // Д-2: в сумму «до конца месяца» входят только расходы; регулярные
  // доходы показываются своей строкой и в итог не подмешиваются.
  const payments = upcoming.filter((r) => r.type === 'expense');
  const incomes = upcoming.filter((r) => r.type === 'income');
  const total = payments.reduce((s, r) => s + r.amount_minor, 0);
  const incomeTotal = incomes.reduce((s, r) => s + r.amount_minor, 0);
  const rows = upcoming
    .slice(0, 4)
    .map((r) => {
      const due = r.next_date === today ? 'payment-due' : r.type === 'expense' && daysUntil(r.next_date, today) <= 3 ? 'payment-soon' : '';
      const label = r.next_date === today ? 'сегодня' : formatDate(r.next_date);
      const sign = r.type === 'income' ? 'positive' : '';
      return `<div class="payment-row">
        <span class="transaction-icon" style="${iconStyle(r.color)}"><i data-lucide="${escapeHtml(r.icon)}"></i></span>
        <span class="payment-info"><b>${escapeHtml(r.category_name)}</b><small>${label}${r.note ? ` · ${escapeHtml(r.note)}` : ''}</small></span>
        <strong class="payment-amount ${due} ${sign}">${r.type === 'income' ? '+' : ''}${money(r.amount_rubles)}</strong>
      </div>`;
    })
    .join('');
  panel.innerHTML = `${rows}${
    upcoming.length > 4 ? `<div class="payment-row"><span class="payment-info"><small>…и ещё ${upcoming.length - 4} в этом месяце</small></span></div>` : ''
  }<div class="payments-header payments-total">
    ${payments.length ? `<b>Расходы: ${money(total / 100)}</b>` : ''}
    ${incomes.length ? `<b class="positive">Доходы: +${money(incomeTotal / 100)}</b>` : ''}
  </div>`;
}

/** Цели накоплений на главной: до 3 целей с прогрессом. */
export async function renderHomeGoals(): Promise<void> {
  const goals = await api.listGoals();
  const section = $('#homeGoalsSection');
  if (!goals.length) {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');
  const box = $('#homeGoals');
  box.innerHTML = goals
    .slice(0, 3)
    .map(goalMarkup)
    .join('');
  box.querySelectorAll<HTMLElement>('.progress-track i').forEach((fill, i) => {
    animateProgress(fill, Math.min(100, goals[i]?.percent ?? 0));
  });
}

/** Активные долги и вклады на главной: до 3 записей с прогрессом.
 * Завершённые и архивные записи сюда не попадают — они в архиве. */
export async function renderHomeDebts(): Promise<void> {
  const all = await api.listDebts().catch(() => []);
  const debts = all.filter((d) => d.status === 'active');
  const section = $('#debtsSection');
  section.classList.remove('hidden');
  const box = $('#homeDebts');
  if (!debts.length) {
    // Серая, но кликабельная надпись: клик по списку открывает менеджер.
    box.innerHTML =
      '<button type="button" class="text-button" data-home-debts><i data-lucide="landmark"></i>Открыть список долгов и вкладов</button>';
    return;
  }
  box.innerHTML = debts
    .slice(0, 3)
    .map((d) => {
      const isDeposit = d.kind === 'deposit';
      const progress = !isDeposit && d.principal_minor > 0
        ? Math.min(100, Math.round((d.paid_principal_minor / d.principal_minor) * 100))
        : 0;
      const title = d.person ? `${escapeHtml(d.name)} — ${escapeHtml(d.person)}` : escapeHtml(d.name);
      const sub = isDeposit
        ? `Вклад ${money(d.remaining_rubles)} · проценты ${money(d.accrued_interest_minor / 100)}`
        : `Остаток ${money(d.remaining_rubles)} из ${money(d.principal_rubles)}`;
      return `<button type="button" class="goal-row debt-row-home" data-id="${d.id}">
        <span class="transaction-icon" style="${iconStyle(d.color)}"><i data-lucide="${escapeHtml(d.icon)}"></i></span>
        <span class="goal-info">
          <b>${title}</b>
          <small>${sub}</small>
          <span class="progress-track"><i style="${isDeposit ? 'background:var(--green)' : ''}"></i></span>
        </span>
        <strong class="goal-percent">${isDeposit ? `${d.annual_rate_percent.toFixed(1).replace('.', ',')}%` : `${progress}%`}</strong>
      </button>`;
    })
    .join('');
  box.querySelectorAll<HTMLElement>('.progress-track i').forEach((fill, i) => {
    const d = debts[i];
    if (!d) return;
    const progress = d.kind !== 'deposit' && d.principal_minor > 0
      ? Math.min(100, (d.paid_principal_minor / d.principal_minor) * 100)
      : 0;
    animateProgress(fill, progress);
  });
}

/** Строка цели с прогрессом. */
function goalMarkup(g: Goal): string {
  const doneClass = g.done ? ' goal-done' : '';
  const deadline = g.deadline ? ` · до ${formatDate(g.deadline)}` : '';
  return `<button type="button" class="goal-row${doneClass}" data-id="${g.id}">
    <span class="transaction-icon" style="${iconStyle(g.color)}"><i data-lucide="${escapeHtml(g.icon)}"></i></span>
    <span class="goal-info">
      <b>${escapeHtml(g.name)}</b>
      <small>${money(g.saved_rubles)} из ${money(g.target_rubles)}${deadline}</small>
      <span class="progress-track"><i></i></span>
    </span>
    <strong class="goal-percent ${g.done ? 'positive' : ''}">${percent(g.percent, 0)}</strong>
  </button>`;
}

/** SVG-пончик по долям категорий: дуги со stroke-dasharray. */
function renderDonutSvg(container: HTMLElement, shares: CategoryShare[]): void {
  if (!shares.length) {
    container.querySelector('svg')?.remove();
    return;
  }
  const size = 120;
  const r = (size - 13) / 2;
  // pathLength=1 нормализует длину окружности: доли задаются напрямую.
  const segments = shares
    .map((s) => {
      const frac = s.amount_rubles / (shares.reduce((sum, x) => sum + x.amount_rubles, 0) || 1);
      return `<circle class="donut-seg" r="${r}" cx="${size / 2}" cy="${size / 2}" pathLength="1"
        stroke="var(--${s.color})" stroke-dasharray="${frac.toFixed(4)} ${1 - frac}" stroke-dashoffset="${(-cumulative(shares, s)).toFixed(4)}"
        data-name="${escapeHtml(s.name)}" data-value="${money(s.amount_rubles)}"/>`;
    })
    .join('');
  container.querySelector('svg')?.remove();
  container.insertAdjacentHTML('beforeend', `<svg viewBox="0 0 ${size} ${size}" role="img" aria-label="Структура расходов">${segments}</svg>`);
}

/** Сумма долей до текущей (для сдвига начала дуги). */
function cumulative(shares: CategoryShare[], current: CategoryShare): number {
  let sum = 0;
  for (const s of shares) {
    if (s === current) break;
    sum += s.amount_rubles;
  }
  const total = shares.reduce((sum, s) => sum + s.amount_rubles, 0) || 1;
  return sum / total;
}

let analyticsRequest = 0;

/** Аналитика: сводка, график, структура, сравнение, тепловая карта. */
export async function renderAnalytics(
  period: 'week' | 'month' | 'quarter' | 'year',
): Promise<void> {
  const request = ++analyticsRequest;
  const [from, to] = analyticsRange(period);
  const [previousFrom, previousTo] = previousAnalyticsRange(period);
  const grouping = period === 'week' || period === 'month' ? 'day' : 'month';
  const [totals, previousTotals, points, shares] = await Promise.all([
    totalsFor(from, to),
    totalsFor(previousFrom, previousTo),
    trendFor(from, to, grouping),
    sharesFor(from, to),
  ]);
  if (request !== analyticsRequest) return;
  $('#analyticsIncome').textContent = money(totals.income_rubles);
  $('#analyticsExpense').textContent = money(totals.expense_rubles);
  $('#analyticsPeriodCaption').textContent = `${formatDateFull(from)} — ${formatDateFull(to)}`;

  renderLineChart(points, totals);
  const breakdown = $('#analyticsBreakdown');
  breakdown.innerHTML = shares.length
    ? shares.map((s) => `<div class="breakdown-row">
        <span class="breakdown-label"><i class="legend-dot ${s.color}"></i>${escapeHtml(s.name)}</span>
        <strong>${money(s.amount_rubles)} · ${s.percent}%</strong>
        <div class="breakdown-track"><i style="background:var(--${s.color})"></i></div>
      </div>`).join('')
    : emptyState('pie-chart', 'Расходов за период нет');
  breakdown.querySelectorAll<HTMLElement>('.breakdown-track i').forEach((fill, i) => {
    animateProgress(fill, shares[i]?.percent ?? 0);
  });

  const titleEl = document.getElementById('comparisonTitle');
  if (titleEl) titleEl.textContent = comparisonTitle(period);
  renderComparisonPanel(totals, previousTotals, from, to, previousFrom, previousTo);
  renderIcons();
  await renderHeatmap();
}

/** Тепловая карта расходов выбранного месяца. */
async function renderHeatmap(): Promise<void> {
  const panel = $('#heatmapPanel');
  const month = heatmapMonth;
  const [from, to] = monthBounds(month);
  const points = await trendFor(from, to, 'day');
  if (month !== heatmapMonth) return;
  const byDay = new Map(points.map((p) => [p.bucket, p.expense_minor]));
  const [y, m] = month.split('-').map(Number);
  const daysTotal = new Date(y!, m!, 0).getDate();
  const today = todayIso();
  // 1-е число месяца: день недели (Пн=0) для сдвига сетки.
  const firstDow = (new Date(y!, m! - 1, 1).getDay() + 6) % 7;

  // Д-7: шкала — от максимума месяца, а не константа 25 000 ₽/день:
  // карта читается и при тратах 1 000 ₽, и при 100 000 ₽ в день.
  const spentValues = [...byDay.values()];
  const maxSpent = Math.max(1, ...spentValues);

  // Выбор месяца: назад/вперёд на один месяц от показанного.
  const todayMonth = currentMonth();
  const canGoNext = month < todayMonth;
  const monthTitle = new Date(y!, m! - 1, 15).toLocaleDateString('ru-RU', { month: 'long' });

  const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']
    .map((day) => `<span class="heatmap-weekday" aria-hidden="true">${day}</span>`).join('');
  let cells = '<span class="heatmap-cell empty-day" aria-hidden="true"></span>'.repeat(firstDow);
  for (let day = 1; day <= daysTotal; day += 1) {
    const iso = `${month}-${String(day).padStart(2, '0')}`;
    const spent = byDay.get(iso) ?? 0;
    const future = iso > today;
    // Keep dates readable at peak spending. Cells and legend share the same
    // scale. A few large charges should leave small purchases distinguishable.
    const ratio = spent / maxSpent;
    const level = spent <= 0 ? 0 : ratio <= 0.1 ? 1 : ratio <= 0.3 ? 2 : ratio <= 0.6 ? 3 : 4;
    cells += `<span class="heatmap-cell ${future ? 'future' : 'heat-' + level}" title="${iso}: ${money(spent / 100)}">${day}</span>`;
  }
  panel.innerHTML = `
    <div class="heatmap-title">
      <h2>${monthTitle.charAt(0).toUpperCase() + monthTitle.slice(1)} ${y}</h2>
      <span class="heatmap-nav">
        <button class="icon-button" id="heatmapPrev" title="Предыдущий месяц" ${month <= '1900-01' ? 'disabled' : ''}><i data-lucide="chevron-left"></i></button>
        <button class="icon-button" id="heatmapNext" title="Следующий месяц" ${canGoNext ? '' : 'disabled'}><i data-lucide="chevron-right"></i></button>
      </span>
    </div>
    <div class="heatmap-grid">${weekdays}${cells}</div>
    <div class="heatmap-legend"><span>Меньше</span>${[0, 1, 2, 3, 4].map(level => `<i class="heat-${level}"></i>`).join('')}<span>Больше</span></div>`;

  const prev = panel.querySelector('#heatmapPrev');
  const next = panel.querySelector('#heatmapNext');
  prev?.addEventListener('click', () => {
    heatmapMonth = shiftMonth(heatmapMonth, -1);
    void renderHeatmap();
  });
  next?.addEventListener('click', () => {
    heatmapMonth = shiftMonth(heatmapMonth, 1);
    void renderHeatmap();
  });
  renderIcons(panel);
}

function renderComparisonPanel(
  current: PeriodTotals,
  previous: PeriodTotals,
  currentFrom: string,
  currentTo: string,
  previousFrom: string,
  previousTo: string,
): void {
  const panel = $('.comparison-panel');
  if (!panel) return;
  const currentAmount = current.expense_minor;
  const previousAmount = previous.expense_minor;

  if (currentAmount === 0 && previousAmount === 0) {
    panel.classList.add('is-empty');
    panel.innerHTML = `<div class="comparison-empty">
      <i data-lucide="calendar-x"></i>
      <strong>Пока нет данных для сравнения</strong>
      <span>За оба периода расходов не было</span>
    </div>`;
    return;
  }

  panel.classList.remove('is-empty');
  const max = Math.max(currentAmount, previousAmount, 1);
  const previousLabel = compareLabel(previousFrom, previousTo);
  const currentLabel = compareLabel(currentFrom, currentTo);
  const previousRow = previousAmount > 0
    ? `<div class="compare-row">
        <span>${escapeHtml(previousLabel)}</span>
        <div class="compare-track"><i data-prev style="width:0%"></i></div>
        <b>${money(previousAmount / 100)}</b>
      </div>`
    : `<div class="compare-row compare-row-no-data">
        <span>${escapeHtml(previousLabel)}</span><span class="compare-no-data">Нет данных</span>
      </div>`;
  const currentRow = currentAmount > 0
    ? `<div class="compare-row">
        <span>${escapeHtml(currentLabel)}</span>
        <div class="compare-track"><i class="current" data-cur style="width:0%"></i></div>
        <b>${money(currentAmount / 100)}</b>
      </div>`
    : `<div class="compare-row compare-row-no-data">
        <span>${escapeHtml(currentLabel)}</span><span class="compare-no-data">Нет расходов</span>
      </div>`;

  panel.innerHTML = `${previousRow}${currentRow}${comparisonCaption(previousAmount, currentAmount)}`;
  animateProgress(panel.querySelector('[data-prev]') as HTMLElement | null, previousAmount / max * 100);
  animateProgress(panel.querySelector('[data-cur]') as HTMLElement | null, currentAmount / max * 100);
}

/** Заголовок сравнения для выбранного периода. */
function comparisonTitle(period: 'week' | 'month' | 'quarter' | 'year'): string {
  switch (period) {
    case 'week': return 'Сравнение с прошлой неделей';
    case 'month': return 'Сравнение с прошлым месяцем';
    case 'quarter': return 'Сравнение с предыдущими 3 месяцами';
    case 'year': return 'Сравнение с прошлым годом';
  }
}

function compareLabel(from: string, to: string): string {
  const fy = Number(from.slice(0, 4));
  const fm = Number(from.slice(5, 7));
  const ty = Number(to.slice(0, 4));
  const tm = Number(to.slice(5, 7));
  if (fy === ty && fm === tm && from.endsWith('-01') && isMonthEnd(to)) return monthName(fy, fm);
  return `${shortDate(from)}–${shortDate(to)}`;
}

function isMonthEnd(dateIso: string): boolean {
  const y = Number(dateIso.slice(0, 4));
  const m = Number(dateIso.slice(5, 7));
  const d = Number(dateIso.slice(8, 10));
  return d === new Date(y, m, 0).getDate();
}

function monthName(year: number, month: number): string {
  const name = new Date(year, month - 1, 15).toLocaleDateString('ru-RU', { month: 'long' });
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function shortDate(dateIso: string): string {
  return `${dateIso.slice(8, 10)}.${dateIso.slice(5, 7)}`;
}

function comparisonCaption(previousAmount: number, currentAmount: number): string {
  if (previousAmount === 0) {
    return `<p class="comparison-note"><i data-lucide="info"></i> Нет данных за предыдущий период</p>`;
  }
  const change = (currentAmount - previousAmount) / previousAmount * 100;
  if (change === 0) return `<p class="comparison-note"><i data-lucide="minus"></i> Расходы не изменились</p>`;
  const down = change < 0;
  const cls = down ? 'positive' : 'negative';
  const icon = down ? 'trending-down' : 'trending-up';
  const word = down ? 'снизились' : 'выросли';
  return `<p class="${cls} small"><i data-lucide="${icon}"></i> Расходы ${word} на ${Math.abs(change).toFixed(1).replace('.', ',')}%</p>`;
}

/** SVG-график доходов и расходов с равномерным шагом периода. */
function renderLineChart(points: TrendPoint[], totals: PeriodTotals): void {
  const area = $('.chart-area');
  const summary = $('.chart-summary');
  const panel = $('.chart-panel');

  panel.classList.toggle('is-empty', !points.length);
  if (!points.length) {
    area.innerHTML = emptyState('chart-line', 'Нет операций за выбранный период');
    summary.innerHTML = '';
    return;
  }

  const maxMinor = Math.max(...points.flatMap((p) => [p.income_minor, p.expense_minor]), 1);
  const niceMax = niceCeil(maxMinor / 100);
  const height = 166;
  const width = 320;
  const inset = 4;
  const base = height - 11;
  const toY = (minor: number) => base - minor / 100 / niceMax * (base - 11);
  const toX = (index: number) => points.length === 1 ? width / 2 : inset + index / (points.length - 1) * (width - 2 * inset);
  const labelStep = Math.ceil((points.length - 1) / 4) || 1;
  const labels = points.map((point, index) => {
    const isLast = index === points.length - 1;
    if (!isLast && (index % labelStep !== 0 || (index > 0 && points.length - 1 - index < labelStep * 0.6))) return '';
    const align = points.length === 1 ? '' : index === 0 ? 'axis-start' : isLast ? 'axis-end' : '';
    return `<span class="${align}" style="left:${toX(index) / width * 100}%">${escapeHtml(shortBucketLabel(point.bucket))}</span>`;
  }).join('');
  const series = (minor: 'income_minor' | 'expense_minor', style: string) => {
    const coordinates = points.map((point, index) => `${toX(index)},${toY(point[minor])}`).join(' ');
    return points.length === 1
      ? `<circle class="${style} chart-point" cx="${toX(0)}" cy="${toY(points[0]![minor])}" r="3"/>`
      : `<polyline class="${style}" points="${coordinates}"/>`;
  };
  const axis = new Intl.NumberFormat('ru-RU', { notation: 'compact', maximumFractionDigits: 2 });
  area.innerHTML = `
    <div class="chart-y-labels" aria-hidden="true">${[4, 3, 2, 1, 0].map((k) => `<span>${axis.format(niceMax * k / 4)}</span>`).join('')}</div>
    <svg class="line-chart" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="График доходов и расходов. Используйте стрелки для просмотра значений." tabindex="0">
      <path class="gridline" d="${[0, 1, 2, 3, 4].map((k) => `M0 ${11 + k * (base - 11) / 4}H${width}`).join(' ')}"/>
      ${series('income_minor', 'income-line')}
      ${series('expense_minor', 'expense-line')}
      <line class="chart-hover-line" x1="0" x2="0" y1="11" y2="${base}"/>
    </svg>
    <div class="chart-x-labels" aria-hidden="true">${labels}</div>
    <div class="chart-tooltip" role="status" id="chartTooltip"></div>`;

  const svg = $<SVGSVGElement>('.line-chart', area);
  const crosshair = $<SVGLineElement>('.chart-hover-line', svg);
  const tooltip = $<HTMLElement>('#chartTooltip', area);
  let index = 0;
  const show = (next: number) => {
    index = Math.max(0, Math.min(points.length - 1, next));
    const point = points[index]!;
    const x = toX(index);
    crosshair.setAttribute('x1', String(x));
    crosshair.setAttribute('x2', String(x));
    crosshair.style.opacity = '1';
    tooltip.innerHTML = `<b>${escapeHtml(shortBucketLabel(point.bucket))}</b>
      <span class="row"><i class="legend-dot green"></i> Доходы ${money(point.income_minor / 100)}</span>
      <span class="row"><i class="legend-dot red"></i> Расходы ${money(point.expense_minor / 100)}</span>`;
    tooltip.classList.add('show');
  };
  const hide = () => {
    crosshair.style.opacity = '0';
    tooltip.classList.remove('show');
  };
  svg.addEventListener('pointermove', (event) => {
    const rect = svg.getBoundingClientRect();
    const plotWidth = width - 2 * inset;
    const relativeX = (event.clientX - rect.left) / rect.width * width - inset;
    show(Math.round(relativeX / plotWidth * (points.length - 1)));
  });
  svg.addEventListener('pointerleave', () => {
    if (document.activeElement !== svg) hide();
  });
  svg.addEventListener('focus', () => show(index));
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    show(index + (event.key === 'ArrowLeft' ? -1 : 1));
  });

  summary.innerHTML = `<span>Доходы минус расходы</span><strong class="${totals.net_rubles >= 0 ? 'positive' : 'negative'}">${signedMoney(totals.net_rubles)}</strong>`;
}

function niceCeil(value: number): number {
  const magnitude = 10 ** Math.floor(Math.log10(value || 1));
  return Math.ceil(value / magnitude) * magnitude;
}

/** Общая лента: операции и переводы, свежие первыми. */
type FeedRow = { kind: 'tx'; tx: Transaction; date: string; id: number } | { kind: 'transfer'; transfer: Transfer; date: string; id: number };

function recentFeed(limit: number): FeedRow[] {
  const rows: FeedRow[] = [
    ...store.recentTransactions.map((tx) => ({ kind: 'tx' as const, tx, date: tx.date, id: tx.id })),
    ...store.transfers.map((transfer) => ({ kind: 'transfer' as const, transfer, date: transfer.date, id: transfer.id })),
  ];
  return rows.sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id).slice(0, limit);
}

/** Читает фильтры истории из элементов управления. */
function readHistoryFilter(): HistoryFilter {
  const search = ($('#transactionSearch') as HTMLInputElement).value;
  const cat = ($('#categoryFilter') as HTMLSelectElement).value;
  const account = ($('#accountFilter') as HTMLSelectElement | null)?.value ?? 'all';
  const period = (($('#periodFilter') as HTMLSelectElement | null)?.value ?? 'all') as HistoryPeriod;
  const activeType = $$('#transactionFilters button').find((b) => b.classList.contains('selected'))?.getAttribute('data-filter') ?? 'all';
  return {
    type: activeType as HistoryFilter['type'],
    categoryId: cat === 'all' ? null : Number(cat),
    accountId: account === 'all' ? null : Number(account),
    search,
    period,
  };
}

/**
 * Список операций с группировкой по датам, фильтрами и переводами.
 * Операции загружаются постранично (history.ts); при смене фильтра
 * загружается первая страница, иначе окно просто перерисовывается.
 */
export async function renderTransactions(): Promise<void> {
  await applyFilter(readHistoryFilter());
  paintTransactions();
}

function transactionFocus(container: Element): string | null {
  const focus = document.activeElement;
  if (!(focus instanceof HTMLElement) || !container.contains(focus) || !focus.matches('.transaction-row')) return null;
  return focus.dataset.id ? `[data-id="${focus.dataset.id}"]` : `[data-transfer-id="${focus.dataset.transferId}"]`;
}

function restoreTransactionFocus(container: Element, selector: string): void {
  const fallback = container.closest('.page')?.querySelector<HTMLElement>('h1');
  (container.querySelector<HTMLElement>(selector) ?? fallback)?.focus({ preventScroll: true });
}

/** Перерисовка ленты из загруженного окна истории (без запросов). */
export function paintTransactions(): void {
  const f = history.filter;
  const q = f.search.trim().toLowerCase();
  const [from, to] = periodBounds(f.period);
  // Переводы — полный список (их мало, в аналитике не участвуют).
  const transfers = store.transfers.filter((x) => {
    if (f.type !== 'all' && f.type !== 'transfer') return false;
    if (f.categoryId != null) return false;
    if ((from && x.date < from) || (to && x.date > to)) return false;
    if (f.accountId != null && x.from_account_id !== f.accountId && x.to_account_id !== f.accountId) return false;
    if (q && !`${x.from_account_name} ${x.to_account_name} ${x.note}`.toLowerCase().includes(q)) return false;
    return true;
  });

  // Итог по текущим фильтрам: доходы/расходы — серверный агрегат по ВСЕМУ
  // фильтру (не по загруженной странице), переводы не считаются доходом/расходом.
  const totalsRow = $('#filterTotals');
  const filtersActive = f.type !== 'all' || f.categoryId != null || f.accountId != null || q !== '' || f.period !== 'all';
  const foundCount = history.total + transfers.length;
  if (filtersActive && foundCount > 0 && !history.loading && !history.error) {
    const transferSum = transfers.reduce((s, x) => s + x.amount_minor, 0);
    totalsRow.innerHTML = `Найдено: <b>${foundCount}</b> · Доходы <b class="positive">${money(history.incomeMinor / 100)}</b> · Расходы <b class="negative">${money(history.expenseMinor / 100)}</b>${transfers.length ? ` · Переводы <b>${money(transferSum / 100)}</b>` : ''}`;
    totalsRow.classList.remove('hidden');
  } else {
    totalsRow.classList.add('hidden');
  }

  const today = todayIso();
  const list = $('#allTransactions');
  // Перерисовка не должна сбрасывать прокрутку.
  const focusedMore = list.querySelector('[data-history-more]') === document.activeElement;
  const focusedTransaction = transactionFocus(list);
  const scrollParent = list.closest('.page');
  const scrollTop = scrollParent?.scrollTop ?? 0;

  if (history.loading) {
    list.innerHTML = '<div class="skeleton-list"><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div></div>';
  } else if (history.error) {
    list.innerHTML = `<div class="empty-state"><i data-lucide="triangle-alert"></i>${escapeHtml(history.error)}<div><button class="text-button" data-history-retry>Повторить</button></div></div>`;
  } else {
    const rows: FeedRow[] = [
      ...history.items.map((tx) => ({ kind: 'tx' as const, tx, date: tx.date, id: tx.id })),
      ...transfers.map((transfer) => ({ kind: 'transfer' as const, transfer, date: transfer.date, id: transfer.id })),
    ].sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
    const groups = new Map<string, FeedRow[]>();
    for (const row of rows) {
      const arr = groups.get(row.date) ?? [];
      arr.push(row);
      groups.set(row.date, arr);
    }
    const body = groups.size
      ? Array.from(groups.entries())
          .map(
            ([date, items]) =>
              `<h2 class="date-group"><time datetime="${date}">${date === today ? 'Сегодня' : formatDateFull(date)}</time></h2><div class="ledger-group">${items.map((row) => (row.kind === 'tx' ? transactionMarkup(row.tx) : transferMarkup(row.transfer))).join('')}</div>`,
          )
          .join('')
      : emptyState('receipt', filtersActive ? 'По этим фильтрам операций нет' : 'Добавьте первую операцию кнопкой «+»');
    const remaining = history.total - history.items.length;
    const more = historyHasMore()
      ? `<div class="history-count">Показано ${history.items.length} из ${history.total}</div>
         <button class="secondary-button wide history-more" data-history-more ${history.loadingMore ? 'disabled' : ''}>${history.loadingMore ? 'Загрузка…' : `Показать ещё (${remaining})`}</button>`
      : '';
    list.innerHTML = body + more;
  }
  if (focusedTransaction) restoreTransactionFocus(list, focusedTransaction);
  if (focusedMore) {
    list.querySelector<HTMLElement>('[data-history-more], [data-history-retry]')?.focus({ preventScroll: true });
    if (!list.contains(document.activeElement)) {
      [...list.querySelectorAll<HTMLElement>('.transaction-row')].at(-1)?.focus({ preventScroll: true });
    }
  }
  if (scrollParent) scrollParent.scrollTop = scrollTop;
  renderIcons();
}

/** Фильтр категорий в списке операций. */
export function renderCategoryFilterOptions(): void {
  const select = $('#categoryFilter') as HTMLSelectElement;
  const current = select.value;
  select.innerHTML =
    '<option value="all">Все категории</option>' +
    store.categories
      .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}${c.is_hidden ? ' (скрыта)' : ''}</option>`)
      .join('');
  if (current && [...select.options].some((o) => o.value === current)) select.value = current;
}

/** Фильтр счетов в списке операций. */
export function renderAccountFilterOptions(): void {
  const select = $('#accountFilter') as HTMLSelectElement;
  const current = select.value;
  select.innerHTML =
    '<option value="all">Все счета</option>' +
    store.accounts
      .map((a) => `<option value="${a.id}">${escapeHtml(a.name)}${a.is_archived ? ' (архив)' : ''}</option>`)
      .join('');
  if (current && [...select.options].some((o) => o.value === current)) select.value = current;
}

let budgetRequest = 0;

/** Экран бюджета. */
export async function renderBudget(): Promise<void> {
  const request = ++budgetRequest;
  const month = store.month;
  const today = todayIso();
  const [from] = monthBounds(month);
  const isCurrent = month === currentMonth();
  const [overview, limits, rules, totals] = await Promise.all([
    budgetFor(month),
    categoryBudgetsFor(month),
    isCurrent ? api.listRecurring().catch(() => []) : [],
    isCurrent ? totalsFor(from, today) : null,
  ]);
  if (request !== budgetRequest) return;

  const hasLimit = overview.total_limit_minor > 0;
  $('#budgetLimit').textContent = hasLimit ? money(overview.total_limit_rubles) : 'Не задан';
  $('#budgetSpent').textContent = money(overview.spent_rubles);
  $('#budgetLeftLabel').textContent = overview.exceeded ? 'Сверх лимита' : 'Осталось';
  const left = $('#budgetLeft');
  left.textContent = hasLimit ? money(overview.exceeded ? (overview.spent_minor - overview.total_limit_minor) / 100 : overview.left_rubles) : '—';
  left.classList.toggle('positive', hasLimit && !overview.exceeded);
  left.classList.toggle('negative', overview.exceeded);
  const progress = $<HTMLElement>('#budgetProgress');
  progress.classList.toggle('over-limit', overview.exceeded);
  animateProgress(progress, overview.used_percent);
  const percentRow = $('#budgetPercent');
  percentRow.textContent = hasLimit ? `Использовано ${percent(overview.used_percent_raw)} лимита` : 'Установите лимит, чтобы видеть остаток';
  percentRow.classList.toggle('negative', overview.exceeded);

  const parts: string[] = [];
  if (isCurrent && totals) {
    const upcoming = upcomingThisMonth(rules, today);
    const dayBudget = dayBudgetInsight(overview, today);
    const forecast = forecastInsight(totals.expense_rubles, overview, upcoming, today);
    if (dayBudget) parts.push(insightMarkup(dayBudget));
    if (forecast) parts.push(insightMarkup(forecast));
  }
  $('#budgetInsights').innerHTML = parts.join('');

  const list = $('#budgetCategories');
  list.innerHTML = limits.length
    ? limits
        .map(
          (b) => `<button type="button" class="budget-category" data-id="${b.category_id}">
            <span class="budget-category-top">
              <span class="transaction-icon" style="${iconStyle(b.color)}"><i data-lucide="${escapeHtml(b.icon)}"></i></span>
              <span class="budget-category-name">${escapeHtml(b.name)}</span>
              <span class="budget-category-value">${money(b.spent_rubles)} / ${money(b.limit_rubles)}</span>
            </span>
            <span class="progress-track"><i style="${b.exceeded ? 'background:var(--red)' : ''}"></i></span>
          </button>`,
        )
        .join('')
    : emptyState('wallet', 'Лимиты категорий не заданы');
  list.querySelectorAll<HTMLElement>('.budget-category .progress-track i').forEach((fill, i) => {
    const limit = limits[i];
    animateProgress(fill, Math.min(100, limit?.used_percent ?? 0));
  });
  renderIcons();
}

/** Заполнение категорий в модальном окне операции. */
export function renderCategoryPicker(selectedType: 'income' | 'expense', selectedCategory: number | null): number | null {
  const list = visibleCategories(selectedType);
  // Категория редактируемой операции могла быть скрыта; показываем её отдельной
  // опцией, чтобы сохранение правки не подменяло категорию молча.
  const hidden = selectedCategory != null && !list.some((c) => c.id === selectedCategory)
    ? store.categories.find((c) => c.id === selectedCategory && c.type === selectedType)
    : undefined;
  const shown = hidden ? [hidden, ...list] : list;
  const box = $('#categoryPicker');
  if (!shown.length) {
    box.innerHTML = `<div class="empty-state" style="grid-column:1/-1"><i data-lucide="tags"></i>Категорий нет — создайте в настройках</div>`;
    renderIcons();
    return null;
  }
  const selected = shown.some((c) => c.id === selectedCategory) ? selectedCategory : shown[0]!.id;
  box.innerHTML = shown
    .map(
      (c) => `<button type="button" class="category-option ${c.id === selected ? 'selected' : ''}" data-category="${c.id}" aria-pressed="${c.id === selected}">
        <i data-lucide="${escapeHtml(c.icon)}"></i><span>${escapeHtml(c.name)}</span>
      </button>`,
    )
    .join('');
  renderIcons();
  return selected;
}

/** Заполнение счетов в модальном окне операции. */
export function renderAccountPicker(selectedAccount: number | null, originalAccount?: number): number | null {
  const list = store.accounts.filter((a) => !a.is_archived || a.id === originalAccount);
  const box = $('#accountPicker');
  if (!list.length) {
    box.innerHTML = `<div class="empty-state" style="grid-column:1/-1"><i data-lucide="wallet"></i>Счетов нет — создайте в настройках</div>`;
    renderIcons();
    return null;
  }
  const selected = list.some((a) => a.id === selectedAccount) ? selectedAccount : list[0]!.id;
  box.innerHTML = list
    .map(
      (a) => `<button type="button" class="account-option ${a.id === selected ? 'selected' : ''}" data-account="${a.id}" aria-pressed="${a.id === selected}">
        <span class="transaction-icon" style="${iconStyle(a.color)}"><i data-lucide="${escapeHtml(a.icon)}"></i></span>
        <b>${escapeHtml(a.name)}${a.is_archived ? ' (архив)' : ''}</b>
        <small>${money(a.balance_rubles)}</small>
      </button>`,
    )
    .join('');
  renderIcons();
  return selected;
}

function daysUntil(iso: string, today: string): number {
  return Math.round((new Date(`${iso}T12:00:00`).getTime() - new Date(`${today}T12:00:00`).getTime()) / 86_400_000);
}

export { COLOR_VARS };
