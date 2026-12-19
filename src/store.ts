/**
 * store.ts — клиентский кеш данных, загружаемых из backend.
 *
 * Единственный источник истины — SQLite через api.ts; этот модуль лишь
 * держит загруженные данные, чтобы не дёргать backend на каждый рендер.
 *
 * Операции живут в постраничном контроллере history.ts: store.transactions
 * — зеркало загруженного окна (свежие страницы), а не вся история. Полная
 * история после каждого действия не перезагружается.
 */

import {
  api,
  type Account,
  type AppSettings,
  type BudgetOverview,
  type Category,
  type CategoryBudget,
  type CategoryShare,
  type PeriodComparison,
  type PeriodTotals,
  type Transaction,
  type Transfer,
  type TrendPoint,
} from './services/api';
import { ALL_TIME_FROM, ALL_TIME_TO, analyticsRange, currentMonth } from './format';

export interface Store {
  /** Загруженное окно истории (зеркало history.items), не вся история. */
  transactions: Transaction[];
  categories: Category[];
  accounts: Account[];
  transfers: Transfer[];
  month: string;
  settings: AppSettings | null;
  loading: boolean;
  loadError: string | null;
}

export const store: Store = {
  transactions: [],
  categories: [],
  accounts: [],
  transfers: [],
  month: currentMonth(),
  settings: null,
  loading: true,
  loadError: null,
};

// Кеш аналитики: ключ — строка запроса.
const totalsCache = new Map<string, PeriodTotals>();
const sharesCache = new Map<string, CategoryShare[]>();
const trendCache = new Map<string, TrendPoint[]>();
const compareCache = new Map<string, PeriodComparison>();
const budgetCache = new Map<string, BudgetOverview>();
const categoryBudgetCache = new Map<string, CategoryBudget[]>();

export function invalidateAnalytics(): void {
  totalsCache.clear();
  sharesCache.clear();
  trendCache.clear();
  compareCache.clear();
  budgetCache.clear();
  categoryBudgetCache.clear();
}

/** Перезагрузка справочников и переводов. Операции — постранично в history.ts. */
export async function loadCore(): Promise<void> {
  store.categories = await api.listCategories();
  store.accounts = await api.listAccounts();
  store.transfers = await api.listTransfers();
}

/** Первая загрузка при старте. */
export async function bootstrapStore(): Promise<void> {
  store.loading = true;
  store.loadError = null;
  try {
    store.settings = await api.getSettings();
    await loadCore();
  } catch (err) {
    store.loadError = err instanceof Error ? err.message : String(err);
  } finally {
    store.loading = false;
  }
}

// ---- Кешированные запросы аналитики ----

export async function totalsFor(from: string, to: string): Promise<PeriodTotals> {
  const key = `${from}~${to}`;
  let value = totalsCache.get(key);
  if (!value) {
    value = await api.analyticsTotals(from, to);
    totalsCache.set(key, value);
  }
  return value;
}

export async function sharesFor(from: string, to: string): Promise<CategoryShare[]> {
  const key = `${from}~${to}`;
  let value = sharesCache.get(key);
  if (!value) {
    value = await api.categoryShares(from, to, 'expense');
    sharesCache.set(key, value);
  }
  return value;
}

export async function trendFor(
  from: string,
  to: string,
  grouping: 'day' | 'week' | 'month',
): Promise<TrendPoint[]> {
  const key = `${from}~${to}~${grouping}`;
  let value = trendCache.get(key);
  if (!value) {
    value = await api.trend(from, to, grouping);
    trendCache.set(key, value);
  }
  return value;
}

export async function compareFor(from: string, to: string): Promise<PeriodComparison> {
  const key = `${from}~${to}`;
  let value = compareCache.get(key);
  if (!value) {
    value = await api.periodComparison(from, to);
    compareCache.set(key, value);
  }
  return value;
}

export async function budgetFor(month: string): Promise<BudgetOverview> {
  let value = budgetCache.get(month);
  if (!value) {
    value = await api.budgetOverview(month);
    budgetCache.set(month, value);
  }
  return value;
}

export async function categoryBudgetsFor(month: string): Promise<CategoryBudget[]> {
  let value = categoryBudgetCache.get(month);
  if (!value) {
    value = await api.categoryBudgets(month);
    categoryBudgetCache.set(month, value);
  }
  return value;
}

/** Итоги за всё время — для сводки на главной. */
export function allTimeTotals(): Promise<PeriodTotals> {
  return totalsFor(ALL_TIME_FROM, ALL_TIME_TO);
}

/** Итоги текущего периода аналитики. */
export function analyticsTotalsFor(period: 'week' | 'month' | 'quarter' | 'year'): Promise<PeriodTotals> {
  const [from, to] = analyticsRange(period);
  return totalsFor(from, to);
}

/** Категории одного типа, видимые в интерфейсах выбора. */
export function visibleCategories(type: 'income' | 'expense'): Category[] {
  return store.categories.filter((c) => c.type === type && !c.is_hidden);
}
