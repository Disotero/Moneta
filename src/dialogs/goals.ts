/**
 * dialogs/goals.ts — цели накоплений.
 */

import { openPanelModal } from './modal';
import { confirmDialog } from './confirm';
import { promptDialog } from './prompt';
import { api, type Goal } from '../services/api';
import { $$, escapeHtml, renderIcons, toast } from '../ui';
import { formatDateFull, money } from '../format';
import { animateProgress } from '../motion';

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
                <span class="transaction-icon" style="color:var(--${g.color});background:color-mix(in srgb, var(--${g.color}) 16%, var(--bg4))"><i data-lucide="${escapeHtml(g.icon)}"></i></span>
                <div class="goal-info">
                  <b>${escapeHtml(g.name)}</b>
                  <small>${money(g.saved_rubles)} из ${money(g.target_rubles)}${g.deadline ? ` · до ${formatDateFull(g.deadline)}` : ''}</small>
                  <div class="progress-track"><i></i></div>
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
      box.querySelectorAll<HTMLElement>('.progress-track i').forEach((fill, i) => {
        animateProgress(fill, Math.min(100, goals[i]?.percent ?? 0));
      });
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
        // Д-4: поле пустое — случайный «Ок» не должен снимать несуществующие
        // деньги; сумму вводит сам пользователь, превышение остатка — ошибка.
        const amount = await promptDialog(`Снять из «${goal.name}»`, `Сумма в рублях (доступно ${money(goal.saved_rubles)})`, '');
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
      () => resolve(false),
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
