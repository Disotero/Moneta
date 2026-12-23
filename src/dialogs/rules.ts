/**
 * dialogs/rules.ts — правила автокатегоризации.
 *
 * Правило сопоставляет операцию с категорией: по подстроке комментария
 * или по счёту. Подсказка правила приоритетнее подсказки по истории;
 * при правке операции категория по-прежнему не подменяется.
 */

import { openPanelModal } from './modal';
import { escapeHtml, toast } from '../ui';
import { api, type RuleInput } from '../services/api';
import { store, visibleCategories } from '../store';

/** Управление правилами автокатегоризации. */
export function rulesDialog(): void {
  openPanelModal(
    'Правила категоризации',
    `<div class="rules-manager">
       <p class="dialog-text small">Правила подсказывают категорию в форме операции: по слову в комментарии или по счёту. Правило приоритетнее подсказки по истории, но не подменяет выбор при правке.</p>
       <div id="ruleList"></div>
       <form id="ruleForm">
         <label class="field-label" for="ruleKind">Сопоставлять</label>
         <select id="ruleKind" class="dialog-input">
           <option value="note">По комментарию</option>
           <option value="account">По счёту</option>
         </select>
         <div id="rulePatternWrap">
           <label class="field-label" for="rulePattern">Слово в комментарии</label>
           <input id="rulePattern" type="text" maxlength="60" placeholder="Например: пятёрочка" required>
         </div>
         <div id="ruleAccountWrap" class="hidden">
           <label class="field-label" for="ruleAccount">Счёт</label>
           <select id="ruleAccount" class="dialog-input">${store.accounts
             .filter((a) => !a.is_archived)
             .map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`)
             .join('')}</select>
         </div>
         <label class="field-label" for="ruleCategory">Категория подсказки</label>
         <select id="ruleCategory" class="dialog-input">${[...visibleCategories('expense'), ...visibleCategories('income')]
           .map((c) => `<option value="${c.id}">${escapeHtml(c.name)} (${c.type === 'expense' ? 'расход' : 'доход'})</option>`)
           .join('')}</select>
         <div class="dialog-buttons">
           <button type="submit" class="primary-button">Добавить правило</button>
         </div>
       </form>
     </div>`,
  );
  const el = document.body.lastElementChild as HTMLElement;

  const kindSelect = el.querySelector('#ruleKind') as HTMLSelectElement;
  const patternWrap = el.querySelector('#rulePatternWrap') as HTMLElement;
  const accountWrap = el.querySelector('#ruleAccountWrap') as HTMLElement;
  const syncKind = (): void => {
    const kind = kindSelect.value as 'note' | 'account';
    patternWrap.classList.toggle('hidden', kind !== 'note');
    accountWrap.classList.toggle('hidden', kind !== 'account');
  };
  kindSelect.addEventListener('change', syncKind);

  const reload = async (): Promise<void> => {
    const rules = await api.listRules();
    const host = el.querySelector('#ruleList') as HTMLElement;
    host.innerHTML = rules.length
      ? rules
          .map(
            (r) => `<div class="rule-row ${r.is_active ? '' : 'disabled'}" data-id="${r.id}">
              <span class="rule-main">
                <b>${r.match_kind === 'note' ? `«${escapeHtml(r.pattern)}»` : `Счёт «${escapeHtml(r.account_name ?? '')}»`}</b>
                <small>→ «${escapeHtml(r.category_name)}» (${r.category_type === 'expense' ? 'расход' : 'доход'}), приоритет ${r.priority}</small>
              </span>
              <span class="template-actions">
                <button class="text-button" data-toggle="${r.id}">${r.is_active ? 'Выключить' : 'Включить'}</button>
                <button class="text-button" data-delete="${r.id}">Удалить</button>
              </span>
            </div>`,
          )
          .join('')
      : `<p class="dialog-text small muted">Правил пока нет.</p>`;
    host.querySelectorAll<HTMLButtonElement>('[data-toggle]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const rule = rules.find((x) => x.id === Number(btn.dataset.toggle));
        if (!rule) return;
        try {
          await api.setRuleActive(rule.id, !rule.is_active);
          await reload();
        } catch (err) {
          toast(err instanceof Error ? err.message : 'Не удалось изменить правило');
        }
      });
    });
    host.querySelectorAll<HTMLButtonElement>('[data-delete]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api.deleteRule(Number(btn.dataset.delete));
          await reload();
        } catch (err) {
          toast(err instanceof Error ? err.message : 'Не удалось удалить правило');
        }
      });
    });
  };
  void reload();

  el.querySelector('#ruleForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const kind = kindSelect.value as 'note' | 'account';
    const input: RuleInput = {
      match_kind: kind,
      pattern: kind === 'note' ? (el.querySelector('#rulePattern') as HTMLInputElement).value : '',
      account_id: kind === 'account' ? Number((el.querySelector('#ruleAccount') as HTMLSelectElement).value) : null,
      category_id: Number((el.querySelector('#ruleCategory') as HTMLSelectElement).value),
      priority: kind === 'account' ? 20 : 10,
    };
    try {
      await api.createRule(input);
      if (kind === 'note') (el.querySelector('#rulePattern') as HTMLInputElement).value = '';
      await reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось сохранить правило');
    }
  });
}
