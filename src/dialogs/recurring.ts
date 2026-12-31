/**
 * dialogs/recurring.ts — правила повторяющихся операций + счёт списания.
 */

import { openPanelModal } from './modal';
import { confirmDialog } from './confirm';
import { api, type Frequency, type RecurringTransaction } from '../services/api';
import { store, visibleCategories } from '../store';
import { $$, escapeHtml, renderIcons, toast } from '../ui';
import { formatDateFull, money, todayIso } from '../format';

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

function accountChip(color: string, icon: string, name: string, selected: boolean, id: number): string {
  return `<button type="button" class="account-option ${selected ? 'selected' : ''}" data-account="${id}">
    <span class="transaction-icon" style="color:var(--${color});background:color-mix(in srgb, var(--${color}) 16%, var(--bg4))"><i data-lucide="${escapeHtml(icon)}"></i></span>
    <b>${escapeHtml(name)}</b>
  </button>`;
}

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
                <span class="transaction-icon" style="color:var(--${r.color});background:color-mix(in srgb, var(--${r.color}) 16%, var(--bg4))"><i data-lucide="${escapeHtml(r.icon)}"></i></span>
                <span class="admin-category-name">${escapeHtml(r.category_name)}
                  <small class="rule-sub">${FREQ_LABELS[r.frequency]} · ${money(r.amount_rubles)} · ${r.account_name ? escapeHtml(r.account_name) : 'счёт по умолчанию'} · ${r.is_active ? `следующее ${formatDateFull(r.next_date)}` : 'на паузе'}</small>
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
        // Д-8: пауза меняет главную и календарь платежей — сообщаем об
        // изменении так же, как после создания и удаления правила.
        onChanged();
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
         <label class="field-label">Счёт списания</label>
         <div class="account-select" id="recurAccountPicker"></div>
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
      () => resolve(false),
    );
    const el = document.body.lastElementChild as HTMLElement;
    let txType: 'expense' | 'income' = type;
    let categoryId: number | null = existing?.category_id ?? null;
    let accountId: number | null = existing?.account_id ?? null;

    const drawAccounts = () => {
      const box = el.querySelector('#recurAccountPicker') as HTMLElement;
      const accounts = store.accounts.filter((a) => !a.is_archived);
      if (!accounts.length) {
        box.innerHTML = '<div class="empty-state" style="grid-column:1/-1"><i data-lucide="wallet"></i>Счетов нет</div>';
        accountId = null;
        return;
      }
      if (accountId == null || !accounts.some((a) => a.id === accountId)) accountId = accounts[0]!.id;
      box.innerHTML = accounts.map((a) => accountChip(a.color, a.icon, a.name, a.id === accountId, a.id)).join('');
      renderIcons(el);
    };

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
    drawAccounts();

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
    el.querySelector('#recurAccountPicker')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-account]') as HTMLElement | null;
      if (!btn) return;
      accountId = Number(btn.dataset.account);
      drawAccounts();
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
        account_id: accountId,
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
