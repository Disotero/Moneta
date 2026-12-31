/**
 * history.ts — постраничная история операций.
 *
 * Операции загружаются с backend страницами по 50 (стабильный порядок:
 * дата по убыванию, при одинаковых датах — id по убыванию). Фильтры и
 * период применяются на сервере ДО пагинации; итоги («Найдено», доходы,
 * расходы) считаются по всему отфильтрованному набору, а не по странице,
 * поэтому пагинация не меняет суммы и аналитику.
 *
 * После одиночных мутаций (создание/правка/удаление) загруженное окно
 * обновляется на месте — вся история повторно не загружается. Загруженное
 * окно всегда остаётся непрерывным префиксом отфильтрованного списка,
 * поэтому смещение следующей страницы = числу загруженных операций.
 *
 * Переводы остаются полным списком (их мало, они не участвуют в аналитике)
 * и подмешиваются в ленту на клиенте.
 */

import { api, type Transaction, type TransactionFilter } from './services/api';
import { currentMonth, monthBounds, shiftMonth, todayIso } from './format';

/** Размер страницы по умолчанию (разумный дефолт; backend ограничивает 1..200). */
export const HISTORY_PAGE_SIZE = 50;

export type HistoryTypeFilter = 'all' | 'income' | 'expense' | 'transfer';
export type HistoryPeriod = 'all' | 'month' | 'prevMonth' | 'year';

export interface HistoryFilter {
  type: HistoryTypeFilter;
  categoryId: number | null;
  accountId: number | null;
  search: string;
  period: HistoryPeriod;
}

export const DEFAULT_HISTORY_FILTER: HistoryFilter = {
  type: 'all',
  categoryId: null,
  accountId: null,
  search: '',
  period: 'all',
};

export interface HistoryState {
  /** Загруженные операции — префикс отфильтрованного списка. */
  items: Transaction[];
  /** Всего операций под фильтром (не только загруженных). */
  total: number;
  /** Доходы по всему фильтру, копейки. */
  incomeMinor: number;
  /** Расходы по всему фильтру, копейки. */
  expenseMinor: number;
  /** Первая загрузка / смена фильтра. */
  loading: boolean;
  /** Догрузка следующей страницы. */
  loadingMore: boolean;
  error: string | null;
  filter: HistoryFilter;
}

export const history: HistoryState = {
  items: [],
  total: 0,
  incomeMinor: 0,
  expenseMinor: 0,
  loading: false,
  loadingMore: false,
  error: null,
  filter: { ...DEFAULT_HISTORY_FILTER },
};

/** Защита от гонок: ответ устаревшего запроса не перетирает свежий. */
let generation = 0;

export function historyHasMore(): boolean {
  return history.filter.type !== 'transfer' && history.items.length < history.total;
}

/** Границы периода фильтра (включительно); undefined — без ограничения. */
export function periodBounds(period: HistoryPeriod): [string | undefined, string | undefined] {
  switch (period) {
    case 'month':
      return monthBounds(currentMonth());
    case 'prevMonth':
      return monthBounds(shiftMonth(currentMonth(), -1));
    case 'year': {
      const year = todayIso().slice(0, 4);
      return [`${year}-01-01`, `${year}-12-31`];
    }
    default:
      return [undefined, undefined];
  }
}

/** Фильтр для backend: тип «переводы» операции не запрашивает. */
function backendFilter(f: HistoryFilter): TransactionFilter {
  const [from, to] = periodBounds(f.period);
  const filter: TransactionFilter = {};
  if (from) filter.date_from = from;
  if (to) filter.date_to = to;
  if (f.type === 'income' || f.type === 'expense') filter.type = f.type;
  if (f.categoryId != null) filter.category_id = f.categoryId;
  if (f.accountId != null) filter.account_id = f.accountId;
  const q = f.search.trim();
  if (q) filter.search = q;
  return filter;
}

/** Сравнение в порядке списка: свежие первыми, при равных датах — больший id. */
function compareDesc(a: Transaction, b: Transaction): number {
  return b.date.localeCompare(a.date) || b.id - a.id;
}

/** Вставка operation в загруженное окно с сохранением порядка. */
function insertSorted(tx: Transaction): void {
  const idx = history.items.findIndex((t) => compareDesc(tx, t) < 0);
  if (idx < 0) history.items.push(tx);
  else history.items.splice(idx, 0, tx);
}

/** Совпадение операции с фильтром — зеркало серверного filter_clause. */
export function matchesFilter(t: Transaction, f: HistoryFilter): boolean {
  if (f.type === 'transfer') return false;
  if (f.type !== 'all' && t.type !== f.type) return false;
  if (f.categoryId != null && t.category_id !== f.categoryId) return false;
  if (f.accountId != null && t.account_id !== f.accountId) return false;
  const [from, to] = periodBounds(f.period);
  if (from && t.date < from) return false;
  if (to && t.date > to) return false;
  const q = f.search.trim().toLowerCase();
  if (q && ![t.category_name, t.note, t.account_name].some((value) => value.toLowerCase().includes(q))) return false;
  return true;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Первая страница под текущим фильтром (сброс окна). */
export async function loadFirstPage(): Promise<void> {
  const gen = ++generation;
  history.loading = true;
  history.loadingMore = false;
  history.error = null;
  try {
    if (history.filter.type === 'transfer') {
      history.items = [];
      history.total = 0;
      history.incomeMinor = 0;
      history.expenseMinor = 0;
    } else {
      const page = await api.listTransactionsPage(backendFilter(history.filter), HISTORY_PAGE_SIZE, 0);
      if (gen !== generation) return;
      history.items = page.items;
      history.total = page.total;
      history.incomeMinor = page.income_minor;
      history.expenseMinor = page.expense_minor;
    }
  } catch (err) {
    if (gen === generation) history.error = errorMessage(err);
  } finally {
    if (gen === generation) history.loading = false;
  }
}

/** Следующая страница: смещение = числу загруженных операций. */
export async function loadMore(): Promise<void> {
  if (history.loading || history.loadingMore || !historyHasMore()) return;
  const gen = generation;
  history.loadingMore = true;
  history.error = null;
  try {
    const page = await api.listTransactionsPage(
      backendFilter(history.filter),
      HISTORY_PAGE_SIZE,
      history.items.length,
    );
    if (gen !== generation) return;
    const known = new Set(history.items.map((t) => t.id));
    history.items = [...history.items, ...page.items.filter((t) => !known.has(t.id))];
    history.total = page.total;
    history.incomeMinor = page.income_minor;
    history.expenseMinor = page.expense_minor;
  } catch (err) {
    if (gen === generation) history.error = errorMessage(err);
  } finally {
    if (gen === generation) history.loadingMore = false;
  }
}

/** Итоги фильтра без загрузки строк (после мутаций). */
async function refreshAggregates(): Promise<void> {
  const gen = generation;
  if (history.filter.type === 'transfer') {
    history.total = 0;
    history.incomeMinor = 0;
    history.expenseMinor = 0;
    return;
  }
  try {
    const totals = await api.transactionsFilterTotals(backendFilter(history.filter));
    if (gen !== generation) return;
    history.total = totals.total;
    history.incomeMinor = totals.income_minor;
    history.expenseMinor = totals.expense_minor;
  } catch {
    // Итоги не критичны для самой строки; следующая загрузка обновит их.
  }
}

/** Создана операция: вставляем в окно на месте, если подходит под фильтр. */
export async function applyCreated(tx: Transaction): Promise<void> {
  if (history.loading || history.loadingMore) return reloadWindow();
  const last = history.items[history.items.length - 1];
  if (matchesFilter(tx, history.filter) && (!historyHasMore() || !last || compareDesc(tx, last) <= 0)) {
    insertSorted(tx);
  }
  await refreshAggregates();
}

/** Обновлена операция: заменяем/убираем/вставляем строку на месте. */
export async function applyUpdated(tx: Transaction): Promise<void> {
  if (history.loading || history.loadingMore) return reloadWindow();
  const last = history.items.at(-1);
  const partial = historyHasMore();
  const idx = history.items.findIndex((t) => t.id === tx.id);
  if (idx >= 0) history.items.splice(idx, 1);
  if (matchesFilter(tx, history.filter) && (!partial || !last || compareDesc(tx, last) <= 0)) {
    insertSorted(tx);
  }
  await refreshAggregates();
}

/** Удалена операция: убираем строку из окна, итоги обновляем агрегатом. */
export async function applyDeleted(id: number): Promise<void> {
  if (history.loading || history.loadingMore) return reloadWindow();
  const idx = history.items.findIndex((t) => t.id === id);
  if (idx >= 0) history.items.splice(idx, 1);
  await refreshAggregates();
}

/**
 * Перезагрузка загруженного окна (не всей истории) после массовых или
 * внешних изменений: импорт, восстановление базы, проценты по долгам,
 * регулярные правила. Limit = сколько уже загружено (минимум страница).
 */
export async function reloadWindow(): Promise<void> {
  const gen = ++generation;
  if (history.filter.type === 'transfer') return;
  history.loading = true;
  history.loadingMore = false;
  history.error = null;
  const filter = backendFilter(history.filter);
  const limit = Math.max(HISTORY_PAGE_SIZE, history.items.length);
  try {
    let page = await api.listTransactionsPage(filter, Math.min(limit, 200), 0);
    if (gen !== generation) return;
    const items = [...page.items];
    while (items.length < Math.min(limit, page.total) && page.items.length > 0) {
      page = await api.listTransactionsPage(filter, Math.min(limit - items.length, 200), items.length);
      if (gen !== generation) return;
      items.push(...page.items);
    }
    history.items = items;
    history.total = page.total;
    history.incomeMinor = page.income_minor;
    history.expenseMinor = page.expense_minor;
  } catch (err) {
    if (gen === generation) history.error = errorMessage(err);
  } finally {
    if (gen === generation) history.loading = false;
  }
}

/** Смена фильтра: при изменении загружаем первую страницу заново. */
export async function applyFilter(next: HistoryFilter): Promise<void> {
  const prev = history.filter;
  const changed =
    prev.type !== next.type ||
    prev.categoryId !== next.categoryId ||
    prev.accountId !== next.accountId ||
    prev.search.trim() !== next.search.trim() ||
    prev.period !== next.period;
  history.filter = next;
  if (changed) await loadFirstPage();
}
