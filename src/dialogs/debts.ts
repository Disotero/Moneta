/**
 * dialogs/debts.ts — долги, кредиты и вклады (П-4).
 *
 * Менеджер показывает кредиты и вклады с остатками, историей платежей;
 * редактор создаёт запись, форма платежа вносит оплату по кредиту или
 * пополнение вклада.
 */

import { openPanelModal } from './modal';
import { confirmDialog } from './confirm';
import { api, type Debt, type DebtKind } from '../services/api';
import { store } from '../store';
import { $$, escapeHtml, renderIcons, toast } from '../ui';
import { formatDateFull, money, todayIso } from '../format';

const KIND_LABELS: Record<DebtKind, string> = {
  credit: 'Кредит / долг',
  deposit: 'Вклад',
};

/** Менеджер долгов и вкладов. */
export function debtsManagerDialog(onChanged: () => void): void {
  openPanelModal(
    'Долги, кредиты и вклады',
    `<div class="category-admin">
       <div id="debtsList" class="admin-category-list"></div>
       <button class="primary-button wide" id="debtAdd"><i data-lucide="plus"></i> Новый кредит или вклад</button>
       <p class="dialog-text small muted">Кредит гасится платежами: часть в тело долга, часть — проценты. Вклад копит проценты по ставке.</p>
     </div>`,
  );
  const el = document.body.lastElementChild as HTMLElement;

  const redraw = () => {
    api.listDebts().then((debts) => {
      const box = el.querySelector('#debtsList')!;
      box.innerHTML = debts.length
        ? debts
            .map((d) => {
              const sub = d.kind === 'credit'
                ? `Остаток долга ${money(d.remaining_rubles)} из ${money(d.principal_rubles)} · ставка ${d.annual_rate_percent.toFixed(1).replace('.', ',')}%${d.payment_minor ? ` · платёж ${money(d.payment_minor / 100)}` : ''}${d.next_payment_date && !d.is_closed ? ` · платеж ${formatDateFull(d.next_payment_date)}` : ''}`
                : `Вклад ${money(d.principal_rubles)} · ставка ${d.annual_rate_percent.toFixed(1).replace('.', ',')}% · проценты ${money(d.accrued_interest_minor / 100)}`;
              return `<div class="admin-category-row debt-row ${d.is_closed ? 'rule-paused' : ''}" data-id="${d.id}">
                <span class="transaction-icon" style="color:var(--${d.color});background:color-mix(in srgb, var(--${d.color}) 16%, var(--bg4))"><i data-lucide="${escapeHtml(d.icon)}"></i></span>
                <span class="admin-category-name">${escapeHtml(d.name)}
                  <small class="rule-sub">${KIND_LABELS[d.kind]} · ${sub}${d.is_closed ? ' · закрыт' : ''}</small>
                </span>
                <button class="icon-button" data-pay title="${d.kind === 'credit' ? 'Внести платёж' : 'Пополнить вклад'}"><i data-lucide="${d.kind === 'credit' ? 'banknote' : 'plus'}"></i></button>
                <button class="icon-button" data-toggle title="${d.is_closed ? 'Открыть' : 'Закрыть'}"><i data-lucide="${d.is_closed ? 'rotate-ccw' : 'check'}"></i></button>
                <button class="icon-button" data-edit title="Изменить"><i data-lucide="pencil"></i></button>
                <button class="icon-button" data-del title="Удалить"><i data-lucide="trash-2"></i></button>
              </div>`;
            })
            .join('')
        : '<div class="empty-state"><i data-lucide="landmark"></i>Кредитов и вкладов пока нет</div>';
      renderIcons(el);
    }).catch((err: unknown) => {
      toast(err instanceof Error ? err.message : 'Не удалось загрузить записи');
    });
  };
  redraw();

  el.querySelector('#debtAdd')?.addEventListener('click', async () => {
    const created = await debtEditor(null);
    if (created) {
      redraw();
      onChanged();
    }
  });

  el.querySelector('#debtsList')?.addEventListener('click', async (e) => {
    const row = (e.target as HTMLElement).closest('.debt-row') as HTMLElement | null;
    if (!row) return;
    const id = Number(row.dataset.id);
    const action = (e.target as HTMLElement).closest('[data-edit],[data-del],[data-pay],[data-toggle]') as HTMLElement | null;
    if (!action) return;
    const debts = await api.listDebts().catch(() => []);
    const debt = debts.find((d) => d.id === id);
    if (!debt) return;

    try {
      if (action.hasAttribute('data-pay')) {
        const updated = await debtPaymentDialog(debt);
        if (updated) {
          redraw();
          onChanged();
        }
      } else if (action.hasAttribute('data-toggle')) {
        const updated = await api.setDebtClosed(debt.id, !debt.is_closed);
        toast(updated.is_closed ? 'Запись закрыта' : 'Запись снова в работе');
        redraw();
        onChanged();
      } else if (action.hasAttribute('data-edit')) {
        const updated = await debtEditor(debt);
        if (updated) {
          redraw();
          onChanged();
        }
      } else if (action.hasAttribute('data-del')) {
        const ok = await confirmDialog(
          `Удалить «${debt.name}» вместе с историей платежей?`,
          'Удалить',
        );
        if (!ok) return;
        await api.deleteDebt(debt.id);
        toast('Запись удалена');
        redraw();
        onChanged();
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось изменить запись');
    }
  });
}

/** Редактор кредита/вклада (создание/изменение). */
export async function debtEditor(existing: Debt | null): Promise<boolean> {
  return new Promise((resolve) => {
    const kind: DebtKind = existing?.kind ?? 'credit';
    const handle = openPanelModal(
      existing ? 'Изменение записи' : 'Новый кредит или вклад',
      `<form id="debtForm">
         <div class="segmented type-switch" id="debtKind">
           <button type="button" class="${kind === 'credit' ? 'selected' : ''}" data-kind="credit">Кредит / долг</button>
           <button type="button" class="${kind === 'deposit' ? 'selected' : ''}" data-kind="deposit">Вклад</button>
         </div>
         <label class="field-label" for="debtName">Название</label>
         <input id="debtName" class="dialog-input" type="text" maxlength="60" required placeholder="Например, Ипотека" value="${existing ? escapeHtml(existing.name) : ''}">
         <div class="form-two">
           <label><span class="field-label">Сумма, ₽</span><div class="amount-input-wrap"><input id="debtPrincipal" type="number" min="0.01" step="0.01" placeholder="0" required value="${existing ? String(existing.principal_rubles) : ''}"><span>₽</span></div></label>
           <label><span class="field-label">Ставка, % в год</span><input id="debtRate" type="number" min="0" max="100" step="0.1" placeholder="0" value="${existing ? String(existing.annual_rate_percent) : ''}"></label>
         </div>
         <div class="form-two">
           <label><span class="field-label">Дата открытия</span><input id="debtStart" type="date" required value="${existing?.start_date ?? todayIso()}"></label>
           <label id="debtDayWrap"><span class="field-label">День платежа</span><input id="debtDay" type="number" min="1" max="31" step="1" placeholder="15" value="${existing?.payment_day ?? ''}"></label>
         </div>
         <div class="form-two" id="debtPaymentWrap">
           <label><span class="field-label">Обязательный платёж, ₽</span><input id="debtPayment" type="number" min="0.01" step="0.01" placeholder="0" value="${existing?.payment_minor ? String(existing.payment_minor / 100) : ''}"></label>
           <label><span class="field-label">Счёт оплаты</span><select id="debtAccount" class="dialog-select"><option value="">Не привязан</option>${store.accounts.filter((a) => !a.is_archived).map((a) => `<option value="${a.id}" ${existing?.account_id === a.id ? 'selected' : ''}>${escapeHtml(a.name)}</option>`).join('')}</select></label>
         </div>
         <label class="field-label" for="debtNote">Комментарий</label>
         <input id="debtNote" class="dialog-input" type="text" maxlength="500" placeholder="Необязательно" value="${existing ? escapeHtml(existing.note) : ''}">
         <button class="primary-button wide submit-button" type="submit">${existing ? 'Сохранить' : 'Создать'}</button>
       </form>`,
    );
    const el = document.body.lastElementChild as HTMLElement;
    let selectedKind: DebtKind = kind;

    const syncKindFields = () => {
      // У вклада нет дня платежа и обязательного платежа.
      el.querySelector('#debtDayWrap')?.classList.toggle('hidden', selectedKind === 'deposit');
      el.querySelector('#debtPaymentWrap')?.classList.toggle('hidden', selectedKind === 'deposit');
    };
    syncKindFields();

    el.querySelector('#debtKind')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-kind]') as HTMLElement | null;
      if (!btn) return;
      selectedKind = btn.dataset.kind as DebtKind;
      $$('#debtKind button', el).forEach((b) => b.classList.toggle('selected', b === btn));
      syncKindFields();
    });

    el.querySelector('#debtForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = (el.querySelector('#debtName') as HTMLInputElement).value.trim();
      const principal = (el.querySelector('#debtPrincipal') as HTMLInputElement).value.trim();
      const rate = (el.querySelector('#debtRate') as HTMLInputElement).value.trim();
      const start = (el.querySelector('#debtStart') as HTMLInputElement).value;
      const dayRaw = (el.querySelector('#debtDay') as HTMLInputElement).value.trim();
      const paymentRaw = (el.querySelector('#debtPayment') as HTMLInputElement).value.trim();
      const accountRaw = (el.querySelector('#debtAccount') as HTMLSelectElement).value;
      const note = (el.querySelector('#debtNote') as HTMLInputElement).value.trim();
      if (!name || !principal || !start) {
        toast('Заполните название, сумму и дату');
        return;
      }
      const input = {
        kind: selectedKind,
        name,
        principal_rubles: principal,
        annual_rate_percent: rate || '0',
        start_date: start,
        payment_day: selectedKind === 'credit' && dayRaw ? Number(dayRaw) : null,
        payment_rubles: selectedKind === 'credit' && paymentRaw ? paymentRaw : null,
        note,
        icon: selectedKind === 'credit' ? 'landmark' : 'piggy-bank',
        color: selectedKind === 'credit' ? 'red' : 'green',
        account_id: accountRaw ? Number(accountRaw) : null,
      };
      try {
        if (existing) {
          await api.updateDebt(existing.id, input);
          toast('Запись обновлена');
        } else {
          await api.createDebt(input);
          toast('Запись создана');
        }
        handle.close();
        resolve(true);
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Не удалось сохранить запись');
      }
    });
  });
}

/** Платёж по кредиту / пополнение вклада. */
export async function debtPaymentDialog(debt: Debt): Promise<boolean> {
  const isCredit = debt.kind === 'credit';
  return new Promise((resolve) => {
    const handle = openPanelModal(
      isCredit ? `Платёж по «${debt.name}»` : `Пополнение «${debt.name}»`,
      `<form id="debtPayForm">
         <p class="dialog-text small">${isCredit
           ? `Остаток долга: <b>${money(debt.remaining_rubles)}</b>. Разделите платёж на часть в тело долга и проценты.`
           : `На вкладе: <b>${money(debt.principal_rubles)}</b>, накоплено процентов: <b>${money(debt.accrued_interest_minor / 100)}</b>.`}</p>
         <div class="form-two">
           <label><span class="field-label">${isCredit ? 'В тело долга, ₽' : 'Пополнение, ₽'}</span><div class="amount-input-wrap"><input id="payPrincipal" type="number" min="0.01" step="0.01" placeholder="0" required><span>₽</span></div></label>
           <label>${isCredit ? '<span class="field-label">Проценты, ₽</span><input id="payInterest" type="number" min="0" step="0.01" placeholder="0">' : '<span class="field-label">Начисленные проценты, ₽</span><input id="payInterest" type="number" min="0" step="0.01" placeholder="0">'}</label>
         </div>
         <label class="field-label" for="payDate">Дата</label>
         <input id="payDate" type="date" required value="${todayIso()}">
         <label class="field-label" for="payNote">Комментарий</label>
         <input id="payNote" class="dialog-input" type="text" maxlength="500" placeholder="Необязательно">
         <button class="primary-button wide submit-button" type="submit">Внести</button>
       </form>`,
    );
    const el = document.body.lastElementChild as HTMLElement;

    // Подсказка: обязательный платёж — хорошая отправная точка.
    if (isCredit && debt.payment_minor) {
      (el.querySelector('#payPrincipal') as HTMLInputElement).value = String(debt.payment_minor / 100);
    }

    el.querySelector('#debtPayForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const principal = (el.querySelector('#payPrincipal') as HTMLInputElement).value.trim();
      const interest = (el.querySelector('#payInterest') as HTMLInputElement).value.trim();
      const date = (el.querySelector('#payDate') as HTMLInputElement).value;
      const note = (el.querySelector('#payNote') as HTMLInputElement).value.trim();
      if (!principal || !date) {
        toast('Укажите сумму и дату');
        return;
      }
      try {
        const updated = await api.addDebtPayment(debt.id, {
          payment_date: date,
          principal_rubles: principal,
          interest_rubles: interest || '0',
          note,
        });
        toast(
          updated.is_closed
            ? `Долг «${debt.name}» полностью погашен!`
            : isCredit
              ? `Остаток долга: ${money(updated.remaining_rubles)}`
              : 'Вклад пополнен',
        );
        handle.close();
        resolve(true);
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Не удалось внести платёж');
      }
    });
  });
}
