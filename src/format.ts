/**
 * format.ts — форматирование сумм, дат, периодов в русской локали.
 */

const rub = new Intl.NumberFormat('ru-RU', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

/** «48 750 ₽» — сумма в рублях с пробелами-разделителями. */
export function money(amount: number): string {
  return `${rub.format(amount)} ₽`;
}

/** «48 750» — сумма без символа валюты: для таблиц, где ₽ указан в шапке. */
export function moneyPlain(amount: number): string {
  return rub.format(amount);
}

/** «65,6%» — процент с запятой. */
export function percent(value: number, digits = 1): string {
  return `${value.toFixed(digits).replace('.', ',')}%`;
}

/**
 * Разбирает сумму в рублях (строкой) в целые копейки — без float-арифметики.
 * Зеркало validation::parse_amount: разрешены ',' и '.', пробелы-разделители,
 * не более 2 знаков после запятой, максимум 100 000 000 ₽.
 * Пустая строка → 0; некорректный ввод → null (для живого предпросмотра).
 */
export function parseMinor(text: string): number | null {
  const normalized = text.trim().replace(/[\s\u00a0]/g, '').replace(',', '.');
  if (!normalized) return 0;
  const m = /^(\d*)(?:\.(\d{0,2}))?$/.exec(normalized);
  if (!m) return null;
  const whole = m[1] ?? '';
  const fracRaw = m[2] ?? '';
  if (!whole && !fracRaw) return null; // одна точка
  if (whole.length > 12) return null; // защита от потери точности Number
  const frac = fracRaw.padEnd(2, '0');
  const minor = Number(whole || '0') * 100 + Number(frac || '0');
  if (!Number.isFinite(minor) || minor < 0 || minor > 10_000_000_000) return null;
  return minor;
}

/** «+48 750 ₽» / «−26 250 ₽». */
export function signedMoney(amount: number): string {
  const sign = amount >= 0 ? '+' : '−';
  return `${sign}${money(Math.abs(amount))}`;
}

/** «10 дек.» — дата без года. */
export function formatDate(dateIso: string): string {
  const dt = new Date(`${dateIso}T12:00:00`);
  return dt.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
}

/** «10 декабря 2026» — полная дата с годом. */
export function formatDateFull(dateIso: string): string {
  const dt = new Date(`${dateIso}T12:00:00`);
  return dt.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
}

/** «Декабрь 2026» — месяц из YYYY-MM. */
export function monthTitle(month: string): string {
  const parts = month.split('-');
  const year = Number(parts[0]);
  const m = Number(parts[1] ?? 1);
  const dt = new Date(year, m - 1, 15);
  const name = dt.toLocaleDateString('ru-RU', { month: 'long' });
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} ${year}`;
}

/** «+12,4% к прошлому месяцу» / «−7,6% к прошлому месяцу». */
export function changeCaption(changePercent: number | null, what = 'к прошлому месяцу'): string {
  if (changePercent === null) {
    return `Нет данных для сравнения`;
  }
  const sign = changePercent > 0 ? '+' : changePercent < 0 ? '−' : '';
  return `${sign}${Math.abs(changePercent).toFixed(1).replace('.', ',')}% ${what}`;
}

/** Текущая дата YYYY-MM-DD (локальная, не UTC!). */
export function todayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Текущий месяц YYYY-MM. */
export function currentMonth(): string {
  return todayIso().slice(0, 7);
}

/** Границы «за всё время» для сводки на главной. */
export const ALL_TIME_FROM = '1900-01-01';
export const ALL_TIME_TO = '9999-12-31';

/** Границы месяца YYYY-MM → [YYYY-MM-01, YYYY-MM-последний]. */
export function monthBounds(month: string): [string, string] {
  const parts = month.split('-').map(Number);
  const last = new Date(parts[0]!, parts[1]!, 0).getDate();
  return [`${month}-01`, `${month}-${String(last).padStart(2, '0')}`];
}

/** Сдвиг месяца на delta месяцев: «2026-12» + (-1) → «2026-11». */
export function shiftMonth(month: string, delta: number): string {
  const parts = month.split('-').map(Number);
  const total = parts[0]! * 12 + (parts[1]! - 1) + delta;
  const y = Math.floor(total / 12);
  const mm = String(((total % 12) + 12) % 12 + 1).padStart(2, '0');
  return `${y}-${mm}`;
}

/**
 * Аналитический период относительно текущей локальной даты.
 * Неделя начинается в понедельник; незавершённые периоды заканчиваются сегодня.
 */
export function analyticsRange(
  period: 'week' | 'month' | 'quarter' | 'year',
  today: string = todayIso(),
): [string, string] {
  const anchor = parseIsoLocal(today);
  const year = anchor.getFullYear();
  const monthIndex = anchor.getMonth();
  switch (period) {
    case 'week': {
      const weekday = (anchor.getDay() + 6) % 7;
      const from = new Date(year, monthIndex, anchor.getDate() - weekday, 12);
      return [isoOf(from), today];
    }
    case 'month':
      return [isoOf(new Date(year, monthIndex, 1, 12)), today];
    case 'quarter':
      return [isoOf(new Date(year, monthIndex - 2, 1, 12)), today];
    case 'year':
      return [`${year}-01-01`, today];
  }
}

/** Предыдущий сопоставимый период, включая короткие месяцы и високосные годы. */
export function previousAnalyticsRange(
  period: 'week' | 'month' | 'quarter' | 'year',
  today: string = todayIso(),
): [string, string] {
  const [currentFrom, currentTo] = analyticsRange(period, today);
  switch (period) {
    case 'week':
      return [shiftIsoDays(currentFrom, -7), shiftIsoDays(currentTo, -7)];
    case 'month': {
      const [year, month] = currentTo.split('-').map(Number);
      return [isoOf(new Date(year!, month! - 2, 1, 12)), shiftIsoMonths(currentTo, -1)];
    }
    case 'quarter':
      return [monthBounds(shiftMonth(currentFrom.slice(0, 7), -3))[0], shiftIsoMonths(currentTo, -3)];
    case 'year': {
      const previousYear = Number(currentTo.slice(0, 4)) - 1;
      return [`${previousYear}-01-01`, shiftIsoMonths(currentTo, -12)];
    }
  }
}

function parseIsoLocal(value: string): Date {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(year!, month! - 1, day!, 12);
}

export function shiftIsoDays(value: string, delta: number): string {
  const date = parseIsoLocal(value);
  date.setDate(date.getDate() + delta);
  return isoOf(date);
}

function shiftIsoMonths(value: string, delta: number): string {
  const [year, month, day] = value.split('-').map(Number);
  const targetMonth = new Date(year!, month! - 1 + delta, 1, 12);
  const lastDay = new Date(targetMonth.getFullYear(), targetMonth.getMonth() + 1, 0).getDate();
  return isoOf(new Date(targetMonth.getFullYear(), targetMonth.getMonth(), Math.min(day!, lastDay), 12));
}

function isoOf(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** Короткая подпись для оси X графика. */
export function shortBucketLabel(bucket: string): string {
  if (bucket.length === 10) return formatDate(bucket); // день
  if (bucket.includes('W')) return bucket.replace(/^\d{4}-W/, 'W'); // неделя ISO любого года
  const parts = bucket.split('-');
  const dt = new Date(Number(parts[0]), Number(parts[1] ?? 1) - 1, 15);
  return dt.toLocaleDateString('ru-RU', { month: 'short' });
}
