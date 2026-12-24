// Folha de pagamento e holerites (desenho aprovado por Luis em
// 15/12/2026, migration 2278). Rota: /:slug/admin/recursos-humanos/holerites
// Ciclo: aberta → calculada (rascunho) → disponibilizada (holerite
// congelado, funcionário vê só o seu) → paga; reabrir com motivo gera
// nova versão. Tipos: mensal, adiantamento, férias, 13º (1ª/2ª) e
// rescisão. Escala/ponto/ausências são as fontes existentes
// (schedule_entries via resumo do ponto, employee_absences).
import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import {
  AlertTriangle,
  Banknote,
  CalendarDays,
  CheckCircle2,
  Info,
  Lock,
  Palmtree,
  Printer,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  UserMinus,
  Baby,
} from "lucide-react";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { HrTabs } from "@/components/business/HrTabs";
import { usePayslipPrinter } from "@/components/business/PayslipPrintDocument";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { supabase } from "@/lib/supabaseClient";
import { findPartnerForEmployee } from "@/lib/peopleRoles";
import { fetchEmployeeRestDates } from "@/lib/api/schedules";
import {
  averageMonthlyCommission, referenceMonths, summarizeCommissions,
  type CommissionEntry,
} from "@/lib/serviceCommission";
import {
  breakExcessBankMinutes, deductibleLateMinutes, expiryStatus,
  formatBankMinutes, timeBankBalance, timeBankPayoutAmount,
  type TimeBankEntry,
} from "@/lib/timeBank";
import { incompleteReason, isPendingDay } from "@/lib/timeClock";
import {
  nightConfigFromJourney, nightMinutesForDay, nightOvertimeCrossAmount,
  nightPremiumAmount,
} from "@/lib/nightPremium";
import {
  addMonths, apurationWindow, balanceForTarget, competenceLabel,
} from "@/lib/timeBankCycle";
import type { User } from "@supabase/supabase-js";
import { useToast } from "@/hooks/use-toast";
import { usePermissions } from "@/hooks/use-permissions";
import { useHrStructure, overtimeRuleForSector } from "@/hooks/useHrStructure";
import {
  additionalsForEmployee,
  currentInssBrackets,
  formatBRL,
  formatRegistration,
  inssProgressive,
  overtimeHourValue,
  payrollItemAmount,
  roundMoney,
  salaryBreakdown,
} from "@/lib/hrSalary";
import {
  PATERNITY_EVENT_LABEL, PATERNITY_REASON_LABEL, addMonthsISO,
  overlapDays, paternityPlan, paternityStabilityWarning,
  type PaternityEventType,
} from "@/lib/paternityLeave";
import {
  PAYROLL_KIND_LABEL,
  addDays,
  anticipateToBankDay,
  apurationPeriod,
  currentIrrfBrackets,
  currentIrrfSettings,
  formatDateBR,
  indemnifiedNotice,
  isFutureCompetence,
  monthlyApurationStillOpen,
  irrfProgressive,
  monthlyPaymentDate,
  normalizeNotice,
  NOTICE_REDUCTION_LABEL,
  noticeDaysFor,
  noticePeriod,
  noticeReductionWindow,
  parseISODate,
  projectedTerminationDate,
  proportional,
  proportionalVacationMonths,
  resolveNoticeReduction,
  terminationDeadline,
  thirteenthAmount,
  thirteenthAvosForTermination,
  thirteenthMonths,
  unemploymentEstimate,
  workedNoticeDays,
  toISODate,
  vacationAlertInfo,
  vacationAmounts,
  vacationConcessiveOverflow,
  vacationEntitlement,
  vacationPlanError,
  vacationPlanSummary,
  vacationNoticeWarning,
  vacationStartDateError,
  vacationStartRuleError,
  vacationReleaseDate,
  vacationEndDate,
  vacationReturnDate,
  type VacationType,
  workedDaysInCompetence,
  type PayrollRunKind,
} from "@/lib/payroll";
import { defaultBreakMinutes, suppressedBreak } from "@/lib/breakRules";
import {
  settlementExceedsLegalLimit,
  settlementReleaseDate,
  terminationStatusForDate,
} from "@/lib/terminationFlow";

interface Company { id: string; name: string; slug: string; owner_email: string | null }
interface Employee {
  id: string; name: string; role?: string | null; email?: string | null; user_id?: string | null; employee_type: string; is_active: boolean | null;
  termination_effective_date: string | null;
  org_group_id: string | null; org_position_id: string | null; org_function_id: string | null;
  base_salary_override: number | null; overtime_hour_value_override: number | null;
  registration_number: number | null;
  admission_date: string | null; created_at: string | null;
  dependents_count: number;
  uses_transport_voucher: boolean; fgts_balance_reported: number | null;
}

// Admissão efetiva: a cadastrada pelo RH ou, se vazia, a data em que
// o funcionário foi cadastrado no sistema (created_at). Quem já
// existia antes do campo de admissão não fica bloqueado em férias,
// folha, 13º e rescisão; o RH pode corrigir a data no cadastro.
function effectiveAdmission(e: Pick<Employee, "admission_date" | "created_at">):
  { date: string | null; fromRegistration: boolean } {
  if (e.admission_date) return { date: e.admission_date, fromRegistration: false };
  if (e.created_at) return { date: e.created_at.slice(0, 10), fromRegistration: true };
  return { date: null, fromRegistration: false };
}
interface Run {
  id: string; kind: PayrollRunKind; competence_year: number; competence_month: number;
  apuration_start: string | null; apuration_end: string | null; payment_date: string | null;
  status: string; version: number; vacation_id: string | null; termination_id: string | null;
  employee_id: string | null; reopen_reason: string | null; published_at: string | null;
}
interface Payslip {
  id: string; run_id: string; employee_id: string; version: number; status: string;
  employee_name: string; registration_number: number | null; chain_label: string | null;
  gross_total: number; deductions_total: number; net_total: number;
  inss_base: number; fgts_base: number; fgts_amount: number; irrf_base: number;
  acknowledged_at: string | null;
}
interface PayslipItem { id: string; payslip_id: string; kind: string; code: string; name: string; reference: string | null; amount: number; position: number }
interface VariableItem { id: string; run_id: string; employee_id: string; kind: string; name: string; amount: number; taxable: boolean }
interface Summary {
  employee_id: string; work_date: string; status: string; is_absent: boolean;
  overtime_minutes: number; overtime_pay_mode: string | null;
  late_minutes: number; early_leave_minutes: number; expected_minutes: number | null;
  break_minutes: number | null;
  clock_in_at: string | null; break_start_at: string | null;
  break_end_at: string | null; clock_out_at: string | null;
  /** Intervalo excedente (2305); ausente sem a migration. */
  break_excess_minutes?: number | null;
  /** Motivo da pendência (2305); ausente sem a migration. */
  incomplete_reason?: string | null;
  /** Corte do "resolver" (2329); ausente sem a migration. */
  resolver_after_at?: string | null;
  /** Adicional noturno (2310); ausente sem a migration. */
  night_minutes?: number | null;
  night_payable_minutes?: number | null;
}
interface Absence { employee_id: string; start_date: string; end_date: string; absence_type: string }
interface Vacation {
  id: string; employee_id: string; acquisition_start: string; acquisition_end: string;
  start_date: string; end_date: string; days: number; sold_days: number;
  advance_thirteenth: boolean; status: string; absence_id: string | null;
  vacation_type: string | null; fraction_group_id: string | null;
  fraction_index: number | null;
  notes: string | null; requested_by: string | null;
  decided_by: string | null; decided_at: string | null;
  decision_reason: string | null; created_at: string | null;
}

// Férias efetivadas contam para saldo, folha e rescisão.
// Pré-programada (aguardando aprovação), recusada e cancelada não
// criam ausência, não bloqueiam escala e não geram holerite (2281).
const isEffectiveVacation = (v: Pick<Vacation, "status">) =>
  v.status === "scheduled" || v.status === "paid" || v.status === "taken";
const VACATION_STATUS_LABEL: Record<string, string> = {
  pre_scheduled: "Pré-programada (aguardando aprovação)",
  scheduled: "Programada",
  paid: "Paga",
  taken: "Gozada",
  rejected: "Recusada",
  cancelled: "Cancelada",
};
interface PaternityLeave {
  id: string; employee_id: string; absence_id: string | null;
  event_type: string; event_date: string; start_date: string; end_date: string;
  child_disability: boolean; empresa_cidada: boolean;
  hospitalization_days: number; medical_extension_days: number;
  equivalence_reason: number | null; status: string; notes: string | null;
  cancel_reason: string | null;
}
interface PaternitySegmentRow {
  id: string; leave_id: string; employee_id: string; segment_type: string;
  reason_code: number | null; start_date: string; end_date: string;
  days: number; reimbursable: boolean; label: string;
}
interface Termination {
  id: string; employee_id: string; termination_type: string; last_work_date: string;
  notice_type: string; notice_days: number; fgts_balance: number | null;
  payment_deadline: string | null; status: string; reason: string | null;
  notice_reduction_choice: string | null;
  notice_reduction_applied: string | null;
  notice_start_date: string | null;
  notice_reduction_absence_id: string | null;
  unemployment_previous_requests: number | null;
  settlement_release_days: number | null;
  settlement_release_date: string | null;
}

const RUN_STATUS_LABEL: Record<string, string> = {
  open: "Aberta", calculated: "Calculada (rascunho)", published: "Disponibilizada",
  paid: "Paga", reopened: "Reaberta",
};
const TERMINATION_LABEL: Record<string, string> = {
  resignation: "Pedido de demissão",
  dismissal_without_cause: "Dispensa sem justa causa",
  dismissal_with_cause: "Dispensa com justa causa",
  mutual_agreement: "Acordo (art. 484-A)",
  contract_end: "Fim de contrato",
};
const TERMINATION_INFO: Array<[string, string]> = [
  ["Pedido de demissão", "o funcionário pede para sair. Aviso de 30 dias, sem multa de 40% do FGTS e sem seguro-desemprego."],
  ["Dispensa sem justa causa", "a empresa manda embora sem falta grave. Aviso proporcional (30 dias + 3 por ano), multa de 40% do FGTS e direito ao seguro-desemprego."],
  ["Dispensa com justa causa", "falta grave do funcionário. Perde aviso, férias proporcionais, 13º proporcional, multa e seguro-desemprego."],
  ["Acordo (art. 484-A)", "os dois concordam em encerrar. Aviso e multa pela metade, saca 80% do FGTS, sem seguro-desemprego."],
  ["Fim de contrato", "contrato com prazo certo que acabou. Sem aviso e sem multa, mas recebe férias e 13º proporcionais."],
];
const PATERNITY_INFO: Array<[string, string]> = [
  ["Duração", "10 dias corridos em 2027, 15 em 2028 e 20 em 2029 (este último depende da meta fiscal). Antes de 01/01/2027 valem os 5 dias atuais, pagos pela empresa."],
  ["Quem paga", "a empresa paga a remuneração integral na folha, numa rubrica separada, e é reembolsada pela Previdência, igual ao salário-maternidade. O holerite mostra o valor a reembolsar fora do líquido."],
  ["Prorrogações", "criança com deficiência soma 1/3 (arredondado para cima); internação prorroga pelo tempo internado; Empresa Cidadã soma 15 dias pagos pela empresa, sem reembolso."],
  ["Estabilidade", "não pode dispensar sem justa causa do início da licença até 1 mês depois do fim. O sistema avisa no desligamento."],
];
const VACATION_INFO: Array<[string, string]> = [
  ["Férias completas", "os 30 dias do período de uma vez. Quem vende dias (abono) descansa 30 menos os vendidos: vender 10 = 20 dias descansando e 10 vendidos."],
  ["Férias fracionadas", "dividir em até 3 partes: uma parte com pelo menos 14 dias corridos e as demais com pelo menos 5 dias cada (CLT art. 134). A tela é um simulador: Parte 1 e Parte 2 aparecem de início, o botão + adiciona a terceira, e o vender dias mostra quanto ainda pode vender pelo saldo. Ex.: 14 + 6 de descanso e 10 vendidos, ou 14 + 6 + 9 e vender o 1 dia que sobra."],
  ["Dias vendidos (abono)", "trocar parte do descanso por dinheiro, no máximo 10 dias no período inteiro, não por parte. O que sobrar não é vendido sozinho: o RH escolhe outra parte ou vender dentro do limite."],
  ["Início das férias", "não pode começar nos 2 dias que antecedem feriado (nacional ou municipal cadastrado) ou o descanso semanal do funcionário na escala (CLT art. 134). Sem escala no período, o descanso padrão é o domingo. A tela trava a data proibida e sugere a próxima permitida."],
  ["Aviso de 30 dias", "a empresa deve avisar as férias com pelo menos 30 dias de antecedência (CLT art. 135). No sistema é só um alerta informativo, não trava o registro quando foi combinado."],
  ["Prazo para conceder", "depois de completar 12 meses de trabalho, a empresa tem mais 12 meses (período concessivo) para liberar. Todo o descanso precisa caber nesse prazo; os dias que passarem são pagos em dobro."],
];
const MONTHS = ["Janeiro","Fevereiro","Março","Abril","Maio","Junho","Julho","Agosto","Setembro","Outubro","Novembro","Dezembro"];

export default function HrPayrollRuns() {
  const { slug } = useParams<{ slug: string }>();
  const payslipPrinter = usePayslipPrinter();
  const { toast } = useToast();
  const [company, setCompany] = useState<Company | null>(null);
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [userRole, setUserRole] = useState("employee");
  const [loading, setLoading] = useState(true);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [payslips, setPayslips] = useState<Payslip[]>([]);
  const [items, setItems] = useState<PayslipItem[]>([]);
  const [variables, setVariables] = useState<VariableItem[]>([]);
  const [vacations, setVacations] = useState<Vacation[]>([]);
  const [terminations, setTerminations] = useState<Termination[]>([]);
  const [paternityLeaves, setPaternityLeaves] = useState<PaternityLeave[]>([]);
  const [paternitySegments, setPaternitySegments] = useState<PaternitySegmentRow[]>([]);
  const [patInfoOpen, setPatInfoOpen] = useState(false);
  const [patDraft, setPatDraft] = useState({
    employee_id: "", event_type: "birth" as PaternityEventType, event_date: "",
    start_date: "", child_disability: false, empresa_cidada: false,
    hospitalization_days: "0", medical_extension_days: "0",
    equivalence_days: "", equivalence_reason: "52", notes: "",
  });
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; description: string; action: () => Promise<void> } | null>(null);
  const now = new Date();
  const [competence, setCompetence] = useState({
    year: String(now.getFullYear()),
    month: String(now.getMonth() + 1),
  });
  const [varDraft, setVarDraft] = useState({ employee_id: "", kind: "earning", name: "", amount: "", taxable: true });
  const [vacDraft, setVacDraft] = useState({
    employee_id: "", type: "complete" as VacationType, start_date: "",
    sold_days: "0", advance_thirteenth: false,
    // Simulador de fracionadas: começa com Parte 1 e Parte 2; a
    // terceira só aparece pelo botão + (e dá para remover).
    parts: [
      { start_date: "", days: "14" },
      { start_date: "", days: "16" },
    ],
  });
  const [termDraft, setTermDraft] = useState({
    employee_id: "", termination_type: "dismissal_without_cause", last_work_date: "",
    notice_type: "worked", notice_days: "", fgts_balance: "", reason: "",
    notice_reduction_choice: "auto", unemployment_previous_requests: "0", settlement_release_days: "10",
  });
  const [holidayDraft, setHolidayDraft] = useState({ holiday_date: "", name: "" });
  const [irrfYear, setIrrfYear] = useState<string | null>(null);
  const [irrfDraft, setIrrfDraft] = useState<Array<{ salary_from: string; salary_to: string; rate: string; deduction: string }> | null>(null);
  const [reopenReason, setReopenReason] = useState("");
  const [activeTab, setActiveTab] = useState("runs");
  const [termInfoOpen, setTermInfoOpen] = useState(false);
  const [vacInfoOpen, setVacInfoOpen] = useState(false);
  // Descanso semanal do funcionário escolhido, vindo da escala
  // (schedule_entries), para a regra de início das férias. Null =
  // sem escala no período, vale o domingo como descanso padrão.
  const [vacRestDates, setVacRestDates] = useState<Set<string> | null>(null);
  useEffect(() => {
    if (!vacDraft.employee_id) { setVacRestDates(null); return; }
    let cancelled = false;
    const from = toISODate(addDays(new Date(), -2));
    const to = toISODate(addDays(new Date(), 400));
    void fetchEmployeeRestDates(vacDraft.employee_id, from, to).then((dates) => {
      if (!cancelled) setVacRestDates(dates);
    });
    return () => { cancelled = true; };
  }, [vacDraft.employee_id]);
  const [decision, setDecision] = useState<
    { vacation: Vacation; kind: "rejected" | "cancelled"; reason: string } | null
  >(null);
  const [vacConfigDraft, setVacConfigDraft] = useState<
    { months: string; days: string; alertMonths: string } | null
  >(null);

  const hr = useHrStructure(company?.id ?? null);
  const { hasPermission } = usePermissions(company?.id, currentUser);
  const isAdministrator = userRole === "owner" || userRole === "admin";
  const canManage = isAdministrator || hasPermission("hr.manage_payslips") || hasPermission("hr.manage_employees");
  const canView = canManage || hasPermission("hr.view");

  const loadAll = useCallback(async (companyId: string) => {
    const [empRes, runRes, vacRes, termRes, patRes, patSegRes] = await Promise.all([
      supabase.from("employees")
        .select("id,name,role,email,user_id,employee_type,is_active,termination_effective_date,org_group_id,org_position_id,org_function_id,base_salary_override,overtime_hour_value_override,registration_number,admission_date,created_at,dependents_count,uses_transport_voucher,fgts_balance_reported")
        .eq("company_id", companyId).eq("employee_type", "fixo").neq("role", "owner").order("name"),
      supabase.from("payroll_runs").select("*").eq("company_id", companyId)
        .order("competence_year", { ascending: false }).order("competence_month", { ascending: false }).order("created_at", { ascending: false }),
      supabase.from("employee_vacations").select("*").eq("company_id", companyId).order("start_date", { ascending: false }),
      supabase.from("employee_terminations").select("*").eq("company_id", companyId).order("last_work_date", { ascending: false }),
      supabase.from("employee_paternity_leaves").select("*").eq("company_id", companyId).order("start_date", { ascending: false }),
      supabase.from("employee_paternity_leave_segments").select("*").eq("company_id", companyId).order("start_date"),
    ]);
    if (!empRes.error) {
      // Dono/socio/investidor fora da folha de fixos (2327): pro-labore,
      // lucro pela cota e/ou percentual como autonomo, nunca salario.
      const partnersRes = await (supabase as any)
        .from("company_partners")
        .select("id,employee_id,user_id,email,partner_kind,active")
        .eq("company_id", companyId)
        .eq("active", true);
      const partners = partnersRes.error ? [] : partnersRes.data || [];
      setEmployees(
        ((empRes.data || []) as Employee[]).filter(
          (emp) => !findPartnerForEmployee(emp as any, partners),
        ),
      );
    }
    if (!runRes.error) setRuns((runRes.data || []) as Run[]);
    if (!vacRes.error) setVacations((vacRes.data || []) as Vacation[]);
    if (!termRes.error) setTerminations((termRes.data || []) as Termination[]);
    if (!patRes.error) setPaternityLeaves((patRes.data || []) as PaternityLeave[]);
    if (!patSegRes.error) setPaternitySegments((patSegRes.data || []) as PaternitySegmentRow[]);
  }, []);

  useEffect(() => {
    (async () => {
      const [{ data: companyData }, { data: authData }] = await Promise.all([
        supabase.from("companies").select("id,name,slug,owner_email").eq("slug", slug).single(),
        supabase.auth.getUser(),
      ]);
      if (!companyData || !authData.user) { setLoading(false); return; }
      setCompany(companyData as Company);
      setCurrentUser(authData.user);
      const { data: employee } = await supabase.from("employees").select("id,role")
        .eq("company_id", companyData.id).eq("user_id", authData.user.id).maybeSingle();
      const isOwner = String(companyData.owner_email ?? "").trim().toLowerCase() ===
        String(authData.user.email ?? "").trim().toLowerCase();
      setUserRole(isOwner ? "owner" : employee?.role || "employee");
      await loadAll(companyData.id);
      setLoading(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);

  const selectedRun = runs.find((r) => r.id === selectedRunId) ?? null;

  const loadRunDetails = useCallback(async (runId: string) => {
    const [slipRes, varRes] = await Promise.all([
      supabase.from("payslips").select("*").eq("run_id", runId).order("employee_name"),
      supabase.from("payroll_variable_items").select("*").eq("run_id", runId),
    ]);
    const slips = slipRes.error ? [] : ((slipRes.data || []) as Payslip[]);
    setPayslips(slips);
    setVariables(varRes.error ? [] : ((varRes.data || []) as VariableItem[]));
    if (slips.length > 0) {
      const { data } = await supabase.from("payslip_items").select("*")
        .in("payslip_id", slips.map((s) => s.id)).order("position");
      setItems((data || []) as PayslipItem[]);
    } else setItems([]);
  }, []);

  useEffect(() => {
    if (selectedRunId) void loadRunDetails(selectedRunId);
  }, [selectedRunId, loadRunDetails]);

  const municipalHolidays = useMemo(
    () => new Set(hr.companyHolidays.map((h) => h.holiday_date)),
    [hr.companyHolidays],
  );

  const employeeById = useMemo(() => new Map(employees.map((e) => [e.id, e])), [employees]);
  const groupById = useMemo(() => new Map(hr.groups.map((g) => [g.id, g])), [hr.groups]);

  const chainLabel = useCallback((e: Employee) => {
    const group = e.org_group_id ? groupById.get(e.org_group_id) : undefined;
    const position = hr.positions.find((p) => p.id === e.org_position_id);
    const fn = hr.functions.find((f) => f.id === e.org_function_id);
    return [group?.name, position?.name, fn?.name].filter(Boolean).join(" › ") || "Sem categoria";
  }, [groupById, hr.positions, hr.functions]);

  const breakdownOf = useCallback((e: Employee) => {
    const group = e.org_group_id ? groupById.get(e.org_group_id) : undefined;
    return salaryBreakdown({
      categoryBase: group?.base_salary ?? null,
      baseSalaryOverride: e.base_salary_override,
      additionals: additionalsForEmployee(hr.additionals, e),
    });
  }, [groupById, hr.additionals]);

  const fail = (title: string, error: { message: string; code?: string }) => {
    // Erro cru de constraint nunca chega ao usuário: duplicidade vira
    // português claro (a folha já existe; abrir a existente é o caminho).
    const duplicate = error.code === "23505" ||
      /duplicate key|unique constraint/i.test(error.message);
    toast({
      title,
      description: duplicate
        ? "Já existe um registro igual para esta competência. Abra o existente na lista em vez de criar outro."
        : error.message,
      variant: "destructive",
    });
  };

  // ---------------------------------------------------------- criar folha
  const createRun = async (kind: PayrollRunKind, extra?: Partial<Run>) => {
    if (!company || busy) return;
    const year = Number(competence.year);
    const month = Number(competence.month);
    // Competência futura não gera nem rascunho: o mês ainda não foi
    // trabalhado. Férias e rescisão entram com competência própria
    // (extra) e podem ser programadas para frente, por isso ficam fora.
    if (!extra && isFutureCompetence(year, month)) {
      toast({
        title: "Competência futura não pode ser criada",
        description: `${MONTHS[month - 1]}/${year} ainda não chegou: folha mensal, adiantamento e 13º só podem ser criados até o mês corrente.`,
        variant: "destructive",
      });
      return;
    }
    // Folha mensal, adiantamento e cada parcela do 13º são únicas por
    // competência (índices únicos da migration 2278: mensal/adiantamento
    // por ano+mês, 13º por ano+parcela — 1ª e 2ª coexistem). Clicar de
    // novo numa que já existe abre a existente, sem tentar criar outra
    // e sem erro cru de banco. Reabrir não cria linha nova: sobe a
    // versão da mesma folha, então não colide com o índice.
    const findExisting = (list: Run[]) => {
      if (extra) return undefined;
      if (kind === "thirteenth_first" || kind === "thirteenth_second") {
        return list.find((r) => r.kind === kind && r.competence_year === year);
      }
      if (kind === "monthly" || kind === "advance") {
        return list.find((r) => r.kind === kind &&
          r.competence_year === year && r.competence_month === month);
      }
      return undefined;
    };
    const openExisting = (existing: Run) => {
      setSelectedRunId(existing.id);
      toast({
        title: "Essa folha já existe — abri ela pra você",
        description: `${PAYROLL_KIND_LABEL[existing.kind]} de ${MONTHS[existing.competence_month - 1]}/${existing.competence_year}, estado: ${RUN_STATUS_LABEL[existing.status] ?? existing.status}. Para refazer, use Calcular ou Reabrir folha nela.`,
      });
      return existing;
    };
    const alreadyThere = findExisting(runs);
    if (alreadyThere) return openExisting(alreadyThere);
    const settings = hr.payrollSettings;
    const period = apurationPeriod(year, month, settings.apuration_cut_day);
    let paymentDate: string | null = null;
    if (kind === "monthly") {
      paymentDate = monthlyPaymentDate({
        competenceYear: year, competenceMonth: month,
        rule: settings.pay_rule, businessDay: settings.pay_business_day,
        fixedDay: settings.pay_day, municipalHolidays,
      }).paymentDate;
    } else if (kind === "advance") {
      const day = settings.advance_day ?? 20;
      paymentDate = toISODate(new Date(year, month - 1, Math.min(day, 28)));
    } else if (kind === "thirteenth_first") {
      // Prazo legal (30/11 e 20/12 nos padrões): se cair em sábado,
      // domingo ou feriado, antecipa para o dia útil bancário
      // anterior, igual à folha mensal. Ex.: 20/12/2026 é domingo
      // → 18/12, sexta. Folhas já criadas não são alteradas.
      paymentDate = toISODate(anticipateToBankDay(
        new Date(year, settings.thirteenth_first_month - 1, settings.thirteenth_first_day),
        municipalHolidays,
      ));
    } else if (kind === "thirteenth_second") {
      paymentDate = toISODate(anticipateToBankDay(
        new Date(year, settings.thirteenth_second_month - 1, settings.thirteenth_second_day),
        municipalHolidays,
      ));
    }
    setBusy(`create-${kind}`);
    const { data, error } = await supabase.from("payroll_runs").insert({
      company_id: company.id, kind,
      competence_year: extra?.competence_year ?? year,
      competence_month: extra?.competence_month ?? month,
      apuration_start: period.start, apuration_end: period.end,
      payment_date: extra?.payment_date ?? paymentDate,
      vacation_id: extra?.vacation_id ?? null,
      termination_id: extra?.termination_id ?? null,
      employee_id: extra?.employee_id ?? null,
      created_by: currentUser?.id ?? null,
    }).select("*").single();
    setBusy(null);
    if (error) {
      // Corrida ou lista desatualizada: se foi duplicidade, busca a
      // folha que já existe no banco e abre ela, em português claro.
      const duplicate = (error as { code?: string }).code === "23505" ||
        /duplicate key|unique constraint/i.test(error.message);
      if (duplicate && !extra) {
        const { data: fresh } = await supabase.from("payroll_runs").select("*")
          .eq("company_id", company.id);
        const existing = findExisting((fresh || []) as Run[]);
        if (existing) {
          await loadAll(company.id);
          return openExisting(existing);
        }
      }
      fail("Não foi possível criar a folha", error);
      return;
    }
    toast({ title: "Folha criada", description: `${PAYROLL_KIND_LABEL[kind]} de ${MONTHS[month - 1]}/${year}.` });
    await loadAll(company.id);
    setSelectedRunId((data as Run).id);
    return data as Run;
  };

  // ------------------------------------------------------------- cálculo
  interface CalcItem { kind: string; code: string; name: string; reference?: string; amount: number }
  interface CalcSlip {
    employee: Employee; items: CalcItem[]; gross: number; deductions: number; net: number;
    inssBase: number; fgtsBase: number; fgts: number; irrfBase: number; alerts: string[];
  }

  const calculateRun = async (run: Run) => {
    if (!company || busy) return;
    setBusy("calculate");
    try {
      const settings = hr.payrollSettings;
      const year = run.competence_year;
      const month = run.competence_month;
      const inssBrackets = currentInssBrackets(hr.inssBrackets, year);
      const irrfBrackets = currentIrrfBrackets(hr.irrfBrackets, year);
      const irrfCfg = currentIrrfSettings(hr.irrfSettings, year);

      // Ciclo do saldo (2303): na folha mensal, hora extra (dinheiro
      // ou banco) apurada na competência C entra na folha C+defasagem.
      // Falta/atraso continuam na apuração da própria folha.
      const bankLag = run.kind === "monthly"
        ? Math.min(2, Math.max(0, settings.time_bank_lag_months ?? 1)) : 0;
      const overtimeWindow = apurationWindow(
        addMonths({ year, month }, -bankLag), settings.apuration_cut_day,
      );
      const apurationSummaryFrom = [run.apuration_start ?? overtimeWindow.start, overtimeWindow.start]
        .sort()[0];
      // Média do adicional noturno (férias/13º/rescisão) usa 12 meses
      // de resumos, igual à média de comissões.
      const nightAvgStart = toISODate(new Date(year, month - 12, 1));
      const summaryFrom = [apurationSummaryFrom, nightAvgStart].sort()[0];
      // Ponto e ausências do período de apuração (fontes existentes).
      const summaryQuery = (withBreakExcess: boolean, withReason = false, withNight = false, withResolver = false) =>
        supabase.from("hr_time_clock_daily_summaries")
          .select("employee_id,work_date,status,is_absent,overtime_minutes,overtime_pay_mode,late_minutes,early_leave_minutes,expected_minutes,break_minutes,clock_in_at,break_start_at,break_end_at,clock_out_at" +
            (withBreakExcess ? ",break_excess_minutes" : "") +
            (withReason ? ",incomplete_reason" : "") +
            (withNight ? ",night_minutes,night_payable_minutes" : "") +
            (withResolver ? ",resolver_after_at" : ""))
          .eq("company_id", company.id)
          .gte("work_date", summaryFrom)
          .lte("work_date", run.apuration_end ?? `${year}-${String(month).padStart(2, "0")}-28`);
      let [summaryRes, absenceRes] = await Promise.all([
        summaryQuery(true, true, true, true),
        supabase.from("employee_absences")
          .select("employee_id,start_date,end_date,absence_type")
          .eq("company_id", company.id)
          .lte("start_date", run.apuration_end ?? `${year}-12-31`)
          .gte("end_date", run.apuration_start ?? `${year}-01-01`),
      ]);
      if (summaryRes.error) {
        // Sem incomplete_reason: motivo derivado das batidas. Sem a
        // 2305 (break_excess_minutes): resumo antigo, excedente
        // desconhecido e o desconto de atraso segue inteiro no late.
        summaryRes = await summaryQuery(true, true, true) as typeof summaryRes;
        if (summaryRes.error) {
          summaryRes = await summaryQuery(true, true) as typeof summaryRes;
        }
        if (summaryRes.error) {
          summaryRes = await summaryQuery(false) as typeof summaryRes;
        }
      }
      const summaries = (summaryRes.data || []) as unknown as Summary[];
      const absences = (absenceRes.data || []) as Absence[];

      // Intervalo devido configurado (redesenho 2026-12-22): duração da
      // jornada, override do setor e acordo coletivo — para o alerta
      // informativo de intervalo suprimido na folha mensal. Sem a 2305,
      // cai no horário fixo legado / padrão da faixa.
      const [journeyRes, sectorConfigRes] = await Promise.all([
        supabase.from("company_work_journey_settings").select("*")
          .eq("company_id", company.id).maybeSingle(),
        supabase.from("schedule_sector_configs").select("*")
          .eq("company_id", company.id),
      ]);
      const journeyCfg = (journeyRes.data || null) as any;
      const legacySpan = (start: unknown, end: unknown) => {
        if (!start || !end) return null;
        const toMin = (v: unknown) => {
          const m = /^(\d{1,2}):(\d{2})/.exec(String(v));
          return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
        };
        const diff = toMin(end) - toMin(start);
        return diff > 0 ? diff : diff + 24 * 60;
      };
      const journeyBreakMinutes: number | null =
        journeyCfg?.break_duration_minutes != null
          ? Number(journeyCfg.break_duration_minutes)
          : legacySpan(journeyCfg?.default_break_start, journeyCfg?.default_break_end);
      const collectiveAgreement = journeyCfg?.collective_agreement_enabled === true;
      const breakBySector = new Map<string, { minutes: number | null; indemnified: boolean }>();
      for (const cfg of ((sectorConfigRes.data || []) as any[])) {
        breakBySector.set(cfg.sector_id, {
          minutes: cfg.break_duration_minutes != null
            ? Number(cfg.break_duration_minutes)
            : legacySpan(cfg.break_start, cfg.break_end),
          indemnified: cfg.model === "12x36" && cfg.break_mode === "indenizado",
        });
      }

      // Comissão por serviço do fixo (ledger da migration 2293):
      // mensal usa a competência; férias/13º usam a média dos
      // últimos 12 meses até o fim da competência.
      const compStartISO = `${year}-${String(month).padStart(2, "0")}-01`;
      const compEndISO = toISODate(new Date(year, month, 0));
      const avgStart = new Date(year, month - 12, 1);
      // Confirmações vencidas viram automáticas antes de somar.
      await supabase.rpc("completion_process_due", { p_company: company.id });
      const { data: commissionRows } = await supabase
        .from("hr_service_commissions")
        .select("employee_id,service_date,amount,status,mode,rule_value")
        .eq("company_id", company.id).eq("status", "active")
        .gte("service_date", toISODate(avgStart))
        .lte("service_date", compEndISO);
      const commissions = ((commissionRows || []) as CommissionEntry[]).map((c) => ({
        ...c, amount: Number(c.amount), rule_value: c.rule_value == null ? null : Number(c.rule_value),
      }));
      // Banco de horas (2302): sincroniza créditos do ponto do período
      // (idempotente) e lê o extrato inteiro para saldo acumulado.
      const apurationEndISO = run.apuration_end ?? compEndISO;
      await supabase.rpc("hr_time_bank_sync", {
        p_company_id: company.id,
        p_from: apurationSummaryFrom,
        p_to: apurationEndISO,
      });
      let bankRes = await supabase
        .from("hr_time_bank_entries")
        .select("employee_id,entry_date,kind,minutes,source,source_ref,reason,expires_at,created_at,apuration_year,apuration_month,target_year,target_month")
        .eq("company_id", company.id);
      if (bankRes.error) {
        // Sem a 2303, extrato antigo; folha-alvo calculada pela regra.
        bankRes = await supabase
          .from("hr_time_bank_entries")
          .select("employee_id,entry_date,kind,minutes,source,source_ref,reason,expires_at,created_at")
          .eq("company_id", company.id) as typeof bankRes;
      }
      const bankEntries = (bankRes.data || []) as unknown as TimeBankEntry[];
      const bankBalanceFor = (employeeId: string, until?: string) =>
        timeBankBalance(bankEntries.filter((b) => b.employee_id === employeeId), until);
      const commissionAverageFor = (employeeId: string) => {
        const mine = commissions.filter((c) => c.employee_id === employeeId);
        if (mine.length === 0) return 0;
        const first = mine.reduce((a, c) => (c.service_date < a ? c.service_date : a), mine[0].service_date);
        return averageMonthlyCommission(mine, referenceMonths(first, compEndISO));
      };
      // Adicional noturno (2310): configuração da jornada da empresa;
      // minutos do resumo (trigger) ou recalculados das batidas pela
      // mesma regra pura quando a migration ainda não foi aplicada.
      const nightCfg = nightConfigFromJourney(journeyCfg);
      const nightForDay = (day: Summary) => {
        if (isPendingDay(day) || day.is_absent) {
          return { nightMinutes: 0, nightPayableMinutes: 0, nightOvertimePayableMinutes: 0 };
        }
        const calc = nightMinutesForDay({
          clockInAt: day.clock_in_at, breakStartAt: day.break_start_at,
          breakEndAt: day.break_end_at, clockOutAt: day.clock_out_at,
          overtimeMinutes: day.overtime_minutes, config: nightCfg,
        });
        if (day.night_payable_minutes != null) {
          return { ...calc, nightMinutes: Number(day.night_minutes ?? calc.nightMinutes),
            nightPayableMinutes: Number(day.night_payable_minutes) };
        }
        return calc;
      };
      // Média mensal do adicional (12 meses) para férias/13º/rescisão,
      // valorada pelo valor-hora atual, como a média de comissões.
      const nightAverageFor = (employeeId: string, gross: number) => {
        const hour = settings.monthly_hours > 0 ? gross / settings.monthly_hours : 0;
        if (hour <= 0) return 0;
        const mine = summaries.filter((d) => d.employee_id === employeeId &&
          d.work_date >= nightAvgStart && d.work_date <= compEndISO);
        const payable = mine.reduce((sum, d) => sum + nightForDay(d).nightPayableMinutes, 0);
        if (payable <= 0) return 0;
        const first = mine.reduce((a, d) => (d.work_date < a ? d.work_date : a), mine[0].work_date);
        const total = nightPremiumAmount({
          nightPayableMinutes: payable, hourValue: hour, percent: nightCfg.percent,
        });
        return roundMoney(total / referenceMonths(first, compEndISO));
      };

      // Adiantamento já disponibilizado/pago da competência.
      let advanceByEmployee = new Map<string, number>();
      if (run.kind === "monthly") {
        const advanceRun = runs.find(
          (r) => r.kind === "advance" && r.competence_year === year && r.competence_month === month,
        );
        if (advanceRun) {
          const { data } = await supabase.from("payslips")
            .select("employee_id,net_total,status,version")
            .eq("run_id", advanceRun.id).eq("status", "published");
          advanceByEmployee = new Map(
            ((data || []) as Array<{ employee_id: string; net_total: number }>)
              .map((p) => [p.employee_id, Number(p.net_total)]),
          );
        }
      }
      // 1ª parcela do 13º já paga.
      let thirteenthFirstByEmployee = new Map<string, number>();
      if (run.kind === "thirteenth_second") {
        const firstRun = runs.find((r) => r.kind === "thirteenth_first" && r.competence_year === year);
        if (firstRun) {
          const { data } = await supabase.from("payslips")
            .select("employee_id,net_total").eq("run_id", firstRun.id).eq("status", "published");
          thirteenthFirstByEmployee = new Map(
            ((data || []) as Array<{ employee_id: string; net_total: number }>)
              .map((p) => [p.employee_id, Number(p.net_total)]),
          );
        }
      }

      const eligible = employees.filter((e) => {
        if (run.employee_id && e.id !== run.employee_id) return false;
        if (run.kind === "vacation" || run.kind === "termination") return true;
        const days = workedDaysInCompetence({
          competenceYear: year, competenceMonth: month,
          admissionDate: effectiveAdmission(e).date,
          terminationDate: e.termination_effective_date,
        });
        const activeInMonth = e.is_active !== false || days > 0;
        return activeInMonth && (days > 0 || !effectiveAdmission(e).date);
      });

      const slips: CalcSlip[] = [];
      for (const e of eligible) {
        const breakdown = breakdownOf(e);
        const alerts: string[] = [];
        const admission = effectiveAdmission(e);
        if (!admission.date) alerts.push("Sem data de admissão cadastrada");
        else if (admission.fromRegistration) alerts.push(
          `Admissão usando a data do cadastro (${formatDateBR(admission.date)}); corrija no cadastro do colaborador se for outra`,
        );
        if (breakdown.gross === null || breakdown.base === null) {
          alerts.push("Sem salário base configurado");
          continue;
        }
        const fullGross = breakdown.gross;
        const fullBase = breakdown.base;
        const calcItems: CalcItem[] = [];
        let taxable = 0; // rendimento tributável (INSS/IRRF/FGTS)

        const pushTaxes = (taxableAmount: number, opts?: { inss?: boolean; irrf?: boolean }) => {
          let inssAmount = 0;
          if (opts?.inss !== false) {
            const inss = inssProgressive(taxableAmount, inssBrackets);
            if (inss && inss.amount > 0) {
              inssAmount = inss.amount;
              calcItems.push({
                kind: "deduction", code: "inss", name: "INSS",
                reference: `tabela ${inss.competenceYear}, faixa de ${inss.bracketRate}%, efetiva de ${inss.effectiveRate.toFixed(1).replace(".", ",")}%`,
                amount: inss.amount,
              });
            }
          }
          let irrfBase = 0;
          if (opts?.irrf !== false) {
            const irrf = irrfProgressive({
              taxableIncome: taxableAmount, inssAmount,
              dependents: e.dependents_count ?? 0,
              brackets: irrfBrackets, settings: irrfCfg,
            });
            if (irrf) {
              irrfBase = irrf.base;
              if (irrf.amount > 0) {
                calcItems.push({
                  kind: "deduction", code: "irrf", name: "Imposto de Renda (IRRF)",
                  reference: `faixa de ${irrf.rate}%${irrf.reducer > 0 ? ", com redutor da Lei 15.270/2025" : ""}`,
                  amount: irrf.amount,
                });
              } else {
                calcItems.push({
                  kind: "info", code: "irrf", name: "Imposto de Renda (IRRF)",
                  reference: "isento/redutor da Lei 15.270/2025", amount: 0,
                });
              }
            }
          }
          return { inssAmount, irrfBase };
        };

        if (run.kind === "monthly") {
          const days = workedDaysInCompetence({
            competenceYear: year, competenceMonth: month,
            admissionDate: admission.date,
            terminationDate: e.termination_effective_date,
          });
          // Dias de férias na competência saem da folha mensal (pagos
          // no holerite de férias) para não duplicar.
          const vac = vacations.filter(
            (v) => v.employee_id === e.id && isEffectiveVacation(v),
          );
          let vacationDays = 0;
          const compStart = new Date(year, month - 1, 1);
          const compEnd = new Date(year, month, 0);
          for (const v of vac) {
            const from = parseISODate(v.start_date) > compStart ? parseISODate(v.start_date) : compStart;
            const to = parseISODate(v.end_date) < compEnd ? parseISODate(v.end_date) : compEnd;
            if (to >= from) vacationDays += Math.floor((to.getTime() - from.getTime()) / 86400000) + 1;
          }
          // Licença-paternidade: dias saem do salário proporcional e
          // entram em rubrica própria (empresa paga, Previdência
          // reembolsa), fechando o bruto sem pagar o dia duas vezes.
          // Regra antiga (pré-2027) continua salário normal.
          const activeLeaveIds = new Set(
            paternityLeaves.filter((l) => l.status !== "cancelled").map((l) => l.id),
          );
          const patSegments = paternitySegments.filter(
            (seg) => seg.employee_id === e.id && activeLeaveIds.has(seg.leave_id) &&
              seg.segment_type !== "legacy",
          ).map((seg) => ({
            ...seg,
            daysInMonth: overlapDays(seg.start_date, seg.end_date, compStartISO, compEndISO),
          })).filter((seg) => seg.daysInMonth > 0);
          const paternityDays = patSegments.reduce((sum, seg) => sum + seg.daysInMonth, 0);
          const paidDays = Math.max(
            0, days - Math.min(vacationDays, days) - Math.min(paternityDays, days),
          );
          const basePay = proportional(fullBase, paidDays);
          calcItems.push({
            kind: "earning", code: "salary_base", name: "Salário base",
            reference: paidDays < 30 ? `${paidDays}/30 dias` : undefined, amount: basePay,
          });
          taxable += basePay;
          for (const add of breakdown.additionals) {
            const amount = proportional(add.value, paidDays);
            calcItems.push({ kind: "earning", code: `additional_${add.id}`, name: add.name, amount });
            taxable += amount;
          }
          const dayValuePat = fullGross / 30;
          let reimbursablePat = 0;
          for (const seg of patSegments) {
            const amount = roundMoney(dayValuePat * seg.daysInMonth);
            if (seg.segment_type === "maternity_equivalence") {
              calcItems.push({
                kind: "info", code: "paternity_equivalence",
                name: "Equiparação à licença-maternidade",
                reference: `${seg.daysInMonth} dia(s) no mês — pagamento manual com o contador`,
                amount: 0,
              });
              alerts.push("Equiparação à maternidade: pagamento tratado manualmente com o contador");
            } else if (seg.segment_type === "empresa_cidada") {
              calcItems.push({
                kind: "earning", code: "paternity_empresa_cidada",
                name: "Prorrogação licença-paternidade (Empresa Cidadã)",
                reference: `${seg.daysInMonth} dia(s) × ${formatBRL(roundMoney(dayValuePat))} · sem reembolso`,
                amount,
              });
              taxable += amount;
            } else {
              calcItems.push({
                kind: "earning", code: "paternity_salary",
                name: "Salário-paternidade",
                reference: `${seg.daysInMonth} dia(s) × ${formatBRL(roundMoney(dayValuePat))} · motivo eSocial ${seg.reason_code ?? "—"}`,
                amount,
              });
              taxable += amount;
              if (seg.reimbursable) reimbursablePat += amount;
            }
          }
          if (reimbursablePat > 0) {
            calcItems.push({
              kind: "info", code: "paternity_reimbursement",
              name: "Salário-paternidade a reembolsar pela Previdência",
              reference: "fora do líquido do funcionário; acerto com o contador (regulamento pendente)",
              amount: roundMoney(reimbursablePat),
            });
          }
          // Ponto: hora extra em dinheiro, banco informativo, faltas/atrasos.
          const mine = summaries.filter((s) => s.employee_id === e.id &&
            s.work_date >= (run.apuration_start ?? compStartISO) &&
            s.work_date <= apurationEndISO);
          const overtimeMine = summaries.filter((s) => s.employee_id === e.id &&
            s.work_date >= overtimeWindow.start && s.work_date <= overtimeWindow.end);
          const group = e.org_group_id ? groupById.get(e.org_group_id) : undefined;
          const rule = overtimeRuleForSector(hr.overtimeRules, group?.sector_id);
          const hourValue = e.overtime_hour_value_override ??
            overtimeHourValue(fullGross, settings.monthly_hours, rule.rate_pct) ?? 0;
          // Dia pendente (batida esquecida) não paga hora extra nem
          // credita banco até a tratativa resolver.
          const overtimeMoneyMin = overtimeMine
            .filter((s) => s.overtime_pay_mode === "money" && !isPendingDay(s))
            .reduce((sum, s) => sum + s.overtime_minutes, 0);
          const overtimeBankMin = overtimeMine
            .filter((s) => s.overtime_pay_mode === "bank" && !isPendingDay(s))
            .reduce((sum, s) => sum + s.overtime_minutes, 0);
          // Intervalo excedente em setor banco (2305): debita do banco
          // (sincronizado acima) e NÃO desconta de novo em dinheiro no
          // late abaixo. Setor dinheiro: sem débito, late inteiro.
          const breakExcessBankMin = breakExcessBankMinutes(
            mine.map((s) => ({ ...s, pending: isPendingDay(s) })),
          );
          if (overtimeMoneyMin > 0) {
            const amount = roundMoney((overtimeMoneyMin / 60) * hourValue);
            calcItems.push({
              kind: "earning", code: "overtime", name: "Horas extras",
              reference: `${(overtimeMoneyMin / 60).toFixed(2).replace(".", ",")}h a ${formatBRL(hourValue)}` +
                (bankLag > 0
                  ? ` · apurado ${formatDateBR(overtimeWindow.start)} a ${formatDateBR(overtimeWindow.end)}`
                  : ""),
              amount,
            });
            taxable += amount;
          }
          // Adicional noturno: sempre em dinheiro (nunca minuto no
          // banco), sobre os minutos pagáveis da janela de apuração
          // da extra. Extra noturna acumula: parcela cruzada à parte.
          {
            const plainHour = settings.monthly_hours > 0
              ? fullGross / settings.monthly_hours : 0;
            let nightPayable = 0;
            let nightOvertimePayable = 0;
            for (const day of overtimeMine) {
              const n = nightForDay(day);
              nightPayable += n.nightPayableMinutes;
              if (day.overtime_pay_mode === "money") {
                nightOvertimePayable += n.nightOvertimePayableMinutes;
              }
            }
            const nightAmount = nightPremiumAmount({
              nightPayableMinutes: nightPayable, hourValue: plainHour,
              percent: nightCfg.percent,
            });
            if (nightAmount > 0) {
              calcItems.push({
                kind: "earning", code: "night_premium", name: "Adicional noturno",
                reference: `${(nightPayable / 60).toFixed(2).replace(".", ",")}h noturnas pagáveis × ${nightCfg.percent}% sobre ${formatBRL(roundMoney(plainHour))}/h` +
                  (nightCfg.reducedHour ? " · hora reduzida de 52min30" : "") +
                  (bankLag > 0
                    ? ` · apurado ${formatDateBR(overtimeWindow.start)} a ${formatDateBR(overtimeWindow.end)}`
                    : ""),
                amount: nightAmount,
              });
              taxable += nightAmount;
              // Reflexo em DSR: (adicional ÷ dias úteis) × descansos.
              const dim = new Date(year, month, 0).getDate();
              let sundays = 0;
              for (let d = 1; d <= dim; d++) {
                if (new Date(year, month - 1, d).getDay() === 0) sundays++;
              }
              const usefulDays = Math.max(1, dim - sundays);
              const dsrNight = sundays > 0
                ? roundMoney((nightAmount / usefulDays) * sundays) : 0;
              if (dsrNight > 0) {
                calcItems.push({
                  kind: "earning", code: "night_premium_dsr",
                  name: "DSR sobre adicional noturno",
                  reference: `${sundays} descanso(s) ÷ ${usefulDays} dias úteis`,
                  amount: dsrNight,
                });
                taxable += dsrNight;
              }
              const cross = nightOvertimeCrossAmount({
                nightOvertimePayableMinutes: nightOvertimePayable,
                hourValue: plainHour, nightPercent: nightCfg.percent,
                overtimeRatePct: rule.rate_pct,
              });
              if (cross > 0) {
                calcItems.push({
                  kind: "earning", code: "night_overtime_cross",
                  name: "Adicional noturno sobre horas extras",
                  reference: `${(nightOvertimePayable / 60).toFixed(2).replace(".", ",")}h extras noturnas · extra sobre a hora já acrescida do noturno`,
                  amount: cross,
                });
                taxable += cross;
              }
            }
          }
          const bankBalance = bankBalanceFor(e.id, apurationEndISO);
          const targetBalance = balanceForTarget(
            bankEntries.filter((b) => b.employee_id === e.id),
            { year, month }, settings.apuration_cut_day, bankLag,
          );
          if (overtimeBankMin > 0 || bankBalance !== 0 || targetBalance.credited > 0 ||
              breakExcessBankMin > 0) {
            calcItems.push({
              kind: "info", code: "time_bank", name: "Banco de horas",
              reference:
                `apurado para esta folha (${competenceLabel({ year, month })}): ` +
                `${formatBankMinutes(targetBalance.credited)}` +
                (targetBalance.remaining !== targetBalance.credited
                  ? `, restante ${formatBankMinutes(targetBalance.remaining)} após compensações`
                  : "") +
                (breakExcessBankMin > 0
                  ? ` · intervalo excedente de ${breakExcessBankMin} min debitado do banco` +
                    " na apuração desta folha (sem desconto em dinheiro)"
                  : "") +
                ` · saldo acumulado ${formatBankMinutes(bankBalance)}` +
                (bankBalance < 0 ? " (devendo)" : " (a compensar ou pagar na rescisão)"),
              amount: 0,
            });
            const expiry = expiryStatus(
              bankEntries.filter((b) => b.employee_id === e.id), apurationEndISO,
            );
            if (expiry.expiredMinutes > 0) {
              alerts.push(
                `Banco de horas vencido: ${formatBankMinutes(expiry.expiredMinutes)} ` +
                "passaram do prazo de compensação e devem ser pagas",
              );
            } else if (expiry.expiringSoonMinutes > 0) {
              alerts.push(
                `Banco de horas vencendo: ${formatBankMinutes(expiry.expiringSoonMinutes)} ` +
                `até ${formatDateBR(expiry.nextExpiry ?? "")}`,
              );
            }
            if (bankBalance < 0) {
              alerts.push(`Banco de horas negativo: ${formatBankMinutes(bankBalance)} (sem desconto automático)`);
            }
          }
          const commission = summarizeCommissions(
            commissions.filter(
              (c) => c.employee_id === e.id &&
                c.service_date >= compStartISO && c.service_date <= compEndISO,
            ),
          );
          if (commission.total > 0) {
            calcItems.push({
              kind: "earning", code: "service_commission",
              name: "Comissão por serviços prestados",
              reference: commission.reference, amount: commission.total,
            });
            taxable += commission.total;
          }
          // Falta é por dia: dia coberto por ausência justificada
          // (paternidade, atestado, férias etc.) não desconta; falta
          // de verdade em outro dia do mês continua descontando.
          const justifiedOn = (date: string) => absences.some(
            (a) => a.employee_id === e.id && a.start_date <= date && a.end_date >= date,
          );
          const absentDays = mine.filter(
            (s) => s.is_absent && !justifiedOn(s.work_date),
          ).length;
          if (absentDays > 0) {
            const dayValue = roundMoney(fullGross / 30);
            calcItems.push({
              kind: "deduction", code: "absence", name: "Faltas injustificadas",
              reference: `${absentDays} dia(s)`, amount: roundMoney(dayValue * absentDays),
            });
            calcItems.push({
              kind: "deduction", code: "dsr_absence", name: "Descanso semanal (falta)",
              reference: `${absentDays} dia(s)`, amount: roundMoney(dayValue * absentDays),
            });
            taxable -= roundMoney(dayValue * absentDays * 2);
          }
          // Sem dupla contagem (2305): dia em banco, a porção de
          // intervalo excedente sai do late dedutível porque já
          // debitou do banco; dia em dinheiro desconta o late inteiro.
          const lateMin = mine.reduce(
            (sum, s) => sum + deductibleLateMinutes({ ...s, pending: isPendingDay(s) }), 0,
          );
          if (lateMin > 0) {
            const amount = roundMoney((fullGross / settings.monthly_hours) * (lateMin / 60));
            calcItems.push({
              kind: "deduction", code: "late", name: "Atrasos/saídas antecipadas",
              reference: `${lateMin} min` +
                (breakExcessBankMin > 0
                  ? ` (intervalo excedente de ${breakExcessBankMin} min fora: debitado do banco)`
                  : ""),
              amount,
            });
            taxable -= amount;
          }
          {
            const pendingDays = mine.filter((s) => isPendingDay(s));
            if (pendingDays.length > 0) {
              alerts.push(
                `Ponto pendente de tratativa em ${pendingDays.length} dia(s): ` +
                pendingDays.map((s) =>
                  `${formatDateBR(s.work_date)} (${incompleteReason(s) ?? "incompleto"})`,
                ).join("; ") +
                " — sem desconto, débito ou hora extra desses dias até completar/corrigir no Ponto",
              );
            }
          }
          // Intervalo suprimido: só alerta/item informativo com a conta
          // do indenizatório de 50% — NÃO paga automaticamente; o RH
          // confirma lançando a verba variável se for o caso.
          {
            const sectorBreak = group?.sector_id ? breakBySector.get(group.sector_id) : undefined;
            if (!sectorBreak?.indemnified) {
              let suppressedTotal = 0;
              let indemnityTotal = 0;
              let suppressedDays = 0;
              for (const day of mine) {
                if (day.is_absent || day.break_minutes === null) continue;
                if (day.status !== "complete" && day.status !== "no_schedule") continue;
                let due = sectorBreak?.minutes ?? journeyBreakMinutes
                  ?? defaultBreakMinutes(day.expected_minutes ?? 0);
                if (!collectiveAgreement) {
                  const journeyActual = (day.expected_minutes ?? 0);
                  if (journeyActual > 0 && journeyActual <= 240) due = 0;
                  else if (journeyActual > 240 && journeyActual <= 360) due = Math.min(due, 15);
                }
                const { suppressedMinutes, indemnityMinutes } =
                  suppressedBreak(due, day.break_minutes);
                if (suppressedMinutes > 0) {
                  suppressedTotal += suppressedMinutes;
                  indemnityTotal += indemnityMinutes;
                  suppressedDays += 1;
                }
              }
              if (suppressedTotal > 0) {
                const salaryHour = settings.monthly_hours > 0
                  ? fullGross / settings.monthly_hours : 0;
                const estimated = roundMoney((indemnityTotal / 60) * salaryHour);
                calcItems.push({
                  kind: "info", code: "break_suppressed",
                  name: "Intervalo suprimido (informativo)",
                  reference:
                    `${suppressedDays} dia(s) · ${suppressedTotal} min suprimidos · ` +
                    `indenizatório de 50% = ${Math.round(indemnityTotal)} min` +
                    (salaryHour > 0 ? ` ≈ ${formatBRL(estimated)}` : "") +
                    " · não pago automaticamente: RH confirma via verba variável",
                  amount: estimated,
                });
                alerts.push(
                  `Intervalo suprimido em ${suppressedDays} dia(s): ${suppressedTotal} min, ` +
                  `indenizatório estimado de ${formatBRL(estimated)} — confira e lance a verba variável se for pagar`,
                );
              }
            }
          }
          if (vacationDays > 0) {
            calcItems.push({
              kind: "info", code: "vacation_days", name: "Dias de férias no mês",
              reference: `${vacationDays} dia(s), pagos no holerite de férias`, amount: 0,
            });
          }
          // Verbas variáveis do RH.
          for (const v of variables.filter((x) => x.employee_id === e.id)) {
            calcItems.push({ kind: v.kind, code: `variable_${v.id}`, name: v.name, amount: Number(v.amount) });
            if (v.taxable) taxable += v.kind === "earning" ? Number(v.amount) : -Number(v.amount);
          }
          taxable = Math.max(0, roundMoney(taxable));
          const { irrfBase } = pushTaxes(taxable);
          // Tipos configurados (VT, VA e outros), sem repetir INSS.
          for (const item of hr.itemTypes.filter((t) => t.active && t.calc !== "inss")) {
            const isTransport = /transporte/i.test(item.name);
            if (isTransport && !e.uses_transport_voucher) continue;
            const amount = payrollItemAmount(
              item.calc === "fixed" ? "fixed" : "percent",
              item.value,
              item.applies_to === "base" ? proportional(fullBase, paidDays) : taxable,
            );
            if (amount <= 0) continue;
            if (item.kind === "benefit") {
              const inNet = settings.meal_voucher_in_net || !/alimenta/i.test(item.name);
              calcItems.push({
                kind: inNet ? "benefit" : "info", code: `item_${item.id}`, name: item.name,
                reference: inNet ? undefined : "informativo (cartão)", amount,
              });
            } else {
              calcItems.push({ kind: "deduction", code: `item_${item.id}`, name: item.name, amount });
            }
          }
          const advance = advanceByEmployee.get(e.id);
          if (advance) {
            calcItems.push({ kind: "deduction", code: "advance", name: "Adiantamento salarial", amount: advance });
          }
          const fgts = roundMoney(taxable * 0.08);
          calcItems.push({ kind: "info", code: "fgts", name: "FGTS do mês (empresa)", reference: "8%", amount: fgts });
          slips.push(finishSlip(e, calcItems, taxable, fgts, irrfBase, alerts));
        } else if (run.kind === "advance") {
          const days = workedDaysInCompetence({
            competenceYear: year, competenceMonth: month,
            admissionDate: admission.date, terminationDate: e.termination_effective_date,
          });
          const reference = settings.advance_base === "base" ? fullBase : fullGross;
          const amount = roundMoney(proportional(reference, days) * (settings.advance_pct / 100));
          calcItems.push({
            kind: "earning", code: "advance", name: "Adiantamento salarial",
            reference: `${settings.advance_pct}% sobre ${settings.advance_base === "base" ? "a base" : "o bruto"}`,
            amount,
          });
          slips.push(finishSlip(e, calcItems, 0, 0, 0, alerts));
        } else if (run.kind === "vacation") {
          const vac = vacations.find((v) => v.id === run.vacation_id);
          if (!vac || vac.employee_id !== e.id) continue;
          const amounts = vacationAmounts({ monthlyGross: fullGross, days: vac.days, soldDays: vac.sold_days });
          calcItems.push({ kind: "earning", code: "vacation_pay", name: `Férias (${vac.days} dias)`, amount: amounts.vacationPay });
          calcItems.push({ kind: "earning", code: "vacation_third", name: "1/3 constitucional de férias", amount: amounts.third });
          const commissionAvg = commissionAverageFor(e.id);
          if (commissionAvg > 0) {
            const avgPay = roundMoney((commissionAvg / 30) * vac.days);
            calcItems.push({
              kind: "earning", code: "commission_average",
              name: "Média de comissões (férias)",
              reference: `média mensal de ${formatBRL(commissionAvg)} × ${vac.days}/30 dias`,
              amount: avgPay,
            });
            calcItems.push({
              kind: "earning", code: "commission_average_third",
              name: "1/3 sobre a média de comissões", amount: roundMoney(avgPay / 3),
            });
          }
          const nightAvg = nightAverageFor(e.id, fullGross);
          if (nightAvg > 0) {
            const avgPay = roundMoney((nightAvg / 30) * vac.days);
            calcItems.push({
              kind: "earning", code: "night_average",
              name: "Média de adicional noturno (férias)",
              reference: `média mensal de ${formatBRL(nightAvg)} × ${vac.days}/30 dias`,
              amount: avgPay,
            });
            calcItems.push({
              kind: "earning", code: "night_average_third",
              name: "1/3 sobre a média de adicional noturno",
              amount: roundMoney(avgPay / 3),
            });
          }
          if (vac.sold_days > 0) {
            calcItems.push({ kind: "earning", code: "vacation_sold", name: `Abono pecuniário (${vac.sold_days} dias)`, amount: amounts.soldPay });
            calcItems.push({ kind: "earning", code: "vacation_sold_third", name: "1/3 sobre o abono", amount: amounts.soldThird });
          }
          taxable = roundMoney(
            amounts.vacationPay + amounts.third +
            (commissionAvg > 0 ? roundMoney((commissionAvg / 30) * vac.days) * (4 / 3) : 0) +
            (nightAvg > 0 ? roundMoney((nightAvg / 30) * vac.days) * (4 / 3) : 0),
          );
          if (vac.advance_thirteenth) {
            const months = thirteenthMonths({ year, admissionDate: admission.date, terminationDate: null });
            const advance13 = roundMoney(thirteenthAmount(fullGross, months) / 2);
            calcItems.push({ kind: "earning", code: "thirteenth_advance", name: "Adiantamento de 50% do 13º", amount: advance13 });
          }
          const { irrfBase } = pushTaxes(taxable);
          const fgts = roundMoney(taxable * 0.08);
          calcItems.push({ kind: "info", code: "fgts", name: "FGTS (empresa)", reference: "8%", amount: fgts });
          slips.push(finishSlip(e, calcItems, taxable, fgts, irrfBase, alerts));
        } else if (run.kind === "thirteenth_first" || run.kind === "thirteenth_second") {
          const months = thirteenthMonths({
            year, admissionDate: admission.date,
            terminationDate: e.termination_effective_date,
          });
          const commissionAvg13 = commissionAverageFor(e.id);
          const nightAvg13 = nightAverageFor(e.id, fullGross);
          const total = roundMoney(
            thirteenthAmount(fullGross, months) +
            (commissionAvg13 > 0 ? (commissionAvg13 / 12) * months : 0) +
            (nightAvg13 > 0 ? (nightAvg13 / 12) * months : 0),
          );
          // Parcela do 13º dos dias de licença vira rubrica própria
          // (natureza 4053 / codIncCP 24 quando o S-1010 existir),
          // proporcional aos dias reembolsáveis no ano.
          const activeLeaveIds13 = new Set(
            paternityLeaves.filter((l) => l.status !== "cancelled").map((l) => l.id),
          );
          const patDaysYear = paternitySegments
            .filter((seg) => seg.employee_id === e.id && seg.reimbursable &&
              activeLeaveIds13.has(seg.leave_id))
            .reduce((sum, seg) => sum + overlapDays(
              seg.start_date, seg.end_date, `${year}-01-01`, `${year}-12-31`,
            ), 0);
          const pat13Total = patDaysYear > 0
            ? Math.min(total, roundMoney((total / 360) * patDaysYear)) : 0;
          if (run.kind === "thirteenth_first") {
            calcItems.push({
              kind: "earning", code: "thirteenth_first", name: "13º salário — 1ª parcela",
              reference: `${months}/12 avos${commissionAvg13 > 0 ? ` · média de comissões ${formatBRL(commissionAvg13)}/mês incluída` : ""}${nightAvg13 > 0 ? ` · média de adicional noturno ${formatBRL(nightAvg13)}/mês incluída` : ""}`,
              amount: roundMoney((total - pat13Total) / 2),
            });
            if (pat13Total > 0) calcItems.push({
              kind: "earning", code: "paternity_thirteenth",
              name: "Salário-paternidade – 13º salário (1ª parcela)",
              reference: `${patDaysYear} dia(s) de licença no ano`,
              amount: roundMoney(pat13Total / 2),
            });
            slips.push(finishSlip(e, calcItems, 0, 0, 0, alerts));
          } else {
            calcItems.push({
              kind: "earning", code: "thirteenth_total", name: "13º salário (total)",
              reference: `${months}/12 avos${commissionAvg13 > 0 ? ` · média de comissões ${formatBRL(commissionAvg13)}/mês incluída` : ""}${nightAvg13 > 0 ? ` · média de adicional noturno ${formatBRL(nightAvg13)}/mês incluída` : ""}`,
              amount: roundMoney(total - pat13Total),
            });
            if (pat13Total > 0) calcItems.push({
              kind: "earning", code: "paternity_thirteenth",
              name: "Salário-paternidade – 13º salário",
              reference: `${patDaysYear} dia(s) de licença no ano · a reembolsar pela Previdência`,
              amount: pat13Total,
            });
            const first = thirteenthFirstByEmployee.get(e.id) ?? roundMoney(total / 2);
            const { irrfBase } = pushTaxes(total);
            calcItems.push({ kind: "deduction", code: "thirteenth_first_paid", name: "1ª parcela já paga", amount: first });
            const fgts = roundMoney(total * 0.08);
            calcItems.push({ kind: "info", code: "fgts", name: "FGTS do 13º (empresa)", reference: "8%", amount: fgts });
            slips.push(finishSlip(e, calcItems, total, fgts, irrfBase, alerts));
          }
        } else if (run.kind === "termination") {
          const term = terminations.find((t) => t.id === run.termination_id);
          if (!term || term.employee_id !== e.id) continue;
          const last = parseISODate(term.last_work_date);
          const daysInMonth = workedDaysInCompetence({
            competenceYear: last.getFullYear(), competenceMonth: last.getMonth() + 1,
            admissionDate: admission.date, terminationDate: term.last_work_date,
          });
          const salaryBalance = proportional(fullGross, daysInMonth);
          calcItems.push({
            kind: "earning", code: "salary_balance", name: "Saldo de salário",
            reference: `${daysInMonth}/30 dias`, amount: salaryBalance,
          });
          taxable += salaryBalance;
          // Comissão dos serviços concluídos no mês do desligamento
          // até o último dia trabalhado, mais média nas proporcionais.
          const commissionAvgTerm = commissionAverageFor(e.id) + nightAverageFor(e.id, fullGross);
          const termCommission = summarizeCommissions(
            commissions.filter(
              (c) => c.employee_id === e.id &&
                c.service_date >= `${term.last_work_date.slice(0, 7)}-01` &&
                c.service_date <= term.last_work_date,
            ),
          );
          if (termCommission.total > 0) {
            calcItems.push({
              kind: "earning", code: "service_commission",
              name: "Comissão por serviços prestados",
              reference: termCommission.reference, amount: termCommission.total,
            });
            taxable += termCommission.total;
          }
          // Aviso indenizado (integral, metade no acordo ou excedente
          // do trabalhado acima de 30 dias na dispensa): não entra na
          // base de INSS/IRRF, mas entra na base do FGTS e projeta o
          // tempo de serviço para férias e 13º proporcionais.
          const indemnified = indemnifiedNotice(
            term.termination_type, term.notice_type, term.notice_days,
          );
          let noticePay = 0;
          if (indemnified) {
            noticePay = roundMoney((fullGross / 30) * indemnified.paidDays);
            calcItems.push({
              kind: "earning",
              code: indemnified.excess ? "notice_excess_pay" : "notice_pay",
              name: indemnified.excess
                ? "Aviso prévio indenizado (excedente acima de 30 dias)"
                : "Aviso prévio indenizado",
              reference:
                `${indemnified.days} dias` +
                `${indemnified.factor === 0.5 ? " (50% no acordo)" : ""}` +
                `${indemnified.excess ? " excedentes aos 30 exigíveis trabalhados" : ""}` +
                " · sem INSS/IRRF, com FGTS de 8%",
              amount: noticePay,
            });
          }
          const projectedDate = projectedTerminationDate(
            term.last_work_date, term.termination_type,
            term.notice_type, term.notice_days,
          );
          if (indemnified && indemnified.projectionDays > 0) {
            calcItems.push({
              kind: "info", code: "notice_projection",
              name: "Projeção do aviso indenizado",
              reference:
                `${indemnified.projectionDays} dia(s) de tempo de serviço até ` +
                `${formatDateBR(projectedDate)} para férias e 13º proporcionais` +
                (term.termination_type === "mutual_agreement"
                  ? " · projeção pela metade paga (há divergência; confira com o contador)"
                  : ""),
              amount: 0,
            });
          }
          if (term.termination_type === "resignation" && term.notice_type === "waived") {
            calcItems.push({
              kind: "deduction", code: "notice_discount", name: "Aviso prévio não cumprido",
              reference: `${term.notice_days} dias`,
              amount: roundMoney((fullGross / 30) * term.notice_days),
            });
          }
          if (
            term.termination_type === "dismissal_without_cause" &&
            term.notice_type === "worked" && term.notice_reduction_applied
          ) {
            const applied = term.notice_reduction_applied as keyof typeof NOTICE_REDUCTION_LABEL;
            const window = noticeReductionWindow(
              applied, term.last_work_date,
              workedNoticeDays(term.termination_type, term.notice_type, term.notice_days),
            );
            calcItems.push({
              kind: "info", code: "notice_reduction",
              name: `Redução do aviso trabalhado: ${NOTICE_REDUCTION_LABEL[applied]}`,
              reference: window
                ? `${formatDateBR(window.start)} a ${formatDateBR(window.end)} · ` +
                  `${term.notice_reduction_choice === "auto" ? "automática" : "manual"} · sem desconto no salário`
                : `${term.notice_reduction_choice === "auto" ? "automática" : "manual"} · sem desconto no salário`,
              amount: 0,
            });
          }
          // Férias vencidas + proporcionais (não na justa causa
          // proporcionais), contadas até a data projetada pelo aviso
          // indenizado: a projeção é tempo de serviço e pode completar
          // período aquisitivo (vira vencida) ou gerar avo a mais.
          const takenDays = vacations
            .filter((v) => v.employee_id === e.id && isEffectiveVacation(v))
            .reduce((sum, v) => sum + v.days + v.sold_days, 0);
          const entitlement = admission.date
            ? vacationEntitlement({
                admissionDate: admission.date,
                referenceDate: parseISODate(projectedDate),
              })
            : null;
          const overdueDays = entitlement
            ? Math.max(0, entitlement.completedPeriods * entitlement.entitledDays - takenDays)
            : 0;
          if (overdueDays > 0) {
            const amounts = vacationAmounts({ monthlyGross: fullGross, days: Math.min(30, overdueDays), soldDays: 0 });
            calcItems.push({ kind: "earning", code: "vacation_overdue", name: `Férias vencidas (${overdueDays} dias)`, amount: amounts.vacationPay });
            calcItems.push({ kind: "earning", code: "vacation_overdue_third", name: "1/3 das férias vencidas", amount: amounts.third });
          }
          if (term.termination_type !== "dismissal_with_cause" && admission.date) {
            const vacationMonths = proportionalVacationMonths(
              admission.date, projectedDate,
            );
            if (vacationMonths > 0) {
              const propVac = roundMoney(((fullGross + commissionAvgTerm) / 12) * vacationMonths);
              calcItems.push({
                kind: "earning", code: "vacation_proportional", name: "Férias proporcionais",
                reference: `${vacationMonths}/12 avos` +
                  (commissionAvgTerm > 0 ? ` · média de comissões ${formatBRL(commissionAvgTerm)}/mês incluída` : "") +
                  (projectedDate !== term.last_work_date ? " (com projeção do aviso)" : ""),
                amount: propVac,
              });
              calcItems.push({ kind: "earning", code: "vacation_proportional_third", name: "1/3 das férias proporcionais", amount: roundMoney(propVac / 3) });
            }
            const avos13 = thirteenthAvosForTermination({
              admissionDate: admission.date,
              lastWorkDate: term.last_work_date,
              projectedDate,
            });
            if (avos13.total > 0) {
              const amount13 = thirteenthAmount(fullGross + commissionAvgTerm, avos13.total);
              calcItems.push({
                kind: "earning", code: "thirteenth_proportional", name: "13º proporcional",
                reference: avos13.byYear
                  .map((entry) => `${entry.months}/12 avos de ${entry.year}`)
                  .join(" + ") +
                  (projectedDate !== term.last_work_date ? " (com projeção do aviso)" : ""),
                amount: amount13,
              });
              taxable += amount13;
            }
          }
          // Saldo do banco de horas: positivo entra PAGO no acerto
          // como hora extra (natureza salarial: INSS/IRRF/FGTS via
          // taxable). Negativo nunca desconta sozinho: só alerta.
          const bankBalanceTerm = bankBalanceFor(e.id, term.last_work_date);
          if (bankBalanceTerm > 0) {
            const groupTerm = e.org_group_id ? groupById.get(e.org_group_id) : undefined;
            const ruleTerm = overtimeRuleForSector(hr.overtimeRules, groupTerm?.sector_id);
            const payout = timeBankPayoutAmount(
              bankBalanceTerm, fullGross, settings.monthly_hours, ruleTerm.rate_pct,
            );
            calcItems.push({
              kind: "earning", code: "time_bank_payout", name: "Saldo de banco de horas",
              reference:
                `${formatBankMinutes(bankBalanceTerm)} a ${formatBRL(
                  overtimeHourValue(fullGross, settings.monthly_hours, ruleTerm.rate_pct) ?? 0,
                )}/h (adicional de ${ruleTerm.rate_pct}%) · não compensado até o desligamento`,
              amount: payout,
            });
            taxable += payout;
          } else if (bankBalanceTerm < 0) {
            calcItems.push({
              kind: "info", code: "time_bank_negative", name: "Banco de horas negativo",
              reference:
                `${formatBankMinutes(bankBalanceTerm)} · sem desconto automático: ` +
                "o RH decide e registra se houver acordo",
              amount: 0,
            });
            alerts.push(
              `Banco de horas negativo (${formatBankMinutes(bankBalanceTerm)}): ` +
              "não foi descontado; decida com registro se houver acordo",
            );
          }
          taxable = Math.max(0, roundMoney(taxable));
          const { irrfBase } = pushTaxes(taxable);
          const fgtsBalance = term.fgts_balance ?? e.fgts_balance_reported;
          if (fgtsBalance !== null && fgtsBalance !== undefined) {
            const fineRate = term.termination_type === "dismissal_without_cause" ? 0.4
              : term.termination_type === "mutual_agreement" ? 0.2 : 0;
            if (fineRate > 0) {
              calcItems.push({
                kind: "info", code: "fgts_fine", name: `Multa do FGTS (${fineRate * 100}%)`,
                reference: `sobre saldo informado de ${formatBRL(fgtsBalance)}; paga via conta vinculada`,
                amount: roundMoney(fgtsBalance * fineRate),
              });
            }
          } else {
            alerts.push("Saldo de FGTS não informado: multa não calculada");
          }
          // Seguro-desemprego informativo: estimativa pelos dados do
          // cadastro, valor zero, fora de qualquer total. Quem libera
          // é o governo. Média salarial: bruto atual como aproximação
          // dos 3 últimos salários quando não há folha anterior aqui.
          const unemployment = unemploymentEstimate({
            terminationType: term.termination_type,
            admissionDate: admission.date,
            lastWorkDate: term.last_work_date,
            previousRequests: term.unemployment_previous_requests ?? 0,
            averageSalary: fullGross,
          });
          calcItems.push({
            kind: "info", code: "unemployment_insurance",
            name: unemployment.eligible
              ? `Seguro-desemprego estimado: ${unemployment.installments} parcela(s)` +
                (unemployment.installmentValue
                  ? ` de ${formatBRL(unemployment.installmentValue)}`
                  : "")
              : "Seguro-desemprego: sem direito estimado",
            reference:
              `${unemployment.reason}` +
              (unemployment.requestWindow
                ? ` · pedir de ${formatDateBR(unemployment.requestWindow.start)} a ` +
                  `${formatDateBR(unemployment.requestWindow.end)} (7º ao 120º dia)`
                : "") +
              ` · tabela ${unemployment.tableYear}, média pelo salário atual` +
              " · estimativa: quem libera é o governo",
            amount: 0,
          });
          // Base do FGTS separada da base de INSS/IRRF: o aviso
          // indenizado entra no FGTS (8%), mas não no INSS/IRRF.
          const fgtsBase = roundMoney(taxable + noticePay);
          const fgts = roundMoney(fgtsBase * 0.08);
          calcItems.push({
            kind: "info", code: "fgts", name: "FGTS da rescisão (empresa)",
            reference: noticePay > 0
              ? "8% sobre saldo, 13º e aviso indenizado"
              : "8%",
            amount: fgts,
          });
          slips.push(finishSlip(e, calcItems, taxable, fgts, irrfBase, alerts, fgtsBase));
        }
      }

      function finishSlip(
        e: Employee, calcItems: CalcItem[], taxableAmount: number,
        fgts: number, irrfBase: number, alerts: string[],
        // Só a rescisão separa: aviso indenizado entra no FGTS, mas
        // não na base de INSS/IRRF. Nos demais tipos as bases coincidem.
        fgtsBase: number = taxableAmount,
      ): CalcSlip {
        const gross = roundMoney(calcItems.filter((i) => i.kind === "earning" || i.kind === "benefit")
          .reduce((sum, i) => sum + i.amount, 0));
        const deductions = roundMoney(calcItems.filter((i) => i.kind === "deduction")
          .reduce((sum, i) => sum + i.amount, 0));
        return {
          employee: e, items: calcItems, gross, deductions,
          net: roundMoney(gross - deductions),
          inssBase: taxableAmount, fgtsBase, fgts,
          irrfBase, alerts,
        };
      }

      // Grava rascunho: apaga rascunhos anteriores da folha e insere.
      const { data: oldDrafts } = await supabase.from("payslips")
        .select("id").eq("run_id", run.id).eq("status", "draft");
      if (oldDrafts && oldDrafts.length > 0) {
        await supabase.from("payslips").delete().in("id", oldDrafts.map((d) => d.id));
      }
      for (const slip of slips) {
        const { data: inserted, error } = await supabase.from("payslips").insert({
          run_id: run.id, company_id: company.id, employee_id: slip.employee.id,
          version: run.version, status: "draft",
          employee_name: slip.employee.name,
          registration_number: slip.employee.registration_number,
          chain_label: chainLabel(slip.employee),
          gross_total: slip.gross, deductions_total: slip.deductions, net_total: slip.net,
          inss_base: slip.inssBase, fgts_base: slip.fgtsBase, fgts_amount: slip.fgts,
          irrf_base: slip.irrfBase,
        }).select("id").single();
        if (error) throw error;
        const rows = slip.items.map((item, index) => ({
          payslip_id: inserted.id, kind: item.kind, code: item.code, name: item.name,
          reference: item.reference ?? null, amount: item.amount, position: index,
        }));
        if (rows.length > 0) {
          const { error: itemsError } = await supabase.from("payslip_items").insert(rows);
          if (itemsError) throw itemsError;
        }
        if (slip.alerts.length > 0) {
          toast({ title: slip.employee.name, description: slip.alerts.join("; ") });
        }
      }
      await supabase.from("payroll_runs")
        .update({ status: "calculated", updated_at: new Date().toISOString() })
        .eq("id", run.id);
      toast({
        title: "Folha calculada",
        description: monthlyApurationStillOpen({ kind: run.kind, apurationEnd: run.apuration_end })
          ? `${slips.length} holerite(s) em rascunho, como prévia: a apuração fecha em ${formatDateBR(run.apuration_end)} e falta, atraso e hora extra ainda podem mudar. Disponibilizar só depois do fechamento.`
          : `${slips.length} holerite(s) em rascunho. Confira e disponibilize.`,
      });
      await loadAll(company.id);
      await loadRunDetails(run.id);
    } catch (error) {
      fail("Não foi possível calcular", error as { message: string });
    } finally {
      setBusy(null);
    }
  };

  // --------------------------------------------------------------- ações
  // Antes de disponibilizar: lista quem tem ponto pendente no período
  // de apuração (batida esquecida). Alerta, não trava: os demais
  // holerites seguem, e o dia pendente já entrou sem desconto/débito/
  // extra; corrigir depois exige reabrir e recalcular.
  const requestPublish = async (run: Run) => {
    let pendingNote = "";
    if (company && run.kind === "monthly") {
      const from = run.apuration_start ??
        `${run.competence_year}-${String(run.competence_month).padStart(2, "0")}-01`;
      const to = run.apuration_end ??
        `${run.competence_year}-${String(run.competence_month).padStart(2, "0")}-28`;
      const query = (withReason: boolean, withResolver = false) => supabase
        .from("hr_time_clock_daily_summaries")
        .select("employee_id,work_date,status,clock_in_at,break_start_at,break_end_at,clock_out_at" +
          (withReason ? ",incomplete_reason" : "") +
          (withResolver ? ",resolver_after_at" : ""))
        .eq("company_id", company.id)
        .gte("work_date", from).lte("work_date", to);
      let res = await query(true, true);
      if (res.error) res = await query(true) as typeof res;
      if (res.error) res = await query(false) as typeof res;
      const rows = ((res.data || []) as unknown as Summary[])
        .filter((s) => isPendingDay(s));
      if (rows.length > 0) {
        const byEmployee = new Map<string, string[]>();
        for (const row of rows) {
          const name = employees.find((e) => e.id === row.employee_id)?.name
            ?? "Funcionário";
          byEmployee.set(name, [
            ...(byEmployee.get(name) ?? []),
            `${formatDateBR(row.work_date)} (${incompleteReason(row) ?? "incompleto"})`,
          ]);
        }
        pendingNote =
          " Atenção — ponto pendente de tratativa no período: " +
          [...byEmployee.entries()]
            .map(([name, days]) => `${name}: ${days.join(", ")}`)
            .join("; ") +
          ". Esses dias entraram sem desconto, débito ou hora extra; " +
          "complete/corrija no Ponto e recalcule, ou disponibilize assim mesmo " +
          "(correção depois exige reabrir a folha).";
      }
    }
    setConfirm({
      title: "Disponibilizar holerites?",
      description:
        "Cada funcionário passa a ver só o próprio holerite, congelado nesta versão. " +
        "Correção depois exige reabrir e gera nova versão." + pendingNote,
      action: () => publishRun(run),
    });
  };

  const publishRun = async (run: Run) => {
    if (!company || busy) return;
    if (monthlyApurationStillOpen({ kind: run.kind, apurationEnd: run.apuration_end })) {
      toast({
        title: "Apuração ainda não fechou",
        description: `Esta folha é prévia até ${formatDateBR(run.apuration_end)}. Falta, atraso e hora extra ainda mudam; disponibilize os holerites depois do fechamento da apuração.`,
        variant: "destructive",
      });
      return;
    }
    setBusy("publish");
    const drafts = payslips.filter((p) => p.status === "draft");
    // Versões anteriores publicadas viram histórico.
    await supabase.from("payslips").update({ status: "superseded" })
      .eq("run_id", run.id).eq("status", "published");
    const { error } = await supabase.from("payslips")
      .update({ status: "published", published_at: new Date().toISOString() })
      .in("id", drafts.map((d) => d.id));
    if (!error) {
      await supabase.from("payroll_runs").update({
        status: "published", published_by: currentUser?.id ?? null,
        published_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      }).eq("id", run.id);
      toast({ title: "Holerites disponibilizados", description: "Cada funcionário já vê só o seu." });
      await loadAll(company.id);
      await loadRunDetails(run.id);
    } else fail("Não foi possível disponibilizar", error);
    setBusy(null);
  };

  const markPaid = async (run: Run) => {
    if (!company || busy) return;
    if (monthlyApurationStillOpen({ kind: run.kind, apurationEnd: run.apuration_end })) {
      toast({
        title: "Apuração ainda não fechou",
        description: `A folha mensal só pode ser marcada como paga depois do fechamento da apuração, em ${formatDateBR(run.apuration_end)}.`,
        variant: "destructive",
      });
      return;
    }
    setBusy("paid");
    const { error } = await supabase.from("payroll_runs")
      .update({ status: "paid", paid_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("id", run.id);
    if (run.vacation_id) {
      await supabase.from("employee_vacations").update({ status: "paid" }).eq("id", run.vacation_id);
    }
    if (run.termination_id) {
      await supabase.from("employee_terminations").update({ status: "paid" }).eq("id", run.termination_id);
      // Baixa do saldo do banco pago no acerto (idempotente por
      // desligamento): sem isso o saldo continuaria aberto e poderia
      // ser pago de novo numa recontratação.
      const term = terminations.find((t) => t.id === run.termination_id);
      if (term) {
        const { data: bankRows } = await supabase
          .from("hr_time_bank_entries")
          .select("employee_id,entry_date,kind,minutes,source,source_ref,reason,expires_at")
          .eq("company_id", company.id).eq("employee_id", term.employee_id)
          .lte("entry_date", term.last_work_date);
        const balance = timeBankBalance((bankRows || []) as TimeBankEntry[]);
        if (balance > 0) {
          await supabase.from("hr_time_bank_entries").upsert({
            company_id: company.id,
            employee_id: term.employee_id,
            entry_date: term.last_work_date,
            kind: "payout",
            minutes: -balance,
            source: "termination",
            source_ref: run.termination_id,
            reason: "Saldo de banco de horas pago na rescisão",
            created_by: currentUser?.id ?? null,
          }, { onConflict: "employee_id,source,source_ref", ignoreDuplicates: true });
        }
      }
    }
    setBusy(null);
    if (error) fail("Não foi possível marcar como paga", error);
    else { toast({ title: "Folha marcada como paga" }); await loadAll(company.id); }
  };

  const reopenRun = async (run: Run) => {
    if (!company || busy || !reopenReason.trim()) return;
    setBusy("reopen");
    const { error } = await supabase.from("payroll_runs").update({
      status: "reopened", version: run.version + 1,
      reopen_reason: reopenReason.trim(), updated_at: new Date().toISOString(),
    }).eq("id", run.id);
    setBusy(null);
    setReopenReason("");
    if (error) fail("Não foi possível reabrir", error);
    else {
      toast({ title: "Folha reaberta", description: "Recalcule e disponibilize de novo: gera nova versão." });
      await loadAll(company.id);
      await loadRunDetails(run.id);
    }
  };

  const addVariable = async () => {
    if (!company || !selectedRun || busy) return;
    if (!varDraft.employee_id || !varDraft.name.trim() || !(Number(varDraft.amount) > 0)) {
      toast({ title: "Preencha funcionário, nome e valor", variant: "destructive" });
      return;
    }
    setBusy("variable");
    const { error } = await supabase.from("payroll_variable_items").insert({
      run_id: selectedRun.id, company_id: company.id,
      employee_id: varDraft.employee_id, kind: varDraft.kind,
      name: varDraft.name.trim(), amount: Number(varDraft.amount),
      taxable: varDraft.taxable, created_by: currentUser?.id ?? null,
    });
    setBusy(null);
    if (error) fail("Não foi possível lançar a verba", error);
    else {
      setVarDraft({ employee_id: "", kind: "earning", name: "", amount: "", taxable: true });
      await loadRunDetails(selectedRun.id);
      toast({ title: "Verba lançada", description: "Recalcule a folha para entrar no holerite." });
    }
  };

  const deleteVariable = async (id: string) => {
    if (!selectedRun || busy) return;
    setBusy(`var-${id}`);
    await supabase.from("payroll_variable_items").delete().eq("id", id);
    setBusy(null);
    await loadRunDetails(selectedRun.id);
  };

  // Consumo de um período aquisitivo: partes efetivadas e
  // pré-programadas do mesmo acquisition_start dividem o mesmo saldo
  // de 30 (fracionadas, 2290). Recusada/cancelada não consome.
  const vacationPeriodConsumption = (
    employeeId: string, acquisitionStart: string, excludeGroupId?: string | null,
  ) => {
    const rows = vacations.filter((v) =>
      v.employee_id === employeeId &&
      v.acquisition_start === acquisitionStart &&
      (v.status === "pre_scheduled" || isEffectiveVacation(v)) &&
      (!excludeGroupId || v.fraction_group_id !== excludeGroupId));
    return {
      rows,
      partDays: rows.map((v) => v.days),
      soldDays: rows.reduce((sum, v) => sum + v.sold_days, 0),
    };
  };

  // Registrar direto (efetiva na hora) ou pré-programar (pedido que
  // só entra em vigor com aprovação manual do RH, 2281). Completas =
  // 30 dias (descanso 30 - vendidos); fracionadas = até 3 partes
  // agrupadas, uma >= 14 e as demais >= 5, abono só na primeira
  // parte e saldo do período somando o que já foi consumido (2290).
  const createVacation = async (
    mode: "register" | "pre" = "register", confirmed = false,
  ) => {
    if (!company || busy) return;
    const employee = employeeById.get(vacDraft.employee_id);
    const soldDays = vacDraft.sold_days.trim() === "" ? 0 : Number(vacDraft.sold_days);
    const parts = vacDraft.type === "complete"
      ? [{ start_date: vacDraft.start_date, days: 30 - soldDays }]
      : vacDraft.parts
          .filter((part) => part.days.trim() !== "" || part.start_date !== "")
          .map((part) => ({ start_date: part.start_date, days: Number(part.days) }));
    if (!employee || parts.length === 0 || parts.some((part) => !part.start_date)) {
      toast({
        title: vacDraft.type === "complete"
          ? "Escolha o funcionário e a data de início"
          : "Escolha o funcionário e a data de início de cada parte",
        variant: "destructive",
      });
      return;
    }
    const admission = effectiveAdmission(employee);
    if (!admission.date) {
      toast({ title: "Funcionário sem data de admissão", description: "Cadastre a admissão antes das férias.", variant: "destructive" });
      return;
    }
    // Férias são programadas para frente: início no passado (nas
    // completas ou em qualquer parte das fracionadas) não registra
    // nem pré-programa, para não simular gozo que não aconteceu.
    const startDateError = vacationStartDateError(parts.map((part) => part.start_date));
    if (startDateError) {
      toast({ title: "Férias não registradas", description: startDateError, variant: "destructive" });
      return;
    }
    // CLT art. 134 §3º: início nos 2 dias que antecedem feriado
    // (nacional ou municipal cadastrado) ou descanso semanal da
    // escala é proibido, nas completas e em cada parte.
    const startRuleError = vacationStartRuleError(
      parts.map((part) => part.start_date),
      { municipalHolidays, restDates: vacRestDates },
    );
    if (startRuleError) {
      toast({ title: "Férias não registradas", description: startRuleError, variant: "destructive" });
      return;
    }
    const firstStart = parts.map((part) => part.start_date).sort()[0];
    const entitlement = vacationEntitlement({
      admissionDate: admission.date, referenceDate: parseISODate(firstStart),
    });
    const consumption = vacationPeriodConsumption(employee.id, entitlement.acquisitionStart);
    const planError = vacationPlanError({
      type: vacDraft.type,
      partDays: parts.map((part) => part.days),
      soldDays,
      existingPartDays: consumption.partDays,
      existingSoldDays: consumption.soldDays,
    });
    if (planError) {
      toast({ title: "Férias não registradas", description: planError, variant: "destructive" });
      return;
    }
    const summary = vacationPlanSummary({
      partDays: parts.map((part) => part.days), soldDays,
      existingPartDays: consumption.partDays,
      existingSoldDays: consumption.soldDays,
    });
    const requestedDays = parts.reduce((sum, part) => sum + part.days, 0) + soldDays;
    // Férias são direito depois de 12 meses de período aquisitivo
    // (CLT art. 130). Registrar antes disso, ou além do saldo dos
    // períodos completos, é antecipação: não bloqueia (teste, acordo
    // registrado, férias coletivas têm regra própria), mas exige
    // confirmação explícita para ninguém conceder sem perceber.
    const takenDays = vacations
      .filter((v) => v.employee_id === employee.id && isEffectiveVacation(v))
      .reduce((sum, v) => sum + v.days + v.sold_days, 0);
    const remainingDays =
      entitlement.completedPeriods * entitlement.entitledDays - takenDays;
    const early = requestedDays > remainingDays;
    // Todo o gozo precisa caber no concessivo; o que passar é pago
    // em dobro (CLT art. 137) e exige confirmação forte.
    const overflows = parts.map((part) => ({
      part,
      ...vacationConcessiveOverflow({
        admissionDate: admission.date!,
        acquisitionStart: entitlement.acquisitionStart,
        endDate: vacationEndDate(part.start_date, part.days),
      }),
    })).filter((o) => o.overflowDays > 0);
    if ((early || overflows.length > 0) && !confirmed) {
      const notes: string[] = [];
      if (early) {
        notes.push(
          `${employee.name} foi admitido em ${formatDateBR(admission.date)} e, ` +
          `na data de início escolhida, tem ${entitlement.completedPeriods} ` +
          `período(s) aquisitivo(s) completo(s), com saldo de ` +
          `${Math.max(0, remainingDays)} dia(s) de férias já adquiridos. ` +
          `Você está ${mode === "pre" ? "pré-programando" : "registrando"} ` +
          `${requestedDays} dia(s) (${parts.map((part) => part.days).join(" + ")} de gozo` +
          `${soldDays ? ` + ${soldDays} vendidos` : ""}), ou seja, férias ` +
          `antecipadas, pagas com salário + 1/3 antes de o direito se ` +
          `completar. Se a data de admissão real for anterior à do ` +
          `cadastro, corrija no cadastro do colaborador antes.`,
        );
      }
      for (const o of overflows) {
        notes.push(
          `Atenção ao prazo: a parte que começa em ${formatDateBR(o.part.start_date)} ` +
          `termina depois do fim do período concessivo (${formatDateBR(o.concessiveEndDate)}). ` +
          `${o.overflowDays} dia(s) de gozo ficam fora do prazo e são pagos EM DOBRO ` +
          `(salário + 1/3 dobrados nesses dias, CLT art. 137). ` +
          `Não basta começar antes do prazo: todo o descanso precisa caber nele.`,
        );
      }
      setConfirm({
        title: overflows.length > 0
          ? "Férias fora do prazo do concessivo (pagamento em dobro)?"
          : mode === "pre"
            ? "Pré-programar férias antecipadas?"
            : "Registrar férias antecipadas?",
        description: `${notes.join(" ")} Confirmar só se for intencional.`,
        action: async () => { await createVacation(mode, true); },
      });
      return;
    }
    const groupId = vacDraft.type === "fractional" ? crypto.randomUUID() : null;
    const rows = parts.map((part, index) => ({
      company_id: company.id, employee_id: employee.id,
      acquisition_start: entitlement.acquisitionStart,
      acquisition_end: entitlement.acquisitionEnd,
      start_date: part.start_date,
      end_date: vacationEndDate(part.start_date, part.days),
      days: part.days,
      // Abono é do período inteiro: fica só na primeira parte.
      sold_days: index === 0 ? soldDays : 0,
      advance_thirteenth: index === 0 ? vacDraft.advance_thirteenth : false,
      vacation_type: vacDraft.type,
      fraction_group_id: groupId,
      fraction_index: vacDraft.type === "fractional" ? index + 1 : null,
      requested_by: mode === "pre" ? currentUser?.id ?? null : null,
      created_by: currentUser?.id ?? null,
    }));
    const remainingNote = summary.remainingDays > 0
      ? ` Saldo restante do período: ${summary.remainingDays} dia(s) ainda por programar.`
      : " Conta do período fechada em 30 dias.";
    if (mode === "pre") {
      setBusy("vacation-pre");
      const { error } = await supabase.from("employee_vacations")
        .insert(rows.map((row) => ({ ...row, status: "pre_scheduled" })));
      setBusy(null);
      if (error) { fail("Não foi possível pré-programar as férias", error); return; }
      toast({
        title: "Férias pré-programadas",
        description: `Ainda não valem: só entram em vigor depois da aprovação manual do RH.${remainingNote}`,
      });
      await loadAll(company.id);
      return;
    }
    setBusy("vacation");
    const created: Vacation[] = [];
    for (const row of rows) {
      const { data: absence, error: absenceError } = await supabase.from("employee_absences")
        .insert({
          company_id: company.id, employee_id: employee.id,
          start_date: row.start_date, end_date: row.end_date,
          absence_type: "vacation", reason: "Férias (folha de pagamento)",
          created_by: currentUser?.id ?? null,
        }).select("id").single();
      if (absenceError) {
        setBusy(null);
        fail("Não foi possível registrar a ausência de férias", absenceError);
        await loadAll(company.id);
        return;
      }
      const { data: vacation, error } = await supabase.from("employee_vacations")
        .insert({ ...row, status: "scheduled", absence_id: absence.id })
        .select("*").single();
      if (error) {
        setBusy(null);
        fail("Não foi possível registrar as férias", error);
        await loadAll(company.id);
        return;
      }
      created.push(vacation as Vacation);
    }
    setBusy(null);
    toast({
      title: "Férias registradas",
      description: `Já refletem na escala e nas ausências.${remainingNote}`,
    });
    await loadAll(company.id);
    for (const vacation of created) {
      const start = parseISODate(vacation.start_date);
      await createRun("vacation", {
        vacation_id: vacation.id, employee_id: employee.id,
        competence_year: start.getFullYear(), competence_month: start.getMonth() + 1,
        payment_date: toISODate(addDays(start, -2)),
      });
    }
  };

  // Aprovação manual da pré-programação: só agora as férias entram
  // em vigor (ausência na escala + folha de férias). Partes do mesmo
  // grupo fracionado aprovam juntas, validando o plano inteiro
  // contra o saldo do período e o prazo do concessivo.
  const approveVacation = async (vacation: Vacation) => {
    if (!company || busy) return;
    const group = vacation.fraction_group_id
      ? vacations.filter((v) =>
          v.fraction_group_id === vacation.fraction_group_id &&
          v.status === "pre_scheduled")
        .sort((a, b) => (a.fraction_index ?? 0) - (b.fraction_index ?? 0))
      : [vacation];
    const employee = employeeById.get(vacation.employee_id);
    const admission = employee ? effectiveAdmission(employee) : null;
    const consumption = vacationPeriodConsumption(
      vacation.employee_id, vacation.acquisition_start, vacation.fraction_group_id,
    );
    // Pré-programação cujo início já passou não aprova: efetivar
    // agora criaria ausência retroativa de um gozo que não houve.
    const startDateError = vacationStartDateError(group.map((v) => v.start_date));
    if (startDateError) {
      toast({
        title: "Não dá para aprovar estas férias",
        description: `${startDateError} Recuse esta pré-programação e peça uma nova com início de hoje para frente.`,
        variant: "destructive",
      });
      return;
    }
    const approveRestDates = await fetchEmployeeRestDates(
      vacation.employee_id,
      toISODate(addDays(new Date(), -2)),
      toISODate(addDays(new Date(), 400)),
    );
    const approveStartRuleError = vacationStartRuleError(
      group.map((v) => v.start_date),
      { municipalHolidays, restDates: approveRestDates },
    );
    if (approveStartRuleError) {
      toast({
        title: "Não dá para aprovar estas férias",
        description: `${approveStartRuleError} Recuse esta pré-programação e peça uma nova em data permitida.`,
        variant: "destructive",
      });
      return;
    }
    const planError = vacationPlanError({
      type: vacation.vacation_type === "fractional" ? "fractional" : "complete",
      partDays: group.map((v) => v.days),
      soldDays: group.reduce((sum, v) => sum + v.sold_days, 0),
      existingPartDays: consumption.partDays,
      existingSoldDays: consumption.soldDays,
    });
    if (planError) {
      toast({
        title: "Não dá para aprovar estas férias",
        description: `${planError} Recuse esta pré-programação e peça uma nova dentro da regra.`,
        variant: "destructive",
      });
      return;
    }
    const notes: string[] = [];
    if (employee && admission?.date) {
      const entitlement = vacationEntitlement({
        admissionDate: admission.date,
        referenceDate: parseISODate(group[0].start_date),
      });
      const takenDays = vacations
        .filter((v) => v.employee_id === employee.id && isEffectiveVacation(v))
        .reduce((sum, v) => sum + v.days + v.sold_days, 0);
      const remaining =
        entitlement.completedPeriods * entitlement.entitledDays - takenDays;
      const requested = group.reduce((sum, v) => sum + v.days + v.sold_days, 0);
      if (requested > remaining) {
        notes.push(
          `Atenção: na data de início o saldo adquirido é de ` +
          `${Math.max(0, remaining)} dia(s), então aprovar é conceder ` +
          `férias antecipadas (salário + 1/3 antes de o direito se completar).`,
        );
      }
      for (const part of group) {
        const overflow = vacationConcessiveOverflow({
          admissionDate: admission.date,
          acquisitionStart: part.acquisition_start,
          endDate: part.end_date,
        });
        if (overflow.overflowDays > 0) {
          notes.push(
            `Atenção ao prazo: a parte de ${formatDateBR(part.start_date)} a ` +
            `${formatDateBR(part.end_date)} termina depois do fim do concessivo ` +
            `(${formatDateBR(overflow.concessiveEndDate)}); ${overflow.overflowDays} ` +
            `dia(s) são pagos EM DOBRO (CLT art. 137).`,
          );
        }
      }
    }
    const summary = vacationPlanSummary({
      partDays: group.map((v) => v.days),
      soldDays: group.reduce((sum, v) => sum + v.sold_days, 0),
      existingPartDays: consumption.partDays,
      existingSoldDays: consumption.soldDays,
    });
    setConfirm({
      title: "Aprovar e efetivar estas férias?",
      description:
        `${employee?.name ?? "Funcionário"} · ` +
        group.map((v) =>
          `${formatDateBR(v.start_date)} a ${formatDateBR(v.end_date)} (${v.days} dias` +
          `${v.sold_days ? ` + ${v.sold_days} vendidos` : ""})`).join(" · ") +
        `. Ao aprovar, as férias entram em vigor: cria a ausência na escala e no ` +
        `ponto e a folha de férias com pagamento até 2 dias antes do início de cada parte.` +
        (summary.remainingDays > 0
          ? ` Saldo restante do período depois desta aprovação: ${summary.remainingDays} dia(s).`
          : "") +
        (notes.length ? ` ${notes.join(" ")}` : ""),
      action: async () => {
        if (!company) return;
        setBusy(`vac-approve-${vacation.id}`);
        for (const part of group) {
          const { data: absence, error: absenceError } = await supabase
            .from("employee_absences").insert({
              company_id: company.id, employee_id: part.employee_id,
              start_date: part.start_date, end_date: part.end_date,
              absence_type: "vacation", reason: "Férias aprovadas (pré-programação)",
              created_by: currentUser?.id ?? null,
            }).select("id").single();
          if (absenceError) {
            setBusy(null);
            fail("Não foi possível criar a ausência de férias", absenceError);
            await loadAll(company.id);
            return;
          }
          const { error } = await supabase.from("employee_vacations").update({
            status: "scheduled",
            absence_id: absence.id,
            decided_by: currentUser?.id ?? null,
            decided_at: new Date().toISOString(),
            decision_reason: null,
          }).eq("id", part.id).eq("status", "pre_scheduled");
          if (error) {
            setBusy(null);
            fail("Não foi possível aprovar as férias", error);
            await loadAll(company.id);
            return;
          }
        }
        setBusy(null);
        toast({
          title: "Férias aprovadas",
          description: "Já refletem na escala e nas ausências; folha de férias criada.",
        });
        await loadAll(company.id);
        for (const part of group) {
          const start = parseISODate(part.start_date);
          await createRun("vacation", {
            vacation_id: part.id, employee_id: part.employee_id,
            competence_year: start.getFullYear(), competence_month: start.getMonth() + 1,
            payment_date: toISODate(addDays(start, -2)),
          });
        }
      },
    });
  };

  const decideVacation = async () => {
    if (!company || !decision || busy) return;
    if (!decision.reason.trim()) {
      toast({ title: "Informe o motivo", description: "O motivo fica registrado na pré-programação.", variant: "destructive" });
      return;
    }
    setBusy(`vac-decide-${decision.vacation.id}`);
    // Grupo fracionado decide junto: recusar/cancelar uma parte
    // recusa/cancela o plano inteiro pré-programado.
    let query = supabase.from("employee_vacations").update({
      status: decision.kind,
      decided_by: currentUser?.id ?? null,
      decided_at: new Date().toISOString(),
      decision_reason: decision.reason.trim(),
    }).eq("status", "pre_scheduled");
    query = decision.vacation.fraction_group_id
      ? query.eq("fraction_group_id", decision.vacation.fraction_group_id)
      : query.eq("id", decision.vacation.id);
    const { error } = await query;
    setBusy(null);
    if (error) { fail("Não foi possível registrar a decisão", error); return; }
    toast({
      title: decision.kind === "rejected" ? "Pré-programação recusada" : "Pré-programação cancelada",
      description: "Nenhuma ausência ou holerite foi gerado.",
    });
    setDecision(null);
    await loadAll(company.id);
  };

  const saveVacationConfig = async () => {
    if (!vacConfigDraft || busy) return;
    const months = Number(vacConfigDraft.months);
    const days = Number(vacConfigDraft.days);
    const alertMonths = Number(vacConfigDraft.alertMonths);
    if (!Number.isInteger(months) || months < 12 || months > 24 ||
        !Number.isInteger(days) || days < 0 || days > 31 ||
        !Number.isInteger(alertMonths) || alertMonths < 0 || alertMonths > 12) {
      toast({
        title: "Configuração de férias inválida",
        description: "Liberação: 12 a 24 meses e 0 a 31 dias (12 meses é o mínimo legal). Alerta: 0 a 12 meses de antecedência.",
        variant: "destructive",
      });
      return;
    }
    await saveSettings({
      vacation_release_months: months,
      vacation_release_days: days,
      vacation_alert_months: alertMonths,
    });
    setVacConfigDraft(null);
  };

  const createTermination = async (confirmedNoReduction = false, confirmedStability = false) => {
    if (!company || busy) return;
    const employee = employeeById.get(termDraft.employee_id);
    if (!employee || !termDraft.last_work_date) {
      toast({ title: "Escolha o funcionário e o último dia trabalhado", variant: "destructive" });
      return;
    }
    // Estabilidade da licença-paternidade: dispensa sem justa causa
    // proibida do início da licença até 1 mês depois do fim.
    // Avisa e exige confirmação forte; não decide pelo RH.
    const stabilityWarning = paternityStabilityWarning({
      terminationType: termDraft.termination_type,
      lastWorkDate: termDraft.last_work_date,
      leaves: paternityLeaves.filter((l) => l.employee_id === employee.id),
    });
    if (stabilityWarning && !confirmedStability) {
      setConfirm({
        title: "Funcionário em estabilidade de licença-paternidade",
        description: stabilityWarning,
        action: async () => { await createTermination(confirmedNoReduction, true); },
      });
      return;
    }
    // Padrão legal por tipo de desligamento (proporcional só na
    // dispensa sem justa causa e no acordo; pedido 30 fixos; justa
    // causa e fim de contrato sem aviso). Dias preenchidos pelo RH
    // são respeitados como ajuste manual (ex.: convenção coletiva).
    const manualDays = termDraft.notice_days.trim()
      ? Number(termDraft.notice_days)
      : null;
    if (manualDays !== null && (!Number.isFinite(manualDays) || manualDays < 0)) {
      toast({ title: "Dias de aviso inválidos", variant: "destructive" });
      return;
    }
    const normalized = normalizeNotice({
      terminationType: termDraft.termination_type,
      noticeType: termDraft.notice_type,
      manualDays,
      admissionDate: effectiveAdmission(employee).date,
      lastWorkDate: termDraft.last_work_date,
    });
    const noticeDays = normalized.noticeDays;
    const noticeType = normalized.noticeType;
    // Prazo: 10 dias corridos do último dia trabalhado, sem somar a
    // projeção do aviso indenizado.
    const releaseDays = Math.max(0, Math.round(Number(termDraft.settlement_release_days) || 0));
    const deadline = settlementReleaseDate(termDraft.last_work_date, releaseDays);
    // Redução do aviso trabalhado (CLT art. 488): só na dispensa sem
    // justa causa; manual do RH ou automática (2h/dia) quando nada
    // foi definido manualmente.
    const reductionChoice = noticeType === "worked"
      ? termDraft.notice_reduction_choice : "auto";
    const reductionApplied = resolveNoticeReduction(
      reductionChoice, noticeType, termDraft.termination_type,
    );
    if (reductionApplied === "none" && !confirmedNoReduction) {
      setConfirm({
        title: "Registrar sem redução do aviso?",
        description:
          "A lei garante ao empregado, no aviso prévio trabalhado, reduzir 2 horas por dia ou " +
          "faltar os últimos 7 dias corridos, sem prejuízo do salário. Sem redução só vale com " +
          "a escolha registrada do empregado. A escolha manual ficará gravada no desligamento.",
        action: async () => { await createTermination(true, confirmedStability); },
      });
      return;
    }
    // Período trabalhado do aviso: na dispensa, no máximo 30 dias; o
    // excedente do proporcional é indenizado, não trabalhado.
    const workedDays = workedNoticeDays(
      termDraft.termination_type, noticeType, noticeDays,
    );
    const period = noticePeriod(termDraft.last_work_date, Math.max(1, workedDays));
    const reductionWindow = noticeReductionWindow(
      reductionApplied, termDraft.last_work_date, workedDays);
    setBusy("termination");
    // Últimos 7 dias: ausência justificada, como férias, para escala,
    // ponto e folha não marcarem falta nem descontarem.
    let absenceId: string | null = null;
    if (reductionApplied === "last_seven_days" && reductionWindow) {
      const { data: absence, error: absenceError } = await supabase.from("employee_absences")
        .insert({
          company_id: company.id, employee_id: employee.id,
          start_date: reductionWindow.start, end_date: reductionWindow.end,
          absence_type: "notice_reduction",
          reason: "Redução do aviso prévio trabalhado: últimos 7 dias corridos (CLT art. 488)",
          created_by: currentUser?.id ?? null,
        }).select("id").single();
      if (absenceError) {
        setBusy(null);
        fail("Não foi possível registrar a ausência da redução do aviso", absenceError);
        return;
      }
      absenceId = absence.id;
    }
    // Desligamento programado no cadastro do colaborador é o mesmo
    // registro: reaproveita em vez de duplicar.
    const existingTermination = terminations.find(
      (t) => t.employee_id === employee.id && (t.status === "scheduled" || t.status === "open"),
    );
    const terminationPayload = {
      company_id: company.id, employee_id: employee.id,
      termination_type: termDraft.termination_type,
      last_work_date: termDraft.last_work_date,
      notice_type: noticeType, notice_days: noticeDays,
      notice_reduction_choice: reductionChoice,
      notice_reduction_applied: reductionApplied,
      notice_start_date: noticeType === "worked" ? period.start : null,
      notice_reduction_absence_id: absenceId,
      unemployment_previous_requests: Math.max(0, Math.floor(Number(termDraft.unemployment_previous_requests) || 0)),
      fgts_balance: termDraft.fgts_balance ? Number(termDraft.fgts_balance) : employee.fgts_balance_reported,
      payment_deadline: deadline, reason: termDraft.reason || null,
      settlement_release_days: releaseDays,
      settlement_release_date: deadline,
      status: terminationStatusForDate(
        termDraft.last_work_date, new Date().toLocaleDateString("en-CA")),
      created_by: currentUser?.id ?? null,
    };
    const { data: termination, error } = existingTermination
      ? await supabase.from("employee_terminations")
          .update(terminationPayload).eq("id", existingTermination.id).select("*").single()
      : await supabase.from("employee_terminations")
          .insert(terminationPayload).select("*").single();
    if (error) {
      if (absenceId) await supabase.from("employee_absences").delete().eq("id", absenceId);
      setBusy(null);
      fail("Não foi possível registrar o desligamento", error);
      return;
    }
    await supabase.from("employees").update({
      termination_effective_date: termDraft.last_work_date,
      termination_reason: TERMINATION_LABEL[termDraft.termination_type],
      is_active: termDraft.last_work_date > new Date().toLocaleDateString("en-CA"),
    }).eq("id", employee.id);
    setBusy(null);
    toast({
      title: "Desligamento registrado",
      description: reductionApplied
        ? `Aviso de ${formatDateBR(period.start)} a ${formatDateBR(period.end)} com redução ` +
          `${NOTICE_REDUCTION_LABEL[reductionApplied]} (${reductionChoice === "auto" ? "automática" : "manual"}), ` +
          `sem desconto no salário. Prazo da rescisão: ${formatDateBR(deadline)}.`
        : `Prazo legal de pagamento da rescisão: ${formatDateBR(deadline)} ` +
          "(10 dias corridos do último dia trabalhado).",
    });
    await loadAll(company.id);
    const last = parseISODate(termDraft.last_work_date);
    await createRun("termination", {
      termination_id: (termination as Termination).id, employee_id: employee.id,
      competence_year: last.getFullYear(), competence_month: last.getMonth() + 1,
      payment_date: deadline,
    });
  };

  // ------------------------------------------------ licença-paternidade
  const patPlan = patDraft.event_date
    ? paternityPlan({
        eventType: patDraft.event_type,
        eventDate: patDraft.event_date,
        startDate: patDraft.start_date || null,
        childDisability: patDraft.child_disability,
        empresaCidada: hr.payrollSettings.empresa_cidada && patDraft.empresa_cidada,
        hospitalizationDays: Number(patDraft.hospitalization_days) || 0,
        medicalExtensionDays: Number(patDraft.medical_extension_days) || 0,
        equivalenceDays: Number(patDraft.equivalence_days) || null,
        equivalenceReason: Number(patDraft.equivalence_reason) === 51 ? 51 : 52,
        twentyDays2029Enabled: hr.payrollSettings.paternity_2029_20_days_enabled,
      })
    : null;

  const createPaternityLeave = async () => {
    if (!company || busy || !patPlan) return;
    const employee = employeeById.get(patDraft.employee_id);
    if (!employee || !patDraft.event_date) {
      toast({ title: "Escolha o funcionário e a data do fato gerador", variant: "destructive" });
      return;
    }
    if (patPlan.totalDays <= 0) {
      toast({
        title: "Duração não informada",
        description: patPlan.warnings[0] ?? "Confira os dados da licença.",
        variant: "destructive",
      });
      return;
    }
    setBusy("paternity");
    const { data: absence, error: absenceError } = await supabase
      .from("employee_absences").insert({
        company_id: company.id, employee_id: employee.id,
        start_date: patPlan.startDate, end_date: patPlan.endDate,
        absence_type: "paternity_leave",
        reason: `Licença-paternidade (${PATERNITY_EVENT_LABEL[patDraft.event_type]})`,
        created_by: currentUser?.id ?? null,
      }).select("id").single();
    if (absenceError) {
      setBusy(null);
      fail("Não foi possível registrar a ausência da licença", absenceError);
      return;
    }
    const { data: leave, error: leaveError } = await supabase
      .from("employee_paternity_leaves").insert({
        company_id: company.id, employee_id: employee.id,
        absence_id: absence.id,
        event_type: patDraft.event_type, event_date: patDraft.event_date,
        start_date: patPlan.startDate, end_date: patPlan.endDate,
        child_disability: patDraft.child_disability,
        empresa_cidada: hr.payrollSettings.empresa_cidada && patDraft.empresa_cidada,
        hospitalization_days: Number(patDraft.hospitalization_days) || 0,
        medical_extension_days: Number(patDraft.medical_extension_days) || 0,
        equivalence_reason: patDraft.event_type === "maternity_equivalence"
          ? Number(patDraft.equivalence_reason) : null,
        notes: patDraft.notes || null,
        created_by: currentUser?.id ?? null,
      }).select("id").single();
    if (leaveError) {
      await supabase.from("employee_absences").delete().eq("id", absence.id);
      setBusy(null);
      fail("Não foi possível registrar a licença-paternidade", leaveError);
      return;
    }
    const { error: segError } = await supabase
      .from("employee_paternity_leave_segments").insert(
        patPlan.segments.map((seg) => ({
          leave_id: leave.id, company_id: company.id, employee_id: employee.id,
          segment_type: seg.segmentType, reason_code: seg.reasonCode,
          start_date: seg.startDate, end_date: seg.endDate, days: seg.days,
          reimbursable: seg.reimbursable, label: seg.label,
        })),
      );
    setBusy(null);
    if (segError) { fail("Licença registrada, mas os trechos falharam", segError); return; }
    toast({
      title: "Licença-paternidade registrada",
      description: `${patPlan.totalDays} dia(s), ${formatDateBR(patPlan.startDate)} a ${formatDateBR(patPlan.endDate)}, retorno ${formatDateBR(patPlan.returnDate)}.`,
    });
    await loadAll(company.id);
  };

  const cancelPaternityLeave = async (leave: PaternityLeave) => {
    if (!company || busy) return;
    setConfirm({
      title: "Cancelar esta licença-paternidade?",
      description:
        "A ausência sai da escala/ponto/folha e o cancelamento fica registrado com motivo. " +
        "Folhas já calculadas precisam ser recalculadas.",
      action: async () => {
        setBusy(`paternity-cancel-${leave.id}`);
        if (leave.absence_id) {
          await supabase.from("employee_absences").delete().eq("id", leave.absence_id);
        }
        const { error } = await supabase.from("employee_paternity_leaves")
          .update({
            status: "cancelled", absence_id: null,
            cancel_reason: "Cancelada pelo RH na tela de licença-paternidade",
            updated_at: new Date().toISOString(),
          }).eq("id", leave.id);
        setBusy(null);
        if (error) fail("Não foi possível cancelar a licença", error);
        else { toast({ title: "Licença cancelada" }); await loadAll(company.id); }
      },
    });
  };

  const saveSettings = async (patch: Record<string, unknown>) => {
    if (!company || busy) return;
    setBusy("settings");
    const { error } = await supabase.from("company_payroll_settings")
      .upsert({ company_id: company.id, ...patch }, { onConflict: "company_id" });
    setBusy(null);
    if (error) fail("Não foi possível salvar a configuração", error);
    else { toast({ title: "Configuração salva" }); await hr.reload(); }
  };

  const addHoliday = async () => {
    if (!company || busy || !holidayDraft.holiday_date || !holidayDraft.name.trim()) return;
    setBusy("holiday");
    const { error } = await supabase.from("company_holidays").insert({
      company_id: company.id, holiday_date: holidayDraft.holiday_date,
      name: holidayDraft.name.trim(),
    });
    setBusy(null);
    if (error) fail("Não foi possível cadastrar o feriado", error);
    else { setHolidayDraft({ holiday_date: "", name: "" }); await hr.reload(); }
  };

  const deleteHoliday = async (id: string) => {
    if (busy) return;
    setBusy(`holiday-${id}`);
    await supabase.from("company_holidays").delete().eq("id", id);
    setBusy(null);
    await hr.reload();
  };

  const saveIrrfYear = async () => {
    if (!irrfYear || !irrfDraft || busy) return;
    const year = Number(irrfYear);
    setBusy("irrf");
    await supabase.from("hr_irrf_brackets").delete().eq("competence_year", year);
    const rows = irrfDraft.map((row, index) => ({
      competence_year: year, bracket_order: index + 1,
      salary_from: Number(row.salary_from) || 0,
      salary_to: row.salary_to ? Number(row.salary_to) : null,
      rate: Number(row.rate) || 0, deduction: Number(row.deduction) || 0,
    }));
    const { error } = await supabase.from("hr_irrf_brackets").insert(rows);
    if (!error) {
      await supabase.from("hr_irrf_settings")
        .upsert({ competence_year: year }, { onConflict: "competence_year" });
    }
    setBusy(null);
    if (error) fail("Não foi possível salvar a tabela do IRRF", error);
    else { toast({ title: `Tabela do IRRF de ${year} salva`, description: "Vale para todas as empresas." }); await hr.reload(); }
  };

  const totals = useMemo(() => {
    const current = payslips.filter((p) => p.status !== "superseded");
    return {
      gross: roundMoney(current.reduce((s, p) => s + Number(p.gross_total), 0)),
      net: roundMoney(current.reduce((s, p) => s + Number(p.net_total), 0)),
      fgts: roundMoney(current.reduce((s, p) => s + Number(p.fgts_amount), 0)),
      count: current.length,
    };
  }, [payslips]);

  const settings = hr.payrollSettings;
  const currentYear = new Date().getFullYear();

  // Alerta de férias próximas (2281): fixos ativos cujo próximo
  // período ainda não gozado entra na janela de alerta da empresa
  // (liberação pela regra interna menos a antecedência configurada),
  // incluindo quem já liberou e ainda não tirou. Quem já tem
  // pré-programação ou férias efetivadas do período aparece marcado.
  const vacationRule = {
    releaseMonths: settings.vacation_release_months,
    releaseDays: settings.vacation_release_days,
    alertMonths: settings.vacation_alert_months,
  };
  const vacationAlerts = employees
    .filter((e) => e.is_active !== false && !e.termination_effective_date)
    .flatMap((e) => {
      const admission = effectiveAdmission(e);
      if (!admission.date) return [];
      const takenDays = vacations
        .filter((v) => v.employee_id === e.id && isEffectiveVacation(v))
        .reduce((sum, v) => sum + v.days + v.sold_days, 0);
      const info = vacationAlertInfo({
        admissionDate: admission.date, rule: vacationRule,
        takenDays, referenceDate: new Date(),
      });
      if (toISODate(new Date()) < info.alertStartDate) return [];
      // Saldo parcial: parte registrada não cobre o período inteiro;
      // o alerta continua pendente enquanto faltar saldo programar.
      const periodRows = vacations.filter((v) =>
        v.employee_id === e.id &&
        (v.status === "pre_scheduled" || isEffectiveVacation(v)) &&
        v.acquisition_start === info.acquisitionStart);
      const plannedDays = periodRows.reduce((sum, v) => sum + v.days + v.sold_days, 0);
      const remainingPlanned = Math.max(0, 30 - plannedDays);
      const covering = remainingPlanned === 0 ? periodRows[0] ?? null : null;
      return [{
        employee: e, admission, info, covering,
        plannedDays, remainingPlanned,
        hasPreScheduled: periodRows.some((v) => v.status === "pre_scheduled"),
      }];
    })
    .sort((a, b) => a.info.releaseDate.localeCompare(b.info.releaseDate));
  const vacationAlertsPending = vacationAlerts.filter((a) => !a.covering);
  const irrfYears = [...new Set(hr.irrfBrackets.map((b) => b.competence_year))].sort();
  const irrfMissingCurrentYear = hr.payslipsReady && !irrfYears.includes(currentYear);

  if (loading || !company) {
    return (
      <BusinessLayout companySlug={slug ?? ""} companyName="Carregando..." companyId="" userRole={userRole} currentUser={currentUser}>
        <div className="p-6 text-sm text-muted-foreground">Carregando folha de pagamento...</div>
      </BusinessLayout>
    );
  }
  if (!canView) {
    return (
      <BusinessLayout companySlug={company.slug} companyName={company.name} companyId={company.id} userRole={userRole} currentUser={currentUser}>
        <div className="p-6">Acesso negado. Peça a permissão de folha/holerites ao administrador.</div>
      </BusinessLayout>
    );
  }

  return (
    <BusinessLayout companySlug={company.slug} companyName={company.name} companyId={company.id} userRole={userRole} currentUser={currentUser}>
      <div className="mx-auto w-full max-w-6xl space-y-4 p-4 sm:p-6">
        <HrTabs companySlug={company.slug} companyId={company.id} currentUser={currentUser} isAdministrator={isAdministrator} />
        <div>
          <h1 className="text-xl font-semibold">Folha de pagamento e holerites</h1>
          <p className="text-sm text-muted-foreground">
            Calcule, confira e disponibilize: cada funcionário vê só o próprio holerite, antes do pagamento.
          </p>
        </div>

        {!hr.payslipsReady && (
          <Card className="border-amber-500/50">
            <CardContent className="px-4 sm:px-6 flex gap-2 pt-6 text-sm">
              <AlertTriangle className="h-5 w-5 shrink-0 text-amber-500" />
              A migration 2278 (holerites) ainda não foi aplicada no banco. A tela só funciona depois dela e do redeploy.
            </CardContent>
          </Card>
        )}
        {irrfMissingCurrentYear && (
          <Card className="border-amber-500/50">
            <CardContent className="px-4 sm:px-6 flex flex-wrap items-center gap-2 pt-6 text-sm">
              <AlertTriangle className="h-5 w-5 shrink-0 text-amber-500" />
              <span>
                A tabela do Imposto de Renda de {currentYear} ainda não foi cadastrada. O governo atualiza
                todo ano; confira a tabela oficial e cadastre as faixas na aba Configuração.
              </span>
              <a className="underline" target="_blank" rel="noreferrer"
                href="https://www.gov.br/receitafederal/pt-br/assuntos/meu-imposto-de-renda/tabelas">
                Tabela oficial da Receita Federal
              </a>
            </CardContent>
          </Card>
        )}

        {vacationAlertsPending.length > 0 && (
          <Card className="border-amber-500/50">
            <CardContent className="px-4 sm:px-6 flex flex-wrap items-center gap-2 pt-6 text-sm">
              <Palmtree className="h-5 w-5 shrink-0 text-amber-500" />
              <span>
                {vacationAlertsPending.length} colaborador(es) com férias próximas
                ou liberadas sem programação. Programe antes do fim do período
                concessivo para não pagar em dobro.
              </span>
              <Button size="sm" variant="outline" onClick={() => setActiveTab("vacations")}>
                Ver alerta de férias
              </Button>
            </CardContent>
          </Card>
        )}

        <Tabs value={activeTab} onValueChange={setActiveTab}>
          <TabsList className="flex h-auto max-w-full flex-wrap justify-start">
            <TabsTrigger value="runs">Folhas e holerites</TabsTrigger>
            <TabsTrigger value="vacations">Férias</TabsTrigger>
            <TabsTrigger value="paternity">Licença-paternidade</TabsTrigger>
            <TabsTrigger value="terminations">Desligamentos</TabsTrigger>
            <TabsTrigger value="config">Configuração</TabsTrigger>
          </TabsList>

          <TabsContent value="runs" className="space-y-4">
            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0"><Banknote className="h-5 w-5" /> Nova folha</CardTitle>
                <CardDescription>
                  Competência é o mês trabalhado. Pagamento mensal até o {settings.pay_business_day}º dia útil
                  do mês seguinte (sábado conta, domingo e feriado não; antecipa se cair em sábado/domingo/feriado).
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 flex flex-wrap items-end gap-3">
                <div className="max-w-full space-y-1">
                  <Label>Mês</Label>
                  <Select value={competence.month} onValueChange={(v) => setCompetence((p) => ({ ...p, month: v }))}>
                    <SelectTrigger className="w-40 max-w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {MONTHS.map((name, index) => (
                        <SelectItem key={name} value={String(index + 1)}>{name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="max-w-full space-y-1">
                  <Label>Ano</Label>
                  <Input className="w-24 max-w-full" type="number" value={competence.year}
                    onChange={(e) => setCompetence((p) => ({ ...p, year: e.target.value }))} />
                </div>
                <Button disabled={!canManage || busy !== null} onClick={() => void createRun("monthly")}>
                  {busy === "create-monthly" ? "Criando..." : "Folha mensal"}
                </Button>
                <Button variant="outline" disabled={!canManage || busy !== null || settings.pay_mode !== "advance"}
                  onClick={() => void createRun("advance")}>
                  {busy === "create-advance" ? "Criando..." : "Adiantamento"}
                </Button>
                <Button variant="outline" disabled={!canManage || busy !== null} onClick={() => void createRun("thirteenth_first")}>
                  {busy === "create-thirteenth_first" ? "Criando..." : "13º — 1ª parcela"}
                </Button>
                <Button variant="outline" disabled={!canManage || busy !== null} onClick={() => void createRun("thirteenth_second")}>
                  {busy === "create-thirteenth_second" ? "Criando..." : "13º — 2ª parcela"}
                </Button>
              </CardContent>
            </Card>

            <div className="grid gap-4 [&>*]:min-w-0 lg:grid-cols-[320px_1fr]">
              <Card>
                <CardHeader className="px-4 sm:px-6"><CardTitle>Folhas</CardTitle></CardHeader>
                <CardContent className="px-4 sm:px-6 space-y-2">
                  {runs.length === 0 && <p className="text-sm text-muted-foreground">Nenhuma folha criada ainda.</p>}
                  {runs.map((run) => (
                    <button key={run.id} type="button" onClick={() => setSelectedRunId(run.id)}
                      className={`w-full rounded-lg border p-3 text-left ${run.id === selectedRunId ? "border-primary" : ""}`}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="min-w-0 break-words font-medium">{PAYROLL_KIND_LABEL[run.kind]}</span>
                        <Badge variant="secondary" className="shrink-0">{RUN_STATUS_LABEL[run.status] ?? run.status}</Badge>
                      </div>
                      <p className="text-sm text-muted-foreground">
                        {MONTHS[run.competence_month - 1]}/{run.competence_year}
                        {run.employee_id ? ` · ${employeeById.get(run.employee_id)?.name ?? ""}` : ""}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Pagamento: {formatDateBR(run.payment_date)} · versão {run.version}
                      </p>
                    </button>
                  ))}
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="px-4 sm:px-6">
                  <CardTitle>
                    {selectedRun
                      ? `${PAYROLL_KIND_LABEL[selectedRun.kind]} — ${MONTHS[selectedRun.competence_month - 1]}/${selectedRun.competence_year}`
                      : "Selecione uma folha"}
                  </CardTitle>
                  {selectedRun && (
                    <CardDescription>
                      Apuração do ponto: {formatDateBR(selectedRun.apuration_start)} a {formatDateBR(selectedRun.apuration_end)} ·
                      Pagamento previsto: {formatDateBR(selectedRun.payment_date)} ·
                      Estado: {RUN_STATUS_LABEL[selectedRun.status] ?? selectedRun.status}
                      {selectedRun.reopen_reason ? ` · Reabertura: ${selectedRun.reopen_reason}` : ""}
                    </CardDescription>
                  )}
                </CardHeader>
                <CardContent className="px-4 sm:px-6 space-y-4">
                  {selectedRun && (
                    <>
                      {monthlyApurationStillOpen({ kind: selectedRun.kind, apurationEnd: selectedRun.apuration_end }) && (
                        <p className="flex gap-2 rounded-lg border border-amber-500/50 p-3 text-sm text-amber-600">
                          <AlertTriangle className="h-4 w-4 shrink-0" />
                          <span>
                            Prévia: a apuração fecha em {formatDateBR(selectedRun.apuration_end)} e ainda não
                            acabou. O salário aparece cheio, mas falta, atraso e hora extra ainda podem mudar
                            até lá. Calcular para conferir pode; disponibilizar holerites e marcar como paga
                            só depois do fechamento da apuração.
                          </span>
                        </p>
                      )}
                      <div className="flex flex-wrap gap-2">
                        <Button disabled={!canManage || busy !== null || selectedRun.status === "published" || selectedRun.status === "paid"}
                          onClick={() => void calculateRun(selectedRun)}>
                          <RefreshCw className="mr-2 h-4 w-4" />
                          {busy === "calculate" ? "Calculando..." : "Calcular"}
                        </Button>
                        <Button variant="outline"
                          disabled={!canManage || busy !== null || selectedRun.status !== "calculated" || payslips.every((p) => p.status !== "draft") || monthlyApurationStillOpen({ kind: selectedRun.kind, apurationEnd: selectedRun.apuration_end })}
                          title={monthlyApurationStillOpen({ kind: selectedRun.kind, apurationEnd: selectedRun.apuration_end }) ? `Apuração fecha em ${formatDateBR(selectedRun.apuration_end)}: disponibilizar só depois do fechamento.` : undefined}
                          onClick={() => void requestPublish(selectedRun)}>
                          <Lock className="mr-2 h-4 w-4" />
                          {busy === "publish" ? "Disponibilizando..." : "Disponibilizar holerites"}
                        </Button>
                        <Button variant="outline"
                          disabled={!canManage || busy !== null || selectedRun.status !== "published" || monthlyApurationStillOpen({ kind: selectedRun.kind, apurationEnd: selectedRun.apuration_end })}
                          title={monthlyApurationStillOpen({ kind: selectedRun.kind, apurationEnd: selectedRun.apuration_end }) ? `Apuração fecha em ${formatDateBR(selectedRun.apuration_end)}: marcar como paga só depois do fechamento.` : undefined}
                          onClick={() => setConfirm({
                            title: "Marcar folha como paga?",
                            description: "Registra o pagamento nesta data. O dinheiro em si continua fora do sistema.",
                            action: () => markPaid(selectedRun),
                          })}>
                          <CheckCircle2 className="mr-2 h-4 w-4" />
                          {busy === "paid" ? "Marcando..." : "Marcar como paga"}
                        </Button>
                      </div>
                      {(selectedRun.status === "published" || selectedRun.status === "paid") && (
                        <div className="flex flex-wrap items-end gap-2">
                          <div className="min-w-0 flex-1 basis-56 space-y-1">
                            <Label>Motivo da reabertura</Label>
                            <Input value={reopenReason} onChange={(e) => setReopenReason(e.target.value)}
                              placeholder="Ex.: hora extra lançada errada" />
                          </div>
                          <Button variant="outline" disabled={!canManage || busy !== null || !reopenReason.trim()}
                            onClick={() => void reopenRun(selectedRun)}>
                            <RotateCcw className="mr-2 h-4 w-4" />
                            {busy === "reopen" ? "Reabrindo..." : "Reabrir folha"}
                          </Button>
                        </div>
                      )}

                      <div className="grid grid-cols-2 gap-3 text-sm [&>*]:min-w-0 md:grid-cols-4">
                        <div className="rounded-lg border p-3">Funcionários<br /><strong>{totals.count}</strong></div>
                        <div className="rounded-lg border p-3">Total bruto<br /><strong>{formatBRL(totals.gross)}</strong></div>
                        <div className="rounded-lg border p-3">Total líquido<br /><strong>{formatBRL(totals.net)}</strong></div>
                        <div className="rounded-lg border p-3">FGTS do período<br /><strong>{formatBRL(totals.fgts)}</strong></div>
                      </div>

                      {employees.some((e) => !e.admission_date) && (
                        <p className="flex gap-2 text-sm text-amber-600">
                          <AlertTriangle className="h-4 w-4 shrink-0" />
                          Há funcionário sem data de admissão cadastrada: está sendo usada a data do
                          cadastro no sistema. Se a admissão real for outra, corrija em Colaboradores.
                        </p>
                      )}

                      <div className="overflow-x-auto">
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead>Funcionário</TableHead>
                              <TableHead>Bruto</TableHead>
                              <TableHead>Descontos</TableHead>
                              <TableHead>Líquido</TableHead>
                              <TableHead>Estado</TableHead>
                              <TableHead>Ciência</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {payslips.filter((p) => p.status !== "superseded").map((slip) => (
                              <TableRow key={slip.id}>
                                <TableCell>
                                  <div className="font-medium">
                                    {slip.employee_name}
                                    {slip.registration_number ? ` · matrícula ${formatRegistration(slip.registration_number)}` : ""}
                                  </div>
                                  <div className="text-xs text-muted-foreground">{slip.chain_label}</div>
                                  <details className="mt-1 text-xs">
                                    <summary className="cursor-pointer underline">Conta aberta</summary>
                                    <div className="mt-1 space-y-0.5">
                                      {items.filter((i) => i.payslip_id === slip.id).map((item) => (
                                        <div key={item.id} className="flex justify-between gap-4 [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                                          <span>{item.kind === "deduction" ? "− " : item.kind === "info" ? "" : "+ "}{item.name}
                                            {item.reference ? ` (${item.reference})` : ""}</span>
                                          <span>{formatBRL(Number(item.amount))}</span>
                                        </div>
                                      ))}
                                      <div className="flex justify-between gap-4 border-t pt-1 [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                                        <span>Bases INSS/FGTS {formatBRL(Number(slip.inss_base))} · IRRF {formatBRL(Number(slip.irrf_base))}</span>
                                        <span>FGTS {formatBRL(Number(slip.fgts_amount))}</span>
                                      </div>
                                    </div>
                                  </details>
                                </TableCell>
                                <TableCell>{formatBRL(Number(slip.gross_total))}</TableCell>
                                <TableCell>{formatBRL(Number(slip.deductions_total))}</TableCell>
                                <TableCell className="font-medium">{formatBRL(Number(slip.net_total))}</TableCell>
                                <TableCell>{slip.status === "published" ? `Disponibilizado v${slip.version}` : "Rascunho"}</TableCell>
                                <TableCell>
                                  {slip.acknowledged_at ? formatDateBR(slip.acknowledged_at) : "—"}
                                  <div className="mt-1">
                                    <Button size="sm" variant="outline" disabled={!selectedRun || !company}
                                      onClick={() => selectedRun && company && payslipPrinter.print({
                                        companyName: company.name,
                                        kind: selectedRun.kind,
                                        competenceMonth: selectedRun.competence_month,
                                        competenceYear: selectedRun.competence_year,
                                        employeeName: slip.employee_name,
                                        registrationNumber: slip.registration_number,
                                        chainLabel: slip.chain_label,
                                        paymentDate: selectedRun.payment_date,
                                        publishedAt: selectedRun.published_at,
                                        version: slip.version,
                                        items: items.filter((i) => i.payslip_id === slip.id),
                                        grossTotal: Number(slip.gross_total),
                                        deductionsTotal: Number(slip.deductions_total),
                                        netTotal: Number(slip.net_total),
                                        inssBase: Number(slip.inss_base),
                                        irrfBase: Number(slip.irrf_base),
                                        fgtsAmount: Number(slip.fgts_amount),
                                      })}>
                                      <Printer className="mr-1 h-3.5 w-3.5" /> Imprimir
                                    </Button>
                                  </div>
                                </TableCell>
                              </TableRow>
                            ))}
                            {payslips.length === 0 && (
                              <TableRow><TableCell colSpan={6} className="text-muted-foreground">
                                Clique em Calcular para gerar os holerites em rascunho.
                              </TableCell></TableRow>
                            )}
                          </TableBody>
                        </Table>
                      </div>

                      <div className="space-y-2 rounded-lg border p-3">
                        <p className="font-medium">Verbas variáveis (comissão, gratificação, desconto avulso)</p>
                        {variables.map((v) => (
                          <div key={v.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                            <span>{employeeById.get(v.employee_id)?.name} · {v.kind === "earning" ? "+" : "−"} {v.name} · {formatBRL(Number(v.amount))}</span>
                            <Button size="icon" variant="ghost" disabled={busy !== null}
                              onClick={() => void deleteVariable(v.id)} aria-label="Excluir verba">
                              <Trash2 className="h-4 w-4 text-destructive" />
                            </Button>
                          </div>
                        ))}
                        <div className="flex flex-wrap items-end gap-2">
                          <div className="max-w-full space-y-1">
                            <Label>Funcionário</Label>
                            <Select value={varDraft.employee_id} onValueChange={(v) => setVarDraft((p) => ({ ...p, employee_id: v }))}>
                              <SelectTrigger className="w-52 max-w-full"><SelectValue placeholder="Escolher" /></SelectTrigger>
                              <SelectContent>
                                {employees.map((e) => <SelectItem key={e.id} value={e.id}>{e.name}</SelectItem>)}
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="max-w-full space-y-1">
                            <Label>Tipo</Label>
                            <Select value={varDraft.kind} onValueChange={(v) => setVarDraft((p) => ({ ...p, kind: v }))}>
                              <SelectTrigger className="w-36 max-w-full"><SelectValue /></SelectTrigger>
                              <SelectContent>
                                <SelectItem value="earning">Provento</SelectItem>
                                <SelectItem value="deduction">Desconto</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="max-w-full space-y-1">
                            <Label>Nome</Label>
                            <Input value={varDraft.name} onChange={(e) => setVarDraft((p) => ({ ...p, name: e.target.value }))} placeholder="Ex.: Comissão" />
                          </div>
                          <div className="max-w-full space-y-1">
                            <Label>Valor (R$)</Label>
                            <Input type="number" min="0" step="0.01" className="w-32 max-w-full" value={varDraft.amount}
                              onChange={(e) => setVarDraft((p) => ({ ...p, amount: e.target.value }))} />
                          </div>
                          <label className="flex max-w-full items-center gap-2 text-sm [&>button]:shrink-0">
                            <Switch checked={varDraft.taxable} onCheckedChange={(v) => setVarDraft((p) => ({ ...p, taxable: v }))} />
                            Entra no INSS/IRRF
                          </label>
                          <Button disabled={!canManage || busy !== null} onClick={() => void addVariable()}>
                            <Plus className="mr-1 h-4 w-4" /> {busy === "variable" ? "Lançando..." : "Lançar"}
                          </Button>
                        </div>
                      </div>
                    </>
                  )}
                </CardContent>
              </Card>
            </div>
          </TabsContent>

          <TabsContent value="vacations" className="space-y-4">
            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
                  <Palmtree className="h-5 w-5" /> Alerta de férias próximas
                </CardTitle>
                <CardDescription>
                  Regra da empresa: libera com {settings.vacation_release_months} meses
                  {settings.vacation_release_days ? ` e ${settings.vacation_release_days} dias` : ""} de
                  admissão; o alerta começa {settings.vacation_alert_months} mês(es) antes.
                  Pela lei são 12 meses aquisitivos + 12 meses concessivos para conceder;
                  depois do fim do concessivo, paga em dobro.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-2">
                {vacationAlerts.length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    Ninguém na janela de alerta agora.
                  </p>
                )}
                {vacationAlerts.map(({ employee: e, admission, info, covering, plannedDays, remainingPlanned, hasPreScheduled }) => (
                  <div key={e.id} className="space-y-2 rounded-lg border p-3 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium">
                        {e.name}
                        {e.registration_number
                          ? ` · matrícula ${String(e.registration_number).padStart(4, "0")}` : ""}
                      </span>
                      {covering ? (
                        <Badge variant="secondary">
                          {hasPreScheduled
                            ? "Pré-programada (aguardando aprovação)"
                            : "Já programada"}
                        </Badge>
                      ) : plannedDays > 0 ? (
                        <Badge variant="secondary">
                          Saldo parcial — faltam {remainingPlanned} dia(s)
                          {hasPreScheduled ? " (parte aguardando aprovação)" : ""}
                        </Badge>
                      ) : info.overdueDoubleRisk ? (
                        <Badge variant="destructive">Concessivo vencido — risco de dobro</Badge>
                      ) : info.daysUntilRelease <= 0 ? (
                        <Badge>Férias liberadas</Badge>
                      ) : (
                        <Badge variant="secondary">
                          Faltam {info.daysUntilRelease} dia(s) para liberar
                        </Badge>
                      )}
                    </div>
                    <p className="text-muted-foreground">
                      Admissão {formatDateBR(admission.date)}
                      {admission.fromRegistration ? " (data do cadastro)" : ""} ·
                      liberação {formatDateBR(info.releaseDate)} ·
                      fim do concessivo legal {formatDateBR(info.concessiveEndDate)} ·
                      saldo do período: {remainingPlanned} dia(s) por programar
                      {plannedDays > 0 ? ` (${plannedDays} já programado(s)/gozado(s) de 30)` : ""}
                    </p>
                    {!covering && (
                      <div className="flex flex-wrap gap-2">
                        <Button size="sm" variant="outline" disabled={!canManage || busy !== null}
                          onClick={() => {
                            setVacDraft((d) => ({
                              ...d, employee_id: e.id,
                              type: remainingPlanned >= 30 ? "complete" : "fractional",
                              start_date: info.releaseDate,
                              sold_days: "0",
                              parts: [
                                { start_date: info.releaseDate, days: String(Math.min(30, remainingPlanned)) },
                                { start_date: "", days: "" },
                              ],
                            }));
                            toast({
                              title: "Pré-programação preenchida",
                              description: `Início na data exata da liberação (${formatDateBR(info.releaseDate)}). Confira e clique em Pré-programar.`,
                            });
                          }}>
                          Programar na liberação
                        </Button>
                        <Button size="sm" variant="outline" disabled={!canManage || busy !== null}
                          onClick={() => {
                            const postponed = toISODate(addDays(
                              parseISODate(vacationReleaseDate(
                                admission.date!,
                                { releaseMonths: vacationRule.releaseMonths + 2, releaseDays: vacationRule.releaseDays },
                                info.periodIndex,
                              )), 0));
                            setVacDraft((d) => ({
                              ...d, employee_id: e.id,
                              type: remainingPlanned >= 30 ? "complete" : "fractional",
                              start_date: postponed,
                              sold_days: "0",
                              parts: [
                                { start_date: postponed, days: String(Math.min(30, remainingPlanned)) },
                                { start_date: "", days: "" },
                              ],
                            }));
                            toast({
                              title: "Pré-programação preenchida (adiada)",
                              description: postponed > info.concessiveEndDate
                                ? `Início adiado para ${formatDateBR(postponed)}, depois do fim do concessivo (${formatDateBR(info.concessiveEndDate)}): risco de pagamento em dobro.`
                                : `Início adiado para ${formatDateBR(postponed)}, dentro do concessivo (até ${formatDateBR(info.concessiveEndDate)}). Confira e clique em Pré-programar.`,
                            });
                          }}>
                          Adiar 2 meses
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
                  <Palmtree className="h-5 w-5" /> Registrar férias
                  <Popover open={vacInfoOpen} onOpenChange={setVacInfoOpen}>
                    <PopoverTrigger asChild>
                      <button type="button" aria-label="Explicação de férias completas e fracionadas"
                        className="rounded-full p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onMouseEnter={() => { if (window.matchMedia("(hover: hover)").matches) setVacInfoOpen(true); }}
                        onMouseLeave={() => { if (window.matchMedia("(hover: hover)").matches) setVacInfoOpen(false); }}>
                        <Info className="h-4 w-4" />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent align="start"
                      onMouseEnter={() => { if (window.matchMedia("(hover: hover)").matches) setVacInfoOpen(true); }}
                      onMouseLeave={() => { if (window.matchMedia("(hover: hover)").matches) setVacInfoOpen(false); }}
                      className="max-h-[70vh] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto text-sm">
                      <p className="mb-2 font-medium">Férias completas e fracionadas</p>
                      <ul className="space-y-2">
                        {VACATION_INFO.map(([label, text]) => (
                          <li key={label}><strong>{label}:</strong> {text}</li>
                        ))}
                      </ul>
                    </PopoverContent>
                  </Popover>
                </CardTitle>
                <CardDescription>
                  Registrar efetiva na hora: cria a ausência de férias (reflete na escala e no
                  ponto) e a folha de férias com salário + 1/3, abono pecuniário e adiantamento
                  de 50% do 13º quando pedido, pagamento até 2 dias antes do início de cada parte.
                  Pré-programar só guarda o pedido: não bloqueia escala nem gera holerite,
                  e só entra em vigor com a aprovação manual do RH.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-4">
                {(() => {
                  const sold = vacDraft.sold_days.trim() === "" ? 0 : Number(vacDraft.sold_days);
                  const planParts = vacDraft.type === "complete"
                    ? [{ start_date: vacDraft.start_date, days: 30 - sold }]
                    : vacDraft.parts
                        .filter((part) => part.days.trim() !== "" || part.start_date !== "")
                        .map((part) => ({ start_date: part.start_date, days: Number(part.days) }));
                  const employee = employeeById.get(vacDraft.employee_id);
                  const admission = employee ? effectiveAdmission(employee) : null;
                  const firstStart = planParts.map((part) => part.start_date).filter(Boolean).sort()[0];
                  const ent = admission?.date
                    ? vacationEntitlement({
                        admissionDate: admission.date,
                        referenceDate: firstStart ? parseISODate(firstStart) : new Date(),
                      })
                    : null;
                  const consumption = employee && ent
                    ? vacationPeriodConsumption(employee.id, ent.acquisitionStart)
                    : { rows: [], partDays: [] as number[], soldDays: 0 };
                  const planError = vacationPlanError({
                    type: vacDraft.type,
                    partDays: planParts.map((part) => part.days),
                    soldDays: sold,
                    existingPartDays: consumption.partDays,
                    existingSoldDays: consumption.soldDays,
                  });
                  const startDateError = vacationStartDateError(
                    planParts.map((part) => part.start_date),
                  );
                  const startRuleError = vacationStartRuleError(
                    planParts.map((part) => part.start_date),
                    { municipalHolidays, restDates: vacRestDates },
                  );
                  const noticeWarning = vacationNoticeWarning(
                    planParts.map((part) => part.start_date),
                  );
                  const summary = vacationPlanSummary({
                    partDays: planParts.map((part) => part.days), soldDays: sold,
                    existingPartDays: consumption.partDays,
                    existingSoldDays: consumption.soldDays,
                  });
                  const taken = employee
                    ? vacations.filter((v) => v.employee_id === employee.id && isEffectiveVacation(v))
                        .reduce((sum, v) => sum + v.days + v.sold_days, 0)
                    : 0;
                  const acquiredRemaining = ent
                    ? ent.completedPeriods * ent.entitledDays - taken
                    : 0;
                  const requested = planParts.reduce((sum, part) => sum + (part.days || 0), 0) + sold;
                  return (
                    <>
                      <div className="flex flex-wrap items-end gap-2">
                        <div className="max-w-full space-y-1">
                          <Label>Funcionário</Label>
                          <Select value={vacDraft.employee_id} onValueChange={(v) => setVacDraft((p) => ({ ...p, employee_id: v }))}>
                            <SelectTrigger className="w-52 max-w-full"><SelectValue placeholder="Escolher" /></SelectTrigger>
                            <SelectContent>{employees.map((e) => <SelectItem key={e.id} value={e.id}>{e.name}</SelectItem>)}</SelectContent>
                          </Select>
                        </div>
                        <div className="max-w-full space-y-1">
                          <Label>Tipo de férias</Label>
                          <Select value={vacDraft.type}
                            onValueChange={(v) => setVacDraft((p) => ({ ...p, type: v as VacationType }))}>
                            <SelectTrigger className="w-48 max-w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="complete">Férias completas</SelectItem>
                              <SelectItem value="fractional">Férias fracionadas</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        {vacDraft.type === "complete" && (
                          <div className="max-w-full space-y-1">
                            <Label>Início</Label>
                            <Input type="date" min={toISODate(new Date())} value={vacDraft.start_date}
                              onChange={(e) => setVacDraft((p) => ({ ...p, start_date: e.target.value }))} />
                          </div>
                        )}
                        <div className="max-w-full space-y-1">
                          <Label>Dias vendidos (abono)</Label>
                          <Input type="number" min="0"
                            max={vacDraft.type === "fractional" ? summary.maxSellableDays : 10}
                            className="w-28 max-w-full" value={vacDraft.sold_days}
                            disabled={vacDraft.type === "fractional" && !summary.canSell && sold === 0}
                            onChange={(e) => setVacDraft((p) => ({ ...p, sold_days: e.target.value }))} />
                          <p className="max-w-full text-xs text-muted-foreground sm:max-w-56">
                            {vacDraft.type === "fractional"
                              ? summary.canSell
                                ? `Pelo simulador, dá para vender até ${summary.maxSellableDays} dia(s) neste plano ` +
                                  `(saldo que falta para fechar 30, respeitando o limite de 10 no período). ` +
                                  `O restante não é vendido sozinho.`
                                : summary.gozoDays >= 30
                                  ? "Vender indisponível: o gozo das partes já fecha os 30 dias."
                                  : "Vender indisponível: o limite de 10 dias vendidos do período já foi usado."
                              : "Abono: no máximo 10 dias no período inteiro, não por parte. " +
                                "O restante não é vendido sozinho."}
                          </p>
                        </div>
                        <label className="flex max-w-full items-center gap-2 text-sm [&>button]:shrink-0">
                          <Switch checked={vacDraft.advance_thirteenth}
                            onCheckedChange={(v) => setVacDraft((p) => ({ ...p, advance_thirteenth: v }))} />
                          Adiantamento de 50% do 13º
                        </label>
                      </div>
                      {vacDraft.type === "fractional" && (
                        <div className="space-y-2">
                          {summary.hasMainPart ? (
                            <p className="text-sm text-muted-foreground">
                              Lei do fracionamento (CLT art. 134): uma das partes tem pelo
                              menos 14 dias de gozo e as demais precisam de pelo menos
                              5 dias cada. Até 3 partes no total.
                            </p>
                          ) : (
                            <p className="text-sm font-medium text-destructive">
                              Nenhuma parte tem 14 dias de gozo: a lei exige uma parte com
                              pelo menos 14 dias corridos e as demais com pelo menos 5
                              (CLT art. 134). Aumente uma das partes para 14 dias ou mais
                              para liberar o registro.
                            </p>
                          )}
                          <div className="flex flex-wrap gap-3">
                            {vacDraft.parts.map((part, index) => (
                              <div key={index} className="w-full max-w-full space-y-1 rounded-lg border p-2.5 sm:w-auto sm:p-3">
                                <div className="flex items-center justify-between gap-2">
                                  <Label>Parte {index + 1}</Label>
                                  {index === 2 && (
                                    <Button type="button" size="sm" variant="ghost"
                                      onClick={() => setVacDraft((p) => ({
                                        ...p, parts: p.parts.slice(0, 2),
                                      }))}>
                                      Remover
                                    </Button>
                                  )}
                                </div>
                                <div className="flex flex-wrap items-end gap-2">
                                  <div className="min-w-0 flex-1 basis-[140px] space-y-1">
                                    <Label className="text-xs">Início</Label>
                                    <Input type="date" min={toISODate(new Date())} value={part.start_date}
                                      onChange={(e) => setVacDraft((p) => ({
                                        ...p,
                                        parts: p.parts.map((pp, i) =>
                                          i === index ? { ...pp, start_date: e.target.value } : pp),
                                      }))} />
                                  </div>
                                  <div className="max-w-full space-y-1">
                                    <Label className="text-xs">Dias de gozo</Label>
                                    <Input type="number" min="0" max="30" className="w-24 max-w-full" value={part.days}
                                      onChange={(e) => setVacDraft((p) => ({
                                        ...p,
                                        parts: p.parts.map((pp, i) =>
                                          i === index ? { ...pp, days: e.target.value } : pp),
                                      }))} />
                                  </div>
                                </div>
                                {part.start_date && Number(part.days) > 0 && (
                                  <p className="text-xs text-muted-foreground">
                                    {formatDateBR(part.start_date)} a{" "}
                                    {formatDateBR(vacationEndDate(part.start_date, Number(part.days)))} ·
                                    retorno {formatDateBR(vacationReturnDate(part.start_date, Number(part.days)))}
                                  </p>
                                )}
                              </div>
                            ))}
                            {vacDraft.parts.length < 3 && (
                              <Button type="button" variant="outline" className="self-center h-auto min-h-10 max-w-full whitespace-normal text-left"
                                disabled={consumption.partDays.length + vacDraft.parts.length >= 3}
                                title={consumption.partDays.length + vacDraft.parts.length >= 3
                                  ? "Este período já teria 3 partes contando as registradas"
                                  : "Adicionar a terceira parte"}
                                onClick={() => setVacDraft((p) => ({
                                  ...p, parts: [...p.parts, { start_date: "", days: "" }],
                                }))}>
                                + Adicionar terceira parte
                              </Button>
                            )}
                          </div>
                        </div>
                      )}
                      <div className="space-y-1 text-sm">
                        {vacDraft.type === "complete" ? (
                          <p>
                            Resultado: <strong>{30 - sold} dia(s) descansando</strong>
                            {sold ? ` e ${sold} dia(s) vendido(s)` : ""} (30 no total)
                            {vacDraft.start_date && 30 - sold > 0
                              ? ` · início ${formatDateBR(vacDraft.start_date)} · fim do gozo ` +
                                `${formatDateBR(vacationEndDate(vacDraft.start_date, 30 - sold))} · ` +
                                `retorno ${formatDateBR(vacationReturnDate(vacDraft.start_date, 30 - sold))}`
                              : ""}
                          </p>
                        ) : (
                          <p className={summary.remainingDays < 0 ? "font-medium text-destructive" : undefined}>
                            Simulador: gozo das partes{" "}
                            {[...consumption.partDays, ...planParts.map((part) => part.days || 0)]
                              .filter((d) => d > 0).join(" + ") || "0"}{" "}
                            = <strong>{summary.gozoDays} dia(s)</strong>
                            {summary.soldDays ? ` + vendidos (${summary.soldDays})` : ""} ={" "}
                            {summary.totalDays} de 30
                            {summary.remainingDays > 0
                              ? ` · saldo restante: ${summary.remainingDays} dia(s) para fechar 30` +
                                (summary.canSell
                                  ? ` · pode vender até ${summary.maxSellableDays} dia(s) neste plano` +
                                    (vacDraft.parts.length < 3 ? ", ou adicionar a terceira parte" : "")
                                  : "")
                              : summary.remainingDays === 0
                                ? " · conta fechada" +
                                  (summary.gozoDays >= 30 ? " · vender indisponível, o gozo já fecha os 30" : "")
                                : ` · passou ${-summary.remainingDays} dia(s) dos 30: reduza as partes ou os vendidos para liberar o registro`}
                          </p>
                        )}
                        {consumption.partDays.length > 0 && (
                          <p className="text-muted-foreground">
                            Este período já tem {consumption.partDays.join(" + ")} dia(s) de gozo
                            {consumption.soldDays ? ` e ${consumption.soldDays} vendido(s)` : ""} registrados;
                            a conta acima já soma esse saldo parcial.
                          </p>
                        )}
                        {startDateError && (
                          <p className="font-medium text-destructive">{startDateError}</p>
                        )}
                        {startRuleError && (
                          <p className="font-medium text-destructive">{startRuleError}</p>
                        )}
                        {noticeWarning && (
                          <p className="font-medium text-amber-600 dark:text-amber-400">{noticeWarning}</p>
                        )}
                        {planError && (
                          <p className="font-medium text-destructive">{planError}</p>
                        )}
                        {admission?.date && ent && planParts.filter((part) => part.start_date).map((part, index) => {
                          const overflow = vacationConcessiveOverflow({
                            admissionDate: admission.date!,
                            acquisitionStart: ent.acquisitionStart,
                            endDate: vacationEndDate(part.start_date, part.days),
                          });
                          return overflow.overflowDays > 0 ? (
                            <p key={index} className="font-medium text-destructive">
                              A parte que começa em {formatDateBR(part.start_date)} termina depois do
                              fim do concessivo ({formatDateBR(overflow.concessiveEndDate)}):
                              {" "}{overflow.overflowDays} dia(s) pagos em dobro. O sistema vai pedir
                              confirmação forte.
                            </p>
                          ) : null;
                        })}
                        {employee && admission?.date && ent && (
                          <p className="text-muted-foreground">
                            Admissão {formatDateBR(admission.date)}
                            {admission.fromRegistration ? " (data do cadastro no sistema; corrija no cadastro do colaborador se for outra)" : ""}
                            {" "}· períodos aquisitivos completos: {ent.completedPeriods} · direito de{" "}
                            {ent.entitledDays} dias/período · já registrados: {taken} dias · saldo
                            adquirido: {Math.max(0, acquiredRemaining)} dias.
                            {requested > acquiredRemaining
                              ? ` Atenção: registrar ${requested} dia(s) agora é férias antecipadas e o sistema vai pedir confirmação.`
                              : ""}
                          </p>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <Button disabled={!canManage || busy !== null || planError !== null || startDateError !== null || startRuleError !== null}
                          title={startDateError ?? startRuleError ?? planError ?? undefined}
                          onClick={() => void createVacation("register")}>
                          {busy === "vacation" ? "Registrando..." : "Registrar férias"}
                        </Button>
                        <Button variant="outline" disabled={!canManage || busy !== null || planError !== null || startDateError !== null || startRuleError !== null}
                          title={startDateError ?? startRuleError ?? planError ?? undefined}
                          className="h-auto min-h-10 max-w-full whitespace-normal text-left"
                          onClick={() => void createVacation("pre")}>
                          {busy === "vacation-pre" ? "Pré-programando..." : "Pré-programar (aguardar aprovação)"}
                        </Button>
                      </div>
                    </>
                  );
                })()}
                <div className="space-y-2">
                  {vacations.map((v) => (
                    <div key={v.id} className="space-y-2 rounded-lg border p-3 text-sm">
                      <div className="flex flex-wrap justify-between gap-2">
                        <span>{employeeById.get(v.employee_id)?.name} · {formatDateBR(v.start_date)} a {formatDateBR(v.end_date)} · {v.days} dias
                          {v.vacation_type === "fractional" ? ` · fracionada${v.fraction_index ? ` (parte ${v.fraction_index})` : ""}` : " · completa"}
                          {v.sold_days ? ` + ${v.sold_days} vendidos` : ""}{v.advance_thirteenth ? " · com 50% do 13º" : ""}</span>
                        <Badge variant={v.status === "pre_scheduled" ? "default" : "secondary"}>
                          {VACATION_STATUS_LABEL[v.status] ?? v.status}
                        </Badge>
                      </div>
                      {v.decision_reason && (
                        <p className="text-muted-foreground">Motivo: {v.decision_reason}</p>
                      )}
                      {v.status === "pre_scheduled" && (
                        <div className="flex flex-wrap gap-2">
                          <Button size="sm" disabled={!canManage || busy !== null}
                            onClick={() => void approveVacation(v)}>
                            {busy === `vac-approve-${v.id}` ? "Aprovando..." : "Aprovar e efetivar"}
                          </Button>
                          <Button size="sm" variant="outline" disabled={!canManage || busy !== null}
                            onClick={() => setDecision({ vacation: v, kind: "rejected", reason: "" })}>
                            Recusar
                          </Button>
                          <Button size="sm" variant="ghost" disabled={!canManage || busy !== null}
                            onClick={() => setDecision({ vacation: v, kind: "cancelled", reason: "" })}>
                            Cancelar pré-programação
                          </Button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          </TabsContent>


          <TabsContent value="paternity" className="space-y-4">
            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
                  <Baby className="h-5 w-5" /> Registrar licença-paternidade
                  <Popover open={patInfoOpen} onOpenChange={setPatInfoOpen}>
                    <PopoverTrigger asChild>
                      <button type="button" aria-label="Como funciona a licença-paternidade"
                        className="text-muted-foreground hover:text-foreground"
                        onMouseEnter={() => setPatInfoOpen(true)}
                        onMouseLeave={() => setPatInfoOpen(false)}>
                        <Info className="h-4 w-4" />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent className="w-[min(92vw,28rem)] max-h-[70vh] overflow-y-auto text-sm space-y-2"
                      onMouseEnter={() => setPatInfoOpen(true)}
                      onMouseLeave={() => setPatInfoOpen(false)}>
                      {PATERNITY_INFO.map(([title, text]) => (
                        <p key={title}><strong>{title}:</strong> {text}</p>
                      ))}
                    </PopoverContent>
                  </Popover>
                </CardTitle>
                <CardDescription>
                  Simulador da Lei 15.371/2026: duração, trechos por motivo eSocial
                  (46–52), retorno e estabilidade calculados ao vivo.
                  {!settings.empresa_cidada &&
                    " Empresa Cidadã está desligada na Configuração, então a prorrogação de 15 dias não aparece."}
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div className="max-w-full space-y-1">
                    <Label>Funcionário</Label>
                    <Select value={patDraft.employee_id}
                      onValueChange={(v) => setPatDraft((d) => ({ ...d, employee_id: v }))}>
                      <SelectTrigger><SelectValue placeholder="Selecione" /></SelectTrigger>
                      <SelectContent>
                        {employees.filter((e) => e.is_active !== false).map((e) => (
                          <SelectItem key={e.id} value={e.id}>
                            {e.name} · {formatRegistration(e.registration_number)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="max-w-full space-y-1">
                    <Label>Fato gerador</Label>
                    <Select value={patDraft.event_type}
                      onValueChange={(v) => setPatDraft((d) => ({ ...d, event_type: v as PaternityEventType }))}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {Object.entries(PATERNITY_EVENT_LABEL).map(([k, v]) => (
                          <SelectItem key={k} value={k}>{v}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="max-w-full space-y-1">
                    <Label>Data do fato (nascimento/adoção/guarda)</Label>
                    <Input type="date" value={patDraft.event_date}
                      onChange={(e) => setPatDraft((d) => ({ ...d, event_date: e.target.value }))} />
                  </div>
                  <div className="max-w-full space-y-1">
                    <Label>Início da licença (vazio = data do fato)</Label>
                    <Input type="date" value={patDraft.start_date}
                      onChange={(e) => setPatDraft((d) => ({ ...d, start_date: e.target.value }))} />
                  </div>
                  <div className="max-w-full space-y-1">
                    <Label>Dias de internação (mãe/recém-nascido)</Label>
                    <Input type="number" min="0" value={patDraft.hospitalization_days}
                      onChange={(e) => setPatDraft((d) => ({ ...d, hospitalization_days: e.target.value }))} />
                  </div>
                  <div className="max-w-full space-y-1">
                    <Label>Dias de atestado (antecipação/prorrogação)</Label>
                    <Input type="number" min="0" value={patDraft.medical_extension_days}
                      onChange={(e) => setPatDraft((d) => ({ ...d, medical_extension_days: e.target.value }))} />
                  </div>
                  {patDraft.event_type === "maternity_equivalence" && (
                    <>
                      <div className="max-w-full space-y-1">
                        <Label>Duração informada pelo RH (dias)</Label>
                        <Input type="number" min="0" value={patDraft.equivalence_days}
                          onChange={(e) => setPatDraft((d) => ({ ...d, equivalence_days: e.target.value }))} />
                      </div>
                      <div className="max-w-full space-y-1">
                        <Label>Motivo eSocial</Label>
                        <Select value={patDraft.equivalence_reason}
                          onValueChange={(v) => setPatDraft((d) => ({ ...d, equivalence_reason: v }))}>
                          <SelectTrigger><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="51">51 · {PATERNITY_REASON_LABEL[51]}</SelectItem>
                            <SelectItem value="52">52 · {PATERNITY_REASON_LABEL[52]}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </>
                  )}
                </div>
                <div className="flex flex-wrap gap-4">
                  <label className="flex max-w-full items-center gap-2 text-sm [&>button]:shrink-0">
                    <Switch checked={patDraft.child_disability}
                      onCheckedChange={(v) => setPatDraft((d) => ({ ...d, child_disability: v }))} />
                    Criança/adolescente com deficiência (+1/3)
                  </label>
                  {settings.empresa_cidada && (
                    <label className="flex max-w-full items-center gap-2 text-sm [&>button]:shrink-0">
                      <Switch checked={patDraft.empresa_cidada}
                        onCheckedChange={(v) => setPatDraft((d) => ({ ...d, empresa_cidada: v }))} />
                      Prorrogação Empresa Cidadã (+15 dias)
                    </label>
                  )}
                </div>
                {patPlan && (
                  <div className="rounded-md border p-3 space-y-1 text-sm">
                    <p className="font-medium">
                      {patPlan.totalDays} dia(s) · {formatDateBR(patPlan.startDate)} a{" "}
                      {formatDateBR(patPlan.endDate)} · retorno {formatDateBR(patPlan.returnDate)} ·
                      estabilidade até {formatDateBR(patPlan.stabilityEndDate)}
                    </p>
                    {patPlan.segments.map((seg) => (
                      <p key={`${seg.segmentType}-${seg.startDate}`} className="text-muted-foreground">
                        {seg.label}: {seg.days} dia(s), {formatDateBR(seg.startDate)} a{" "}
                        {formatDateBR(seg.endDate)}
                        {seg.reasonCode ? ` · motivo eSocial ${seg.reasonCode}` : " · sem S-2230 obrigatório"}
                        {seg.reimbursable ? " · reembolsável pela Previdência" : ""}
                      </p>
                    ))}
                    {patPlan.warnings.map((w) => (
                      <p key={w} className="font-medium text-amber-600 dark:text-amber-400">{w}</p>
                    ))}
                  </div>
                )}
                <Button disabled={!canManage || busy !== null || !patPlan || patPlan.totalDays <= 0}
                  onClick={() => void createPaternityLeave()}>
                  {busy === "paternity" ? "Registrando..." : "Registrar licença"}
                </Button>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="px-4 sm:px-6"><CardTitle className="text-lg">Licenças registradas</CardTitle></CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-2">
                {paternityLeaves.length === 0 && (
                  <p className="text-sm text-muted-foreground">Nenhuma licença-paternidade registrada.</p>
                )}
                {paternityLeaves.map((leave) => (
                  <div key={leave.id} className="flex flex-wrap items-center justify-between gap-2 border rounded-md p-3">
                    <div className="text-sm space-y-1">
                      <p className="font-medium">
                        {employeeById.get(leave.employee_id)?.name ?? "Funcionário"} ·{" "}
                        {PATERNITY_EVENT_LABEL[leave.event_type as PaternityEventType] ?? leave.event_type}
                        {leave.status === "cancelled" && " · cancelada"}
                      </p>
                      <p className="text-muted-foreground">
                        {formatDateBR(leave.start_date)} a {formatDateBR(leave.end_date)} ·
                        estabilidade até {formatDateBR(addMonthsISO(leave.end_date, 1))}
                        {leave.cancel_reason ? ` · ${leave.cancel_reason}` : ""}
                      </p>
                      <p className="text-muted-foreground">
                        {paternitySegments.filter((seg) => seg.leave_id === leave.id)
                          .map((seg) => `${seg.days}d motivo ${seg.reason_code ?? "—"}`)
                          .join(" + ")}
                      </p>
                    </div>
                    {leave.status !== "cancelled" && (
                      <Button variant="outline" size="sm"
                        disabled={!canManage || busy !== null}
                        onClick={() => void cancelPaternityLeave(leave)}>
                        {busy === `paternity-cancel-${leave.id}` ? "Cancelando..." : "Cancelar"}
                      </Button>
                    )}
                  </div>
                ))}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="terminations" className="space-y-4">
            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0"><UserMinus className="h-5 w-5" /> Registrar desligamento</CardTitle>
                <CardDescription>
                  Calcula saldo de salário, aviso prévio, férias vencidas/proporcionais + 1/3 e 13º
                  proporcional, com INSS/IRRF e multa do FGTS informativa. Prazo legal: até 10 dias
                  corridos do último dia trabalhado (a projeção do aviso indenizado não empurra o
                  prazo). A escala e o ponto param de esperar batida depois do desligamento.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-4">
                <div className="flex flex-wrap items-end gap-2">
                  <div className="max-w-full space-y-1">
                    <Label>Funcionário</Label>
                    <Select value={termDraft.employee_id} onValueChange={(v) => setTermDraft((p) => ({ ...p, employee_id: v }))}>
                      <SelectTrigger className="w-52 max-w-full"><SelectValue placeholder="Escolher" /></SelectTrigger>
                      <SelectContent>{employees.map((e) => <SelectItem key={e.id} value={e.id}>{e.name}</SelectItem>)}</SelectContent>
                    </Select>
                  </div>
                  <div className="max-w-full space-y-1">
                    <div className="flex items-center gap-1">
                      <Label>Tipo</Label>
                      <Popover open={termInfoOpen} onOpenChange={setTermInfoOpen}>
                        <PopoverTrigger asChild>
                          <button type="button" aria-label="Explicação dos tipos de desligamento"
                            className="rounded-full p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            onMouseEnter={() => { if (window.matchMedia("(hover: hover)").matches) setTermInfoOpen(true); }}
                            onMouseLeave={() => { if (window.matchMedia("(hover: hover)").matches) setTermInfoOpen(false); }}>
                            <Info className="h-4 w-4" />
                          </button>
                        </PopoverTrigger>
                        <PopoverContent align="start"
                          onMouseEnter={() => { if (window.matchMedia("(hover: hover)").matches) setTermInfoOpen(true); }}
                          onMouseLeave={() => { if (window.matchMedia("(hover: hover)").matches) setTermInfoOpen(false); }}
                          className="max-h-[70vh] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto text-sm">
                          <p className="mb-2 font-medium">Tipos de desligamento</p>
                          <ul className="space-y-2">
                            {TERMINATION_INFO.map(([label, text]) => (
                              <li key={label}><strong>{label}:</strong> {text}</li>
                            ))}
                          </ul>
                        </PopoverContent>
                      </Popover>
                    </div>
                    <Select value={termDraft.termination_type} onValueChange={(v) => setTermDraft((p) => ({
                      ...p,
                      termination_type: v,
                      // Trocar o tipo volta ao padrão legal dele: justa
                      // causa e fim de contrato ficam sem aviso; os
                      // demais voltam a aviso trabalhado. Dias manuais
                      // de outro tipo não são reaproveitados.
                      notice_days: "",
                      notice_type: v === "dismissal_with_cause" || v === "contract_end"
                        ? "none"
                        : p.notice_type === "none" ? "worked" : p.notice_type,
                    }))}>
                      <SelectTrigger className="w-56 max-w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {Object.entries(TERMINATION_LABEL).map(([value, label]) => (
                          <SelectItem key={value} value={value}>{label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="max-w-full space-y-1">
                    <Label>Último dia trabalhado</Label>
                    <Input type="date" value={termDraft.last_work_date}
                      onChange={(e) => setTermDraft((p) => ({ ...p, last_work_date: e.target.value }))} />
                  </div>
                  <div className="max-w-full space-y-1">
                    <Label>Aviso prévio</Label>
                    <Select value={termDraft.notice_type} onValueChange={(v) => setTermDraft((p) => ({ ...p, notice_type: v }))}>
                      <SelectTrigger className="w-44 max-w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="worked">Trabalhado</SelectItem>
                        <SelectItem value="indemnified">Indenizado</SelectItem>
                        <SelectItem value="waived">Não cumprido (pedido)</SelectItem>
                        <SelectItem value="none">Sem aviso</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="max-w-full space-y-1">
                    <Label>Dias de aviso (vazio = pela lei)</Label>
                    <Input type="number" min="0" max="90" className="w-32 max-w-full" value={termDraft.notice_days}
                      onChange={(e) => setTermDraft((p) => ({ ...p, notice_days: e.target.value }))} />
                  </div>
                  {termDraft.termination_type === "dismissal_without_cause" &&
                    termDraft.notice_type === "worked" && (
                    <div className="max-w-full space-y-1">
                      <Label>Redução do aviso trabalhado</Label>
                      <Select value={termDraft.notice_reduction_choice}
                        onValueChange={(v) => setTermDraft((p) => ({ ...p, notice_reduction_choice: v }))}>
                        <SelectTrigger className="w-64 max-w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="auto">Automática (2 horas por dia)</SelectItem>
                          <SelectItem value="two_hours">Manual: 2 horas por dia</SelectItem>
                          <SelectItem value="last_seven_days">Manual: últimos 7 dias corridos</SelectItem>
                          <SelectItem value="none">Manual: sem redução</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                  <div className="max-w-full space-y-1">
                    <Label>Saldo FGTS informado (R$)</Label>
                    <Input type="number" min="0" step="0.01" className="w-40 max-w-full" value={termDraft.fgts_balance}
                      onChange={(e) => setTermDraft((p) => ({ ...p, fgts_balance: e.target.value }))} />
                  </div>
                  <div className="max-w-full space-y-1">
                    <Label>Pedidos de seguro-desemprego anteriores</Label>
                    <Input type="number" min="0" max="50" className="w-32 max-w-full"
                      value={termDraft.unemployment_previous_requests}
                      onChange={(e) => setTermDraft((p) => ({ ...p, unemployment_previous_requests: e.target.value }))} />
                  </div>
                  <div className="max-w-full space-y-1">
                    <Label>Fechamento: liberar valores (dias após)</Label>
                    <Input type="number" min="0" max="90" className="w-32 max-w-full"
                      value={termDraft.settlement_release_days}
                      onChange={(e) => setTermDraft((p) => ({ ...p, settlement_release_days: e.target.value }))} />
                    {settlementExceedsLegalLimit(Number(termDraft.settlement_release_days) || 0) && (
                      <p className="max-w-full text-xs font-medium text-destructive sm:max-w-56">
                        Atenção: passa do prazo legal de 10 dias corridos (CLT art. 477) e gera multa.
                      </p>
                    )}
                  </div>
                  <div className="max-w-full space-y-1">
                    <Label>Motivo</Label>
                    <Input className="w-52 max-w-full" value={termDraft.reason}
                      onChange={(e) => setTermDraft((p) => ({ ...p, reason: e.target.value }))}
                      placeholder="Opcional" />
                  </div>
                  <Button disabled={!canManage || busy !== null} onClick={() => void createTermination()}>
                    {busy === "termination" ? "Registrando..." : "Registrar desligamento"}
                  </Button>
                </div>
                <p className="text-sm text-muted-foreground">
                  Aviso proporcional (30 + 3 dias por ano, até 90) só na dispensa sem justa causa e
                  no acordo — no acordo, o indenizado é pago pela metade. Pedido de demissão: 30
                  dias fixos. Justa causa e fim de contrato: sem aviso. Preencher os dias é ajuste
                  manual (ex.: convenção coletiva) e prevalece sobre o padrão. Na dispensa, só 30
                  dias podem ser trabalhados; o excedente do proporcional é indenizado. A redução
                  de 2 horas por dia ou dos últimos 7 dias corridos só vale quando a empresa
                  dispensa e o aviso é trabalhado — é escolha do funcionário, registrada aqui pelo
                  RH. O aviso indenizado não tem INSS/IRRF, tem FGTS de 8% e projeta férias e 13º
                  proporcionais.
                  {termDraft.last_work_date && (() => {
                    const employee = employeeById.get(termDraft.employee_id);
                    const defaultDays = noticeDaysFor(
                      employee ? effectiveAdmission(employee).date : null,
                      termDraft.last_work_date,
                      termDraft.termination_type,
                    );
                    return (
                      <> Padrão legal deste tipo: {defaultDays} dia(s) de aviso
                      {termDraft.notice_days.trim()
                        ? `; usando o ajuste manual de ${termDraft.notice_days} dia(s).`
                        : "."}
                      {" "}Prazo de pagamento:{" "}
                      {formatDateBR(terminationDeadline(termDraft.last_work_date))}.</>
                    );
                  })()}
                </p>
                {termDraft.termination_type === "dismissal_without_cause" &&
                  termDraft.notice_type === "worked" && termDraft.last_work_date && (() => {
                  const employee = employeeById.get(termDraft.employee_id);
                  const days = termDraft.notice_days.trim()
                    ? Number(termDraft.notice_days)
                    : noticeDaysFor(
                        employee ? effectiveAdmission(employee).date : null,
                        termDraft.last_work_date,
                        termDraft.termination_type,
                      );
                  const workedDays = workedNoticeDays(
                    termDraft.termination_type, "worked", days,
                  );
                  const period = noticePeriod(
                    termDraft.last_work_date, Math.max(1, workedDays),
                  );
                  const applied = resolveNoticeReduction(
                    termDraft.notice_reduction_choice, "worked",
                    termDraft.termination_type,
                  );
                  const window = noticeReductionWindow(
                    applied, termDraft.last_work_date, workedDays,
                  );
                  return (
                    <p className="text-sm text-muted-foreground">
                      Automática: 2 horas por dia, se nada for definido. Período trabalhado do
                      aviso: {formatDateBR(period.start)} a {formatDateBR(period.end)} (
                      {workedDays} dias)
                      {days > workedDays &&
                        `; os ${days - workedDays} dias excedentes serão indenizados`}.
                      {applied && (
                        <> Redução aplicada: {NOTICE_REDUCTION_LABEL[applied]}
                        {termDraft.notice_reduction_choice === "auto" ? " (automática)" : " (manual)"}
                        {window && <> de {formatDateBR(window.start)} a {formatDateBR(window.end)}</>},
                        sem desconto no salário.</>
                      )}
                    </p>
                  );
                })()}
                {termDraft.employee_id && termDraft.last_work_date && (() => {
                  const employee = employeeById.get(termDraft.employee_id);
                  if (!employee) return null;
                  const estimate = unemploymentEstimate({
                    terminationType: termDraft.termination_type,
                    admissionDate: effectiveAdmission(employee).date,
                    lastWorkDate: termDraft.last_work_date,
                    previousRequests: Number(termDraft.unemployment_previous_requests) || 0,
                    averageSalary: breakdownOf(employee).gross,
                  });
                  return (
                    <p className="text-sm text-muted-foreground">
                      Seguro-desemprego (estimativa, quem libera é o governo):{" "}
                      {estimate.eligible
                        ? `${estimate.installments} parcela(s)` +
                          (estimate.installmentValue
                            ? ` de ${formatBRL(estimate.installmentValue)} pela tabela ${estimate.tableYear}, média pelo salário atual`
                            : "") +
                          (estimate.requestWindow
                            ? `; pedir de ${formatDateBR(estimate.requestWindow.start)} a ${formatDateBR(estimate.requestWindow.end)}`
                            : "")
                        : estimate.reason}
                      . Carência da {estimate.requestNumber}ª solicitação:{" "}
                      {estimate.requiredMonths} meses; trabalhados: {estimate.workedMonths}.
                    </p>
                  );
                })()}
                <div className="space-y-2">
                  {terminations.map((t) => (
                    <div key={t.id} className="flex flex-wrap justify-between gap-2 rounded-lg border p-3 text-sm">
                      <span>{employeeById.get(t.employee_id)?.name} · {TERMINATION_LABEL[t.termination_type]} ·
                        último dia {formatDateBR(t.last_work_date)} · aviso {t.notice_type} ({t.notice_days} dias)
                        {t.termination_type === "dismissal_without_cause" &&
                          t.notice_type === "worked" && t.notice_reduction_applied && (
                          <> · redução {NOTICE_REDUCTION_LABEL[t.notice_reduction_applied as keyof typeof NOTICE_REDUCTION_LABEL]}
                          {" "}({t.notice_reduction_choice === "auto" ? "automática" : "manual"})
                          {t.notice_start_date && <> · aviso de {formatDateBR(t.notice_start_date)} a {formatDateBR(t.last_work_date)}</>}</>
                        )} ·
                        prazo {formatDateBR(t.payment_deadline)}</span>
                      <Badge variant="secondary">{{ scheduled: "Programado", open: "Aberto", paid: "Pago", cancelled: "Cancelado" }[t.status] || t.status}</Badge>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="config" className="space-y-4">
            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0"><CalendarDays className="h-5 w-5" /> Regras da empresa</CardTitle>
                <CardDescription>
                  A empresa configura o fechamento; a lei trava o prazo máximo (5º dia útil), VT até 6%
                  da base, FGTS de 8% e as tabelas do INSS/IRRF.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-4">
                <div className="flex flex-wrap items-end gap-3">
                  <div className="max-w-full space-y-1">
                    <Label>Data de pagamento</Label>
                    <Select value={settings.pay_rule}
                      onValueChange={(v) => void saveSettings({ pay_rule: v })}>
                      <SelectTrigger className="w-56 max-w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="business_day">N-ésimo dia útil do mês seguinte</SelectItem>
                        <SelectItem value="fixed_day">Dia fixo do mês seguinte</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="max-w-full space-y-1">
                    <Label>Dia útil (máx. legal: 5º)</Label>
                    <Input type="number" min="1" max="5" className="w-28 max-w-full" defaultValue={settings.pay_business_day}
                      onBlur={(e) => {
                        const value = Math.min(5, Math.max(1, Number(e.target.value) || 5));
                        if (value !== Number(e.target.value)) toast({ title: "Limite legal: até o 5º dia útil" });
                        void saveSettings({ pay_business_day: value });
                      }} />
                  </div>
                  <div className="max-w-full space-y-1">
                    <Label>Apuração do ponto</Label>
                    <Select value={settings.apuration_cut_day ? String(settings.apuration_cut_day) : "closed"}
                      onValueChange={(v) => void saveSettings({ apuration_cut_day: v === "closed" ? null : Number(v) })}>
                      <SelectTrigger className="w-52 max-w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="closed">Mês fechado (1º ao último dia)</SelectItem>
                        {Array.from({ length: 28 }, (_, i) => i + 1).map((day) => (
                          <SelectItem key={day} value={String(day)}>Corte no dia {day}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="max-w-full space-y-1">
                    <Label>Adiantamento sobre</Label>
                    <Select value={settings.advance_base}
                      onValueChange={(v) => void saveSettings({ advance_base: v })}>
                      <SelectTrigger className="w-44 max-w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="base">Base da categoria</SelectItem>
                        <SelectItem value="gross">Bruto</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <label className="flex max-w-full items-center gap-2 text-sm [&>button]:shrink-0">
                    <Switch checked={settings.meal_voucher_in_net}
                      onCheckedChange={(v) => void saveSettings({ meal_voucher_in_net: v })} />
                    Vale Alimentação soma no líquido (dinheiro)
                  </label>
                  <label className="flex max-w-full items-center gap-2 text-sm [&>button]:shrink-0">
                    <Switch checked={settings.empresa_cidada}
                      onCheckedChange={(v) => void saveSettings({ empresa_cidada: v })} />
                    Empresa aderiu ao Programa Empresa Cidadã (+15 dias de licença-paternidade)
                  </label>
                  <label className="flex max-w-full items-center gap-2 text-sm [&>button]:shrink-0">
                    <Switch checked={settings.paternity_2029_20_days_enabled}
                      onCheckedChange={(v) => void saveSettings({ paternity_2029_20_days_enabled: v })} />
                    Licença-paternidade de 20 dias em 2029 (só ligar com a meta fiscal confirmada)
                  </label>
                </div>
                <p className="text-sm text-muted-foreground">
                  13º: 1ª parcela até {settings.thirteenth_first_day}/{settings.thirteenth_first_month} e
                  2ª até {settings.thirteenth_second_day}/{settings.thirteenth_second_month} (padrões legais).
                  Reserva na carteira continua pelo bruto mensal.
                </p>
                <div className="space-y-2 border-t pt-4">
                  <p className="font-medium">Férias: liberação e alerta</p>
                  <p className="text-sm text-muted-foreground">
                    Pela lei: 12 meses de período aquisitivo para ganhar o direito e
                    mais 12 meses de período concessivo para a empresa conceder;
                    passou disso, paga em dobro. 12 meses é o mínimo legal: a
                    empresa só pode liberar depois disso (ex.: 12 meses e 15 dias,
                    14 meses, 1 ano e 6 meses).
                  </p>
                  <div className="flex flex-wrap items-end gap-3">
                    <div className="max-w-full space-y-1">
                      <Label>Liberar com (meses de admissão)</Label>
                      <Input type="number" min="12" max="24" className="w-32 max-w-full"
                        value={vacConfigDraft?.months ?? String(settings.vacation_release_months)}
                        onChange={(e) => setVacConfigDraft((d) => ({
                          months: e.target.value,
                          days: d?.days ?? String(settings.vacation_release_days),
                          alertMonths: d?.alertMonths ?? String(settings.vacation_alert_months),
                        }))} />
                    </div>
                    <div className="max-w-full space-y-1">
                      <Label>Mais (dias)</Label>
                      <Input type="number" min="0" max="31" className="w-24 max-w-full"
                        value={vacConfigDraft?.days ?? String(settings.vacation_release_days)}
                        onChange={(e) => setVacConfigDraft((d) => ({
                          months: d?.months ?? String(settings.vacation_release_months),
                          days: e.target.value,
                          alertMonths: d?.alertMonths ?? String(settings.vacation_alert_months),
                        }))} />
                    </div>
                    <div className="max-w-full space-y-1">
                      <Label>Alerta começa (meses antes)</Label>
                      <Input type="number" min="0" max="12" className="w-32 max-w-full"
                        value={vacConfigDraft?.alertMonths ?? String(settings.vacation_alert_months)}
                        onChange={(e) => setVacConfigDraft((d) => ({
                          months: d?.months ?? String(settings.vacation_release_months),
                          days: d?.days ?? String(settings.vacation_release_days),
                          alertMonths: e.target.value,
                        }))} />
                    </div>
                    <Button disabled={!canManage || busy !== null || !vacConfigDraft ||
                      Number(vacConfigDraft.months) < 12 || Number(vacConfigDraft.months) > 24}
                      onClick={() => void saveVacationConfig()}>
                      {busy === "settings" ? "Salvando..." : "Salvar regra de férias"}
                    </Button>
                  </div>
                  {(Number(vacConfigDraft?.months ?? settings.vacation_release_months) < 12) && (
                    <p className="text-sm text-destructive">
                      12 meses é o mínimo legal do período aquisitivo. A empresa só
                      pode liberar as férias depois disso, então a regra não pode
                      ficar abaixo de 12 meses.
                    </p>
                  )}
                </div>
                <div className="space-y-2">
                  <p className="font-medium">Feriados municipais</p>
                  {hr.companyHolidays.map((h) => (
                    <div key={h.id} className="flex items-center justify-between gap-2 text-sm [&>button]:shrink-0">
                      <span className="min-w-0 break-words">{formatDateBR(h.holiday_date)} · {h.name}</span>
                      <Button size="icon" variant="ghost" disabled={busy !== null}
                        onClick={() => void deleteHoliday(h.id)} aria-label="Excluir feriado">
                        <Trash2 className="h-4 w-4 text-destructive" />
                      </Button>
                    </div>
                  ))}
                  <div className="flex flex-wrap items-end gap-2">
                    <div className="max-w-full space-y-1">
                      <Label>Data</Label>
                      <Input type="date" value={holidayDraft.holiday_date}
                        onChange={(e) => setHolidayDraft((p) => ({ ...p, holiday_date: e.target.value }))} />
                    </div>
                    <div className="max-w-full space-y-1">
                      <Label>Nome</Label>
                      <Input value={holidayDraft.name} placeholder="Ex.: Aniversário da cidade"
                        onChange={(e) => setHolidayDraft((p) => ({ ...p, name: e.target.value }))} />
                    </div>
                    <Button disabled={!canManage || busy !== null} onClick={() => void addHoliday()}>
                      {busy === "holiday" ? "Cadastrando..." : "Cadastrar feriado"}
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Feriados nacionais (incl. Sexta-feira Santa e Corpus Christi) já são calculados pelo sistema.
                  </p>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle>Tabela do Imposto de Renda (IRRF)</CardTitle>
                <CardDescription>
                  Tabela única do governo, vale para todas as empresas. Inclui dedução por dependente,
                  desconto simplificado e o redutor da Lei 15.270/2025 (isenção até R$ 5.000).
                  Anos cadastrados: {irrfYears.join(", ") || "nenhum"}.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-3">
                <div className="flex flex-wrap items-end gap-2">
                  <div className="max-w-full space-y-1">
                    <Label>Ano</Label>
                    <Input type="number" className="w-28 max-w-full" value={irrfYear ?? ""}
                      onChange={(e) => setIrrfYear(e.target.value)} placeholder={String(currentYear)} />
                  </div>
                  <Button variant="outline" disabled={busy !== null}
                    onClick={() => {
                      const year = irrfYear || String(currentYear);
                      setIrrfYear(year);
                      const existing = hr.irrfBrackets.filter((b) => b.competence_year === Number(year));
                      const source = existing.length > 0 ? existing
                        : currentIrrfBrackets(hr.irrfBrackets, Number(year));
                      setIrrfDraft(source.map((b) => ({
                        salary_from: String(b.salary_from),
                        salary_to: b.salary_to === null ? "" : String(b.salary_to),
                        rate: String(b.rate), deduction: String(b.deduction),
                      })));
                    }}>
                    Editar faixas
                  </Button>
                </div>
                {irrfDraft && (
                  <div className="space-y-2">
                    {irrfDraft.map((row, index) => (
                      <div key={index} className="flex flex-wrap items-end gap-2">
                        <div className="max-w-full space-y-1"><Label>De</Label>
                          <Input type="number" step="0.01" className="w-32 max-w-full" value={row.salary_from}
                            onChange={(e) => setIrrfDraft((d) => d!.map((r, i) => i === index ? { ...r, salary_from: e.target.value } : r))} /></div>
                        <div className="max-w-full space-y-1"><Label>Até (vazio = sem teto)</Label>
                          <Input type="number" step="0.01" className="w-36 max-w-full" value={row.salary_to}
                            onChange={(e) => setIrrfDraft((d) => d!.map((r, i) => i === index ? { ...r, salary_to: e.target.value } : r))} /></div>
                        <div className="max-w-full space-y-1"><Label>Alíquota %</Label>
                          <Input type="number" step="0.01" className="w-28 max-w-full" value={row.rate}
                            onChange={(e) => setIrrfDraft((d) => d!.map((r, i) => i === index ? { ...r, rate: e.target.value } : r))} /></div>
                        <div className="max-w-full space-y-1"><Label>Parcela a deduzir</Label>
                          <Input type="number" step="0.01" className="w-36 max-w-full" value={row.deduction}
                            onChange={(e) => setIrrfDraft((d) => d!.map((r, i) => i === index ? { ...r, deduction: e.target.value } : r))} /></div>
                      </div>
                    ))}
                    <Button disabled={!canManage || busy !== null}
                      onClick={() => setConfirm({
                        title: `Salvar tabela do IRRF de ${irrfYear}?`,
                        description: "A tabela é única e vale para todas as empresas. Confira os valores na tabela oficial da Receita Federal.",
                        action: saveIrrfYear,
                      })}>
                      {busy === "irrf" ? "Salvando..." : "Salvar tabela do IRRF"}
                    </Button>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>

        <Dialog open={decision !== null} onOpenChange={(open) => { if (!open) setDecision(null); }}>
          <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>
                {decision?.kind === "rejected"
                  ? "Recusar pré-programação de férias?"
                  : "Cancelar pré-programação de férias?"}
              </DialogTitle>
              <DialogDescription>
                {decision
                  ? `${employeeById.get(decision.vacation.employee_id)?.name ?? "Funcionário"} · ` +
                    `${formatDateBR(decision.vacation.start_date)} a ${formatDateBR(decision.vacation.end_date)}. ` +
                    "A pré-programação não gerou ausência nem holerite; o motivo fica registrado."
                  : ""}
              </DialogDescription>
            </DialogHeader>
            <div className="max-w-full space-y-1">
              <Label>Motivo</Label>
              <Input value={decision?.reason ?? ""} placeholder="Ex.: período de pico, remarcar para outro mês"
                onChange={(e) => setDecision((d) => d ? { ...d, reason: e.target.value } : d)} />
            </div>
            <DialogFooter>
              <Button variant="outline" disabled={busy !== null} onClick={() => setDecision(null)}>Voltar</Button>
              <Button disabled={busy !== null} onClick={() => void decideVacation()}>
                {busy !== null ? "Registrando..." : "Confirmar"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
          <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>{confirm?.title}</DialogTitle>
              <DialogDescription>{confirm?.description}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" disabled={busy !== null} onClick={() => setConfirm(null)}>Voltar</Button>
              <Button disabled={busy !== null} onClick={async () => {
                const action = confirm?.action;
                setConfirm(null);
                if (action) await action();
              }}>
                {busy !== null ? "Aguarde..." : "Confirmar"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
      {payslipPrinter.printElement}
    </BusinessLayout>
  );
}
