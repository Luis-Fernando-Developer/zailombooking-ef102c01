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

export interface EmployeeIdentityLike {
  id: string;
  user_id?: string | null;
  email?: string | null;
  role?: string | null;
  employee_type?: string | null;
}

export interface PartnerIdentityLike {
  id: string;
  employee_id?: string | null;
  user_id?: string | null;
  email?: string | null;
  partner_kind?: PartnerKind | string | null;
  quota_pct?: number | null;
  works_in_operation?: boolean | null;
  pro_labore_amount?: number | null;
  available_for_service?: boolean | null;
  active?: boolean | null;
}

const normalizedEmail = (value?: string | null) =>
  String(value || "").trim().toLowerCase();

/**
 * Encontra o papel de dono/sócio/investidor da mesma pessoa do cartão de
 * Colaboradores. O vínculo explícito manda; login e e-mail são fallback
 * para cadastros antigos, em que o proprietário ainda pode estar gravado
 * como employee_type="fixo" só por causa da credencial de acesso.
 */
export function findPartnerForEmployee<T extends PartnerIdentityLike>(
  employee: EmployeeIdentityLike,
  partners: T[],
): T | null {
  const actives = (partners ?? []).filter((partner) => partner.active !== false);
  return (
    actives.find((partner) => partner.employee_id && partner.employee_id === employee.id) ||
    actives.find(
      (partner) =>
        partner.user_id && employee.user_id && partner.user_id === employee.user_id,
    ) ||
    actives.find(
      (partner) =>
        normalizedEmail(partner.email) &&
        normalizedEmail(partner.email) === normalizedEmail(employee.email),
    ) ||
    null
  );
}

/**
 * Salário bruto de folha é só do funcionário fixo sem papel de
 * dono/sócio/investidor. Realizar serviço não transforma dono/sócio em
 * fixo: ele continua profissional agendável e recebe pelos papéis dele
 * (pró-labore fixo mensal, lucro pela cota e/ou percentual do serviço
 * como autônomo), nunca salário bruto no cartão.
 */
export function shouldShowFixedSalary(
  employee: EmployeeIdentityLike,
  partner?: PartnerIdentityLike | null,
): boolean {
  return employee.employee_type === "fixo" && employee.role !== "owner" && !partner;
}

export interface PartnerCompensationSummary {
  kind: PartnerKind;
  kindLabel: string;
  quotaPct: number;
  /** Pró-labore é valor fixo mensal em reais; não existe % de pró-labore. */
  proLaboreMonthly: number;
  worksInOperation: boolean;
  availableForService: boolean;
}

export function partnerCompensationSummary(
  partner: PartnerIdentityLike,
): PartnerCompensationSummary {
  const kind = (partner.partner_kind as PartnerKind) || "partner";
  const worksInOperation = kind !== "investor" && Boolean(partner.works_in_operation);
  return {
    kind,
    kindLabel: PARTNER_KIND_LABEL[kind] || PARTNER_KIND_LABEL.partner,
    quotaPct: Math.max(0, Number(partner.quota_pct) || 0),
    proLaboreMonthly: worksInOperation
      ? Math.max(0, reais(cents(Number(partner.pro_labore_amount) || 0)))
      : 0,
    worksInOperation,
    availableForService: kind !== "investor" && Boolean(partner.available_for_service),
  };
}
