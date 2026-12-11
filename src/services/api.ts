/**
 * api.ts — единственная точка обращения к backend.
 *
 * Все вызовы Tauri инкапсулированы здесь; остальной код интерфейса
 * работает только с этими функциями и типами. Если invoked API недоступен
 * (запуск в обычном браузере), модуль возвращает понятную ошибку.
 */

// ---- Типы, зеркалирующие структуры moneta-core ----

export type TxType = 'income' | 'expense';

export interface Transaction {
  id: number;
  type: TxType;
  category_id: number;
  category_name: string;
  icon: string;
  color: string;
  amount_minor: number;
  amount_rubles: number;
  date: string; // YYYY-MM-DD
  note: string;
  created_at: string;
  updated_at: string;
}

export interface TransactionInput {
  type: TxType;
  category_id: number;
  amount_rubles: string; // строка, чтобы не терять точность через float IPC
  date: string;
  note: string;
}

export interface TransactionFilter {
  date_from?: string;
  date_to?: string;
  type?: TxType;
  category_id?: number;
  search?: string;
}

export interface Category {
  id: number;
  name: string;
  type: TxType;
  icon: string;
  color: string;
  is_default: boolean;
  is_hidden: boolean;
  sort_order: number;
}

export interface CategoryInput {
  name: string;
  type: TxType;
  icon: string;
  color: string;
}

export interface PeriodTotals {
  income_minor: number;
  expense_minor: number;
  net_minor: number;
  income_rubles: number;
  expense_rubles: number;
  net_rubles: number;
}

export interface CategoryShare {
  category_id: number;
  name: string;
  icon: string;
  color: string;
  amount_minor: number;
  amount_rubles: number;
  percent: number;
}

export interface TrendPoint {
  bucket: string;
  income_minor: number;
  expense_minor: number;
}

export interface PeriodComparison {
  current_expense_minor: number;
  previous_expense_minor: number;
  expense_change_percent: number | null;
  current_income_minor: number;
  previous_income_minor: number;
  income_change_percent: number | null;
}

export interface BudgetOverview {
  month: string;
  total_limit_minor: number;
  spent_minor: number;
  left_minor: number;
  used_percent: number;
  used_percent_raw: number;
  exceeded: boolean;
  total_limit_rubles: number;
  spent_rubles: number;
  left_rubles: number;
}

export interface CategoryBudget {
  category_id: number;
  name: string;
  icon: string;
  color: string;
  limit_minor: number;
  spent_minor: number;
  used_percent: number | null;
  exceeded: boolean;
  limit_rubles: number;
  spent_rubles: number;
}

export interface AppSettings {
  currency: string;
  currency_symbol: string;
  theme: string;
  budget_notifications: boolean;
}

export interface ImportPreview {
  valid_rows: {
    tx_type: TxType;
    category_name: string;
    amount_rubles: number;
    date: string;
    note: string;
  }[];
  errors: { line: number; message: string }[];
  new_categories: { name: string; type: TxType }[];
}

export interface ImportResult {
  imported: number;
  created_categories: number;
}

export interface DeleteCheck {
  can_delete: boolean;
  usage_count: number;
}

// ---- Мостик к Tauri ----

/** Функция invoke, внедряемая при инициализации. */
type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
let invoke: Invoke | null = null;

/** Настраивает transport (вызывается один раз при старте). */
export function configureInvoke(transport: Invoke): void {
  invoke = transport;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!invoke) {
    throw new Error('Backend недоступен: приложение открыто вне Tauri');
  }
  try {
    return (await invoke(cmd, args)) as T;
  } catch (err) {
    // Tauri возвращает RejectWithValue: строку или объект { message }.
    if (typeof err === 'string') throw new Error(err);
    if (err && typeof err === 'object' && 'message' in err) {
      throw new Error(String((err as { message: unknown }).message));
    }
    throw new Error(String(err));
  }
}

// ---- API ----

export const api = {
  // Операции
  listTransactions(filter: TransactionFilter = {}): Promise<Transaction[]> {
    return call('list_transactions', { filter });
  },
  createTransaction(input: TransactionInput): Promise<Transaction> {
    return call('create_transaction', { input });
  },
  updateTransaction(id: number, input: TransactionInput): Promise<Transaction> {
    return call('update_transaction', { id, input });
  },
  deleteTransaction(id: number): Promise<boolean> {
    return call('delete_transaction', { id });
  },

  // Категории
  listCategories(type?: TxType): Promise<Category[]> {
    return call('list_categories', { catType: type ?? null });
  },
  createCategory(input: CategoryInput): Promise<Category> {
    return call('create_category', { input });
  },
  updateCategory(id: number, input: CategoryInput): Promise<Category> {
    return call('update_category', { id, input });
  },
  deleteCategoryCheck(id: number): Promise<DeleteCheck> {
    return call('delete_category_check', { id });
  },
  deleteCategory(id: number, moveTo: number | null): Promise<void> {
    return call('delete_category', { id, moveTo });
  },
  setCategoryHidden(id: number, hidden: boolean): Promise<Category> {
    return call('set_category_hidden', { id, hidden });
  },

  // Аналитика
  analyticsTotals(from: string, to: string): Promise<PeriodTotals> {
    return call('analytics_totals', { dateFrom: from, dateTo: to });
  },
  categoryShares(from: string, to: string, type: TxType = 'expense'): Promise<CategoryShare[]> {
    return call('category_shares', { dateFrom: from, dateTo: to, txType: type });
  },
  trend(from: string, to: string, grouping: 'day' | 'week' | 'month'): Promise<TrendPoint[]> {
    return call('trend', { dateFrom: from, dateTo: to, grouping });
  },
  periodComparison(from: string, to: string): Promise<PeriodComparison> {
    return call('period_comparison', { dateFrom: from, dateTo: to });
  },

  // Бюджет
  budgetOverview(month: string): Promise<BudgetOverview> {
    return call('budget_overview', { month });
  },
  setBudgetTotalLimit(month: string, amountRubles: string): Promise<BudgetOverview> {
    return call('set_budget_total_limit', { month, amountRubles });
  },
  categoryBudgets(month: string): Promise<CategoryBudget[]> {
    return call('category_budgets', { month });
  },
  setCategoryBudgetLimit(month: string, categoryId: number, amountRubles: string): Promise<CategoryBudget[]> {
    return call('set_category_budget_limit', { month, categoryId, amountRubles });
  },

  // Настройки
  getSettings(): Promise<AppSettings> {
    return call('get_settings');
  },
  saveSettings(settings: AppSettings): Promise<void> {
    return call('save_settings', { settings });
  },

  // CSV и бэкапы
  exportCsv(path: string): Promise<number> {
    return call('export_csv', { path });
  },
  importCsvPreview(path: string): Promise<ImportPreview> {
    return call('import_csv_preview', { path });
  },
  importCsvApply(preview: ImportPreview): Promise<ImportResult> {
    return call('import_csv_apply', { preview });
  },
  backupDatabase(path: string): Promise<void> {
    return call('backup_database', { path });
  },
  restoreDatabase(path: string): Promise<string> {
    return call('restore_database', { path });
  },

  // Прочее
  appVersion(): Promise<string> {
    return call('app_version');
  },
};
