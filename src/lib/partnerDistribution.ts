// Sócios: pró-labore (trabalho na operação) + distribuição de lucro
// (cota). Fora da folha de funcionários fixos, da comissão e do repasse
// de autônomo. Funções puras — a tela e os testes usam as mesmas regras.

export interface PartnerLike {
  id: string;
  name: string;
  quota_pct: number;
  pro_labore_amount?: number | null;
  works_in_operation?: boolean | null;
  active?: boolean | null;
}

export interface ClosingItemDraft {
  partner_id: string;
  partner_name: string;
  kind: "profit" | "pro_labore";
  quota_pct: number | null;
  amount: number;
}

const cents = (v: number) => Math.round((Number(v) || 0) * 100);
const reais = (c: number) => c / 100;

export function activePartners<T extends PartnerLike>(partners: T[]): T[] {
  return (partners ?? []).filter((p) => p.active !== false);
}

export function quotaSum(partners: PartnerLike[]): number {
  return Math.round(activePartners(partners).reduce((s, p) => s + (Number(p.quota_pct) || 0), 0) * 10000) / 10000;
}

/** Erro em português, ou null quando as cotas dos sócios ativos somam 100%. */
export function quotaValidationError(partners: PartnerLike[]): string | null {
  const actives = activePartners(partners);
  if (actives.length === 0) return "Cadastre pelo menos um sócio ativo para fechar o mês.";
  for (const p of actives) {
    const q = Number(p.quota_pct) || 0;
    if (q <= 0 || q > 100) return `A cota de ${p.name || "um sócio"} precisa ser maior que 0% e no máximo 100%.`;
  }
  const sum = quotaSum(partners);
  if (Math.abs(sum - 100) > 0.0001) {
    return `As cotas dos sócios ativos somam ${sum.toLocaleString("pt-BR", { maximumFractionDigits: 4 })}%. Ajuste para somar exatamente 100% antes de fechar o mês.`;
  }
  return null;
}

/**
 * Divide o lucro apurado pelas cotas fechando no centavo (maior resto).
 * Lucro zero ou negativo não distribui nada — nunca se divide faturamento
 * como se fosse lucro; quem informa o lucro apurado é o responsável.
 */
export function splitProfit(profit: number, partners: PartnerLike[]): { partner_id: string; amount: number }[] {
  const actives = activePartners(partners);
  const totalCents = Math.max(0, cents(profit));
  if (totalCents === 0 || actives.length === 0) {
    return actives.map((p) => ({ partner_id: p.id, amount: 0 }));
  }
  const raw = actives.map((p) => (totalCents * (Number(p.quota_pct) || 0)) / 100);
  const floor = raw.map((v) => Math.floor(v));
  let remainder = totalCents - floor.reduce((s, v) => s + v, 0);
  const order = raw
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (remainder <= 0) break;
    floor[i] += 1;
    remainder -= 1;
  }
  return actives.map((p, i) => ({ partner_id: p.id, amount: reais(floor[i]) }));
}

/** Pró-labore só de quem trabalha na operação; zero/desligado não gera item. */
export function proLaboreOf(partner: PartnerLike): number {
  if (!partner.works_in_operation) return 0;
  return Math.max(0, reais(cents(Number(partner.pro_labore_amount) || 0)));
}

/** Itens do fechamento: lucro por cota + pró-labore de quem trabalha. */
export function buildClosingItems(profit: number, partners: PartnerLike[]): ClosingItemDraft[] {
  const actives = activePartners(partners);
  const shares = new Map(splitProfit(profit, partners).map((s) => [s.partner_id, s.amount]));
  const items: ClosingItemDraft[] = [];
  for (const p of actives) {
    const share = shares.get(p.id) ?? 0;
    if (share > 0) {
      items.push({ partner_id: p.id, partner_name: p.name, kind: "profit", quota_pct: Number(p.quota_pct) || 0, amount: share });
    }
    const proLabore = proLaboreOf(p);
    if (proLabore > 0) {
      items.push({ partner_id: p.id, partner_name: p.name, kind: "pro_labore", quota_pct: null, amount: proLabore });
    }
  }
  return items;
}

export function closingTotal(items: { amount: number }[]): number {
  return reais(items.reduce((s, i) => s + cents(i.amount), 0));
}

/**
 * Pagamento sai da carteira da empresa via PIX e respeita o disponível
 * não reservado. `available` já desconta reservas e obrigações; o item
 * pendente do fechamento também já está descontado, por isso ele entra
 * de volta na conta (o dinheiro dele já está separado).
 */
export function paymentGateError(amount: number, available: number, alreadyCounted = 0): string | null {
  const value = cents(amount);
  if (value <= 0) return "Valor do pagamento precisa ser maior que zero.";
  const room = cents(available) + cents(alreadyCounted);
  if (value > room) {
    return `Saldo insuficiente na carteira da empresa: disponível não reservado de ${reais(Math.max(0, room)).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}. Aguarde recebimentos ou libere reservas antes de pagar.`;
  }
  return null;
}

/** Um fechamento ativo por competência; cancelado não bloqueia refazer. */
export function duplicateClosingError(
  closings: { competence: string; status: string }[],
  competence: string,
): string | null {
  const month = String(competence || "").slice(0, 7);
  const exists = (closings ?? []).some(
    (c) => String(c.competence || "").slice(0, 7) === month && c.status !== "cancelled",
  );
  return exists
    ? "Já existe um fechamento ativo para este mês. Cancele o fechamento atual antes de fazer outro, para não pagar em duplicidade."
    : null;
}
