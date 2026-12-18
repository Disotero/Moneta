/**
 * updater.ts — обновления из GitHub Releases (tauri-plugin-updater).
 *
 * Механика как у Haze: первая проверка через 3 минуты после старта,
 * дальше раз в 12 часов; скачивание идёт само, в фоне, с прогрессом.
 * Установка — только по кнопке «Перезапустить и обновить»: посреди
 * сессии ничего не заменяется. В браузерном демо и dev-сборке
 * обновлений нет (supported: false) — у них нет фида обновлений.
 */

import type { Update } from '@tauri-apps/plugin-updater';

export type UpdateStatus = 'idle' | 'checking' | 'none' | 'downloading' | 'downloaded' | 'error';

export interface UpdateState {
  supported: boolean;
  status: UpdateStatus;
  version: string | null;
  percent: number;
  error: string | null;
}

const isTauri = '__TAURI_INTERNALS__' in window;

let state: UpdateState = {
  supported: isTauri && !import.meta.env.DEV,
  status: 'idle',
  version: null,
  percent: 0,
  error: null,
};

/** Скачанное обновление, ждущее кнопки установки. */
let pending: Update | null = null;
let lastCheck = 0;
const listeners = new Set<(s: UpdateState) => void>();

function setState(patch: Partial<UpdateState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener(state);
}

export function updateState(): UpdateState {
  return state;
}

/** Подписка на изменения состояния для строки «Обновления» в настройках. */
export function onUpdate(listener: (s: UpdateState) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Одна проверка. `manual` — кнопка в настройках: не чаще раза в 30 секунд.
 * Плагины грузятся лениво, чтобы браузерное демо их не тянуло.
 */
export async function checkForUpdate(opts: { manual?: boolean } = {}): Promise<void> {
  if (!state.supported) return;
  const manual = opts.manual ?? false;
  const throttled = manual && Date.now() - lastCheck < 30_000;
  if (throttled || state.status === 'checking' || state.status === 'downloading') return;
  lastCheck = Date.now();
  setState({ status: 'checking', error: null });
  try {
    const { check } = await import('@tauri-apps/plugin-updater');
    const update = await check({ timeout: 30_000 });
    if (!update) {
      setState({ status: 'none', version: null, percent: 0 });
      return;
    }
    pending = update;
    setState({ status: 'downloading', version: update.version, percent: 0 });
    let downloaded = 0;
    let total = 0;
    await update.download((event) => {
      switch (event.event) {
        case 'Started':
          total = event.data.contentLength ?? 0;
          break;
        case 'Progress':
          downloaded += event.data.chunkLength;
          if (total > 0) {
            const percent = Math.min(100, Math.round((downloaded / total) * 100));
            if (percent !== state.percent) setState({ percent });
          }
          break;
        case 'Finished':
          break;
      }
    });
    setState({ status: 'downloaded', percent: 100 });
  } catch (err) {
    // Одна неудачная проверка (нет сети) — не инцидент: таймер повторит.
    pending = null;
    setState({ status: 'error', error: err instanceof Error ? err.message : String(err) });
  }
}

/** Установка скачанного обновления и перезапуск. Только по явной кнопке. */
export async function installUpdate(): Promise<void> {
  if (state.status !== 'downloaded' || !pending) return;
  const update = pending;
  pending = null;
  try {
    await update.install();
    const { relaunch } = await import('@tauri-apps/plugin-process');
    await relaunch();
  } catch (err) {
    setState({ status: 'error', error: err instanceof Error ? err.message : String(err) });
  }
}

/** Автопроверки: первая через 3 минуты, дальше раз в 12 часов. */
export function startUpdateChecks(): void {
  if (!state.supported) return;
  window.setTimeout(() => void checkForUpdate(), 3 * 60 * 1000);
  window.setInterval(() => void checkForUpdate(), 12 * 60 * 60 * 1000);
}