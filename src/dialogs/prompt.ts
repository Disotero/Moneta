/**
 * dialogs/prompt.ts — ввод одного значения (лимит бюджета, пароль копии).
 */

import { openPanelModal } from './modal';
import { escapeHtml } from '../ui';

/** Параметры поля ввода промпта. */
export interface PromptOptions {
  /** Скрывать ввод (пароль зашифрованной копии). */
  password?: boolean;
  /** Подсказка под полем. */
  hint?: string;
}

export function promptDialog(
  title: string,
  label: string,
  initial = '',
  options: PromptOptions = {},
): Promise<string | null> {
  return new Promise((resolve) => {
    const inputType = options.password ? 'password' : 'text';
    const hint = options.hint ? `<p class="dialog-text small">${escapeHtml(options.hint)}</p>` : '';
    const handle = openPanelModal(
      title,
      `<form id="promptForm">
         <label class="field-label" for="promptInput">${escapeHtml(label)}</label>
         <input id="promptInput" class="dialog-input" type="${inputType}" inputmode="${options.password ? 'text' : 'decimal'}" value="${escapeHtml(initial)}" autofocus>
         ${hint}
         <div class="dialog-buttons">
           <button type="button" class="secondary-button" data-no>Отмена</button>
           <button type="submit" class="primary-button">Сохранить</button>
         </div>
       </form>`,
      () => resolve(null),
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
