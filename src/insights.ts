/**
 * insights.ts — финансовые подсказки: дневной бюджет, прогноз конца
 * месяца и «хватит ли денег». Считается локально из данных backend:
 * темп расходов, лимит бюджета и предстоящие регулярные платежи
 * (концепция PlanFact/КУБ-24: движение денег ≠ прибыль).
 */

import type { Account, BudgetOverview, RecurringTransaction } from './services/api';
import { formatDate, money, todayIso } from './format';

export interface Insight {
  /** Иконка lucide для цветной плашки. */
  icon: string;
  /** Стиль плашки: обычная / предупреждение / успех. */
  tone: 'info' | 'warn' | 'ok';
  title: string;
  text: string;
}

/** Дней в месяце YYYY-MM. */
function daysInMonthOf(month: string): number {
  const [y, m] = month.split('-').map(Number);
  return new Date(y!, m!, 0).getDate();
}

/**
 * Дневной бюджет: сколько можно тратить в день, чтобы уложиться в лимит.
 * Показывается, только если на текущий месяц задан лимит.
 */
export function dayBudgetInsight(budget: BudgetOverview | null, today = todayIso()): Insight | null {
  if (!budget || budget.total_limit_minor <= 0) return null;
  const month = today.slice(0, 7);
  const daysTotal = daysInMonthOf(month);
  const dayOfMonth = Number(today.slice(8, 10));
  const daysLeft = Math.max(0, daysTotal - dayOfMonth);
  const leftRub = budget.left_minor / 100;

  if (budget.exceeded) {
    return {
      icon: 'flame',
      tone: 'warn',
      title: `Бюджет превышен на ${money((budget.spent_minor - budget.total_limit_minor) / 100)}`,
      text: 'Лимит месяца исчерпан. Расходы дальше увеличивают перерасход.',
    };
  }
  if (daysLeft === 0) {
    return {
      icon: 'check',
      tone: 'ok',
      title: `До конца месяца осталось ${money(leftRub)} из лимита`,
      text: 'Последний день месяца — лимит держится.',
    };
  }
  const perDay = leftRub / daysLeft;
  return {
    icon: 'calendar-clock',
    tone: 'info',
    title: `Можно тратить ~${money(perDay)} в день`,
    text: `Осталось ${money(leftRub)} лимита на ${daysLeft} ${pluralDays(daysLeft)} (до ${formatDate(endOfMonth(month))}).`,
  };
}

/**
 * Прогноз расходов на конец месяца по текущему темпу.
 * Учитывает предстоящие регулярные платежи текущего месяца: расходы
 * прибавляются к прогнозу, доходы — нет (зарплата не «расход»).
 */
export function forecastInsight(
  spentRub: number,
  budget: BudgetOverview | null,
  upcomingRecurring: RecurringTransaction[],
  today = todayIso(),
): Insight | null {
  const month = today.slice(0, 7);
  const daysTotal = daysInMonthOf(month);
  const dayOfMonth = Math.max(1, Number(today.slice(8, 10)));
  if (dayOfMonth < 2) return null; // слишком рано для прогноза

  const burnPerDay = spentRub / dayOfMonth;
  if (burnPerDay <= 0) return null;
  const projected = burnPerDay * daysTotal;
  const upcomingSum = upcomingExpenses(upcomingRecurring).reduce((s, r) => s + r.amount_rubles, 0);
  const projectedTotal = projected + upcomingSum;
  const limitRub = budget && budget.total_limit_minor > 0 ? budget.total_limit_rubles : null;

  if (limitRub != null) {
    if (spentRub > limitRub) return null;
    const diff = projectedTotal - limitRub;
    if (diff > 0) {
      const daysToSave = daysTotal - dayOfMonth;
      const perDay = daysToSave > 0 ? diff / daysToSave : diff;
      return {
        icon: 'trending-up',
        tone: 'warn',
        title: `Прогноз: перерасход ~${money(diff)} к концу месяца`,
        text: `При темпе ${money(burnPerDay)}/день выйдет ${money(projectedTotal)} из ${money(limitRub)}.${daysToSave > 0 ? ` Сократите траты примерно на ${money(perDay)} в день.` : ''}`,
      };
    }
    return {
      icon: 'trending-down',
      tone: 'ok',
      title: `Прогноз: уложитесь в лимит`,
      text: `При темпе ${money(burnPerDay)}/день выйдет ${money(projectedTotal)} из ${money(limitRub)} — запас ${money(limitRub - projectedTotal)}.`,
    };
  }
  return {
    icon: 'chart-line',
    tone: 'info',
    title: `Прогноз расходов: ${money(projectedTotal)} за месяц`,
    text: `Текущий темп — ${money(burnPerDay)}/день${upcomingSum > 0 ? `, плюс регулярные платежи ${money(upcomingSum)}` : ''}. Задайте лимит, чтобы получать прогноз «укладываюсь/перерасход».`,
  };
}

/** Регулярные правила-расходы (платежи), без доходов. */
export function upcomingExpenses(rules: RecurringTransaction[]): RecurringTransaction[] {
  return rules.filter((r) => r.type === 'expense');
}

/** Регулярные правила-доходы (зарплата, проценты). */
export function upcomingIncomes(rules: RecurringTransaction[]): RecurringTransaction[] {
  return rules.filter((r) => r.type === 'income');
}

/**
 * «Денег хватит до…»: общий баланс делится на темп трат с учётом
 * предстоящих платежей. Ответ на вечное «прибыль есть, а денег нет».
 */
export function runwayInsight(
  accounts: Account[],
  spentRub: number,
  upcomingRecurring: RecurringTransaction[],
  today = todayIso(),
): Insight | null {
  const balance = accounts.reduce((s, a) => s + a.balance_rubles, 0);
  if (balance <= 0) return null;
  const dayOfMonth = Math.max(1, Number(today.slice(8, 10)));
  const burnPerDay = spentRub / dayOfMonth;
  if (burnPerDay <= 0) return null;

  // Простая симуляция: каждый день списываем burnPerDay и ближайшие платежи.
  // Регулярные доходы (зарплата) прибавляются к остатку в свою дату,
  // а не списываются наравне с расходами.
  let rest = balance;
  let day = new Date(`${today}T12:00:00`);
  const rules = upcomingRecurring.map((r) => ({
    next: r.next_date,
    amount: r.amount_rubles,
    type: r.type,
  }));
  for (let i = 0; i < 365 && rest > 0; i += 1) {
    rest -= burnPerDay;
    const iso = isoOf(day);
    for (const rule of rules) {
      if (rule.next === iso) rest += rule.type === 'income' ? rule.amount : -rule.amount;
    }
    day.setDate(day.getDate() + 1);
  }
  if (rest > 0) {
    return {
      icon: 'infinity',
      tone: 'ok',
      title: 'Денег хватит на год вперёд',
      text: `При темпе ${money(burnPerDay)}/день и текущих платежах запас (${money(balance)}) не иссякнет в ближайший год.`,
    };
  }
  const until = new Date(day);
  until.setDate(until.getDate() - 1);
  const daysLeft = Math.round((until.getTime() - new Date(`${today}T12:00:00`).getTime()) / 86_400_000);
  if (daysLeft <= 7) {
    return {
      icon: 'triangle-alert',
      tone: 'warn',
      title: `Денег хватит только до ${formatDate(isoOf(until))}`,
      text: `Баланс ${money(balance)} при темпе ${money(burnPerDay)}/день. Проверьте предстоящие платежи и расходы.`,
    };
  }
  return {
    icon: 'hourglass',
    tone: 'info',
    title: `Денег хватит до ~${formatDate(isoOf(until))}`,
    text: `Баланс ${money(balance)} при темпе ${money(burnPerDay)}/день${rules.length ? ' с учётом регулярных платежей' : ''}.`,
  };
}

/** Предстоящие платежи текущего месяца (для календаря и прогнозов). */
export function upcomingThisMonth(rules: RecurringTransaction[], today = todayIso()): RecurringTransaction[] {
  const month = today.slice(0, 7);
  return rules
    .filter((r) => r.is_active && r.next_date >= today && r.next_date.startsWith(month))
    .sort((a, b) => a.next_date.localeCompare(b.next_date));
}

/** Разметка плашки-подсказки. */
export function insightMarkup(insight: Insight): string {
  return `<article class="panel insight-panel">
    <span class="insight-icon ${insight.tone === 'warn' ? 'warn' : insight.tone === 'ok' ? 'ok' : ''}"><i data-lucide="${insight.icon}"></i></span>
    <div class="insight-body"><b>${insight.title}</b><p>${insight.text}</p></div>
  </article>`;
}

function endOfMonth(month: string): string {
  return `${month}-${String(daysInMonthOf(month)).padStart(2, '0')}`;
}

function isoOf(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

function pluralDays(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'день';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return 'дня';
  return 'дней';
}
