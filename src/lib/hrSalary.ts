// Cálculo de salário da cadeia de RH (setor → categoria → cargo → função).
// Regra (migration 2269): cada nível pode ter base_salary (piso daquele
// nível) e salary_additional (adicional fixo daquele nível).
//   base efetiva = base_salary do nível mais específico que tiver valor
//   (função > cargo > categoria) + soma dos salary_additional dos 3 níveis.
//   Ex.: categoria 1621 + cargo +200 + função +127 = 1948.
// O override do funcionário (base_salary_override) substitui a cadeia
// inteira. Hora extra: base / monthly_hours × (1 + rate_pct/100).

export interface HrSalaryLevel {
  base_salary: number | null;
  salary_additional: number | null;
}

export interface HrChainSalary {
  /** Categoria (company_groups) */
  group: HrSalaryLevel | null;
  /** Cargo (company_group_positions) */
  position: HrSalaryLevel | null;
  /** Função (company_group_position_functions) */
  function: HrSalaryLevel | null;
}

export function chainBaseSalary(chain: HrChainSalary): number | null {
  const base =
    chain.function?.base_salary ?? chain.position?.base_salary ?? chain.group?.base_salary ?? null;
  if (base === null || base === undefined) return null;
  const additional =
    (chain.group?.salary_additional ?? 0) +
    (chain.position?.salary_additional ?? 0) +
    (chain.function?.salary_additional ?? 0);
  return roundMoney(base + additional);
}

/** Salário base efetivo: override do funcionário ou base da cadeia. */
export function effectiveBaseSalary(
  chain: HrChainSalary,
  baseSalaryOverride: number | null | undefined,
): number | null {
  if (baseSalaryOverride !== null && baseSalaryOverride !== undefined) {
    return roundMoney(baseSalaryOverride);
  }
  return chainBaseSalary(chain);
}

/** Valor da hora extra: base / horas da jornada × (1 + adicional). */
export function overtimeHourValue(
  baseSalary: number | null | undefined,
  monthlyHours: number,
  ratePct: number,
): number | null {
  if (baseSalary === null || baseSalary === undefined) return null;
  if (!monthlyHours || monthlyHours <= 0) return null;
  return roundMoney((baseSalary / monthlyHours) * (1 + ratePct / 100));
}

export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

export function formatBRL(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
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
  /** "" = usar o valor da cadeia; número = valor próprio do funcionário. */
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
