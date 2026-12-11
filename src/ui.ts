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

/** Тост поверх экрана (элемент уже есть в index.html). */
export function toast(message: string): void {
  const el = $('#toast') as HTMLElement;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), 2400);
}
let toastTimer = 0;
