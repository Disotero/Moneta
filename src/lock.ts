/**
 * lock.ts — экран блокировки приложения PIN-кодом.
 *
 * Если PIN установлен, при запуске показывается клавиатура; интерфейс
 * остаётся скрыт до правильного ввода. PIN хранится локально в базе
 * (хеш с солью) — защита «от чужих глаз», при утере PIN снять её
 * можно только удалением файла базы.
 */

import { api } from './services/api';
import { $, renderIcons, toast } from './ui';

/** Показывает экран блокировки, если установлен PIN. Разрешается при успехе. */
export async function maybeLock(): Promise<void> {
  let hasPin = false;
  try {
    hasPin = await api.pinStatus();
  } catch {
    // Не удалось спросить backend (браузер без мока и т.п.) — не блокируем.
    return;
  }
  if (!hasPin) return;

  const screen = $('#lockScreen');
  const shell = $('.app-shell');
  screen.classList.remove('hidden');
  shell.classList.add('locked');
  renderIcons(screen);

  let digits = '';
  const dots = $('#pinDots');
  const error = $('#pinError');

  const drawDots = () => {
    dots.querySelectorAll('span').forEach((dot, i) => {
      dot.classList.toggle('filled', i < digits.length);
    });
  };

  const shake = () => {
    const card = $('.lock-card', screen) as HTMLElement;
    card.classList.remove('shake');
    // перезапуск анимации
    void card.offsetWidth;
    card.classList.add('shake');
  };

  const attempt = async () => {
    if (digits.length < 4) {
      error.textContent = 'PIN-код состоит минимум из 4 цифр';
      shake();
      return;
    }
    const pin = digits;
    digits = '';
    drawDots();
    let ok = false;
    try {
      ok = await api.pinVerify(pin);
    } catch {
      ok = false;
    }
    if (ok) {
      screen.classList.add('hidden');
      shell.classList.remove('locked');
      return;
    }
    error.textContent = 'Неверный PIN-код';
    shake();
  };

  const press = (key: string) => {
    error.textContent = '';
    if (key === 'back') {
      digits = digits.slice(0, -1);
      drawDots();
      return;
    }
    if (digits.length >= 6) return;
    digits += key;
    drawDots();
  };

  $('#pinPad').addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-key]') as HTMLElement | null;
    if (!btn) return;
    const key = btn.dataset.key ?? '';
    if (key === 'check') void attempt();
    else press(key);
  });

  // Клавиатура компьютера тоже работает.
  const onKeydown = (e: KeyboardEvent) => {
    if (screen.classList.contains('hidden')) {
      document.removeEventListener('keydown', onKeydown);
      return;
    }
    if (e.key >= '0' && e.key <= '9') press(e.key);
    else if (e.key === 'Backspace') press('back');
    else if (e.key === 'Enter') void attempt();
  };
  document.addEventListener('keydown', onKeydown);

  drawDots();
  toast(''); // сбрасываем возможный предыдущий тост
}
