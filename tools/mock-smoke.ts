/**
 * tools/mock-smoke.ts — смоук-сценарии долгов/займов/вкладов поверх
 * mock-backend: те же команды, что вызывает Tauri-фронтенд.
 *
 * Запуск: npm run mock-smoke
 * (esbuild бандлит файл в CJS и выполняет в Node с localStorage-заглушкой)
 */
import { createMockHandlers } from '../src/mock-backend';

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

if (failures.length) {
  console.error(`MOCK SMOKE FAILED: ${failures.length}/${stepNo} шагов упало`);
  process.exit(1);
} else {
  console.log(`MOCK SMOKE OK: ${stepNo}/${stepNo} шагов пройдено`);
}
