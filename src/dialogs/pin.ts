/**
 * dialogs/pin.ts — PIN-код: меню, ввод, установка и снятие.
 */

import { openPanelModal } from './modal';
import { api } from '../services/api';
import { toast } from '../ui';

/** Диалог ввода PIN (цифровой, скрытый ввод). */
export function pinPromptDialog(title: string, label: string): Promise<string | null> {
  return new Promise((resolve) => {
    const handle = openPanelModal(
      title,
      `<form id="pinForm">
         <label class="field-label" for="pinInput">${label}</label>
         <input id="pinInput" class="dialog-input" type="password" inputmode="numeric" autocomplete="off" maxlength="6" placeholder="4–6 цифр" autofocus>
         <div class="dialog-buttons">
           <button type="button" class="secondary-button" data-no>Отмена</button>
           <button type="submit" class="primary-button">Продолжить</button>
         </div>
       </form>`,
      () => resolve(null),
    );
    const el = document.body.lastElementChild as HTMLElement;
    const input = el.querySelector('#pinInput') as HTMLInputElement;
    input.focus();
    input.addEventListener('input', () => {
      input.value = input.value.replace(/\D/g, '');
    });
    el.querySelector('[data-no]')?.addEventListener('click', () => {
      handle.close();
      resolve(null);
    });
    el.querySelector('#pinForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const value = input.value.trim();
      handle.close();
      resolve(value);
    });
  });
}

/** Полный флоу установки/смены PIN-кода. */
export async function setPinFlow(hasPin: boolean): Promise<void> {
  let current: string | null | undefined;
  if (hasPin) {
    current = await pinPromptDialog('Смена PIN-кода', 'Текущий PIN-код');
    if (current === null) return;
  }
  const first = await pinPromptDialog('Новый PIN-код', 'Введите новый PIN (4–6 цифр)');
  if (first === null || !first) return;
  const second = await pinPromptDialog('Повторите PIN-код', 'Ещё раз тот же PIN');
  if (second === null) return;
  if (first !== second) {
    toast('PIN-коды не совпадают');
    return;
  }
  try {
    await api.pinSet(first, hasPin ? current ?? undefined : undefined);
    toast('PIN-код установлен');
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Не удалось установить PIN');
  }
}

/** Флоу удаления PIN-кода. */
export async function removePinFlow(): Promise<void> {
  const current = await pinPromptDialog('Удаление PIN-кода', 'Текущий PIN-код');
  if (current === null) return;
  try {
    await api.pinRemove(current);
    toast('PIN-код удалён');
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Неверный PIN-код');
  }
}

/** Меню PIN-кода: сменить / удалить / отмена. */
export function pinMenuDialog(): Promise<'set' | 'remove' | null> {
  return new Promise((resolve) => {
    const handle = openPanelModal(
      'PIN-код блокировки',
      `<p class="dialog-text">PIN запрашивается при запуске Moneta. При утере PIN снять блокировку можно только удалением файла базы — запомните его.</p>
       <div class="dialog-buttons pin-menu">
         <button class="secondary-button" data-no>Отмена</button>
         <button class="danger-button" data-remove>Удалить PIN</button>
         <button class="primary-button" data-set>Установить / сменить</button>
       </div>`,
      () => resolve(null),
    );
    const el = document.body.lastElementChild as HTMLElement;
    el.querySelector('[data-no]')?.addEventListener('click', () => {
      handle.close();
      resolve(null);
    });
    el.querySelector('[data-set]')?.addEventListener('click', () => {
      handle.close();
      resolve('set');
    });
    el.querySelector('[data-remove]')?.addEventListener('click', () => {
      handle.close();
      resolve('remove');
    });
  });
}
