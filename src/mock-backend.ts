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
  AppSettings,
  BudgetOverview,
  Category,
  CategoryBudget,
  CategoryShare,
  ImportPreview,
  PeriodComparison,
  PeriodTotals,
  Transaction,
  TransactionFilter,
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
  amount_minor: number;
  date: string;
  note: string;
  created_at: string;
  updated_at: string;
}

interface MockDb {
  categories: MockCategory[];
  transactions: MockTransaction[];
  budgets: Record<string, number>; // month -> total_limit_minor
  categoryBudgets: Record<string, number>; // "categoryId|month" -> amount
  settings: AppSettings;
  nextId: number;
}

const STORAGE_KEY = 'moneta-mock-db-v1';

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
    if (raw) return JSON.parse(raw) as MockDb;
  } catch {
    /* повреждённый кеш — создаём заново */
  }
  const db: MockDb = {
    categories: defaultCategories(),
    transactions: [],
    budgets: {},
    categoryBudgets: {},
    settings: { currency: 'RUB', currency_symbol: '₽', theme: 'dark', budget_notifications: true },
    nextId: 1,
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

function nowIso(): string {
  return new Date().toISOString();
}

function monthBounds(month: string): [string, string] {
  const parts = month.split('-').map(Number);
  const last = new Date(parts[0] ?? 2026, parts[1] ?? 1, 0).getDate();
  return [`${month}-01`, `${month}-${String(last).padStart(2, '0')}`];
}

function txDto(db: MockDb, t: MockTransaction): Transaction {
  const cat = db.categories.find((c) => c.id === t.category_id);
  return {
    id: t.id,
    type: t.type,
    category_id: t.category_id,
    category_name: cat?.name ?? '?',
    icon: cat?.icon ?? 'ellipsis',
    color: cat?.color ?? 'green',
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
    app_version: () => '1.1.0-mock',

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
      cat.name = name.trim();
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
      const usage = db.transactions.filter((t) => t.category_id === id).length;
      return { can_delete: usage === 0, usage_count: usage };
    },

    delete_category: ({ id, moveTo }) => {
      const cat = db.categories.find((c) => c.id === id);
      if (!cat) throw new Error('Категория не найдена');
      const usage = db.transactions.filter((t) => t.category_id === id).length;
      if (usage > 0) {
        if (moveTo == null) throw new Error(`На категорию «${cat.name}» ссылаются ${usage} операций. Выберите категорию для переноса.`);
        const target = db.categories.find((c) => c.id === moveTo);
        if (!target || target.type !== cat.type) throw new Error('Переносить операции можно только в категорию того же типа');
        db.transactions.forEach((t) => {
          if (t.category_id === id) t.category_id = target.id;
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
      const inp = input as { type: TxType; category_id: number; amount_rubles: string; date: string; note: string };
      const amount = minorFromRubles(inp.amount_rubles);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(inp.date)) throw new Error('Некорректная дата');
      const cat = db.categories.find((c) => c.id === inp.category_id);
      if (!cat) throw new Error('Категория не найдена');
      if (cat.type !== inp.type) throw new Error('Тип операции не совпадает с типом категории');
      const created: MockTransaction = {
        id: (db.nextId += 1),
        type: inp.type,
        category_id: inp.category_id,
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
      const inp = input as { type: TxType; category_id: number; amount_rubles: string; date: string; note: string };
      const amount = minorFromRubles(inp.amount_rubles);
      const cat = db.categories.find((c) => c.id === inp.category_id);
      if (!cat) throw new Error('Категория не найдена');
      if (cat.type !== inp.type) throw new Error('Тип операции не совпадает с типом категории');
      Object.assign(t, {
        type: inp.type,
        category_id: inp.category_id,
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
          const dt = new Date(`${t.date}T12:00:00`);
          const monday = new Date(dt);
          monday.setDate(dt.getDate() - ((dt.getDay() + 6) % 7));
          const iso = monday.toISOString().slice(0, 10);
          key = `${t.date.slice(0, 4)}-W${String(Math.ceil(dayOfYear(monday) / 7)).padStart(2, '0')}`;
          void iso;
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
      // предыдущий период: сдвиг на длину окна
      const fromD = new Date(`${from}T12:00:00`);
      const toD = new Date(`${to}T12:00:00`);
      const length = Math.round((toD.getTime() - fromD.getTime()) / 86_400_000) + 1;
      const prevFrom = new Date(fromD.getTime() - length * 86_400_000);
      const prevTo = new Date(toD.getTime() - length * 86_400_000);
      const previous = computeTotals(prevFrom.toISOString().slice(0, 10), prevTo.toISOString().slice(0, 10));
      const change = (old: number, cur: number): number | null =>
        old === 0 ? null : ((cur - old) / old) * 100;
      const result: PeriodComparison = {
        current_expense_minor: current.expense_minor,
        previous_expense_minor: previous.expense_minor,
        expense_change_percent: change(previous.expense_minor, current.expense_minor),
        current_income_minor: current.income_minor,
        previous_income_minor: previous.income_minor,
        income_change_percent: change(previous.income_minor, current.income_minor),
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

    export_csv: () => {
      throw new Error('В браузерном демо экспорт в файл недоступен — запустите приложение');
    },
    import_csv_preview: () => {
      throw new Error('В браузерном демо импорт недоступен — запустите приложение');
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

function dayOfYear(d: Date): number {
  const start = new Date(d.getFullYear(), 0, 1);
  return Math.floor((d.getTime() - start.getTime()) / 86_400_000) + 1;
}
