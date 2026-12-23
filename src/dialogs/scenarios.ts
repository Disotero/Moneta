/**
 * dialogs/scenarios.ts — инструмент «Сценарии»: моделирование накопления,
 * досрочного погашения, крупной покупки и изменения расходов.
 *
 * Расчёты выполняет backend на реальных данных пользователя; сценарии
 * ничего не изменяют в базе. Каждый результат показывает явно заданные
 * предположения — прогноз не выдаётся за гарантированный результат.
 */

import { openPanelModal } from './modal';
import { escapeHtml, toast } from '../ui';
import { money, formatDateFull } from '../format';
import { api } from '../services/api';

type ScenarioTab = 'savings' | 'early' | 'purchase' | 'expense';

const TAB_TITLES: Record<ScenarioTab, string> = {
  savings: 'Накопление',
  early: 'Досрочно',
  purchase: 'Покупка',
  expense: 'Расходы',
};

export function scenariosDialog(): void {
  let current: ScenarioTab = 'savings';
  openPanelModal(
    'Сценарии',
    `<div class="scenarios">
       <div class="segmented" id="scenarioTabs">
         ${(['savings', 'early', 'purchase', 'expense'] as ScenarioTab[])
           .map((t) => `<button type="button" data-tab="${t}" ${t === current ? 'class="selected"' : ''}>${TAB_TITLES[t]}</button>`)
           .join('')}
       </div>
       <div id="scenarioBody"></div>
     </div>`,
  );
  const el = document.body.lastElementChild as HTMLElement;
  const body = el.querySelector('#scenarioBody') as HTMLElement;

  const render = (): void => {
    el.querySelectorAll('#scenarioTabs button').forEach((b) =>
      b.classList.toggle('selected', (b as HTMLElement).dataset.tab === current),
    );
    void renderTab(current, body);
  };

  el.querySelectorAll<HTMLButtonElement>('#scenarioTabs button').forEach((btn) => {
    btn.addEventListener('click', () => {
      current = (btn.dataset.tab as ScenarioTab) ?? 'savings';
      render();
    });
  });
  render();
}

async function renderTab(tab: ScenarioTab, body: HTMLElement): Promise<void> {
  try {
    if (tab === 'early') {
      const debts = (await api.listDebts()).filter(
        (d) => d.status === 'active' && (d.kind === 'bank_credit' || d.kind === 'personal_debt'),
      );
      renderEarlyForm(body, debts);
    } else {
      renderSimpleForm(tab, body);
    }
  } catch (err) {
    body.innerHTML = `<p class="dialog-text">${escapeHtml(err instanceof Error ? err.message : 'Не удалось загрузить данные')}</p>`;
  }
}

function renderSimpleForm(tab: ScenarioTab, body: HTMLElement): void {
  if (tab === 'savings') {
    body.innerHTML = `<form id="scenarioForm">
      <p class="dialog-text small">Сколько месяцев нужно откладывать и сколько — к дедлайну.</p>
      <div class="form-two">
        <label><span class="field-label">Цель, ₽</span><input id="scGoal" type="text" inputmode="decimal" placeholder="100000" required></label>
        <label><span class="field-label">Уже отложено, ₽</span><input id="scInitial" type="text" inputmode="decimal" placeholder="0" value="0"></label>
      </div>
      <div class="form-two">
        <label><span class="field-label">Пополнение в месяц, ₽</span><input id="scMonthly" type="text" inputmode="decimal" placeholder="10000" required></label>
        <label><span class="field-label">Дедлайн (необязательно)</span><input id="scDeadline" type="date"></label>
      </div>
      <button type="submit" class="primary-button wide">Рассчитать</button>
    </form>`;
    bindSubmit(body, async (el) => ({
      goal_amount_rubles: (el.querySelector('#scGoal') as HTMLInputElement).value,
      initial_amount_rubles: (el.querySelector('#scInitial') as HTMLInputElement).value,
      monthly_deposit_rubles: (el.querySelector('#scMonthly') as HTMLInputElement).value,
      deadline: (el.querySelector('#scDeadline') as HTMLInputElement).value || null,
    }), async (input) => {
      const r = await api.scenarioSavings(input);
      const lines: string[] = [];
      if (r.months_needed > 0) {
        lines.push(`При пополнении ${money(r.monthly_minor / 100)} в месяц цель достигается через <b>${r.months_needed} мес.</b> — около ${formatDateFull(r.reach_date)}.`);
      } else {
        lines.push('Пополнение не задано: без ежемесячных взносов цель не приблизится.');
      }
      if (r.required_monthly_minor != null) {
        lines.push(`К заданному дедлайну нужно откладывать <b>${money(r.required_monthly_minor / 100)}</b> в месяц.`);
      }
      if (r.short_by_minor != null && r.short_by_minor > 0) {
        lines.push(`К дедлайну не хватит <b class="negative">${money(r.short_by_minor / 100)}</b> при текущем пополнении.`);
      }
      return resultBlock('Накопление', lines, 'Расчёт — арифметика от введённых сумм, без доходности вкладов.');
    });
  } else if (tab === 'purchase') {
    body.innerHTML = `<form id="scenarioForm">
      <p class="dialog-text small">Сравнивает план накопления с тем, сколько реально откладывается за последние 3 месяца.</p>
      <div class="form-two">
        <label><span class="field-label">Стоимость, ₽</span><input id="scPrice" type="text" inputmode="decimal" placeholder="90000" required></label>
        <label><span class="field-label">Накопить к дате, ₽</span><input id="scTarget" type="text" inputmode="decimal" placeholder="90000" required></label>
      </div>
      <div class="form-two">
        <label><span class="field-label">Дата покупки</span><input id="scDate" type="date" value="${shiftMonthsIso(6)}" required></label>
        <label><span class="field-label">Откладывать в месяц, ₽</span><input id="scMonthly" type="text" inputmode="decimal" placeholder="10000" required></label>
      </div>
      <button type="submit" class="primary-button wide">Рассчитать</button>
    </form>`;
    bindSubmit(body, async (el) => ({
      price_rubles: (el.querySelector('#scPrice') as HTMLInputElement).value,
      target_savings_rubles: (el.querySelector('#scTarget') as HTMLInputElement).value,
      date: (el.querySelector('#scDate') as HTMLInputElement).value,
      monthly_deposit_rubles: (el.querySelector('#scMonthly') as HTMLInputElement).value,
    }), async (input) => {
      const r = await api.scenarioPurchase(input);
      const lines: string[] = [
        `До покупки ~${r.months_left} мес.: накопится <b>${money(r.saved_by_date_minor / 100)}</b> из ${money(r.target_minor / 100)}.`,
        `Чтобы успеть, нужно откладывать <b>${money(r.required_monthly_minor / 100)}</b> в месяц.`,
        `За последние 3 месяца реально откладывалось в среднем <b>${money(r.actual_monthly_savings_minor / 100)}</b> в месяц.`,
      ];
      if (r.short_by_minor > 0) {
        lines.push(`Не хватит <b class="negative">${money(r.short_by_minor / 100)}</b> — стоит сдвинуть дату, уменьшить цель или поднять пополнение.`);
      } else {
        lines.push('Плана достаточно: к дате нужная сумма наберётся.');
      }
      return resultBlock('Крупная покупка', lines, '«Реально откладывается» — средний доход минус расход за 3 последних полных месяца.');
    });
  } else {
    // expense
    body.innerHTML = `<form id="scenarioForm">
      <p class="dialog-text small">Что изменится, если категория расходов вырастет или сократится.</p>
      <label class="field-label" for="scCategory">Категория расходов</label>
      <select id="scCategory" class="dialog-input"></select>
      <div class="form-two">
        <label><span class="field-label">Изменение, %</span><input id="scChange" type="number" step="5" value="-30" required></label>
        <label><span class="field-label">Горизонт, мес.</span><input id="scMonths" type="number" min="1" max="24" value="12" required></label>
      </div>
      <button type="submit" class="primary-button wide">Рассчитать</button>
    </form>`;
    void (async () => {
      const { store, visibleCategories } = await import('../store');
      await Promise.resolve();
      const select = body.querySelector('#scCategory') as HTMLSelectElement | null;
      if (!select) return;
      const cats = visibleCategories('expense');
      select.innerHTML = cats
        .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
        .join('');
      void store;
    })();
    bindSubmit(body, async (el) => ({
      category_id: Number((el.querySelector('#scCategory') as HTMLSelectElement).value),
      change_percent: Number((el.querySelector('#scChange') as HTMLInputElement).value),
      months: Number((el.querySelector('#scMonths') as HTMLInputElement).value),
    }), async (input) => {
      const r = await api.scenarioExpenseChange(input);
      const sign = r.monthly_delta_minor >= 0 ? '+' : '−';
      const lines = [
        `Средние расходы «${escapeHtml(r.category_name)}» за 3 месяца: <b>${money(r.category_avg_monthly_minor / 100)}</b> в месяц.`,
        `После изменения: <b>${money(r.new_monthly_minor / 100)}</b> в месяц (${sign}${money(Math.abs(r.monthly_delta_minor) / 100)}).`,
        `Эффект за ${input.months} мес.: <b class="${r.monthly_delta_minor >= 0 ? 'negative' : 'positive'}">${sign}${money(Math.abs(r.total_delta_minor) / 100)}</b>.`,
      ];
      return resultBlock('Изменение расходов', lines, 'База — средние расходы категории за 3 последних полных месяца.');
    });
  }
}

function renderEarlyForm(
  body: HTMLElement,
  debts: { id: number; name: string; kind: string; remaining_rubles: number; payment_minor: number | null; annual_rate_percent: number }[],
): void {
  if (!debts.length) {
    body.innerHTML = `<p class="dialog-text">Активных кредитов и личных долгов нет. Сценарий досрочного погашения появится, когда добавите запись в разделе «Долги, займы и вклады».</p>`;
    return;
  }
  body.innerHTML = `<form id="scenarioForm">
    <p class="dialog-text small">Что даёт доплата к ежемесячному платежу: срок и проценты.</p>
    <label class="field-label" for="scDebt">Кредит или долг</label>
    <select id="scDebt" class="dialog-input">${debts
      .map(
        (d) =>
          `<option value="${d.id}">${escapeHtml(d.name)} — остаток ${money(d.remaining_rubles)}, ${d.annual_rate_percent}%</option>`,
      )
      .join('')}</select>
    <label class="field-label" for="scExtra">Доплата к платежу, ₽</label>
    <input id="scExtra" type="text" inputmode="decimal" placeholder="5000" required>
    <button type="submit" class="primary-button wide">Рассчитать</button>
  </form>`;
  bindSubmit(body, async (el) => ({
    debt_id: Number((el.querySelector('#scDebt') as HTMLSelectElement).value),
    extra_payment_rubles: (el.querySelector('#scExtra') as HTMLInputElement).value,
  }), async (input) => {
    const r = await api.scenarioEarlyRepayment(input);
    if (r.warning) {
      return `<div class="scenario-result"><b class="negative">${escapeHtml(r.warning)}</b></div>`;
    }
    const lines = [
      `Без доплаты: <b>${r.baseline.months} мес.</b>, процентов ${money(r.baseline.total_interest_minor / 100)} (до ${formatDateFull(r.baseline.end_date)}).`,
      `С доплатой ${money(r.extra_minor / 100)}: <b>${r.with_extra.months} мес.</b>, процентов ${money(r.with_extra.total_interest_minor / 100)} (до ${formatDateFull(r.with_extra.end_date)}).`,
      `Экономия: <b class="positive">${money(r.interest_saved_minor / 100)}</b> и <b>${r.months_saved} мес.</b> быстрее.`,
    ];
    return resultBlock('Досрочное погашение', lines, 'Симуляция: проценты начисляются на остаток ежемесячно (ставка/12), платёж гасит их первым. Это предположение сценария, а не условия банка.');
  });
}

function bindSubmit<T>(
  body: HTMLElement,
  collect: (el: HTMLElement) => Promise<T>,
  run: (input: T) => Promise<string>,
): void {
  body.querySelector('#scenarioForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const el = body.querySelector('#scenarioForm') as HTMLElement;
    const resultHost = body.querySelector('#scenarioResult') as HTMLElement | null;
    try {
      const input = await collect(body);
      const html = await run(input);
      if (resultHost) resultHost.innerHTML = html;
      else {
        const block = document.createElement('div');
        block.innerHTML = html;
        body.appendChild(block);
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось рассчитать сценарий');
    }
    void el;
  });
}

function resultBlock(title: string, lines: string[], assumption: string): string {
  return `<div class="scenario-result" id="scenarioResult">
    <b>${escapeHtml(title)}</b>
    ${lines.map((l) => `<p class="dialog-text">${l}</p>`).join('')}
    <p class="dialog-text small muted">Предположения: ${escapeHtml(assumption)}</p>
  </div>`;
}

function shiftMonthsIso(delta: number): string {
  const now = new Date();
  const target = new Date(now.getFullYear(), now.getMonth() + delta, Math.min(now.getDate(), 28), 12);
  return `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`;
}
