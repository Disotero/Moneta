/**
 * ui.ts — маленькие помощники DOM и общие элементы состояний
 * (загрузка, пустой список, ошибка) в существующем стиле прототипа.
 */

import { createIcons } from './icons';

export function $<T extends Element>(selector: string, root: ParentNode = document): T {
  const el = root.querySelector(selector);
  if (!el) throw new Error(`Элемент не найден: ${selector}`);
  return el as T;
}

export function $$<T extends Element>(selector: string, root: ParentNode = document): T[] {
  return Array.from(root.querySelectorAll(selector)) as T[];
}

/** Перерисовывает lucide-иконки в свежевставленной разметке. */
export function renderIcons(root: ParentNode = document): void {
  createIcons(root);
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );
}

/** Универсальный пустой блок в стиле прототипа. */
export function emptyState(icon: string, text: string): string {
  return `<div class="empty-state"><i data-lucide="${icon}"></i>${escapeHtml(text)}</div>`;
}

/** Скелет-загрузка для списков. */
export function loadingState(text = 'Загрузка…'): string {
  return `<div class="empty-state"><i data-lucide="loader-circle"></i>${escapeHtml(text)}</div>`;
}

export interface ToastAction {
  label: string;
  onClick: () => void | Promise<void>;
}

/** Тост поверх экрана (элемент уже есть в index.html). */
export function toast(message: string, durationMs = 2400): void {
  const el = $('#toast') as HTMLElement;
  el.innerHTML = escapeHtml(message);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), durationMs);
}

/**
 * Тост с кнопкой действия — например «Отменить» после удаления.
 * Живёт дольше обычного (5 секунд), кнопка вызывает действие
 * и закрывает тост.
 */
export function toastWithAction(message: string, action: ToastAction, durationMs = 5000): void {
  const el = $('#toast') as HTMLElement;
  el.innerHTML = `<span>${escapeHtml(message)}</span><button class="toast-action" type="button">${escapeHtml(action.label)}</button>`;
  el.classList.add('show');
  clearTimeout(toastTimer);
  const close = () => el.classList.remove('show');
  el.querySelector('.toast-action')?.addEventListener('click', () => {
    clearTimeout(toastTimer);
    close();
    void action.onClick();
  });
  toastTimer = window.setTimeout(close, durationMs);
}
let toastTimer = 0;
