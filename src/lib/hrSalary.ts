// Cálculo de salário da cadeia de RH (setor → categoria → cargo → função).
// Modelo aprovado pelo Luis em 15/12/2026 (migration 2276):
//   bruto = base da categoria (company_groups.base_salary)
//         + adicionais nomeados da categoria + do cargo + da função
//         + adicionais nomeados individuais do funcionário.
//   Ex.: categoria R$ 1.800 + cargo R$ 200 + função R$ 500 = R$ 2.500.
// Cargo e função não têm piso próprio: só complementam com adicional.
// O override do funcionário (base_salary_override) substitui só a base
// da categoria; os adicionais somam por cima. Sem base (categoria sem
// base_salary e sem override) não há salário nem reserva — adicional
// sozinho não entra. A reserva na carteira é o bruto
// (hr_sync_salary_reserves usa a mesma fórmula).
// Hora extra: bruto / monthly_hours × (1 + rate_pct/100).

/** Escopo de um adicional nomeado (hr_salary_additionals.scope). */
export type HrAdditionalScope = "group" | "position" | "function" | "employee";

/** Adicional nomeado de um nível da cadeia ou do funcionário. */
export interface HrSalaryAdditional {
  id: string;
  scope: HrAdditionalScope;
  scope_id: string;
  name: string;
  value: number;
  active: boolean;
  position: number;
}

/** Rótulo do escopo para a conta aberta ("adicional do cargo"). */
export const ADDITIONAL_SCOPE_LABEL: Record<HrAdditionalScope, string> = {
  group: "categoria",
  position: "cargo",
  function: "função",
  employee: "individual",
};

/**
 * A conta do salário de um colaborador, para mostrar na tela sem
 * duplicar a regra no JSX. `gross` é o bruto (o que entra na reserva
 * quando > 0); null quando não há base configurada.
 */
export interface HrSalaryBreakdown {
  /** "override" = base própria do colaborador; "category" = base da categoria; "none" = sem base. */
  baseSource: "override" | "category" | "none";
  /** Base usada na conta (override ou base da categoria); null = sem base. */
  base: number | null;
  /** Adicionais ativos que entraram, na ordem categoria → cargo → função → individual. */
  additionals: HrSalaryAdditional[];
  /** Soma dos adicionais ativos. */
  additionalsTotal: number;
  /** Bruto = base + adicionais; null = sem base configurada. */
  gross: number | null;
}

const SCOPE_ORDER: Record<HrAdditionalScope, number> = {
  group: 0,
  position: 1,
  function: 2,
  employee: 3,
};

/** Adicionais ativos que valem para um colaborador, na ordem da cadeia. */
export function additionalsForEmployee(
  additionals: HrSalaryAdditional[],
  employee: {
    id: string;
    org_group_id?: string | null;
    org_position_id?: string | null;
    org_function_id?: string | null;
  },
): HrSalaryAdditional[] {
  return additionals
    .filter((a) => a.active)
    .filter(
      (a) =>
        (a.scope === "group" && a.scope_id === employee.org_group_id) ||
        (a.scope === "position" && a.scope_id === employee.org_position_id) ||
        (a.scope === "function" && a.scope_id === employee.org_function_id) ||
        (a.scope === "employee" && a.scope_id === employee.id),
    )
    .sort(
      (a, b) =>
        SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] ||
        a.position - b.position ||
        a.name.localeCompare(b.name),
    );
}

export function salaryBreakdown(input: {
  /** Base da categoria do colaborador (company_groups.base_salary). */
  categoryBase: number | null | undefined;
  /** Valor próprio do colaborador; substitui só a base da categoria. */
  baseSalaryOverride: number | null | undefined;
  /** Adicionais ativos que valem para ele (additionalsForEmployee). */
  additionals: HrSalaryAdditional[];
}): HrSalaryBreakdown {
  const additionals = [...input.additionals]
    .filter((a) => a.active)
    .sort(
      (a, b) =>
        SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] ||
        a.position - b.position ||
        a.name.localeCompare(b.name),
    );
  const additionalsTotal = roundMoney(additionals.reduce((sum, a) => sum + a.value, 0));

  const hasOverride =
    input.baseSalaryOverride !== null && input.baseSalaryOverride !== undefined;
  const base = hasOverride ? input.baseSalaryOverride : input.categoryBase;
  if (base === null || base === undefined) {
    return {
      baseSource: "none",
      base: null,
      additionals,
      additionalsTotal,
      gross: null,
    };
  }
  return {
    baseSource: hasOverride ? "override" : "category",
    base: roundMoney(base),
    additionals,
    additionalsTotal,
    gross: roundMoney(base + additionalsTotal),
  };
}

/** Bruto do colaborador (base + adicionais); null = sem base. */
export function grossSalary(input: Parameters<typeof salaryBreakdown>[0]): number | null {
  return salaryBreakdown(input).gross;
}

/** Valor da hora extra: bruto / horas da jornada × (1 + adicional). */
export function overtimeHourValue(
  gross: number | null | undefined,
  monthlyHours: number,
  ratePct: number,
): number | null {
  if (gross === null || gross === undefined) return null;
  if (!monthlyHours || monthlyHours <= 0) return null;
  return roundMoney((gross / monthlyHours) * (1 + ratePct / 100));
}

export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

export function formatBRL(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

/** Matrícula exibida com zeros: 1 → "0001". Null = ainda sem número. */
export function formatRegistration(
  registrationNumber: number | null | undefined,
): string | null {
  if (registrationNumber === null || registrationNumber === undefined) return null;
  return String(registrationNumber).padStart(4, "0");
}

/** Regra de hora extra do setor (company_overtime_rules). */
export interface HrOvertimeRule {
  allows_overtime: boolean;
  pay_mode: "money" | "bank";
  rate_pct: number;
}

export const DEFAULT_OVERTIME_RULE: HrOvertimeRule = {
  allows_overtime: true,
  pay_mode: "money",
  rate_pct: 50,
};

export const DEFAULT_MONTHLY_HOURS = 220;

/** Valor inicial vazio do seletor em cadeia de RH. */
export interface HrChainValue {
  sectorId: string;
  groupId: string;
  positionId: string;
  functionId: string;
  /** "" = usar a base da categoria; número = base própria do funcionário. */
  baseSalaryOverride: string;
  overtimeHourValueOverride: string;
}

export const EMPTY_HR_CHAIN: HrChainValue = {
  sectorId: "",
  groupId: "",
  positionId: "",
  functionId: "",
  baseSalaryOverride: "",
  overtimeHourValueOverride: "",
};

/** Valor de um item de dedução/benefício sobre uma base. */
export function payrollItemAmount(calc: "percent" | "fixed", value: number, base: number): number {
  if (calc === "percent") return roundMoney((base * value) / 100);
  return roundMoney(value);
}
