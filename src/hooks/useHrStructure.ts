// Estrutura de RH da empresa (cadeia setor → categoria → cargo → função)
// + regras de hora extra, configuração de pagamento e tipos de
// dedução/benefício (migration 2269). Reaproveita as tabelas da estrutura
// organizacional (2261): company_sectors, company_groups (categoria) e
// company_group_positions (cargo); a função é o 4º nível novo.
import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabaseClient";
import { DEFAULT_MONTHLY_HOURS, DEFAULT_OVERTIME_RULE, type HrOvertimeRule } from "@/lib/hrSalary";

export interface HrSector {
  id: string;
  name: string;
}
export interface HrGroup {
  id: string;
  sector_id: string;
  name: string;
  base_salary: number | null;
  salary_additional: number | null;
}
export interface HrPosition {
  id: string;
  group_id: string;
  name: string;
  base_salary: number | null;
  salary_additional: number | null;
}
export interface HrFunction {
  id: string;
  position_id: string;
  name: string;
  description: string | null;
  base_salary: number | null;
  salary_additional: number | null;
}
export interface HrPayrollSettings {
  id?: string;
  pay_mode: "single" | "advance";
  advance_day: number | null;
  advance_pct: number;
  pay_day: number;
  monthly_hours: number;
}
export interface HrPayrollItemType {
  id: string;
  name: string;
  kind: "deduction" | "benefit";
  calc: "percent" | "fixed";
  value: number;
  applies_to: "base" | "gross";
  active: boolean;
}

export interface HrStructure {
  sectors: HrSector[];
  groups: HrGroup[];
  positions: HrPosition[];
  functions: HrFunction[];
  overtimeRules: Record<string, HrOvertimeRule>;
  payrollSettings: HrPayrollSettings;
  itemTypes: HrPayrollItemType[];
  /** false quando a migration 2269 ainda não foi aplicada (sem colunas de salário). */
  salaryReady: boolean;
  loading: boolean;
  reload: () => Promise<void>;
}

async function selectGroups(companyId: string) {
  const full = await supabase
    .from("company_groups")
    .select("id,sector_id,name,base_salary,salary_additional")
    .eq("company_id", companyId)
    .order("position")
    .order("name");
  if (!full.error) return { data: full.data, salaryReady: true };
  // Migration 2269 ainda não aplicada: cadeia funciona sem os salários.
  const lite = await supabase
    .from("company_groups")
    .select("id,sector_id,name")
    .eq("company_id", companyId)
    .order("position")
    .order("name");
  return {
    data: (lite.data || []).map((g) => ({ ...g, base_salary: null, salary_additional: 0 })),
    salaryReady: false,
  };
}

async function selectPositions(companyId: string) {
  const full = await supabase
    .from("company_group_positions")
    .select("id,group_id,name,base_salary,salary_additional")
    .eq("company_id", companyId)
    .order("position")
    .order("name");
  if (!full.error) return { data: full.data, salaryReady: true };
  const lite = await supabase
    .from("company_group_positions")
    .select("id,group_id,name")
    .eq("company_id", companyId)
    .order("position")
    .order("name");
  return {
    data: (lite.data || []).map((p) => ({ ...p, base_salary: null, salary_additional: 0 })),
    salaryReady: false,
  };
}

export function useHrStructure(companyId: string | null): HrStructure {
  const [sectors, setSectors] = useState<HrSector[]>([]);
  const [groups, setGroups] = useState<HrGroup[]>([]);
  const [positions, setPositions] = useState<HrPosition[]>([]);
  const [functions, setFunctions] = useState<HrFunction[]>([]);
  const [overtimeRules, setOvertimeRules] = useState<Record<string, HrOvertimeRule>>({});
  const [payrollSettings, setPayrollSettings] = useState<HrPayrollSettings>({
    pay_mode: "single",
    advance_day: null,
    advance_pct: 40,
    pay_day: 5,
    monthly_hours: DEFAULT_MONTHLY_HOURS,
  });
  const [itemTypes, setItemTypes] = useState<HrPayrollItemType[]>([]);
  const [salaryReady, setSalaryReady] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    if (!companyId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [sectorRes, groupRes, positionRes, functionRes, overtimeRes, settingsRes, itemsRes] =
        await Promise.all([
          supabase
            .from("company_sectors")
            .select("id,name")
            .eq("company_id", companyId)
            .order("position")
            .order("name"),
          selectGroups(companyId),
          selectPositions(companyId),
          supabase
            .from("company_group_position_functions")
            .select("id,position_id,name,description,base_salary,salary_additional")
            .eq("company_id", companyId)
            .order("position")
            .order("name"),
          supabase
            .from("company_overtime_rules")
            .select("sector_id,allows_overtime,pay_mode,rate_pct")
            .eq("company_id", companyId),
          supabase
            .from("company_payroll_settings")
            .select("id,pay_mode,advance_day,advance_pct,pay_day,monthly_hours")
            .eq("company_id", companyId)
            .maybeSingle(),
          supabase
            .from("company_payroll_item_types")
            .select("id,name,kind,calc,value,applies_to,active")
            .eq("company_id", companyId)
            .order("position")
            .order("name"),
        ]);
      if (sectorRes.error) throw sectorRes.error;
      // A tabela de funções só existe depois da migration 2269 aplicada.
      // Sem ela, o restante da estrutura continua carregando.
      if (!functionRes.error) setFunctions((functionRes.data || []) as HrFunction[]);
      setSalaryReady(Boolean(groupRes.salaryReady && positionRes.salaryReady));
      setSectors((sectorRes.data || []) as HrSector[]);
      setGroups((groupRes.data || []) as HrGroup[]);
      setPositions((positionRes.data || []) as HrPosition[]);
      const rules: Record<string, HrOvertimeRule> = {};
      for (const r of overtimeRes.data || []) {
        rules[r.sector_id] = {
          allows_overtime: r.allows_overtime,
          pay_mode: r.pay_mode,
          rate_pct: Number(r.rate_pct ?? 50),
        };
      }
      setOvertimeRules(rules);
      if (settingsRes.data) {
        setPayrollSettings({
          id: settingsRes.data.id,
          pay_mode: settingsRes.data.pay_mode,
          advance_day: settingsRes.data.advance_day,
          advance_pct: Number(settingsRes.data.advance_pct ?? 40),
          pay_day: settingsRes.data.pay_day ?? 5,
          monthly_hours: settingsRes.data.monthly_hours ?? DEFAULT_MONTHLY_HOURS,
        });
      }
      setItemTypes((itemsRes.data || []) as HrPayrollItemType[]);
    } catch (error) {
      console.error("Erro ao carregar estrutura de RH:", error);
    } finally {
      setLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    load();
  }, [load]);

  return {
    sectors,
    groups,
    positions,
    functions,
    overtimeRules,
    payrollSettings,
    itemTypes,
    salaryReady,
    loading,
    reload: load,
  };
}

/** Regra de hora extra vigente para um setor (padrão quando não há regra). */
export function overtimeRuleForSector(
  rules: Record<string, HrOvertimeRule>,
  sectorId: string | null | undefined,
): HrOvertimeRule {
  if (sectorId && rules[sectorId]) return rules[sectorId];
  return DEFAULT_OVERTIME_RULE;
}
