/**
 * main.ts — точка входа интерфейса Moneta.
 *
 * Инициализирует транспорт Tauri (или mock для браузера), применяет тему,
 * навешивает обработчики на все элементы и перерисовывает экраны из
 * данных backend.
 */

import { core } from '@tauri-apps/api';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { listen } from '@tauri-apps/api/event';
import { open, save, ask } from '@tauri-apps/plugin-dialog';
import { api, configureInvoke, type Transaction, type TransactionInput } from './services/api';
import {
  checkForUpdate,
  installUpdate,
  onUpdate,
  startUpdateChecks,
  updateState,
} from './services/updater';
import { currentMonth, money, monthTitle, shiftMonth, todayIso } from './format';
import {
  bootstrapStore,
  budgetFor,
  categoryBudgetsFor,
  invalidateAnalytics,
  loadCore,
  store,
  visibleCategories,
} from './store';
import {
  paintTransactions,
  renderAccountFilterOptions,
  renderAccountPicker,
  renderAnalytics,
  renderBudget,
  renderCategoryFilterOptions,
  renderCategoryPicker,
  renderHome,
  renderTransactions,
} from './render';
import {
  applyCreated,
  applyDeleted,
  applyUpdated,
  loadFirstPage,
  loadMore,
  reloadWindow,
} from './history';
import { openPlannedDialog, refreshCalendar, setCalendarDays } from './calendar';
import {
  accountsManagerDialog,
  confirmDialog,
  debtsManagerDialog,
  exportRangeDialog,
  goalsManagerDialog,
  importReportDialog,
  manageCategoriesDialog,
  monthPickerDialog,
  pinMenuDialog,
  promptDialog,
  recurringManagerDialog,
  removePinFlow,
  setPinFlow,
  transactionDetails,
  transferDetails,
  transferDialog,
} from './dialogs';
import { maybeLock } from './lock';
import { $, $$, escapeHtml, renderIcons, toast, toastWithAction } from './ui';

// ---- Инициализация транспорта ----

const isTauri = '__TAURI_INTERNALS__' in window;

function setupTransport(): void {
  if (isTauri) {
    configureInvoke((cmd, args) => core.invoke(cmd, args));
  }
  // Браузерный режим настраивается лениво в start(): мок-модуль большой,
  // и грузить его до инициализации интерфейса не нужно.
}

setupTransport();

// ---- Собственная рамка окна (без нативной рамки Windows) ----

function setupWindowChrome(): void {
  if (!isTauri) return;
  document.documentElement.classList.add('tauri');
  const appWindow = getCurrentWindow();
  document.getElementById('winMinimize')?.addEventListener('click', () => void appWindow.minimize());
  // Крестик закрывает окно и завершает приложение.
  document.getElementById('winClose')?.addEventListener('click', () => void appWindow.close());
}

setupWindowChrome();

// ---- Тема оформления ----

function applyTheme(theme: string): void {
  const light = theme === 'light';
  document.documentElement.setAttribute('data-theme', light ? 'light' : 'dark');
  const state = document.getElementById('themeState');
  if (state) state.textContent = light ? 'Светлая' : 'Тёмная';
  const icon = document.getElementById('themeIcon');
  if (icon) icon.setAttribute('data-lucide', light ? 'sun' : 'moon');
}

async function editTheme(): Promise<void> {
  if (!store.settings) return;
  const next = store.settings.theme === 'light' ? 'dark' : 'light';
  store.settings.theme = next;
  try {
    await api.saveSettings(store.settings);
    applyTheme(next);
    toast(`Тема: ${next === 'light' ? 'светлая' : 'тёмная'}`);
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Не удалось сохранить тему');
  }
}

// ---- Состояние UI ----

let selectedType: 'expense' | 'income' = 'expense';
let selectedCategoryId: number | null = null;
let selectedAccountId: number | null = null;
let editingTransactionId: number | null = null;
let analyticsPeriod: 'week' | 'month' | 'quarter' | 'year' = 'month';

/** Обновляет подпись выбранного месяца бюджета. */
function syncMonthLabels(): void {
  const budgetSpan = document.querySelector('#budgetMonth span');
  if (budgetSpan) budgetSpan.textContent = monthTitle(store.month);
}

/** Приводит подсветку «Расход/Доход» в форме к текущему selectedType. */
function syncTypeSwitch(): void {
  $$('#transactionForm .type-switch button').forEach((b) => {
    b.classList.toggle('selected', (b as HTMLElement).dataset.type === selectedType);
  });
}

// ---- Переключение экранов ----

function setPage(name: string): void {
  $$('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${name}`));
  $$('.nav-item').forEach((b) => b.classList.toggle('active', (b as HTMLElement).dataset.page === name));
  $('.page.active')?.scrollTo(0, 0);
  renderIcons();
  if (name === 'analytics') {
    void renderAnalytics(analyticsPeriod);
    void import('./habits-view').then((m) => m.renderHabits());
  }
  if (name === 'budget') void renderBudget();
  if (name === 'calendar') void refreshCalendar();
}

/**
 * Обновление экранов после изменения данных.
 *
 * По умолчанию перезагружает только загруженное окно истории (не всю
 * историю) — для массовых и внешних изменений (импорт, восстановление,
 * проценты по долгам, регулярные правила). Одиночные мутации операций
 * обновляют окно на месте и вызывают с { skipTransactions: true }.
 */
async function refreshAll(opts?: { skipTransactions?: boolean }): Promise<void> {
  await loadCore();
  invalidateAnalytics();
  if (!opts?.skipTransactions) await reloadWindow();
  await renderHome();
  await renderTransactions();
  renderCategoryFilterOptions();
  renderAccountFilterOptions();
  syncMonthLabels();
  await renderBudget();
  const active = $('.page.active')?.id.replace('page-', '');
  if (active === 'analytics') await renderAnalytics(analyticsPeriod);
}

/** Удаление операции: строка убирается из окна на месте, без перезагрузки истории. */
function afterTransactionRemoved(id: number): void {
  void applyDeleted(id).then(() => refreshAll({ skipTransactions: true }));
}

/** Восстановление операции (undo): строка вставляется в окно на месте. */
function afterTransactionRestored(tx: Transaction): void {
  void applyCreated(tx).then(() => refreshAll({ skipTransactions: true }));
}

// ---- Модальное окно операции ----

/** Пометка «категория угадана» над выбором категории (автокатегории). */
let suggestTimer: number | null = null;

/** Автокатегории (П-18): по заметке ищем категорию в истории операций.
 *  Если в истории такая заметка чаще всего была в одной категории —
 *  выбираем её автоматически и показываем, откуда взялась. */
async function suggestCategoryByNote(): Promise<void> {
  if (editingTransactionId) return; // при правке категорию не подменяем
  const note = ($('#noteInput') as HTMLInputElement).value;
  const hint = $('#categoryHint');
  if (!note.trim()) {
    hint.classList.add('hidden');
    return;
  }
  try {
    const suggestion = await api.suggestCategory(selectedType, note, selectedAccountId);
    if (!suggestion) {
      hint.classList.add('hidden');
      return;
    }
    // Подсказка актуальна, только если форма всё ещё открыта и тип не сменился.
    if (!$('#modalBackdrop').classList.contains('open')) return;
    const stillCurrent = note === ($('#noteInput') as HTMLInputElement).value;
    if (!stillCurrent) return;
    selectedCategoryId = suggestion.category_id;
    renderCategoryPicker(selectedType, selectedCategoryId);
    const origin =
      suggestion.source === 'rule'
        ? 'по правилу категоризации'
        : `по истории (${suggestion.matches} ${suggestion.matches === 1 ? 'операция' : 'операции'})`;
    hint.innerHTML = `<i data-lucide="sparkles"></i> Категория «${escapeHtml(suggestion.category_name)}» выбрана ${origin}`;
    hint.classList.remove('hidden');
    renderIcons();
  } catch {
    hint.classList.add('hidden');
  }
}

function scheduleSuggest(): void {
  if (suggestTimer !== null) window.clearTimeout(suggestTimer);
  // Отложенный запрос: не дёргаем backend на каждую букву.
  suggestTimer = window.setTimeout(() => void suggestCategoryByNote(), 350);
}

function openModal(
  type?: 'expense' | 'income',
  editing?: Transaction,
  prefill?: { type: 'expense' | 'income'; category_id: number; account_id: number | null; amount_rubles: string | null; note: string },
): void {
  // Для новой операции сохраняем последний выбранный тип (доход/расход),
  // а поля формы всегда очищаем — старые значения не должны переноситься.
  selectedType = editing?.type ?? type ?? selectedType;
  editingTransactionId = editing?.id ?? null;
  selectedAccountId = editing?.account_id ?? null;
  $('#modalTitle').textContent = editing ? 'Изменить операцию' : 'Новая операция';
  $('#submitTransaction').textContent = editing ? 'Сохранить' : 'Добавить операцию';
  const typeSwitch = $('#transactionForm').querySelector('.type-switch') as HTMLElement | null;
  typeSwitch?.style.setProperty('display', editing ? 'none' : '');
  ($('#amountInput') as HTMLInputElement).value = editing
    ? String(editing.amount_rubles)
    : prefill?.amount_rubles != null
      ? prefill.amount_rubles
      : '';
  ($('#dateInput') as HTMLInputElement).value = editing ? editing.date : todayIso();
  ($('#noteInput') as HTMLInputElement).value = editing ? editing.note : (prefill?.note ?? '');
  // Автокатегории: новая операция начинается без подсказки.
  if (suggestTimer !== null) window.clearTimeout(suggestTimer);
  $('#categoryHint').classList.add('hidden');
  syncTypeSwitch();
  selectedCategoryId = editing?.category_id ?? prefill?.category_id ?? null;
  selectedCategoryId = renderCategoryPicker(selectedType, selectedCategoryId);
  if (prefill?.account_id != null && !editing) selectedAccountId = prefill.account_id;
  selectedAccountId = renderAccountPicker(selectedAccountId);
  const backdrop = $('#modalBackdrop');
  backdrop.classList.remove('hidden');
  // Появление с анимацией: класс open в следующем кадре.
  requestAnimationFrame(() => backdrop.classList.add('open'));
  renderIcons();
  ($('#amountInput') as HTMLInputElement).focus();
}

function closeModal(): void {
  const backdrop = $('#modalBackdrop');
  backdrop.classList.remove('open');
  window.setTimeout(() => {
    if (!backdrop.classList.contains('open')) backdrop.classList.add('hidden');
  }, 260);
  editingTransactionId = null;
}

/** Есть ли поверх интерфейса диалоговое окно (dialogs/modal.ts). */
function dialogOpen(): boolean {
  return document.body.querySelector('.modal-backdrop') !== null;
}

/** Д-5: Esc закрывает только верхнее окно. Диалог поверх основной модалки
 *  перехватывает Escape на фазе захвата и останавливает распространение,
 *  поэтому до этого обработчика событие не доходит; здесь страховка на
 *  случай рассинхрона. */
function onGlobalKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return;
  if ($('#modalBackdrop').classList.contains('open') && !dialogOpen()) {
    closeModal();
    e.stopImmediatePropagation();
  }
}

/** Д-5: ловушка фокуса основной модалки — Tab не уводит курсор в разметку
 *  под окном (как в dialogs/modal.ts). */
function trapMainModalFocus(e: KeyboardEvent): void {
  if (e.key !== 'Tab' || !$('#modalBackdrop').classList.contains('open')) return;
  const modal = $('#modalBackdrop .modal') as HTMLElement | null;
  if (!modal) return;
  const items = Array.from(
    modal.querySelectorAll<HTMLElement>('button, input, select, textarea, [tabindex]:not([tabindex="-1"])'),
  ).filter((el) => !el.hasAttribute('disabled'));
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

async function submitTransaction(e: Event): Promise<void> {
  e.preventDefault();
  const amount = ($('#amountInput') as HTMLInputElement).value.trim();
  const date = ($('#dateInput') as HTMLInputElement).value;
  const note = ($('#noteInput') as HTMLInputElement).value.trim();
  if (!selectedCategoryId) {
    toast('Выберите категорию');
    return;
  }
  if (!date) {
    toast('Выберите дату');
    return;
  }
  const input: TransactionInput = {
    type: selectedType,
    category_id: selectedCategoryId,
    amount_rubles: amount,
    date,
    note,
    account_id: selectedAccountId,
  };
  try {
    if (editingTransactionId) {
      const updated = await api.updateTransaction(editingTransactionId, input);
      // Строка обновляется в загруженном окне на месте — без перезагрузки истории.
      await applyUpdated(updated);
      toast('Операция обновлена');
    } else {
      const created = await api.createTransaction(input);
      await applyCreated(created);
      toast('Операция добавлена');
    }
    closeModal();
    await refreshAll({ skipTransactions: true });
    // Предупреждение о бюджете месяца, к которому относится операция
    // (раньше проверялся выбранный в приложении месяц — «не тот»).
    if (input.type === 'expense') await warnIfBudgetExceeded(input.date.slice(0, 7));
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Не удалось сохранить операцию');
  }
}

async function warnIfBudgetExceeded(month: string): Promise<void> {
  try {
    const overview = await budgetFor(month);
    if (overview.exceeded && store.settings?.budget_notifications) {
      toast(`Бюджет превышен: потрачено ${money(overview.spent_rubles)} из ${money(overview.total_limit_rubles)}`);
    } else if (overview.total_limit_minor > 0 && overview.used_percent_raw >= 80 && store.settings?.budget_notifications) {
      toast(`Использовано ${overview.used_percent_raw.toFixed(0)}% месячного лимита`);
    }
  } catch {
    // предупреждение не критично
  }
}

// ---- Файлы: экспорт/импорт CSV, бэкапы ----

async function pickSaveFile(extensions: string[], defaultName: string): Promise<string | null> {
  const path = await save({
    defaultPath: defaultName,
    filters: [{ name: 'Файл', extensions }],
  });
  return path ?? null;
}

async function pickOpenFile(extensions: string[]): Promise<string | null> {
  const path = await open({
    multiple: false,
    directory: false,
    filters: [{ name: 'Файл', extensions }],
  });
  return path ?? null;
}

async function exportData(): Promise<void> {
  try {
    const range = await exportRangeDialog();
    if (range === null) return;
    const path = await pickSaveFile(['csv'], 'moneta-transactions.csv');
    if (!path) return;
    const from = range === 'all' ? null : range.from;
    const to = range === 'all' ? null : range.to;
    const count = await api.exportCsv(path, from, to);
    toast(count > 0 ? `Экспортировано операций: ${count}` : 'Операций за период нет — файл с заголовком создан');
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Не удалось экспортировать CSV');
  }
}

/** Общий флоу импорта: выбор файла → превью → подтверждение → запись. */
async function runImport(preview: (path: string) => ReturnType<typeof api.importCsvPreview>): Promise<void> {
  const path = await pickOpenFile(['csv']);
  if (!path) return;
  const previewData = await preview(path);
  importReportDialog(previewData, async (selectedRows) => {
    try {
      const result = await api.importCsvApply({ ...previewData, valid_rows: selectedRows });
      await refreshAll();
      const extra = [
        result.created_categories ? `новых категорий: ${result.created_categories}` : '',
        result.created_accounts ? `новых счетов: ${result.created_accounts}` : '',
      ]
        .filter(Boolean)
        .join(', ');
      const skipped = previewData.valid_rows.length - selectedRows.length;
      const skippedNote = skipped ? ` (пропущено совпадений: ${skipped})` : '';
      toast(`Импортировано операций: ${result.imported}${skippedNote}${extra ? `, ${extra}` : ''}`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось импортировать');
    }
  });
}

async function importData(): Promise<void> {
  try {
    await runImport((path) => api.importCsvPreview(path));
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Не удалось прочитать файл');
  }
}

/** Импорт выписки банка (Т-Банк, Сбер, ДзенМани). */
async function importBankData(): Promise<void> {
  try {
    await runImport((path) => api.importBankCsvPreview(path));
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Не удалось разобрать выписку');
  }
}

async function backupData(): Promise<void> {
  try {
    const path = await pickSaveFile(['db'], `moneta-backup-${todayIso()}.db`);
    if (!path) return;
    await api.backupDatabase(path);
    toast('Резервная копия создана');
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Не удалось создать копию');
  }
}

async function restoreData(): Promise<void> {
  try {
    const path = await pickOpenFile(['db']);
    if (!path) return;
    const ok = await confirmDialog(
      'Текущая база будет заменена данными из копии. Автоматическая страховочная копия текущей базы будет сохранена рядом с ней. Продолжить?',
      'Восстановить',
    );
    if (!ok) return;
    const preRestore = await api.restoreDatabase(path);
    await refreshAll();
    toast(`База восстановлена. Страховочная копия: ${preRestore}`);
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Не удалось восстановить базу');
  }
}

/** Зашифрованная копия базы: пароль спрашивается и нигде не сохраняется. */
async function backupEncryptedData(): Promise<void> {
  try {
    const password = await promptDialog(
      'Зашифрованная копия',
      'Пароль копии',
      '',
      {
        password: true,
        hint: 'Копия шифруется форматом age (scrypt + ChaCha20-Poly1305). Без пароля восстановить её невозможно — сохраните его отдельно.',
      },
    );
    if (!password) return;
    const path = await pickSaveFile(['age'], `moneta-backup-${todayIso()}.age`);
    if (!path) return;
    await api.backupDatabaseEncrypted(path, password);
    toast('Зашифрованная копия создана');
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Не удалось создать зашифрованную копию');
  }
}

/** Восстановление из зашифрованной копии: пароль запрашивается отдельно. */
async function restoreEncryptedData(): Promise<void> {
  try {
    const path = await pickOpenFile(['age']);
    if (!path) return;
    const password = await promptDialog(
      'Восстановление из зашифрованной копии',
      'Пароль копии',
      '',
      { password: true },
    );
    if (!password) return;
    const ok = await confirmDialog(
      'Текущая база будет заменена данными из копии. Автоматическая страховочная копия текущей базы будет сохранена рядом с ней. Продолжить?',
      'Восстановить',
    );
    if (!ok) return;
    const preRestore = await api.restoreDatabaseEncrypted(path, password);
    await refreshAll();
    toast(`База восстановлена. Страховочная копия: ${preRestore}`);
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Не удалось восстановить из зашифрованной копии');
  }
}

// ---- Настройки ----

async function editPin(): Promise<void> {
  const action = await pinMenuDialog();
  if (action === null) return;
  if (action === 'remove') {
    await removePinFlow();
  } else {
    const hasPin = await api.pinStatus().catch(() => false);
    await setPinFlow(hasPin);
  }
  await updatePinRow();
}

async function updatePinRow(): Promise<void> {
  try {
    const has = await api.pinStatus();
    const label = $('#pinState');
    if (label) label.textContent = has ? 'Включён' : 'Выключен';
  } catch {
    // состояние PIN не критично
  }
}

// ---- Обновления: строка «Обновления» в настройках ----

function renderUpdateRow(): void {
  const u = updateState();
  const hint = !u.supported
    ? 'Обновления — в установленной версии'
    : {
        idle: 'Moneta проверяет их сама, дважды в сутки',
        checking: 'Проверяем…',
        none: 'У вас последняя версия',
        downloading: u.version
          ? u.percent > 0
            ? `Скачиваем ${u.version} — ${u.percent}%`
            : `Скачиваем ${u.version}…`
          : 'Скачиваем…',
        downloaded: `${u.version ?? 'Обновление'} скачана — можно перезапуститься`,
        error: 'Не удалось проверить — попробуйте ещё раз',
      }[u.status];
  $('#updateHint').textContent = hint;
  ($('#updateCheck') as HTMLButtonElement).disabled =
    !u.supported || u.status === 'checking' || u.status === 'downloading';
  ($('#updateInstall') as HTMLButtonElement).hidden = u.status !== 'downloaded';
}

async function copyBudgetToNextMonth(): Promise<void> {
  try {
    const current = store.month;
    const next = shiftMonth(current, 1);
    const ok = await confirmDialog(
      `Скопировать лимиты месяца ${monthTitle(current)} в ${monthTitle(next)}? Уже заданные в целевом месяце лимиты не изменятся.`,
      'Скопировать',
    );
    if (!ok) return;
    const result = await api.copyBudgetMonth(current, next);
    invalidateAnalytics();
    await renderBudget();
    toast(
      `Бюджет скопирован: ${result.category_limits_copied} лимитов категорий${result.total_copied ? ' и общий лимит' : ''}`,
    );
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Не удалось скопировать бюджет');
  }
}

async function editCurrency(): Promise<void> {
  if (!store.settings) return;
  // Первая версия поддерживает только RUB — честно сообщаем об этом.
  const ok = await ask(
    'В этой версии Moneta используется валюта RUB (₽). Поддержка других валют появится в следующих версиях. Продолжить с RUB?',
    { title: 'Валюта', kind: 'info' },
  );
  if (ok) {
    store.settings.currency = 'RUB';
    store.settings.currency_symbol = '₽';
    await api.saveSettings(store.settings);
    toast('Валюта: RUB ₽');
  }
}

async function toggleNotifications(e: Event): Promise<void> {
  if (!store.settings) return;
  const checked = (e.target as HTMLInputElement).checked;
  store.settings.budget_notifications = checked;
  try {
    await api.saveSettings(store.settings);
    toast(checked ? 'Уведомления включены' : 'Уведомления выключены');
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Не удалось сохранить настройку');
  }
}

// ---- Обработчики ----

function bindEvents(): void {
  // Навигация
  $$('[data-page]').forEach((b) =>
    b.addEventListener('click', (e) => {
      e.preventDefault();
      setPage((b as HTMLElement).dataset.page ?? 'home');
    }),
  );

  // Модалка операции
  $('#navAdd').addEventListener('click', () => openModal());
  $('#transactionsAdd').addEventListener('click', () => openModal());
  $('#closeModal').addEventListener('click', closeModal);
  $('#modalBackdrop').addEventListener('mousedown', (e) => {
    if (e.target === $('#modalBackdrop')) closeModal();
  });
  document.addEventListener('keydown', onGlobalKeydown, true);
  document.addEventListener('keydown', trapMainModalFocus);
  $$('#transactionForm .type-switch button').forEach((b) =>
    b.addEventListener('click', () => {
      selectedType = (b as HTMLElement).dataset.type as 'income' | 'expense';
      syncTypeSwitch();
      selectedCategoryId = renderCategoryPicker(selectedType, selectedCategoryId);
    }),
  );
  $('#categoryPicker').addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-category]') as HTMLElement | null;
    if (!btn) return;
    selectedCategoryId = Number(btn.dataset.category);
    renderCategoryPicker(selectedType, selectedCategoryId);
  });
  $('#accountPicker').addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-account]') as HTMLElement | null;
    if (!btn) return;
    selectedAccountId = Number(btn.dataset.account);
    renderAccountPicker(selectedAccountId);
  });
  $('#transactionForm').addEventListener('submit', submitTransaction);
  // Автокатегории: подсказка по заметке с задержкой.
  $('#noteInput').addEventListener('input', scheduleSuggest);

  // Переводы (операции не меняются — окно истории не перезагружаем)
  $('#transferBtn').addEventListener('click', async () => {
    const done = await transferDialog();
    if (done) await refreshAll({ skipTransactions: true });
  });

  // Список операций: фильтры, поиск (запрос к backend с задержкой)
  $('#transactionFilters').addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-filter]');
    if (!btn) return;
    $$('#transactionFilters button').forEach((x) => x.classList.toggle('selected', x === btn));
    void renderTransactions();
  });
  let searchTimer: number | null = null;
  $('#transactionSearch').addEventListener('input', () => {
    if (searchTimer !== null) window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => void renderTransactions(), 300);
  });
  $('#clearSearch').addEventListener('click', () => {
    ($('#transactionSearch') as HTMLInputElement).value = '';
    void renderTransactions();
  });
  $('#filterToggle').addEventListener('click', () => $('#extraFilters').classList.toggle('hidden'));
  $('#resetFilters').addEventListener('click', () => {
    ($('#categoryFilter') as HTMLSelectElement).value = 'all';
    ($('#accountFilter') as HTMLSelectElement).value = 'all';
    ($('#periodFilter') as HTMLSelectElement).value = 'all';
    ($('#transactionSearch') as HTMLInputElement).value = '';
    $$('#transactionFilters button').forEach((b) => b.classList.toggle('selected', (b as HTMLElement).dataset.filter === 'all'));
    void renderTransactions();
  });
  $('#categoryFilter').addEventListener('change', () => void renderTransactions());
  $('#accountFilter').addEventListener('change', () => void renderTransactions());
  $('#periodFilter').addEventListener('change', () => void renderTransactions());

  // Клик по операции → детали (переводы — свои детали); кнопки догрузки истории
  $('#allTransactions').addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    if (target.closest('[data-history-more]')) {
      void loadMore().then(() => paintTransactions());
      return;
    }
    if (target.closest('[data-history-retry]')) {
      void loadFirstPage().then(() => paintTransactions());
      return;
    }
    const transferRow = target.closest('[data-transfer-id]') as HTMLElement | null;
    if (transferRow) {
      const id = Number(transferRow.dataset.transferId);
      const transfer = store.transfers.find((x) => x.id === id);
      if (transfer) transferDetails(transfer, () => void refreshAll({ skipTransactions: true }));
      return;
    }
    const row = target.closest('.transaction-row') as HTMLElement | null;
    if (!row) return;
    const id = Number(row.dataset.id);
    const tx = store.transactions.find((t) => t.id === id);
    if (!tx) return;
    transactionDetails(tx, (t) => openModal(t.type, t), () => afterTransactionRemoved(tx.id), afterTransactionRestored);
  });
  $('#recentTransactions').addEventListener('click', (e) => {
    const transferRow = (e.target as HTMLElement).closest('[data-transfer-id]') as HTMLElement | null;
    if (transferRow) {
      const id = Number(transferRow.dataset.transferId);
      const transfer = store.transfers.find((x) => x.id === id);
      if (transfer) transferDetails(transfer, () => void refreshAll({ skipTransactions: true }));
      return;
    }
    const row = (e.target as HTMLElement).closest('.transaction-row') as HTMLElement | null;
    if (!row) return;
    const id = Number(row.dataset.id);
    const tx = store.transactions.find((t) => t.id === id);
    if (!tx) return;
    setPage('transactions');
    transactionDetails(tx, (t) => openModal(t.type, t), () => afterTransactionRemoved(tx.id), afterTransactionRestored);
  });

  // Счета: клик по карточке → операции этого счёта
  $('#accountStrip').addEventListener('click', (e) => {
    const more = (e.target as HTMLElement).closest('#accountsMore') as HTMLElement | null;
    if (more) {
      accountsManagerDialog(() => void refreshAll());
      return;
    }
    const chip = (e.target as HTMLElement).closest('[data-account]') as HTMLElement | null;
    if (!chip) return;
    const id = Number(chip.dataset.account);
    setPage('transactions');
    $('#extraFilters').classList.remove('hidden');
    ($('#accountFilter') as HTMLSelectElement).value = String(id);
    void renderTransactions();
  });
  $('#manageAccounts').addEventListener('click', () => accountsManagerDialog(() => void refreshAll()));

  // Аналитика: период автоматически рассчитывается относительно текущей даты.
  $('#analyticsPeriod').addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-period]');
    if (!btn) return;
    analyticsPeriod = (btn as HTMLElement).dataset.period as 'week' | 'month' | 'quarter' | 'year';
    document.querySelectorAll('#analyticsPeriod button').forEach((x) => x.classList.toggle('selected', x === btn));
    void renderAnalytics(analyticsPeriod);
  });

  // Бюджет: месяц и лимиты
  $('#budgetMonth').addEventListener('click', () => {
    monthPickerDialog(store.month, async (month) => {
      store.month = month;
      syncMonthLabels();
      await renderBudget();
    });
  });
  $('#editBudget').addEventListener('click', async () => {
    const current = (await budgetFor(store.month)).total_limit_rubles;
    const value = await promptDialog('Месячный лимит', 'Лимит в рублях (0 — снять)', current ? String(current) : '');
    if (value === null) return;
    try {
      await api.setBudgetTotalLimit(store.month, value.replace(',', '.'));
      invalidateAnalytics();
      await renderBudget();
      await renderHome();
      toast('Месячный лимит обновлён');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось сохранить лимит');
    }
  });
  $('#addCategoryLimit').addEventListener('click', async () => {
    const limits = await categoryBudgetsFor(store.month);
    const candidates = visibleCategories('expense').filter((c) => !limits.some((l) => l.category_id === c.id));
    if (!candidates.length) {
      toast('У всех категорий расходов уже есть лимиты');
      return;
    }
    const name = await promptDialog('Категория', `Название из списка: ${candidates.map((c) => c.name).join(', ')}`);
    if (name === null) return;
    const category = candidates.find((c) => c.name.toLowerCase() === name.trim().toLowerCase());
    if (!category) {
      toast('Категория не найдена или лимит ей уже задан');
      return;
    }
    const amount = await promptDialog('Лимит категории', 'Лимит в рублях', '3000');
    if (amount === null) return;
    try {
      await api.setCategoryBudgetLimit(store.month, category.id, amount.replace(',', '.'));
      invalidateAnalytics();
      await renderBudget();
      toast('Лимит категории обновлён');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось сохранить лимит');
    }
  });
  $('#budgetCategories').addEventListener('click', async (e) => {
    const row = (e.target as HTMLElement).closest('.budget-category') as HTMLElement | null;
    if (!row) return;
    const id = Number(row.dataset.id);
    const limit = (await categoryBudgetsFor(store.month)).find((l) => l.category_id === id);
    const category = store.categories.find((c) => c.id === id);
    if (!limit || !category) return;
    const value = await promptDialog(`Лимит: ${category.name}`, 'Новый лимит в рублях (0 — снять)', String(limit.limit_rubles));
    if (value === null) return;
    try {
      await api.setCategoryBudgetLimit(store.month, id, value.replace(',', '.'));
      invalidateAnalytics();
      await renderBudget();
      toast('Лимит категории обновлён');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось сохранить лимит');
    }
  });

  // Настройки
  $('#currencySetting').addEventListener('click', () => void editCurrency());
  $('#themeSetting').addEventListener('click', () => void editTheme());
  $('#notificationsSetting').addEventListener('change', (e) => void toggleNotifications(e));
  $('#recurringSetting').addEventListener('click', () =>
    recurringManagerDialog(() => void refreshAll()),
  );
  $('#pinSetting').addEventListener('click', () => void editPin());
  $('#exportData').addEventListener('click', () => void exportData());
  $('#importData').addEventListener('click', () => void importData());
  $('#importBankData').addEventListener('click', () => void importBankData());
  $('#addPlanned').addEventListener('click', () => void openPlannedDialog());
  $('#templatesSetting').addEventListener('click', () => {
    import('./dialogs/templates').then((m) =>
      m.templatesDialog((prefill) => openModal(prefill.type, undefined, prefill)),
    );
  });
  $('#rulesSetting').addEventListener('click', () => {
    import('./dialogs/rules').then((m) => m.rulesDialog());
  });
  // Горячие клавиши (Этап F): N — новая операция, F — поиск по операциям.
  // Не срабатывают в полях ввода и при открытом диалоге.
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement;
    if (target.matches('input, textarea, select')) return;
    if (dialogOpen() || !$('#modalBackdrop').classList.contains('hidden')) return;
    const key = e.key.toLowerCase();
    if (key === 'n' || key === 'т') {
      e.preventDefault();
      openModal();
    } else if (key === 'f' || key === 'а') {
      e.preventDefault();
      setPage('transactions');
      ($('#transactionSearch') as HTMLInputElement).focus();
    } else if (key === 'c' || key === 'с') {
      e.preventDefault();
      setPage('calendar');
    }
  });
  $('#scenariosBtn').addEventListener('click', () => {
    import('./dialogs/scenarios').then((m) => m.scenariosDialog());
  });
  // Хаб «Финансы» и календарь — кнопки в шапке аналитики, рядом со «Сценариями».
  $('#financeBtn').addEventListener('click', () => {
    import('./dialogs/finance').then((m) =>
      m.financeHubDialog({
        accounts: () => accountsManagerDialog(() => void refreshAll()),
        goals: () => goalsManagerDialog(() => void renderHome()),
        debts: () => debtsManagerDialog(() => void refreshAll()),
        archive: () => debtsManagerDialog(() => void refreshAll(), 'archive'),
        reports: () => {
          import('./dialogs/reports').then((mod) => mod.reportsDialog(pickSaveFile));
        },
      }),
    );
  });
  $('#calendarBtn').addEventListener('click', () => setPage('calendar'));
  $$('#calendarPeriod button').forEach((b) =>
    b.addEventListener('click', () => {
      const raw = (b as HTMLElement).dataset.days;
      setCalendarDays(raw === 'month' ? 'month' : Number(raw) as 30 | 60 | 90);
    }),
  );
  $('#backupData').addEventListener('click', () => void backupData());
  $('#restoreData').addEventListener('click', () => void restoreData());
  $('#backupEncryptedData').addEventListener('click', () => void backupEncryptedData());
  $('#restoreEncryptedData').addEventListener('click', () => void restoreEncryptedData());
  $('#updateCheck').addEventListener('click', () => void checkForUpdate({ manual: true }));
  $('#updateInstall').addEventListener('click', () => void installUpdate());
  $('#manageCategories').addEventListener('click', () => manageCategoriesDialog(() => void refreshAll()));
  $('#quickSearchBtn').addEventListener('click', () => {
    setPage('transactions');
    ($('#transactionSearch') as HTMLInputElement).focus();
  });

  // Цели накоплений: с главной
  $('#manageGoals').addEventListener('click', () =>
    goalsManagerDialog(() => void renderHome()),
  );
  $('#homeGoals').addEventListener('click', () =>
    goalsManagerDialog(() => void renderHome()),
  );

  // Долги, займы и вклады: активные записи и архив
  $('#debtsArchive').addEventListener('click', () =>
    debtsManagerDialog(() => void refreshAll(), 'archive'),
  );
  $('#homeDebts').addEventListener('click', () =>
    debtsManagerDialog(() => void refreshAll()),
  );

  // Копия бюджета на следующий месяц
  $('#copyBudgetNext').addEventListener('click', () => void copyBudgetToNextMonth());
}

// ---- Старт ----

async function start(): Promise<void> {
  if (!isTauri) {
    // Браузерное демо: тот же интерфейс команд на мок-хранилище,
    // чтобы вёрстку и сценарии можно было проверять без Tauri.
    const { createMockHandlers } = await import('./mock-backend');
    const handlers = createMockHandlers();
    configureInvoke(async (cmd, args) => {
      const handler = handlers[cmd];
      if (!handler) throw new Error(`Мок: команда ${cmd} не реализована`);
      return handler((args ?? {}) as Record<string, unknown>);
    });
  } else {
    // Трей: событие «быстрое добавление» открывает форму операции.
    void listen('quick-add', () => {
      setPage('home');
      openModal();
    }).catch(() => undefined);
  }
  // PIN-блокировка: если PIN задан, интерфейс не показывается до ввода.
  await maybeLock();
  try {
    const version = await api.appVersion();
    $('#appVersion').textContent = `Версия ${version}`;
  } catch {
    // версия не критична
  }
  onUpdate(renderUpdateRow);
  renderUpdateRow();
  startUpdateChecks();
  bindEvents();

  if (!isTauri) {
    // Пояснение для разработчика, открывшего интерфейс в браузере.
    toast('Демо-режим браузера: backend доступен только в приложении');
  }

  // Скелетоны вместо мигания пустоты до первой загрузки.
  $('#recentTransactions').innerHTML = staggerSkeleton();
  $('#allTransactions').innerHTML = staggerSkeleton();
  $('#homeLegend').innerHTML = staggerSkeleton();

  await bootstrapStore();
  if (store.loadError) {
    $('#recentTransactions').innerHTML = `<div class="empty-state"><i data-lucide="triangle-alert"></i>${store.loadError}</div>`;
    $('#allTransactions').innerHTML = `<div class="empty-state"><i data-lucide="triangle-alert"></i>${store.loadError}</div>`;
    renderIcons();
    toastWithAction(store.loadError, { label: 'Ок', onClick: () => undefined });
    return;
  }

  // Тема применяется как можно раньше после загрузки настроек.
  applyTheme(store.settings?.theme ?? 'dark');

  // Повторяющиеся операции: создаем списания за наступившие даты
  // (в приложении backend уже сделал это при старте — вызов ничего не добавит).
  try {
    const created = await api.applyRecurringNow();
    if (created > 0) await loadCore();
  } catch {
    // не критично: backend мог уже применить правила
  }

  // Первая страница истории операций (дальше — по кнопке «Показать ещё»).
  await loadFirstPage();

  // Отметка переключателя уведомлений из настроек
  ($('#notificationsSetting') as HTMLInputElement).checked = store.settings?.budget_notifications ?? true;
  void updatePinRow();

  store.month = currentMonth();
  syncMonthLabels();
  renderCategoryFilterOptions();
  renderAccountFilterOptions();
  await renderTransactions();
  await renderHome();
  await renderBudget();
  renderIcons();
}

function staggerSkeleton(): string {
  return '<div class="skeleton-list"><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div></div>';
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => void start());
} else {
  void start();
}
