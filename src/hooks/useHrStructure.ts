// Estrutura de RH da empresa (cadeia setor → categoria → cargo → função)
// + adicionais nomeados, regras de hora extra, configuração de
// pagamento e tipos de dedução/benefício (migrations 2269/2276).
// Reaproveita as tabelas da estrutura organizacional (2261):
// company_sectors, company_groups (categoria, dona da base salarial) e
// company_group_positions (cargo); a função é o 4º nível. Cargo e
// função não têm piso: só adicionais nomeados (hr_salary_additionals).
import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabaseClient";
import {
  DEFAULT_MONTHLY_HOURS,
  DEFAULT_OVERTIME_RULE,
  type HrInssBracket,
  type HrOvertimeRule,
  type HrSalaryAdditional,
} from "@/lib/hrSalary";

export interface HrSector {
  id: string;
  name: string;
}
export interface HrGroup {
  id: string;
  sector_id: string;
  name: string;
  /** Base salarial da categoria — a única base da cadeia (2276). */
  base_salary: number | null;
}
export interface HrPosition {
  id: string;
  group_id: string;
  name: string;
}
export interface HrFunction {
  id: string;
  position_id: string;
  name: string;
  description: string | null;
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
  /** "inss" = tabela progressiva do governo sobre o bruto (2277). */
  calc: "percent" | "fixed" | "inss";
  value: number;
  applies_to: "base" | "gross";
  active: boolean;
}

export interface HrStructure {
  sectors: HrSector[];
  groups: HrGroup[];
  positions: HrPosition[];
  functions: HrFunction[];
  /** Adicionais nomeados (categoria/cargo/função/funcionário). */
  additionals: HrSalaryAdditional[];
  overtimeRules: Record<string, HrOvertimeRule>;
  payrollSettings: HrPayrollSettings;
  itemTypes: HrPayrollItemType[];
  /** Faixas do INSS de todos os anos cadastrados (hr_inss_brackets). */
  inssBrackets: HrInssBracket[];
  /** false quando a migration 2277 ainda não foi aplicada. */
  inssReady: boolean;
  /** false quando a migration 2269 ainda não foi aplicada (sem base da categoria). */
  salaryReady: boolean;
  /** false quando a migration 2276 ainda não foi aplicada (sem adicionais nomeados). */
  additionalsReady: boolean;
  loading: boolean;
  reload: () => Promise<void>;
}

async function selectGroups(companyId: string) {
  const full = await supabase
    .from("company_groups")
    .select("id,sector_id,name,base_salary")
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
    data: (lite.data || []).map((g) => ({ ...g, base_salary: null })),
    salaryReady: false,
  };
}

async function selectPositions(companyId: string) {
  const res = await supabase
    .from("company_group_positions")
    .select("id,group_id,name")
    .eq("company_id", companyId)
    .order("position")
    .order("name");
  return { data: res.data || [] };
}

export function useHrStructure(companyId: string | null): HrStructure {
  const [sectors, setSectors] = useState<HrSector[]>([]);
  const [groups, setGroups] = useState<HrGroup[]>([]);
  const [positions, setPositions] = useState<HrPosition[]>([]);
  const [functions, setFunctions] = useState<HrFunction[]>([]);
  const [additionals, setAdditionals] = useState<HrSalaryAdditional[]>([]);
  const [additionalsReady, setAdditionalsReady] = useState(false);
  const [overtimeRules, setOvertimeRules] = useState<Record<string, HrOvertimeRule>>({});
  const [payrollSettings, setPayrollSettings] = useState<HrPayrollSettings>({
    pay_mode: "single",
    advance_day: null,
    advance_pct: 40,
    pay_day: 5,
    monthly_hours: DEFAULT_MONTHLY_HOURS,
  });
  const [itemTypes, setItemTypes] = useState<HrPayrollItemType[]>([]);
  const [inssBrackets, setInssBrackets] = useState<HrInssBracket[]>([]);
  const [inssReady, setInssReady] = useState(false);
  const [salaryReady, setSalaryReady] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    if (!companyId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [sectorRes, groupRes, positionRes, functionRes, additionalsRes, overtimeRes, settingsRes, itemsRes, inssRes] =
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
            .select("id,position_id,name,description")
            .eq("company_id", companyId)
            .order("position")
            .order("name"),
          supabase
            .from("hr_salary_additionals")
            .select("id,scope,scope_id,name,value,active,position")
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
          // Tabela do INSS é única/global: a regra do governo é a
          // mesma para todas as empresas (migration 2277).
          supabase
            .from("hr_inss_brackets")
            .select("id,competence_year,bracket_order,salary_from,salary_to,rate")
            .order("competence_year")
            .order("bracket_order"),
        ]);
      if (sectorRes.error) throw sectorRes.error;
      // A tabela de funções só existe depois da migration 2269 aplicada.
      // Sem ela, o restante da estrutura continua carregando.
      if (!functionRes.error) setFunctions((functionRes.data || []) as HrFunction[]);
      // Adicionais nomeados só existem depois da migration 2276; sem
      // ela, a tela avisa e a conta fica só com a base da categoria.
      setAdditionalsReady(!additionalsRes.error);
      setAdditionals(
        additionalsRes.error
          ? []
          : ((additionalsRes.data || []) as HrSalaryAdditional[]).map((a) => ({
              ...a,
              value: Number(a.value ?? 0),
            })),
      );
      setSalaryReady(Boolean(groupRes.salaryReady));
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
      setItemTypes(
        ((itemsRes.data || []) as HrPayrollItemType[]).map((item) => ({
          ...item,
          value: Number(item.value ?? 0),
        })),
      );
      // Faixas do INSS só existem depois da migration 2277; sem ela,
      // o líquido mostra aviso em vez de desconto errado.
      setInssReady(!inssRes.error);
      setInssBrackets(
        inssRes.error
          ? []
          : ((inssRes.data || []) as HrInssBracket[]).map((b) => ({
              ...b,
              competence_year: Number(b.competence_year),
              bracket_order: Number(b.bracket_order),
              salary_from: Number(b.salary_from ?? 0),
              salary_to: Number(b.salary_to ?? 0),
              rate: Number(b.rate ?? 0),
            })),
      );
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
    additionals,
    overtimeRules,
    payrollSettings,
    itemTypes,
    inssBrackets,
    inssReady,
    salaryReady,
    additionalsReady,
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
