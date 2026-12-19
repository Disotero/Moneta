/**
 * dialogs/transaction-details.ts — детали операции/перевода с удалением
 * через undo-тост вместо диалога подтверждения.
 */

import { openPanelModal } from './modal';
import { api, type Transaction, type Transfer } from '../services/api';
import { formatDateFull, money } from '../format';
import { escapeHtml, renderIcons, toastWithAction } from '../ui';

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
     </div>`,
  );
  renderIcons();
  const el = document.body.lastElementChild as HTMLElement;
  el.querySelector('[data-edit]')?.addEventListener('click', () => {
    handle.close();
    onEdit(t);
  });
  el.querySelector('[data-delete]')?.addEventListener('click', async () => {
    handle.close();
    // Удаление сразу + тост с отменой: меньше диалогов, быстрее поток.
    try {
      await api.deleteTransaction(t.id);
      await onDeleted();
      toastWithAction(`Удалено: ${t.category_name} · ${money(t.amount_rubles)}`, {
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
  el.querySelector('[data-close]')?.addEventListener('click', () => handle.close());
  el.querySelector('[data-delete]')?.addEventListener('click', async () => {
    handle.close();
    try {
      await api.deleteTransfer(x.id);
      await onDeleted();
      toastWithAction(`Удалён перевод: ${x.from_account_name} → ${x.to_account_name} · ${money(x.amount_rubles)}`, {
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
