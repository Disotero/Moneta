/**
 * dialogs/templates.ts — шаблоны операций: управление и применение.
 *
 * Шаблон хранит тип, категорию, счёт, фиксированную сумму (опционально)
 * и заметку. Применение открывает форму операции с предзаполненными
 * полями: пользователь видит итог и подтверждает сам — шаблон никогда
 * не создаёт операций молча.
 */

import { openPanelModal } from './modal';
import { escapeHtml, toast } from '../ui';
import { money } from '../format';
import { api, type OperationTemplate, type TemplateInput, type TxType } from '../services/api';
import { store, visibleCategories } from '../store';

export interface TemplatePrefill {
  type: TxType;
  category_id: number;
  account_id: number | null;
  amount_rubles: string | null;
  note: string;
}

/** Управление шаблонами: список, добавление, изменение, удаление.
 *  onApply открывает форму операции с предзаполнением. */
export function templatesDialog(onApply: (prefill: TemplatePrefill) => void): void {
  let body = '';
  const render = (templates: OperationTemplate[]): string => {
    if (!templates.length) {
      return `<p class="dialog-text small">Шаблонов нет. Добавьте шаблон для частой покупки — например «Кофе с собой» — и добавляйте операцию одним нажатием.</p>`;
    }
    return templates
      .map(
        (t) => `<div class="template-row" data-id="${t.id}">
          <span class="template-main">
            <b>${escapeHtml(t.name)}</b>
            <small>${escapeHtml(t.category_name)}${t.account_name ? ` · ${escapeHtml(t.account_name)}` : ''}${t.amount_rubles != null ? ` · ${money(t.amount_rubles)}` : ' · сумма спрашивается'}</small>
          </span>
          <span class="template-actions">
            <button class="text-button" data-apply="${t.id}">Применить</button>
            <button class="text-button" data-delete="${t.id}">Удалить</button>
          </span>
        </div>`,
      )
      .join('');
  };

  const handle = openPanelModal(
    'Шаблоны операций',
    `<div class="templates-manager">
       <div id="templateList">${body}</div>
       <form id="templateForm">
         <div class="segmented type-switch" id="templateTypeSwitch">
           <button type="button" class="selected" data-type="expense">Расход</button>
           <button type="button" data-type="income">Доход</button>
         </div>
         <label class="field-label" for="templateName">Имя шаблона</label>
         <input id="templateName" type="text" maxlength="60" placeholder="Например: Кофе с собой" required>
         <label class="field-label" for="templateCategory">Категория</label>
         <select id="templateCategory" class="dialog-input"></select>
         <label class="field-label" for="templateAccount">Счёт</label>
         <select id="templateAccount" class="dialog-input">${store.accounts
           .filter((a) => !a.is_archived)
           .map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`)
           .join('')}</select>
         <label class="field-label" for="templateAmount">Фиксированная сумма (необязательно)</label>
         <input id="templateAmount" type="text" inputmode="decimal" placeholder="350,00">
         <label class="field-label" for="templateNote">Комментарий</label>
         <input id="templateNote" type="text" placeholder="Необязательно">
         <div class="dialog-buttons">
           <button type="submit" class="primary-button">Добавить шаблон</button>
         </div>
       </form>
     </div>`,
  );
  const el = document.body.lastElementChild as HTMLElement;
  let currentType: TxType = 'expense';

  const categorySelect = el.querySelector('#templateCategory') as HTMLSelectElement;
  const fillCategories = (): void => {
    const cats = visibleCategories(currentType);
    categorySelect.innerHTML = cats
      .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
      .join('');
  };
  fillCategories();

  const reload = async (): Promise<void> => {
    const templates = await api.listTemplates();
    el.querySelector('#templateList')!.innerHTML = render(templates);
    el.querySelectorAll<HTMLButtonElement>('[data-apply]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = templates.find((t) => t.id === Number(btn.dataset.apply));
        if (!target) return;
        handle.close();
        onApply({
          type: target.type,
          category_id: target.category_id,
          account_id: target.account_id,
          amount_rubles: target.amount_rubles != null ? String(target.amount_rubles) : null,
          note: target.note,
        });
      });
    });
    el.querySelectorAll<HTMLButtonElement>('[data-delete]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api.deleteTemplate(Number(btn.dataset.delete));
          await reload();
        } catch (err) {
          toast(err instanceof Error ? err.message : 'Не удалось удалить шаблон');
        }
      });
    });
  };
  void reload();

  el.querySelectorAll<HTMLButtonElement>('#templateTypeSwitch button').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentType = (btn.dataset.type as TxType) ?? 'expense';
      el.querySelectorAll('#templateTypeSwitch button').forEach((b) =>
        b.classList.toggle('selected', b === btn),
      );
      fillCategories();
    });
  });

  el.querySelector('#templateForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input: TemplateInput = {
      name: (el.querySelector('#templateName') as HTMLInputElement).value,
      type: currentType,
      category_id: Number(categorySelect.value),
      account_id: Number((el.querySelector('#templateAccount') as HTMLSelectElement).value) || null,
      amount_rubles: (el.querySelector('#templateAmount') as HTMLInputElement).value,
      note: (el.querySelector('#templateNote') as HTMLInputElement).value,
    };
    try {
      await api.createTemplate(input);
      (el.querySelector('#templateName') as HTMLInputElement).value = '';
      (el.querySelector('#templateAmount') as HTMLInputElement).value = '';
      (el.querySelector('#templateNote') as HTMLInputElement).value = '';
      await reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось сохранить шаблон');
    }
  });
}
