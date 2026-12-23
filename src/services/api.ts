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
  account_id: number;
  account_name: string;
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
  /** Счёт операции; null — счёт по умолчанию. */
  account_id?: number | null;
}

export interface TransactionFilter {
  date_from?: string;
  date_to?: string;
  type?: TxType;
  category_id?: number;
  search?: string;
  account_id?: number;
}

/** Итоги по всему отфильтрованному набору операций (не по странице). */
export interface FilterTotals {
  total: number;
  income_minor: number;
  expense_minor: number;
}

/** Страница операций: стабильный порядок (дата ↓, id ↓), итоги по фильтру. */
export interface TransactionPage extends FilterTotals {
  items: Transaction[];
  /** Фактический размер страницы (1..200). */
  limit: number;
  /** Фактическое смещение (≥ 0). */
  offset: number;
}

// ---- Счета и переводы ----

export interface Account {
  id: number;
  name: string;
  icon: string;
  color: string;
  is_archived: boolean;
  sort_order: number;
  balance_minor: number;
  balance_rubles: number;
}

export interface AccountInput {
  name: string;
  icon: string;
  color: string;
}

export interface Transfer {
  id: number;
  from_account_id: number;
  from_account_name: string;
  to_account_id: number;
  to_account_name: string;
  amount_minor: number;
  amount_rubles: number;
  date: string; // YYYY-MM-DD
  note: string;
  created_at: string;
  updated_at: string;
}

export interface TransferInput {
  from_account_id: number;
  to_account_id: number;
  amount_rubles: string;
  date: string;
  note: string;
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
  previous_date_from: string;
  previous_date_to: string;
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

// ---- Повторяющиеся операции ----

export type Frequency = 'daily' | 'weekly' | 'monthly' | 'yearly';

export interface RecurringTransaction {
  id: number;
  type: TxType;
  category_id: number;
  category_name: string;
  icon: string;
  color: string;
  account_id: number | null;
  account_name: string | null;
  amount_minor: number;
  amount_rubles: number;
  note: string;
  frequency: Frequency;
  start_date: string;
  next_date: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface RecurringInput {
  type: TxType;
  category_id: number;
  amount_rubles: string;
  note: string;
  frequency: Frequency;
  start_date: string;
  /** Счёт операции; null — счёт по умолчанию. */
  account_id?: number | null;
}

// ---- Цели накоплений ----

export interface Goal {
  id: number;
  name: string;
  target_minor: number;
  saved_minor: number;
  left_minor: number;
  deadline: string | null;
  note: string;
  icon: string;
  color: string;
  percent: number;
  done: boolean;
  target_rubles: number;
  saved_rubles: number;
  left_rubles: number;
  created_at: string;
  updated_at: string;
}

export interface GoalInput {
  name: string;
  target_rubles: string;
  deadline: string | null;
  note: string;
  icon: string;
  color: string;
}

// ---- Долги, займы и вклады: активные записи и архив (v5) ----

/** Тип записи: банковский кредит, «я должен», «мне должны», вклад. */
export type DebtKind = 'bank_credit' | 'personal_debt' | 'receivable' | 'deposit';

/** Статус: в работе, фактически завершена, в архиве. */
export type DebtStatus = 'active' | 'completed' | 'archived';

export interface Debt {
  id: number;
  kind: DebtKind;
  name: string;
  /** Контрагент для личных долгов и займов. */
  person: string;
  principal_minor: number;
  principal_rubles: number;
  annual_rate_bp: number;
  annual_rate_percent: number;
  start_date: string;
  payment_day: number | null;
  payment_minor: number | null;
  note: string;
  icon: string;
  color: string;
  account_id: number | null;
  account_name: string | null;
  status: DebtStatus;
  /** Совместимость: true для completed и archived. */
  is_closed: boolean;
  closed_at: string | null;
  archived_at: string | null;
  /** Кредит/долг: выплачено тела. Вклад: внесено всего. */
  paid_principal_minor: number;
  /** Кредит: уплачено процентов. Вклад: начислено. Займ: получено. */
  paid_interest_minor: number;
  /** Вклад: снято. */
  withdrawn_minor: number;
  /** Кредит/долг: остаток. Вклад: сумма вклада с процентами. */
  remaining_minor: number;
  remaining_rubles: number;
  total_paid_minor: number;
  /** Вклад: начисленные (капитализированные) проценты. */
  accrued_interest_minor: number;
  next_payment_date: string | null;
}

export interface DebtInput {
  kind: DebtKind;
  name: string;
  person?: string;
  principal_rubles: string;
  annual_rate_percent: string;
  start_date: string;
  payment_day?: number | null;
  payment_rubles?: string | null;
  note: string;
  icon: string;
  color: string;
  account_id?: number | null;
}

/** Тип движения в истории: стартовое, платёж, пополнение, снятие, проценты. */
export type DebtPaymentType = 'disbursement' | 'payment' | 'topup' | 'withdrawal' | 'interest';

export interface DebtPayment {
  id: number;
  debt_id: number;
  payment_date: string;
  payment_type: DebtPaymentType;
  principal_part_minor: number;
  interest_part_minor: number;
  withdrawal_part_minor: number;
  account_id: number | null;
  /** Подписанный эффект на баланс счёта, копейки. */
  account_delta_minor: number;
  /** Сумма движения для отображения, копейки. */
  total_minor: number;
  /** Остаток (сумма вклада) после движения. */
  remaining_after_minor: number;
  note: string;
}

export interface DebtPaymentInput {
  payment_date: string;
  /** Тело платежа / возврат / пополнение. */
  principal_rubles?: string;
  /** Проценты (уплаченные или начисленные). */
  interest_rubles?: string;
  /** Снятие с вклада. */
  withdrawal_rubles?: string;
  /** Счёт движения; по умолчанию — счёт записи. */
  account_id?: number | null;
  note?: string;
}

export interface BudgetCopyResult {
  total_copied: boolean;
  category_limits_copied: number;
}

// ---- Запланированные операции и календарь ----

/** Производный статус запланированной операции для интерфейса. */
export type PlannedStatus = 'planned' | 'due' | 'overdue' | 'done' | 'cancelled';

export interface PlannedOperation {
  id: number;
  type: TxType;
  title: string;
  category_id: number;
  category_name: string;
  icon: string;
  color: string;
  account_id: number | null;
  account_name: string | null;
  amount_minor: number;
  amount_rubles: number;
  due_date: string;
  note: string;
  /** planned | done | cancelled (в базе). */
  status: 'planned' | 'done' | 'cancelled';
  /** planned | due | overdue | done | cancelled (для интерфейса). */
  effective_status: PlannedStatus;
  transaction_id: number | null;
  created_at: string;
  updated_at: string;
}

export interface PlannedInput {
  type: TxType;
  title: string;
  category_id: number;
  amount_rubles: string;
  account_id?: number | null;
  due_date: string;
  note?: string;
}

export interface CalendarEntry {
  date: string;
  kind: 'income' | 'expense' | 'info';
  source: 'planned' | 'recurring' | 'debt' | 'goal';
  source_id: number;
  title: string;
  category_id: number | null;
  amount_minor: number;
  amount_rubles: number;
  status: string;
}

export interface CalendarResult {
  from: string;
  to: string;
  entries: CalendarEntry[];
}

export interface ForecastDay {
  date: string;
  income_minor: number;
  expense_minor: number;
  end_balance_minor: number;
  end_balance_rubles: number;
}

export interface LargePayment {
  date: string;
  title: string;
  amount_minor: number;
  amount_rubles: number;
}

export interface Forecast {
  start_balance_minor: number;
  start_balance_rubles: number;
  horizon_days: number;
  days: ForecastDay[];
  min_balance_minor: number;
  min_balance_date: string;
  deficit_date: string | null;
  total_income_minor: number;
  total_expense_minor: number;
  free_after_mandatory_minor: number;
  free_after_mandatory_rubles: number;
  large_payments: LargePayment[];
}


// ---- Сценарии финансового моделирования ----

export interface SavingsScenarioInput {
  goal_amount_rubles: string;
  initial_amount_rubles: string;
  monthly_deposit_rubles: string;
  deadline?: string | null;
}

export interface SavingsScenarioResult {
  goal_minor: number;
  initial_minor: number;
  monthly_minor: number;
  months_needed: number;
  reach_date: string;
  required_monthly_minor: number | null;
  short_by_minor: number | null;
}

export interface RepaymentPlan {
  months: number;
  total_interest_minor: number;
  end_date: string;
}

export interface EarlyRepaymentInput {
  debt_id: number;
  extra_payment_rubles: string;
}

export interface EarlyRepaymentResult {
  debt_name: string;
  remaining_minor: number;
  annual_rate_percent: number;
  payment_minor: number;
  extra_minor: number;
  baseline: RepaymentPlan;
  with_extra: RepaymentPlan;
  interest_saved_minor: number;
  months_saved: number;
  warning: string | null;
}

export interface PurchaseScenarioInput {
  price_rubles: string;
  target_savings_rubles: string;
  date: string;
  monthly_deposit_rubles: string;
}

export interface PurchaseScenarioResult {
  price_minor: number;
  target_minor: number;
  monthly_minor: number;
  purchase_date: string;
  months_left: number;
  saved_by_date_minor: number;
  short_by_minor: number;
  required_monthly_minor: number;
  actual_monthly_savings_minor: number;
  feasible: boolean;
}

export interface ExpenseChangeInput {
  category_id: number;
  change_percent: number;
  months: number;
}

export interface ExpenseChangeResult {
  category_name: string;
  icon: string;
  color: string;
  category_avg_monthly_minor: number;
  new_monthly_minor: number;
  monthly_delta_minor: number;
  total_delta_minor: number;
}

// ---- Анализ привычек ----

export interface MonthHabit {
  month: string;
  income_minor: number;
  expense_minor: number;
  net_minor: number;
  expense_change_percent: number | null;
  is_current: boolean;
}

export interface CategoryTrend {
  category_id: number;
  name: string;
  icon: string;
  color: string;
  base_avg_minor: number;
  last_month_minor: number;
  change_percent: number;
}

export interface UnusualTx {
  transaction_id: number;
  date: string;
  category_name: string;
  note: string;
  amount_minor: number;
  amount_rubles: number;
  usual_avg_minor: number;
  reason: string;
}

export interface RecurringBuy {
  note: string;
  category_name: string;
  count: number;
  total_minor: number;
  per_month_minor: number;
}

export interface BudgetVsActual {
  month: string;
  total_limit_minor: number;
  spent_minor: number;
  exceeded: boolean;
  categories_over: { category_name: string; limit_minor: number; spent_minor: number }[];
}

export interface HabitsReport {
  months: MonthHabit[];
  growing: CategoryTrend[];
  shrinking: CategoryTrend[];
  unusual: UnusualTx[];
  recurring_buys: RecurringBuy[];
  budget: BudgetVsActual | null;
  summary: string[];
}

// ---- Шаблоны, правила автокатегоризации, история изменений ----

export interface OperationTemplate {
  id: number;
  name: string;
  type: TxType;
  category_id: number;
  category_name: string;
  icon: string;
  color: string;
  account_id: number | null;
  account_name: string | null;
  amount_minor: number | null;
  amount_rubles: number | null;
  note: string;
  created_at: string;
  updated_at: string;
}

export interface TemplateInput {
  name: string;
  type: TxType;
  category_id: number;
  account_id?: number | null;
  amount_rubles?: string | null;
  note?: string;
}

export interface ApplyTemplateInput {
  template_id: number;
  date?: string | null;
  amount_rubles?: string | null;
}

export interface CategorizationRule {
  id: number;
  match_kind: 'note' | 'account';
  pattern: string;
  account_id: number | null;
  account_name: string | null;
  category_id: number;
  category_name: string;
  category_type: TxType;
  icon: string;
  color: string;
  priority: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface RuleInput {
  match_kind: 'note' | 'account';
  pattern?: string;
  account_id?: number | null;
  category_id: number;
  priority?: number;
}

export interface TransactionHistoryEntry {
  id: number;
  transaction_id: number;
  action: 'created' | 'updated' | 'deleted';
  snapshot: string;
  changed_at: string;
}

export interface ImportPreview {
  valid_rows: {
    tx_type: TxType;
    category_name: string;
    amount_minor: number;
    amount_rubles: number;
    date: string;
    note: string;
    /** Счёт операции из CSV; null/undefined — счёт по умолчанию. */
    account?: string | null;
    /** Совпадение с базой: new | duplicate | possible; undefined — new. */
    status?: string | null;
    /** id существующей операции, с которой совпала строка. */
    duplicate_of?: number | null;
    /** Пояснение совпадения для отчёта импорта. */
    match_info?: string | null;
  }[];
  errors: { line: number; message: string }[];
  new_categories: { name: string; type: TxType }[];
  /** Счета, которые будут созданы автоматически (колонка account). */
  new_accounts?: string[];
}

export interface ImportResult {
  imported: number;
  created_categories: number;
  /** Сколько счетов создано из колонки account. */
  created_accounts?: number;
}

export interface DeleteCheck {
  can_delete: boolean;
  usage_count: number;
}

// ---- Автокатегории ----

export interface CategorySuggestion {
  /** Откуда подсказка: rule (правило) | history (история операций). */
  source?: string;
  category_id: number;
  category_name: string;
  icon: string;
  color: string;
  matches: number;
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
  // Счета и переводы
  listAccounts(includeArchived: boolean = false): Promise<Account[]> {
    return call('list_accounts', { includeArchived });
  },
  createAccount(input: AccountInput): Promise<Account> {
    return call('create_account', { input });
  },
  updateAccount(id: number, input: AccountInput): Promise<Account> {
    return call('update_account', { id, input });
  },
  deleteAccountCheck(id: number): Promise<DeleteCheck> {
    return call('delete_account_check', { id });
  },
  deleteAccount(id: number): Promise<boolean> {
    return call('delete_account', { id });
  },
  setAccountArchived(id: number, archived: boolean): Promise<Account> {
    return call('set_account_archived', { id, archived });
  },
  createTransfer(input: TransferInput): Promise<Transfer> {
    return call('create_transfer', { input });
  },
  listTransfers(): Promise<Transfer[]> {
    return call('list_transfers');
  },
  deleteTransfer(id: number): Promise<boolean> {
    return call('delete_transfer', { id });
  },

  // Операции
  listTransactions(filter: TransactionFilter = {}): Promise<Transaction[]> {
    return call('list_transactions', { filter });
  },
  /** Постраничная история: фильтры до пагинации, итоги по всему набору. */
  listTransactionsPage(filter: TransactionFilter = {}, limit?: number, offset?: number): Promise<TransactionPage> {
    return call('list_transactions_page', { filter, limit: limit ?? null, offset: offset ?? null });
  },
  /** Итоги фильтра (количество, доходы, расходы) без загрузки строк. */
  transactionsFilterTotals(filter: TransactionFilter = {}): Promise<FilterTotals> {
    return call('transactions_filter_totals', { filter });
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
  /** Автокатегории: подсказка категории по истории заметок (П-18). */
  suggestCategory(txType: TxType, note: string, accountId?: number | null): Promise<CategorySuggestion | null> {
    return call('suggest_category', { txType, note, accountId: accountId ?? null });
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
  copyBudgetMonth(fromMonth: string, toMonth: string): Promise<BudgetCopyResult> {
    return call('copy_budget_month', { fromMonth, toMonth });
  },

  // Повторяющиеся операции
  listRecurring(): Promise<RecurringTransaction[]> {
    return call('list_recurring');
  },
  createRecurring(input: RecurringInput): Promise<RecurringTransaction> {
    return call('create_recurring', { input });
  },
  updateRecurring(id: number, input: RecurringInput): Promise<RecurringTransaction> {
    return call('update_recurring', { id, input });
  },
  setRecurringActive(id: number, active: boolean): Promise<RecurringTransaction> {
    return call('set_recurring_active', { id, active });
  },
  deleteRecurring(id: number): Promise<boolean> {
    return call('delete_recurring', { id });
  },
  applyRecurringNow(): Promise<number> {
    return call('apply_recurring_now');
  },

  // Запланированные операции и календарь
  listPlanned(): Promise<PlannedOperation[]> {
    return call('list_planned');
  },
  createPlanned(input: PlannedInput): Promise<PlannedOperation> {
    return call('create_planned', { input });
  },
  updatePlanned(id: number, input: PlannedInput): Promise<PlannedOperation> {
    return call('update_planned', { id, input });
  },
  deletePlanned(id: number): Promise<boolean> {
    return call('delete_planned', { id });
  },
  setPlannedStatus(id: number, status: 'planned' | 'cancelled'): Promise<PlannedOperation> {
    return call('set_planned_status', { id, status });
  },
  /** Подтверждение: создаёт фактическую операцию с датой сегодня. */
  confirmPlanned(id: number): Promise<PlannedOperation> {
    return call('confirm_planned', { id });
  },
  /** Финансовый календарь за период. */
  calendarRange(dateFrom: string, dateTo: string): Promise<CalendarResult> {
    return call('calendar_range', { dateFrom, dateTo });
  },
  /** Прогноз остатков на горизонт дней. */
  forecastDays(days: number): Promise<Forecast> {
    return call('forecast_days', { days });
  },

  /** Отчёт о финансовых привычках. */
  habitsReport(): Promise<HabitsReport> {
    return call('habits_report');
  },

  // Шаблоны операций
  listTemplates(): Promise<OperationTemplate[]> {
    return call('list_templates');
  },
  createTemplate(input: TemplateInput): Promise<OperationTemplate> {
    return call('create_template', { input });
  },
  updateTemplate(id: number, input: TemplateInput): Promise<OperationTemplate> {
    return call('update_template', { id, input });
  },
  deleteTemplate(id: number): Promise<boolean> {
    return call('delete_template', { id });
  },
  /** Применение шаблона: создаёт фактическую операцию. */
  applyTemplate(input: ApplyTemplateInput): Promise<Transaction> {
    return call('apply_template', { input });
  },

  /** Экспорт финансового отчёта (месяц/год) в PDF или CSV. */
  exportReport(kind: 'month' | 'year', value: string, format: 'pdf' | 'csv', path: string): Promise<number> {
    return call('export_report', { kind, value, format, path });
  },

  // Правила автокатегоризации
  listRules(): Promise<CategorizationRule[]> {
    return call('list_categorization_rules');
  },
  createRule(input: RuleInput): Promise<CategorizationRule> {
    return call('create_categorization_rule', { input });
  },
  updateRule(id: number, input: RuleInput): Promise<CategorizationRule> {
    return call('update_categorization_rule', { id, input });
  },
  setRuleActive(id: number, active: boolean): Promise<CategorizationRule> {
    return call('set_categorization_rule_active', { id, active });
  },
  deleteRule(id: number): Promise<boolean> {
    return call('delete_categorization_rule', { id });
  },

  /** Журнал изменений операции (снимки «как было»). */
  transactionHistory(transactionId: number): Promise<TransactionHistoryEntry[]> {
    return call('transaction_history', { transactionId });
  },

  // Сценарии (читают реальные данные, ничего не пишут)
  scenarioSavings(input: SavingsScenarioInput): Promise<SavingsScenarioResult> {
    return call('scenario_savings', { input });
  },
  scenarioEarlyRepayment(input: EarlyRepaymentInput): Promise<EarlyRepaymentResult> {
    return call('scenario_early_repayment', { input });
  },
  scenarioPurchase(input: PurchaseScenarioInput): Promise<PurchaseScenarioResult> {
    return call('scenario_purchase', { input });
  },
  scenarioExpenseChange(input: ExpenseChangeInput): Promise<ExpenseChangeResult> {
    return call('scenario_expense_change', { input });
  },

  // Цели накоплений
  listGoals(): Promise<Goal[]> {
    return call('list_goals');
  },
  createGoal(input: GoalInput): Promise<Goal> {
    return call('create_goal', { input });
  },
  updateGoal(id: number, input: GoalInput): Promise<Goal> {
    return call('update_goal', { id, input });
  },
  deleteGoal(id: number): Promise<boolean> {
    return call('delete_goal', { id });
  },
  depositGoal(id: number, amountRubles: string): Promise<Goal> {
    return call('deposit_goal', { id, amountRubles });
  },
  withdrawGoal(id: number, amountRubles: string): Promise<Goal> {
    return call('withdraw_goal', { id, amountRubles });
  },

  // Долги, кредиты и вклады
  listDebts(): Promise<Debt[]> {
    return call('list_debts');
  },
  createDebt(input: DebtInput): Promise<Debt> {
    return call('create_debt', { input });
  },
  updateDebt(id: number, input: DebtInput): Promise<Debt> {
    return call('update_debt', { id, input });
  },
  deleteDebt(id: number): Promise<boolean> {
    return call('delete_debt', { id });
  },
  /** Завершает запись вручную (долг выплачен, вклад закрыт). */
  setDebtCompleted(id: number, closedDate?: string): Promise<Debt> {
    return call('set_debt_completed', { id, closedDate });
  },

  /** Архивирует запись вручную — в том числе с остатком. */
  setDebtArchived(id: number, archivedDate?: string): Promise<Debt> {
    return call('set_debt_archived', { id, archivedDate });
  },

  /** Возвращает запись из архива или из завершённых. */
  reopenDebt(id: number): Promise<Debt> {
    return call('reopen_debt', { id });
  },
  addDebtPayment(debtId: number, input: DebtPaymentInput): Promise<Debt> {
    return call('add_debt_payment', { debtId, input });
  },
  listDebtPayments(debtId: number): Promise<DebtPayment[]> {
    return call('list_debt_payments', { debtId });
  },
  deleteDebtPayment(paymentId: number): Promise<boolean> {
    return call('delete_debt_payment', { paymentId });
  },

  // PIN-код
  pinStatus(): Promise<boolean> {
    return call('pin_status');
  },
  pinSet(newPin: string, current?: string | null): Promise<void> {
    return call('pin_set', { newPin, current: current ?? null });
  },
  pinVerify(pin: string): Promise<boolean> {
    return call('pin_verify', { pin });
  },
  pinRemove(current: string): Promise<void> {
    return call('pin_remove', { current });
  },

  // Настройки
  getSettings(): Promise<AppSettings> {
    return call('get_settings');
  },
  saveSettings(settings: AppSettings): Promise<void> {
    return call('save_settings', { settings });
  },

  // CSV и бэкапы
  exportCsv(path: string, dateFrom?: string | null, dateTo?: string | null): Promise<number> {
    return call('export_csv', { path, dateFrom: dateFrom ?? null, dateTo: dateTo ?? null });
  },
  importCsvPreview(path: string): Promise<ImportPreview> {
    return call('import_csv_preview', { path });
  },
  /** Предпросмотр выписки банка (Т-Банк, Сбер, ДзенМани). */
  importBankCsvPreview(path: string): Promise<ImportPreview> {
    return call('import_bank_csv_preview', { path });
  },
  importCsvApply(preview: ImportPreview): Promise<ImportResult> {
    return call('import_csv_apply', { preview });
  },
  backupDatabase(path: string): Promise<void> {
    return call('backup_database', { path });
  },
  /** Зашифрованная копия с паролем (age): без пароля не читается. */
  backupDatabaseEncrypted(path: string, password: string): Promise<void> {
    return call('backup_database_encrypted', { path, password });
  },
  restoreDatabase(path: string): Promise<string> {
    return call('restore_database', { path });
  },
  /** Восстановление из зашифрованной копии по паролю. */
  restoreDatabaseEncrypted(path: string, password: string): Promise<string> {
    return call('restore_database_encrypted', { path, password });
  },

  // Прочее
  appVersion(): Promise<string> {
    return call('app_version');
  },
};
