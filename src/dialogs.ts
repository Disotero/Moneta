/**
 * dialogs.ts — модальные диалоги поверх существующей стилистики:
 * подтверждение удаления, детали/редактирование операции, управление
 * категориями, ввод значения. Используют существующие CSS-классы прототипа
 * плюс несколько дополнительных, добавленных в конец styles.css.
 */

import { api, type Category, type Frequency, type Goal, type RecurringTransaction, type Transaction } from './services/api';
import { formatDateFull, money, todayIso } from './format';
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
      `<p class="dialog-text">Категория «${escapeHtml(category.name)}» используется в ${usageCount} ${plural(usageCount, 'записи', 'записях', 'записях')} (операции и повторяющиеся правила). Перенести их в другую категорию или отказаться от удаления?</p>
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
         <span class="transaction-info"><b>${escapeHtml(t.category_name)}</b><small>${escapeHtml(formatDateFull(t.date))}${t.note ? ` · ${escapeHtml(t.note)}` : ''}</small></span>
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
        // Переносить можно и в скрытые категории: иначе при полностью скрытых
        // «собратьях» диалог предлагал бы пустой список и гарантированно падал.
        const sameType = store.categories.filter((c) => c.type === category.type);
        const result = await moveTransactionsDialog(category, check.usage_count, sameType);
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
    const baseIcons = ['shopping-cart', 'coffee', 'car-front', 'house', 'shopping-bag', 'heart-pulse', 'gamepad-2', 'ellipsis', 'briefcase-business', 'laptop', 'gift', 'wallet', 'tag'];
    // Текущая иконка категории может не входить в базовый список (например,
    // «lightbulb» или «building-2» из сидов) — добавляем её в начало, чтобы
    // пользователь видел действительное значение, а не «ничего не выбрано».
    const icons = existing && existing.icon && !baseIcons.includes(existing.icon)
      ? [existing.icon, ...baseIcons]
      : baseIcons;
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

// ---------- Повторяющиеся операции ----------

const FREQ_LABELS: Record<Frequency, string> = {
  daily: 'Ежедневно',
  weekly: 'Еженедельно',
  monthly: 'Ежемесячно',
  yearly: 'Ежегодно',
};

const FREQ_HINTS: Record<Frequency, string> = {
  daily: 'каждый день',
  weekly: 'каждую неделю',
  monthly: 'каждый месяц',
  yearly: 'каждый год',
};

/** Меню управления повторяющимися операциями. */
export function recurringManagerDialog(onChanged: () => void): void {
  openPanelModal(
    'Повторяющиеся операции',
    `<div class="category-admin">
       <div id="recurringList" class="admin-category-list"></div>
       <div class="dialog-buttons">
         <button class="secondary-button" id="recurringApply"><i data-lucide="calendar-check"></i> Применить сейчас</button>
         <button class="primary-button" id="recurringAdd"><i data-lucide="plus"></i> Новое правило</button>
       </div>
       <p class="dialog-text small muted">Наступившие списания создаются автоматически при запуске приложения. Кнопка «Применить сейчас» создаёт их немедленно.</p>
     </div>`,
  );
  const el = document.body.lastElementChild as HTMLElement;

  const redraw = () => {
    api.listRecurring().then((rules) => {
      const box = el.querySelector('#recurringList')!;
      box.innerHTML = rules.length
        ? rules
            .map(
              (r) => `<div class="admin-category-row rule-row ${r.is_active ? '' : 'rule-paused'}" data-id="${r.id}">
                <span class="transaction-icon ${r.color}"><i data-lucide="${escapeHtml(r.icon)}"></i></span>
                <span class="admin-category-name">${escapeHtml(r.category_name)}
                  <small class="rule-sub">${FREQ_LABELS[r.frequency]} · ${money(r.amount_rubles)} · ${r.is_active ? `следующее ${formatDateFull(r.next_date)}` : 'на паузе'}</small>
                </span>
                <button class="icon-button" data-toggle title="${r.is_active ? 'Приостановить' : 'Возобновить'}"><i data-lucide="${r.is_active ? 'pause' : 'play'}"></i></button>
                <button class="icon-button" data-edit title="Изменить"><i data-lucide="pencil"></i></button>
                <button class="icon-button" data-del title="Удалить"><i data-lucide="trash-2"></i></button>
              </div>`,
            )
            .join('')
        : '<div class="empty-state"><i data-lucide="repeat"></i>Повторяющихся операций нет</div>';
      renderIcons(el);
    }).catch((err: unknown) => {
      toast(err instanceof Error ? err.message : 'Не удалось загрузить правила');
    });
  };
  redraw();

  el.querySelector('#recurringAdd')?.addEventListener('click', async () => {
    const created = await recurringEditor(null);
    if (created) {
      redraw();
      onChanged();
    }
  });

  el.querySelector('#recurringApply')?.addEventListener('click', async () => {
    try {
      const created = await api.applyRecurringNow();
      if (created > 0) {
        toast(`Создано операций: ${created}`);
        onChanged();
      } else {
        toast('Наступивших списаний нет');
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось применить правила');
    }
  });

  el.querySelector('#recurringList')?.addEventListener('click', async (e) => {
    const row = (e.target as HTMLElement).closest('.rule-row') as HTMLElement | null;
    if (!row) return;
    const id = Number(row.dataset.id);
    const action = (e.target as HTMLElement).closest('[data-edit],[data-del],[data-toggle]') as HTMLElement | null;
    if (!action) return;
    const rules = await api.listRecurring().catch(() => []);
    const rule = rules.find((r) => r.id === id);
    if (!rule) return;

    try {
      if (action.hasAttribute('data-toggle')) {
        await api.setRecurringActive(rule.id, !rule.is_active);
        toast(rule.is_active ? 'Правило приостановлено' : 'Правило возобновлено');
        redraw();
      } else if (action.hasAttribute('data-edit')) {
        const updated = await recurringEditor(rule);
        if (updated) {
          redraw();
          onChanged();
        }
      } else if (action.hasAttribute('data-del')) {
        const ok = await confirmDialog(
          `Удалить правило «${rule.category_name}» (${FREQ_LABELS[rule.frequency]}, ${money(rule.amount_rubles)})? Ранее созданные операции останутся.`,
          'Удалить',
        );
        if (!ok) return;
        await api.deleteRecurring(rule.id);
        toast('Правило удалено');
        redraw();
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось изменить правило');
    }
  });
}

/** Редактор правила (создание/изменение). */
export function recurringEditor(existing: RecurringTransaction | null): Promise<boolean> {
  return new Promise((resolve) => {
    const type = existing?.type ?? 'expense';
    const handle = openPanelModal(
      existing ? 'Изменение правила' : 'Новое повторяющееся списание',
      `<form id="recurringForm">
         <div class="segmented type-switch" id="recurType">
           <button type="button" class="${type === 'expense' ? 'selected' : ''}" data-type="expense">Расход</button>
           <button type="button" class="${type === 'income' ? 'selected' : ''}" data-type="income">Доход</button>
         </div>
         <label class="field-label" for="recurAmount">Сумма</label>
         <div class="amount-input-wrap"><input id="recurAmount" type="number" min="0.01" step="0.01" placeholder="0" required value="${existing ? String(existing.amount_rubles) : ''}"><span>₽</span></div>
         <label class="field-label">Категория</label>
         <div class="category-picker" id="recurCategoryPicker"></div>
         <label class="field-label" for="recurFrequency">Частота</label>
         <select id="recurFrequency" class="dialog-select">
           ${(['monthly', 'weekly', 'yearly', 'daily'] as Frequency[]).map((f) => `<option value="${f}" ${existing?.frequency === f ? 'selected' : ''}>${FREQ_LABELS[f]} — ${FREQ_HINTS[f]}</option>`).join('')}
         </select>
         <div class="form-two">
           <label><span class="field-label">Первое списание</span><input id="recurStart" type="date" required value="${existing?.start_date ?? todayIso()}"></label>
           <label><span class="field-label">Комментарий</span><input id="recurNote" type="text" maxlength="500" placeholder="Необязательно" value="${existing ? escapeHtml(existing.note) : ''}"></label>
         </div>
         <button class="primary-button wide submit-button" type="submit">${existing ? 'Сохранить' : 'Создать правило'}</button>
       </form>`,
    );
    const el = document.body.lastElementChild as HTMLElement;
    let txType: 'expense' | 'income' = type;
    let categoryId: number | null = existing?.category_id ?? null;

    const drawCategories = () => {
      const list = visibleCategories(txType);
      const box = el.querySelector('#recurCategoryPicker') as HTMLElement;
      if (!list.length) {
        box.innerHTML = '<div class="empty-state" style="grid-column:1/-1"><i data-lucide="tags"></i>Категорий нет — создайте в настройках</div>';
        categoryId = null;
        return;
      }
      if (!categoryId || !list.some((c) => c.id === categoryId)) categoryId = list[0]!.id;
      box.innerHTML = list
        .map((c) => `<button type="button" class="category-option ${c.id === categoryId ? 'selected' : ''}" data-category="${c.id}"><i data-lucide="${escapeHtml(c.icon)}"></i><span>${escapeHtml(c.name)}</span></button>`)
        .join('');
      renderIcons(el);
    };
    drawCategories();

    el.querySelector('#recurType')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-type]') as HTMLElement | null;
      if (!btn) return;
      txType = btn.dataset.type as 'expense' | 'income';
      $$('#recurType button', el).forEach((b) => b.classList.toggle('selected', b === btn));
      categoryId = null;
      drawCategories();
    });
    el.querySelector('#recurCategoryPicker')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-category]') as HTMLElement | null;
      if (!btn) return;
      categoryId = Number(btn.dataset.category);
      drawCategories();
    });

    el.querySelector('#recurringForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const amount = (el.querySelector('#recurAmount') as HTMLInputElement).value.trim();
      const frequency = (el.querySelector('#recurFrequency') as HTMLSelectElement).value as Frequency;
      const startDate = (el.querySelector('#recurStart') as HTMLInputElement).value;
      const note = (el.querySelector('#recurNote') as HTMLInputElement).value.trim();
      if (!categoryId) {
        toast('Выберите категорию');
        return;
      }
      if (!startDate) {
        toast('Выберите дату первого списания');
        return;
      }
      const input = {
        type: txType,
        category_id: categoryId,
        amount_rubles: amount,
        note,
        frequency,
        start_date: startDate,
      };
      try {
        if (existing) {
          await api.updateRecurring(existing.id, input);
          toast('Правило обновлено');
        } else {
          await api.createRecurring(input);
          toast('Правило создано');
        }
        handle.close();
        resolve(true);
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Не удалось сохранить правило');
      }
    });
  });
}

// ---------- Цели накоплений ----------

const GOAL_ICONS = ['piggy-bank', 'plane', 'car-front', 'house', 'gift', 'wallet'];
const GOAL_COLORS = ['green', 'blue', 'purple', 'orange', 'red'];

/** Меню управления целями накоплений. */
export function goalsManagerDialog(onChanged: () => void): void {
  openPanelModal(
    'Цели накоплений',
    `<div class="category-admin">
       <div id="goalsList" class="admin-category-list"></div>
       <button class="primary-button wide" id="goalAdd"><i data-lucide="plus"></i> Новая цель</button>
       <p class="dialog-text small muted">Цель — конверт накоплений: «пополнить» и «снять» двигают сумму внутри цели.</p>
     </div>`,
  );
  const el = document.body.lastElementChild as HTMLElement;

  const redraw = () => {
    api.listGoals().then((goals) => {
      const box = el.querySelector('#goalsList')!;
      box.innerHTML = goals.length
        ? goals
            .map(
              (g) => `<div class="goal-row goal-managed ${g.done ? 'goal-done' : ''}" data-id="${g.id}">
                <span class="transaction-icon ${g.color}"><i data-lucide="${escapeHtml(g.icon)}"></i></span>
                <div class="goal-info">
                  <b>${escapeHtml(g.name)}</b>
                  <small>${money(g.saved_rubles)} из ${money(g.target_rubles)}${g.deadline ? ` · до ${formatDateFull(g.deadline)}` : ''}</small>
                  <div class="progress-track"><i style="width:${Math.min(100, g.percent).toFixed(1)}%"></i></div>
                </div>
                <strong class="goal-percent ${g.done ? 'positive' : ''}">${g.percent.toFixed(0)}%</strong>
                <button class="icon-button" data-deposit title="Пополнить"><i data-lucide="plus"></i></button>
                <button class="icon-button" data-withdraw title="Снять"><i data-lucide="minus"></i></button>
                <button class="icon-button" data-edit title="Изменить"><i data-lucide="pencil"></i></button>
                <button class="icon-button" data-del title="Удалить"><i data-lucide="trash-2"></i></button>
              </div>`,
            )
            .join('')
        : '<div class="empty-state"><i data-lucide="target"></i>Целей пока нет</div>';
      renderIcons(el);
    }).catch((err: unknown) => {
      toast(err instanceof Error ? err.message : 'Не удалось загрузить цели');
    });
  };
  redraw();

  el.querySelector('#goalAdd')?.addEventListener('click', async () => {
    const created = await goalEditor(null);
    if (created) {
      redraw();
      onChanged();
    }
  });

  el.querySelector('#goalsList')?.addEventListener('click', async (e) => {
    const row = (e.target as HTMLElement).closest('.goal-row') as HTMLElement | null;
    if (!row) return;
    const id = Number(row.dataset.id);
    const action = (e.target as HTMLElement).closest('[data-deposit],[data-withdraw],[data-edit],[data-del]') as HTMLElement | null;
    if (!action) return;
    const goals = await api.listGoals().catch(() => []);
    const goal = goals.find((g) => g.id === id);
    if (!goal) return;

    try {
      if (action.hasAttribute('data-deposit')) {
        const amount = await promptDialog(`Пополнить «${goal.name}»`, 'Сумма в рублях', '');
        if (amount === null || !amount) return;
        const updated = await api.depositGoal(goal.id, amount.replace(',', '.'));
        toast(`Цель пополнена: ${money(updated.saved_rubles)} из ${money(updated.target_rubles)}`);
        redraw();
        onChanged();
      } else if (action.hasAttribute('data-withdraw')) {
        const amount = await promptDialog(`Снять из «${goal.name}»`, 'Сумма в рублях', String(goal.saved_rubles / 100));
        if (amount === null || !amount) return;
        await api.withdrawGoal(goal.id, amount.replace(',', '.'));
        toast('Накопления сняты');
        redraw();
        onChanged();
      } else if (action.hasAttribute('data-edit')) {
        const updated = await goalEditor(goal);
        if (updated) {
          redraw();
          onChanged();
        }
      } else if (action.hasAttribute('data-del')) {
        const ok = await confirmDialog(`Удалить цель «${goal.name}»?`);
        if (!ok) return;
        await api.deleteGoal(goal.id);
        toast('Цель удалена');
        redraw();
        onChanged();
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось изменить цель');
    }
  });
}

/** Редактор цели (создание/изменение). */
export function goalEditor(existing: Goal | null): Promise<boolean> {
  return new Promise((resolve) => {
    const handle = openPanelModal(
      existing ? 'Изменение цели' : 'Новая цель',
      `<form id="goalForm">
         <label class="field-label" for="goalName">Название</label>
         <input id="goalName" class="dialog-input" type="text" maxlength="60" required placeholder="Например, Отпуск" value="${existing ? escapeHtml(existing.name) : ''}">
         <label class="field-label" for="goalTarget">Цель, ₽</label>
         <input id="goalTarget" class="dialog-input" type="text" inputmode="decimal" required placeholder="100000" value="${existing ? String(existing.target_rubles) : ''}">
         <label class="field-label" for="goalDeadline">Срок (необязательно)</label>
         <input id="goalDeadline" class="dialog-input" type="date" value="${existing?.deadline ?? ''}">
         <label class="field-label">Иконка</label>
         <div class="category-picker" id="goalIconPicker">
           ${GOAL_ICONS.map((ic, i) => `<button type="button" class="category-option ${(!existing && i === 0) || (existing && existing.icon === ic) ? 'selected' : ''}" data-icon="${ic}"><i data-lucide="${ic}"></i></button>`).join('')}
         </div>
         <label class="field-label">Цвет</label>
         <div class="category-picker" id="goalColorPicker">
           ${GOAL_COLORS.map((c, i) => `<button type="button" class="category-option color-chip ${(!existing && i === 0) || (existing && existing.color === c) ? 'selected' : ''}" data-color="${c}"><span class="legend-dot ${c}" style="width:14px;height:14px"></span></button>`).join('')}
         </div>
         <button class="primary-button wide submit-button" type="submit">${existing ? 'Сохранить' : 'Создать цель'}</button>
       </form>`,
    );
    const el = document.body.lastElementChild as HTMLElement;
    let icon: string = existing?.icon ?? GOAL_ICONS[0] ?? 'piggy-bank';
    let color: string = existing?.color ?? GOAL_COLORS[0] ?? 'green';

    el.querySelector('#goalIconPicker')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-icon]') as HTMLElement | null;
      if (!btn) return;
      icon = btn.dataset.icon ?? icon;
      $$('[data-icon]', el).forEach((b) => b.classList.toggle('selected', b === btn));
    });
    el.querySelector('#goalColorPicker')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-color]') as HTMLElement | null;
      if (!btn) return;
      color = btn.dataset.color ?? color;
      $$('[data-color]', el).forEach((b) => b.classList.toggle('selected', b === btn));
    });

    el.querySelector('#goalForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = (el.querySelector('#goalName') as HTMLInputElement).value.trim();
      const target = (el.querySelector('#goalTarget') as HTMLInputElement).value.trim();
      const deadline = (el.querySelector('#goalDeadline') as HTMLInputElement).value;
      if (!name || !target) return;
      const input = {
        name,
        target_rubles: target.replace(',', '.'),
        deadline: deadline || null,
        note: '',
        icon,
        color,
      };
      try {
        if (existing) {
          await api.updateGoal(existing.id, input);
          toast('Цель обновлена');
        } else {
          await api.createGoal(input);
          toast('Цель создана');
        }
        handle.close();
        resolve(true);
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Не удалось сохранить цель');
      }
    });
  });
}

// ---------- Экспорт за период ----------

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

// ---------- PIN-код ----------

/** Диалог ввода PIN (цифровой, скрытый ввод). */
export function pinPromptDialog(title: string, label: string): Promise<string | null> {
  return new Promise((resolve) => {
    const handle = openPanelModal(
      title,
      `<form id="pinForm">
         <label class="field-label" for="pinInput">${escapeHtml(label)}</label>
         <input id="pinInput" class="dialog-input" type="password" inputmode="numeric" autocomplete="off" maxlength="6" placeholder="4–6 цифр" autofocus>
         <div class="dialog-buttons">
           <button type="button" class="secondary-button" data-no>Отмена</button>
           <button type="submit" class="primary-button">Продолжить</button>
         </div>
       </form>`,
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
