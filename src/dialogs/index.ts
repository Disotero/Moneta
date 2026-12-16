/**
 * dialogs/index.ts — публичный API модальных диалогов.
 *
 * Бывший dialogs.ts разложен по файлам: каркас окон, подтверждения,
 * категории, счета, правила, цели, PIN, импорт/экспорт.
 */

export { openPanelModal, type ModalHandle } from './modal';
export { confirmDialog } from './confirm';
export { promptDialog } from './prompt';
export { monthPickerDialog } from './month-picker';
export { importReportDialog, exportRangeDialog } from './import-export';
export { transactionDetails, transferDetails } from './transaction-details';
export { manageCategoriesDialog, categoryEditor, moveTransactionsDialog } from './categories';
export { recurringManagerDialog, recurringEditor } from './recurring';
export { goalsManagerDialog, goalEditor } from './goals';
export { debtsManagerDialog, debtEditor, debtPaymentDialog } from './debts';
export { pinMenuDialog, pinPromptDialog, setPinFlow, removePinFlow } from './pin';
export { accountsManagerDialog, accountEditor, transferDialog, defaultDate } from './accounts';
