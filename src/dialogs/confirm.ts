/**
 * dialogs/confirm.ts — подтверждение в стиле приложения.
 */

import { openPanelModal } from './modal';
import { escapeHtml } from '../ui';

export function confirmDialog(message: string, confirmLabel = 'Удалить'): Promise<boolean> {
  return new Promise((resolve) => {
    const handle = openPanelModal(
      'Подтверждение',
      `<p class="dialog-text">${escapeHtml(message)}</p>
       <div class="dialog-buttons">
         <button class="secondary-button" data-no>Отмена</button>
         <button class="danger-button" data-yes>${escapeHtml(confirmLabel)}</button>
       </div>`,
      () => resolve(false),
    );
    const el = document.body.lastElementChild as HTMLElement;
    el.querySelector('[data-no]')?.addEventListener('click', () => {
      handle.close();
      resolve(false);
    });
    el.querySelector('[data-yes]')?.addEventListener('click', () => {
      handle.close();
      resolve(true);
    });
  });
}
