/**
 * dialogs/import-export.ts — отчёт импорта с распознаванием дубликатов
 * и выбор периода экспорта.
 */

import { openPanelModal } from './modal';
import { escapeHtml } from '../ui';
import { formatDate, money, todayIso } from '../format';
import type { ImportPreview } from '../services/api';

/** Сколько строк показывать в отчёте сразу; остальные — по кнопке. */
const REPORT_ROWS_VISIBLE = 60;

/** Одна строка превью импорта. */
type ImportRow = ImportPreview['valid_rows'][number];

/** Диалог-отчёт импорта CSV (Moneta или банка) с подтверждением.
 *
 * Перед применением пользователь видит каждую строку: точные дубликаты
 * уже существующих операций и повторов внутри файла сняты по умолчанию,
 * «возможные» совпадения отмечены, но их можно снять. Ничего не
 * импортируется без явного подтверждения; существующие операции не
 * изменяются и не удаляются.
 */
export function importReportDialog(
  preview: ImportPreview,
  onApply: (selected: ImportRow[]) => void,
): void {
  const rows = preview.valid_rows;
  const duplicates = rows.filter((r) => r.status === 'duplicate');
  const possible = rows.filter((r) => r.status === 'possible');
  const fresh = rows.filter((r) => !r.status || r.status === 'new');

  const rowMarkup = (row: ImportRow, index: number): string => {
    const kind = row.status === 'duplicate' ? 'duplicate' : row.status === 'possible' ? 'possible' : 'new';
    const checked = kind === 'duplicate' ? '' : ' checked';
    const badge =
      kind === 'duplicate'
        ? `<span class="import-badge dup">дубликат</span>`
        : kind === 'possible'
          ? `<span class="import-badge poss">похоже</span>`
          : '';
    const info = row.match_info ? `<small>${escapeHtml(row.match_info)}</small>` : '';
    return `<label class="import-row import-row-${kind}" data-row="${index}">
      <input type="checkbox" class="import-row-check" data-index="${index}"${checked}>
      <span class="import-row-main">
        <span class="import-row-line">${formatDate(row.date)} · ${escapeHtml(row.category_name)} · <b class="${row.tx_type === 'income' ? 'positive' : 'negative'}">${row.tx_type === 'income' ? '+' : '−'}${money(row.amount_rubles)}</b>${row.note ? ` · ${escapeHtml(row.note)}` : ''}${row.account ? ` · ${escapeHtml(row.account)}` : ''}</span>
        ${badge}${info}
      </span>
    </label>`;
  };

  const visibleRows = rows
    .slice(0, REPORT_ROWS_VISIBLE)
    .map(rowMarkup)
    .join('');
  const hiddenCount = rows.length - Math.min(rows.length, REPORT_ROWS_VISIBLE);

  const errorRows = errorsList(preview.errors);

  openPanelModal(
    'Импорт CSV',
    `<div class="import-report">
       <p class="dialog-text">Проверено <b>${rows.length}</b> строк: новых <b>${fresh.length}</b>${possible.length ? `, похоже на существующие <b>${possible.length}</b>` : ''}${duplicates.length ? `, точных дубликатов <b class="negative">${duplicates.length}</b>` : ''}.</p>
       ${duplicates.length || possible.length ? `<p class="dialog-text small">Дубликаты сняты галочкой — они уже есть в базе или в файле. Снимите или верните любые строки: импортируется только отмеченное, существующие операции не изменяются.</p>` : ''}
       ${preview.new_categories.length ? `<p class="dialog-text small">Будут созданы категории: ${preview.new_categories.map((c) => escapeHtml(c.name)).join(', ')}</p>` : ''}
       ${(preview.new_accounts ?? []).length ? `<p class="dialog-text small">Будут созданы счета: ${preview.new_accounts!.map((a) => escapeHtml(a)).join(', ')}</p>` : ''}
       ${preview.errors.length ? `<p class="dialog-text small negative">Пропущено строк с ошибками: ${preview.errors.length}${preview.errors.length > 8 ? ' (показаны первые 8)' : ''}</p><div class="import-errors">${errorRows}</div>` : ''}
       ${rows.length ? `<div class="import-rows" id="importRows">${visibleRows}</div>` : ''}
       ${hiddenCount > 0 ? `<button type="button" class="text-button" id="importShowAll">Показать все ${rows.length} строк</button>` : ''}
       <div class="dialog-buttons">
         <button class="secondary-button" data-cancel>Отмена</button>
         <button class="primary-button" data-apply>Импортировать <span id="importSelectedCount">${rows.length - duplicates.length}</span></button>
       </div>
     </div>`,
  );
  const el = document.body.lastElementChild as HTMLElement;

  const selectedCount = (): number =>
    el.querySelectorAll<HTMLInputElement>('.import-row-check:checked').length;
  const applyButton = el.querySelector('[data-apply]') as HTMLButtonElement;
  el.addEventListener('change', (e) => {
    const target = e.target as HTMLInputElement;
    if (target.classList.contains('import-row-check')) {
      el.querySelector('#importSelectedCount')!.textContent = String(selectedCount());
    }
  });

  el.querySelector('#importShowAll')?.addEventListener('click', (e) => {
    (e.currentTarget as HTMLElement).remove();
    el.querySelector('#importRows')!.innerHTML = rows.map(rowMarkup).join('');
  });
  el.querySelector('[data-cancel]')?.addEventListener('click', () => el.remove());
  applyButton.addEventListener('click', () => {
    const indexes = Array.from(el.querySelectorAll<HTMLInputElement>('.import-row-check:checked')).map(
      (input) => Number(input.dataset.index),
    );
    if (indexes.length === 0) return;
    el.remove();
    const selected = indexes
      .map((i) => rows[i])
      .filter((row): row is ImportRow => row !== undefined);
    onApply(selected);
  });
};

function errorsList(errors: { line: number; message: string }[]): string {
  return errors
    .slice(0, 8)
    .map((e) => `<div class="import-error-row">Строка ${e.line}: ${escapeHtml(e.message)}</div>`)
    .join('');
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
