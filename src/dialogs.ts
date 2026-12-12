/**
 * dialogs.ts — модальные диалоги поверх существующей стилистики:
 * подтверждение удаления, детали/редактирование операции, управление
 * категориями, ввод значения. Используют существующие CSS-классы прототипа
 * плюс несколько дополнительных, добавленных в конец styles.css.
 */

import { api, type Category, type Transaction } from './services/api';
import { money, todayIso } from './format';
import { loadCore, store, visibleCategories } from './store';
import { $$, escapeHtml, renderIcons, toast } from './ui';

export interface ModalHandle {
  close(): void;
}

/** Общий каркас модального окна в стилистике прототипа. */
function openPanelModal(title: string, bodyHtml: string): ModalHandle {
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <section class="modal" role="dialog" aria-modal="true">
      <div class="modal-header"><h2>${escapeHtml(title)}</h2><button class="icon-button" data-close aria-label="Закрыть"><i data-lucide="x"></i></button></div>
      <div class="modal-body">${bodyHtml}</div>
    </section>`;
  document.body.appendChild(backdrop);
  renderIcons(backdrop);
  backdrop.querySelector('[data-close]')?.addEventListener('click', () => backdrop.remove());
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) backdrop.remove();
  });
  return {
    close: () => backdrop.remove(),
  };
}

/** confirm() в стиле приложения. */
export function confirmDialog(message: string, confirmLabel = 'Удалить'): Promise<boolean> {
  return new Promise((resolve) => {
    const handle = openPanelModal(
      'Подтверждение',
      `<p class="dialog-text">${escapeHtml(message)}</p>
       <div class="dialog-buttons">
         <button class="secondary-button" data-no>Отмена</button>
         <button class="danger-button" data-yes>${escapeHtml(confirmLabel)}</button>
       </div>`,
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

/** Показывает причину, по которой категорию нельзя удалить молча. */
export function moveTransactionsDialog(
  category: Category,
  usageCount: number,
  sameTypeCategories: Category[],
): Promise<{ moveTo: number | null } | null> {
  return new Promise((resolve) => {
    const options = sameTypeCategories
      .filter((c) => c.id !== category.id)
      .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
      .join('');
    const handle = openPanelModal(
      'Удаление категории',
      `<p class="dialog-text">Категория «${escapeHtml(category.name)}» используется в ${usageCount} ${plural(usageCount, 'операции', 'операциях', 'операциях')}. Перенести эти операции в другую категорию или отказаться от удаления?</p>
       ${options ? `<label class="field-label" for="moveTarget">Перенести в</label>
       <div class="form-two"><select id="moveTarget" class="dialog-select">${options}</select></div>` : '<p class="dialog-text small">Других категорий этого типа нет.</p>'}
       <div class="dialog-buttons">
         <button class="secondary-button" data-no>Отмена</button>
         <button class="danger-button" data-yes>Удалить и перенести</button>
       </div>`,
    );
    const el = document.body.lastElementChild as HTMLElement;
    el.querySelector('[data-no]')?.addEventListener('click', () => {
      handle.close();
      resolve(null);
    });
    el.querySelector('[data-yes]')?.addEventListener('click', () => {
      const target = (el.querySelector('#moveTarget') as HTMLSelectElement | null)?.value;
      handle.close();
      resolve({ moveTo: target ? Number(target) : null });
    });
  });
}

function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
  return many;
}

/** Экран деталей операции: данные + действия «Изменить» и «Удалить». */
export function transactionDetails(t: Transaction, onEdit: (t: Transaction) => void, onDeleted: () => void): void {
  const handle = openPanelModal(
    'Детали операции',
    `<div class="details-grid">
       <div class="transaction-row" style="cursor:default">
         <span class="transaction-icon ${t.type === 'income' ? 'income' : 'food'}"><i data-lucide="${escapeHtml(t.icon)}"></i></span>
         <span class="transaction-info"><b>${escapeHtml(t.category_name)}</b><small>${escapeHtml(t.date)}${t.note ? ` · ${escapeHtml(t.note)}` : ''}</small></span>
         <strong class="transaction-amount ${t.type === 'income' ? 'positive' : 'negative'}">${t.type === 'income' ? '+' : '−'}${money(t.amount_rubles)}</strong>
       </div>
     </div>
     <div class="dialog-buttons">
       <button class="secondary-button" data-edit><i data-lucide="pencil"></i> Изменить</button>
       <button class="danger-button" data-delete><i data-lucide="trash-2"></i> Удалить</button>
     </div>`,
  );
  const el = document.body.lastElementChild as HTMLElement;
  el.querySelector('[data-edit]')?.addEventListener('click', () => {
    handle.close();
    onEdit(t);
  });
  el.querySelector('[data-delete]')?.addEventListener('click', async () => {
    handle.close();
    const ok = await confirmDialog(`Удалить операцию «${t.category_name}» на ${money(t.amount_rubles)}?`);
    if (!ok) return;
    try {
      await api.deleteTransaction(t.id);
      await loadCore();
      toast('Операция удалена');
      onDeleted();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось удалить операцию');
    }
  });
}

/** Меню управления категориями (добавление, правка, скрытие, удаление). */
export function manageCategoriesDialog(onChanged: () => void): void {
  openPanelModal(
    'Управление категориями',
    `<div class="category-admin">
       <div class="segmented type-switch admin-type">
         <button type="button" class="selected" data-type="expense">Расходы</button>
         <button type="button" data-type="income">Доходы</button>
       </div>
       <div id="adminCategoryList" class="admin-category-list"></div>
       <button class="primary-button wide" id="adminAddCategory"><i data-lucide="plus"></i> Новая категория</button>
     </div>`,
  );
  const el = document.body.lastElementChild as HTMLElement;
  let currentType: 'expense' | 'income' = 'expense';

  const redraw = () => {
    const list = visibleCategories(currentType);
    el.querySelector('#adminCategoryList')!.innerHTML = list.length
      ? list
          .map(
            (c) => `<div class="admin-category-row" data-id="${c.id}">
              <span class="transaction-icon ${c.color}"><i data-lucide="${escapeHtml(c.icon)}"></i></span>
              <span class="admin-category-name">${escapeHtml(c.name)}</span>
              <button class="icon-button" data-hide title="${c.is_hidden ? 'Показать' : 'Скрыть'}"><i data-lucide="${c.is_hidden ? 'eye' : 'eye-off'}"></i></button>
              <button class="icon-button" data-edit title="Изменить"><i data-lucide="pencil"></i></button>
              <button class="icon-button" data-del title="Удалить"><i data-lucide="trash-2"></i></button>
            </div>`,
          )
          .join('')
      : '<div class="empty-state"><i data-lucide="tags"></i>Категорий нет</div>';
    renderIcons(el);
  };
  redraw();

  el.querySelector('.admin-type')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-type]');
    if (!btn) return;
    currentType = btn.getAttribute('data-type') as 'expense' | 'income';
    $$('[data-type]', el).forEach((b) => b.classList.toggle('selected', b === btn));
    redraw();
  });

  el.querySelector('#adminAddCategory')?.addEventListener('click', async () => {
    const created = await categoryEditor(currentType, null);
    if (created) {
      await loadCore();
      redraw();
      onChanged();
    }
  });

  el.querySelector('#adminCategoryList')?.addEventListener('click', async (e) => {
    const row = (e.target as HTMLElement).closest('.admin-category-row') as HTMLElement | null;
    if (!row) return;
    const id = Number(row.dataset.id);
    const category = store.categories.find((c) => c.id === id);
    if (!category) return;
    const action = (e.target as HTMLElement).closest('[data-edit],[data-del],[data-hide]') as HTMLElement | null;
    if (!action) return;

    if (action.hasAttribute('data-edit')) {
      const updated = await categoryEditor(category.type, category);
      if (updated) {
        await loadCore();
        redraw();
        onChanged();
      }
      return;
    }
    if (action.hasAttribute('data-hide')) {
      try {
        await setCategoryHidden(category.id, !category.is_hidden);
        await loadCore();
        redraw();
        onChanged();
        toast(category.is_hidden ? 'Категория снова видна' : 'Категория скрыта');
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Не удалось изменить видимость');
      }
      return;
    }
    // data-del
    try {
      const check = await api.deleteCategoryCheck(category.id);
      if (!check.can_delete) {
        const result = await moveTransactionsDialog(category, check.usage_count, visibleCategories(category.type));
        if (!result) return;
        await api.deleteCategory(category.id, result.moveTo);
      } else {
        const ok = await confirmDialog(`Удалить категорию «${category.name}»?`);
        if (!ok) return;
        await api.deleteCategory(category.id, null);
      }
      await loadCore();
      redraw();
      onChanged();
      toast('Категория удалена');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось удалить категорию');
    }
  });
}

async function setCategoryHidden(id: number, hidden: boolean): Promise<void> {
  await api.setCategoryHidden(id, hidden);
}

/** Редактор категории (создание/изменение) в стилистике формы операции. */
export function categoryEditor(
  catType: 'expense' | 'income',
  existing: Category | null,
): Promise<boolean> {
  return new Promise((resolve) => {
    const icons = ['shopping-cart', 'coffee', 'car-front', 'house', 'shopping-bag', 'heart-pulse', 'gamepad-2', 'ellipsis', 'briefcase-business', 'laptop', 'gift', 'wallet', 'tag'];
    const colors = ['green', 'blue', 'purple', 'orange', 'red'];
    const handle = openPanelModal(
      existing ? 'Изменение категории' : 'Новая категория',
      `<form id="categoryForm">
         <label class="field-label" for="catName">Название</label>
         <input id="catName" class="dialog-input" type="text" maxlength="60" required value="${existing ? escapeHtml(existing.name) : ''}" placeholder="Например, Питомцы">
         <label class="field-label">Иконка</label>
         <div class="category-picker" id="catIconPicker">
           ${icons.map((ic, i) => `<button type="button" class="category-option ${(!existing && i === 0) || (existing && existing.icon === ic) ? 'selected' : ''}" data-icon="${ic}"><i data-lucide="${ic}"></i></button>`).join('')}
         </div>
         <label class="field-label">Цвет</label>
         <div class="category-picker" id="catColorPicker">
           ${colors.map((c, i) => `<button type="button" class="category-option color-chip ${(!existing && i === 0) || (existing && existing.color === c) ? 'selected' : ''}" data-color="${c}"><span class="legend-dot ${c}" style="width:14px;height:14px"></span></button>`).join('')}
         </div>
         <button class="primary-button wide submit-button" type="submit">${existing ? 'Сохранить' : 'Создать'}</button>
       </form>`,
    );
    const el = document.body.lastElementChild as HTMLElement;
    let icon: string = existing?.icon ?? icons[0] ?? 'tag';
    let color: string = existing?.color ?? colors[0] ?? 'green';

    el.querySelector('#catIconPicker')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-icon]') as HTMLElement | null;
      if (!btn) return;
      icon = btn.dataset.icon ?? icon;
      $$('[data-icon]', el).forEach((b) => b.classList.toggle('selected', b === btn));
    });
    el.querySelector('#catColorPicker')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-color]') as HTMLElement | null;
      if (!btn) return;
      color = btn.dataset.color ?? color;
      $$('[data-color]', el).forEach((b) => b.classList.toggle('selected', b === btn));
    });
    el.querySelector('#categoryForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = (el.querySelector('#catName') as HTMLInputElement).value.trim();
      if (!name) return;
      try {
        if (existing) {
          await api.updateCategory(existing.id, { name, type: catType, icon, color });
          toast('Категория обновлена');
        } else {
          await api.createCategory({ name, type: catType, icon, color });
          toast('Категория создана');
        }
        handle.close();
        resolve(true);
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Не удалось сохранить категорию');
      }
    });
  });
}

/** Диалог ввода одного значения (лимит бюджета) в стиле приложения. */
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

/** Диалог выбора месяца: стрелки назад/вперёд и «текущий». */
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

/** Диалог-отчёт импорта CSV с подтверждением. */
export function importReportDialog(
  validCount: number,
  errors: { line: number; message: string }[],
  newCategories: { name: string }[],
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
    el.remove();
    onApply();
  });
}

/** Утилита: очистить все открытые вспомогательные модалки (кроме основной). */
export function closeAuxModals(): void {
  $$('.modal-backdrop:not(#modalBackdrop)').forEach((m) => m.remove());
}

/** Дата по умолчанию для новой операции. */
export const defaultDate = todayIso();
