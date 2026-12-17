/**
 * dialogs/import-export.ts — отчёт импорта и выбор периода экспорта.
 */

import { openPanelModal } from './modal';
import { escapeHtml } from '../ui';
import { todayIso } from '../format';

/** Диалог-отчёт импорта CSV (Moneta или банка) с подтверждением. */
export function importReportDialog(
  validCount: number,
  errors: { line: number; message: string }[],
  newCategories: { name: string }[],
  newAccounts: string[],
  onApply: () => void,
): void {
  const errorRows = errors
    .slice(0, 8)
    .map((e) => `<div class="import-error-row">Строка ${e.line}: ${escapeHtml(e.message)}</div>`)
    .join('');
  openPanelModal(
    'Импорт CSV',
    `<div class="import-report">
       <p class="dialog-text">Проверено. Готово к записи: <b>${validCount}</b>.</p>
       ${newCategories.length ? `<p class="dialog-text small">Будут созданы категории: ${newCategories.map((c) => escapeHtml(c.name)).join(', ')}</p>` : ''}
       ${newAccounts.length ? `<p class="dialog-text small">Будут созданы счета: ${newAccounts.map((a) => escapeHtml(a)).join(', ')}</p>` : ''}
       ${errors.length ? `<p class="dialog-text small negative">Пропущено строк с ошибками: ${errors.length}${errors.length > 8 ? ' (показаны первые 8)' : ''}</p><div class="import-errors">${errorRows}</div>` : ''}
       <div class="dialog-buttons">
         <button class="secondary-button" data-cancel>Отмена</button>
         <button class="primary-button" data-apply ${validCount === 0 ? 'disabled' : ''}>Импортировать ${validCount}</button>
       </div>
     </div>`,
  );
  const el = document.body.lastElementChild as HTMLElement;
  el.querySelector('[data-cancel]')?.addEventListener('click', () => el.remove());
  el.querySelector('[data-apply]')?.addEventListener('click', () => {
    if (validCount === 0) return;
    el.remove();
    onApply();
  });
}

/** Диалог выбора периода экспорта. Возвращает даты, 'all' или null (отмена). */
export function exportRangeDialog(): Promise<{ from: string; to: string } | 'all' | null> {
  return new Promise((resolve) => {
    const month = todayIso().slice(0, 7);
    const lastDay = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
    const handle = openPanelModal(
      'Экспорт CSV',
      `<form id="exportRangeForm">
         <p class="dialog-text">Экспортировать операции за период или за всё время.</p>
         <div class="form-two">
           <label><span class="field-label">С начала</span><input id="exportFrom" type="date" value="${month}-01"></label>
           <label><span class="field-label">По конец</span><input id="exportTo" type="date" value="${month}-${String(lastDay).padStart(2, '0')}"></label>
         </div>
         <div class="dialog-buttons">
           <button type="button" class="secondary-button" data-no>Отмена</button>
           <button type="button" class="secondary-button" data-all>Всё время</button>
           <button type="submit" class="primary-button">Экспортировать период</button>
         </div>
       </form>`,
    );
    const el = document.body.lastElementChild as HTMLElement;
    el.querySelector('[data-no]')?.addEventListener('click', () => {
      handle.close();
      resolve(null);
    });
    el.querySelector('[data-all]')?.addEventListener('click', () => {
      handle.close();
      resolve('all');
    });
    el.querySelector('#exportRangeForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const from = (el.querySelector('#exportFrom') as HTMLInputElement).value;
      const to = (el.querySelector('#exportTo') as HTMLInputElement).value;
      handle.close();
      resolve({ from, to });
    });
  });
}
