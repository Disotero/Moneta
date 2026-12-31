/**
 * icons.ts — локальная замена CDN lucide.
 *
 * Прототип грузил `https://unpkg.com/lucide@latest`; для офлайн-режима
 * (требование: без обязательного интернета) используем пакет lucide-static.
 * `createIcons` заменяет <i data-lucide="..."> на inline SVG точно так же,
 * как это делал CDN-скрипт, поэтому HTML и CSS не меняются.
 */

import * as lucide from 'lucide-static';

/** kebab-case → PascalCase: "chart-no-axes-combined" → "ChartNoAxesCombined". */
function toPascal(kebab: string): string {
  return kebab
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

const registry = lucide as unknown as Record<string, string | undefined>;

/** Заменяет все <i data-lucide="..."> внутри root на inline SVG. */
export function createIcons(root: ParentNode = document): void {
  const placeholders = root.querySelectorAll('i[data-lucide]');
  placeholders.forEach((el) => {
    const name = el.getAttribute('data-lucide');
    if (!name) return;
    const svg = registry[toPascal(name)];
    if (!svg) {
      // Неизвестная иконка не должна ломать интерфейс — ставим заглушку.
      el.setAttribute('title', `иконка ${name}`);
      return;
    }
    const span = document.createElement('span');
    span.innerHTML = svg;
    const svgEl = span.firstElementChild;
    if (svgEl) {
      const clone = svgEl.cloneNode(true) as SVGElement;
      clone.setAttribute('aria-hidden', 'true');
      clone.setAttribute('focusable', 'false');
      clone.classList.add(...Array.from(el.classList));
      if (el.hasAttribute('style')) {
        clone.setAttribute('style', el.getAttribute('style') ?? '');
      }
      el.replaceWith(clone);
    }
  });
}
