/**
 * dialogs/planned.ts — создание и изменение запланированной операции
 * финансового календаря.
 *
 * Запланированная операция — ожидание, а не факт: создание не меняет
 * балансы и историю. Фактическая операция появляется только по кнопке
 * «Выполнить» в календаре (confirm на backend) или через регулярные правила.
 */

import { openPanelModal } from './modal';
import { escapeHtml, toast } from '../ui';
import { parseMinor, todayIso } from '../format';
import { api, type PlannedInput, type PlannedOperation, type TxType } from '../services/api';
import { store, visibleCategories } from '../store';

/** Диалог создания запланированной операции. */
export function createPlannedDialog(onSaved: () => void): void {
  plannedFormDialog(null, onSaved);
}

/** Диалог изменения существующей запланированной операции. */
export function editPlannedDialog(target: PlannedOperation, onSaved: () => void): void {
  plannedFormDialog(target, onSaved);
}

function plannedFormDialog(existing: PlannedOperation | null, onSaved: () => void): void {
  const today = todayIso();
  const defaultDue = existing?.due_date ?? today;
  const initialType: TxType = existing?.type ?? 'expense';
  const title = existing ? 'Изменить запись' : 'Запланировать операцию';

  const dialog = openPanelModal(
    title,
    `<form id="plannedForm">
       <div class="segmented type-switch" id="plannedTypeSwitch">
         <button type="button" class="${initialType === 'expense' ? 'selected' : ''}" aria-pressed="${initialType === 'expense'}" data-type="expense">Расход</button>
         <button type="button" class="${initialType === 'income' ? 'selected' : ''}" aria-pressed="${initialType === 'income'}" data-type="income">Доход</button>
       </div>
       <label class="field-label" for="plannedTitle">Что ожидается</label>
       <input id="plannedTitle" type="text" class="dialog-input" autofocus maxlength="80" placeholder="Например: аренда, зарплата, крупная покупка" value="${escapeHtml(existing?.title ?? '')}">
       <label class="field-label" for="plannedAmount">Сумма</label>
       <div class="amount-input-wrap"><input id="plannedAmount" type="text" inputmode="decimal" placeholder="0" required value="${existing ? existing.amount_rubles : ''}"><span>₽</span></div>
       <label class="field-label" for="plannedCategory">Категория</label>
       <select id="plannedCategory" class="dialog-input"></select>
       <label class="field-label" for="plannedAccount">Счёт</label>
       <select id="plannedAccount" class="dialog-input">${store.accounts
         .filter((a) => !a.is_archived)
         .map(
           (a) =>
             `<option value="${a.id}" ${existing?.account_id === a.id ? 'selected' : ''}>${escapeHtml(a.name)}</option>`,
         )
         .join('')}</select>
       <div class="form-two">
         <label><span class="field-label">Дата ожидания</span><input id="plannedDate" type="date" required value="${defaultDue}"></label>
         <label><span class="field-label">Комментарий</span><input id="plannedNote" type="text" placeholder="Необязательно" value="${escapeHtml(existing?.note ?? '')}"></label>
       </div>
       <p class="dialog-text small">Запись появится в календаре и в прогнозе. Фактическая операция создаётся только по кнопке «Выполнить».</p>
       <div class="dialog-buttons">
         <button type="button" class="secondary-button" data-cancel>Отмена</button>
         <button type="submit" class="primary-button">${existing ? 'Сохранить' : 'Запланировать'}</button>
       </div>
     </form>`,
  );
  const el = document.body.lastElementChild as HTMLElement;
  let currentType = initialType;

  const categorySelect = el.querySelector('#plannedCategory') as HTMLSelectElement;
  const fillCategories = (): void => {
    const cats = visibleCategories(currentType);
    categorySelect.innerHTML = cats
      .map(
        (c) =>
          `<option value="${c.id}" ${existing?.category_id === c.id ? 'selected' : ''}>${escapeHtml(c.name)}</option>`,
      )
      .join('');
    if (!categorySelect.value && cats.length) categorySelect.value = String(cats[0]!.id);
  };
  fillCategories();

  el.querySelectorAll<HTMLButtonElement>('#plannedTypeSwitch button').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentType = (btn.dataset.type as TxType) ?? 'expense';
      el.querySelectorAll('#plannedTypeSwitch button').forEach((button) => {
        button.classList.toggle('selected', button === btn);
        button.setAttribute('aria-pressed', String(button === btn));
      });
      fillCategories();
    });
  });

  el.querySelector('[data-cancel]')?.addEventListener('click', dialog.close);
  el.querySelector('#plannedForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const amountInput = el.querySelector('#plannedAmount') as HTMLInputElement;
    const titleInput = el.querySelector('#plannedTitle') as HTMLInputElement;
    const noteInput = el.querySelector('#plannedNote') as HTMLInputElement;
    const dateInput = el.querySelector('#plannedDate') as HTMLInputElement;
    const accountSelect = el.querySelector('#plannedAccount') as HTMLSelectElement;
    const submit = el.querySelector<HTMLButtonElement>('[type="submit"]')!;
    if (submit.disabled) return;
    const amount = parseMinor(amountInput.value);
    if (amount == null || amount <= 0) {
      toast('Введите положительную сумму в рублях с точностью до копеек');
      amountInput.focus();
      return;
    }
    const input: PlannedInput = {
      type: currentType,
      title: titleInput.value.trim(),
      category_id: Number(categorySelect.value),
      amount_rubles: String(amount / 100),
      account_id: accountSelect.value ? Number(accountSelect.value) : null,
      due_date: dateInput.value || today,
      note: noteInput.value.trim(),
    };
    submit.disabled = true;
    try {
      if (existing) {
        await api.updatePlanned(existing.id, input);
      } else {
        await api.createPlanned(input);
      }
      dialog.close();
      onSaved();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось сохранить запись');
    } finally {
      submit.disabled = false;
    }
  });

}
