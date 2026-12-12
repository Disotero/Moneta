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

/** «65,6%» — процент с запятой. */
export function percent(value: number, digits = 1): string {
  return `${value.toFixed(digits).replace('.', ',')}%`;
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
 * Период кнопки аналитики → границы [from, to].
 *
 * `month` — выбранный в календаре месяц-опора: для месяца это сам месяц,
 * для квартала/года — квартал/год, в который он входит. Для недели берётся
 * текущая неделя, если выбран текущий месяц, иначе последняя неделя месяца.
 */
export function analyticsRange(
  period: 'week' | 'month' | 'quarter' | 'year',
  month: string = currentMonth(),
): [string, string] {
  const [yearPart, monthPart] = month.split('-');
  const y = Number(yearPart);
  const m = Number(monthPart ?? 1) - 1;
  switch (period) {
    case 'week': {
      const anchor = month === currentMonth() ? new Date() : new Date(y, m + 1, 0);
      const weekday = (anchor.getDay() + 6) % 7; // понедельник = 0
      const from = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - weekday);
      const to = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - weekday + 6);
      return [isoOf(from), isoOf(to)];
    }
    case 'month':
      return monthBounds(month);
    case 'quarter': {
      const qStart = Math.floor(m / 3) * 3;
      const from = new Date(y, qStart, 1);
      const to = new Date(y, qStart + 3, 0);
      return [isoOf(from), isoOf(to)];
    }
    case 'year':
      return [`${y}-01-01`, `${y}-12-31`];
  }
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
