/**
 * dialogs/accounts.ts — управление счетами и перевод между счетами.
 */

import { openPanelModal } from './modal';
import { confirmDialog } from './confirm';
import { api, type Account } from '../services/api';
import { store } from '../store';
import { $$, escapeHtml, renderIcons, toast } from '../ui';
import { money, todayIso } from '../format';

const ACCOUNT_ICONS = ['wallet', 'credit-card', 'banknote', 'piggy-bank', 'landmark', 'coins', 'smartphone'];
const ACCOUNT_COLORS = ['green', 'blue', 'purple', 'orange', 'red'];

function iconChip(color: string): string {
  return `color:var(--${color});background:color-mix(in srgb, var(--${color}) 16%, var(--bg4))`;
}

/** Меню управления счетами: список, добавление, перевод, архивация. */
export function accountsManagerDialog(onChanged: () => void): void {
  openPanelModal(
    'Счета и переводы',
    `<div class="category-admin">
       <div id="accountsList" class="admin-category-list"></div>
       <div class="dialog-buttons">
         <button class="secondary-button" id="transferOpen"><i data-lucide="arrow-left-right"></i> Перевод между счетами</button>
         <button class="primary-button" id="accountAdd"><i data-lucide="plus"></i> Новый счёт</button>
       </div>
       <p class="dialog-text small muted">Баланс счёта — доходы минус расходы плюс переводы. Архивация скрывает счёт, история сохраняется.</p>
     </div>`,
  );
  const el = document.body.lastElementChild as HTMLElement;

  const redraw = () => {
    api.listAccounts().then((accounts) => {
      store.accounts = accounts;
      const box = el.querySelector('#accountsList')!;
      box.innerHTML = accounts.length
        ? accounts
            .map(
              (a) => `<div class="admin-category-row ${a.is_archived ? 'rule-paused' : ''}" data-id="${a.id}">
                <span class="transaction-icon" style="${iconChip(a.color)}"><i data-lucide="${escapeHtml(a.icon)}"></i></span>
                <span class="admin-category-name">${escapeHtml(a.name)}
                  <small class="rule-sub">${money(a.balance_rubles)}${a.is_archived ? ' · архив' : ''}</small>
                </span>
                <button class="icon-button" data-archive title="${a.is_archived ? 'Вернуть из архива' : 'В архив'}"><i data-lucide="${a.is_archived ? 'archive-restore' : 'archive'}"></i></button>
                <button class="icon-button" data-edit title="Изменить"><i data-lucide="pencil"></i></button>
                <button class="icon-button" data-del title="Удалить"><i data-lucide="trash-2"></i></button>
              </div>`,
            )
            .join('')
        : '<div class="empty-state"><i data-lucide="wallet"></i>Счетов нет</div>';
      renderIcons(el);
    }).catch((err: unknown) => {
      toast(err instanceof Error ? err.message : 'Не удалось загрузить счета');
    });
  };
  redraw();

  el.querySelector('#accountAdd')?.addEventListener('click', async () => {
    const created = await accountEditor(null);
    if (created) {
      redraw();
      onChanged();
    }
  });

  el.querySelector('#transferOpen')?.addEventListener('click', async () => {
    const done = await transferDialog();
    if (done) {
      redraw();
      onChanged();
    }
  });

  el.querySelector('#accountsList')?.addEventListener('click', async (e) => {
    const row = (e.target as HTMLElement).closest('.admin-category-row') as HTMLElement | null;
    if (!row) return;
    const id = Number(row.dataset.id);
    const action = (e.target as HTMLElement).closest('[data-edit],[data-del],[data-archive]') as HTMLElement | null;
    if (!action) return;
    const accounts = await api.listAccounts().catch(() => [] as Account[]);
    const account = accounts.find((a) => a.id === id);
    if (!account) return;

    try {
      if (action.hasAttribute('data-edit')) {
        const updated = await accountEditor(account);
        if (updated) {
          redraw();
          onChanged();
        }
        return;
      }
      if (action.hasAttribute('data-archive')) {
        await api.setAccountArchived(account.id, !account.is_archived);
        toast(account.is_archived ? 'Счёт снова виден' : 'Счёт убран в архив');
        redraw();
        onChanged();
        return;
      }
      // data-del
      const check = await api.deleteAccountCheck(account.id);
      if (check.can_delete) {
        const ok = await confirmDialog(`Удалить счёт «${account.name}»?`);
        if (!ok) return;
        await api.deleteAccount(account.id);
        toast('Счёт удалён');
      } else {
        const ok = await confirmDialog(
          `Счёт «${account.name}» используется в ${check.usage_count} записях. Удалить нельзя — заархивировать?`,
          'В архив',
        );
        if (!ok) return;
        await api.setAccountArchived(account.id, true);
        toast('Счёт убран в архив');
      }
      redraw();
      onChanged();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось изменить счёт');
    }
  });
}

/** Редактор счёта (создание/изменение). */
export function accountEditor(existing: Account | null): Promise<boolean> {
  return new Promise((resolve) => {
    const handle = openPanelModal(
      existing ? 'Изменение счёта' : 'Новый счёт',
      `<form id="accountForm">
         <label class="field-label" for="accountName">Название</label>
         <input id="accountName" class="dialog-input" type="text" maxlength="40" required placeholder="Например, Карта Т-Банк" value="${existing ? escapeHtml(existing.name) : ''}">
         <label class="field-label">Иконка</label>
         <div class="category-picker" id="accountIconPicker">
           ${ACCOUNT_ICONS.map((ic, i) => `<button type="button" class="category-option ${(!existing && i === 0) || (existing && existing.icon === ic) ? 'selected' : ''}" data-icon="${ic}"><i data-lucide="${ic}"></i></button>`).join('')}
         </div>
         <label class="field-label">Цвет</label>
         <div class="category-picker" id="accountColorPicker">
           ${ACCOUNT_COLORS.map((c, i) => `<button type="button" class="category-option color-chip ${(!existing && i === 0) || (existing && existing.color === c) ? 'selected' : ''}" data-color="${c}"><span class="legend-dot ${c}" style="width:14px;height:14px"></span></button>`).join('')}
         </div>
         <button class="primary-button wide submit-button" type="submit">${existing ? 'Сохранить' : 'Создать счёт'}</button>
       </form>`,
      () => resolve(false),
    );
    const el = document.body.lastElementChild as HTMLElement;
    let icon: string = existing?.icon ?? ACCOUNT_ICONS[0] ?? 'wallet';
    let color: string = existing?.color ?? ACCOUNT_COLORS[0] ?? 'green';

    el.querySelector('#accountIconPicker')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-icon]') as HTMLElement | null;
      if (!btn) return;
      icon = btn.dataset.icon ?? icon;
      $$('[data-icon]', el).forEach((b) => b.classList.toggle('selected', b === btn));
    });
    el.querySelector('#accountColorPicker')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-color]') as HTMLElement | null;
      if (!btn) return;
      color = btn.dataset.color ?? color;
      $$('[data-color]', el).forEach((b) => b.classList.toggle('selected', b === btn));
    });

    el.querySelector('#accountForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = (el.querySelector('#accountName') as HTMLInputElement).value.trim();
      if (!name) return;
      try {
        if (existing) {
          await api.updateAccount(existing.id, { name, icon, color });
          toast('Счёт обновлён');
        } else {
          await api.createAccount({ name, icon, color });
          toast('Счёт создан');
        }
        handle.close();
        resolve(true);
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Не удалось сохранить счёт');
      }
    });
  });
}

/** Диалог перевода между счетами. */
export function transferDialog(defaultFrom: number | null = null): Promise<boolean> {
  return new Promise((resolve) => {
    const handle = openPanelModal(
      'Перевод между счетами',
      `<form id="transferForm">
         <label class="field-label" for="transferAmount">Сумма</label>
         <div class="amount-input-wrap"><input id="transferAmount" type="number" min="0.01" step="0.01" placeholder="0" required autofocus><span>₽</span></div>
         <label class="field-label">Со счёта</label>
         <div class="account-select" id="transferFrom"></div>
         <label class="field-label">На счёт</label>
         <div class="account-select" id="transferTo"></div>
         <div class="form-two">
           <label><span class="field-label">Дата</span><input id="transferDate" type="date" required value="${todayIso()}"></label>
           <label><span class="field-label">Комментарий</span><input id="transferNote" type="text" maxlength="500" placeholder="Необязательно"></label>
         </div>
         <button class="primary-button wide submit-button" type="submit">Перевести</button>
       </form>`,
      () => resolve(false),
    );
    const el = document.body.lastElementChild as HTMLElement;
    const accounts = store.accounts.filter((a) => !a.is_archived);
    let fromId = defaultFrom && accounts.some((a) => a.id === defaultFrom) ? defaultFrom : accounts[0]?.id ?? null;
    let toId = accounts.find((a) => a.id !== fromId)?.id ?? null;

    const draw = () => {
      const fromBox = el.querySelector('#transferFrom') as HTMLElement;
      const toBox = el.querySelector('#transferTo') as HTMLElement;
      const chip = (a: Account, selected: boolean) => `<button type="button" class="account-option ${selected ? 'selected' : ''}" data-account="${a.id}">
        <span class="transaction-icon" style="${iconChip(a.color)}"><i data-lucide="${escapeHtml(a.icon)}"></i></span>
        <b>${escapeHtml(a.name)}</b><small>${money(a.balance_rubles)}</small>
      </button>`;
      fromBox.innerHTML = accounts.map((a) => chip(a, a.id === fromId)).join('');
      toBox.innerHTML = accounts
        .filter((a) => a.id !== fromId)
        .map((a) => chip(a, a.id === toId))
        .join('');
      if (!toId && accounts.length > 1) toId = accounts.find((a) => a.id !== fromId)!.id;
      renderIcons(el);
    };
    draw();

    el.querySelector('#transferFrom')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-account]') as HTMLElement | null;
      if (!btn) return;
      fromId = Number(btn.dataset.account);
      if (toId === fromId) toId = accounts.find((a) => a.id !== fromId)?.id ?? null;
      draw();
    });
    el.querySelector('#transferTo')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-account]') as HTMLElement | null;
      if (!btn) return;
      toId = Number(btn.dataset.account);
      draw();
    });

    el.querySelector('#transferForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const amount = (el.querySelector('#transferAmount') as HTMLInputElement).value.trim();
      const date = (el.querySelector('#transferDate') as HTMLInputElement).value;
      const note = (el.querySelector('#transferNote') as HTMLInputElement).value.trim();
      if (fromId == null || toId == null) {
        toast('Нужны два разных счёта');
        return;
      }
      if (!date) {
        toast('Выберите дату перевода');
        return;
      }
      try {
        const created = await api.createTransfer({ from_account_id: fromId, to_account_id: toId, amount_rubles: amount, date, note });
        toast(`Перевод ${money(created.amount_rubles)}: ${created.from_account_name} → ${created.to_account_name}`);
        handle.close();
        resolve(true);
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Не удалось сделать перевод');
      }
    });
  });
}

/** Дата по умолчанию для новой операции. */
export const defaultDate = todayIso();
