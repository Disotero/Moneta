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
import { open, save } from '@tauri-apps/plugin-dialog';
import { api, configureInvoke, type Transaction, type TransactionInput } from './services/api';
import {
  checkForUpdate,
  installUpdate,
  onUpdate,
  startUpdateChecks,
  updateState,
} from './services/updater';
import { currentMonth, money, monthTitle, parseMinor, shiftMonth, todayIso } from './format';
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
  history,
  loadFirstPage,
  loadMore,
  reloadWindow,
} from './history';
import { onCalendarTransaction, openPlannedDialog, refreshCalendar, setCalendarDays } from './calendar';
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
import { activeBackdrop, openPanelModal, restoreModalFocus, syncModalLayers, trapDialogTab } from './dialogs/modal';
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
  document.getElementById('winMaximize')?.addEventListener('click', () => void appWindow.toggleMaximize());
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
  if (icon) {
    icon.innerHTML = `<i data-lucide="${light ? 'sun' : 'moon'}"></i>`;
    renderIcons(icon);
  }
}

async function editTheme(): Promise<void> {
  if (!store.settings) return;
  const next = store.settings.theme === 'light' ? 'dark' : 'light';
  try {
    await saveSettings({ theme: next });
    $<HTMLButtonElement>('#themeSetting').focus({ preventScroll: true });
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
    const selected = (b as HTMLElement).dataset.type === selectedType;
    b.classList.toggle('selected', selected);
    b.setAttribute('aria-pressed', String(selected));
  });
}

// ---- Переключение экранов ----

function setPage(name: string): void {
  $$('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${name}`));
  $$('.nav-item').forEach((b) => {
    const active = (b as HTMLElement).dataset.page === name;
    b.classList.toggle('active', active);
    if (active) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  $('.page.active').scrollTo(0, 0);
  $<HTMLElement>('.page.active h1').focus({ preventScroll: true });
  renderIcons();
  if (name === 'analytics') {
    void renderAnalytics(analyticsPeriod).catch(() => toast('Не удалось загрузить аналитику'));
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
  renderCategoryFilterOptions();
  renderAccountFilterOptions();
  await renderTransactions();
  syncMonthLabels();
  await renderBudget();
  const active = $('.page.active')?.id.replace('page-', '');
  if (active === 'analytics') {
    await renderAnalytics(analyticsPeriod);
    await import('./habits-view').then((module) => module.renderHabits());
  }
}

/** Удаление операции: строка убирается из окна на месте, без перезагрузки истории. */
async function afterTransactionRemoved(id: number): Promise<void> {
  await applyDeleted(id);
  await refreshAll({ skipTransactions: true });
}

/** Восстановление операции (undo): строка вставляется в окно на месте. */
async function afterTransactionRestored(tx: Transaction): Promise<void> {
  await applyCreated(tx);
  await refreshAll({ skipTransactions: true });
}

// ---- Модальное окно операции ----

let suggestTimer: number | null = null;
let suggestionRequest = 0;
let transactionOpener: HTMLElement | null = null;
let savingTransaction = false;

function clearSuggestion(): void {
  ++suggestionRequest;
  if (suggestTimer !== null) window.clearTimeout(suggestTimer);
  suggestTimer = null;
  $('#categoryHint').classList.add('hidden');
}

function markSelection(selector: string, value: string): void {
  $$<HTMLButtonElement>(selector).forEach((button) => {
    const selected = (button.dataset.category ?? button.dataset.account) === value;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
}

function scheduleSuggest(): void {
  clearSuggestion();
  const note = $<HTMLInputElement>('#noteInput').value;
  if (editingTransactionId != null || !note.trim()) return;
  const request = suggestionRequest;
  const type = selectedType;
  const account = selectedAccountId;
  suggestTimer = window.setTimeout(async () => {
    try {
      const suggestion = await api.suggestCategory(type, note, account);
      if (request !== suggestionRequest || !suggestion || !visibleCategories(type).some((c) => c.id === suggestion.category_id)) return;
      selectedCategoryId = suggestion.category_id;
      markSelection('#categoryPicker [data-category]', String(selectedCategoryId));
      const origin = suggestion.source === 'rule' ? 'по правилу категоризации' : 'по похожим операциям';
      const hint = $('#categoryHint');
      hint.textContent = `Категория «${suggestion.category_name}» выбрана ${origin}`;
      hint.classList.remove('hidden');
    } catch {
      // Подсказка необязательна для сохранения операции.
    }
  }, 350);
}

function openModal(
  type?: 'expense' | 'income',
  editing?: Transaction,
  prefill?: { type: 'expense' | 'income'; category_id: number; account_id: number | null; amount_rubles: string | null; note: string },
): void {
  if (activeBackdrop()) return;
  transactionOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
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
  clearSuggestion();
  $('#transactionError').textContent = '';
  syncTypeSwitch();
  selectedCategoryId = editing?.category_id ?? prefill?.category_id ?? null;
  selectedCategoryId = renderCategoryPicker(selectedType, selectedCategoryId);
  if (prefill?.account_id != null && !editing) selectedAccountId = prefill.account_id;
  selectedAccountId = renderAccountPicker(selectedAccountId, editing?.account_id);
  const backdrop = $('#modalBackdrop');
  backdrop.classList.remove('hidden', 'closing');
  syncModalLayers();
  requestAnimationFrame(() => {
    if (!backdrop.classList.contains('closing')) backdrop.classList.add('open');
  });
  renderIcons(backdrop);
  $<HTMLElement>('#modalBackdrop .modal').scrollTop = 0;
  $<HTMLInputElement>('#amountInput').focus();
}

function closeModal(): void {
  if (savingTransaction) return;
  const backdrop = $('#modalBackdrop');
  if (activeBackdrop() !== backdrop) return;
  backdrop.classList.remove('open');
  backdrop.classList.add('closing');
  clearSuggestion();
  syncModalLayers();
  window.setTimeout(() => {
    if (backdrop.classList.contains('closing')) backdrop.classList.add('hidden');
  }, 240);
  editingTransactionId = null;
  restoreModalFocus(transactionOpener);
  transactionOpener = null;
}

function onGlobalKeydown(event: KeyboardEvent): void {
  if (activeBackdrop()?.id !== 'modalBackdrop') return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopImmediatePropagation();
    closeModal();
  } else {
    trapDialogTab(event, $<HTMLElement>('#modalBackdrop .modal'));
  }
}

async function submitTransaction(e: Event): Promise<void> {
  e.preventDefault();
  if (savingTransaction) return;
  const amountField = $<HTMLInputElement>('#amountInput');
  const amount = amountField.value.trim();
  const minor = parseMinor(amount);
  const error = $('#transactionError');
  error.textContent = '';
  if (minor == null || minor <= 0) {
    error.textContent = 'Введите сумму от 0,01 до 100 000 000 ₽, до двух знаков после запятой.';
    amountField.focus();
    return;
  }
  const date = ($('#dateInput') as HTMLInputElement).value;
  const note = ($('#noteInput') as HTMLInputElement).value.trim();
  if (!selectedCategoryId) {
    error.textContent = 'Выберите категорию';
    return;
  }
  if (!date) {
    error.textContent = 'Выберите дату';
    return;
  }
  const input: TransactionInput = {
    type: selectedType,
    category_id: selectedCategoryId,
    amount_rubles: String(minor / 100),
    date,
    note,
    account_id: selectedAccountId,
  };
  const submit = $<HTMLButtonElement>('#submitTransaction');
  savingTransaction = true;
  submit.disabled = true;
  clearSuggestion();
  const editingId = editingTransactionId;
  try {
    if (editingId != null) {
      await applyUpdated(await api.updateTransaction(editingId, input));
    } else {
      await applyCreated(await api.createTransaction(input));
    }
  } catch (err) {
    error.textContent = err instanceof Error ? err.message : 'Не удалось сохранить операцию';
    return;
  } finally {
    savingTransaction = false;
    submit.disabled = false;
    if (error.textContent) submit.focus();
  }

  closeModal();
  toast(editingId == null ? 'Операция добавлена' : 'Операция обновлена');
  try {
    await refreshAll({ skipTransactions: true });
    if (input.type === 'expense') await warnIfBudgetExceeded(input.date.slice(0, 7));
  } catch {
    toast('Операция сохранена. Не удалось обновить экран');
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

function editCurrency(): void {
  openPanelModal('Валюта', '<p class="dialog-text">Операции и балансы в Moneta хранятся в российских рублях (₽).</p>');
}

async function saveSettings(change: Partial<NonNullable<typeof store.settings>>): Promise<void> {
  if (!store.settings) return;
  const themeToggle = $<HTMLButtonElement>('#themeSetting');
  const notificationsToggle = $<HTMLInputElement>('#notificationsSetting');
  themeToggle.disabled = true;
  notificationsToggle.disabled = true;
  const next = { ...store.settings, ...change };
  try {
    await api.saveSettings(next);
    store.settings = next;
  } finally {
    themeToggle.disabled = false;
    notificationsToggle.disabled = false;
  }
}

async function toggleNotifications(e: Event): Promise<void> {
  if (!store.settings) return;
  const toggle = e.target as HTMLInputElement;
  try {
    await saveSettings({ budget_notifications: toggle.checked });
    toast(toggle.checked ? 'Уведомления включены' : 'Уведомления выключены');
  } catch (err) {
    toggle.checked = store.settings.budget_notifications;
    toast(err instanceof Error ? err.message : 'Не удалось сохранить настройку');
  }
}

function showExtraFilters(show: boolean): void {
  $('#extraFilters').classList.toggle('hidden', !show);
  $('#filterToggle').setAttribute('aria-expanded', String(show));
}

function selectHistoryType(type: string): void {
  $$<HTMLButtonElement>('#transactionFilters button').forEach((button) => {
    const selected = button.dataset.filter === type;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
}

function resetHistoryFilter(): void {
  $$<HTMLSelectElement>('#extraFilters select').forEach((select) => { select.value = 'all'; });
  $<HTMLInputElement>('#transactionSearch').value = '';
  selectHistoryType('all');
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
  $$('#transactionForm .type-switch button').forEach((b) =>
    b.addEventListener('click', () => {
      selectedType = (b as HTMLElement).dataset.type as 'income' | 'expense';
      syncTypeSwitch();
      selectedCategoryId = renderCategoryPicker(selectedType, selectedCategoryId);
      scheduleSuggest();
    }),
  );
  $('#categoryPicker').addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-category]') as HTMLElement | null;
    if (!btn) return;
    selectedCategoryId = Number(btn.dataset.category);
    clearSuggestion();
    markSelection('#categoryPicker [data-category]', String(selectedCategoryId));
  });
  $('#accountPicker').addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-account]') as HTMLElement | null;
    if (!btn) return;
    selectedAccountId = Number(btn.dataset.account);
    markSelection('#accountPicker [data-account]', String(selectedAccountId));
    scheduleSuggest();
  });
  $('#transactionForm').addEventListener('submit', submitTransaction);
  // Автокатегории: подсказка по заметке с задержкой.
  $('#noteInput').addEventListener('input', scheduleSuggest);
  $('#amountInput').addEventListener('input', () => { $('#transactionError').textContent = ''; });

  // Переводы (операции не меняются — окно истории не перезагружаем)
  $('#transferBtn').addEventListener('click', async () => {
    const done = await transferDialog();
    if (done) await refreshAll({ skipTransactions: true });
  });

  // Список операций: фильтры, поиск (запрос к backend с задержкой)
  $('#transactionFilters').addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-filter]');
    if (!btn) return;
    selectHistoryType((btn as HTMLElement).dataset.filter ?? 'all');
    void renderTransactions();
  });
  let searchTimer: number | null = null;
  $('#transactionSearch').addEventListener('input', () => {
    if (searchTimer !== null) window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => void renderTransactions(), 300);
  });
  $('#clearSearch').addEventListener('click', () => {
    const search = $<HTMLInputElement>('#transactionSearch');
    search.value = '';
    search.focus();
    void renderTransactions();
  });
  $('#filterToggle').addEventListener('click', () => showExtraFilters($('#extraFilters').classList.contains('hidden')));
  $('#resetFilters').addEventListener('click', () => {
    resetHistoryFilter();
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
    const tx = history.items.find((t) => t.id === id);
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
    const tx = store.recentTransactions.find((t) => t.id === id);
    if (!tx) return;
    transactionDetails(tx, (t) => openModal(t.type, t), () => afterTransactionRemoved(tx.id), afterTransactionRestored);
  });

  // Счета: клик по карточке → операции этого счёта
  $('#accountStrip').addEventListener('click', (e) => {
    const chip = (e.target as HTMLElement).closest('[data-account]') as HTMLElement | null;
    if (!chip) return;
    const id = Number(chip.dataset.account);
    setPage('transactions');
    resetHistoryFilter();
    showExtraFilters(true);
    ($('#accountFilter') as HTMLSelectElement).value = String(id);
    void renderTransactions();
  });
  $('#manageAccounts').addEventListener('click', () => accountsManagerDialog(() => void refreshAll()));

  // Аналитика: период автоматически рассчитывается относительно текущей даты.
  $('#analyticsPeriod').addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-period]');
    if (!btn) return;
    analyticsPeriod = (btn as HTMLElement).dataset.period as 'week' | 'month' | 'quarter' | 'year';
    $$('#analyticsPeriod button').forEach((x) => {
      x.classList.toggle('selected', x === btn);
      x.setAttribute('aria-pressed', String(x === btn));
    });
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
    try {
      const month = store.month;
      const limits = await categoryBudgetsFor(month);
      const candidates = visibleCategories('expense').filter((c) => !limits.some((l) => l.category_id === c.id));
      if (!candidates.length) {
        toast('У всех категорий расходов уже есть лимиты');
        return;
      }
      const options = candidates.map((category) => `<option value="${category.id}">${escapeHtml(category.name)}</option>`).join('');
      const dialog = openPanelModal('Лимит категории', `<form id="categoryLimitForm">
        <label class="field-label" for="budgetCategoryChoice">Категория</label>
        <select id="budgetCategoryChoice" class="dialog-select" autofocus>${options}</select>
        <label class="field-label" for="budgetCategoryAmount">Лимит в рублях</label>
        <input id="budgetCategoryAmount" class="dialog-input" inputmode="decimal" required>
        <div class="dialog-buttons"><button type="button" class="secondary-button" data-close>Отмена</button><button type="submit" class="primary-button">Сохранить</button></div>
      </form>`);
      const form = $<HTMLFormElement>('#categoryLimitForm');
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const category = Number($<HTMLSelectElement>('#budgetCategoryChoice', form).value);
        const field = $<HTMLInputElement>('#budgetCategoryAmount', form);
        const amount = parseMinor(field.value);
        if (amount == null || amount <= 0) {
          field.setCustomValidity('Введите положительную сумму в рублях с точностью до копеек.');
          field.reportValidity();
          field.addEventListener('input', () => field.setCustomValidity(''), { once: true });
          return;
        }
        const submit = $<HTMLButtonElement>('[type="submit"]', form);
        if (submit.disabled) return;
        submit.disabled = true;
        try {
          await api.setCategoryBudgetLimit(month, category, String(amount / 100));
          dialog.close();
          invalidateAnalytics();
          await renderBudget();
          toast('Лимит категории обновлён');
        } catch (err) {
          toast(err instanceof Error ? err.message : 'Не удалось сохранить лимит');
          submit.disabled = false;
        }
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось загрузить категории');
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
  $('#addPlanned').addEventListener('click', openPlannedDialog);
  onCalendarTransaction(refreshAll);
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
    if (e.metaKey || e.ctrlKey || e.altKey || e.repeat || e.isComposing || e.defaultPrevented) return;
    const target = e.target as HTMLElement;
    if (target.matches('input, textarea, select')) return;
    if (activeBackdrop()) return;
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
  let ready = false;
  let pendingQuickAdd = false;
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
      if (!ready) {
        pendingQuickAdd = true;
        return;
      }
      if (activeBackdrop()) return;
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

  // Скелетоны вместо мигания пустоты до первой загрузки.
  $('#recentTransactions').innerHTML = staggerSkeleton();
  $('#allTransactions').innerHTML = staggerSkeleton();
  $('#homeLegend').innerHTML = staggerSkeleton();

  await bootstrapStore();
  if (store.loadError) {
    $('#recentTransactions').innerHTML = `<div class="empty-state"><i data-lucide="triangle-alert"></i>${escapeHtml(store.loadError)}</div>`;
    $('#allTransactions').innerHTML = `<div class="empty-state"><i data-lucide="triangle-alert"></i>${escapeHtml(store.loadError)}</div>`;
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
  ready = true;
  if (pendingQuickAdd) openModal();
}

function staggerSkeleton(): string {
  return '<div class="skeleton-list"><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div></div>';
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => void start());
} else {
  void start();
}
