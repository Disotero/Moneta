/** Экран блокировки при запуске. */

import { api } from './services/api';
import { $, renderIcons } from './ui';
import { trapDialogTab } from './dialogs/modal';

/** Возвращает управление приложению после правильного PIN-кода. */
export async function maybeLock(): Promise<void> {
  const screen = $<HTMLElement>('#lockScreen');
  const shell = $<HTMLElement>('.app-shell');
  const pad = $<HTMLElement>('#pinPad');
  const dots = $<HTMLElement>('#pinDots');
  const prompt = $<HTMLElement>('#pinPrompt');
  const hint = $<HTMLElement>('#pinHint');
  const error = $('#pinError');
  // При ошибке чтения статуса нельзя считать, что PIN не установлен.
  shell.inert = true;
  shell.classList.add('locked');
  for (;;) {
    try {
      if (!(await api.pinStatus())) {
        shell.classList.remove('locked');
        shell.inert = false;
        screen.classList.add('hidden');
        return;
      }
      break;
    } catch {
      renderIcons(screen);
      screen.classList.remove('hidden');
      pad.hidden = true;
      dots.hidden = true;
      prompt.hidden = true;
      hint.hidden = true;
      error.textContent = 'Не удалось проверить настройки PIN-кода.';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'primary-button';
      retry.textContent = 'Повторить';
      error.append(retry);
      retry.focus();
      await new Promise<void>((resolve) => retry.addEventListener('click', () => resolve(), { once: true }));
      error.textContent = '';
      pad.hidden = false;
      dots.hidden = false;
      prompt.hidden = false;
      hint.hidden = false;
    }
  }
  screen.classList.remove('hidden');
  renderIcons(screen);
  $<HTMLButtonElement>('[data-key="1"]', pad).focus();

  await new Promise<void>((unlock) => {
    let digits = '';
    let verifying = false;
    const drawDots = () => {
      dots.querySelectorAll('span').forEach((dot, index) => {
        dot.classList.toggle('filled', index < digits.length);
      });
    };
    const attempt = async () => {
      if (verifying) return;
      if (digits.length < 4) {
        error.textContent = 'PIN-код должен содержать не меньше 4 цифр';
        return;
      }
      verifying = true;
      const pin = digits;
      digits = '';
      drawDots();
      const ok = await api.pinVerify(pin).catch(() => false);
      verifying = false;
      if (!ok) {
        error.textContent = 'Неверный PIN-код';
        return;
      }
      pad.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKeydown);
      screen.classList.add('hidden');
      shell.classList.remove('locked');
      shell.inert = false;
      $<HTMLElement>('#heading-home').focus({ preventScroll: true });
      unlock();
    };
    const press = (key: string) => {
      if (verifying) return;
      error.textContent = '';
      if (key === 'back') digits = digits.slice(0, -1);
      else if (digits.length < 6) digits += key;
      drawDots();
    };
    const onClick = (event: Event) => {
      const key = (event.target as Element).closest<HTMLElement>('[data-key]')?.dataset.key;
      if (key === 'check') void attempt();
      else if (key) press(key);
    };
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Tab') {
        trapDialogTab(event, screen);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        void attempt();
      } else if (event.key === 'Backspace' || /^[0-9]$/.test(event.key)) {
        event.preventDefault();
        press(event.key === 'Backspace' ? 'back' : event.key);
      }
    };
    pad.addEventListener('click', onClick);
    document.addEventListener('keydown', onKeydown);
    drawDots();
  });
}
