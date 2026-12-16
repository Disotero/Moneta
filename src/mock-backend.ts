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
} from './services/api';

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
  kind: 'credit' | 'deposit';
  name: string;
  principal_minor: number;
  annual_rate_bp: number;
  start_date: string;
  payment_day: number | null;
  payment_minor: number | null;
  note: string;
  icon: string;
  color: string;
  is_closed: boolean;
  account_id: number | null;
  created_at: string;
  updated_at: string;
}

interface MockDebtPayment {
  id: number;
  debt_id: number;
  payment_date: string;
  principal_part_minor: number;
  interest_part_minor: number;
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
  kind: 'credit' | 'deposit';
  name: string;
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
  is_closed: boolean;
  account_id: number | null;
  account_name: string | null;
  paid_principal_minor: number;
  paid_interest_minor: number;
  remaining_minor: number;
  remaining_rubles: number;
  total_paid_minor: number;
  accrued_interest_minor: number;
  next_payment_date: string | null;
}

function debtDto(db: MockDb, d: MockDebt): DebtDto {
  const payments = db.debtPayments.filter((p) => p.debt_id === d.id);
  const paidPrincipal = payments.reduce((s, p) => s + p.principal_part_minor, 0);
  const paidInterest = payments.reduce((s, p) => s + p.interest_part_minor, 0);
  const remaining = Math.max(0, d.principal_minor - paidPrincipal);
  const account = d.account_id != null ? db.accounts.find((a) => a.id === d.account_id) : undefined;
  return {
    id: d.id,
    kind: d.kind,
    name: d.name,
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
    is_closed: d.is_closed,
    account_id: d.account_id,
    account_name: account?.name ?? null,
    paid_principal_minor: paidPrincipal,
    paid_interest_minor: paidInterest,
    remaining_minor: remaining,
    remaining_rubles: remaining / 100,
    total_paid_minor: paidPrincipal + paidInterest,
    accrued_interest_minor: paidInterest,
    next_payment_date:
      d.kind === 'credit' && !d.is_closed && d.payment_day != null
        ? nextPaymentDateMock(d.start_date, d.payment_day)
        : null,
  };
}

/** Ближайшая дата платежа в месяце открытия (упрощение для мока). */
function nextPaymentDateMock(start: string, day: number): string {
  const [y, m] = start.split('-').map(Number);
  const last = new Date(y!, m!, 0).getDate();
  const d = Math.min(day, last);
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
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
          const balance = income - expense + incoming - outgoing;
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
        db.recurring.filter((r) => r.account_id === id).length;
      return { can_delete: usage === 0, usage_count: usage };
    },

    delete_account: ({ id }) => {
      const usage =
        db.transactions.filter((t) => t.account_id === id).length +
        db.transfers.filter((x) => x.from_account_id === id || x.to_account_id === id).length +
        db.recurring.filter((r) => r.account_id === id).length;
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

    list_transactions: ({ filter }) => {
      const f = (filter ?? {}) as TransactionFilter;
      let list = db.transactions.slice();
      if (f.date_from) list = list.filter((t) => t.date >= f.date_from!);
      if (f.date_to) list = list.filter((t) => t.date <= f.date_to!);
      if (f.type) list = list.filter((t) => t.type === f.type);
      if (f.category_id != null) list = list.filter((t) => t.category_id === f.category_id);
      if (f.search) {
        const q = f.search.toLowerCase();
        list = list.filter((t) => {
          const cat = db.categories.find((c) => c.id === t.category_id);
          return `${cat?.name ?? ''} ${t.note}`.toLowerCase().includes(q);
        });
      }
      list.sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
      return list.map((t) => txDto(db, t));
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
      saveDb(db);
      return txDto(db, created);
    },

    update_transaction: ({ id, input }) => {
      const t = db.transactions.find((x) => x.id === id);
      if (!t) throw new Error('Операция не найдена');
      const inp = input as { type: TxType; category_id: number; amount_rubles: string; date: string; note: string; account_id?: number | null };
      const amount = minorFromRubles(inp.amount_rubles);
      const cat = db.categories.find((c) => c.id === inp.category_id);
      if (!cat) throw new Error('Категория не найдена');
      if (cat.type !== inp.type) throw new Error('Тип операции не совпадает с типом категории');
      const account = resolveMockAccount(db, inp.account_id ?? null);
      Object.assign(t, {
        type: inp.type,
        category_id: inp.category_id,
        account_id: account.id,
        amount_minor: amount,
        date: inp.date,
        note: inp.note.trim(),
        updated_at: nowIso(),
      });
      saveDb(db);
      return txDto(db, t);
    },

    delete_transaction: ({ id }) => {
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
      Array.from(buckets.keys()).sort().forEach((key) => {
        const b = buckets.get(key)!;
        points.push({ bucket: key, income_minor: b.income, expense_minor: b.expense });
      });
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

    suggest_category: ({ txType, note }) => {
      const type = String(txType) as TxType;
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
      };
    },

    // ---------- Долги, кредиты и вклады (мок, П-4) ----------

    list_debts: () => db.debts.map((d) => debtDto(db, d)),

    create_debt: ({ input }) => {
      const inp = input as {
        kind: 'credit' | 'deposit'; name: string; principal_rubles: string;
        annual_rate_percent: string; start_date: string; payment_day?: number | null;
        payment_rubles?: string | null; note: string; icon: string; color: string;
        account_id?: number | null;
      };
      if (inp.kind !== 'credit' && inp.kind !== 'deposit') throw new Error('Тип записи: credit или deposit');
      const name = inp.name.trim();
      if (!name) throw new Error('Введите название');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(inp.start_date)) throw new Error('Некорректная дата');
      const rate = inp.annual_rate_percent.trim() === '' ? 0 : Number(inp.annual_rate_percent.replace(',', '.'));
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) throw new Error('Ставка должна быть от 0 до 100%');
      let account: number | null = null;
      if (inp.account_id != null) {
        account = resolveMockAccount(db, inp.account_id).id;
      }
      const created: MockDebt = {
        id: ++db.nextId,
        kind: inp.kind,
        name,
        principal_minor: minorFromRubles(inp.principal_rubles),
        annual_rate_bp: Math.round(rate * 100),
        start_date: inp.start_date,
        payment_day: inp.kind === 'credit' ? (inp.payment_day ?? null) : null,
        payment_minor: inp.kind === 'credit' && inp.payment_rubles ? minorFromRubles(inp.payment_rubles) : null,
        note: inp.note.trim(),
        icon: inp.icon || (inp.kind === 'credit' ? 'landmark' : 'piggy-bank'),
        color: inp.color || (inp.kind === 'credit' ? 'red' : 'green'),
        is_closed: false,
        account_id: account,
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      db.debts.push(created);
      saveDb(db);
      return debtDto(db, created);
    },

    update_debt: ({ id, input }) => {
      const debt = db.debts.find((d) => d.id === id);
      if (!debt) throw new Error('Кредит/вклад не найден');
      const inp = input as {
        kind: 'credit' | 'deposit'; name: string; principal_rubles: string;
        annual_rate_percent: string; start_date: string; payment_day?: number | null;
        payment_rubles?: string | null; note: string; icon: string; color: string;
        account_id?: number | null;
      };
      const rate = inp.annual_rate_percent.trim() === '' ? 0 : Number(inp.annual_rate_percent.replace(',', '.'));
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) throw new Error('Ставка должна быть от 0 до 100%');
      Object.assign(debt, {
        kind: inp.kind,
        name: inp.name.trim(),
        principal_minor: minorFromRubles(inp.principal_rubles),
        annual_rate_bp: Math.round(rate * 100),
        start_date: inp.start_date,
        payment_day: inp.kind === 'credit' ? (inp.payment_day ?? null) : null,
        payment_minor: inp.kind === 'credit' && inp.payment_rubles ? minorFromRubles(inp.payment_rubles) : null,
        note: inp.note.trim(),
        icon: inp.icon || debt.icon,
        color: inp.color || debt.color,
        account_id: inp.account_id != null ? resolveMockAccount(db, inp.account_id).id : null,
        updated_at: nowIso(),
      });
      saveDb(db);
      return debtDto(db, debt);
    },

    delete_debt: ({ id }) => {
      const before = db.debts.length;
      db.debts = db.debts.filter((d) => d.id !== id);
      db.debtPayments = db.debtPayments.filter((p) => p.debt_id !== id);
      saveDb(db);
      return db.debts.length < before;
    },

    set_debt_closed: ({ id, closed }) => {
      const debt = db.debts.find((d) => d.id === id);
      if (!debt) throw new Error('Кредит/вклад не найден');
      debt.is_closed = Boolean(closed);
      debt.updated_at = nowIso();
      saveDb(db);
      return debtDto(db, debt);
    },

    add_debt_payment: ({ debtId, input }) => {
      const debt = db.debts.find((d) => d.id === debtId);
      if (!debt) throw new Error('Кредит/вклад не найден');
      if (debt.is_closed) throw new Error('Запись закрыта: платёж невозможен');
      const inp = input as { payment_date: string; principal_rubles: string; interest_rubles: string; note: string };
      if (!/^\d{4}-\d{2}-\d{2}$/.test(inp.payment_date)) throw new Error('Некорректная дата');
      const principal = minorFromRubles(inp.principal_rubles);
      const interest = inp.interest_rubles.trim() === '' || Number(inp.interest_rubles) === 0
        ? 0
        : minorFromRubles(inp.interest_rubles);
      const paid = db.debtPayments
        .filter((p) => p.debt_id === debt.id)
        .reduce((s, p) => s + p.principal_part_minor, 0);
      const remaining = Math.max(0, debt.principal_minor - paid);
      if (debt.kind === 'credit' && principal > remaining) {
        throw new Error(`Платёж в тело долга больше остатка (${(remaining / 100).toFixed(2)} ₽)`);
      }
      db.debtPayments.push({
        id: ++db.nextId,
        debt_id: debt.id,
        payment_date: inp.payment_date,
        principal_part_minor: principal,
        interest_part_minor: interest,
        note: inp.note.trim(),
        created_at: nowIso(),
      });
      // Кредит погашен полностью — закрываем автоматически.
      if (debt.kind === 'credit' && remaining - principal === 0) {
        debt.is_closed = true;
      }
      debt.updated_at = nowIso();
      saveDb(db);
      return debtDto(db, debt);
    },

    list_debt_payments: ({ debtId }) =>
      db.debtPayments
        .filter((p) => p.debt_id === debtId)
        .map((p) => ({
          id: p.id,
          debt_id: p.debt_id,
          payment_date: p.payment_date,
          principal_part_minor: p.principal_part_minor,
          interest_part_minor: p.interest_part_minor,
          note: p.note,
        }))
        .sort((a, b) => b.payment_date.localeCompare(a.payment_date) || b.id - a.id),

    delete_debt_payment: ({ paymentId }) => {
      const payment = db.debtPayments.find((p) => p.id === paymentId);
      const before = db.debtPayments.length;
      db.debtPayments = db.debtPayments.filter((p) => p.id !== paymentId);
      if (payment) {
        // Кредит мог закрыться автоматически — возвращаем в работу.
        const debt = db.debts.find((d) => d.id === payment.debt_id);
        if (debt && debt.kind === 'credit' && debt.is_closed) {
          const paid = db.debtPayments
            .filter((p) => p.debt_id === debt.id)
            .reduce((s, p) => s + p.principal_part_minor, 0);
          if (debt.principal_minor - paid > 0) debt.is_closed = false;
        }
      }
      saveDb(db);
      return db.debtPayments.length < before;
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
    backup_database: () => {
      throw new Error('В браузерном демо резервные копии недоступны — запустите приложение');
    },
    restore_database: () => {
      throw new Error('В браузерном демо восстановление недоступно — запустите приложение');
    },
  };

  // Файловые команды: генерируем содержимое на лету, чтобы UI можно было проверить.
  // Диалоги выбора файлов в браузере возвращают null, поэтому эти ветки
  // до них не доходят.
  void ({} as ImportPreview);
  return handlers;
}
