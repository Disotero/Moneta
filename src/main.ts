/**
 * main.ts — точка входа интерфейса Moneta.
 *
 * Инициализирует транспорт Tauri (или mock для браузера), навешивает
 * обработчики на все элементы прототипа и перерисовывает экраны из
 * данных backend. Демонстрационные массивы прототипа больше не используются.
 */

import { core } from '@tauri-apps/api';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open, save, ask } from '@tauri-apps/plugin-dialog';
import { api, configureInvoke, type Transaction, type TransactionInput } from './services/api';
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
  renderAnalytics,
  renderBudget,
  renderCategoryFilterOptions,
  renderCategoryPicker,
  renderHome,
  renderTransactions,
} from './render';
import {
  confirmDialog,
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
} from './dialogs';
import { maybeLock } from './lock';
import { $, $$, renderIcons, toast } from './ui';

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
  document.getElementById('winClose')?.addEventListener('click', () => void appWindow.close());
}

setupWindowChrome();

// ---- Состояние UI ----

let selectedType: 'expense' | 'income' = 'expense';
let selectedCategoryId: number | null = null;
let editingTransactionId: number | null = null;
let analyticsPeriod: 'week' | 'month' | 'quarter' | 'year' = 'month';
let analyticsMonth = currentMonth();

/** Показывает выбранные месяцы на кнопках аналитики и бюджета. */
function syncMonthLabels(): void {
  const analyticsSpan = document.querySelector('#analyticsMonth span');
  if (analyticsSpan) analyticsSpan.textContent = monthTitle(analyticsMonth);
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
  if (name === 'analytics') void renderAnalytics(analyticsPeriod, analyticsMonth);
  if (name === 'budget') void renderBudget();
}

/** Полное обновление всех экранов после изменения данных. */
async function refreshAll(): Promise<void> {
  await loadCore();
  invalidateAnalytics();
  await renderHome();
  renderTransactions();
  renderCategoryFilterOptions();
  syncMonthLabels();
  await renderBudget();
  const active = $('.page.active')?.id.replace('page-', '');
  if (active === 'analytics') await renderAnalytics(analyticsPeriod, analyticsMonth);
}

// ---- Модальное окно операции ----

function openModal(type?: 'expense' | 'income', editing?: Transaction): void {
  // Для новой операции сохраняем последний выбранный тип (доход/расход),
  // а поля формы всегда очищаем — старые значения не должны переноситься.
  selectedType = editing?.type ?? type ?? selectedType;
  editingTransactionId = editing?.id ?? null;
  $('#modalTitle').textContent = editing ? 'Изменить операцию' : 'Новая операция';
  $('#submitTransaction').textContent = editing ? 'Сохранить' : 'Добавить операцию';
  const typeSwitch = $('#transactionForm').querySelector('.type-switch') as HTMLElement | null;
  typeSwitch?.style.setProperty('display', editing ? 'none' : '');
  ($('#amountInput') as HTMLInputElement).value = editing ? String(editing.amount_rubles) : '';
  ($('#dateInput') as HTMLInputElement).value = editing ? editing.date : todayIso();
  ($('#noteInput') as HTMLInputElement).value = editing ? editing.note : '';
  syncTypeSwitch();
  selectedCategoryId = editing?.category_id ?? null;
  selectedCategoryId = renderCategoryPicker(selectedType, selectedCategoryId);
  $('#modalBackdrop').classList.remove('hidden');
  renderIcons();
  ($('#amountInput') as HTMLInputElement).focus();
}

function closeModal(): void {
  $('#modalBackdrop').classList.add('hidden');
  editingTransactionId = null;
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
  };
  try {
    if (editingTransactionId) {
      await api.updateTransaction(editingTransactionId, input);
      toast('Операция обновлена');
    } else {
      await api.createTransaction(input);
      toast('Операция добавлена');
    }
    closeModal();
    await refreshAll();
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

async function importData(): Promise<void> {
  try {
    const path = await pickOpenFile(['csv']);
    if (!path) return;
    const preview = await api.importCsvPreview(path);
    importReportDialog(preview.valid_rows.length, preview.errors, preview.new_categories, async () => {
      try {
        const result = await api.importCsvApply(preview);
        await refreshAll();
        toast(`Импортировано операций: ${result.imported}${result.created_categories ? `, новых категорий: ${result.created_categories}` : ''}`);
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Не удалось импортировать');
      }
    });
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Не удалось прочитать файл');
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

async function editTheme(): Promise<void> {
  if (!store.settings) return;
  const answer = await ask('В Moneta реализована тёмная тема. Светлая тема — в планах следующих версий. Оставить тёмную?', { title: 'Тема оформления', kind: 'info' });
  if (answer) {
    store.settings.theme = 'dark';
    await api.saveSettings(store.settings);
    toast('Тема: тёмная');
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
  $('#homeAdd').addEventListener('click', () => openModal());
  $('#transactionsAdd').addEventListener('click', () => openModal());
  $('#closeModal').addEventListener('click', closeModal);
  $('#modalBackdrop').addEventListener('mousedown', (e) => {
    if (e.target === $('#modalBackdrop')) closeModal();
  });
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
  $('#transactionForm').addEventListener('submit', submitTransaction);

  // Список операций: фильтры, поиск
  $('#transactionFilters').addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-filter]');
    if (!btn) return;
    $$('#transactionFilters button').forEach((x) => x.classList.toggle('selected', x === btn));
    renderTransactions();
  });
  $('#transactionSearch').addEventListener('input', renderTransactions);
  $('#clearSearch').addEventListener('click', () => {
    ($('#transactionSearch') as HTMLInputElement).value = '';
    renderTransactions();
  });
  $('#filterToggle').addEventListener('click', () => $('#extraFilters').classList.toggle('hidden'));
  $('#resetFilters').addEventListener('click', () => {
    ($('#categoryFilter') as HTMLSelectElement).value = 'all';
    ($('#transactionSearch') as HTMLInputElement).value = '';
    $$('#transactionFilters button').forEach((b) => b.classList.toggle('selected', (b as HTMLElement).dataset.filter === 'all'));
    renderTransactions();
  });
  $('#categoryFilter').addEventListener('change', renderTransactions);

  // Клик по операции → детали
  $('#allTransactions').addEventListener('click', (e) => {
    const row = (e.target as HTMLElement).closest('.transaction-row') as HTMLElement | null;
    if (!row) return;
    const id = Number(row.dataset.id);
    const tx = store.transactions.find((t) => t.id === id);
    if (!tx) return;
    transactionDetails(tx, (t) => openModal(t.type, t), () => void refreshAll());
  });
  $('#recentTransactions').addEventListener('click', (e) => {
    const row = (e.target as HTMLElement).closest('.transaction-row') as HTMLElement | null;
    if (!row) return;
    const id = Number(row.dataset.id);
    const tx = store.transactions.find((t) => t.id === id);
    if (!tx) return;
    setPage('transactions');
    transactionDetails(tx, (t) => openModal(t.type, t), () => void refreshAll());
  });

  // Аналитика: период и месяц
  $('#analyticsPeriod').addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-period]');
    if (!btn) return;
    analyticsPeriod = (btn as HTMLElement).dataset.period as 'week' | 'month' | 'quarter' | 'year';
    $$('#analyticsPeriod button').forEach((x) => x.classList.toggle('selected', x === btn));
    void renderAnalytics(analyticsPeriod, analyticsMonth);
  });
  $('#analyticsMonth').addEventListener('click', () => {
    monthPickerDialog(analyticsMonth, async (month) => {
      analyticsMonth = month;
      syncMonthLabels();
      await renderAnalytics(analyticsPeriod, analyticsMonth);
    });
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
  $('#backupData').addEventListener('click', () => void backupData());
  $('#restoreData').addEventListener('click', () => void restoreData());
  $('#manageCategories').addEventListener('click', () => manageCategoriesDialog(() => void refreshAll()));
  $('#quickSearchBtn').addEventListener('click', () => {
    setPage('transactions');
    ($('#transactionSearch') as HTMLInputElement).focus();
  });

  // Цели накоплений: из настроек и с главной
  $('#manageGoals').addEventListener('click', () =>
    goalsManagerDialog(() => void renderHome()),
  );
  $('#homeGoals').addEventListener('click', () =>
    goalsManagerDialog(() => void renderHome()),
  );
  $('#manageGoalsSetting').addEventListener('click', () =>
    goalsManagerDialog(() => void renderHome()),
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
  }
  // PIN-блокировка: если PIN задан, интерфейс не показывается до ввода.
  await maybeLock();
  try {
    const version = await api.appVersion();
    $('#appVersion').textContent = `Версия ${version}`;
  } catch {
    // версия не критична
  }
  bindEvents();

  if (!isTauri) {
    // Пояснение для разработчика, открывшего интерфейс в браузере.
    toast('Демо-режим браузера: backend доступен только в приложении');
  }

  await bootstrapStore();
  if (store.loadError) {
    $('#recentTransactions').innerHTML = `<div class="empty-state"><i data-lucide="triangle-alert"></i>${store.loadError}</div>`;
    $('#allTransactions').innerHTML = `<div class="empty-state"><i data-lucide="triangle-alert"></i>${store.loadError}</div>`;
    renderIcons();
    toast(store.loadError);
    return;
  }

  // Повторяющиеся операции: создаем списания за наступившие даты
  // (в приложении backend уже сделал это при старте — вызов ничего не добавит).
  try {
    const created = await api.applyRecurringNow();
    if (created > 0) await loadCore();
  } catch {
    // не критично: backend мог уже применить правила
  }

  // Отметка переключателя уведомлений из настроек
  ($('#notificationsSetting') as HTMLInputElement).checked = store.settings?.budget_notifications ?? true;
  void updatePinRow();

  store.month = currentMonth();
  analyticsMonth = currentMonth();
  syncMonthLabels();
  renderCategoryFilterOptions();
  renderTransactions();
  await renderHome();
  await renderBudget();
  renderIcons();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => void start());
} else {
  void start();
}
