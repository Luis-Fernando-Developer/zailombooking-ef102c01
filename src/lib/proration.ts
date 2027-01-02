export type BillingPeriod = "monthly" | "quarterly" | "annual";

export const PLAN_LEVELS: Record<string, number> = {
  starter: 1,
  professional: 2,
  enterprise: 3,
};

/**
 * Preços de reserva (fallback) apenas para quando a linha do plano
 * (public.subscription_plans) ainda não foi carregada na tela.
 * A fonte canônica é a tabela subscription_plans, semeada pela
 * migration 2079: Starter 79/213/708, Professional 149/402/1308,
 * Enterprise 249/672/2268 (mensal/trimestral/anual).
 * Quem já tem a linha do banco deve passá-la em `prices` para
 * calculateSubscriptionChange, em vez de depender destes valores.
 */
export const PLAN_PRICES: Record<string, Record<BillingPeriod, number>> = {
  starter: { monthly: 79.0, quarterly: 213.0, annual: 708.0 },
  professional: { monthly: 149.0, quarterly: 402.0, annual: 1308.0 },
  enterprise: { monthly: 249.0, quarterly: 672.0, annual: 2268.0 },
};

/** Dias de cada ciclo, usados na conta proporcional. */
export const PERIOD_DAYS: Record<BillingPeriod, number> = {
  monthly: 30,
  quarterly: 90,
  annual: 365,
};

/** Ordem dos ciclos: mensal < trimestral < anual. */
export const PERIOD_RANK: Record<BillingPeriod, number> = {
  monthly: 1,
  quarterly: 2,
  annual: 3,
};

export interface PlanPriceRow {
  monthly_price?: number | string | null;
  quarterly_price?: number | string | null;
  annual_price?: number | string | null;
}

/** Converte a linha de subscription_plans para preços por ciclo. */
export function planPricesFromRow(
  row: PlanPriceRow | null | undefined
): Record<BillingPeriod, number> | null {
  if (!row) return null;
  const prices: Record<BillingPeriod, number> = {
    monthly: Number(row.monthly_price ?? 0),
    quarterly: Number(row.quarterly_price ?? 0),
    annual: Number(row.annual_price ?? 0),
  };
  return prices.monthly > 0 || prices.quarterly > 0 || prices.annual > 0
    ? prices
    : null;
}

/** Tipo antigo, mantido para compatibilidade com as telas existentes. */
export type ChangeType =
  | "plan_upgrade"
  | "plan_downgrade"
  | "cycle_change"
  | "upgrade_with_cycle_change";

export type ChangeKind =
  | "same_cycle_upgrade"
  | "cycle_upgrade"
  | "scheduled_downgrade"
  | "none";

export interface ProrationResult {
  changeKind: ChangeKind;
  /** Valor a pagar agora (0 quando a troca é agendada). */
  amountDue: number;
  /** Compatibilidade: mesmo valor de amountDue. */
  upgradeAmount: number;
  /** Crédito dos dias não usados do ciclo atual (só em ciclo maior). */
  creditAmount: number;
  usedDays: number;
  remainingDays: number;
  /** Preço do plano atual no ciclo atual. */
  currentPrice: number;
  /** Preço do novo plano no novo ciclo. */
  newPrice: number;
  /** Data da próxima cobrança depois da troca. */
  newNextBillingDate: Date;
  effectiveDate: Date;
  isImmediate: boolean;
  changeType: ChangeType;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Soma meses de calendário, prendendo o dia ao fim do mês de destino. */
function addCalendarMonths(from: Date, months: number): Date {
  const result = new Date(from);
  const day = result.getDate();
  result.setDate(1);
  result.setMonth(result.getMonth() + months);
  const lastDay = new Date(
    result.getFullYear(),
    result.getMonth() + 1,
    0
  ).getDate();
  result.setDate(Math.min(day, lastDay));
  return result;
}

/** Vencimento de um ciclo novo começando agora (calendário). */
function nextBillingFromNow(now: Date, period: BillingPeriod): Date {
  switch (period) {
    case "quarterly":
      return addCalendarMonths(now, 3);
    case "annual":
      return addCalendarMonths(now, 12);
    default:
      return addCalendarMonths(now, 1);
  }
}

function priceFor(
  planName: string,
  period: BillingPeriod,
  prices?: Record<BillingPeriod, number> | null
): number {
  const fromRow = Number(prices?.[period] ?? 0);
  if (fromRow > 0) return fromRow;
  return PLAN_PRICES[planName.toLowerCase()]?.[period] ?? 0;
}

/**
 * Conta da troca de plano/ciclo.
 *
 * - Mesmo ciclo e plano maior: paga agora só a diferença proporcional
 *   aos dias restantes; o vencimento não muda.
 * - Ciclo maior (mensal < trimestral < anual) com plano igual ou
 *   maior: paga agora o preço cheio do ciclo novo menos o crédito dos
 *   dias não usados do ciclo atual; o ciclo novo começa hoje e o
 *   vencimento passa a ser hoje + ciclo novo (calendário).
 *   Ex.: Starter mensal de R$ 79, faltando 15 de 30 dias, para um
 *   anual de R$ 1.579: crédito de R$ 39,50 e R$ 1.539,50 a pagar.
 * - Todo o resto (plano menor, ciclo menor, ou plano maior com ciclo
 *   menor): troca agendada para a renovação, sem pagar nada agora,
 *   sem devolução e sem corte do que já foi pago.
 */
export function calculateSubscriptionChange(
  currentPlanName: string,
  currentPeriod: BillingPeriod,
  nextBillingDate: Date,
  newPlanName: string,
  newPeriod: BillingPeriod,
  now: Date = new Date(),
  prices?: {
    current?: Record<BillingPeriod, number> | null;
    new?: Record<BillingPeriod, number> | null;
  }
): ProrationResult {
  const currentLevel = PLAN_LEVELS[currentPlanName.toLowerCase()] || 0;
  const newLevel = PLAN_LEVELS[newPlanName.toLowerCase()] || 0;

  const periodDays = PERIOD_DAYS[currentPeriod] || 30;
  const remainingRaw = Math.ceil(
    (nextBillingDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
  );
  const remainingDays = Math.min(periodDays, Math.max(0, remainingRaw));
  const usedDays = Math.max(0, periodDays - remainingDays);

  const currentPrice = priceFor(currentPlanName, currentPeriod, prices?.current);
  const newPrice = priceFor(newPlanName, newPeriod, prices?.new);

  const base = {
    creditAmount: 0,
    usedDays,
    remainingDays,
    currentPrice,
    newPrice,
  };

  if (newLevel === currentLevel && newPeriod === currentPeriod) {
    return {
      ...base,
      changeKind: "none",
      amountDue: 0,
      upgradeAmount: 0,
      newNextBillingDate: nextBillingDate,
      effectiveDate: nextBillingDate,
      isImmediate: false,
      changeType: "cycle_change",
    };
  }

  // Mesmo ciclo, plano maior: diferença proporcional, vencimento igual.
  if (newPeriod === currentPeriod && newLevel > currentLevel) {
    const amountDue = round2(
      Math.max(0, ((newPrice - currentPrice) / periodDays) * remainingDays)
    );
    return {
      ...base,
      changeKind: "same_cycle_upgrade",
      amountDue,
      upgradeAmount: amountDue,
      newNextBillingDate: nextBillingDate,
      effectiveDate: now,
      isImmediate: true,
      changeType: "plan_upgrade",
    };
  }

  // Ciclo maior com plano igual ou maior: ciclo novo cheio menos o
  // crédito dos dias não usados, começando hoje.
  if (PERIOD_RANK[newPeriod] > PERIOD_RANK[currentPeriod] && newLevel >= currentLevel) {
    const creditAmount = round2(
      Math.min(currentPrice, (currentPrice * remainingDays) / periodDays)
    );
    const amountDue = round2(Math.max(0, newPrice - creditAmount));
    return {
      ...base,
      creditAmount,
      changeKind: "cycle_upgrade",
      amountDue,
      upgradeAmount: amountDue,
      newNextBillingDate: nextBillingFromNow(now, newPeriod),
      effectiveDate: now,
      isImmediate: true,
      changeType:
        newLevel > currentLevel ? "upgrade_with_cycle_change" : "cycle_change",
    };
  }

  // Plano menor, ciclo menor ou plano maior com ciclo menor:
  // vale na renovação, sem pagar agora e sem devolução.
  return {
    ...base,
    changeKind: "scheduled_downgrade",
    amountDue: 0,
    upgradeAmount: 0,
    newNextBillingDate: nextBillingDate,
    effectiveDate: nextBillingDate,
    isImmediate: false,
    changeType: newLevel < currentLevel ? "plan_downgrade" : "cycle_change",
  };
}

export function formatBRL(n: number) {
  return new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
  }).format(n);
}

export function periodLabel(p: BillingPeriod | string) {
  switch (p) {
    case "annual":
      return "Anual";
    case "quarterly":
      return "Trimestral";
    default:
      return "Mensal";
  }
}
