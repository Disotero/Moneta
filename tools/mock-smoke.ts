/**
 * tools/mock-smoke.ts — смоук-сценарии долгов/займов/вкладов поверх
 * mock-backend: те же команды, что вызывает Tauri-фронтенд.
 *
 * Запуск: npm run mock-smoke
 * (esbuild бандлит файл в CJS и выполняет в Node с localStorage-заглушкой)
 */
import { createMockHandlers } from '../src/mock-backend';
import { todayIso } from '../src/format';
import { configureInvoke, type Transaction } from '../src/services/api';
import {
  DEFAULT_HISTORY_FILTER,
  HISTORY_PAGE_SIZE,
  applyCreated,
  applyDeleted,
  applyFilter,
  applyUpdated,
  history,
  loadFirstPage,
  loadMore,
} from '../src/history';

// Заглушка localStorage: mock-backend хранит базу в нём, а в Node его нет.
const memory: Record<string, string> = {};
(globalThis as unknown as { localStorage: unknown }).localStorage = {
  getItem: (key: string) => memory[key] ?? null,
  setItem: (key: string, value: string) => {
    memory[key] = String(value);
  },
  removeItem: (key: string) => {
    delete memory[key];
  },
};

type Handlers = Record<string, (args: Record<string, unknown>) => unknown>;

const handlers = createMockHandlers() as Handlers;
let stepNo = 0;
const failures: string[] = [];

function step(title: string, fn: () => void): void {
  stepNo += 1;
  try {
    fn();
    console.log(`== [${stepNo}] ${title}`);
  } catch (err) {
    failures.push(`${stepNo}. ${title}: ${err instanceof Error ? err.message : String(err)}`);
    console.error(`!! [${stepNo}] ${title}: ${err instanceof Error ? err.message : err}`);
  }
}

function call<T>(cmd: string, args: Record<string, unknown> = {}): T {
  const handler = handlers[cmd];
  if (!handler) throw new Error(`Нет команды ${cmd}`);
  return handler(args) as T;
}

function expect(cond: boolean, message: string): void {
  if (!cond) throw new Error(message);
}

/** Асинхронный шаг (для контроллера истории, который ходит в api). */
async function astep(title: string, fn: () => Promise<void>): Promise<void> {
  stepNo += 1;
  try {
    await fn();
    console.log(`== [${stepNo}] ${title}`);
  } catch (err) {
    failures.push(`${stepNo}. ${title}: ${err instanceof Error ? err.message : String(err)}`);
    console.error(`!! [${stepNo}] ${title}: ${err instanceof Error ? err.message : err}`);
  }
}

function expectError(cmd: string, args: Record<string, unknown>, needle: string): void {
  try {
    call(cmd, args);
    throw new Error(`ожидали ошибку, а получилось: ${cmd} (${needle})`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes(needle)) {
      throw new Error(`ожидали ошибку «${needle}», а получили «${message}»`);
    }
  }
}

// ---- 1. Единое добавление: четыре типа, все активные ----
step('добавление четырёх типов записей', () => {
  const cash = call<{ id: number }[]>('list_accounts')[0].id;
  call('create_debt', {
    input: {
      kind: 'bank_credit', name: 'Автокредит', principal_rubles: '100000',
      annual_rate_percent: '14.9', start_date: '2026-01-10', payment_day: 10,
      payment_rubles: '12000', note: '', icon: '', color: '', account_id: cash,
    },
  });
  call('create_debt', {
    input: {
      kind: 'personal_debt', name: 'Долг Сергею', person: 'Сергей', principal_rubles: '20000',
      annual_rate_percent: '0', start_date: '2026-01-15', note: '', icon: '', color: '',
      account_id: cash,
    },
  });
  call('create_debt', {
    input: {
      kind: 'receivable', name: 'Займ Анне', person: 'Анна', principal_rubles: '15000',
      annual_rate_percent: '0', start_date: '2026-01-20', note: '', icon: '', color: '',
      account_id: cash,
    },
  });
  call('create_debt', {
    input: {
      kind: 'deposit', name: 'Вклад Сбер', principal_rubles: '50000',
      annual_rate_percent: '16', start_date: '2026-02-01', note: '', icon: '', color: '',
    },
  });
  const debts = call<{ kind: string; status: string }[]>('list_debts');
  expect(debts.length === 4, `ожидали 4 записи, а их ${debts.length}`);
  expect(debts.every((d) => d.status === 'active'), 'все записи должны быть активными');
});

// ---- 2. Активные записи на главной, архив пуст ----
step('активные показываются, архив пуст', () => {
  const debts = call<{ status: string }[]>('list_debts');
  expect(debts.filter((d) => d.status !== 'active').length === 0, 'архив должен быть пуст');
});

// ---- 3. Кредит: платёж делится на тело и проценты ----
step('платёж по кредиту: тело + проценты (расход)', () => {
  const debts = call<{ id: number; kind: string; remaining_minor: number }[]>('list_debts');
  const credit = debts.find((d) => d.kind === 'bank_credit')!;
  const updated = call<{ remaining_minor: number; paid_interest_minor: number }>('add_debt_payment', {
    debtId: credit.id,
    input: { payment_date: '2026-02-10', principal_rubles: '8000', interest_rubles: '4000', note: '' },
  });
  expect(updated.remaining_minor === 92_000_00, `остаток ${updated.remaining_minor}`);
  expect(updated.paid_interest_minor === 400_000, `проценты ${updated.paid_interest_minor}`);
  const totals = call<{ expense_minor: number }>('analytics_totals', { dateFrom: '1900-01-01', dateTo: '9999-12-31' });
  expect(totals.expense_minor === 400_000, 'проценты должны быть расходом');
});

// ---- 4. Полное погашение кредита — автозавершение и уход в архив ----
step('полное погашение завершает запись автоматически', () => {
  const debts = call<{ id: number; kind: string; remaining_minor: number }[]>('list_debts');
  const credit = debts.find((d) => d.kind === 'bank_credit')!;
  const updated = call<{ status: string; is_closed: boolean; closed_at: string | null }>('add_debt_payment', {
    debtId: credit.id,
    input: { payment_date: '2026-03-10', principal_rubles: '92000', interest_rubles: '0', note: 'досрочно' },
  });
  expect(updated.status === 'completed', `статус ${updated.status}`);
  expect(updated.is_closed, 'запись должна быть is_closed');
  const after = call<{ status: string }[]>('list_debts');
  expect(after.filter((d) => d.status === 'completed').length === 1, 'запись должна уйти в архивный раздел');
  expectError('add_debt_payment', { debtId: credit.id, input: { payment_date: '2026-04-10', principal_rubles: '100' } }, 'верните её в работу');
});

// ---- 5. Личный долг: возврат — не расход ----
step('личный долг: получил на счёт, вернул с счёта, аналитика чиста', () => {
  const debts = call<{ id: number; kind: string; remaining_minor: number; status: string }[]>('list_debts');
  const owed = debts.find((d) => d.kind === 'personal_debt')!;
  const half = call<{ remaining_minor: number }>('add_debt_payment', {
    debtId: owed.id,
    input: { payment_date: '2026-02-15', principal_rubles: '10000', interest_rubles: '0', note: '' },
  });
  expect(half.remaining_minor === 100_000_0, `остаток после части: ${half.remaining_minor}`);
  const totals = call<{ expense_minor: number }>('analytics_totals', { dateFrom: '1900-01-01', dateTo: '9999-12-31' });
  expect(totals.expense_minor === 400_000, 'возврат долга не должен стать расходом');
  const done = call<{ status: string }>('add_debt_payment', {
    debtId: owed.id,
    input: { payment_date: '2026-03-15', principal_rubles: '10000', interest_rubles: '0', note: '' },
  });
  expect(done.status === 'completed', 'после полного возврата запись завершается');
});

// ---- 6. «Мне должны»: выдача уменьшает счёт, возврат с процентами — доход ----
step('займ другу: баланс счёта двигается корректно', () => {
  const debts = call<{ id: number; kind: string; account_id: number | null }[]>('list_debts');
  const loan = debts.find((d) => d.kind === 'receivable')!;
  const accounts = call<{ id: number; balance_minor: number }[]>('list_accounts');
  const cash = accounts[0];
  const before = cash.balance_minor;
  const returned = call<{ status: string }>('add_debt_payment', {
    debtId: loan.id,
    input: { payment_date: '2026-04-20', principal_rubles: '15000', interest_rubles: '300', note: '' },
  });
  expect(returned.status === 'completed', 'возврат займа завершает запись');
  const accountsAfter = call<{ balance_minor: number }[]>('list_accounts');
  const delta = accountsAfter[0].balance_minor - before;
  expect(delta === 1_530_000, `возврат вернул деньги + проценты: ${delta}`);
  const totals = call<{ income_minor: number }>('analytics_totals', { dateFrom: '1900-01-01', dateTo: '9999-12-31' });
  expect(totals.income_minor === 300_00, 'полученные проценты — доход');
});

// ---- 7. Вклад: пополнение, проценты, снятие ----
step('вклад: пополнение, проценты капитализируются, снятие', () => {
  const debts = call<{ id: number; kind: string }[]>('list_debts');
  const dep = debts.find((d) => d.kind === 'deposit')!;
  call('add_debt_payment', { debtId: dep.id, input: { payment_date: '2026-03-01', principal_rubles: '20000', note: '' } });
  call('add_debt_payment', { debtId: dep.id, input: { payment_date: '2026-04-01', interest_rubles: '933.33', note: 'проценты' } });
  const state = call<{ remaining_minor: number; accrued_interest_minor: number; withdrawn_minor: number }[]>('list_debts')
    .find((d) => d.id === dep.id)!;
  expect(state.accrued_interest_minor === 93_333, `начислено: ${state.accrued_interest_minor}`);
  call('add_debt_payment', { debtId: dep.id, input: { payment_date: '2026-05-01', withdrawal_rubles: '10000', note: '' } });
  const after = call<{ remaining_minor: number; status: string }[]>('list_debts').find((d) => d.id === dep.id)!;
  expect(after.remaining_minor === 6_093_333, `остаток вклада: ${after.remaining_minor}`);
  expect(after.status === 'active', 'вклад с остатком остаётся в работе');
  const totals = call<{ income_minor: number; expense_minor: number }>('analytics_totals', { dateFrom: '1900-01-01', dateTo: '9999-12-31' });
  expect(totals.income_minor === 300_00, 'движения вклада не доход');
  expect(totals.expense_minor === 400_000, 'движения вклада не расход');
});

// ---- 8. Ручная архивация с остатком и восстановление ----
step('архивация с остатком: долг не считается выплаченным', () => {
  const debts = call<{ id: number; remaining_minor: number; status: string }[]>('list_debts');
  const dep = debts.find((d) => d.kind === 'deposit')!;
  const archived = call<{ status: string; remaining_minor: number; archived_at: string | null }>('set_debt_archived', { id: dep.id, archivedDate: '2026-06-01' });
  expect(archived.status === 'archived' && archived.remaining_minor === 6_093_333, `архив с остатком: ${archived.remaining_minor}`);
  expectError('add_debt_payment', { debtId: dep.id, input: { payment_date: '2026-06-05', principal_rubles: '100' } }, 'верните её в работу');
  const restored = call<{ status: string }>('reopen_debt', { id: dep.id });
  expect(restored.status === 'active', 'восстановленная запись активна');
});

// ---- 9. История движений: полный порядок и бегущий остаток ----
step('история: стартовое движение, типы, остатки после каждого', () => {
  const debts = call<{ id: number; kind: string; remaining_minor: number }[]>('list_debts');
  const dep = debts.find((d) => d.kind === 'deposit')!;
  const history = call<{ payment_type: string; total_minor: number; remaining_after_minor: number }[]>('list_debt_payments', { debtId: dep.id });
  expect(history.length === 4, `ожидали 4 движения, а их ${history.length}`);
  expect(history[history.length - 1].payment_type === 'topup', 'первое движение — открытие вклада');
  expect(history[history.length - 1].remaining_after_minor === 50_000_00, 'остаток после открытия');
  expect(history[0].payment_type === 'withdrawal', 'свежее движение первым');
});

// ---- 10. Защита стартового движения ----
step('стартовое движение удалить нельзя', () => {
  const debts = call<{ id: number; kind: string }[]>('list_debts');
  const dep = debts.find((d) => d.kind === 'deposit')!;
  const history = call<{ id: number; payment_type: string }[]>('list_debt_payments', { debtId: dep.id });
  const opening = history[history.length - 1];
  expectError('delete_debt_payment', { paymentId: opening.id }, 'Стартовую запись истории удалить нельзя');
});

// ---- 11. Удаление движения: проценты убираются, запись возвращается ----
step('удаление последнего платежа возвращает запись в работу', () => {
  const debts = call<{ id: number; kind: string; status: string }[]>('list_debts');
  const credit = debts.find((d) => d.kind === 'bank_credit')!;
  expect(credit.status === 'completed', 'кредит должен быть завершён');
  const history = call<{ id: number; payment_type: string }[]>('list_debt_payments', { debtId: credit.id });
  const lastPayment = history.find((p) => p.payment_type === 'payment')!;
  call('delete_debt_payment', { paymentId: lastPayment.id });
  const txCount = call<{ length: number }[]>('list_transactions', {}).length;
  void txCount;
  const after = call<{ status: string; remaining_minor: number }[]>('list_debts').find((d) => d.id === credit.id)!;
  expect(after.status === 'active', 'после удаления платежа кредит снова в работе');
  expect(after.remaining_minor === 92_000_00, `остаток: ${after.remaining_minor}`);
});

// ---- 12. Дата следующего платежа от последнего платежа ----
step('следующий платёж считается от последнего фактического платежа', () => {
  const debts = call<{ id: number; kind: string; next_payment_date: string | null }[]>('list_debts');
  const credit = debts.find((d) => d.kind === 'bank_credit')!;
  expect(credit.next_payment_date === '2026-03-10', `дата: ${credit.next_payment_date}`);
});

// ---- 13. Счёт учёта: открытие вклада с привязанным счётом ----
step('привязка счёта: открытие вклада двигает баланс без аналитики', () => {
  const accounts = call<{ id: number; name: string; balance_minor: number }[]>('list_accounts');
  const cash = accounts[0];
  const before = cash.balance_minor;
  const created = call<{ id: number }>('create_debt', {
    input: {
      kind: 'deposit', name: 'Копилка', principal_rubles: '1000',
      annual_rate_percent: '0', start_date: '2026-06-01', note: '', icon: '', color: '',
      account_id: cash.id,
    },
  });
  const after = call<{ balance_minor: number }[]>('list_accounts').find((a) => a.id === cash.id)!;
  expect(after.balance_minor === before - 100_000, `баланс: ${after.balance_minor}`);
  const totals = call<{ expense_minor: number }>('analytics_totals', { dateFrom: '1900-01-01', dateTo: '9999-12-31' });
  expect(totals.expense_minor === 400_000, 'открытие вклада не расход');
  call('delete_debt', { id: created.id });
  const rollback = call<{ balance_minor: number }[]>('list_accounts').find((a) => a.id === cash.id)!;
  expect(rollback.balance_minor === before, 'удаление записи возвращает баланс');
});

// ---- 14. Ошибки ввода ----
step('ошибки: два движения за раз, снятие больше вклада', () => {
  const debts = call<{ id: number; kind: string; remaining_minor: number }[]>('list_debts');
  const dep = debts.find((d) => d.kind === 'deposit')!;
  expectError('add_debt_payment', { debtId: dep.id, input: { payment_date: '2026-06-10', principal_rubles: '100', withdrawal_rubles: '100' } }, 'одно движение');
  expectError('add_debt_payment', { debtId: dep.id, input: { payment_date: '2026-06-10', withdrawal_rubles: '9999999' } }, 'больше суммы вклада');
});

// ---- 15. Постраничная история: границы страниц и стабильный порядок ----
interface TxRow { id: number; type: string; category_id: number; account_id: number; amount_minor: number; date: string; note: string }
interface PageRow { items: TxRow[]; total: number; income_minor: number; expense_minor: number; limit: number; offset: number }

step('пагинация: границы страниц, одинаковые даты, стабильный порядок', () => {
  const cats = call<{ id: number; name: string; type: string }[]>('list_categories');
  const food = cats.find((c) => c.name === 'Продукты')!.id;
  const salary = cats.find((c) => c.name === 'Зарплата')!.id;
  const accounts = call<{ id: number }[]>('list_accounts');
  const base = call<TxRow[]>('list_transactions', {}).length;
  // 120 операций: 10 дат по 12 операций (одинаковые даты), доход/расход.
  for (let i = 0; i < 120; i += 1) {
    const income = i % 6 === 0;
    call('create_transaction', {
      input: {
        type: income ? 'income' : 'expense',
        category_id: income ? salary : food,
        amount_rubles: income ? '500' : '100.01',
        date: `2026-07-${String(1 + (i % 10)).padStart(2, '0')}`,
        note: income ? 'зарплата' : 'обед в магазине',
        account_id: accounts[i % 2].id,
      },
    });
  }
  const full = call<TxRow[]>('list_transactions', {});
  expect(full.length === base + 120, `ожидали ${base + 120} операций, а их ${full.length}`);
  const sizes: number[] = [];
  const seen: number[] = [];
  for (const offset of [0, 50, 100, 150]) {
    const page = call<PageRow>('list_transactions_page', { limit: 50, offset });
    expect(page.total === base + 120, `total ${page.total} на offset ${offset}`);
    sizes.push(page.items.length);
    seen.push(...page.items.map((t) => t.id));
  }
  const total = base + 120;
  const expectedSizes = [0, 50, 100, 150].map((off) => Math.max(0, Math.min(50, total - off)));
  expect(sizes.join(',') === expectedSizes.join(','), `границы страниц: ${sizes.join(',')}, ожидали ${expectedSizes.join(',')}`);
  expect(seen.length === full.length, 'страницы покрыли все операции');
  expect(new Set(seen).size === seen.length, 'операции не двоятся между страницами');
  expect(seen.join(',') === full.map((t) => t.id).join(','), 'порядок страниц как в полном списке');
  // Одинаковые даты упорядочены по id по убыванию.
  for (let i = 1; i < full.length; i += 1) {
    const a = full[i - 1]!;
    const b = full[i]!;
    expect(a.date > b.date || (a.date === b.date && a.id > b.id), `порядок нарушен на ${i}`);
  }
});

// ---- 16. Фильтры и период применяются до пагинации, пустой результат ----
step('пагинация: фильтры и период до пагинации, пустой результат', () => {
  const cats = call<{ id: number; name: string }[]>('list_categories');
  const food = cats.find((c) => c.name === 'Продукты')!.id;
  const accounts = call<{ id: number }[]>('list_accounts');
  const filtered = call<TxRow[]>('list_transactions', { filter: { type: 'expense', category_id: food } });
  const page = call<PageRow>('list_transactions_page', { filter: { type: 'expense', category_id: food }, limit: 7, offset: 0 });
  expect(page.total === filtered.length, `total фильтра ${page.total} != ${filtered.length}`);
  expect(page.items.length === 7, 'страница 7 из фильтра');
  expect(page.items.every((t) => t.type === 'expense' && t.category_id === food), 'фильтр соблюдён на странице');
  const deep = call<PageRow>('list_transactions_page', { filter: { type: 'expense', category_id: food }, limit: 7, offset: filtered.length - 3 });
  expect(deep.items.length === 3, `глубокая страница фильтра: ${deep.items.length}`);

  // Поиск по комментарию (кириллица, другой регистр) — до пагинации.
  const bySearch = call<PageRow>('list_transactions_page', { filter: { search: 'ОБЕД' }, limit: 50, offset: 0 });
  const searchFull = call<TxRow[]>('list_transactions', { filter: { search: 'обед' } });
  expect(bySearch.total === searchFull.length && bySearch.total === 100, `поиск «обед»: ${bySearch.total}`);

  // Поиск по названию счёта и фильтр по счёту.
  const card = accounts[1]!;
  const byAccount = call<PageRow>('list_transactions_page', { filter: { account_id: card.id }, limit: 50, offset: 0 });
  const accountFull = call<TxRow[]>('list_transactions', { filter: { account_id: card.id } });
  expect(byAccount.total === accountFull.length, `фильтр по счёту: ${byAccount.total}`);
  expect(byAccount.items.every((t) => t.account_id === card.id), 'страница только по счёту');

  // Период.
  const byPeriod = call<PageRow>('list_transactions_page', { filter: { date_from: '2026-07-01', date_to: '2026-07-31' }, limit: 50, offset: 0 });
  expect(byPeriod.total === 120, `период июля: ${byPeriod.total}`);

  // Пустой результат.
  const empty = call<PageRow>('list_transactions_page', { filter: { search: 'несуществующая заметка' }, limit: 50, offset: 0 });
  expect(empty.total === 0 && empty.items.length === 0, 'пустой фильтр должен дать пустую страницу');
  expect(empty.income_minor === 0 && empty.expense_minor === 0, 'итоги пустого фильтра — нули');
});

// ---- 17. Итоги не зависят от страницы ----
step('пагинация: итоги страниц равны итогам за весь период', () => {
  const full = call<TxRow[]>('list_transactions', {});
  const income = full.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount_minor, 0);
  const expense = full.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount_minor, 0);
  const totals = call<{ income_minor: number; expense_minor: number }>('analytics_totals', { dateFrom: '1900-01-01', dateTo: '9999-12-31' });
  expect(totals.income_minor === income && totals.expense_minor === expense, 'аналитика совпадает с полным списком');
  const filterTotals = call<{ total: number; income_minor: number; expense_minor: number }>('transactions_filter_totals', {});
  expect(filterTotals.total === full.length && filterTotals.income_minor === income && filterTotals.expense_minor === expense, 'итоги фильтра совпадают');
  let offset = 0;
  for (;;) {
    const page = call<PageRow>('list_transactions_page', { limit: 50, offset });
    expect(page.income_minor === income && page.expense_minor === expense, `итоги изменились на offset ${offset}`);
    if (page.items.length === 0) break;
    offset += 50;
  }
});

// ---- 18. Длинная история: глубокая страница и полный обход ----
step('пагинация: длинная история (600+ операций), глубокая страница', () => {
  const cats = call<{ id: number; name: string }[]>('list_categories');
  const food = cats.find((c) => c.name === 'Продукты')!.id;
  const before = call<PageRow>('list_transactions_page', { limit: 1, offset: 0 }).total;
  for (let i = 0; i < 600; i += 1) {
    call('create_transaction', {
      input: {
        type: 'expense', category_id: food, amount_rubles: '10.01',
        date: `2026-08-${String(1 + (i % 20)).padStart(2, '0')}`,
        note: `длинная история ${i}`, account_id: null,
      },
    });
  }
  const full = call<TxRow[]>('list_transactions', {});
  expect(full.length === before + 600, `длинная история: ${full.length}`);
  const deep = call<PageRow>('list_transactions_page', { limit: 50, offset: full.length - 10 });
  expect(deep.items.length === 10, `глубокая страница: ${deep.items.length}`);
  expect(deep.items.map((t) => t.id).join(',') === full.slice(-10).map((t) => t.id).join(','), 'глубокая страница совпадает с хвостом');
  const seen = new Set<number>();
  let offset = 0;
  for (;;) {
    const page = call<PageRow>('list_transactions_page', { limit: 200, offset });
    expect(page.total === full.length, 'total стабилен на длинной истории');
    page.items.forEach((t) => seen.add(t.id));
    if (page.items.length === 0) break;
    offset += 200;
  }
  expect(seen.size === full.length, `обход страниц покрыл ${seen.size} из ${full.length}`);
});

// ---- 19. Архив: завершённая запись уходит с главной, история и операции целы ----
step('архив: карточка, история и связанные операции сохраняются', () => {
  const cash = call<{ id: number }[]>('list_accounts')[0].id;
  const created = call<{ id: number }>('create_debt', {
    input: {
      kind: 'bank_credit', name: 'Архивный тест', principal_rubles: '1000',
      annual_rate_percent: '0', start_date: '2026-09-01', note: '', icon: '', color: '',
      account_id: cash,
    },
  });
  call('add_debt_payment', { debtId: created.id, input: { payment_date: '2026-09-10', principal_rubles: '600', interest_rubles: '100', note: '' } });
  const txBefore = call<TxRow[]>('list_transactions', {}).length;
  const closed = call<{ status: string }>('add_debt_payment', { debtId: created.id, input: { payment_date: '2026-10-10', principal_rubles: '400', interest_rubles: '0', note: '' } });
  expect(closed.status === 'completed', 'полное погашение завершает запись');
  const debts = call<{ id: number; status: string }[]>('list_debts');
  expect(debts.find((d) => d.id === created.id)!.status !== 'active', 'завершённая запись не активна (уходит с главной)');
  const history = call<{ payment_type: string; principal_part_minor: number; interest_part_minor: number; total_minor: number; remaining_after_minor: number }[]>('list_debt_payments', { debtId: created.id });
  expect(history.length === 3, `история завершённой записи: ${history.length} движения`);
  const withInterest = history.find((p) => p.interest_part_minor > 0)!;
  expect(withInterest.principal_part_minor === 60_000 && withInterest.interest_part_minor === 10_000, 'разбивка тело/проценты сохранена');
  expect(withInterest.total_minor === 70_000 && withInterest.remaining_after_minor === 40_000, 'остаток после платежа сохранён');
  expect(call<TxRow[]>('list_transactions', {}).length === txBefore, 'автозавершение не удаляет операцию процентов');
  const archived = call<{ status: string }>('set_debt_archived', { id: created.id, archivedDate: '2026-11-01' });
  expect(archived.status === 'archived', 'запись архивирована');
  expect(call<unknown[]>('list_debt_payments', { debtId: created.id }).length === 3, 'история доступна в архиве');
  expect(call<TxRow[]>('list_transactions', {}).length === txBefore, 'архивация не удаляет связанные операции');
  call('delete_debt', { id: created.id });
  expect(call<TxRow[]>('list_transactions', {}).length === txBefore - 1, 'удаление записи убирает её операцию процентов');
});

// ---- 20. Разбивка платежа по кредиту: тело, проценты, остаток после ----
interface PaymentRow { payment_type: string; principal_part_minor: number; interest_part_minor: number; withdrawal_part_minor: number; total_minor: number; remaining_after_minor: number; account_delta_minor: number }
step('разбивка платежа: тело/проценты/остаток после и эффект на счёт', () => {
  const cash = call<{ id: number }[]>('list_accounts')[0].id;
  const credit = call<{ id: number }>('create_debt', {
    input: { kind: 'bank_credit', name: 'Разбивка', principal_rubles: '100000', annual_rate_percent: '12', start_date: '2026-01-15', note: '', icon: '', color: '', account_id: cash },
  });
  call('add_debt_payment', { debtId: credit.id, input: { payment_date: '2026-02-15', principal_rubles: '35000', interest_rubles: '10000', note: '' } });
  const history = call<PaymentRow[]>('list_debt_payments', { debtId: credit.id });
  const payment = history.find((p) => p.payment_type === 'payment')!;
  expect(payment.principal_part_minor === 3_500_000, `тело: ${payment.principal_part_minor}`);
  expect(payment.interest_part_minor === 1_000_000, `проценты: ${payment.interest_part_minor}`);
  expect(payment.total_minor === 4_500_000, `всего: ${payment.total_minor}`);
  expect(payment.remaining_after_minor === 6_500_000, `остаток после: ${payment.remaining_after_minor}`);
  expect(payment.account_delta_minor === -3_500_000, 'тело уменьшает счёт, проценты — отдельной операцией');
  call('delete_debt', { id: credit.id });
});

// ---- 21. Вклад: пополнение / проценты / снятие в истории ----
step('разбивка вклада: пополнение, капитализация, снятие', () => {
  const cash = call<{ id: number }[]>('list_accounts')[0].id;
  const dep = call<{ id: number }>('create_debt', {
    input: { kind: 'deposit', name: 'Разбивка вклада', principal_rubles: '100000', annual_rate_percent: '16', start_date: '2026-02-01', note: '', icon: '', color: '', account_id: cash },
  });
  call('add_debt_payment', { debtId: dep.id, input: { payment_date: '2026-03-01', principal_rubles: '50000', note: '' } });
  call('add_debt_payment', { debtId: dep.id, input: { payment_date: '2026-04-01', interest_rubles: '1333.33', note: '' } });
  call('add_debt_payment', { debtId: dep.id, input: { payment_date: '2026-05-01', withdrawal_rubles: '5000', note: '' } });
  const history = call<PaymentRow[]>('list_debt_payments', { debtId: dep.id });
  expect(history.length === 4, `движений вклада: ${history.length}`);
  expect(history[0].payment_type === 'withdrawal' && history[0].withdrawal_part_minor === 500_000 && history[0].remaining_after_minor === 14_633_333, 'снятие');
  expect(history[1].payment_type === 'interest' && history[1].interest_part_minor === 133_333 && history[1].account_delta_minor === 0, 'проценты капитализируются, счёт не двигают');
  expect(history[2].payment_type === 'topup' && history[2].principal_part_minor === 5_000_000 && history[2].account_delta_minor === -5_000_000, 'пополнение');
  call('delete_debt', { id: dep.id });
});

// ---- 22–24. Контроллер истории (frontend history.ts) поверх мок-команд ----
// Проверяет постраничную загрузку и обновление окна на месте после мутаций.
void (async () => {
  configureInvoke(async (cmd, args) => {
    const handler = handlers[cmd];
    if (!handler) throw new Error(`Нет команды ${cmd}`);
    return handler((args ?? {}) as Record<string, unknown>);
  });
  // The calendar works in local civil time, including around midnight.
  const today = todayIso();
  const food = call<{ id: number; name: string }[]>('list_categories').find((c) => c.name === 'Продукты')!.id;

  await astep('контроллер истории: первая страница, догрузка, итоги', async () => {
    await applyFilter({ ...DEFAULT_HISTORY_FILTER });
    await loadFirstPage();
    const full = call<TxRow[]>('list_transactions', {});
    expect(history.total === full.length, `total ${history.total} != ${full.length}`);
    expect(history.items.length === Math.min(HISTORY_PAGE_SIZE, full.length), 'первая страница = 50');
    expect(
      history.items.map((t) => t.id).join(',') === full.slice(0, history.items.length).map((t) => t.id).join(','),
      'порядок первой страницы как в полном списке',
    );
    await loadMore();
    expect(history.items.length === Math.min(HISTORY_PAGE_SIZE * 2, full.length), 'догрузка второй страницы');
    const ids = history.items.map((t) => t.id);
    expect(new Set(ids).size === ids.length, 'операции не двоятся при догрузке');
    const ft = call<{ income_minor: number; expense_minor: number }>('transactions_filter_totals', {});
    expect(history.incomeMinor === ft.income_minor && history.expenseMinor === ft.expense_minor, 'итоги окна = итоги фильтра');
  });

  await astep('контроллер истории: создание/правка/удаление обновляют окно на месте', async () => {
    await applyFilter({ ...DEFAULT_HISTORY_FILTER });
    await loadFirstPage();
    const before = history.total;
    // Предыдущие сценарии создают операции с фиксированными датами.
    const latest = history.items[0]?.date;
    const newest = latest && latest > today ? latest : today;
    const created = call<Transaction>('create_transaction', {
      input: { type: 'expense', category_id: food, amount_rubles: '77.77', date: newest, note: 'контроллер тест', account_id: null },
    });
    await applyCreated(created);
    expect(history.total === before + 1, 'total вырос после создания');
    expect(history.items[0]?.id === created.id, 'созданная операция — первая (свежая дата)');
    const updated = call<Transaction>('update_transaction', {
      id: created.id,
      input: { type: 'expense', category_id: food, amount_rubles: '88.88', date: newest, note: 'контроллер тест', account_id: null },
    });
    await applyUpdated(updated);
    expect(history.items.find((t) => t.id === created.id)?.amount_minor === 8888, 'сумма обновилась на месте');
    expect(history.total === before + 1, 'total не изменился при правке');
    call('delete_transaction', { id: created.id });
    await applyDeleted(created.id);
    expect(history.total === before, 'total вернулся после удаления');
    expect(!history.items.some((t) => t.id === created.id), 'строка убрана из окна');
  });

  await astep('контроллер истории: фильтр и пустой результат', async () => {
    await applyFilter({ ...DEFAULT_HISTORY_FILTER, type: 'expense', search: 'контроллер тест' });
    expect(history.total === 0 && history.items.length === 0, 'удалённая заметка не находится');
    await applyFilter({ ...DEFAULT_HISTORY_FILTER, type: 'expense' });
    const full = call<TxRow[]>('list_transactions', { filter: { type: 'expense' } });
    expect(history.total === full.length, 'total фильтра расходов');
    expect(history.items.every((t) => t.type === 'expense'), 'страница только расходы');
    await applyFilter({ ...DEFAULT_HISTORY_FILTER });
  });

  // ---------- Запланированные операции и календарь ----------

  // В исходном прогнозе могут быть платежи по ранее созданным кредитам.
  const forecastBefore = call<{ total_expense_minor: number }>('forecast_days', { days: 7 });
  let plannedId: number;
  await astep('календарь: запланированная операция создаётся и не меняет баланс', async () => {
    const cats = call<{ id: number; type: string; name: string }[]>('list_categories', {});
    const food = cats.find((c) => c.type === 'expense')!;
    const balanceBefore = (call<{ balance_minor: number }[]>('list_accounts', {}))
      .reduce((s, a) => s + a.balance_minor, 0);
    const created = call<{ id: number; effective_status: string; amount_minor: number }>(
      'create_planned',
      { input: { type: 'expense', title: 'Тестовая покупка', category_id: food.id, amount_rubles: '2500.50', account_id: null, due_date: today, note: '' } },
    );
    expect(created.effective_status === 'due', 'запись с датой сегодня — «наступило»');
    expect(created.amount_minor === 250050, 'сумма в копейках');
    const balanceAfter = (call<{ balance_minor: number }[]>('list_accounts', {}))
      .reduce((s, a) => s + a.balance_minor, 0);
    expect(balanceAfter === balanceBefore, 'план не двигает баланс');
    plannedId = created.id;
  });

  await astep('календарь: события сводятся из всех источников', async () => {
    const calendar = call<{ entries: { source: string; date: string; status: string }[] }>(
      'calendar_range',
      { dateFrom: today, dateTo: today },
    );
    const planned = calendar.entries.filter((e) => e.source === 'planned');
    expect(planned.length >= 1, 'запланированная операция в календаре');
    expect(planned.every((e) => e.status === 'due' || e.status === 'planned' || e.status === 'overdue'), 'статусы planned корректны');
    // Прогноз дня включает сумму запланированной операции в расход.
    const forecast = call<{ total_expense_minor: number; days: { date: string; expense_minor: number }[] }>(
      'forecast_days',
      { days: 7 },
    );
    const day = forecast.days.find((d) => d.date === today);
    expect(day && day.expense_minor >= 250050, 'прогноз учитывает план на сегодня');
    expect(forecast.total_expense_minor === forecastBefore.total_expense_minor + 250050, 'в прогноз добавлена точная сумма плана');
  });

  await astep('календарь: подтверждение создаёт фактическую операцию', async () => {
    const txBefore = call<Transaction[]>('list_transactions', {}).length;
    const confirmed = call<{ status: string; transaction_id: number | null }>('confirm_planned', { id: plannedId });
    expect(confirmed.status === 'done', 'запись стала выполненной');
    expect(confirmed.transaction_id != null, 'ссылка на фактическую операцию');
    const txAfter = call<Transaction[]>('list_transactions', {});
    expect(txAfter.length === txBefore + 1, 'фактическая операция создана');
    expect(txAfter.find(t => t.id === confirmed.transaction_id)?.date === today, 'дата подтверждения совпадает с местным днём');
    // Прогноз больше не учитывает выполненный план.
    const forecast = call<{ total_expense_minor: number }>('forecast_days', { days: 7 });
    const calendar = call<{ entries: { source: string; status: string }[] }>('calendar_range', { dateFrom: today, dateTo: today });
    const doneEntry = calendar.entries.find((e) => e.source === 'planned' && e.status === 'done');
    expect(doneEntry != null, 'выполненная запись видна в календаре');
    expect(forecast.total_expense_minor === forecastBefore.total_expense_minor, 'выполненный план вне прогноза');
  });

  // ---------- Шаблоны, правила, история изменений ----------

  await astep('шаблон: применяется в фактическую операцию', async () => {
    const cats = call<{ id: number; type: string; name: string }[]>('list_categories', {});
    const cafe = cats.find((c) => c.name === 'Кафе')!;
    const template = call<{ id: number; amount_minor: number | null }>('create_template', {
      input: { name: 'Кофе с собой', type: 'expense', category_id: cafe.id, account_id: null, amount_rubles: '350', note: 'утренний' },
    });
    expect(template.amount_minor === 35000, 'фиксированная сумма шаблона');
    const txBefore = call<Transaction[]>('list_transactions', {}).length;
    const applied = call<Transaction>('apply_template', { input: { template_id: template.id, date: today, amount_rubles: null } });
    expect(applied.amount_minor === 35000, 'сумма из шаблона');
    const txAfter = call<Transaction[]>('list_transactions', {});
    expect(txAfter.length === txBefore + 1, 'операция создана');
    // История: создание записано.
    const hist = call<{ action: string }[]>('transaction_history', { transactionId: applied.id });
    expect(hist.length === 1 && hist[0]!.action === 'created', 'снимок создания в журнале');
    call('delete_template', { id: template.id });
  });

  await astep('правило: подсказка приоритетнее истории', async () => {
    const cats = call<{ id: number; type: string; name: string }[]>('list_categories', {});
    const food = cats.find((c) => c.name === 'Продукты')!;
    const rule = call<{ id: number; is_active: boolean }>('create_categorization_rule', {
      input: { match_kind: 'note', pattern: 'метро', category_id: food.id, priority: 10 },
    });
    const hint = call<{ source: string; category_id: number } | null>('suggest_category', { txType: 'expense', note: 'проезд метро', accountId: null });
    expect(hint != null && hint.source === 'rule', 'подсказка по правилу');
    expect(hint != null && hint.category_id === food.id, 'категория из правила');
    call('set_categorization_rule_active', { id: rule.id, active: false });
    const hintOff = call<{ source: string } | null>('suggest_category', { txType: 'expense', note: 'проезд метро', accountId: null });
    expect(hintOff == null || hintOff.source === 'history', 'выключенное правило не подсказывает');
    call('delete_categorization_rule', { id: rule.id });
  });

  await astep('история: правка хранит прежние значения', async () => {
    const cats = call<{ id: number; type: string; name: string }[]>('list_categories', {});
    const food = cats.find((c) => c.name === 'Продукты')!;
    const tx = call<Transaction>('create_transaction', { input: { type: 'expense', category_id: food.id, amount_rubles: '100', date: today, note: 'журнал', account_id: null } });
    call<Transaction>('update_transaction', { id: tx.id, input: { type: 'expense', category_id: food.id, amount_rubles: '250', date: today, note: 'журнал', account_id: null } });
    const hist = call<{ action: string; snapshot: string }[]>('transaction_history', { transactionId: tx.id });
    expect(hist.length >= 2, 'создание и правка в журнале');
    expect(hist[0]!.action === 'updated', 'свежая запись — правка');
    expect(hist[0]!.snapshot.includes('10000'), 'снимок хранит сумму до правки');
    call('delete_transaction', { id: tx.id });
    const after = call<{ action: string }[]>('transaction_history', { transactionId: tx.id });
    expect(after[0]!.action === 'deleted', 'удаление записано');
  });

  if (failures.length) {
    console.error(`MOCK SMOKE FAILED: ${failures.length}/${stepNo} шагов упало`);
    process.exit(1);
  } else {
    console.log(`MOCK SMOKE OK: ${stepNo}/${stepNo} шагов пройдено`);
  }
})();
