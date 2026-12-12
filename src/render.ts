/**
 * render.ts — функции рендеринга экранов из данных store.
 *
 * Разметка 1:1 с прототипом (те же классы, та же структура), только цифры
 * теперь приходят из backend.
 */

import type { CategoryShare, Goal, PeriodTotals, Transaction, TrendPoint } from './services/api';
import { api } from './services/api';
import { analyticsRange, currentMonth, formatDate, monthBounds, money, percent, previousAnalyticsRange, shortBucketLabel, signedMoney, todayIso } from './format';
import { allTimeTotals, budgetFor, categoryBudgetsFor, sharesFor, store, totalsFor, trendFor, visibleCategories } from './store';
import { $, $$, emptyState, escapeHtml, renderIcons } from './ui';

const COLOR_VARS = ['green', 'blue', 'purple', 'orange', 'red'] as const;

/** Строка операции (как transactionMarkup прототипа). */
export function transactionMarkup(t: Transaction): string {
  const sign = t.type === 'income' ? '+' : '−';
  const cls = t.type === 'income' ? 'income' : 'food'; // базовый цвет иконки расходов
  return `<article class="transaction-row" data-id="${t.id}">
    <span class="transaction-icon ${cls}"><i data-lucide="${escapeHtml(t.icon)}"></i></span>
    <span class="transaction-info"><b>${escapeHtml(t.category_name)}</b><small>${formatDate(t.date)}${t.note ? ` · ${escapeHtml(t.note)}` : ''}</small></span>
    <strong class="transaction-amount ${t.type === 'income' ? 'positive' : 'negative'}">${sign}${money(t.amount_rubles)}</strong>
  </article>`;
}

/** Сводка: общий баланс за всё время, доходы и расходы за текущий месяц. */
export async function renderHome(): Promise<void> {
  const allTime = await allTimeTotals();
  const [monthFrom] = monthBounds(currentMonth());
  const monthTotals = await totalsFor(monthFrom, todayIso());
  $('#totalBalance').textContent = money(allTime.net_rubles);
  $('#homeIncome').textContent = money(monthTotals.income_rubles);
  $('#homeExpense').textContent = money(monthTotals.expense_rubles);

  // Категории расходов также ограничены текущим месяцем.
  const shares = await sharesFor(monthFrom, todayIso());
  const donut = $('#homeDonut') as HTMLElement;
  const total = shares.reduce((s, x) => s + x.amount_rubles, 0);
  $('#homeDonut .donut-center strong').textContent = money(total);
  $('#homeLegend').innerHTML = shares.length
    ? shares.slice(0, 4)
        .map((s) => `<div class="legend-row"><span class="legend-dot ${s.color}"></span><span>${escapeHtml(s.name)}</span><b>${s.percent}%</b></div>`)
        .join('')
    : `<div class="legend-row"><span class="legend-dot green"></span><span>Нет расходов за месяц</span><b></b></div>`;
  donut.style.background = donutGradient(shares);

  // Последние операции остаются из всей истории.
  const recent = store.transactions.slice(0, 3);
  $('#recentTransactions').innerHTML = recent.length
    ? recent.map(transactionMarkup).join('')
    : emptyState('receipt', 'Операций пока нет');

  await renderHomeGoals();
  renderIcons();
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
  $('#homeGoals').innerHTML = goals
    .slice(0, 3)
    .map(goalMarkup)
    .join('');
}

/** Строка цели с прогрессом. */
export function goalMarkup(g: Goal): string {
  const progress = Math.min(100, g.percent);
  const doneClass = g.done ? ' goal-done' : '';
  const deadline = g.deadline ? ` · до ${formatDate(g.deadline)}` : '';
  return `<article class="goal-row${doneClass}" data-id="${g.id}">
    <span class="transaction-icon ${g.color}"><i data-lucide="${escapeHtml(g.icon)}"></i></span>
    <div class="goal-info">
      <b>${escapeHtml(g.name)}</b>
      <small>${money(g.saved_rubles)} из ${money(g.target_rubles)}${deadline}</small>
      <div class="progress-track"><i style="width:${progress.toFixed(1)}%"></i></div>
    </div>
    <strong class="goal-percent ${g.done ? 'positive' : ''}">${percent(g.percent, 0)}</strong>
  </article>`;
}

/** conic-gradient пончика по долям категорий (цвета категорий из БД). */
function donutGradient(shares: CategoryShare[]): string {
  if (!shares.length) {
    return 'conic-gradient(var(--panel2) 0 100%)';
  }
  const total = shares.reduce((s, x) => s + x.amount_rubles, 0) || 1;
  let acc = 0;
  const stops = shares.map((s) => {
    const from = (acc / total) * 100;
    acc += s.amount_rubles;
    const to = (acc / total) * 100;
    return `var(--${s.color}) ${from.toFixed(2)}% ${to.toFixed(2)}%`;
  });
  return `conic-gradient(${stops.join(',')})`;
}

/** Аналитика: карточки, график, структура, сравнение. */
export async function renderAnalytics(
  period: 'week' | 'month' | 'quarter' | 'year',
): Promise<void> {
  const [from, to] = analyticsRange(period);
  const [previousFrom, previousTo] = previousAnalyticsRange(period);
  const totals = await totalsFor(from, to);
  const previousTotals = await totalsFor(previousFrom, previousTo);
  $('#analyticsIncome').textContent = money(totals.income_rubles);
  $('#analyticsExpense').textContent = money(totals.expense_rubles);
  $('#analyticsPeriodCaption').textContent = `${formatDate(from)} — ${formatDate(to)}`;

  const grouping = period === 'week' || period === 'month' ? 'day' : 'month';
  const points = await trendFor(from, to, grouping);
  renderLineChart(points, totals);

  const shares = await sharesFor(from, to);
  $('#analyticsBreakdown').innerHTML = shares.length
    ? shares.map((s) => `<div class="breakdown-row">
        <span class="breakdown-label"><i class="legend-dot ${s.color}"></i>${escapeHtml(s.name)}</span>
        <strong>${money(s.amount_rubles)} · ${s.percent}%</strong>
        <div class="breakdown-track"><i style="width:${s.percent}%;background:var(--${s.color})"></i></div>
      </div>`).join('')
    : emptyState('pie-chart', 'Расходов за период нет');

  const titleEl = document.getElementById('comparisonTitle');
  if (titleEl) titleEl.textContent = comparisonTitle(period);
  renderComparisonPanel(totals, previousTotals, from, to, previousFrom, previousTo);
  renderIcons();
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
        <div class="compare-track"><i style="width:${Math.max(2, previousAmount / max * 100)}%"></i></div>
        <b>${money(previousAmount / 100)}</b>
      </div>`
    : `<div class="compare-row compare-row-no-data">
        <span>${escapeHtml(previousLabel)}</span><span class="compare-no-data">Нет данных</span>
      </div>`;
  const currentRow = currentAmount > 0
    ? `<div class="compare-row">
        <span>${escapeHtml(currentLabel)}</span>
        <div class="compare-track"><i class="current" style="width:${Math.max(2, currentAmount / max * 100)}%"></i></div>
        <b>${money(currentAmount / 100)}</b>
      </div>`
    : `<div class="compare-row compare-row-no-data">
        <span>${escapeHtml(currentLabel)}</span><span class="compare-no-data">Нет расходов</span>
      </div>`;

  panel.innerHTML = `${previousRow}${currentRow}${comparisonCaption(previousAmount, currentAmount)}`;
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

/** SVG-график доходов/расходов (тривиальные полилинии по точкам). */
function renderLineChart(points: TrendPoint[], totals: PeriodTotals): void {
  const area = $('.chart-area');
  const xLabels = $('.chart-x-labels');
  const summary = $('.chart-summary');
  const panel = $('.chart-panel');
  if (!area || !xLabels || !summary) return;

  if (points.length === 0) {
    panel?.classList.add('is-empty');
    area.innerHTML = emptyState('chart-line', 'Нет операций за выбранный период');
    xLabels.innerHTML = '';
    summary.innerHTML = '';
    return;
  }

  panel?.classList.remove('is-empty');
  const maxMinor = Math.max(...points.flatMap((p) => [p.income_minor, p.expense_minor]), 1);
  const niceMax = niceCeil(maxMinor / 100); // в рублях
  const height = 178;
  const width = 320;
  const toY = (minor: number) => height - 12 - (minor / 100 / niceMax) * (height - 24);
  const toX = (i: number) => (points.length === 1 ? width / 2 : (i / (points.length - 1)) * width);

  const line = (values: number[]) =>
    values.map((v, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)} ${toY(v).toFixed(1)}`).join(' ');

  const incomePath = line(points.map((p) => p.income_minor));
  const expensePath = line(points.map((p) => p.expense_minor));
  const areaPath = `${incomePath} L${width} ${height - 12} L0 ${height - 12}Z`;

  area.innerHTML = `
    <div class="chart-y-labels">${[4, 3, 2, 1, 0].map((k) => `<span>${Math.round((niceMax * k) / 4 / 1000) >= 1 ? `${Math.round((niceMax * k) / 4 / 1000)}k` : Math.round((niceMax * k) / 4)}</span>`).join('')}</div>
    <svg class="line-chart" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="График доходов и расходов">
      <defs><linearGradient id="greenFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#55bd8b" stop-opacity=".22"/><stop offset="1" stop-color="#55bd8b" stop-opacity="0"/></linearGradient></defs>
      <path class="gridline" d="${[0, 1, 2, 3, 4].map((k) => `M0 ${(12 + (k * (height - 24)) / 4).toFixed(1)}H${width}`).join(' ')}"/>
      <path class="area" d="${areaPath}"/>
      <path class="income-line" d="${incomePath}"/>
      <path class="expense-line" d="${expensePath}"/>
    </svg>`;

  const step = Math.max(1, Math.floor(points.length / 5));
  xLabels.innerHTML = points
    .filter((_, i) => i % step === 0)
    .map((p) => `<span>${escapeHtml(shortBucketLabel(p.bucket))}</span>`)
    .join('');

  const net = totals.net_rubles;
  summary.innerHTML = `<strong>${signedMoney(net)}</strong><span class="${net >= 0 ? 'positive' : 'negative'} small">за выбранный период</span>`;
}

/** Красивый верх оси Y: округление до красивого числа. */
function niceCeil(value: number): number {
  const magnitude = 10 ** Math.floor(Math.log10(value || 1));
  return Math.ceil(value / magnitude) * magnitude;
}

/** Список операций с группировкой по датам и текущими фильтрами. */
export function renderTransactions(): void {
  const search = $('#transactionSearch') as HTMLInputElement;
  const categoryFilter = $('#categoryFilter') as HTMLSelectElement;
  const q = search.value.trim().toLowerCase();
  const cat = categoryFilter.value;
  const activeType = $$('#transactionFilters button').find((b) => b.classList.contains('selected'))?.getAttribute('data-filter') ?? 'all';

  let list = store.transactions.filter((t) => {
    if (activeType !== 'all' && t.type !== activeType) return false;
    if (cat !== 'all' && String(t.category_id) !== cat) return false;
    if (q && !`${t.category_name} ${t.note}`.toLowerCase().includes(q)) return false;
    return true;
  });

  // Итог по текущим фильтрам (как в платных приложениях: видно,
  // сколько найдено и на какую сумму).
  const totalsRow = $('#filterTotals');
  const filtersActive = activeType !== 'all' || cat !== 'all' || q !== '';
  if (filtersActive && list.length) {
    const income = list.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount_minor, 0) / 100;
    const expense = list.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount_minor, 0) / 100;
    totalsRow.innerHTML = `Найдено: <b>${list.length}</b> · Доходы <b class="positive">${money(income)}</b> · Расходы <b class="negative">${money(expense)}</b>`;
    totalsRow.classList.remove('hidden');
  } else {
    totalsRow.classList.add('hidden');
  }

  const groups = new Map<string, Transaction[]>();
  for (const t of list) {
    const arr = groups.get(t.date) ?? [];
    arr.push(t);
    groups.set(t.date, arr);
  }

  const today = todayIso();
  $('#allTransactions').innerHTML = groups.size
    ? Array.from(groups.entries())
        .map(
          ([date, items]) =>
            `<div class="date-group">${date === today ? 'Сегодня' : formatDate(date)}</div>${items.map(transactionMarkup).join('')}`,
        )
        .join('')
    : emptyState('receipt', 'Операций не найдено');
  renderIcons();
}

/** Фильтр категорий в списке операций. */
export function renderCategoryFilterOptions(): void {
  const select = $('#categoryFilter') as HTMLSelectElement;
  const current = select.value;
  select.innerHTML =
    '<option value="all">Все категории</option>' +
    store.categories
      .filter((c) => !c.is_hidden)
      .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
      .join('');
  if (current && [...select.options].some((o) => o.value === current)) select.value = current;
}

/** Экран бюджета. */
export async function renderBudget(): Promise<void> {
  const overview = await budgetFor(store.month);
  $('#budgetLimit').textContent = overview.total_limit_minor > 0 ? money(overview.total_limit_rubles) : 'Не задан';
  $('#budgetSpent').textContent = money(overview.spent_rubles);
  $('#budgetLeft').textContent = money(overview.left_rubles);
  const progress = $('#budgetProgress') as HTMLElement;
  progress.style.width = `${overview.used_percent}%`;
  const percentRow = $('#budgetPercent');
  percentRow.textContent = overview.total_limit_minor > 0
    ? `${percent(overview.used_percent_raw)} бюджета использовано`
    : 'Лимит не задан — нажмите карандаш, чтобы установить';
  percentRow.classList.toggle('negative', overview.exceeded);

  const limits = await categoryBudgetsFor(store.month);
  $('#budgetCategories').innerHTML = limits.length
    ? limits
        .map(
          (b) => `<article class="budget-category" data-id="${b.category_id}">
            <div class="budget-category-top">
              <span class="transaction-icon ${b.color}"><i data-lucide="${escapeHtml(b.icon)}"></i></span>
              <span class="budget-category-name">${escapeHtml(b.name)}</span>
              <span class="budget-category-value">${money(b.spent_rubles)} / ${money(b.limit_rubles)}</span>
            </div>
            <div class="progress-track"><i style="width:${Math.min(100, b.used_percent ?? 0)}%;${b.exceeded ? 'background:var(--red)' : ''}"></i></div>
          </article>`,
        )
        .join('')
    : emptyState('wallet', 'Лимиты категорий не заданы');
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
      (c) => `<button type="button" class="category-option ${c.id === selected ? 'selected' : ''}" data-category="${c.id}">
        <i data-lucide="${escapeHtml(c.icon)}"></i><span>${escapeHtml(c.name)}</span>
      </button>`,
    )
    .join('');
  renderIcons();
  return selected;
}

export { COLOR_VARS };
