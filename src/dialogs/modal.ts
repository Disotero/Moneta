/**
 * dialogs/modal.ts — общий каркас модальных окон.
 *
 * Улучшения относительно прототипа: появление снизу с затуханием фона,
 * Escape закрывает окно, фокус не убегает за пределы диалога (trap),
 * после закрытия фокус возвращается на элемент, открывший диалог.
 */

import { renderIcons } from '../ui';

export interface ModalHandle {
  close(): void;
}

/** Открывает модальное окно с HTML-телом. Возвращает управление закрытием. */
export function openPanelModal(title: string, bodyHtml: string): ModalHandle {
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <section class="modal" role="dialog" aria-modal="true" aria-label="${title}">
      <div class="modal-header"><h2>${title}</h2><button class="icon-button" data-close aria-label="Закрыть"><i data-lucide="x"></i></button></div>
      <div class="modal-body">${bodyHtml}</div>
    </section>`;
  document.body.appendChild(backdrop);
  renderIcons(backdrop);

  const modal = backdrop.querySelector('.modal') as HTMLElement;
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const focusables = () =>
    Array.from(
      modal.querySelectorAll<HTMLElement>('button, input, select, textarea, [tabindex]:not([tabindex="-1"])'),
    ).filter((el) => !el.hasAttribute('disabled'));

  const FOCUSABLE_SELECTOR = 'button, input, select, textarea, [tabindex]:not([tabindex="-1"])';

  const onKeydown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      // Д-5: закрываем только это окно; событие не должно доходить до
      // обработчика основной модалки и закрывать её следом.
      e.stopImmediatePropagation();
      close();
      return;
    }
    if (e.key === 'Tab') {
      const items = focusables();
      if (!items.length) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !modal.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKeydown, true);
    // Закрытие с анимацией: фона гаснет, модалка уезжает вниз.
    backdrop.classList.add('closing');
    backdrop.classList.remove('open');
    window.setTimeout(() => backdrop.remove(), 240);
    opener?.focus();
  };

  backdrop.querySelector('[data-close]')?.addEventListener('click', close);
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close();
  });
  document.addEventListener('keydown', onKeydown, true);

  // Появление: класс open в следующем кадре, чтобы сработил transition.
  requestAnimationFrame(() => {
    backdrop.classList.add('open');
    const firstInput = modal.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
    (modal.querySelector('[data-close]') as HTMLElement | null)?.focus();
    // В формах автофокус на поле важнее кнопки закрытия.
    const input = modal.querySelector<HTMLElement>('input[autofocus], input');
    if (input) input.focus();
    else firstInput?.focus();
  });

  return { close };
}
