/**
 * motion.ts — микродвижение интерфейса: счётчики, каскад списков,
 * анимация прогресс-баров. Все эффекты уважают prefers-reduced-motion.
 */

import { money } from './format';

/** Пользователь просил меньше анимаций — эффекты отключаются. */
export function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Плавно «накручивает» сумму в элементе (баланс, лимит). */
export function countUp(el: HTMLElement, toRubles: number, durationMs = 420): void {
  if (prefersReducedMotion()) {
    el.textContent = money(toRubles);
    return;
  }
  const from = 0;
  const start = performance.now();
  const step = (t: number) => {
    const k = Math.min(1, (t - start) / durationMs);
    const eased = 1 - (1 - k) ** 3; // ease-out cubic
    el.textContent = money(from + (toRubles - from) * eased);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** Каскадное появление свежевставленных элементов списка. */
export function staggerIn(container: HTMLElement | null, stepMs = 26, maxItems = 8): void {
  if (!container || prefersReducedMotion()) return;
  [...container.children].slice(0, maxItems).forEach((child, i) => {
    (child as HTMLElement).style.animationDelay = `${Math.min(i * stepMs, 200)}ms`;
    (child as HTMLElement).classList.add('stagger-in');
  });
}

/**
 * Анимирует полосу прогресса от нуля до процента.
 * Бар пересоздаётся при каждом рендере, поэтому сначала ставим
 * ширину 0, а нужную — в следующем кадре: сработит CSS-transition.
 */
export function animateProgress(trackFill: HTMLElement | null, percent: number): void {
  if (!trackFill) return;
  const clamped = Math.max(0, Math.min(100, percent));
  trackFill.style.width = '0%';
  if (prefersReducedMotion()) {
    trackFill.style.width = `${clamped}%`;
    return;
  }
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      trackFill.style.width = `${clamped}%`;
    });
  });
}

/** Скелетон-заглушка списка на время первой загрузки. */
export function skeletonRows(count = 3): string {
  return `<div class="skeleton-list">${'<div class="skeleton skeleton-row"></div>'.repeat(count)}</div>`;
}
