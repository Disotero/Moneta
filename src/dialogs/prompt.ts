/**
 * dialogs/prompt.ts — ввод одного значения (лимит бюджета).
 */

import { openPanelModal } from './modal';
import { escapeHtml } from '../ui';

export function promptDialog(title: string, label: string, initial = ''): Promise<string | null> {
  return new Promise((resolve) => {
    const handle = openPanelModal(
      title,
      `<form id="promptForm">
         <label class="field-label" for="promptInput">${escapeHtml(label)}</label>
         <input id="promptInput" class="dialog-input" type="text" inputmode="decimal" value="${escapeHtml(initial)}" autofocus>
         <div class="dialog-buttons">
           <button type="button" class="secondary-button" data-no>Отмена</button>
           <button type="submit" class="primary-button">Сохранить</button>
         </div>
       </form>`,
    );
    const el = document.body.lastElementChild as HTMLElement;
    const input = el.querySelector('#promptInput') as HTMLInputElement;
    input.focus();
    input.select();
    el.querySelector('[data-no]')?.addEventListener('click', () => {
      handle.close();
      resolve(null);
    });
    el.querySelector('#promptForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const value = input.value.trim();
      handle.close();
      resolve(value);
    });
  });
}
