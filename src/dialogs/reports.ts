/**
 * dialogs/reports.ts — финансовые отчёты: месяц или год, PDF или CSV.
 *
 * PDF формируется локально на backend (genpdf + встроенный шрифт DejaVu):
 * сводка, помесячная динамика, структура расходов, крупнейшие траты,
 * обязательства и цели. CSV экспортирует те же секции текстом.
 */

import { openPanelModal } from './modal';
import { toast } from '../ui';
import { currentMonth } from '../format';
import { api } from '../services/api';

/** Диалог отчётов. pickSaveFile передаётся из main.ts (файловый диалог Tauri). */
export function reportsDialog(pickSaveFile: (ext: string[], defaultName: string) => Promise<string | null>): void {
  const month = currentMonth();
  const year = month.slice(0, 4);
  const dialog = openPanelModal(
    'Финансовые отчёты',
    `<div class="reports-dialog">
       <p class="dialog-text small">Отчёт собирается из ваших данных: сводка, помесячная динамика, структура расходов, крупнейшие траты, обязательства и цели. PDF — полноценный документ, CSV — те же данные для таблиц.</p>
       <label class="field-label" for="reportKind">Период</label>
       <select id="reportKind" class="dialog-input">
         <option value="month">Месяц</option>
         <option value="year">Год</option>
       </select>
       <label class="field-label" for="reportValue">Выбор периода</label>
       <input id="reportValue" class="dialog-input" type="month" value="${month}">
       <div class="dialog-buttons">
         <button class="secondary-button" data-format="csv">CSV</button>
         <button class="primary-button" data-format="pdf">PDF</button>
       </div>
     </div>`,
  );
  const el = document.body.lastElementChild as HTMLElement;

  const kindSelect = el.querySelector('#reportKind') as HTMLSelectElement;
  const valueInput = el.querySelector('#reportValue') as HTMLInputElement;
  const syncKind = (): void => {
    const kind = kindSelect.value as 'month' | 'year';
    if (kind === 'year') {
      valueInput.type = 'number';
      valueInput.value = year;
      valueInput.min = '1990';
      valueInput.max = '2200';
    } else {
      valueInput.type = 'month';
      valueInput.value = month;
    }
  };
  kindSelect.addEventListener('change', syncKind);

  el.querySelectorAll<HTMLButtonElement>('[data-format]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const format = (btn.dataset.format as 'pdf' | 'csv') ?? 'pdf';
      const kind = kindSelect.value as 'month' | 'year';
      const value = valueInput.value.trim();
      if (!value) {
        toast('Выберите период отчёта');
        return;
      }
      const ext = format === 'pdf' ? 'pdf' : 'csv';
      const defaultName = `moneta-report-${value}.${ext}`;
      const path = await pickSaveFile([ext], defaultName);
      if (!path) return;
      try {
        await api.exportReport(kind, value, format, path);
        dialog.close();
        toast(format === 'pdf' ? 'PDF-отчёт сохранён' : 'CSV-отчёт сохранён');
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Не удалось сформировать отчёт');
      }
    });
  });
}
