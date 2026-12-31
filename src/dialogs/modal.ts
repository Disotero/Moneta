/** Общий каркас диалогов и управление фокусом. */

import { escapeHtml, renderIcons } from '../ui';

export interface ModalHandle {
  close(): void;
}

const focusable = 'button, a[href], input, select, textarea, summary, [tabindex]';

function focusables(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(focusable)]
    .filter((element) => element.tabIndex >= 0 && !element.matches(':disabled') && element.getClientRects().length > 0);
}

export function activeBackdrop(): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>('.modal-backdrop:not(.hidden, .closing)')].at(-1);
}

export function syncModalLayers(): void {
  const top = activeBackdrop();
  document.querySelectorAll<HTMLElement>('.app-shell, .modal-backdrop').forEach((element) => {
    element.inert = element !== top && (top != null || element.matches('.modal-backdrop'));
  });
}

export function trapDialogTab(event: KeyboardEvent, modal: HTMLElement): void {
  if (event.key !== 'Tab') return;
  const items = focusables(modal);
  if (!items.length) {
    event.preventDefault();
    modal.focus();
    return;
  }
  const first = items[0]!;
  const last = items.at(-1)!;
  const focus = document.activeElement;
  if (!items.includes(focus as HTMLElement) || (event.shiftKey ? focus === first : focus === last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

export function restoreModalFocus(opener: HTMLElement | null): void {
  if (opener?.isConnected && !opener.closest('[inert]') && opener.getClientRects().length) {
    opener.focus({ preventScroll: true });
    return;
  }
  const modal = activeBackdrop();
  const fallback = modal ? focusables(modal)[0] : document.querySelector<HTMLElement>('.page.active h1');
  fallback?.focus({ preventScroll: true });
}

export function openPanelModal(title: string, bodyHtml: string, onDismiss?: () => void): ModalHandle {
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const safeTitle = escapeHtml(title);
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <section class="modal" role="dialog" aria-modal="true" aria-label="${safeTitle}" tabindex="-1">
      <div class="modal-header"><h2>${safeTitle}</h2><button class="icon-button" data-close aria-label="Закрыть"><i data-lucide="x"></i></button></div>
      <div class="modal-body">${bodyHtml}</div>
    </section>`;
  document.body.appendChild(backdrop);
  syncModalLayers();
  renderIcons(backdrop);

  const modal = backdrop.querySelector<HTMLElement>('.modal')!;
  const close = () => {
    if (!backdrop.isConnected) return;
    const wasActive = activeBackdrop() === backdrop;
    document.removeEventListener('keydown', onKeydown, true);
    backdrop.remove();
    syncModalLayers();
    if (wasActive) restoreModalFocus(opener);
  };
  const dismiss = () => {
    close();
    onDismiss?.();
  };
  const onKeydown = (event: KeyboardEvent) => {
    if (activeBackdrop() !== backdrop) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      dismiss();
    } else {
      trapDialogTab(event, modal);
    }
  };

  backdrop.querySelectorAll('[data-close]').forEach((button) => button.addEventListener('click', dismiss));
  backdrop.addEventListener('mousedown', (event) => {
    if (event.target === backdrop) dismiss();
  });
  document.addEventListener('keydown', onKeydown, true);
  requestAnimationFrame(() => {
    if (!backdrop.isConnected) return;
    backdrop.classList.add('open');
    if (activeBackdrop() !== backdrop || modal.contains(document.activeElement)) return;
    const items = focusables(modal);
    (items.find((element) => element.hasAttribute('autofocus')) ?? items[0] ?? modal).focus();
  });

  return { close };
}
