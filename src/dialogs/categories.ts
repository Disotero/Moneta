/**
 * dialogs/categories.ts — управление категориями и редактор.
 */

import { openPanelModal } from './modal';
import { confirmDialog } from './confirm';
import { api, type Category } from '../services/api';
import { loadCore, store, visibleCategories } from '../store';
import { $$, escapeHtml, renderIcons, toast } from '../ui';

function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
  return many;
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
      () => resolve(null),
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
    // Д-3: скрытые категории показываются в конце списка затенёнными —
    // иначе вернуть видимость спрятанной категории нечем.
    const visible = visibleCategories(currentType);
    const hidden = store.categories.filter((c) => c.type === currentType && c.is_hidden);
    const rowMarkup = (c: Category, dimmed: boolean) => `<div class="admin-category-row ${dimmed ? 'category-hidden-row' : ''}" data-id="${c.id}">
              <span class="transaction-icon" style="color:var(--${c.color});background:color-mix(in srgb, var(--${c.color}) 16%, var(--bg4))"><i data-lucide="${escapeHtml(c.icon)}"></i></span>
              <span class="admin-category-name">${escapeHtml(c.name)}${dimmed ? '<small class="rule-sub">скрыта</small>' : ''}</span>
              <button class="icon-button" data-hide title="${c.is_hidden ? 'Показать' : 'Скрыть'}"><i data-lucide="${c.is_hidden ? 'eye' : 'eye-off'}"></i></button>
              <button class="icon-button" data-edit title="Изменить"><i data-lucide="pencil"></i></button>
              <button class="icon-button" data-del title="Удалить"><i data-lucide="trash-2"></i></button>
            </div>`;
    const list = [...visible, ...hidden];
    el.querySelector('#adminCategoryList')!.innerHTML = list.length
      ? list.map((c) => rowMarkup(c, c.is_hidden)).join('') +
        (hidden.length
          ? '<p class="dialog-text small muted" style="margin-top:8px">Скрытые категории не видны в формах выбора, но история операций сохраняется.</p>'
          : '')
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
        await api.setCategoryHidden(category.id, !category.is_hidden);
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

/** Редактор категории (создание/изменение) в стилистике формы операции. */
export async function categoryEditor(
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
      () => resolve(false),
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
