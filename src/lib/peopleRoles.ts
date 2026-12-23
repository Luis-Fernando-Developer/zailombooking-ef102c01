// Papéis das pessoas na empresa (desenho de Luis, 2026-12-23):
// cadastrar a empresa NÃO transforma quem cadastrou em funcionário.
// Depois, adicionando pessoas, define-se quem é cada um — dono/sócio,
// investidor, autônomo ou fixo — e a mesma pessoa pode acumular papéis
// (ex.: sócio que também atende como autônomo). Funções puras: a tela
// de sócios, o painel do investidor e os testes usam as mesmas regras.

export type PartnerKind = "owner" | "partner" | "investor";

export const PARTNER_KIND_LABEL: Record<PartnerKind, string> = {
  owner: "Dono",
  partner: "Sócio",
  investor: "Investidor",
};

export const PARTNER_KIND_HELP: Record<PartnerKind, string> = {
  owner:
    "Acesso ao painel inteiro da empresa e carteira própria. Se trabalhar na operação, recebe pró-labore; se atender clientes, cadastre também como autônomo.",
  partner:
    "Tem cota e recebe a parte dele do lucro. Se trabalhar na operação, recebe pró-labore; se atender clientes, cadastre também como autônomo.",
  investor:
    "Não trabalha na empresa: sem escala e sem atendimento. Acompanha os lucros no painel dele e saca da carteira própria quando quiser.",
};

export interface PartnerItemLike {
  kind: "profit" | "pro_labore" | string;
  amount: number;
  payment_status: string;
  created_at?: string | null;
  competence?: string | null;
}

const cents = (v: number) => Math.round((Number(v) || 0) * 100);
const reais = (c: number) => c / 100;

export interface PartnerTotals {
  /** Tudo que já foi dele (lucro + pró-labore), mesmo o que já sacou. */
  accumulated: number;
  accumulatedProfit: number;
  accumulatedProLabore: number;
  /** Já pago/sacado. */
  paid: number;
  /** Fechado e ainda a receber. */
  pending: number;
  /** Lucro acumulado por ano (competência ou data do item). */
  profitByYear: Record<string, number>;
}

/**
 * Totais do sócio/investidor a partir dos itens de fechamento.
 * Item cancelado não conta. O acumulado nunca diminui quando ele saca:
 * sacar muda o "já pago", não apaga o que já foi dele.
 */
export function partnerTotals(items: PartnerItemLike[]): PartnerTotals {
  let profit = 0;
  let proLabore = 0;
  let paid = 0;
  let pending = 0;
  const byYear: Record<string, number> = {};
  for (const item of items ?? []) {
    if (item.payment_status === "cancelled") continue;
    const value = cents(item.amount);
    if (item.kind === "profit") {
      profit += value;
      const year = String(item.competence || item.created_at || "").slice(0, 4);
      if (/^\d{4}$/.test(year)) byYear[year] = (byYear[year] ?? 0) + value;
    } else if (item.kind === "pro_labore") {
      proLabore += value;
    }
    if (item.payment_status === "paid") paid += value;
    else pending += value;
  }
  return {
    accumulated: reais(profit + proLabore),
    accumulatedProfit: reais(profit),
    accumulatedProLabore: reais(proLabore),
    paid: reais(paid),
    pending: reais(pending),
    profitByYear: Object.fromEntries(
      Object.entries(byYear).map(([year, value]) => [year, reais(value)]),
    ),
  };
}

/**
 * Divisão de um serviço atendido por autônomo: a porcentagem dele vai
 * para a carteira dele e o restante para a carteira da empresa.
 * Quem cadastrou a empresa não entra nesta conta — não há vantagem
 * de cadastro, só o papel que a pessoa tem.
 */
export function splitAutonomousService(
  amount: number,
  autonomousPct: number,
): { autonomous: number; company: number } {
  const total = Math.max(0, cents(amount));
  const pct = Math.min(100, Math.max(0, Number(autonomousPct) || 0));
  const autonomous = Math.round((total * pct) / 100);
  return { autonomous: reais(autonomous), company: reais(total - autonomous) };
}
