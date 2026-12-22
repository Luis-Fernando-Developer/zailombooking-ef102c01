// Estrutura de RH da empresa (cadeia setor → categoria → cargo → função)
// + adicionais nomeados, regras de hora extra, configuração de
// pagamento e tipos de dedução/benefício (migrations 2269/2276).
// Reaproveita as tabelas da estrutura organizacional (2261):
// company_sectors, company_groups (categoria, dona da base salarial) e
// company_group_positions (cargo); a função é o 4º nível. Cargo e
// função não têm piso: só adicionais nomeados (hr_salary_additionals).
import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/lib/supabaseClient";
import {
  DEFAULT_MONTHLY_HOURS,
  DEFAULT_OVERTIME_RULE,
  type HrInssBracket,
  type HrOvertimeRule,
  type HrSalaryAdditional,
} from "@/lib/hrSalary";
import type { IrrfBracket, IrrfSettings } from "@/lib/payroll";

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
  /** Regra da data de pagamento (2278): N-ésimo dia útil ou dia fixo. */
  pay_rule: "business_day" | "fixed_day";
  pay_business_day: number;
  /** NULL = apuração no mês fechado; dia X = corte. */
  apuration_cut_day: number | null;
  advance_base: "base" | "gross";
  meal_voucher_in_net: boolean;
  thirteenth_first_month: number;
  thirteenth_first_day: number;
  thirteenth_second_month: number;
  thirteenth_second_day: number;
  /** Regra interna de liberação das férias (2281): meses + dias da admissão. */
  vacation_release_months: number;
  vacation_release_days: number;
  /** Antecedência do alerta de férias próximas, em meses. */
  vacation_alert_months: number;
  /** Programa Empresa Cidadã: +15 dias de licença-paternidade (2299). */
  empresa_cidada: boolean;
  /** 20 dias de paternidade em 2029, condicionado à meta fiscal. */
  paternity_2029_20_days_enabled: boolean;
  /** Banco de horas: prazo de compensação em meses (2302). */
  time_bank_compensation_months: number;
  time_bank_allow_negative: boolean;
  /** Defasagem do saldo do banco até a folha-alvo, em meses (2303). */
  time_bank_lag_months: number;
}
export interface HrCompanyHoliday {
  id: string;
  holiday_date: string;
  name: string;
}
export const DEFAULT_PAYROLL_SETTINGS: HrPayrollSettings = {
  pay_mode: "single",
  advance_day: null,
  advance_pct: 40,
  pay_day: 5,
  monthly_hours: 220,
  pay_rule: "business_day",
  pay_business_day: 5,
  apuration_cut_day: null,
  advance_base: "base",
  meal_voucher_in_net: false,
  thirteenth_first_month: 11,
  thirteenth_first_day: 30,
  thirteenth_second_month: 12,
  thirteenth_second_day: 20,
  vacation_release_months: 12,
  vacation_release_days: 0,
  vacation_alert_months: 2,
  empresa_cidada: false,
  paternity_2029_20_days_enabled: false,
  time_bank_compensation_months: 6,
  time_bank_allow_negative: false,
  time_bank_lag_months: 1,
};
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
  irrfBrackets: IrrfBracket[];
  irrfSettings: IrrfSettings[];
  /** false quando a migration 2278 ainda não foi aplicada. */
  payslipsReady: boolean;
  companyHolidays: HrCompanyHoliday[];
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
  const [payrollSettings, setPayrollSettings] =
    useState<HrPayrollSettings>(DEFAULT_PAYROLL_SETTINGS);
  const [itemTypes, setItemTypes] = useState<HrPayrollItemType[]>([]);
  const [inssBrackets, setInssBrackets] = useState<HrInssBracket[]>([]);
  const [inssReady, setInssReady] = useState(false);
  const [irrfBrackets, setIrrfBrackets] = useState<IrrfBracket[]>([]);
  const [irrfSettings, setIrrfSettings] = useState<IrrfSettings[]>([]);
  const [payslipsReady, setPayslipsReady] = useState(false);
  const [companyHolidays, setCompanyHolidays] = useState<HrCompanyHoliday[]>([]);
  const [salaryReady, setSalaryReady] = useState(false);
  const [loading, setLoading] = useState(true);
  // Empresa cujos dados já foram carregados uma vez. Recarregamento
  // depois de adicionar/editar/excluir/salvar (reload) atualiza em
  // segundo plano, sem ligar `loading`: as telas que trocam o conteúdo
  // pela tela de carregamento quando `loading` liga (Folha/Salários)
  // desabavam a altura da página e jogavam a rolagem pro topo.
  // Só o carregamento inicial (ou troca de empresa) mostra carregando.
  const loadedCompanyRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    if (!companyId) {
      setLoading(false);
      return;
    }
    const background = loadedCompanyRef.current === companyId;
    if (!background) setLoading(true);
    try {
      const [sectorRes, groupRes, positionRes, functionRes, additionalsRes, overtimeRes, settingsRes, itemsRes, inssRes, irrfRes, irrfSettingsRes, holidaysRes] =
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
            .select("*")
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
          supabase
            .from("hr_irrf_brackets")
            .select("competence_year,bracket_order,salary_from,salary_to,rate,deduction")
            .order("competence_year")
            .order("bracket_order"),
          supabase.from("hr_irrf_settings").select("*").order("competence_year"),
          supabase
            .from("company_holidays")
            .select("id,holiday_date,name")
            .eq("company_id", companyId)
            .order("holiday_date"),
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
        const d = settingsRes.data as Record<string, unknown>;
        setPayrollSettings({
          ...DEFAULT_PAYROLL_SETTINGS,
          id: d.id as string,
          pay_mode: (d.pay_mode as HrPayrollSettings["pay_mode"]) ?? "single",
          advance_day: (d.advance_day as number | null) ?? null,
          advance_pct: Number(d.advance_pct ?? 40),
          pay_day: Number(d.pay_day ?? 5),
          monthly_hours: Number(d.monthly_hours ?? DEFAULT_MONTHLY_HOURS),
          pay_rule: (d.pay_rule as HrPayrollSettings["pay_rule"]) ?? "business_day",
          pay_business_day: Number(d.pay_business_day ?? 5),
          apuration_cut_day: (d.apuration_cut_day as number | null) ?? null,
          advance_base: (d.advance_base as HrPayrollSettings["advance_base"]) ?? "base",
          meal_voucher_in_net: Boolean(d.meal_voucher_in_net ?? false),
          thirteenth_first_month: Number(d.thirteenth_first_month ?? 11),
          thirteenth_first_day: Number(d.thirteenth_first_day ?? 30),
          thirteenth_second_month: Number(d.thirteenth_second_month ?? 12),
          thirteenth_second_day: Number(d.thirteenth_second_day ?? 20),
          // 12 meses é o mínimo legal (2282): valor antigo abaixo disso
          // é tratado como 12 até a migration corrigir a linha.
          vacation_release_months: Math.max(12, Number(d.vacation_release_months ?? 12)),
          vacation_release_days: Number(d.vacation_release_days ?? 0),
          vacation_alert_months: Number(d.vacation_alert_months ?? 2),
          empresa_cidada: Boolean(d.empresa_cidada ?? false),
          paternity_2029_20_days_enabled: Boolean(d.paternity_2029_20_days_enabled ?? false),
          time_bank_compensation_months: Number(d.time_bank_compensation_months ?? 6),
          time_bank_allow_negative: Boolean(d.time_bank_allow_negative ?? false),
          time_bank_lag_months: Math.min(2, Math.max(0, Number(d.time_bank_lag_months ?? 1))),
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
      setPayslipsReady(!irrfRes.error && !holidaysRes.error);
      setIrrfBrackets(
        irrfRes.error
          ? []
          : ((irrfRes.data || []) as IrrfBracket[]).map((b) => ({
              ...b,
              competence_year: Number(b.competence_year),
              bracket_order: Number(b.bracket_order),
              salary_from: Number(b.salary_from ?? 0),
              salary_to: b.salary_to === null ? null : Number(b.salary_to),
              rate: Number(b.rate ?? 0),
              deduction: Number(b.deduction ?? 0),
            })),
      );
      setIrrfSettings(
        irrfSettingsRes.error
          ? []
          : ((irrfSettingsRes.data || []) as IrrfSettings[]).map((x) => ({
              competence_year: Number(x.competence_year),
              dependent_deduction: Number(x.dependent_deduction ?? 189.59),
              simplified_deduction: Number(x.simplified_deduction ?? 607.2),
              reducer_exempt_up_to: Number(x.reducer_exempt_up_to ?? 5000),
              reducer_up_to: Number(x.reducer_up_to ?? 7350),
              reducer_base: Number(x.reducer_base ?? 978.62),
              reducer_factor: Number(x.reducer_factor ?? 0.133145),
            })),
      );
      setCompanyHolidays(
        holidaysRes.error ? [] : ((holidaysRes.data || []) as HrCompanyHoliday[]),
      );
      loadedCompanyRef.current = companyId;
    } catch (error) {
      console.error("Erro ao carregar estrutura de RH:", error);
    } finally {
      if (!background) setLoading(false);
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
    irrfBrackets,
    irrfSettings,
    payslipsReady,
    companyHolidays,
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
