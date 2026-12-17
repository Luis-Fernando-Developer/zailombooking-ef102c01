// Comissão por serviço prestado para funcionário FIXO (2026-12-17).
// Repasse continua sendo só do autônomo; aqui é verba variável do
// fixo que atende o público, configurada por setor na Estrutura
// Organizacional. Regras puras, espelhadas no trigger da migration
// 2293 (que grava o ledger hr_service_commissions ao concluir o
// agendamento, uma linha por booking, sem duplicar).

export type CommissionMode = "fixed" | "pct_service" | "pct_category_base";

export const COMMISSION_MODE_LABEL: Record<CommissionMode, string> = {
  fixed: "Valor fixo por serviço",
  pct_service: "% sobre o valor do serviço",
  pct_category_base: "% sobre a base da categoria",
};

export interface CommissionRule {
  enabled: boolean;
  mode: CommissionMode;
  value: number; // R$ no modo fixed; % nos modos pct_*
}

export function roundMoney(v: number): number {
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

/** Comissão de UM serviço concluído. Sem regra ligada, zero. */
export function commissionForService(input: {
  rule: CommissionRule | null | undefined;
  servicePrice: number;
  categoryBase: number | null | undefined;
}): number {
  const rule = input.rule;
  if (!rule || !rule.enabled || !(rule.value > 0)) return 0;
  if (rule.mode === "fixed") return roundMoney(rule.value);
  if (rule.mode === "pct_service") {
    return roundMoney((Math.max(0, input.servicePrice || 0) * rule.value) / 100);
  }
  // pct_category_base: % da base da categoria, por serviço.
  return roundMoney((Math.max(0, input.categoryBase || 0) * rule.value) / 100);
}

export interface CommissionEntry {
  employee_id: string;
  service_date: string; // YYYY-MM-DD
  amount: number;
  status: string; // 'active' | 'reversed'
  mode?: string | null;
  rule_value?: number | null;
}

export interface CommissionSummary {
  count: number;
  total: number;
  /** Ex.: "20 serviço(s) × R$ 2,00" ou "20 serviço(s), 10% do serviço". */
  reference: string;
}

const brl = (v: number) =>
  v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

export function summarizeCommissions(entries: CommissionEntry[]): CommissionSummary {
  const active = entries.filter((e) => e.status === "active");
  const total = roundMoney(active.reduce((s, e) => s + Number(e.amount || 0), 0));
  const first = active[0];
  let reference = `${active.length} serviço(s) concluído(s)`;
  if (first?.mode === "fixed" && first.rule_value != null) {
    reference = `${active.length} serviço(s) × ${brl(Number(first.rule_value))}`;
  } else if (first?.mode === "pct_service" && first.rule_value != null) {
    reference = `${active.length} serviço(s) × ${Number(first.rule_value)}% do valor do serviço`;
  } else if (first?.mode === "pct_category_base" && first.rule_value != null) {
    reference = `${active.length} serviço(s) × ${Number(first.rule_value)}% da base da categoria`;
  }
  return { count: active.length, total, reference };
}

/**
 * Média mensal de comissão para férias e 13º (verba variável entra
 * pela média, CLT art. 142 §5º e Lei 4.090/62): soma dos meses do
 * período de referência dividida pelo número de meses do período.
 * Meses sem comissão contam zero, como manda a média do período.
 */
export function averageMonthlyCommission(
  entries: CommissionEntry[],
  periodMonths: number,
): number {
  if (periodMonths <= 0) return 0;
  const total = entries
    .filter((e) => e.status === "active")
    .reduce((s, e) => s + Number(e.amount || 0), 0);
  return roundMoney(total / periodMonths);
}

/** Meses inteiros entre duas datas ISO (mínimo 1, teto 12). */
export function referenceMonths(fromISO: string, toISO: string): number {
  const from = new Date(`${fromISO}T00:00:00`);
  const to = new Date(`${toISO}T00:00:00`);
  const months =
    (to.getFullYear() - from.getFullYear()) * 12 +
    (to.getMonth() - from.getMonth()) +
    1;
  return Math.min(12, Math.max(1, months));
}
