/**
 * dialogs/finance.ts — хаб «Финансы»: счета, цели, долги и вклады,
 * отчёты и архив в одном окне. Открывается кнопкой-«процентом» в шапке
 * аналитики, рядом со «Сценариями»; сами настройки остаются в «Настройках».
 */

import { openPanelModal, type ModalHandle } from './modal';
import { escapeHtml, renderIcons } from '../ui';

/** Точки входа в разделы: хаб только маршрутизирует, логика — в своих модулях. */
export interface FinanceHubHandlers {
  accounts: () => void;
  goals: () => void;
  debts: () => void;
  archive: () => void;
  reports: () => void;
}

const ROWS: Array<{ key: keyof FinanceHubHandlers; icon: string; title: string; hint: string }> = [
  { key: 'accounts', icon: 'wallet', title: 'Счета и переводы', hint: 'Наличные, карты, копилки и переводы' },
  { key: 'goals', icon: 'target', title: 'Цели накоплений', hint: 'Копилки на крупные покупки' },
  { key: 'debts', icon: 'landmark', title: 'Долги, займы и вклады', hint: 'Кредиты, личные долги и вклады' },
  { key: 'reports', icon: 'file-text', title: 'Финансовые отчёты', hint: 'Месяц или год — PDF и CSV' },
  { key: 'archive', icon: 'archive', title: 'Архив записей', hint: 'Завершённые и архивированные долги и вклады' },
];

/** Открывает хаб «Финансы». Выбор раздела закрывает хаб и открывает его менеджер. */
export function financeHubDialog(handlers: FinanceHubHandlers): void {
  const handle: ModalHandle = openPanelModal(
    'Финансы',
    `<div class="finance-hub">${ROWS.map(
      (r) =>
        `<button class="setting-row" data-finance="${r.key}"><span class="setting-icon"><i data-lucide="${r.icon}"></i></span><span><b>${escapeHtml(r.title)}</b><small>${escapeHtml(r.hint)}</small></span><i data-lucide="chevron-right"></i></button>`,
    ).join('')}</div>`,
  );

  const backdrop = document.querySelector('.modal-backdrop:last-of-type');
  if (!backdrop) {
    handle.close();
    return;
  }
  backdrop.addEventListener('click', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-finance]');
    if (!row) return;
    const key = row.dataset.finance as keyof FinanceHubHandlers;
    handle.close();
    // Диалог раздела открываем после того, как хаб начал закрываться.
    window.setTimeout(() => handlers[key](), 60);
  });
  renderIcons(backdrop as HTMLElement);
}
