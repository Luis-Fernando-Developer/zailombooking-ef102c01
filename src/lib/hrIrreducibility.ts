// Irredutibilidade salarial em TODOS os caminhos de troca de encaixe
// (Estrutura Organizacional, editar colaborador e qualquer tela que
// grave org_group_id/org_position_id/org_function_id/override).
// A trava definitiva é o trigger da migration 2307 no banco; este
// módulo dá a conta antes de confirmar e grava o complemento como
// reforço quando a migration ainda não foi aplicada.
import { supabase } from "@/lib/supabaseClient";
import {
  IRREDUCIBILITY_ADDITIONAL_NAME,
  moveSalaryResult,
  type MoveSalaryResult,
} from "@/lib/hrSalary";

export interface SalaryFit {
  groupId: string | null;
  positionId: string | null;
  functionId: string | null;
  baseSalaryOverride: number | null;
}

export interface SalaryData {
  groups: { id: string; base_salary: number | null }[];
  additionals: {
    id: string; scope: string; scope_id: string;
    name: string; value: number; active: boolean;
  }[];
}

export async function loadSalaryData(companyId: string): Promise<SalaryData> {
  const [groupsResult, additionalsResult] = await Promise.all([
    supabase.from("company_groups").select("id,base_salary").eq("company_id", companyId),
    supabase.from("hr_salary_additionals")
      .select("id,scope,scope_id,name,value,active").eq("company_id", companyId),
  ]);
  return {
    groups: (groupsResult.data ?? []).map((g: any) => ({
      id: g.id, base_salary: g.base_salary != null ? Number(g.base_salary) : null,
    })),
    additionals: (additionalsResult.data ?? []).map((a: any) => ({
      ...a, value: Number(a.value ?? 0),
    })),
  };
}

function grossFor(
  data: SalaryData, employeeId: string, fit: SalaryFit, includeComplement: boolean,
): number | null {
  const group = data.groups.find((g) => g.id === fit.groupId);
  const base = fit.baseSalaryOverride != null
    ? fit.baseSalaryOverride
    : group?.base_salary ?? null;
  if (base === null) return null;
  const extras = data.additionals
    .filter((a) => a.active)
    .filter((a) => includeComplement || a.name !== IRREDUCIBILITY_ADDITIONAL_NAME)
    .filter((a) =>
      (a.scope === "group" && a.scope_id === fit.groupId)
      || (a.scope === "position" && a.scope_id === fit.positionId)
      || (a.scope === "function" && a.scope_id === fit.functionId)
      || (a.scope === "employee" && a.scope_id === employeeId))
    .reduce((sum, a) => sum + a.value, 0);
  return Math.round((base + extras) * 100) / 100;
}

/** Conta da troca; null quando falta base de um dos lados. */
export function salaryMovePreview(
  data: SalaryData, employeeId: string, current: SalaryFit, next: SalaryFit,
): MoveSalaryResult | null {
  const currentGross = grossFor(data, employeeId, current, true);
  const nextGross = grossFor(data, employeeId, next, false);
  if (currentGross === null || nextGross === null) return null;
  return moveSalaryResult(currentGross, nextGross);
}

/**
 * Grava/recalcula o complemento pessoal. Relê o registro existente
 * antes de inserir para não duplicar quando o trigger do banco
 * (migration 2307) já criou/atualizou a linha na mesma operação.
 */
export async function applyIrreducibilityComplement(
  companyId: string, employeeId: string, preview: MoveSalaryResult,
): Promise<{ error: string | null }> {
  const { data: existingRows } = await supabase
    .from("hr_salary_additionals").select("id,active")
    .eq("company_id", companyId).eq("scope", "employee")
    .eq("scope_id", employeeId).eq("name", IRREDUCIBILITY_ADDITIONAL_NAME)
    .limit(1);
  const existing = (existingRows ?? [])[0] as { id: string; active: boolean } | undefined;
  if (preview.complement > 0) {
    const { error } = existing?.id
      ? await supabase.from("hr_salary_additionals")
          .update({ value: preview.complement, active: true, updated_at: new Date().toISOString() })
          .eq("id", existing.id)
      : await supabase.from("hr_salary_additionals").insert({
          company_id: companyId, scope: "employee", scope_id: employeeId,
          name: IRREDUCIBILITY_ADDITIONAL_NAME,
          value: preview.complement, active: true,
        });
    return { error: error?.message ?? null };
  }
  if (existing?.id && existing.active) {
    const { error } = await supabase.from("hr_salary_additionals")
      .update({ value: 0, active: false, updated_at: new Date().toISOString() })
      .eq("id", existing.id);
    return { error: error?.message ?? null };
  }
  return { error: null };
}
