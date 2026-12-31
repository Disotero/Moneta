/**
 * dialogs/debts.ts — долги, займы и вклады: активные записи и архив (v5).
 *
 * Единая точка добавления: сначала выбор типа (банковский кредит, «я
 * должен», «мне должны», вклад), затем минимальный набор полей — остальное
 * в свёрнутом блоке и необязательно. Менеджер разделён на вкладки
 * «Активные» и «Архив»: архив хранит завершённые и архивированные записи
 * бессрочно, с поиском, фильтром по типу и полной историей движений.
 */

import { openPanelModal } from './modal';
import { confirmDialog } from './confirm';
import { api, type Debt, type DebtKind, type DebtPayment } from '../services/api';
import { store } from '../store';
import { $$, escapeHtml, renderIcons, toast } from '../ui';
import { formatDateFull, money, parseMinor, todayIso } from '../format';

const KIND_LABELS: Record<DebtKind, string> = {
  bank_credit: 'Банковский кредит',
  personal_debt: 'Я должен',
  receivable: 'Мне должны',
  deposit: 'Вклад',
};

const KIND_HINTS: Record<DebtKind, string> = {
  bank_credit: 'Кредит в банке: полученные деньги приходят на счёт, платежи делятся на тело и проценты',
  personal_debt: 'Долг человеку: полученные деньги — приход на счёт, возврат не считается расходом',
  receivable: 'Займ другу: выдача уменьшает счёт, возврат и проценты — приход',
  deposit: 'Накопительный счёт: пополнения и снятия двигают счёт, проценты капитализируются',
};

const KIND_ICONS: Record<DebtKind, string> = {
  bank_credit: 'landmark',
  personal_debt: 'hand-coins',
  receivable: 'handshake',
  deposit: 'piggy-bank',
};

const KIND_COLORS: Record<DebtKind, string> = {
  bank_credit: 'red',
  personal_debt: 'red',
  receivable: 'blue',
  deposit: 'green',
};

/** Название с контрагентом для личных долгов и займов. */
function debtTitle(d: Debt): string {
  const person = d.person ? ` — ${escapeHtml(d.person)}` : '';
  return `${escapeHtml(d.name)}${person}`;
}

/** Подпись строки: остаток/сумма, ставка, платёж, следующая дата. */
function debtSub(d: Debt): string {
  const rate = d.annual_rate_percent > 0
    ? ` · ставка ${d.annual_rate_percent.toFixed(1).replace('.', ',')}%`
    : '';
  if (d.kind === 'deposit') {
    return `Вклад ${money(d.remaining_rubles)} · внесено ${money(d.paid_principal_minor / 100)} · проценты ${money(d.accrued_interest_minor / 100)}${rate}`;
  }
  const parts = [`Остаток ${money(d.remaining_rubles)} из ${money(d.principal_rubles)}`];
  if (d.payment_minor) parts.push(`платёж ${money(d.payment_minor / 100)}`);
  if (d.next_payment_date) parts.push(`до платежа ${formatDateFull(d.next_payment_date)}`);
  if (rate) parts.push(rate.replace(/^ · /, ''));
  return parts.filter(Boolean).join(' · ');
}

/** Кнопка-действие в строке записи. */
function actionButton(action: string, icon: string, title: string): string {
  return `<button class="icon-button" data-action="${action}" title="${title}"><i data-lucide="${icon}"></i></button>`;
}

/** Строка активной записи. */
function activeRowMarkup(d: Debt): string {
  const icon = `<span class="transaction-icon" style="color:var(--${d.color});background:color-mix(in srgb, var(--${d.color}) 16%, var(--bg4))"><i data-lucide="${escapeHtml(d.icon)}"></i></span>`;
  const payIcon = d.kind === 'deposit' ? 'plus' : 'banknote';
  const payTitle = d.kind === 'deposit' ? 'Пополнить / снять / проценты' : 'Внести платёж';
  const completeTitle = d.kind === 'deposit' ? 'Вклад закрыт' : 'Долг выплачен';
  return `<div class="admin-category-row debt-row" data-id="${d.id}">
    ${icon}
    <span class="admin-category-name">${debtTitle(d)}
      <small class="rule-sub">${KIND_LABELS[d.kind]} · ${debtSub(d)}</small>
    </span>
    ${actionButton('history', 'history', 'История движений')}
    ${actionButton('pay', payIcon, payTitle)}
    ${actionButton('complete', 'check', completeTitle)}
    ${actionButton('archive', 'archive', 'В архив')}
    ${actionButton('edit', 'pencil', 'Изменить')}
    ${actionButton('delete', 'trash-2', 'Удалить')}
  </div>`;
}

/** Строка архивной записи: даты, итоги, восстановление. */
function archiveRowMarkup(d: Debt): string {
  const icon = `<span class="transaction-icon" style="color:var(--${d.color});background:color-mix(in srgb, var(--${d.color}) 16%, var(--bg4))"><i data-lucide="${escapeHtml(d.icon)}"></i></span>`;
  const closedLabel = d.status === 'completed' ? 'Завершена' : 'В архиве';
  const closedDate = d.closed_at ?? d.archived_at;
  const dates = `с ${formatDateFull(d.start_date)}${closedDate ? ` по ${formatDateFull(closedDate)}` : ''}`;
  const totals = d.kind === 'deposit'
    ? `внесено ${money(d.paid_principal_minor / 100)} · проценты ${money(d.accrued_interest_minor / 100)} · снято ${money(d.withdrawn_minor / 100)}`
    : `выплачено ${money(d.total_paid_minor / 100)}${d.remaining_minor > 0 ? ` · остаток ${money(d.remaining_rubles)}` : ' · долг закрыт'}`;
  return `<div class="admin-category-row debt-row rule-paused" data-id="${d.id}">
    ${icon}
    <span class="admin-category-name">${debtTitle(d)}
      <small class="rule-sub">${KIND_LABELS[d.kind]} · ${dates} · ${totals} · ${closedLabel}</small>
    </span>
    ${actionButton('history', 'history', 'Карточка и история')}
    ${actionButton('restore', 'rotate-ccw', 'Вернуть в работу')}
    ${actionButton('delete', 'trash-2', 'Удалить')}
  </div>`;
}

/** Менеджер: вкладки «Активные» и «Архив». */
export function debtsManagerDialog(
  onChanged: () => void,
  initialTab: 'active' | 'archive' = 'active',
): void {
  openPanelModal(
    'Долги, займы и вклады',
    `<div class="segmented type-switch" id="debtsTabs">
       <button type="button" class="${initialTab === 'active' ? 'selected' : ''}" data-tab="active">Активные</button>
       <button type="button" class="${initialTab === 'archive' ? 'selected' : ''}" data-tab="archive">Архив</button>
     </div>
     <div id="debtsTabBody"></div>`,
  );
  const el = document.body.lastElementChild as HTMLElement;
  let tab: 'active' | 'archive' = initialTab;
  let search = '';
  let kindFilter = '';

  const redraw = () => {
    const body = el.querySelector('#debtsTabBody') as HTMLElement;
    api.listDebts().then((debts) => {
      const active = debts.filter((d) => d.status === 'active');
      const archive = debts.filter((d) => d.status !== 'active');
      if (tab === 'active') {
        body.innerHTML = `
          <div class="category-admin">
            <div class="admin-category-list">
              ${active.map(activeRowMarkup).join('') || '<div class="empty-state"><i data-lucide="landmark"></i>Активных записей нет</div>'}
            </div>
            <button class="primary-button wide" data-action="add"><i data-lucide="plus"></i> Добавить запись</button>
            <p class="dialog-text small muted">Единое добавление: выберите тип и заполните минимум полей. Завершённые записи уходят в архив автоматически.</p>
          </div>`;
      } else {
        body.innerHTML = `
          <div class="category-admin">
            <div class="form-two archive-filters">
              <input id="archiveSearch" class="dialog-input" type="search" placeholder="Поиск по названию и человеку" value="${escapeHtml(search)}">
              <select id="archiveKind" class="dialog-select">
                <option value="">Все типы</option>
                ${(Object.keys(KIND_LABELS) as DebtKind[]).map((k) => `<option value="${k}" ${kindFilter === k ? 'selected' : ''}>${KIND_LABELS[k]}</option>`).join('')}
              </select>
            </div>
            <div class="admin-category-list">
              ${archive
                .filter((d) => {
                  const q = search.trim().toLowerCase();
                  const byQuery = !q || d.name.toLowerCase().includes(q) || d.person.toLowerCase().includes(q);
                  const byKind = !kindFilter || d.kind === kindFilter;
                  return byQuery && byKind;
                })
                .map(archiveRowMarkup)
                .join('') || '<div class="empty-state"><i data-lucide="archive"></i>Архив пуст</div>'}
            </div>
            <p class="dialog-text small muted">Архив хранит завершённые и архивированные записи бессрочно: суммы, даты и полная история движений остаются доступны.</p>
          </div>`;
        (el.querySelector('#archiveSearch') as HTMLInputElement | null)?.addEventListener('input', (e) => {
          search = (e.target as HTMLInputElement).value;
          const list = el.querySelector('.admin-category-list') as HTMLElement | null;
          if (!list) return;
          const filtered = archive.filter((d) => {
            const q = search.trim().toLowerCase();
            const byQuery = !q || d.name.toLowerCase().includes(q) || d.person.toLowerCase().includes(q);
            const byKind = !kindFilter || d.kind === kindFilter;
            return byQuery && byKind;
          });
          list.innerHTML = filtered.map(archiveRowMarkup).join('') || '<div class="empty-state"><i data-lucide="archive"></i>Ничего не найдено</div>';
          renderIcons(el);
        });
        el.querySelector('#archiveKind')?.addEventListener('change', (e) => {
          kindFilter = (e.target as HTMLSelectElement).value;
          redraw();
        });
      }
      renderIcons(el);
    }).catch((err: unknown) => {
      toast(err instanceof Error ? err.message : 'Не удалось загрузить записи');
    });
  };

  el.querySelector('#debtsTabs')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-tab]') as HTMLElement | null;
    if (!btn) return;
    tab = btn.dataset.tab as 'active' | 'archive';
    $$('#debtsTabs button', el).forEach((b) => b.classList.toggle('selected', b === btn));
    redraw();
  });

  const refresh = () => {
    redraw();
    onChanged();
  };

  el.querySelector('#debtsTabBody')?.addEventListener('click', async (e) => {
    const actionEl = (e.target as HTMLElement).closest('[data-action]') as HTMLElement | null;
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    if (action === 'add') {
      const created = await addDebtWizardDialog();
      if (created) refresh();
      return;
    }
    const row = actionEl.closest('.debt-row') as HTMLElement | null;
    if (!row) return;
    const id = Number(row.dataset.id);
    const debts = await api.listDebts().catch(() => [] as Debt[]);
    const debt = debts.find((d) => d.id === id);
    if (!debt) return;
    try {
      if (action === 'pay') {
        const updated = await debtPaymentDialog(debt);
        if (updated) refresh();
      } else if (action === 'complete') {
        const ok = await confirmDialog(
          `Отметить «${debt.name}» как завершённую${debt.remaining_minor > 0 ? `, хотя остаток ${money(debt.remaining_rubles)}?` : '?'}`,
          'Завершить',
        );
        if (!ok) return;
        const updated = await api.setDebtCompleted(debt.id);
        toast(updated.status === 'completed' ? 'Запись завершена и ушла в архивный раздел' : 'Готово');
        refresh();
      } else if (action === 'archive') {
        const ok = await confirmDialog(
          debt.remaining_minor > 0
            ? `Архивировать «${debt.name}» с остатком ${money(debt.remaining_rubles)}? Долг не считается выплаченным.`
            : `Архивировать «${debt.name}»?`,
          'Архивировать',
        );
        if (!ok) return;
        await api.setDebtArchived(debt.id);
        toast('Запись в архиве');
        refresh();
      } else if (action === 'restore') {
        const ok = await confirmDialog(
          `Вернуть «${debt.name}» в работу? История движений сохранится.`,
          'Вернуть',
        );
        if (!ok) return;
        const updated = await api.reopenDebt(debt.id);
        toast(updated.status === 'active' ? 'Запись снова в работе' : 'Запись восстановлена как завершённая');
        refresh();
      } else if (action === 'edit') {
        const updated = await debtEditor(debt);
        if (updated) refresh();
      } else if (action === 'history') {
        await debtDetailsDialog(debt, refresh);
      } else if (action === 'delete') {
        const ok = await confirmDialog(
          `Удалить «${debt.name}» вместе со всей историей и связанными операциями процентов?`,
          'Удалить',
        );
        if (!ok) return;
        await api.deleteDebt(debt.id);
        toast('Запись удалена');
        refresh();
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось изменить запись');
    }
  });

  redraw();
}

// ---------- Единое добавление: выбор типа → минимальные поля ----------

/** Экран выбора типа и форма с минимальным набором полей. */
export async function addDebtWizardDialog(): Promise<boolean> {
  return new Promise((resolve) => {
    let kind: DebtKind | null = null;
    const handle = openPanelModal(
      'Новая запись',
      `<div id="debtWizard">
         <p class="dialog-text small">Что добавляем?</p>
         <div class="debt-type-grid">
           ${(Object.keys(KIND_LABELS) as DebtKind[])
             .map(
               (k) => `<button type="button" class="debt-type-tile" data-kind="${k}">
                 <span class="transaction-icon" style="color:var(--${KIND_COLORS[k]});background:color-mix(in srgb, var(--${KIND_COLORS[k]}) 16%, var(--bg4))"><i data-lucide="${KIND_ICONS[k]}"></i></span>
                 <b>${KIND_LABELS[k]}</b>
                 <small>${KIND_HINTS[k]}</small>
               </button>`,
             )
             .join('')}
         </div>
       </div>`,
      () => resolve(false),
    );
    const el = document.body.lastElementChild as HTMLElement;
    renderIcons(el);

    el.querySelector('.debt-type-grid')?.addEventListener('click', (e) => {
      const tile = (e.target as HTMLElement).closest('[data-kind]') as HTMLElement | null;
      if (!tile) return;
      kind = tile.dataset.kind as DebtKind;
      handle.close();
      void debtEditor(null, kind).then((created) => resolve(created));
    });
  });
}

/** Форма создания/изменения записи с полями под выбранный тип. */
export async function debtEditor(existing: Debt | null, presetKind?: DebtKind): Promise<boolean> {
  return new Promise((resolve) => {
    const kind: DebtKind = existing?.kind ?? presetKind ?? 'bank_credit';
    const isDeposit = kind === 'deposit';
    const isLoan = kind === 'bank_credit';
    const isPerson = kind === 'personal_debt' || kind === 'receivable';
    const handle = openPanelModal(
      existing ? `Изменение: ${debtTitle(existing)}` : `Новая запись: ${KIND_LABELS[kind]}`,
      `<form id="debtForm">
         ${existing
           ? `<div class="segmented type-switch" id="debtKind">
                ${(Object.keys(KIND_LABELS) as DebtKind[])
                  .map((k) => `<button type="button" class="${k === kind ? 'selected' : ''}" data-kind="${k}">${KIND_LABELS[k]}</button>`)
                  .join('')}
              </div>`
           : ''}
         <label class="field-label" for="debtName">${isDeposit ? 'Название вклада' : isLoan ? 'Название кредита' : 'Название записи'}</label>
         <input id="debtName" class="dialog-input" type="text" maxlength="60" required placeholder="Например, ${isDeposit ? 'Вклад Сбер' : isLoan ? 'Ипотека' : 'Долг Сергею'}" value="${existing ? escapeHtml(existing.name) : ''}">
         ${isPerson
           ? `<label class="field-label" for="debtPerson">${kind === 'personal_debt' ? 'Кому должен' : 'Кто должен'}</label>
              <input id="debtPerson" class="dialog-input" type="text" maxlength="60" placeholder="Имя человека" value="${existing ? escapeHtml(existing.person) : ''}">`
           : ''}
         <div class="form-two">
           <label><span class="field-label">${isDeposit ? 'Сумма вклада, ₽' : 'Сумма долга, ₽'}</span><div class="amount-input-wrap"><input id="debtPrincipal" type="number" min="0.01" step="0.01" placeholder="0" required value="${existing ? String(existing.principal_rubles) : ''}"><span>₽</span></div></label>
           <label><span class="field-label">Дата ${isDeposit ? 'открытия' : 'получения'}</span><input id="debtStart" type="date" required value="${existing?.start_date ?? todayIso()}"></label>
         </div>
         <div class="form-two" id="debtRateWrap">
           <label><span class="field-label">Ставка, % в год</span><input id="debtRate" type="number" min="0" max="100" step="0.1" placeholder="0" value="${existing ? String(existing.annual_rate_percent) : ''}"></label>
         </div>
         <div class="form-two" id="debtScheduleWrap">
           <label><span class="field-label">День платежа</span><input id="debtDay" type="number" min="1" max="31" step="1" placeholder="15" value="${existing?.payment_day ?? ''}"></label>
           <label><span class="field-label">Обязательный платёж, ₽</span><input id="debtPayment" type="number" min="0.01" step="0.01" placeholder="0" value="${existing?.payment_minor ? String(existing.payment_minor / 100) : ''}"></label>
         </div>
         <label class="field-label" for="debtAccount">Счёт учёта</label>
         <select id="debtAccount" class="dialog-select"><option value="">Не привязан (только история записи)</option>${store.accounts
           .filter((a) => !a.is_archived)
           .map((a) => `<option value="${a.id}" ${existing?.account_id === a.id ? 'selected' : ''}>${escapeHtml(a.name)}</option>`)
           .join('')}</select>
         <details class="debt-extra" ${existing ? '' : 'open'}>
           <summary>Дополнительные условия</summary>
           <label class="field-label" for="debtNote">Комментарий</label>
           <input id="debtNote" class="dialog-input" type="text" maxlength="500" placeholder="Необязательно" value="${existing ? escapeHtml(existing.note) : ''}">
         </details>
         <p class="dialog-text small muted">${KIND_HINTS[kind]}.</p>
         <button class="primary-button wide submit-button" type="submit">${existing ? 'Сохранить' : 'Создать'}</button>
       </form>`,
      () => resolve(false),
    );
    const el = document.body.lastElementChild as HTMLElement;
    let selectedKind: DebtKind = kind;

    const syncKindFields = () => {
      // Ставка видна у кредита и вклада; график платежей — у кредита
      // (в свёрнутых условиях для личных долгов).
      const isDep = selectedKind === 'deposit';
      const isCredit = selectedKind === 'bank_credit';
      el.querySelector('#debtRateWrap')?.classList.toggle('hidden', false);
      el.querySelector('#debtScheduleWrap')?.classList.toggle('hidden', !isCredit);
      el.querySelector('#debtPerson')?.closest('label')?.classList.toggle('hidden', isDep || isCredit);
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
      const start = (el.querySelector('#debtStart') as HTMLInputElement).value;
      const person = (el.querySelector('#debtPerson') as HTMLInputElement | null)?.value.trim() ?? '';
      const isPersonKind = selectedKind === 'personal_debt' || selectedKind === 'receivable';
      if (!name || !principal || !start) {
        toast('Заполните название, сумму и дату');
        return;
      }
      if (isPersonKind && !person) {
        toast('Укажите имя человека');
        return;
      }
      const rate = (el.querySelector('#debtRate') as HTMLInputElement).value.trim();
      const dayRaw = (el.querySelector('#debtDay') as HTMLInputElement | null)?.value.trim() ?? '';
      const paymentRaw = (el.querySelector('#debtPayment') as HTMLInputElement | null)?.value.trim() ?? '';
      const accountRaw = (el.querySelector('#debtAccount') as HTMLSelectElement).value;
      const note = (el.querySelector('#debtNote') as HTMLInputElement).value.trim();
      const input = {
        kind: selectedKind,
        name,
        person: isPersonKind ? person : '',
        principal_rubles: principal,
        annual_rate_percent: rate || '0',
        start_date: start,
        payment_day: selectedKind !== 'deposit' && dayRaw ? Number(dayRaw) : null,
        payment_rubles: selectedKind !== 'deposit' && paymentRaw ? paymentRaw : null,
        note,
        icon: KIND_ICONS[selectedKind],
        color: KIND_COLORS[selectedKind],
        account_id: accountRaw ? Number(accountRaw) : null,
      };
      try {
        if (existing) {
          await api.updateDebt(existing.id, input);
          toast('Запись обновлена');
        } else {
          await api.createDebt(input);
          toast(`${KIND_LABELS[selectedKind]}: запись создана`);
        }
        handle.close();
        resolve(true);
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Не удалось сохранить запись');
      }
    });
  });
}

// ---------- Платёж по записи ----------

/** Подсказка обязательного платежа: это общая сумма, а не только тело. */
function paymentHint(d: Debt): string {
  if (d.kind === 'deposit') {
    const lastOp = ''; // предлагается ниже, после загрузки истории
    void lastOp;
    return `На вкладе: <b>${money(d.remaining_rubles)}</b>, начислено процентов: <b>${money(d.accrued_interest_minor / 100)}</b>.`;
  }
  const required = d.payment_minor
    ? `Обязательный платёж ${money(d.payment_minor / 100)} — общая сумма: распределите её между телом и процентами. `
    : '';
  return `${required}Остаток долга: <b>${money(d.remaining_rubles)}</b>.`;
}

/** Простые проценты от последнего движения до сегодня (подсказка). */
function suggestInterest(d: Debt, lastDate: string | null): number {
  if (d.annual_rate_bp <= 0) return 0;
  const base = lastDate && lastDate > d.start_date ? lastDate : d.start_date;
  const days = Math.max(0, Math.round((Date.parse(todayIso()) - Date.parse(base)) / 86_400_000));
  return Math.round((d.remaining_minor * d.annual_rate_bp * days) / (100 * 100 * 365));
}

/** Платёж/движение по записи с полями под её тип. */
export async function debtPaymentDialog(debt: Debt): Promise<boolean> {
  return new Promise((resolve) => {
    const isDeposit = debt.kind === 'deposit';
    const handle = openPanelModal(
      isDeposit ? `Вклад «${debt.name}»` : `Платёж: ${debtTitle(debt)}`,
      `<form id="debtPayForm">
         <p class="dialog-text small">${paymentHint(debt)}</p>
         ${isDeposit
           ? `<div class="segmented type-switch" id="depositAction">
                <button type="button" class="selected" data-op="topup">Пополнить</button>
                <button type="button" data-op="withdrawal">Снять</button>
                <button type="button" data-op="interest">Проценты</button>
              </div>`
           : ''}
         <div class="form-two">
           <label><span class="field-label" id="payAmountLabel">${isDeposit ? 'Сумма, ₽' : debt.kind === 'bank_credit' ? 'В тело долга, ₽' : debt.kind === 'personal_debt' ? 'Возвращаю, ₽' : 'Вернули, ₽'}</span><div class="amount-input-wrap"><input id="payPrincipal" type="number" min="0.01" step="0.01" placeholder="0"><span>₽</span></div></label>
           ${!isDeposit
             ? `<label><span class="field-label">${debt.kind === 'receivable' ? 'Проценты полученные, ₽' : 'Проценты (расход), ₽'}</span><input id="payInterest" type="number" min="0" step="0.01" placeholder="0"></label>`
             : ''}
         </div>
         <div class="form-two">
           <label><span class="field-label">Дата</span><input id="payDate" type="date" required value="${todayIso()}"></label>
           <label><span class="field-label">Счёт</span><select id="payAccount" class="dialog-select">${debt.account_id
             ? `<option value="">Счёт записи (${escapeHtml(debt.account_name ?? '')})</option>`
             : '<option value="">Без движения по счёту</option>'}${store.accounts
             .filter((a) => !a.is_archived)
             .map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`)
             .join('')}</select></label>
         </div>
         <label class="field-label" for="payNote">Комментарий</label>
         <input id="payNote" class="dialog-input" type="text" maxlength="500" placeholder="Необязательно">
         <p class="dialog-text small debt-pay-preview" id="payPreview"></p>
         <button class="primary-button wide submit-button" type="submit">${isDeposit ? 'Записать движение' : 'Внести платёж'}</button>
       </form>`,
      () => resolve(false),
    );
    const el = document.body.lastElementChild as HTMLElement;
    let op: 'topup' | 'withdrawal' | 'interest' = 'topup';

    // Живая разбивка платежа: тело / проценты / остаток после — из введённых
    // сумм в целых копейках. Формула не выдумывается: показываются фактически
    // введённые части и их эффект на остаток (модель — ручные платежи).
    const updatePreview = () => {
      const preview = el.querySelector('#payPreview') as HTMLElement | null;
      if (!preview) return;
      const principalRaw = (el.querySelector('#payPrincipal') as HTMLInputElement).value;
      const interestRaw = (el.querySelector('#payInterest') as HTMLInputElement | null)?.value ?? '';
      const principal = parseMinor(principalRaw) ?? 0;
      const interest = parseMinor(interestRaw) ?? 0;
      const remaining = debt.remaining_minor;
      if (isDeposit) {
        if (principal <= 0) {
          preview.textContent = op === 'topup' ? 'Введите сумму пополнения.' : op === 'withdrawal' ? 'Введите сумму снятия.' : 'Введите сумму начисленных процентов.';
        } else if (op === 'topup') {
          preview.innerHTML = `Пополнение <b>${money(principal / 100)}</b> · сумма вклада станет <b>${money((remaining + principal) / 100)}</b>`;
        } else if (op === 'withdrawal') {
          preview.innerHTML = principal > remaining
            ? `Снятие <b>${money(principal / 100)}</b> больше суммы вклада (${money(remaining / 100)}).`
            : `Снятие <b>${money(principal / 100)}</b> · останется <b>${money((remaining - principal) / 100)}</b>`;
        } else {
          preview.innerHTML = `Проценты <b>${money(principal / 100)}</b> капитализируются · сумма вклада станет <b>${money((remaining + principal) / 100)}</b> (счёт не меняется)`;
        }
        return;
      }
      if (principal === 0 && interest === 0) {
        preview.textContent = 'Введите суммы, чтобы увидеть разбивку платежа.';
        return;
      }
      const total = principal + interest;
      const after = Math.max(0, remaining - principal);
      const principalLabel = debt.kind === 'receivable' ? 'Вернули тело' : debt.kind === 'personal_debt' ? 'Возврат тела' : 'В тело долга';
      const interestLabel = debt.kind === 'receivable' ? 'проценты (доход)' : 'проценты (расход)';
      const parts = [
        `${principalLabel}: <b>${money(principal / 100)}</b>`,
        `${interestLabel}: <b>${money(interest / 100)}</b>`,
        `всего: <b>${money(total / 100)}</b>`,
        `остаток после: <b>${money(after / 100)}</b>`,
      ];
      const warn = principal > remaining ? ` <span class="negative">Тело больше остатка (${money(remaining / 100)}) — платёж не пройдёт.</span>` : '';
      preview.innerHTML = parts.join(' · ') + warn;
    };
    el.querySelector('#payPrincipal')?.addEventListener('input', updatePreview);
    el.querySelector('#payInterest')?.addEventListener('input', updatePreview);
    updatePreview();

    // Подсказка процентов по вкладу: от последнего движения до сегодня.
    if (isDeposit) {
      void api.listDebtPayments(debt.id).then((payments) => {
        const last = payments[0]?.payment_date ?? debt.start_date;
        const suggested = suggestInterest(debt, last);
        if (suggested > 0) {
          const hint = document.createElement('p');
          hint.className = 'dialog-text small muted';
          hint.id = 'interestHint';
          hint.textContent = `По ставке ${debt.annual_rate_percent.toFixed(1).replace('.', ',')}% с ${formatDateFull(last)} — примерно ${money(suggested / 100)} ₽. Подставить?`;
          hint.style.cursor = 'pointer';
          hint.addEventListener('click', () => {
            (el.querySelector('#payPrincipal') as HTMLInputElement).value = String(
              Math.round(suggested) / 100,
            );
          });
          el.querySelector('#debtPayForm')?.prepend(hint);
        }
      });
    }

    if (!isDeposit && debt.payment_minor) {
      // Обязательный платёж — общая сумма: подставляем её в тело только
      // как отправную точку, пользователь распределяет с процентами.
      const hint = document.createElement('p');
      hint.className = 'dialog-text small muted';
      hint.textContent = `Подсказка: платёж ${money(debt.payment_minor / 100)} включает проценты — в тело обычно уходит меньшая часть.`;
      el.querySelector('#debtPayForm')?.prepend(hint);
    }

    el.querySelector('#depositAction')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-op]') as HTMLElement | null;
      if (!btn) return;
      op = btn.dataset.op as 'topup' | 'withdrawal' | 'interest';
      $$('#depositAction button', el).forEach((b) => b.classList.toggle('selected', b === btn));
      const label = el.querySelector('#payAmountLabel') as HTMLElement;
      label.textContent = op === 'topup' ? 'Пополнение, ₽' : op === 'withdrawal' ? 'Снятие, ₽' : 'Начисленные проценты, ₽';
      updatePreview();
    });

    el.querySelector('#debtPayForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const principal = (el.querySelector('#payPrincipal') as HTMLInputElement).value.trim();
      const interest = (el.querySelector('#payInterest') as HTMLInputElement | null)?.value.trim() ?? '';
      const date = (el.querySelector('#payDate') as HTMLInputElement).value;
      const note = (el.querySelector('#payNote') as HTMLInputElement).value.trim();
      const accountRaw = (el.querySelector('#payAccount') as HTMLSelectElement | null)?.value ?? '';
      if (!date || (!principal && !interest && isDeposit)) {
        toast('Укажите сумму и дату');
        return;
      }
      try {
        const updated = await api.addDebtPayment(debt.id, {
          payment_date: date,
          principal_rubles: isDeposit ? (op === 'topup' ? principal : '') : principal || '',
          interest_rubles: isDeposit ? (op === 'interest' ? principal : '') : interest || '0',
          withdrawal_rubles: isDeposit && op === 'withdrawal' ? principal : '',
          account_id: accountRaw ? Number(accountRaw) : null,
          note,
        });
        if (updated.status === 'completed') {
          toast(
            debt.kind === 'deposit'
              ? `Вклад «${debt.name}» полностью снят — запись завершена`
              : `Долг «${debt.name}» полностью погашен — запись завершена`,
          );
        } else if (debt.kind === 'deposit') {
          toast(`Сумма вклада: ${money(updated.remaining_rubles)}`);
        } else {
          toast(`Остаток долга: ${money(updated.remaining_rubles)}`);
        }
        handle.close();
        resolve(true);
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Не удалось внести движение');
      }
    });
  });
}

// ---------- Карточка записи с полной историей ----------

/** Название движения в истории. */
function paymentTypeLabel(p: DebtPayment, kind: DebtKind): string {
  switch (p.payment_type) {
    case 'disbursement':
      return kind === 'bank_credit' ? 'Получение кредита' : kind === 'personal_debt' ? 'Получено в долг' : 'Выдано в долг';
    case 'payment':
      return kind === 'bank_credit' ? 'Платёж по кредиту' : kind === 'personal_debt' ? 'Возврат долга' : 'Возврат займа';
    case 'topup':
      return 'Пополнение вклада';
    case 'withdrawal':
      return 'Снятие';
    case 'interest':
      return 'Проценты';
    default:
      return 'Движение';
  }
}

/** Разбивка движения на части (тело/проценты/пополнение/снятие) — копейки. */
function paymentSplit(p: DebtPayment, kind: DebtKind): string {
  switch (p.payment_type) {
    case 'payment':
      return `тело ${money(p.principal_part_minor / 100)} · проценты ${money(p.interest_part_minor / 100)}`;
    case 'topup':
      return `пополнение ${money(p.principal_part_minor / 100)}`;
    case 'withdrawal':
      return `снятие ${money(p.withdrawal_part_minor / 100)}`;
    case 'interest':
      return `начислено ${money(p.interest_part_minor / 100)} (капитализация)`;
    case 'disbursement':
      return kind === 'receivable' ? `выдано ${money(p.principal_part_minor / 100)}` : `получено ${money(p.principal_part_minor / 100)}`;
    default:
      return '';
  }
}

/** Карточка: параметры, итоги и полная история движений (и для архива). */
export async function debtDetailsDialog(debt: Debt, onChanged: () => void): Promise<void> {
  let payments: DebtPayment[] = [];
  try {
    payments = await api.listDebtPayments(debt.id);
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Не удалось загрузить историю');
    return;
  }
  const isDeposit = debt.kind === 'deposit';
  const closedDate = debt.closed_at ?? debt.archived_at;
  const handle = openPanelModal(
    debtTitle(debt),
    `<div class="debt-card">
       <p class="dialog-text small">${KIND_LABELS[debt.kind]}${debt.person ? ` · ${escapeHtml(debt.person)}` : ''} · ${debt.status === 'active' ? 'в работе' : debt.status === 'completed' ? 'завершена' : 'в архиве'}${closedDate ? ` · ${formatDateFull(closedDate)}` : ''}</p>
       <div class="form-two">
         <div><span class="field-label">С ${formatDateFull(debt.start_date)}</span><b>${isDeposit ? `сумма вклада ${money(debt.principal_rubles)}` : `долг ${money(debt.principal_rubles)}`}</b></div>
         <div><span class="field-label">Ставка</span><b>${debt.annual_rate_percent.toFixed(1).replace('.', ',')}%</b></div>
       </div>
       <div class="form-two">
         <div><span class="field-label">${isDeposit ? 'Внесено / снято' : 'Выплачено тела / процентов'}</span><b>${isDeposit ? `${money(debt.paid_principal_minor / 100)} / ${money(debt.withdrawn_minor / 100)}` : `${money(debt.paid_principal_minor / 100)} / ${money(debt.paid_interest_minor / 100)}`}</b></div>
         <div><span class="field-label">${isDeposit ? 'Сумма вклада сейчас' : 'Остаток долга'}</span><b>${money(debt.remaining_rubles)}</b></div>
       </div>
       ${debt.account_name ? `<p class="dialog-text small muted">Счёт учёта: ${escapeHtml(debt.account_name)}</p>` : ''}
       <h3 class="debt-history-title">История движений</h3>
       <div class="debt-history-list">
         ${payments
           .map((p) => {
             const delta = p.account_delta_minor !== 0
               ? ` · счёт ${p.account_delta_minor > 0 ? '+' : '−'}${money(Math.abs(p.account_delta_minor) / 100)}`
               : '';
             const split = paymentSplit(p, debt.kind);
             const del = p.payment_type === 'disbursement' || (isDeposit && p.payment_type === 'topup' && p.payment_date === debt.start_date && p.principal_part_minor === debt.principal_minor)
               ? ''
               : `<button class="icon-button" data-del-payment="${p.id}" title="Удалить движение"><i data-lucide="trash-2"></i></button>`;
             return `<article class="transaction-row debt-history-row" data-payment="${p.id}">
               <span class="transaction-info"><b>${paymentTypeLabel(p, debt.kind)}</b><small>${formatDateFull(p.payment_date)}${p.note ? ` · ${escapeHtml(p.note)}` : ''}${split ? ` · ${split}` : ''}${delta} · остаток ${money(p.remaining_after_minor / 100)}</small></span>
               <strong class="transaction-amount ${p.account_delta_minor >= 0 ? 'positive' : 'negative'}">${money(p.total_minor / 100)}</strong>
               ${del}
             </article>`;
           })
           .join('') || '<div class="empty-state"><i data-lucide="history"></i>Движений пока нет</div>'}
       </div>
     </div>`,
  );
  const el = document.body.lastElementChild as HTMLElement;
  renderIcons(el);

  el.querySelector('.debt-history-list')?.addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest('[data-del-payment]') as HTMLElement | null;
    if (!btn) return;
    const ok = await confirmDialog('Удалить это движение? Связанная операция процентов тоже удалится.', 'Удалить');
    if (!ok) return;
    try {
      await api.deleteDebtPayment(Number(btn.dataset.delPayment));
      toast('Движение удалено');
      handle.close();
      onChanged();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось удалить движение');
    }
  });
}
