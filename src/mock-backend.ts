/**
 * mock-backend.ts — мок Tauri-команд для визуальной проверки UI в браузере.
 *
 * Реализует те же команды, что и Rust-бэкенд, поверх localStorage-хранилища
 * (используется ТОЛЬКО в dev-браузере; в приложении работает настоящий
 * moneta-core + SQLite). Это позволяет проверять вёрстку и сценарии без Tauri.
 *
 * Не используется в production-сборке: main.ts подключает его только при
 * отсутствии window.__TAURI_INTERNALS__.
 */

import { shiftIsoDays, shiftMonth } from './format';
import type {
  Account,
  AccountInput,
  AppSettings,
  BudgetOverview,
  Category,
  CategoryBudget,
  CategoryShare,
  Frequency,
  ImportPreview,
  PeriodComparison,
  PeriodTotals,
  Transaction,
  TransactionFilter,
  Transfer,
  TransferInput,
  TrendPoint,
  TxType,
  DebtInput,
  DebtPaymentInput,
  PlannedOperation,
  PlannedInput,
  CalendarEntry,
  CalendarResult,
  Forecast,
  ForecastDay,
  SavingsScenarioInput,
  SavingsScenarioResult,
  EarlyRepaymentInput,
  EarlyRepaymentResult,
  RepaymentPlan,
  PurchaseScenarioInput,
  PurchaseScenarioResult,
  ExpenseChangeInput,
  ExpenseChangeResult,
  HabitsReport,
  OperationTemplate,
  TemplateInput,
  ApplyTemplateInput,
  CategorizationRule,
  RuleInput,
  MonthHabit,
  CategoryTrend,
  UnusualTx,
  RecurringBuy,
  BudgetVsActual,
} from './services/api';

/** Парсит ставку «12.5» в сотые доли процента (мок). */
function parseMockRate(text: string): number {
  const normalized = text.trim().replace(',', '.');
  const rate = normalized === '' ? 0 : Number(normalized);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
    throw new Error('Ставка должна быть от 0 до 100%');
  }
  return Math.round(rate * 100);
}

/** Сегодняшняя дата UTC в YYYY-MM-DD (мок). */
function todayIsoMock(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Подписанный эффект движения по долгу на баланс счёта (мок). */
function matchDebtDelta(
  kind: MockDebt['kind'],
  paymentType: MockDebtPayment['payment_type'],
  principal: number,
  withdrawal: number,
): number {
  if (paymentType === 'disbursement') {
    return kind === 'receivable' ? -principal : principal;
  }
  if (paymentType === 'payment') {
    return kind === 'receivable' ? principal : -principal;
  }
  if (paymentType === 'topup') return -principal;
  if (paymentType === 'withdrawal') return withdrawal;
  return 0; // проценты вклада капитализируются внутри вклада
}

/** Находит или создаёт категорию по названию и типу (мок). */
function ensureMockCategory(db: MockDb, name: string, type: TxType): number {
  const existing = db.categories.find(
    (c) => c.name.toLowerCase() === name.toLowerCase() && c.type === type,
  );
  if (existing) return existing.id;
  const created: MockCategory = {
    id: ++db.nextId,
    name,
    type,
    icon: 'percent',
    color: type === 'expense' ? 'red' : 'green',
    is_default: false,
    is_hidden: false,
    sort_order:
      Math.max(0, ...db.categories.filter((c) => c.type === type).map((c) => c.sort_order)) + 1,
  };
  db.categories.push(created);
  return created.id;
}

interface MockCategory {
  id: number;
  name: string;
  type: TxType;
  icon: string;
  color: string;
  is_default: boolean;
  is_hidden: boolean;
  sort_order: number;
}

interface MockTransaction {
  id: number;
  type: TxType;
  category_id: number;
  account_id: number;
  amount_minor: number;
  date: string;
  note: string;
  created_at: string;
  updated_at: string;
}

interface MockRecurring {
  id: number;
  type: TxType;
  category_id: number;
  account_id: number | null;
  amount_minor: number;
  note: string;
  frequency: Frequency;
  start_date: string;
  next_date: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

interface MockTemplate {
  id: number;
  name: string;
  type: TxType;
  category_id: number;
  account_id: number | null;
  amount_minor: number | null;
  note: string;
  created_at: string;
  updated_at: string;
}

interface MockRule {
  id: number;
  match_kind: 'note' | 'account';
  pattern: string;
  account_id: number | null;
  category_id: number;
  priority: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

interface MockHistoryEntry {
  id: number;
  transaction_id: number;
  action: 'created' | 'updated' | 'deleted';
  snapshot: string;
  changed_at: string;
}

interface MockPlanned {
  id: number;
  type: TxType;
  title: string;
  category_id: number;
  account_id: number | null;
  amount_minor: number;
  due_date: string;
  note: string;
  status: 'planned' | 'done' | 'cancelled';
  transaction_id: number | null;
  created_at: string;
  updated_at: string;
}

interface MockAccount {
  id: number;
  name: string;
  icon: string;
  color: string;
  is_archived: boolean;
  sort_order: number;
}

interface MockTransfer {
  id: number;
  from_account_id: number;
  to_account_id: number;
  amount_minor: number;
  date: string;
  note: string;
  created_at: string;
  updated_at: string;
}

interface MockGoal {
  id: number;
  name: string;
  target_minor: number;
  saved_minor: number;
  deadline: string | null;
  note: string;
  icon: string;
  color: string;
  created_at: string;
  updated_at: string;
}

interface MockDebt {
  id: number;
  kind: 'bank_credit' | 'personal_debt' | 'receivable' | 'deposit';
  name: string;
  person: string;
  principal_minor: number;
  annual_rate_bp: number;
  start_date: string;
  payment_day: number | null;
  payment_minor: number | null;
  note: string;
  icon: string;
  color: string;
  /** active | completed | archived */
  status: 'active' | 'completed' | 'archived';
  is_closed: boolean;
  closed_at: string | null;
  archived_at: string | null;
  account_id: number | null;
  created_at: string;
  updated_at: string;
}

interface MockDebtPayment {
  id: number;
  debt_id: number;
  payment_date: string;
  /** disbursement | payment | topup | withdrawal | interest */
  payment_type: 'disbursement' | 'payment' | 'topup' | 'withdrawal' | 'interest';
  principal_part_minor: number;
  interest_part_minor: number;
  withdrawal_part_minor: number;
  account_id: number | null;
  account_delta_minor: number;
  /** Операция дохода/расхода для процентных частей (если была). */
  transaction_id: number | null;
  note: string;
  created_at: string;
}

interface MockDb {
  categories: MockCategory[];
  transactions: MockTransaction[];
  recurring: MockRecurring[];
  goals: MockGoal[];
  accounts: MockAccount[];
  transfers: MockTransfer[];
  debts: MockDebt[];
  debtPayments: MockDebtPayment[];
  planned: MockPlanned[];
  templates: MockTemplate[];
  rules: MockRule[];
  txHistory: MockHistoryEntry[];
  budgets: Record<string, number>; // month -> total_limit_minor
  categoryBudgets: Record<string, number>; // "categoryId|month" -> amount
  settings: AppSettings;
  pin: string | null;
  nextId: number;
}

const STORAGE_KEY = 'moneta-mock-db-v1';

/** Стартовые счета — как в миграции v3 настоящего SQLite. */
function defaultAccounts(): MockAccount[] {
  return [
    { id: 101, name: 'Наличные', icon: 'wallet', color: 'green', is_archived: false, sort_order: 1 },
    { id: 102, name: 'Карта', icon: 'credit-card', color: 'blue', is_archived: false, sort_order: 2 },
  ];
}

function defaultCategories(): MockCategory[] {
  const expense: [string, string, string][] = [
    ['Продукты', 'shopping-cart', 'green'],
    ['Кафе', 'coffee', 'orange'],
    ['Транспорт', 'car-front', 'blue'],
    ['Жильё', 'house', 'purple'],
    ['Коммуналка', 'lightbulb', 'orange'],
    ['Покупки', 'shopping-bag', 'purple'],
    ['Здоровье', 'heart-pulse', 'red'],
    ['Развлечения', 'gamepad-2', 'blue'],
    ['Другое', 'ellipsis', 'green'],
  ];
  const income: [string, string, string][] = [
    ['Зарплата', 'briefcase-business', 'green'],
    ['Подработка', 'laptop', 'blue'],
    ['Бизнес', 'building-2', 'purple'],
    ['Инвестиции', 'chart-no-axes-combined', 'orange'],
    ['Подарки', 'gift', 'red'],
    ['Возврат', 'undo-2', 'green'],
    ['Другое', 'ellipsis', 'blue'],
  ];
  const list: MockCategory[] = [];
  let id = 1;
  expense.forEach(([name, icon, color], i) =>
    list.push({ id: id++, name, type: 'expense', icon, color, is_default: true, is_hidden: false, sort_order: i + 1 }),
  );
  income.forEach(([name, icon, color], i) =>
    list.push({ id: id++, name, type: 'income', icon, color, is_default: true, is_hidden: false, sort_order: i + 1 }),
  );
  return list;
}

function loadDb(): MockDb {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const db = JSON.parse(raw) as MockDb;
    if (!Array.isArray(db.recurring)) db.recurring = [];
    if (!Array.isArray(db.goals)) db.goals = [];
    // Мок версии до долгов/вкладов (схема v4).
    if (!Array.isArray(db.debts)) db.debts = [];
    if (!Array.isArray(db.debtPayments)) db.debtPayments = [];
    // Мок версии до запланированных операций (схема v6).
    if (!Array.isArray(db.planned)) db.planned = [];
    // Мок версии до шаблонов/правил/истории (схема v7).
    if (!Array.isArray(db.templates)) db.templates = [];
    if (!Array.isArray(db.rules)) db.rules = [];
    if (!Array.isArray(db.txHistory)) db.txHistory = [];
      if (typeof db.pin !== 'string') db.pin = null;
      // Мок версии до счетов: добавляем стартовые счета и относим историю
      // к первому из них — так же, как миграция v3 в настоящей базе.
      if (!Array.isArray(db.accounts) || db.accounts.length === 0) {
        db.accounts = defaultAccounts();
      }
      if (!Array.isArray(db.transfers)) db.transfers = [];
      const defaultId = db.accounts
        .filter((a) => !a.is_archived)
        .sort((a, b) => a.sort_order - b.sort_order)[0]?.id;
      if (defaultId !== undefined) {
        db.transactions.forEach((t) => {
          if (t.account_id == null) t.account_id = defaultId;
        });
        db.recurring.forEach((r) => {
          if (r.account_id === undefined) r.account_id = defaultId;
        });
      }
      // Старые версии хранили маленький nextId: новые записи
      // не должны сталкиваться с id базовых категорий (1–16).
      db.nextId = Math.max(db.nextId ?? 1, 1000);
      return db;
    }
  } catch {
    /* повреждённый кеш — создаём заново */
  }
  const db: MockDb = {
    categories: defaultCategories(),
    transactions: [],
    recurring: [],
    goals: [],
    planned: [],
    templates: [],
    rules: [],
    txHistory: [],
    accounts: defaultAccounts(),
    transfers: [],
    debts: [],
    debtPayments: [],
    budgets: {},
    categoryBudgets: {},
    settings: { currency: 'RUB', currency_symbol: '₽', theme: 'dark', budget_notifications: true },
    pin: null,
    nextId: 1000,
  };
  return db;
}

function saveDb(db: MockDb): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
}

function rubles(minor: number): number {
  return minor / 100;
}

function minorFromRubles(text: string): number {
  const normalized = text.trim().replace(',', '.');
  const value = Number(normalized);
  if (!Number.isFinite(value) || value <= 0) throw new Error('Некорректная сумма');
  return Math.round(value * 100);
}

/** Счёт по id; null → счёт по умолчанию (первый неархивный). */
function resolveMockAccount(db: MockDb, accountId: number | null): MockAccount {
  if (accountId == null) {
    const fallback = db.accounts
      .filter((a) => !a.is_archived)
      .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)[0];
    if (!fallback) throw new Error('Счета не настроены');
    return fallback;
  }
  const account = db.accounts.find((a) => a.id === accountId);
  if (!account) throw new Error('Счёт не найден');
  if (account.is_archived) throw new Error('Счёт заархивирован');
  return account;
}

function nowIso(): string {
  return new Date().toISOString();
}

function todayIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

/** Сдвиг даты правила с якорным днём месяца/года (как в монета-core). */
function advanceMockDate(date: string, frequency: Frequency, anchorDay: number): string {
  const [y, m, d] = date.split('-').map(Number);
  if (frequency === 'daily') {
    const dt = new Date(y!, (m ?? 1) - 1, d! + 1);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  }
  if (frequency === 'weekly') {
    const dt = new Date(y!, (m ?? 1) - 1, d! + 7);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  }
  if (frequency === 'monthly') {
    let ny = y!;
    let nm = (m ?? 1) + 1;
    if (nm > 12) {
      nm = 1;
      ny += 1;
    }
    const wanted = Math.max(anchorDay, d!);
    const day = Math.min(wanted, daysInMonth(ny, nm));
    return `${ny}-${String(nm).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  const ny = y! + 1;
  const wanted = Math.max(anchorDay, d!);
  const day = Math.min(wanted, daysInMonth(ny, m ?? 1));
  return `${ny}-${String(m ?? 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function recurringDto(db: MockDb, r: MockRecurring): RecurringTransactionDto {
  const cat = db.categories.find((c) => c.id === r.category_id);
  const account = r.account_id != null ? db.accounts.find((a) => a.id === r.account_id) : undefined;
  return {
    id: r.id,
    type: r.type,
    category_id: r.category_id,
    category_name: cat?.name ?? '?',
    icon: cat?.icon ?? 'ellipsis',
    color: cat?.color ?? 'green',
    account_id: r.account_id ?? null,
    account_name: account?.name ?? null,
    amount_minor: r.amount_minor,
    amount_rubles: r.amount_minor / 100,
    note: r.note,
    frequency: r.frequency,
    start_date: r.start_date,
    next_date: r.next_date,
    is_active: r.is_active,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

function plannedDto(db: MockDb, p: MockPlanned): PlannedOperation {
  const cat = db.categories.find((c) => c.id === p.category_id);
  const account = p.account_id != null ? db.accounts.find((a) => a.id === p.account_id) : undefined;
  const today = todayIso();
  const effective =
    p.status !== 'planned'
      ? p.status
      : p.due_date < today
        ? 'overdue'
        : p.due_date === today
          ? 'due'
          : 'planned';
  return {
    id: p.id,
    type: p.type,
    title: p.title,
    category_id: p.category_id,
    category_name: cat?.name ?? '?',
    icon: cat?.icon ?? 'ellipsis',
    color: cat?.color ?? 'green',
    account_id: p.account_id ?? null,
    account_name: account?.name ?? null,
    amount_minor: p.amount_minor,
    amount_rubles: p.amount_minor / 100,
    due_date: p.due_date,
    note: p.note,
    status: p.status,
    effective_status: effective as PlannedOperation['effective_status'],
    transaction_id: p.transaction_id,
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
}

function templateDto(db: MockDb, t: MockTemplate): OperationTemplate {
  const cat = db.categories.find((c) => c.id === t.category_id);
  const account = t.account_id != null ? db.accounts.find((a) => a.id === t.account_id) : undefined;
  return {
    id: t.id,
    name: t.name,
    type: t.type,
    category_id: t.category_id,
    category_name: cat?.name ?? '?',
    icon: cat?.icon ?? 'ellipsis',
    color: cat?.color ?? 'green',
    account_id: t.account_id ?? null,
    account_name: account?.name ?? null,
    amount_minor: t.amount_minor,
    amount_rubles: t.amount_minor != null ? t.amount_minor / 100 : null,
    note: t.note,
    created_at: t.created_at,
    updated_at: t.updated_at,
  };
}

function ruleDto(db: MockDb, r: MockRule): CategorizationRule {
  const cat = db.categories.find((c) => c.id === r.category_id);
  const account = r.account_id != null ? db.accounts.find((a) => a.id === r.account_id) : undefined;
  return {
    id: r.id,
    match_kind: r.match_kind,
    pattern: r.pattern,
    account_id: r.account_id ?? null,
    account_name: account?.name ?? null,
    category_id: r.category_id,
    category_name: cat?.name ?? '?',
    category_type: cat?.type ?? 'expense',
    icon: cat?.icon ?? 'ellipsis',
    color: cat?.color ?? 'green',
    priority: r.priority,
    is_active: r.is_active,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

function mockRecordHistory(
  db: MockDb,
  transactionId: number,
  action: 'created' | 'updated' | 'deleted',
  tx: Transaction,
): void {
  db.txHistory.push({
    id: ++db.nextId,
    transaction_id: transactionId,
    action,
    snapshot: JSON.stringify(tx),
    changed_at: nowIso(),
  });
}

function isoOfMock(dt: Date): string {
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${dt.getFullYear()}-${mm}-${dd}`;
}

function shiftIsoMock(date: string, delta: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(y!, (m ?? 1) - 1, d! + delta);
  return isoOfMock(dt);
}

function nextMonthPaymentMock(date: string, paymentDay: number): string {
  const [y, m] = date.split('-').map(Number);
  let ny = y!;
  let nm = (m ?? 1) + 1;
  if (nm > 12) {
    nm = 1;
    ny += 1;
  }
  const day = Math.min(Math.max(1, paymentDay), daysInMonth(ny, nm));
  return `${ny}-${String(nm).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Календарь: запланированные + будущие регулярные + платежи долгов + дедлайны целей. */
function mockCalendar(db: MockDb, from: string, to: string, today: string): CalendarResult {
  const entries: CalendarEntry[] = [];

  for (const p of db.planned) {
    if (p.due_date < from || p.due_date > to) continue;
    const dto = plannedDto(db, p);
    entries.push({
      date: p.due_date,
      kind: p.type,
      source: 'planned',
      source_id: p.id,
      title: p.title || dto.category_name,
      category_id: p.category_id,
      amount_minor: p.amount_minor,
      amount_rubles: p.amount_minor / 100,
      status: dto.effective_status,
    });
  }

  for (const rule of db.recurring) {
    if (!rule.is_active) continue;
    let next = rule.next_date;
    while (next <= today) {
      next = advanceMockDate(next, rule.frequency, Number(rule.start_date.slice(8, 10)));
    }
    for (let i = 0; i < 64 && next <= to; i += 1) {
      const cat = db.categories.find((c) => c.id === rule.category_id);
      entries.push({
        date: next,
        kind: rule.type,
        source: 'recurring',
        source_id: rule.id,
        title: rule.note || cat?.name || '?',
        category_id: rule.category_id,
        amount_minor: rule.amount_minor,
        amount_rubles: rule.amount_minor / 100,
        status: 'scheduled',
      });
      next = advanceMockDate(next, rule.frequency, Number(rule.start_date.slice(8, 10)));
    }
  }

  for (const debt of db.debts) {
    if (debt.status !== 'active') continue;
    const kind =
      debt.kind === 'bank_credit' || debt.kind === 'personal_debt'
        ? 'expense'
        : debt.kind === 'receivable'
          ? 'income'
          : null;
    if (!kind || debt.payment_day == null) continue;
    const lastPayment = db.debtPayments
      .filter((p) => p.debt_id === debt.id && p.payment_type === 'payment')
      .map((p) => p.payment_date)
      .sort()
      .pop();
    let date: string = nextPaymentDateMock(lastPayment ?? debt.start_date, debt.payment_day);
    for (let i = 0; i < 12 && date <= to; i += 1) {
      const remaining = debtRemaining(db, debt);
      if (date >= from && remaining > 0) {
        entries.push({
          date,
          kind,
          source: 'debt',
          source_id: debt.id,
          title: `Платёж: ${debt.name}`,
          category_id: null,
          amount_minor: debt.payment_minor ?? remaining,
          amount_rubles: (debt.payment_minor ?? remaining) / 100,
          status: 'scheduled',
        });
      }
      date = nextMonthPaymentMock(date, debt.payment_day);
    }
  }

  for (const goal of db.goals) {
    if (!goal.deadline || goal.deadline < from || goal.deadline > to) continue;
    entries.push({
      date: goal.deadline,
      kind: 'info',
      source: 'goal',
      source_id: goal.id,
      title: `Дедлайн цели: ${goal.name}`,
      category_id: null,
      amount_minor: Math.max(0, goal.target_minor - goal.saved_minor),
      amount_rubles: Math.max(0, goal.target_minor - goal.saved_minor) / 100,
      status: 'deadline',
    });
  }

  entries.sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind) || a.source.localeCompare(b.source));
  return { from, to, entries };
}

function debtRemaining(db: MockDb, debt: MockDebt): number {
  if (debt.kind === 'deposit') {
    const topups = db.debtPayments
      .filter((p) => p.debt_id === debt.id && p.payment_type === 'topup')
      .reduce((s, p) => s + p.principal_part_minor, 0);
    const interest = db.debtPayments
      .filter((p) => p.debt_id === debt.id && p.payment_type === 'interest')
      .reduce((s, p) => s + p.interest_part_minor, 0);
    const withdrawn = db.debtPayments
      .filter((p) => p.debt_id === debt.id && p.payment_type === 'withdrawal')
      .reduce((s, p) => s + p.withdrawal_part_minor, 0);
    return Math.max(0, topups + interest - withdrawn);
  }
  const paid = db.debtPayments
    .filter((p) => p.debt_id === debt.id && p.payment_type === 'payment')
    .reduce((s, p) => s + p.principal_part_minor, 0);
  return Math.max(0, debt.principal_minor - paid);
}

function mockAccountBalance(db: MockDb, accountId: number): number {
  const tx = db.transactions
    .filter((t) => t.account_id === accountId)
    .reduce((s, t) => s + (t.type === 'income' ? t.amount_minor : -t.amount_minor), 0);
  const transfersIn = db.transfers
    .filter((t) => t.to_account_id === accountId)
    .reduce((s, t) => s + t.amount_minor, 0);
  const transfersOut = db.transfers
    .filter((t) => t.from_account_id === accountId)
    .reduce((s, t) => s + t.amount_minor, 0);
  const debtDelta = db.debtPayments
    .filter((p) => p.account_id === accountId)
    .reduce((s, p) => s + p.account_delta_minor, 0);
  return tx + transfersIn - transfersOut + debtDelta;
}

/** Прогноз остатков (мок): та же логика, что forecast.rs. */
function mockForecast(db: MockDb, today: string, horizonDays: number): Forecast {
  const horizon = Math.min(Math.max(1, horizonDays), 365);
  const to = shiftIsoMock(today, horizon - 1);
  const startBalance = db.accounts
    .filter((a) => !a.is_archived)
    .reduce((s, a) => s + mockAccountBalance(db, a.id), 0);

  interface Event { date: string; kind: TxType; title: string; amount: number }
  const events: Event[] = [];

  for (const rule of db.recurring) {
    if (!rule.is_active) continue;
    let next = rule.next_date;
    while (next <= today) {
      next = advanceMockDate(next, rule.frequency, Number(rule.start_date.slice(8, 10)));
    }
    const cat = db.categories.find((c) => c.id === rule.category_id);
    for (let i = 0; i < 64 && next <= to; i += 1) {
      events.push({
        date: next,
        kind: rule.type,
        title: rule.note || cat?.name || '?',
        amount: rule.amount_minor,
      });
      next = advanceMockDate(next, rule.frequency, Number(rule.start_date.slice(8, 10)));
    }
  }
  for (const p of db.planned) {
    if (p.status !== 'planned' || p.due_date > to) continue;
    const cat = db.categories.find((c) => c.id === p.category_id);
    events.push({
      date: p.due_date,
      kind: p.type,
      title: p.title || cat?.name || '?',
      amount: p.amount_minor,
    });
  }
  for (const debt of db.debts) {
    if (debt.status !== 'active') continue;
    const kind =
      debt.kind === 'bank_credit' || debt.kind === 'personal_debt'
        ? 'expense'
        : debt.kind === 'receivable'
          ? 'income'
          : null;
    if (!kind || debt.payment_day == null) continue;
    const lastPayment = db.debtPayments
      .filter((p) => p.debt_id === debt.id && p.payment_type === 'payment')
      .map((p) => p.payment_date)
      .sort()
      .pop();
    let date: string = nextPaymentDateMock(lastPayment ?? debt.start_date, debt.payment_day);
    for (let i = 0; i < 12 && date <= to; i += 1) {
      const remaining = debtRemaining(db, debt);
      if (remaining > 0) {
        events.push({
          date,
          kind,
          title: `Платёж: ${debt.name}`,
          amount: debt.payment_minor ?? remaining,
        });
      }
      date = nextMonthPaymentMock(date, debt.payment_day);
    }
  }

  const days: ForecastDay[] = [];
  let balance = startBalance;
  let minBalance = Number.MAX_SAFE_INTEGER;
  let minDate = today;
  let deficitDate: string | null = null;
  let totalIncome = 0;
  let totalExpense = 0;
  for (let offset = 0; offset < horizon; offset += 1) {
    const date = shiftIsoMock(today, offset);
    const dayEvents = events.filter((e) => e.date === date);
    const income = dayEvents.filter((e) => e.kind === 'income').reduce((s, e) => s + e.amount, 0);
    const expense = dayEvents.filter((e) => e.kind === 'expense').reduce((s, e) => s + e.amount, 0);
    balance = balance + income - expense;
    totalIncome += income;
    totalExpense += expense;
    if (balance < minBalance) {
      minBalance = balance;
      minDate = date;
    }
    if (balance < 0 && deficitDate === null) deficitDate = date;
    days.push({ date, income_minor: income, expense_minor: expense, end_balance_minor: balance, end_balance_rubles: balance / 100 });
  }

  const large = events
    .filter((e) => e.kind === 'expense')
    .sort((a, b) => b.amount - a.amount || a.date.localeCompare(b.date))
    .slice(0, 5)
    .map((e) => ({ date: e.date, title: e.title, amount_minor: e.amount, amount_rubles: e.amount / 100 }));

  return {
    start_balance_minor: startBalance,
    start_balance_rubles: startBalance / 100,
    horizon_days: horizon,
    days,
    min_balance_minor: minBalance === Number.MAX_SAFE_INTEGER ? startBalance : minBalance,
    min_balance_date: minDate,
    deficit_date: deficitDate,
    total_income_minor: totalIncome,
    total_expense_minor: totalExpense,
    free_after_mandatory_minor: startBalance - totalExpense,
    free_after_mandatory_rubles: (startBalance - totalExpense) / 100,
    large_payments: large,
  };
}

function daysBetweenIso(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  return Math.round((Date.UTC(by!, (bm ?? 1) - 1, bd!) - Date.UTC(ay!, (am ?? 1) - 1, ad!)) / 86_400_000);
}

function simulateRepaymentMock(remaining: number, rateBp: number, payment: number, today: string): RepaymentPlan {
  let balance = remaining;
  let totalInterest = 0;
  let months = 0;
  while (balance > 0 && months < 360) {
    const interest = Math.floor((balance * rateBp) / 120_000);
    totalInterest += interest;
    const toPrincipal = payment - interest;
    if (toPrincipal <= 0) {
      return { months: -1, total_interest_minor: totalInterest, end_date: today };
    }
    balance -= toPrincipal;
    months += 1;
  }
  return { months, total_interest_minor: totalInterest, end_date: shiftIsoMock(today, months * 30) };
}

function averageMonthlySavingsMock(db: MockDb): number {
  const today = todayIso();
  const thisMonth = today.slice(0, 7);
  const prevTotal = Number(thisMonth.slice(0, 4)) * 12 + Number(thisMonth.slice(5, 7)) - 1;
  let sum = 0;
  for (let back = 1; back <= 3; back += 1) {
    const total = prevTotal - back;
    const year = Math.floor(total / 12);
    const month = ((total % 12) + 12) % 12 + 1;
    const from = `${year}-${String(month).padStart(2, '0')}-01`;
    const to = `${year}-${String(month).padStart(2, '0')}-${daysInMonth(year, month)}`;
    const inPeriod = db.transactions.filter((t) => t.date >= from && t.date <= to);
    const net = inPeriod.reduce(
      (s, t) => s + (t.type === 'income' ? t.amount_minor : -t.amount_minor),
      0,
    );
    sum += net;
  }
  return Math.floor(sum / 3);
}

const HABITS_MONTHS = 6;
const HABITS_TREND_PERCENT = 30;
const HABITS_TREND_FLOOR = 100_000;
const HABITS_UNUSUAL_FACTOR = 3;
const HABITS_RECURRING_MIN_COUNT = 3;
const HABITS_RECURRING_MAX_SINGLE = 500_000;

function monthListMock(today: string, count: number): string[] {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const out: string[] = [];
  for (let back = count - 1; back >= 0; back -= 1) {
    const total = year * 12 + (month - 1) - back;
    const y = Math.floor(total / 12);
    const m = ((total % 12) + 12) % 12 + 1;
    out.push(`${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`);
  }
  return out;
}

function mockMonthBounds(month: string): [string, string] {
  const year = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  const last = daysInMonth(year, m);
  return [`${month}-01`, `${month}-${String(last).padStart(2, '0')}`];
}

function mockCategorySpend(db: MockDb, categoryId: number, from: string, to: string): number {
  return db.transactions
    .filter((t) => t.type === 'expense' && t.category_id === categoryId && t.date >= from && t.date <= to)
    .reduce((s, t) => s + t.amount_minor, 0);
}

function mockHabitsReport(db: MockDb): HabitsReport {
  const today = todayIso();
  const months = monthListMock(today, HABITS_MONTHS);
  const current = months[months.length - 1]!;
  const fullMonths = months.slice(0, months.length - 1);

  const monthHabits: MonthHabit[] = [];
  let prevExpense: number | null = null;
  for (let i = 0; i < months.length; i += 1) {
    const month = months[i]!;
    const [from, to] = mockMonthBounds(month);
    const inPeriod = db.transactions.filter((t) => t.date >= from && t.date <= to);
    const income = inPeriod.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount_minor, 0);
    const expense = inPeriod.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount_minor, 0);
    monthHabits.push({
      month,
      income_minor: income,
      expense_minor: expense,
      net_minor: income - expense,
      expense_change_percent:
        prevExpense && prevExpense > 0 ? ((expense - prevExpense) / prevExpense) * 100 : null,
      is_current: i === months.length - 1,
    });
    prevExpense = expense;
  }

  const growing: CategoryTrend[] = [];
  const shrinking: CategoryTrend[] = [];
  if (fullMonths.length >= 2) {
    const lastFull = fullMonths[fullMonths.length - 1]!;
    const baseMonths = fullMonths.slice(0, fullMonths.length - 1);
    const seen = new Set<number>();
    for (const month of baseMonths) {
      const [from, to] = mockMonthBounds(month);
      for (const t of db.transactions) {
        if (t.type === 'expense' && t.date >= from && t.date <= to) seen.add(t.category_id);
      }
    }
    for (const categoryId of seen) {
      const cat = db.categories.find((c) => c.id === categoryId);
      if (!cat) continue;
      let sum = 0;
      for (const month of baseMonths) {
        const [from, to] = mockMonthBounds(month);
        sum += mockCategorySpend(db, categoryId, from, to);
      }
      const baseAvg = Math.floor(sum / baseMonths.length);
      const [lfFrom, lfTo] = mockMonthBounds(lastFull);
      const lastMonth = mockCategorySpend(db, categoryId, lfFrom, lfTo);
      const change = baseAvg > 0 ? ((lastMonth - baseAvg) / baseAvg) * 100 : lastMonth > 0 ? 100 : 0;
      if (Math.max(baseAvg, lastMonth) < HABITS_TREND_FLOOR) continue;
      const trend: CategoryTrend = {
        category_id: categoryId,
        name: cat.name,
        icon: cat.icon,
        color: cat.color,
        base_avg_minor: baseAvg,
        last_month_minor: lastMonth,
        change_percent: change,
      };
      if (change >= HABITS_TREND_PERCENT) growing.push(trend);
      else if (change <= -HABITS_TREND_PERCENT) shrinking.push(trend);
    }
    growing.sort((a, b) => b.change_percent - a.change_percent);
    shrinking.sort((a, b) => a.change_percent - b.change_percent);
  }

  const unusual: UnusualTx[] = [];
  {
    const [curFrom, curTo] = mockMonthBounds(current);
    const currentTxs = db.transactions
      .filter((t) => t.type === 'expense' && t.date >= curFrom && t.date <= curTo)
      .sort((a, b) => b.amount_minor - a.amount_minor)
      .slice(0, 50);
    for (const t of currentTxs) {
      const cat = db.categories.find((c) => c.id === t.category_id);
      if (!cat) continue;
      let sum = 0;
      let cnt = 0;
      for (const month of fullMonths) {
        const [from, to] = mockMonthBounds(month);
        const inPeriod = db.transactions.filter(
          (x) => x.type === 'expense' && x.category_id === t.category_id && x.date >= from && x.date <= to,
        );
        if (inPeriod.length > 0) {
          sum += Math.floor(inPeriod.reduce((s, x) => s + x.amount_minor, 0) / inPeriod.length);
          cnt += 1;
        }
      }
      const avg = cnt > 0 ? Math.floor(sum / cnt) : 0;
      if (avg > 0 && t.amount_minor >= avg * HABITS_UNUSUAL_FACTOR && t.amount_minor >= HABITS_TREND_FLOOR) {
        unusual.push({
          transaction_id: t.id,
          date: t.date,
          category_name: cat.name,
          note: t.note,
          amount_minor: t.amount_minor,
          amount_rubles: t.amount_minor / 100,
          usual_avg_minor: avg,
          reason: `обычно в этой категории ~${Math.floor(avg / 100)} ₽ за операцию`,
        });
        if (unusual.length >= 5) break;
      }
    }
  }

  const recurringBuys: RecurringBuy[] = [];
  if (fullMonths.length >= 3) {
    const window = fullMonths.slice(fullMonths.length - 3);
    const [from] = mockMonthBounds(window[0]!);
    const [, to] = mockMonthBounds(window[window.length - 1]!);
    const groups = new Map<string, { note: string; category_name: string; count: number; total: number; max: number }>();
    for (const t of db.transactions) {
      if (t.type !== 'expense' || t.date < from || t.date > to || t.note.trim() === '') continue;
      const cat = db.categories.find((c) => c.id === t.category_id);
      const key = `${t.note.trim().toLowerCase()}|${cat?.name ?? ''}`;
      const g = groups.get(key) ?? { note: t.note.trim().toLowerCase(), category_name: cat?.name ?? '', count: 0, total: 0, max: 0 };
      g.count += 1;
      g.total += t.amount_minor;
      g.max = Math.max(g.max, t.amount_minor);
      groups.set(key, g);
    }
    for (const g of groups.values()) {
      if (g.count >= HABITS_RECURRING_MIN_COUNT && g.max <= HABITS_RECURRING_MAX_SINGLE) {
        recurringBuys.push({
          note: g.note,
          category_name: g.category_name,
          count: g.count,
          total_minor: g.total,
          per_month_minor: Math.floor(g.total / window.length),
        });
      }
    }
    recurringBuys.sort((a, b) => b.total_minor - a.total_minor);
    recurringBuys.length = Math.min(recurringBuys.length, 8);
  }

  let budget: BudgetVsActual | null = null;
  {
    const totalLimit = db.budgets[current];
    const [curFrom, curTo] = mockMonthBounds(current);
    const spent = db.transactions
      .filter((t) => t.type === 'expense' && t.date >= curFrom && t.date <= curTo)
      .reduce((s, t) => s + t.amount_minor, 0);
    const categoriesOver: BudgetVsActual['categories_over'] = [];
    for (const [key, limit] of Object.entries(db.categoryBudgets)) {
      const [catId, month] = key.split('|');
      if (month !== current || limit <= 0) continue;
      const cat = db.categories.find((c) => c.id === Number(catId));
      if (!cat) continue;
      const catSpent = mockCategorySpend(db, Number(catId), curFrom, curTo);
      if (catSpent > limit) categoriesOver.push({ category_name: cat.name, limit_minor: limit, spent_minor: catSpent });
    }
    if (totalLimit !== undefined) {
      budget = {
        month: current,
        total_limit_minor: totalLimit,
        spent_minor: spent,
        exceeded: spent > totalLimit,
        categories_over: categoriesOver,
      };
    }
  }

  const monthTitleMock = (month: string): string => {
    const names = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
    return `${names[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
  };
  const rub = (minor: number): string => `${new Intl.NumberFormat('ru-RU').format(minor / 100)} ₽`;

  const summary: string[] = [];
  const currentHabit = monthHabits[monthHabits.length - 1]!;
  const title = monthTitleMock(current);
  if (currentHabit.expense_change_percent != null) {
    const prev = monthHabits[monthHabits.length - 2]!;
    const diff = currentHabit.expense_minor - prev.expense_minor;
    const sign = diff >= 0 ? '+' : '−';
    summary.push(`Расходы ${title}: ${rub(currentHabit.expense_minor)} (${sign}${rub(Math.abs(diff))} к прошлому месяцу).`);
    if (currentHabit.expense_change_percent > HABITS_TREND_PERCENT) {
      summary.push('Расходы заметно выросли — проверьте, что из этого разовые покупки, а что войдёт в привычку.');
    } else if (currentHabit.expense_change_percent < -HABITS_TREND_PERCENT) {
      summary.push('Расходы заметно снизились к прошлому месяцу — хороший темп, посмотрите, что именно сократилось.');
    }
  } else {
    summary.push(`Расходы ${title}: ${rub(currentHabit.expense_minor)} — данных за прошлый месяц для сравнения нет.`);
  }
  if (currentHabit.net_minor >= 0) summary.push(`Доходы превышают расходы на ${rub(currentHabit.net_minor)}: столько осталось в месяце.`);
  else summary.push(`Расходы превысили доходы на ${rub(-currentHabit.net_minor)}: месяц ушёл в минус.`);
  const topGrow = growing[0];
  if (topGrow) summary.push(`Категория «${topGrow.name}» выросла на ${Math.round(topGrow.change_percent)}% к среднему за прошлые месяцы (${rub(topGrow.last_month_minor)} вместо ${rub(topGrow.base_avg_minor)}).`);
  const topShrink = shrinking[0];
  if (topShrink) summary.push(`Категория «${topShrink.name}» снизилась на ${Math.round(-topShrink.change_percent)}% к среднему (${rub(topShrink.last_month_minor)} вместо ${rub(topShrink.base_avg_minor)}).`);
  if (budget && budget.total_limit_minor > 0) {
    summary.push(
      budget.exceeded
        ? `Бюджет превышен: потрачено ${rub(budget.spent_minor)} из лимита ${rub(budget.total_limit_minor)}.`
        : `Бюджет держится: ${rub(budget.spent_minor)} из ${rub(budget.total_limit_minor)} лимита.`,
    );
  }
  if (budget && budget.categories_over.length > 0) {
    const names = budget.categories_over.map((c) => `«${c.category_name}» (+${rub(c.spent_minor - c.limit_minor)})`).join(', ');
    summary.push(`Лимиты превышены: ${names}.`);
  }
  if (unusual.length > 0) summary.push(`В этом месяце ${unusual.length} необычно крупная трата (или больше) — список ниже.`);

  return {
    months: monthHabits,
    growing,
    shrinking,
    unusual,
    recurring_buys: recurringBuys,
    budget,
    summary,
  };
}

interface RecurringTransactionDto {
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

function goalDto(g: MockGoal): GoalDto {
  const target = g.target_minor;
  const saved = g.saved_minor;
  return {
    id: g.id,
    name: g.name,
    target_minor: target,
    saved_minor: saved,
    left_minor: Math.max(0, target - saved),
    deadline: g.deadline,
    note: g.note,
    icon: g.icon,
    color: g.color,
    percent: target > 0 ? (saved / target) * 100 : 0,
    done: saved >= target,
    target_rubles: target / 100,
    saved_rubles: saved / 100,
    left_rubles: Math.max(0, target - saved) / 100,
    created_at: g.created_at,
    updated_at: g.updated_at,
  };
}

interface GoalDto {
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

interface DebtDto {
  id: number;
  kind: 'bank_credit' | 'personal_debt' | 'receivable' | 'deposit';
  name: string;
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
  status: 'active' | 'completed' | 'archived';
  is_closed: boolean;
  closed_at: string | null;
  archived_at: string | null;
  paid_principal_minor: number;
  paid_interest_minor: number;
  withdrawn_minor: number;
  remaining_minor: number;
  remaining_rubles: number;
  total_paid_minor: number;
  accrued_interest_minor: number;
  next_payment_date: string | null;
}

/** Сумма вклада: пополнения + проценты − снятия. Остаток долга: тело минус платежи. */
function debtSums(db: MockDb, debt: MockDebt) {
  const payments = db.debtPayments.filter((p) => p.debt_id === debt.id);
  const paidPrincipal = payments
    .filter((p) => p.payment_type === 'payment')
    .reduce((s, p) => s + p.principal_part_minor, 0);
  const paidInterest = payments.reduce((s, p) => s + p.interest_part_minor, 0);
  const withdrawn = payments
    .filter((p) => p.payment_type === 'withdrawal')
    .reduce((s, p) => s + p.withdrawal_part_minor, 0);
  const topups = payments
    .filter((p) => p.payment_type === 'topup')
    .reduce((s, p) => s + p.principal_part_minor, 0);
  return { paidPrincipal, paidInterest, withdrawn, topups };
}

function debtDto(db: MockDb, d: MockDebt): DebtDto {
  const { paidPrincipal, paidInterest, withdrawn, topups } = debtSums(db, d);
  const isDeposit = d.kind === 'deposit';
  const remaining = isDeposit
    ? Math.max(0, topups + paidInterest - withdrawn)
    : Math.max(0, d.principal_minor - paidPrincipal);
  const account = d.account_id != null ? db.accounts.find((a) => a.id === d.account_id) : undefined;
  const lastPayment = db.debtPayments
    .filter((p) => p.debt_id === d.id && p.payment_type === 'payment')
    .map((p) => p.payment_date)
    .sort()
    .at(-1);
  return {
    id: d.id,
    kind: d.kind,
    name: d.name,
    person: d.person,
    principal_minor: d.principal_minor,
    principal_rubles: d.principal_minor / 100,
    annual_rate_bp: d.annual_rate_bp,
    annual_rate_percent: d.annual_rate_bp / 100,
    start_date: d.start_date,
    payment_day: d.payment_day,
    payment_minor: d.payment_minor,
    note: d.note,
    icon: d.icon,
    color: d.color,
    account_id: d.account_id,
    account_name: account?.name ?? null,
    status: d.status,
    is_closed: d.is_closed,
    closed_at: d.closed_at,
    archived_at: d.archived_at,
    paid_principal_minor: isDeposit ? topups : paidPrincipal,
    paid_interest_minor: paidInterest,
    withdrawn_minor: withdrawn,
    remaining_minor: remaining,
    remaining_rubles: remaining / 100,
    total_paid_minor: isDeposit ? paidInterest : paidPrincipal + paidInterest,
    accrued_interest_minor: isDeposit ? paidInterest : 0,
    next_payment_date:
      !isDeposit && d.status === 'active' && d.payment_day != null
        ? nextPaymentDateMock(lastPayment ?? d.start_date, d.payment_day)
        : null,
  };
}

/** Ближайшая дата платежа: месяц после базовой даты, день из записи. */
function nextPaymentDateMock(base: string, day: number): string {
  const [y, m] = base.split('-').map(Number);
  const next = m === 12 ? { yy: y! + 1, mm: 1 } : { yy: y!, mm: m! + 1 };
  const last = new Date(next.yy, next.mm, 0).getDate();
  const d = Math.min(day, last);
  return `${String(next.yy).padStart(4, '0')}-${String(next.mm).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function monthBounds(month: string): [string, string] {
  const parts = month.split('-').map(Number);
  const last = new Date(parts[0] ?? 2026, parts[1] ?? 1, 0).getDate();
  return [`${month}-01`, `${month}-${String(last).padStart(2, '0')}`];
}

function txDto(db: MockDb, t: MockTransaction): Transaction {
  const cat = db.categories.find((c) => c.id === t.category_id);
  const account = db.accounts.find((a) => a.id === t.account_id);
  return {
    id: t.id,
    type: t.type,
    category_id: t.category_id,
    category_name: cat?.name ?? '?',
    icon: cat?.icon ?? 'ellipsis',
    color: cat?.color ?? 'green',
    account_id: t.account_id,
    account_name: account?.name ?? '?',
    amount_minor: t.amount_minor,
    amount_rubles: rubles(t.amount_minor),
    date: t.date,
    note: t.note,
    created_at: t.created_at,
    updated_at: t.updated_at,
  };
}

function catDto(c: MockCategory): Category {
  return { ...c };
}

/**
 * Фильтр операций (как filter_clause в moneta-core): период, тип,
 * категория, счёт, поиск по категории/заметке/счёту без учёта регистра.
 * Сортировка стабильна: дата по убыванию, при равных датах — id по убыванию.
 */
function filterMockTransactions(db: MockDb, f: TransactionFilter): MockTransaction[] {
  let list = db.transactions.slice();
  if (f.date_from) list = list.filter((t) => t.date >= f.date_from!);
  if (f.date_to) list = list.filter((t) => t.date <= f.date_to!);
  if (f.type) list = list.filter((t) => t.type === f.type);
  if (f.category_id != null) list = list.filter((t) => t.category_id === f.category_id);
  if (f.account_id != null) list = list.filter((t) => t.account_id === f.account_id);
  const q = f.search?.trim().toLowerCase() ?? '';
  if (q) {
    list = list.filter((t) => {
      const cat = db.categories.find((c) => c.id === t.category_id);
      const account = db.accounts.find((a) => a.id === t.account_id);
      return [cat?.name, t.note, account?.name].some((value) => value?.toLowerCase().includes(q));
    });
  }
  list.sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
  return list;
}

/** DTO перевода: с именами счетов на концах. */
function transferDto(db: MockDb, x: MockTransfer): Transfer {
  const from = db.accounts.find((a) => a.id === x.from_account_id);
  const to = db.accounts.find((a) => a.id === x.to_account_id);
  return {
    id: x.id,
    from_account_id: x.from_account_id,
    from_account_name: from?.name ?? '?',
    to_account_id: x.to_account_id,
    to_account_name: to?.name ?? '?',
    amount_minor: x.amount_minor,
    amount_rubles: rubles(x.amount_minor),
    date: x.date,
    note: x.note,
    created_at: x.created_at,
    updated_at: x.updated_at,
  };
}

/** Обработчик команды: (аргументы) → результат. */
type Handler = (args: Record<string, unknown>) => unknown;

export function createMockHandlers(): Record<string, Handler> {
  const db = loadDb();

  const computeTotals = (from: string, to: string): PeriodTotals => {
    const inRange = db.transactions.filter((t) => t.date >= from && t.date <= to);
    const income = inRange.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount_minor, 0);
    const expense = inRange.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount_minor, 0);
    return {
      income_minor: income,
      expense_minor: expense,
      net_minor: income - expense,
      income_rubles: rubles(income),
      expense_rubles: rubles(expense),
      net_rubles: rubles(income - expense),
    };
  };

  const computeBudgetOverview = (m: string): BudgetOverview => {
    const limit = db.budgets[m] ?? 0;
    const [from, to] = monthBounds(m);
    const spent = db.transactions
      .filter((t) => t.type === 'expense' && t.date >= from && t.date <= to)
      .reduce((s, t) => s + t.amount_minor, 0);
    const raw = limit > 0 ? (spent / limit) * 100 : 0;
    return {
      month: m,
      total_limit_minor: limit,
      spent_minor: spent,
      left_minor: Math.max(0, limit - spent),
      used_percent: Math.min(100, raw),
      used_percent_raw: raw,
      exceeded: limit > 0 && spent > limit,
      total_limit_rubles: rubles(limit),
      spent_rubles: rubles(spent),
      left_rubles: rubles(Math.max(0, limit - spent)),
    };
  };

  const computeCategoryBudgets = (m: string): CategoryBudget[] => {
    const [from, to] = monthBounds(m);
    const result: CategoryBudget[] = [];
    Object.entries(db.categoryBudgets).forEach(([key, amount]) => {
      const [catIdStr, month] = key.split('|');
      if (month !== m) return;
      const cat = db.categories.find((c) => c.id === Number(catIdStr));
      if (!cat) return;
      const spent = db.transactions
        .filter((t) => t.category_id === cat.id && t.type === 'expense' && t.date >= from && t.date <= to)
        .reduce((s, t) => s + t.amount_minor, 0);
      result.push({
        category_id: cat.id,
        name: cat.name,
        icon: cat.icon,
        color: cat.color,
        limit_minor: amount,
        spent_minor: spent,
        used_percent: amount > 0 ? (spent / amount) * 100 : null,
        exceeded: spent > amount,
        limit_rubles: rubles(amount),
        spent_rubles: rubles(spent),
      });
    });
    result.sort((a, b) => a.name.localeCompare(b.name));
    return result;
  };

  const handlers: Record<string, Handler> = {
    app_version: () => '1.3.0-mock',

    // ---------- Счета и переводы (мок) ----------

    list_accounts: ({ includeArchived }) => {
      const all = Boolean(includeArchived);
      return db.accounts
        .filter((a) => all || !a.is_archived)
        .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)
        .map((a) => {
          const income = db.transactions
            .filter((t) => t.account_id === a.id && t.type === 'income')
            .reduce((s, t) => s + t.amount_minor, 0);
          const expense = db.transactions
            .filter((t) => t.account_id === a.id && t.type === 'expense')
            .reduce((s, t) => s + t.amount_minor, 0);
          const incoming = db.transfers
            .filter((x) => x.to_account_id === a.id)
            .reduce((s, x) => s + x.amount_minor, 0);
          const outgoing = db.transfers
            .filter((x) => x.from_account_id === a.id)
            .reduce((s, x) => s + x.amount_minor, 0);
          // Движения долгов: кредиты, займы и вклады меняют баланс,
          // но не аналитику (проценты идут отдельными операциями).
          const debtMoves = db.debtPayments
            .filter((p) => p.account_id === a.id)
            .reduce((s, p) => s + p.account_delta_minor, 0);
          const balance = income - expense + incoming - outgoing + debtMoves;
          return { ...a, is_archived: Boolean(a.is_archived), balance_minor: balance, balance_rubles: rubles(balance) } satisfies Account;
        });
    },

    create_account: ({ input }) => {
      const { name, icon, color } = input as AccountInput;
      const trimmed = name.trim();
      if (!trimmed) throw new Error('Введите название счёта');
      if (db.accounts.some((a) => a.name.toLowerCase() === trimmed.toLowerCase())) {
        throw new Error(`Счёт «${trimmed}» уже существует`);
      }
      const sortOrder = Math.max(0, ...db.accounts.map((a) => a.sort_order)) + 1;
      const created: MockAccount = {
        id: (db.nextId += 1),
        name: trimmed,
        icon,
        color,
        is_archived: false,
        sort_order: sortOrder,
      };
      db.accounts.push(created);
      saveDb(db);
      return { ...created, is_archived: false, balance_minor: 0, balance_rubles: 0 } satisfies Account;
    },

    update_account: ({ id, input }) => {
      const account = db.accounts.find((a) => a.id === id);
      if (!account) throw new Error('Счёт не найден');
      const { name, icon, color } = input as AccountInput;
      const trimmed = name.trim();
      if (!trimmed) throw new Error('Введите название счёта');
      if (db.accounts.some((a) => a.id !== id && a.name.toLowerCase() === trimmed.toLowerCase())) {
        throw new Error(`Счёт «${trimmed}» уже существует`);
      }
      account.name = trimmed;
      account.icon = icon;
      account.color = color;
      saveDb(db);
      return null;
    },

    delete_account_check: ({ id }) => {
      const usage =
        db.transactions.filter((t) => t.account_id === id).length +
        db.transfers.filter((x) => x.from_account_id === id || x.to_account_id === id).length +
        db.recurring.filter((r) => r.account_id === id).length +
        db.debtPayments.filter((p) => p.account_id === id).length +
        db.debts.filter((d) => d.account_id === id).length;
      return { can_delete: usage === 0, usage_count: usage };
    },

    delete_account: ({ id }) => {
      const usage =
        db.transactions.filter((t) => t.account_id === id).length +
        db.transfers.filter((x) => x.from_account_id === id || x.to_account_id === id).length +
        db.recurring.filter((r) => r.account_id === id).length +
        db.debtPayments.filter((p) => p.account_id === id).length +
        db.debts.filter((d) => d.account_id === id).length;
      if (usage > 0) {
        throw new Error(`Счёт используется в ${usage} записях. Заархивируйте его, чтобы скрыть из интерфейса.`);
      }
      const before = db.accounts.length;
      db.accounts = db.accounts.filter((a) => a.id !== id);
      saveDb(db);
      return db.accounts.length < before;
    },

    set_account_archived: ({ id, archived }) => {
      const account = db.accounts.find((a) => a.id === id);
      if (!account) throw new Error('Счёт не найден');
      account.is_archived = Boolean(archived);
      saveDb(db);
      return null;
    },

    create_transfer: ({ input }) => {
      const inp = input as TransferInput;
      const amount = minorFromRubles(inp.amount_rubles);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(inp.date)) throw new Error('Некорректная дата');
      if (inp.from_account_id === inp.to_account_id) {
        throw new Error('Перевод между одним счётом не имеет смысла: выберите разные счета');
      }
      const from = db.accounts.find((a) => a.id === inp.from_account_id && !a.is_archived);
      const to = db.accounts.find((a) => a.id === inp.to_account_id && !a.is_archived);
      if (!from || !to) throw new Error('Счёт не найден или заархивирован');
      const created: MockTransfer = {
        id: ++db.nextId,
        from_account_id: from.id,
        to_account_id: to.id,
        amount_minor: amount,
        date: inp.date,
        note: inp.note.trim(),
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      db.transfers.push(created);
      saveDb(db);
      return transferDto(db, created);
    },

    list_transfers: () =>
      db.transfers
        .slice()
        .sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id)
        .map((x) => transferDto(db, x)),

    delete_transfer: ({ id }) => {
      const before = db.transfers.length;
      db.transfers = db.transfers.filter((x) => x.id !== id);
      saveDb(db);
      return db.transfers.length < before;
    },

    get_settings: () => db.settings,

    save_settings: ({ settings }) => {
      db.settings = settings as AppSettings;
      saveDb(db);
      return null;
    },

    list_categories: ({ catType }) => {
      const type = catType as TxType | null;
      if (type) return db.categories.filter((c) => c.type === type && !c.is_hidden).map(catDto);
      return db.categories.map(catDto);
    },

    create_category: ({ input }) => {
      const { name, type, icon, color } = input as { name: string; type: TxType; icon: string; color: string };
      const trimmed = name.trim();
      if (!trimmed) throw new Error('Введите название категории');
      if (db.categories.some((c) => c.name.toLowerCase() === trimmed.toLowerCase() && c.type === type)) {
        throw new Error(`Категория «${trimmed}» уже существует (${type})`);
      }
      const created: MockCategory = {
        id: (db.nextId += 1),
        name: trimmed,
        type,
        icon,
        color,
        is_default: false,
        is_hidden: false,
        sort_order: 999,
      };
      db.categories.push(created);
      saveDb(db);
      return catDto(created);
    },

    update_category: ({ id, input }) => {
      const cat = db.categories.find((c) => c.id === id);
      if (!cat) throw new Error('Категория не найдена');
      const { name, icon, color } = input as { name: string; icon: string; color: string };
      const trimmed = name.trim();
      if (db.categories.some((c) => c.id !== id && c.name.toLowerCase() === trimmed.toLowerCase() && c.type === cat.type)) {
        throw new Error(`Категория «${trimmed}» уже существует (${cat.type})`);
      }
      cat.name = trimmed;
      cat.icon = icon;
      cat.color = color;
      saveDb(db);
      return catDto(cat);
    },

    set_category_hidden: ({ id, hidden }) => {
      const cat = db.categories.find((c) => c.id === id);
      if (!cat) throw new Error('Категория не найдена');
      cat.is_hidden = Boolean(hidden);
      saveDb(db);
      return catDto(cat);
    },

    delete_category_check: ({ id }) => {
      const txUsage = db.transactions.filter((t) => t.category_id === id).length;
      const recurringUsage = db.recurring.filter((r) => r.category_id === id).length;
      const usage = txUsage + recurringUsage;
      return { can_delete: usage === 0, usage_count: usage };
    },

    delete_category: ({ id, moveTo }) => {
      const cat = db.categories.find((c) => c.id === id);
      if (!cat) throw new Error('Категория не найдена');
      const usage = db.transactions.filter((t) => t.category_id === id).length +
        db.recurring.filter((r) => r.category_id === id).length;
      if (usage > 0) {
        if (moveTo == null) throw new Error(`На категорию «${cat.name}» ссылаются ${usage} записей (операции и повторяющиеся правила). Выберите категорию для переноса.`);
        const target = db.categories.find((c) => c.id === moveTo);
        if (!target || target.type !== cat.type) throw new Error('Переносить операции можно только в категорию того же типа');
        db.transactions.forEach((t) => {
          if (t.category_id === id) t.category_id = target.id;
        });
        db.recurring.forEach((r) => {
          if (r.category_id === id) r.category_id = target.id;
        });
      }
      db.categories = db.categories.filter((c) => c.id !== id);
      saveDb(db);
      return null;
    },

    list_transactions: ({ filter }) =>
      filterMockTransactions(db, (filter ?? {}) as TransactionFilter).map((t) => txDto(db, t)),

    // Постраничная история (как list_transactions_page в moneta-core):
    // фильтры до пагинации, сортировка дата ↓ / id ↓, итоги по всему набору.
    list_transactions_page: ({ filter, limit, offset }) => {
      const f = (filter ?? {}) as TransactionFilter;
      const rawLimit = Number(limit ?? 50);
      const lim = Math.min(200, Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 50));
      const rawOffset = Number(offset ?? 0);
      const off = Math.max(0, Number.isFinite(rawOffset) ? Math.floor(rawOffset) : 0);
      const all = filterMockTransactions(db, f);
      const income = all.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount_minor, 0);
      const expense = all.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount_minor, 0);
      return {
        items: all.slice(off, off + lim).map((t) => txDto(db, t)),
        total: all.length,
        income_minor: income,
        expense_minor: expense,
        limit: lim,
        offset: off,
      };
    },

    transactions_filter_totals: ({ filter }) => {
      const all = filterMockTransactions(db, (filter ?? {}) as TransactionFilter);
      return {
        total: all.length,
        income_minor: all.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount_minor, 0),
        expense_minor: all.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount_minor, 0),
      };
    },

    create_transaction: ({ input }) => {
      const inp = input as { type: TxType; category_id: number; amount_rubles: string; date: string; note: string; account_id?: number | null };
      const amount = minorFromRubles(inp.amount_rubles);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(inp.date)) throw new Error('Некорректная дата');
      const cat = db.categories.find((c) => c.id === inp.category_id);
      if (!cat) throw new Error('Категория не найдена');
      if (cat.type !== inp.type) throw new Error('Тип операции не совпадает с типом категории');
      const account = resolveMockAccount(db, inp.account_id ?? null);
      const created: MockTransaction = {
        id: (db.nextId += 1),
        type: inp.type,
        category_id: inp.category_id,
        account_id: account.id,
        amount_minor: amount,
        date: inp.date,
        note: inp.note.trim(),
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      db.transactions.push(created);
      mockRecordHistory(db, created.id, 'created', txDto(db, created));
      saveDb(db);
      return txDto(db, created);
    },

    update_transaction: ({ id, input }) => {
      const t = db.transactions.find((x) => x.id === id);
      if (!t) throw new Error('Операция не найдена');
      const before = txDto(db, t);
      const inp = input as { type: TxType; category_id: number; amount_rubles: string; date: string; note: string; account_id?: number | null };
      const amount = minorFromRubles(inp.amount_rubles);
      const cat = db.categories.find((c) => c.id === inp.category_id);
      if (!cat) throw new Error('Категория не найдена');
      if (cat.type !== inp.type) throw new Error('Тип операции не совпадает с типом категории');
      const accountId = inp.account_id === t.account_id ? t.account_id : resolveMockAccount(db, inp.account_id ?? null).id;
      Object.assign(t, {
        type: inp.type,
        category_id: inp.category_id,
        account_id: accountId,
        amount_minor: amount,
        date: inp.date,
        note: inp.note.trim(),
        updated_at: nowIso(),
      });
      mockRecordHistory(db, t.id, 'updated', before);
      saveDb(db);
      return txDto(db, t);
    },

    delete_transaction: ({ id }) => {
      const removed = db.transactions.find((t) => t.id === id);
      if (removed) mockRecordHistory(db, Number(id), 'deleted', txDto(db, removed));
      const before = db.transactions.length;
      db.transactions = db.transactions.filter((t) => t.id !== id);
      saveDb(db);
      return db.transactions.length < before;
    },

    analytics_totals: ({ dateFrom, dateTo }) =>
      computeTotals(String(dateFrom), String(dateTo)),

    category_shares: ({ dateFrom, dateTo, txType }) => {
      const from = String(dateFrom);
      const to = String(dateTo);
      const type = (txType ?? 'expense') as TxType;
      const inRange = db.transactions.filter((t) => t.date >= from && t.date <= to && t.type === type);
      const total = inRange.reduce((s, t) => s + t.amount_minor, 0);
      const byCat = new Map<number, number>();
      inRange.forEach((t) => byCat.set(t.category_id, (byCat.get(t.category_id) ?? 0) + t.amount_minor));
      const shares: CategoryShare[] = [];
      byCat.forEach((amount, catId) => {
        const cat = db.categories.find((c) => c.id === catId)!;
        shares.push({
          category_id: catId,
          name: cat.name,
          icon: cat.icon,
          color: cat.color,
          amount_minor: amount,
          amount_rubles: rubles(amount),
          percent: total > 0 ? Math.round((amount / total) * 100) : 0,
        });
      });
      shares.sort((a, b) => b.amount_minor - a.amount_minor);
      return shares;
    },

    trend: ({ dateFrom, dateTo, grouping }) => {
      const from = String(dateFrom);
      const to = String(dateTo);
      const inRange = db.transactions.filter((t) => t.date >= from && t.date <= to);
      const buckets = new Map<string, { income: number; expense: number }>();
      inRange.forEach((t) => {
        let key = t.date;
        if (grouping === 'week') {
          // ISO-неделя: год недели и номер, как strftime('%G-W%V') в SQLite.
          const dt = new Date(`${t.date}T12:00:00`);
          const weekday = (dt.getDay() + 6) % 7; // понедельник = 0
          const thursday = new Date(dt);
          thursday.setDate(dt.getDate() - weekday + 3);
          const yearStart = new Date(thursday.getFullYear(), 0, 1);
          const week = Math.floor((thursday.getTime() - yearStart.getTime()) / 86_400_000 / 7) + 1;
          key = `${thursday.getFullYear()}-W${String(week).padStart(2, '0')}`;
        } else if (grouping === 'month') {
          key = t.date.slice(0, 7);
        }
        const bucket = buckets.get(key) ?? { income: 0, expense: 0 };
        if (t.type === 'income') bucket.income += t.amount_minor;
        else bucket.expense += t.amount_minor;
        buckets.set(key, bucket);
      });
      const points: TrendPoint[] = [];
      const append = (key: string) => {
        const bucket = buckets.get(key);
        points.push({ bucket: key, income_minor: bucket?.income ?? 0, expense_minor: bucket?.expense ?? 0 });
      };
      if (buckets.size > 0) {
        if (grouping === 'day') {
          for (let cursor = from; cursor <= to; cursor = shiftIsoDays(cursor, 1)) append(cursor);
        } else if (grouping === 'month') {
          const last = to.slice(0, 7);
          for (let cursor = from.slice(0, 7); cursor <= last; cursor = shiftMonth(cursor, 1)) append(cursor);
        } else {
          [...buckets.keys()].sort().forEach(append);
        }
      }
      return points;
    },

    period_comparison: ({ dateFrom, dateTo }) => {
      const from = String(dateFrom);
      const to = String(dateTo);
      const current = computeTotals(from, to);
      // Предыдущий период: для календарного месяца — предыдущий месяц,
      // иначе окно той же длины перед началом (как в монета-core).
      let prevFrom: string;
      let prevTo: string;
      const [fy, fm, fd] = from.split('-').map(Number);
      const [ty, tm, td] = to.split('-').map(Number);
      const isMonthAligned = fd === 1 && td === daysInMonth(ty!, tm!);
      if (isMonthAligned) {
        const total = fy! * 12 + (fm! - 1) - 1;
        const py = Math.floor(total / 12);
        const pm = ((total % 12) + 12) % 12 + 1;
        prevFrom = `${py}-${String(pm).padStart(2, '0')}-01`;
        prevTo = `${py}-${String(pm).padStart(2, '0')}-${daysInMonth(py, pm)}`;
      } else {
        const fromD = new Date(`${from}T12:00:00`);
        const toD = new Date(`${to}T12:00:00`);
        const length = Math.round((toD.getTime() - fromD.getTime()) / 86_400_000) + 1;
        const prevFromD = new Date(fromD.getTime() - length * 86_400_000);
        const prevToD = new Date(toD.getTime() - length * 86_400_000);
        prevFrom = prevFromD.toISOString().slice(0, 10);
        prevTo = prevToD.toISOString().slice(0, 10);
      }
      const previous = computeTotals(prevFrom, prevTo);
      const change = (old: number, cur: number): number | null =>
        old === 0 ? null : ((cur - old) / old) * 100;
      const result: PeriodComparison = {
        current_expense_minor: current.expense_minor,
        previous_expense_minor: previous.expense_minor,
        expense_change_percent: change(previous.expense_minor, current.expense_minor),
        current_income_minor: current.income_minor,
        previous_income_minor: previous.income_minor,
        income_change_percent: change(previous.income_minor, current.income_minor),
        previous_date_from: prevFrom,
        previous_date_to: prevTo,
      };
      return result;
    },

    budget_overview: ({ month }) => computeBudgetOverview(String(month)),

    set_budget_total_limit: ({ month, amountRubles }) => {
      const m = String(month);
      const text = String(amountRubles).trim();
      const value = text === '' || text === '0' ? 0 : minorFromRubles(text);
      db.budgets[m] = value;
      saveDb(db);
      return computeBudgetOverview(m);
    },

    category_budgets: ({ month }) => computeCategoryBudgets(String(month)),

    set_category_budget_limit: ({ month, categoryId, amountRubles }) => {
      const m = String(month);
      const text = String(amountRubles).trim();
      const value = text === '' || text === '0' ? 0 : minorFromRubles(text);
      const key = `${categoryId}|${m}`;
      if (value === 0) delete db.categoryBudgets[key];
      else db.categoryBudgets[key] = value;
      saveDb(db);
      return computeCategoryBudgets(m);
    },

    // ---------- Повторяющиеся операции (мок) ----------

    list_recurring: () => db.recurring.map((r) => recurringDto(db, r)),

    create_recurring: ({ input }) => {
      const inp = input as {
        type: TxType; category_id: number; amount_rubles: string;
        note: string; frequency: Frequency; start_date: string; account_id?: number | null;
      };
      const amount = minorFromRubles(inp.amount_rubles);
      const cat = db.categories.find((c) => c.id === inp.category_id);
      if (!cat) throw new Error('Категория не найдена');
      if (cat.type !== inp.type) throw new Error('Тип операции не совпадает с типом категории');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(inp.start_date)) throw new Error('Некорректная дата');
      const account = resolveMockAccount(db, inp.account_id ?? null);
      const created: MockRecurring = {
        id: ++db.nextId,
        type: inp.type,
        category_id: inp.category_id,
        account_id: account.id,
        amount_minor: amount,
        note: inp.note.trim(),
        frequency: inp.frequency,
        start_date: inp.start_date,
        next_date: inp.start_date,
        is_active: true,
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      db.recurring.push(created);
      saveDb(db);
      return recurringDto(db, created);
    },

    update_recurring: ({ id, input }) => {
      const rule = db.recurring.find((r) => r.id === id);
      if (!rule) throw new Error('Правило не найдено');
      const inp = input as {
        type: TxType; category_id: number; amount_rubles: string;
        note: string; frequency: Frequency; start_date: string; account_id?: number | null;
      };
      const cat = db.categories.find((c) => c.id === inp.category_id);
      if (!cat) throw new Error('Категория не найдена');
      if (cat.type !== inp.type) throw new Error('Тип операции не совпадает с типом категории');
      const account = resolveMockAccount(db, inp.account_id ?? null);
      // Д-1: дата следующего списания не откатывается к дате начала.
      // При смене частоты считаем вперёд от текущего расписания.
      let nextDate = rule.next_date;
      if (rule.frequency !== inp.frequency) {
        const today = todayIso();
        const anchor = Number(inp.start_date.slice(8, 10));
        if (nextDate < inp.start_date) nextDate = inp.start_date;
        while (nextDate <= today) {
          nextDate = advanceMockDate(nextDate, inp.frequency, anchor);
        }
      }
      Object.assign(rule, {
        type: inp.type,
        category_id: inp.category_id,
        account_id: account.id,
        amount_minor: minorFromRubles(inp.amount_rubles),
        note: inp.note.trim(),
        frequency: inp.frequency,
        start_date: inp.start_date,
        next_date: nextDate,
        updated_at: nowIso(),
      });
      saveDb(db);
      return recurringDto(db, rule);
    },

    set_recurring_active: ({ id, active }) => {
      const rule = db.recurring.find((r) => r.id === id);
      if (!rule) throw new Error('Правило не найдено');
      rule.is_active = Boolean(active);
      if (active) {
        // Пропуск пропущенных дат: следующее списание в будущем.
        const today = todayIso();
        const anchor = Number(rule.start_date.slice(8, 10));
        while (rule.next_date <= today) {
          rule.next_date = advanceMockDate(rule.next_date, rule.frequency, anchor);
        }
      }
      rule.updated_at = nowIso();
      saveDb(db);
      return recurringDto(db, rule);
    },

    delete_recurring: ({ id }) => {
      const before = db.recurring.length;
      db.recurring = db.recurring.filter((r) => r.id !== id);
      saveDb(db);
      return db.recurring.length < before;
    },

    apply_recurring_now: () => {
      const today = todayIso();
      let created = 0;
      for (const rule of db.recurring) {
        if (!rule.is_active) continue;
        const account = resolveMockAccount(db, rule.account_id);
        const anchor = Number(rule.start_date.slice(8, 10));
        while (rule.next_date <= today) {
          db.transactions.push({
            id: ++db.nextId,
            type: rule.type,
            category_id: rule.category_id,
            account_id: account.id,
            amount_minor: rule.amount_minor,
            date: rule.next_date,
            note: rule.note,
            created_at: nowIso(),
            updated_at: nowIso(),
          });
          created += 1;
          rule.next_date = advanceMockDate(rule.next_date, rule.frequency, anchor);
        }
      }
      saveDb(db);
      return created;
    },

    // ---------- Шаблоны, правила, история изменений (мок, схема v7) ----------

    list_templates: () => db.templates.map((t) => templateDto(db, t)),

    create_template: ({ input }) => {
      const inp = input as TemplateInput;
      const cat = db.categories.find((c) => c.id === inp.category_id);
      if (!cat) throw new Error('Категория не найдена');
      if (cat.type !== inp.type) throw new Error('Тип шаблона не совпадает с типом категории');
      const name = (inp.name ?? '').trim();
      if (!name || name.length > 60) throw new Error('Имя шаблона — от 1 до 60 символов');
      const account = resolveMockAccount(db, inp.account_id ?? null);
      const amount =
        inp.amount_rubles && inp.amount_rubles.trim() !== ''
          ? minorFromRubles(inp.amount_rubles)
          : null;
      const created: MockTemplate = {
        id: ++db.nextId,
        name,
        type: inp.type,
        category_id: inp.category_id,
        account_id: account.id,
        amount_minor: amount,
        note: (inp.note ?? '').trim(),
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      db.templates.push(created);
      saveDb(db);
      return templateDto(db, created);
    },

    update_template: ({ id, input }) => {
      const t = db.templates.find((x) => x.id === id);
      if (!t) throw new Error('Шаблон не найден');
      const inp = input as TemplateInput;
      const cat = db.categories.find((c) => c.id === inp.category_id);
      if (!cat) throw new Error('Категория не найдена');
      if (cat.type !== inp.type) throw new Error('Тип шаблона не совпадает с типом категории');
      const account = resolveMockAccount(db, inp.account_id ?? null);
      t.name = (inp.name ?? '').trim();
      t.type = inp.type;
      t.category_id = inp.category_id;
      t.account_id = account.id;
      t.amount_minor = inp.amount_rubles && inp.amount_rubles.trim() !== '' ? minorFromRubles(inp.amount_rubles) : null;
      t.note = (inp.note ?? '').trim();
      t.updated_at = nowIso();
      saveDb(db);
      return templateDto(db, t);
    },

    delete_template: ({ id }) => {
      const before = db.templates.length;
      db.templates = db.templates.filter((t) => t.id !== id);
      saveDb(db);
      return db.templates.length < before;
    },

    apply_template: ({ input }) => {
      const inp = input as ApplyTemplateInput;
      const t = db.templates.find((x) => x.id === inp.template_id);
      if (!t) throw new Error('Шаблон не найден');
      const amountMinor = inp.amount_rubles && inp.amount_rubles.trim() !== ''
        ? minorFromRubles(inp.amount_rubles)
        : t.amount_minor;
      if (amountMinor == null) {
        throw new Error('У шаблона нет фиксированной суммы — укажите сумму при применении');
      }
      const account = resolveMockAccount(db, t.account_id);
      const created: MockTransaction = {
        id: ++db.nextId,
        type: t.type,
        category_id: t.category_id,
        account_id: account.id,
        amount_minor: amountMinor,
        date: inp.date || todayIso(),
        note: t.note,
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      db.transactions.push(created);
      mockRecordHistory(db, created.id, 'created', txDto(db, created));
      saveDb(db);
      return txDto(db, created);
    },

    list_categorization_rules: () => db.rules.map((r) => ruleDto(db, r)),

    create_categorization_rule: ({ input }) => {
      const inp = input as RuleInput;
      if (inp.match_kind !== 'note' && inp.match_kind !== 'account') {
        throw new Error('Правило сопоставляется по комментариям или по счёту');
      }
      if (inp.match_kind === 'account' && inp.account_id == null) {
        throw new Error('Для правила по счёту выберите счёт');
      }
      const pattern = (inp.pattern ?? '').trim();
      if (inp.match_kind === 'note' && (!pattern || pattern.length > 60)) {
        throw new Error('Подстрока комментария — от 1 до 60 символов');
      }
      const cat = db.categories.find((c) => c.id === inp.category_id);
      if (!cat) throw new Error('Категория не найдена');
      const account = inp.account_id != null ? resolveMockAccount(db, inp.account_id) : null;
      const created: MockRule = {
        id: ++db.nextId,
        match_kind: inp.match_kind,
        pattern,
        account_id: account?.id ?? null,
        category_id: inp.category_id,
        priority: inp.priority ?? 0,
        is_active: true,
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      db.rules.push(created);
      saveDb(db);
      return ruleDto(db, created);
    },

    update_categorization_rule: ({ id, input }) => {
      const r = db.rules.find((x) => x.id === id);
      if (!r) throw new Error('Правило не найдено');
      const inp = input as RuleInput;
      const cat = db.categories.find((c) => c.id === inp.category_id);
      if (!cat) throw new Error('Категория не найдена');
      r.match_kind = inp.match_kind;
      r.pattern = (inp.pattern ?? '').trim();
      r.account_id = inp.account_id ?? null;
      r.category_id = inp.category_id;
      r.priority = inp.priority ?? 0;
      r.updated_at = nowIso();
      saveDb(db);
      return ruleDto(db, r);
    },

    set_categorization_rule_active: ({ id, active }) => {
      const r = db.rules.find((x) => x.id === id);
      if (!r) throw new Error('Правило не найдено');
      r.is_active = Boolean(active);
      r.updated_at = nowIso();
      saveDb(db);
      return ruleDto(db, r);
    },

    delete_categorization_rule: ({ id }) => {
      const before = db.rules.length;
      db.rules = db.rules.filter((r) => r.id !== id);
      saveDb(db);
      return db.rules.length < before;
    },

    transaction_history: ({ transactionId }) => {
      const id = Number(transactionId);
      return db.txHistory
        .filter((h) => h.transaction_id === id)
        .sort((a, b) => b.id - a.id)
        .slice(0, 50)
        .map((h) => ({ ...h }));
    },

    // ---------- Запланированные операции и календарь (мок) ----------

    list_planned: () => db.planned.map((p) => plannedDto(db, p)),

    create_planned: ({ input }) => {
      const inp = input as PlannedInput;
      const amount = minorFromRubles(inp.amount_rubles);
      if (amount <= 0) throw new Error('Сумма должна быть больше нуля');
      const cat = db.categories.find((c) => c.id === inp.category_id);
      if (!cat) throw new Error('Категория не найдена');
      if (cat.type !== inp.type) throw new Error('Тип операции не совпадает с типом категории');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(inp.due_date)) throw new Error('Некорректная дата');
      const account = resolveMockAccount(db, inp.account_id ?? null);
      const created: MockPlanned = {
        id: ++db.nextId,
        type: inp.type,
        title: (inp.title ?? '').trim(),
        category_id: inp.category_id,
        account_id: account.id,
        amount_minor: amount,
        due_date: inp.due_date,
        note: (inp.note ?? '').trim(),
        status: 'planned',
        transaction_id: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      db.planned.push(created);
      saveDb(db);
      return plannedDto(db, created);
    },

    update_planned: ({ id, input }) => {
      const planned = db.planned.find((p) => p.id === id);
      if (!planned) throw new Error('Запланированная операция не найдена');
      if (planned.status !== 'planned') throw new Error('Выполненную или отменённую запись нельзя изменить');
      const inp = input as PlannedInput;
      const amount = minorFromRubles(inp.amount_rubles);
      const cat = db.categories.find((c) => c.id === inp.category_id);
      if (!cat) throw new Error('Категория не найдена');
      if (cat.type !== inp.type) throw new Error('Тип операции не совпадает с типом категории');
      const account = resolveMockAccount(db, inp.account_id ?? null);
      planned.type = inp.type;
      planned.title = (inp.title ?? '').trim();
      planned.category_id = inp.category_id;
      planned.account_id = account.id;
      planned.amount_minor = amount;
      planned.due_date = inp.due_date;
      planned.note = (inp.note ?? '').trim();
      planned.transaction_id = null;
      planned.updated_at = nowIso();
      saveDb(db);
      return plannedDto(db, planned);
    },

    delete_planned: ({ id }) => {
      const planned = db.planned.find((p) => p.id === id);
      if (!planned) return false;
      if (planned.status === 'done') {
        throw new Error('Выполненная запись удаляется вместе со своей операцией в истории операций');
      }
      db.planned = db.planned.filter((p) => p.id !== id);
      saveDb(db);
      return true;
    },

    set_planned_status: ({ id, status }) => {
      const planned = db.planned.find((p) => p.id === id);
      if (!planned) throw new Error('Запланированная операция не найдена');
      if (status !== 'planned' && status !== 'cancelled') {
        throw new Error('Доступны только статусы «ожидается» и «отменено»');
      }
      if (planned.status === 'done') throw new Error('Выполненную запись нельзя отменить');
      planned.status = status;
      planned.updated_at = nowIso();
      saveDb(db);
      return plannedDto(db, planned);
    },

    confirm_planned: ({ id }) => {
      const today = todayIso();
      const planned = db.planned.find((p) => p.id === id);
      if (!planned) throw new Error('Запланированная операция не найдена');
      if (planned.status !== 'planned') {
        throw new Error('Подтвердить можно только запись со статусом «ожидается»');
      }
      const account = resolveMockAccount(db, planned.account_id);
      const note = planned.note
        ? planned.title
          ? `${planned.title} — ${planned.note}`
          : planned.note
        : planned.title;
      const tx: MockTransaction = {
        id: ++db.nextId,
        type: planned.type,
        category_id: planned.category_id,
        account_id: account.id,
        amount_minor: planned.amount_minor,
        date: today,
        note,
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      db.transactions.push(tx);
      planned.status = 'done';
      planned.transaction_id = tx.id;
      planned.updated_at = nowIso();
      saveDb(db);
      return plannedDto(db, planned);
    },

    calendar_range: ({ dateFrom, dateTo }) => {
      const today = todayIso();
      return mockCalendar(db, String(dateFrom), String(dateTo), today);
    },

    forecast_days: ({ days }) => {
      const today = todayIso();
      return mockForecast(db, today, Number(days ?? 30));
    },

    // ---------- Сценарии (мок): те же формулы, что scenarios.rs ----------

    scenario_savings: ({ input }) => {
      const inp = input as SavingsScenarioInput;
      const goal = minorFromRubles(inp.goal_amount_rubles);
      const initial = minorFromRubles(inp.initial_amount_rubles);
      const monthly = minorFromRubles(inp.monthly_deposit_rubles);
      if (goal <= 0) throw new Error('Цель должна быть больше нуля');
      if (initial >= goal) throw new Error('Начальная сумма уже не меньше цели: сценарий не нужен');
      const months = monthly > 0 ? Math.ceil((goal - initial) / monthly) : 0;
      const today = todayIso();
      const reach = shiftIsoMock(today, months * 30);
      let required: number | null = null;
      let shortBy: number | null = null;
      if (inp.deadline) {
        const daysLeft = Math.max(0, daysBetweenIso(today, inp.deadline));
        const monthsLeft = Math.max(1, Math.ceil(daysLeft / 30));
        required = Math.ceil((goal - initial) / monthsLeft);
        shortBy = Math.max(0, goal - (initial + monthly * monthsLeft));
      }
      const result: SavingsScenarioResult = {
        goal_minor: goal,
        initial_minor: initial,
        monthly_minor: monthly,
        months_needed: months,
        reach_date: reach,
        required_monthly_minor: required,
        short_by_minor: shortBy,
      };
      return result;
    },

    scenario_early_repayment: ({ input }) => {
      const inp = input as EarlyRepaymentInput;
      const extra = minorFromRubles(inp.extra_payment_rubles);
      const debt = db.debts.find((d) => d.id === inp.debt_id);
      if (!debt) throw new Error('Запись не найдена');
      if (debt.kind !== 'bank_credit' && debt.kind !== 'personal_debt') {
        throw new Error('Досрочное погашение моделируется для кредита или личного долга');
      }
      if (debt.status !== 'active') throw new Error('Запись уже завершена или в архиве');
      const remaining = debtRemaining(db, debt);
      if (remaining <= 0) throw new Error('Долг уже погашен');
      const payment = debt.payment_minor ?? Math.floor(remaining / 12);
      const today = todayIso();
      const baseline = simulateRepaymentMock(remaining, debt.annual_rate_bp, payment, today);
      const withExtra = simulateRepaymentMock(remaining, debt.annual_rate_bp, payment + extra, today);
      const failed = baseline.months < 0 || withExtra.months < 0;
      const result: EarlyRepaymentResult = {
        debt_name: debt.name,
        remaining_minor: remaining,
        annual_rate_percent: debt.annual_rate_bp / 100,
        payment_minor: payment,
        extra_minor: extra,
        baseline,
        with_extra: withExtra,
        interest_saved_minor: failed ? 0 : baseline.total_interest_minor - withExtra.total_interest_minor,
        months_saved: failed ? 0 : baseline.months - withExtra.months,
        warning: baseline.months < 0
          ? 'Обязательного платежа не хватает даже на проценты: долг не погасится. Увеличьте платёж в карточке записи.'
          : null,
      };
      return result;
    },

    scenario_purchase: ({ input }) => {
      const inp = input as PurchaseScenarioInput;
      const price = minorFromRubles(inp.price_rubles);
      const target = minorFromRubles(inp.target_savings_rubles);
      const monthly = minorFromRubles(inp.monthly_deposit_rubles);
      if (price <= 0) throw new Error('Стоимость должна быть больше нуля');
      const today = todayIso();
      if (inp.date <= today) throw new Error('Дата покупки должна быть в будущем');
      const monthsLeft = Math.max(1, Math.ceil(daysBetweenIso(today, inp.date) / 30));
      const saved = monthly * monthsLeft;
      const actual = averageMonthlySavingsMock(db);
      const result: PurchaseScenarioResult = {
        price_minor: price,
        target_minor: target,
        monthly_minor: monthly,
        purchase_date: inp.date,
        months_left: monthsLeft,
        saved_by_date_minor: saved,
        short_by_minor: Math.max(0, target - saved),
        required_monthly_minor: Math.ceil(target / monthsLeft),
        actual_monthly_savings_minor: actual,
        feasible: target - saved <= 0,
      };
      return result;
    },

    scenario_expense_change: ({ input }) => {
      const inp = input as ExpenseChangeInput;
      if (inp.change_percent === 0 || inp.change_percent < -100 || inp.change_percent > 500) {
        throw new Error('Изменение задаётся в процентах от −100 до 500 и не равно нулю');
      }
      if (inp.months < 1 || inp.months > 24) throw new Error('Горизонт оценки — от 1 до 24 месяцев');
      const cat = db.categories.find((c) => c.id === inp.category_id);
      if (!cat) throw new Error('Категория не найдена');
      const today = todayIso();
      const thisMonth = today.slice(0, 7);
      const prevTotal = Number(thisMonth.slice(0, 4)) * 12 + Number(thisMonth.slice(5, 7)) - 1;
      let sum = 0;
      for (let back = 1; back <= 3; back += 1) {
        const total = prevTotal - back;
        const year = Math.floor(total / 12);
        const month = ((total % 12) + 12) % 12 + 1;
        const from = `${year}-${String(month).padStart(2, '0')}-01`;
        const to = `${year}-${String(month).padStart(2, '0')}-${daysInMonth(year, month)}`;
        const inPeriod = db.transactions.filter(
          (t) => t.type === 'expense' && t.category_id === cat.id && t.date >= from && t.date <= to,
        );
        sum += inPeriod.reduce((s, t) => s + t.amount_minor, 0);
      }
      const avg = Math.floor(sum / 3);
      const delta = Math.floor((avg * inp.change_percent) / 100);
      const result: ExpenseChangeResult = {
        category_name: cat.name,
        icon: cat.icon,
        color: cat.color,
        category_avg_monthly_minor: avg,
        new_monthly_minor: avg + delta,
        monthly_delta_minor: delta,
        total_delta_minor: delta * inp.months,
      };
      return result;
    },

    // ---------- Анализ привычек (мок): та же логика, что habits.rs ----------

    habits_report: () => mockHabitsReport(db),

    // ---------- Цели накоплений (мок) ----------

    list_goals: () => db.goals.map(goalDto),

    create_goal: ({ input }) => {
      const inp = input as {
        name: string; target_rubles: string; deadline: string | null;
        note: string; icon: string; color: string;
      };
      const name = inp.name.trim();
      if (!name) throw new Error('Введите название цели');
      const target = minorFromRubles(inp.target_rubles);
      const created: MockGoal = {
        id: ++db.nextId,
        name,
        target_minor: target,
        saved_minor: 0,
        deadline: inp.deadline || null,
        note: inp.note ?? '',
        icon: inp.icon,
        color: inp.color,
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      db.goals.push(created);
      saveDb(db);
      return goalDto(created);
    },

    update_goal: ({ id, input }) => {
      const goal = db.goals.find((g) => g.id === id);
      if (!goal) throw new Error('Цель не найдена');
      const inp = input as {
        name: string; target_rubles: string; deadline: string | null;
        note: string; icon: string; color: string;
      };
      goal.name = inp.name.trim();
      goal.target_minor = minorFromRubles(inp.target_rubles);
      goal.deadline = inp.deadline || null;
      goal.note = inp.note ?? '';
      goal.icon = inp.icon;
      goal.color = inp.color;
      goal.updated_at = nowIso();
      saveDb(db);
      return goalDto(goal);
    },

    delete_goal: ({ id }) => {
      const before = db.goals.length;
      db.goals = db.goals.filter((g) => g.id !== id);
      saveDb(db);
      return db.goals.length < before;
    },

    deposit_goal: ({ id, amountRubles }) => {
      const goal = db.goals.find((g) => g.id === id);
      if (!goal) throw new Error('Цель не найдена');
      goal.saved_minor += minorFromRubles(String(amountRubles));
      goal.updated_at = nowIso();
      saveDb(db);
      return goalDto(goal);
    },

    withdraw_goal: ({ id, amountRubles }) => {
      const goal = db.goals.find((g) => g.id === id);
      if (!goal) throw new Error('Цель не найдена');
      const amount = minorFromRubles(String(amountRubles));
      if (amount > goal.saved_minor) {
        throw new Error(`Нельзя снять больше накопленного: в цели ${(goal.saved_minor / 100).toFixed(2)} ₽`);
      }
      goal.saved_minor -= amount;
      goal.updated_at = nowIso();
      saveDb(db);
      return goalDto(goal);
    },

    // ---------- Автокатегории (мок, П-18) ----------

    suggest_category: ({ txType, note, accountId }) => {
      const type = String(txType) as TxType;
      // Сначала правила пользователя (схема v7): приоритет выше истории.
      for (const rule of db.rules) {
        if (!rule.is_active) continue;
        const cat = db.categories.find((c) => c.id === rule.category_id);
        if (!cat || cat.type !== type) continue;
        if (rule.match_kind === 'note') {
          const pattern = rule.pattern.trim().toLowerCase();
          const needle0 = String(note ?? '').trim().toLowerCase();
          if (pattern && needle0 && needle0.includes(pattern)) {
            return {
              category_id: cat.id,
              category_name: cat.name,
              icon: cat.icon,
              color: cat.color,
              matches: 1,
              source: 'rule',
            };
          }
        }
        if (rule.match_kind === 'account' && rule.account_id != null && rule.account_id === Number(accountId)) {
          return {
            category_id: cat.id,
            category_name: cat.name,
            icon: cat.icon,
            color: cat.color,
            matches: 1,
            source: 'rule',
          };
        }
      }
      const needle = String(note ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
      if (!needle) return null;
      const counts = new Map<number, number>();
      for (const t of db.transactions) {
        if (t.type !== type) continue;
        const normalized = t.note.trim().toLowerCase().replace(/\s+/g, ' ');
        if (normalized === needle) counts.set(t.category_id, (counts.get(t.category_id) ?? 0) + 1);
      }
      if (counts.size === 0) return null;
      const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
      if (ranked.length > 1 && ranked[0]![1] === ranked[1]![1]) return null;
      const [categoryId, matches] = ranked[0]!;
      const cat = db.categories.find((c) => c.id === categoryId);
      if (!cat || cat.is_hidden) return null;
      return {
        category_id: cat.id,
        category_name: cat.name,
        icon: cat.icon,
        color: cat.color,
        matches,
        source: 'history',
      };
    },

    // ---------- Долги, займы и вклады: активные записи и архив (мок) ----------

    list_debts: () =>
      db.debts
        .slice()
        .sort((a, b) => {
          const activeA = a.status === 'active' ? 0 : 1;
          const activeB = b.status === 'active' ? 0 : 1;
          if (activeA !== activeB) return activeA - activeB;
          if (activeA === 0) return a.id - b.id;
          const dateA = a.closed_at ?? a.archived_at ?? a.updated_at;
          const dateB = b.closed_at ?? b.archived_at ?? b.updated_at;
          return dateB.localeCompare(dateA) || b.id - a.id;
        })
        .map((d) => debtDto(db, d)),

    create_debt: ({ input }) => {
      const inp = input as DebtInput;
      if (!['bank_credit', 'personal_debt', 'receivable', 'deposit'].includes(inp.kind)) {
        throw new Error('Неизвестный тип записи');
      }
      const name = inp.name.trim();
      if (!name) throw new Error('Введите название');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(inp.start_date)) throw new Error('Некорректная дата');
      const rate = parseMockRate(inp.annual_rate_percent);
      const principal = minorFromRubles(inp.principal_rubles);
      let account: number | null = null;
      if (inp.account_id != null) account = resolveMockAccount(db, inp.account_id).id;
      const isDeposit = inp.kind === 'deposit';
      const created: MockDebt = {
        id: ++db.nextId,
        kind: inp.kind,
        name,
        person: (inp.person ?? '').trim(),
        principal_minor: principal,
        annual_rate_bp: rate,
        start_date: inp.start_date,
        payment_day: isDeposit ? null : (inp.payment_day ?? null),
        payment_minor: !isDeposit && inp.payment_rubles ? minorFromRubles(inp.payment_rubles) : null,
        note: inp.note.trim(),
        icon: inp.icon || (isDeposit ? 'piggy-bank' : inp.kind === 'receivable' ? 'handshake' : 'landmark'),
        color: inp.color || (isDeposit ? 'green' : inp.kind === 'receivable' ? 'blue' : 'red'),
        status: 'active',
        is_closed: false,
        closed_at: null,
        archived_at: null,
        account_id: account,
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      db.debts.push(created);
      // Стартовое движение: получение кредита/денег в долг — приход,
      // выдача займа и открытие вклада — расход баланса (не аналитики).
      const delta = inp.kind === 'deposit' || inp.kind === 'receivable' ? -principal : principal;
      db.debtPayments.push({
        id: ++db.nextId,
        debt_id: created.id,
        payment_date: inp.start_date,
        payment_type: isDeposit ? 'topup' : 'disbursement',
        principal_part_minor: principal,
        interest_part_minor: 0,
        withdrawal_part_minor: 0,
        account_id: account,
        account_delta_minor: account != null ? delta : 0,
        transaction_id: null,
        note: '',
        created_at: nowIso(),
      });
      saveDb(db);
      return debtDto(db, created);
    },

    update_debt: ({ id, input }) => {
      const debt = db.debts.find((d) => d.id === id);
      if (!debt) throw new Error('Запись не найдена');
      const inp = input as DebtInput;
      const rate = parseMockRate(inp.annual_rate_percent);
      const isDeposit = inp.kind === 'deposit';
      const openingId = db.debtPayments
        .filter((p) => p.debt_id === id && p.payment_type === (debt.kind === 'deposit' ? 'topup' : 'disbursement'))
        .sort((a, b) => a.payment_date.localeCompare(b.payment_date) || a.id - b.id)[0]?.id;
      if (inp.kind !== debt.kind && openingId != null) {
        const history = db.debtPayments.filter((p) => p.debt_id === id && p.id !== openingId).length;
        if (history > 0) throw new Error('Нельзя менять тип записи с историей платежей');
      }
      const principal = minorFromRubles(inp.principal_rubles);
      Object.assign(debt, {
        kind: inp.kind,
        name: inp.name.trim(),
        person: (inp.person ?? '').trim(),
        principal_minor: principal,
        annual_rate_bp: rate,
        start_date: inp.start_date,
        payment_day: isDeposit ? null : (inp.payment_day ?? null),
        payment_minor: !isDeposit && inp.payment_rubles ? minorFromRubles(inp.payment_rubles) : null,
        note: inp.note.trim(),
        icon: inp.icon || debt.icon,
        color: inp.color || debt.color,
        account_id: inp.account_id != null ? resolveMockAccount(db, inp.account_id).id : null,
        updated_at: nowIso(),
      });
      // Стартовая строка хранит первоначальную сумму — синхронизируем.
      if (openingId != null) {
        const opening = db.debtPayments.find((p) => p.id === openingId)!;
        opening.principal_part_minor = principal;
        opening.account_id = debt.account_id;
        opening.account_delta_minor = debt.account_id == null
          ? 0
          : debt.kind === 'deposit' || debt.kind === 'receivable'
            ? -principal
            : principal;
      }
      saveDb(db);
      return debtDto(db, debt);
    },

    delete_debt: ({ id }) => {
      const before = db.debts.length;
      // Связанные операции процентов удаляются вместе с записью.
      const txIds = db.debtPayments
        .filter((p) => p.debt_id === id && p.transaction_id != null)
        .map((p) => p.transaction_id!);
      db.transactions = db.transactions.filter((t) => !txIds.includes(t.id));
      db.debts = db.debts.filter((d) => d.id !== id);
      db.debtPayments = db.debtPayments.filter((p) => p.debt_id !== id);
      saveDb(db);
      return db.debts.length < before;
    },

    set_debt_completed: ({ id, closedDate }) => {
      const debt = db.debts.find((d) => d.id === id);
      if (!debt) throw new Error('Запись не найдена');
      if (debt.status === 'archived') throw new Error('Запись в архиве: сначала восстановите её');
      debt.status = 'completed';
      debt.closed_at = typeof closedDate === 'string' && closedDate ? closedDate : todayIsoMock();
      debt.is_closed = true;
      debt.updated_at = nowIso();
      saveDb(db);
      return debtDto(db, debt);
    },

    set_debt_archived: ({ id, archivedDate }) => {
      const debt = db.debts.find((d) => d.id === id);
      if (!debt) throw new Error('Запись не найдена');
      if (debt.status === 'archived') throw new Error('Запись уже в архиве');
      debt.status = 'archived';
      debt.archived_at = typeof archivedDate === 'string' && archivedDate ? archivedDate : todayIsoMock();
      debt.is_closed = true;
      debt.updated_at = nowIso();
      saveDb(db);
      return debtDto(db, debt);
    },

    reopen_debt: ({ id }) => {
      const debt = db.debts.find((d) => d.id === id);
      if (!debt) throw new Error('Запись не найдена');
      if (debt.status === 'active') throw new Error('Запись уже в работе');
      const sums = debtSums(db, debt);
      const remaining = debt.kind === 'deposit'
        ? Math.max(0, sums.topups + sums.paidInterest - sums.withdrawn)
        : Math.max(0, debt.principal_minor - sums.paidPrincipal);
      // Завершённая всегда возвращается в работу; из архива запись
      // с нулевым остатком становится завершённой, с остатком — активной.
      debt.status = debt.status === 'completed' || remaining > 0 ? 'active' : 'completed';
      if (debt.status === 'active') debt.closed_at = null;
      debt.archived_at = null;
      debt.is_closed = debt.status !== 'active';
      debt.updated_at = nowIso();
      saveDb(db);
      return debtDto(db, debt);
    },

    add_debt_payment: ({ debtId, input }) => {
      const debt = db.debts.find((d) => d.id === debtId);
      if (!debt) throw new Error('Запись не найдена');
      if (debt.status !== 'active') {
        throw new Error('Запись завершена или в архиве: сначала верните её в работу');
      }
      const inp = input as DebtPaymentInput;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(inp.payment_date)) throw new Error('Некорректная дата');
      if (inp.payment_date < debt.start_date) {
        throw new Error('Дата движения не может быть раньше даты открытия записи');
      }
      const sums = debtSums(db, debt);
      const remaining = debt.kind === 'deposit'
        ? Math.max(0, sums.topups + sums.paidInterest - sums.withdrawn)
        : Math.max(0, debt.principal_minor - sums.paidPrincipal);
      const principal = inp.principal_rubles?.trim() && inp.principal_rubles.trim() !== '0'
        ? minorFromRubles(inp.principal_rubles)
        : 0;
      const interest = inp.interest_rubles?.trim() && Number(inp.interest_rubles.replace(',', '.')) !== 0
        ? minorFromRubles(inp.interest_rubles)
        : 0;
      const withdrawal = inp.withdrawal_rubles?.trim() && inp.withdrawal_rubles.trim() !== '0'
        ? minorFromRubles(inp.withdrawal_rubles)
        : 0;

      let paymentType: MockDebtPayment['payment_type'];
      let delta = 0;
      if (debt.kind === 'deposit') {
        const filled = [principal > 0, withdrawal > 0, interest > 0].filter(Boolean).length;
        if (filled !== 1) throw new Error('Укажите одно движение: пополнение, снятие или проценты');
        if (withdrawal > 0) {
          if (withdrawal > remaining) {
            throw new Error(`Снятие больше суммы вклада (${(remaining / 100).toFixed(2)} ₽)`);
          }
          paymentType = 'withdrawal';
        } else if (principal > 0) {
          paymentType = 'topup';
        } else {
          paymentType = 'interest';
        }
      } else if (principal === 0 && interest === 0) {
        throw new Error('Укажите сумму платежа');
      } else if (principal > remaining) {
        throw new Error(`Платёж в тело долга больше остатка (${(remaining / 100).toFixed(2)} ₽)`);
      } else {
        paymentType = 'payment';
      }

      // Счёт движения: из ввода или из записи.
      let accountId: number | null = null;
      if (inp.account_id != null || debt.account_id != null) {
        accountId = resolveMockAccount(db, inp.account_id ?? debt.account_id).id;
      }
      if (accountId != null) {
        delta = matchDebtDelta(debt.kind, paymentType, principal, withdrawal);
      }

      // Проценты по кредиту и личному долгу — расход, по займу — доход.
      let transactionId: number | null = null;
      if (interest > 0 && accountId != null && debt.kind !== 'deposit') {
        const isOwnInterest = debt.kind === 'bank_credit' || debt.kind === 'personal_debt';
        const txType = isOwnInterest ? 'expense' : 'income';
        const categoryName = isOwnInterest
          ? 'Проценты по кредитам'
          : 'Проценты по вкладам и займам';
        const categoryId = ensureMockCategory(db, categoryName, txType);
        const tx: MockTransaction = {
          id: ++db.nextId,
          type: txType,
          category_id: categoryId,
          account_id: accountId,
          amount_minor: interest,
          date: inp.payment_date,
          note: `Проценты по «${debt.name}»`,
          created_at: nowIso(),
          updated_at: nowIso(),
        };
        db.transactions.push(tx);
        transactionId = tx.id;
      }

      db.debtPayments.push({
        id: ++db.nextId,
        debt_id: debt.id,
        payment_date: inp.payment_date,
        payment_type: paymentType,
        principal_part_minor: principal,
        interest_part_minor: interest,
        withdrawal_part_minor: paymentType === 'withdrawal' ? withdrawal : 0,
        account_id: accountId,
        account_delta_minor: delta,
        transaction_id: transactionId,
        note: (inp.note ?? '').trim(),
        created_at: nowIso(),
      });

      // Полное погашение/снятие — запись завершается автоматически.
      const after = debt.kind === 'deposit'
        ? Math.max(0, sums.topups + (paymentType === 'topup' ? principal : 0) + interest
            - sums.withdrawn - (paymentType === 'withdrawal' ? withdrawal : 0))
        : Math.max(0, debt.principal_minor - sums.paidPrincipal - principal);
      if (after === 0) {
        debt.status = 'completed';
        debt.closed_at = inp.payment_date;
        debt.is_closed = true;
      }
      debt.updated_at = nowIso();
      saveDb(db);
      return debtDto(db, debt);
    },

    list_debt_payments: ({ debtId }) => {
      const debt = db.debts.find((d) => d.id === debtId);
      if (!debt) throw new Error('Запись не найдена');
      const rows = db.debtPayments
        .filter((p) => p.debt_id === debtId)
        .slice()
        .sort((a, b) => a.payment_date.localeCompare(b.payment_date) || a.id - b.id);
      // Бегущий остаток: долг уменьшается платежами, вклад меняется движениями.
      let remaining = debt.kind === 'deposit' ? 0 : debt.principal_minor;
      const enriched = rows.map((p) => {
        const dto = { ...p, total_minor: 0, remaining_after_minor: 0 };
        if (p.payment_type === 'payment') {
          remaining = Math.max(0, remaining - p.principal_part_minor);
          dto.total_minor = p.principal_part_minor + p.interest_part_minor;
        } else if (p.payment_type === 'topup') {
          remaining += p.principal_part_minor;
          dto.total_minor = p.principal_part_minor;
        } else if (p.payment_type === 'withdrawal') {
          remaining = Math.max(0, remaining - p.withdrawal_part_minor);
          dto.total_minor = p.withdrawal_part_minor;
        } else if (p.payment_type === 'interest') {
          remaining += p.interest_part_minor;
          dto.total_minor = p.interest_part_minor;
        } else {
          dto.total_minor = p.principal_part_minor;
        }
        dto.remaining_after_minor = remaining;
        return dto;
      });
      return enriched.reverse();
    },

    delete_debt_payment: ({ paymentId }) => {
      const payment = db.debtPayments.find((p) => p.id === paymentId);
      if (!payment) throw new Error('Движение не найдено');
      const debt = db.debts.find((d) => d.id === payment.debt_id)!;
      if (payment.payment_type === 'disbursement') {
        throw new Error('Стартовую запись истории удалить нельзя');
      }
      if (
        debt.kind === 'deposit' &&
        payment.payment_type === 'topup' &&
        payment.payment_date === debt.start_date &&
        payment.principal_part_minor === debt.principal_minor
      ) {
        throw new Error('Стартовую запись истории удалить нельзя');
      }
      db.debtPayments = db.debtPayments.filter((p) => p.id !== paymentId);
      if (payment.transaction_id != null) {
        db.transactions = db.transactions.filter((t) => t.id !== payment.transaction_id);
      }
      // Запись могла завершиться автоматически этим движением.
      const sums = debtSums(db, debt);
      const remaining = debt.kind === 'deposit'
        ? Math.max(0, sums.topups + sums.paidInterest - sums.withdrawn)
        : Math.max(0, debt.principal_minor - sums.paidPrincipal);
      if (debt.status === 'completed' && remaining > 0) {
        debt.status = 'active';
        debt.closed_at = null;
        debt.is_closed = false;
      }
      debt.updated_at = nowIso();
      saveDb(db);
      return true;
    },

    // ---------- Копия бюджета (мок) ----------

    copy_budget_month: ({ fromMonth, toMonth }) => {
      const from = String(fromMonth);
      const to = String(toMonth);
      if (from === to) throw new Error('Нельзя копировать бюджет того же месяца');
      const hasTotal = db.budgets[from] !== undefined;
      const sourceLimits = Object.entries(db.categoryBudgets).filter(([key]) => key.split('|')[1] === from);
      if (!hasTotal && sourceLimits.length === 0) throw new Error('В месяце-источнике нет ни одного лимита');
      let totalCopied = false;
      if (hasTotal && db.budgets[to] === undefined) {
        db.budgets[to] = db.budgets[from]!;
        totalCopied = true;
      }
      let copied = 0;
      for (const [key, amount] of sourceLimits) {
        const catId = key.split('|')[0]!;
        const targetKey = `${catId}|${to}`;
        if (db.categoryBudgets[targetKey] === undefined) {
          db.categoryBudgets[targetKey] = amount;
          copied += 1;
        }
      }
      saveDb(db);
      return { total_copied: totalCopied, category_limits_copied: copied };
    },

    // ---------- PIN-код (мок) ----------

    pin_status: () => db.pin !== null,

    pin_set: ({ newPin, current }) => {
      const pin = String(newPin ?? '');
      if (!/^\d{4,6}$/.test(pin)) throw new Error('PIN-код должен состоять из 4-6 цифр');
      if (db.pin !== null) {
        if (current == null) throw new Error('PIN уже установлен: введите текущий PIN-код');
        if (String(current) !== db.pin) throw new Error('Текущий PIN-код неверен');
      }
      db.pin = pin;
      saveDb(db);
      return null;
    },

    pin_verify: ({ pin }) => db.pin !== null && String(pin) === db.pin,

    pin_remove: ({ current }) => {
      if (db.pin === null) throw new Error('PIN-код не установлен');
      if (String(current) !== db.pin) throw new Error('Текущий PIN-код неверен');
      db.pin = null;
      saveDb(db);
      return null;
    },

    export_csv: () => {
      throw new Error('В браузерном демо экспорт в файл недоступен — запустите приложение');
    },
    import_csv_preview: () => {
      throw new Error('В браузерном демо импорт недоступен — запустите приложение');
    },
    import_bank_csv_preview: () => {
      throw new Error('В браузерном демо импорт выписки недоступен — запустите приложение');
    },
    import_csv_apply: () => {
      throw new Error('В браузерном демо импорт недоступен — запустите приложение');
    },
    export_report: () => {
      throw new Error('В браузерном демо экспорт отчётов недоступен — запустите приложение');
    },
    backup_database: () => {
      throw new Error('В браузерном демо резервные копии недоступны — запустите приложение');
    },
    backup_database_encrypted: () => {
      throw new Error('В браузерном демо резервные копии недоступны — запустите приложение');
    },
    restore_database: () => {
      throw new Error('В браузерном демо восстановление недоступно — запустите приложение');
    },
    restore_database_encrypted: () => {
      throw new Error('В браузерном демо восстановление недоступно — запустите приложение');
    },
  };

  // Файловые команды: генерируем содержимое на лету, чтобы UI можно было проверить.
  // Диалоги выбора файлов в браузере возвращают null, поэтому эти ветки
  // до них не доходят.
  void ({} as ImportPreview);
  return handlers;
}
