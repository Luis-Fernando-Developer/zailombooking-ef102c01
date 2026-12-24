// Contas da empresa — fluxo de caixa por vencimento (24/12/2026).
// Conta nasce pendente, vira reservada (separa o dinheiro na carteira)
// e paga quando sai. Lucro do mês só depois de contas/folha/pró-labore/
// taxas/impostos; faturamento nunca é lucro.

export const BILL_CATEGORIES = [
  { value: "rent", label: "Aluguel" },
  { value: "utilities", label: "Luz, água e gás" },
  { value: "internet", label: "Internet e telefone" },
  { value: "supplies", label: "Produtos e insumos" },
  { value: "taxes", label: "Impostos e taxas do governo" },
  { value: "equipment", label: "Equipamentos e manutenção" },
  { value: "marketing", label: "Marketing" },
  { value: "other", label: "Outro gasto" },
] as const;
export type BillCategory = (typeof BILL_CATEGORIES)[number]["value"];
export const billCategoryLabel = (v: string) =>
  BILL_CATEGORIES.find((c) => c.value === v)?.label || "Outro gasto";

export type BillStatus = "pending" | "reserved" | "paid" | "cancelled";
export const BILL_STATUS_LABEL: Record<BillStatus, string> = {
  pending: "Pendente", reserved: "Reservada na carteira", paid: "Paga", cancelled: "Cancelada",
};

export interface BillLike {
  category: string; amount: number; due_date: string; status: string;
}
const cents = (v: number) => Math.round((Number(v) || 0) * 100);
const money = (c: number) => c / 100;

/** N-ésimo dia útil do mês (seg–sex), ex.: 5º dia útil do salário. */
export function nthBusinessDay(year: number, month1: number, n: number): string {
  let count = 0;
  for (let d = 1; d <= 31; d++) {
    const dt = new Date(Date.UTC(year, month1 - 1, d));
    if (dt.getUTCMonth() !== month1 - 1) break;
    const dow = dt.getUTCDay();
    if (dow >= 1 && dow <= 5) {
      count++;
      if (count === n) return dt.toISOString().slice(0, 10);
    }
  }
  return new Date(Date.UTC(year, month1, 0)).toISOString().slice(0, 10);
}

/** Próximo vencimento mensal mantendo o dia (limitado ao fim do mês). */
export function nextMonthlyDue(dueDate: string): string {
  const [y, m, d] = dueDate.slice(0, 10).split("-").map(Number);
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); // último dia do mês seguinte
  return new Date(Date.UTC(y, m, Math.min(d, last))).toISOString().slice(0, 10);
}

export function billsInMonth(bills: BillLike[], competence: string): BillLike[] {
  return bills.filter((b) => b.status !== "cancelled" && String(b.due_date).slice(0, 7) === competence);
}

export function billsTotal(bills: BillLike[], statuses?: string[]): number {
  return money(bills
    .filter((b) => b.status !== "cancelled" && (!statuses || statuses.includes(b.status)))
    .reduce((s, b) => s + cents(b.amount), 0));
}

/** Categorias essenciais sem nenhuma conta no mês: aviso antes de fechar. */
export function missingBillCategories(bills: BillLike[], competence: string): string[] {
  const present = new Set(billsInMonth(bills, competence).map((b) => b.category));
  return ["rent", "utilities", "taxes"].filter((c) => !present.has(c)).map(billCategoryLabel);
}

/**
 * Lucro apurado do mês = recebimentos − contas do mês (pendentes,
 * reservadas e pagas; canceladas fora) − folha − pró-labore − taxas.
 * Impostos entram nas contas (categoria taxes), sem contar duas vezes.
 */
export function monthlyProfit(input: {
  received: number; bills: BillLike[]; competence: string;
  payroll: number; proLabore: number; fees: number;
}): { profit: number; billsTotal: number; taxesTotal: number } {
  const month = billsInMonth(input.bills, input.competence);
  const billsC = month.reduce((s, b) => s + cents(b.amount), 0);
  const taxesC = month.filter((b) => b.category === "taxes").reduce((s, b) => s + cents(b.amount), 0);
  const profitC = cents(input.received) - billsC - cents(input.payroll)
    - cents(input.proLabore) - cents(input.fees);
  return { profit: money(profitC), billsTotal: money(billsC), taxesTotal: money(taxesC) };
}

/** Contas vencidas ou vencendo em até `days` dias ainda não pagas. */
export function dueSoon(bills: BillLike[], today: string, days = 7): BillLike[] {
  const limit = new Date(`${today}T12:00:00Z`);
  limit.setUTCDate(limit.getUTCDate() + days);
  const limitStr = limit.toISOString().slice(0, 10);
  return bills.filter((b) =>
    (b.status === "pending" || b.status === "reserved") && String(b.due_date).slice(0, 10) <= limitStr);
}

/** Alerta: vencimento próximo/vencido maior que o livre da carteira. */
export function cashAlert(bills: BillLike[], today: string, freeBalance: number): string | null {
  const soon = dueSoon(bills, today);
  if (!soon.length) return null;
  const total = billsTotal(soon);
  const overdue = soon.filter((b) => String(b.due_date).slice(0, 10) < today);
  if (total > freeBalance) {
    return `Contas vencendo somam ${total.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })} e o livre da carteira é ${freeBalance.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}. Falta saldo para os próximos vencimentos.`;
  }
  if (overdue.length) return `${overdue.length} conta(s) vencida(s) aguardando pagamento.`;
  return null;
}
