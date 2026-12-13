/**
 * dialogs/month-picker.ts — выбор месяца стрелками.
 */

import { openPanelModal } from './modal';

export function monthPickerDialog(current: string, onPick: (month: string) => void): void {
  const handle = openPanelModal(
    'Выбор месяца',
    `<div class="month-picker">
       <div class="dialog-buttons month-picker-row">
         <button class="secondary-button month-arrow" data-prev aria-label="Предыдущий месяц"><i data-lucide="chevron-left"></i></button>
         <b id="monthPickerLabel" class="month-picker-label"></b>
         <button class="secondary-button month-arrow" data-next aria-label="Следующий месяц"><i data-lucide="chevron-right"></i></button>
       </div>
       <div class="dialog-buttons">
         <button class="secondary-button" id="monthToday">Текущий месяц</button>
         <button class="primary-button" id="monthApply">Выбрать</button>
       </div>
     </div>`,
  );
  const el = document.body.lastElementChild as HTMLElement;
  let month = current;
  const label = el.querySelector('#monthPickerLabel') as HTMLElement;
  const redraw = () => {
    const parts = month.split('-').map(Number);
    const dt = new Date(parts[0]!, (parts[1] ?? 1) - 1, 15);
    const name = dt.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' });
    label.textContent = name.charAt(0).toUpperCase() + name.slice(1);
  };
  redraw();
  const shift = (delta: number) => {
    const parts = month.split('-').map(Number);
    const total = parts[0]! * 12 + (parts[1]! - 1) + delta;
    month = `${Math.floor(total / 12)}-${String(((total % 12) + 12) % 12 + 1).padStart(2, '0')}`;
    redraw();
  };
  const choose = () => {
    handle.close();
    onPick(month);
  };
  el.querySelector('[data-prev]')?.addEventListener('click', () => shift(-1));
  el.querySelector('[data-next]')?.addEventListener('click', () => shift(1));
  el.querySelector('#monthToday')?.addEventListener('click', () => {
    const now = new Date();
    month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    choose();
  });
  el.querySelector('#monthApply')?.addEventListener('click', choose);
  // Клик по самой метке месяца тоже подтверждает выбор.
  label.addEventListener('click', choose);
}
