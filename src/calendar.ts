/**
 * calendar.ts — экран финансового календаря: события месяца/30/60/90 дней
 * и прогноз остатков.
 *
 * Данные приходят из backend (calendar_range + forecast_days): запланированные
 * операции, будущие списания регулярных правил, ожидаемые платежи по долгам,
 * дедлайны целей. Прогноз считается на backend от фактического баланса счетов;
 * фактические операции и прогноз здесь визуально разделены.
 */

import { api, type CalendarEntry, type Forecast, type PlannedOperation } from './services/api';
import { $$, escapeHtml, renderIcons, toast } from './ui';
import { money, formatDateFull, todayIso } from './format';
import { confirmDialog } from './dialogs/confirm';
import { createPlannedDialog, editPlannedDialog } from './dialogs/planned';

/** Выбранный горизонт календаря. */
export type CalendarDays = 'month' | 30 | 60 | 90;

let currentDays: CalendarDays = 30;
let calendarRequest = 0;
let onConfirmed: (() => Promise<void>) | undefined;

export function onCalendarTransaction(callback: () => Promise<void>): void {
  onConfirmed = callback;
}

/** Человеческая подпись статуса события. */
const STATUS_LABEL: Record<string, string> = {
  planned: 'ожидается',
  due: 'наступило',
  overdue: 'просрочено',
  done: 'выполнено',
  cancelled: 'отменено',
  scheduled: 'запланировано',
  deadline: 'дедлайн',
};

const SOURCE_LABEL: Record<string, string> = {
  planned: 'план',
  recurring: 'регулярное',
  debt: 'кредит/долг',
  goal: 'цель',
};

/** Границы периода календаря. */
function calendarRange(days: CalendarDays, today: string): { from: string; to: string } {
  const add = (iso: string, delta: number): string => {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(y!, (m ?? 1) - 1, d! + delta);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  };
  if (days === 'month') {
    const month = today.slice(0, 7);
    const last = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
    return { from: today, to: `${month}-${String(last).padStart(2, '0')}` };
  }
  return { from: today, to: add(today, days - 1) };
}

/** Загрузка и отрисовка календаря. Вызывается при открытии страницы и после действий. */
export async function refreshCalendar(): Promise<void> {
  const request = ++calendarRequest;
  const today = todayIso();
  const range = calendarRange(currentDays, today);
  const horizon = Math.round((Date.parse(range.to) - Date.parse(range.from)) / 86_400_000) + 1;
  const caption = document.querySelector('#calendarRangeCaption');
  if (caption) caption.textContent = `${formatDateFull(range.from)} — ${formatDateFull(range.to)}`;

  try {
    const [forecast, calendar, planned] = await Promise.all([
      api.forecastDays(horizon),
      api.calendarRange(range.from, range.to),
      api.listPlanned().catch(() => []),
    ]);
    if (request !== calendarRequest) return;
    renderForecast(forecast);
    const overdue: CalendarEntry[] = planned.filter((item) => item.effective_status === 'overdue').map((item) => ({
      date: item.due_date,
      kind: item.type,
      source: 'planned',
      source_id: item.id,
      title: item.title || item.category_name,
      category_id: item.category_id,
      amount_minor: item.amount_minor,
      amount_rubles: item.amount_rubles,
      status: item.effective_status,
    }));
    renderEntries([...overdue, ...calendar.entries]);
  } catch (err) {
    if (request !== calendarRequest) return;
    const forecast = document.querySelector('#calendarForecast');
    if (forecast) forecast.textContent = '';
    const host = document.querySelector('#calendarEntries');
    if (host) {
      host.innerHTML = `<div class="calendar-empty">${escapeHtml(
        err instanceof Error ? err.message : 'Не удалось загрузить календарь',
      )}</div>`;
    }
  }
}

/** Переключение периода. */
export function setCalendarDays(days: CalendarDays): void {
  currentDays = days;
  $$<HTMLButtonElement>('#calendarPeriod button').forEach((button) => {
    const selected = button.dataset.days === String(days);
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  void refreshCalendar();
}

function renderForecast(forecast: Forecast): void {
  const host = document.querySelector('#calendarForecast');
  if (!host) return;

  const lastDay = forecast.days[forecast.days.length - 1];
  const projectedEnd = lastDay ? lastDay.end_balance_rubles : forecast.start_balance_rubles;
  const deficit = forecast.deficit_date
    ? `<div class="forecast-row warn"><span><i data-lucide="triangle-alert"></i> Дефицит</span><b class="negative">с ${formatDateFull(forecast.deficit_date)}</b></div>`
    : '';

  const spark = forecastSparkline(forecast);

  // Все четыре ячейки одной структуры: подпись / сумма / пояснение —
  // иначе сетка «съезжает»: пустые ячейки выше, чем с пояснением.
  host.innerHTML = `
    <article class="panel forecast-panel">
      <div class="forecast-grid">
        <div class="forecast-cell">
          <span class="metric-label">Сейчас на счетах</span>
          <b>${money(forecast.start_balance_rubles)}</b>
          <small>на ${formatDateFull(todayIso())}</small>
        </div>
        <div class="forecast-cell">
          <span class="metric-label">Прогноз на конец периода</span>
          <b class="${projectedEnd < 0 ? 'negative' : ''}">${money(projectedEnd)}</b>
          <small>${lastDay ? `на ${formatDateFull(lastDay.date)}` : 'период пуст'}</small>
        </div>
        <div class="forecast-cell">
          <span class="metric-label">Минимум ожидается</span>
          <b class="${forecast.min_balance_minor < 0 ? 'negative' : ''}">${money(forecast.min_balance_minor / 100)}</b>
          <small>${formatDateFull(forecast.min_balance_date)}</small>
        </div>
        <div class="forecast-cell">
          <span class="metric-label">Свободно после обязательных</span>
          <b class="${forecast.free_after_mandatory_minor < 0 ? 'negative' : 'positive'}">${money(forecast.free_after_mandatory_rubles)}</b>
          <small>за ${forecast.days.length} дн.</small>
        </div>
      </div>
      ${deficit}
      ${forecast.large_payments.length ? `<div class="forecast-large"><span class="metric-label">Крупные платежи впереди</span>${forecast.large_payments.slice(0, 3).map((p) => `<div class="forecast-row"><span>${escapeHtml(p.title)} · ${formatDateFull(p.date)}</span><b class="negative">−${money(p.amount_rubles)}</b></div>`).join('')}</div>` : ''}
      ${spark}
      <p class="dialog-text small muted">Прогноз — оценка по текущим данным: регулярные правила, запланированные операции и платежи по долгам. Фактические операции показаны в истории, прогноз — пунктиром.</p>
    </article>`;
  renderIcons();
}

/** Компактный график прогноза остатка (SVG). Фактические данные — точка старта. */
function forecastSparkline(forecast: Forecast): string {
  const days = forecast.days;
  if (days.length < 2) return '';
  const width = 460;
  const height = 96;
  const values = [forecast.start_balance_minor, ...days.map((d) => d.end_balance_minor)];
  // Диапазон — только по данным с полями сверху и снизу: ноль тянуть
  // в диапазон нельзя, иначе при ровном балансе линия прилипает к верхней
  // кромке и график выглядит сломанным.
  const dataMin = Math.min(...values);
  const dataMax = Math.max(...values);
  const pad = dataMax > dataMin ? (dataMax - dataMin) * 0.18 : Math.max(Math.abs(dataMax) * 0.08, 100);
  const min = dataMin - pad;
  const max = dataMax + pad;
  const span = max - min || 1;
  const x = (i: number): number => (i / (values.length - 1)) * (width - 8) + 4;
  const y = (v: number): number => height - 10 - ((v - min) / span) * (height - 20);
  const points = values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const minIdx = values.indexOf(dataMin);
  // Заливка под линией имеет смысл, только когда данные реально меняются:
  // при ровном балансе она вырождается в сплошной блок.
  const area =
    dataMax > dataMin
      ? `<polygon class="forecast-area" points="${x(0).toFixed(1)},${height - 4} ${points} ${x(values.length - 1).toFixed(1)},${height - 4}" />`
      : '';
  // Нулевая линия видна, только если ноль попадает в диапазон.
  const zeroLine =
    min < 0 && max > 0
      ? `<line x1="0" y1="${y(0).toFixed(1)}" x2="${width}" y2="${y(0).toFixed(1)}" class="forecast-zero-line" />`
      : '';

  return `<div class="forecast-chart" aria-hidden="true">
    <svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">
      ${area}
      ${zeroLine}
      <polyline points="${points}" class="forecast-line" />
      <circle cx="${x(0).toFixed(1)}" cy="${y(values[0]!).toFixed(1)}" r="3" class="forecast-dot-fact" />
      <circle cx="${x(minIdx).toFixed(1)}" cy="${y(values[minIdx]!).toFixed(1)}" r="3" class="forecast-dot-min" />
    </svg>
  </div>`;
}

function renderEntries(entries: CalendarEntry[]): void {
  const host = document.querySelector('#calendarEntries');
  if (!host) return;
  if (!entries.length) {
    host.innerHTML = `<div class="calendar-empty">На выбранный период событий нет. Запланируйте доход или расход — он появится здесь и в прогнозе.</div>`;
    return;
  }

  // Группировка по датам.
  const byDate = new Map<string, CalendarEntry[]>();
  for (const entry of entries) {
    const list = byDate.get(entry.date) ?? [];
    list.push(entry);
    byDate.set(entry.date, list);
  }

  const today = todayIso();
  const dayNames = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
  const parts: string[] = [];
  for (const [date, dayEntries] of byDate) {
    const dt = new Date(`${date}T12:00:00`);
    const isToday = date === today;
    const dayIncome = dayEntries.filter((e) => e.kind === 'income').reduce((s, e) => s + e.amount_minor, 0);
    const dayExpense = dayEntries.filter((e) => e.kind === 'expense').reduce((s, e) => s + e.amount_minor, 0);
    parts.push(`<div class="calendar-day ${isToday ? 'today' : ''}" data-date="${date}">
      <div class="calendar-day-head">
        <b>${isToday ? 'Сегодня' : formatDateFull(date)}</b>
        <span class="muted small">${dayNames[dt.getDay()]} · приход ${money(dayIncome / 100)} · расход ${money(dayExpense / 100)}</span>
      </div>
      ${dayEntries.map(entryMarkup).join('')}
    </div>`);
  }
  host.innerHTML = parts.join('');
  renderIcons();

  host.querySelectorAll<HTMLButtonElement>('[data-planned-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.plannedAction;
      const id = Number(btn.dataset.id);
      void plannedAction(action, id);
    });
  });
}

function entryMarkup(entry: CalendarEntry): string {
  const amountClass = entry.kind === 'income' ? 'positive' : entry.kind === 'expense' ? 'negative' : 'muted';
  const amountSign = entry.kind === 'expense' ? '−' : entry.kind === 'income' ? '+' : '';
  const badge = STATUS_LABEL[entry.status] ?? entry.status;
  const source = SOURCE_LABEL[entry.source] ?? entry.source;
  const statusClass = entry.status;
  const pending = ['planned', 'due', 'overdue'].includes(entry.status);
  const actions = entry.source === 'planned'
    ? `<span class="calendar-actions">
        ${pending ? `<button class="text-button" data-planned-action="confirm" data-id="${entry.source_id}">Выполнить</button>
        <button class="text-button" data-planned-action="cancel" data-id="${entry.source_id}">Отменить</button>` : ''}
        ${entry.status === 'cancelled' ? `<button class="text-button" data-planned-action="restore" data-id="${entry.source_id}">Вернуть</button>` : ''}
        ${pending || entry.status === 'cancelled' ? `<button class="text-button" data-planned-action="edit" data-id="${entry.source_id}">Изменить</button>
        <button class="text-button" data-planned-action="delete" data-id="${entry.source_id}">Удалить</button>` : ''}
      </span>`
    : '';
  return `<div class="calendar-entry source-${entry.source} status-${statusClass}">
    <span class="calendar-entry-main">
      <b>${escapeHtml(entry.title)}</b>
      <small>${source} · ${badge}</small>
    </span>
    <span class="calendar-entry-amount ${amountClass}">${amountSign}${money(entry.amount_rubles)}</span>
    ${actions}
  </div>`;
}

/** Действия с запланированной операцией. */
export async function plannedAction(action: string | undefined, id: number): Promise<void> {
  if (!action) return;
  try {
    if (action === 'confirm') {
      const ok = await confirmDialog(
        'Создать фактическую операцию с сегодняшней датой и пометить запись выполненной?',
        'Выполнить',
      );
      if (!ok) return;
      await api.confirmPlanned(id);
      await onConfirmed?.();
    } else if (action === 'cancel') {
      await api.setPlannedStatus(id, 'cancelled');
    } else if (action === 'restore') {
      await api.setPlannedStatus(id, 'planned');
    } else if (action === 'delete') {
      const ok = await confirmDialog('Удалить запланированную операцию?', 'Удалить');
      if (!ok) return;
      await api.deletePlanned(id);
    } else if (action === 'edit') {
      const planned = await api.listPlanned();
      const target = planned.find((p) => p.id === id);
      if (target) editPlannedDialog(target, () => void refreshCalendar());
      return; // диалог сам обновит календарь
    }
    await refreshCalendar();
    toast(
      action === 'confirm'
        ? 'Операция создана, запись выполнена'
        : action === 'cancel'
          ? 'Запись отменена'
          : action === 'restore'
            ? 'Запись снова в ожидании'
            : 'Запись удалена',
    );
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Не удалось выполнить действие');
  }
}

export function openPlannedDialog(): void {
  createPlannedDialog(() => void refreshCalendar());
}

/** Текущий тип для экспорта. */
export type { PlannedOperation };
