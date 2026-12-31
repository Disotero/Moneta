/**
 * dialogs/transaction-details.ts — детали операции/перевода с удалением
 * через undo-тост вместо диалога подтверждения.
 */

import { openPanelModal } from './modal';
import { confirmDialog } from './confirm';
import { store } from '../store';
import { api, type Transaction, type Transfer } from '../services/api';
import { formatDateFull, money } from '../format';
import { escapeHtml, renderIcons, toast, toastWithAction } from '../ui';

export function transactionDetails(
  t: Transaction,
  onEdit: (t: Transaction) => void,
  onDeleted: () => void | Promise<void>,
  /** Восстановление (undo): созданная операция возвращается в окно истории на месте. */
  onRestored?: (restored: Transaction) => void | Promise<void>,
): void {
  const handle = openPanelModal(
    'Детали операции',
    `<div class="details-grid">
       <div class="transaction-row">
         <span class="transaction-icon" style="color:var(--${t.color});background:color-mix(in srgb, var(--${t.color}) 16%, var(--bg4))"><i data-lucide="${escapeHtml(t.icon)}"></i></span>
         <span class="transaction-info"><b>${escapeHtml(t.category_name)}</b><small>${escapeHtml(formatDateFull(t.date))} · ${escapeHtml(t.account_name)}${t.note ? ` · ${escapeHtml(t.note)}` : ''}</small></span>
         <strong class="transaction-amount ${t.type === 'income' ? 'positive' : 'negative'}">${t.type === 'income' ? '+' : '−'}${money(t.amount_rubles)}</strong>
       </div>
     </div>
     <div class="dialog-buttons">
       <button class="secondary-button" data-edit><i data-lucide="pencil"></i> Изменить</button>
       <button class="danger-button" data-delete><i data-lucide="trash-2"></i> Удалить</button>
     </div>
     <div class="history-block" id="txHistoryBlock">
       <div class="section-title-row"><h3>История изменений</h3></div>
       <div id="txHistoryList"><p class="dialog-text small muted">Загрузка…</p></div>
     </div>`,
  );
  renderIcons();
  const el = document.body.lastElementChild as HTMLElement;

  // Журнал изменений (схема v7): снимки «как было» при создании/правке/удалении.
  void (async () => {
    const listHost = el.querySelector('#txHistoryList');
    if (!listHost) return;
    try {
      const entries = await api.transactionHistory(t.id);
      if (!entries.length) {
        listHost.innerHTML = `<p class="dialog-text small muted">Операция без изменений.</p>`;
        return;
      }
      const actionLabels: Record<string, string> = {
        created: 'создана',
        updated: 'изменена (состояние до правки)',
        deleted: 'удалена',
      };
      listHost.innerHTML = entries
        .slice(0, 10)
        .map((entry) => {
          let detail = '';
          try {
            const snapshot = JSON.parse(entry.snapshot) as Transaction;
            detail = `${formatDateFull(snapshot.date)} · ${escapeHtml(snapshot.category_name)} · ${money(snapshot.amount_rubles)}${snapshot.note ? ` · ${escapeHtml(snapshot.note)}` : ''}`;
          } catch {
            detail = '';
          }
          return `<div class="habit-row"><span><b>${actionLabels[entry.action] ?? entry.action}</b><small>${detail || entry.changed_at}</small></span></div>`;
        })
        .join('');
    } catch {
      listHost.innerHTML = `<p class="dialog-text small muted">История недоступна.</p>`;
    }
  })();
  el.querySelector('[data-edit]')?.addEventListener('click', () => {
    handle.close();
    onEdit(t);
  });
  el.querySelector('[data-delete]')?.addEventListener('click', async () => {
    const archived = store.accounts.some((account) => account.id === t.account_id && account.is_archived);
    if (archived && !await confirmDialog('Операция относится к архивному счёту. Отменить удаление будет нельзя.', 'Удалить операцию')) return;
    handle.close();
    try {
      await api.deleteTransaction(t.id);
      await onDeleted();
      const message = `Удалено: ${t.category_name} · ${money(t.amount_rubles)}`;
      if (archived) {
        toast(message);
        return;
      }
      toastWithAction(message, {
        label: 'Отменить',
        onClick: async () => {
          try {
            const restored = await api.createTransaction({
              type: t.type,
              category_id: t.category_id,
              amount_rubles: String(t.amount_rubles),
              date: t.date,
              note: t.note,
              account_id: t.account_id,
            });
            if (onRestored) await onRestored(restored);
            else await onDeleted();
          } catch {
            toastWithAction('Не удалось восстановить операцию', { label: 'Ок', onClick: () => undefined });
          }
        },
      });
    } catch (err) {
      toastWithAction(err instanceof Error ? err.message : 'Не удалось удалить операцию', { label: 'Ок', onClick: () => undefined });
    }
  });
}

/** Детали перевода: суммы, счета и удаление с отменой. */
export function transferDetails(x: Transfer, onDeleted: () => void | Promise<void>): void {
  const handle = openPanelModal(
    'Детали перевода',
    `<div class="details-grid">
       <div class="transaction-row">
         <span class="transaction-icon transfer"><i data-lucide="arrow-left-right"></i></span>
         <span class="transaction-info"><b>Перевод</b><small>${escapeHtml(formatDateFull(x.date))} · ${escapeHtml(x.from_account_name)} → ${escapeHtml(x.to_account_name)}${x.note ? ` · ${escapeHtml(x.note)}` : ''}</small></span>
         <strong class="transaction-amount transfer-amount">${money(x.amount_rubles)}</strong>
       </div>
     </div>
     <div class="dialog-buttons">
       <button class="secondary-button" data-close>Закрыть</button>
       <button class="danger-button" data-delete><i data-lucide="trash-2"></i> Удалить</button>
     </div>`,
  );
  renderIcons();
  const el = document.body.lastElementChild as HTMLElement;
  el.querySelector('[data-delete]')?.addEventListener('click', async () => {
    const archived = store.accounts.some((account) => account.is_archived && (account.id === x.from_account_id || account.id === x.to_account_id));
    if (archived && !await confirmDialog('Один из счетов перевода в архиве. Отменить удаление будет нельзя.', 'Удалить перевод')) return;
    handle.close();
    try {
      await api.deleteTransfer(x.id);
      await onDeleted();
      const message = `Удалён перевод: ${x.from_account_name} → ${x.to_account_name} · ${money(x.amount_rubles)}`;
      if (archived) {
        toast(message);
        return;
      }
      toastWithAction(message, {
        label: 'Отменить',
        onClick: async () => {
          try {
            await api.createTransfer({
              from_account_id: x.from_account_id,
              to_account_id: x.to_account_id,
              amount_rubles: String(x.amount_rubles),
              date: x.date,
              note: x.note,
            });
            await onDeleted();
          } catch {
            toastWithAction('Не удалось восстановить перевод', { label: 'Ок', onClick: () => undefined });
          }
        },
      });
    } catch (err) {
      toastWithAction(err instanceof Error ? err.message : 'Не удалось удалить перевод', { label: 'Ок', onClick: () => undefined });
    }
  });
}
