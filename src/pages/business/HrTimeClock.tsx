// Painel do gestor do ponto real (quiosque selfie + PIN).
// Rota: /:slug/admin/recursos-humanos/ponto
// Hoje, espelho com selfies, ajuste auditado, aparelhos/códigos de PIN
// e fechamento de período. Dados e regras: migrations 2270/2271. O
// gestor não define o PIN: gera um código de credencial de uso único
// e o colaborador define o próprio PIN no tablet.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  CalendarClock,
  Camera,
  Copy,
  KeyRound,
  Lock,
  MonitorSmartphone,
  Plus,
  RefreshCw,
  RotateCcw,
  Unlock,
} from "lucide-react";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { HrTabs } from "@/components/business/HrTabs";
import { TimeBankPanel } from "@/components/business/TimeBankPanel";
import { TimesheetPanel } from "@/components/business/TimesheetPanel";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { usePermissions } from "@/hooks/use-permissions";
import {
  PIN_CODE_STATE_LABEL,
  PUNCH_LABEL,
  dayStatusLabel,
  formatDateBR,
  formatMinutes,
  formatTime,
  incompleteReason,
  initials,
  isPendingDay,
  forgotBreakReturnCorrection,
  todaySaoPaulo,
  type PinCodeState,
  type PunchType,
  type SummaryStatus,
} from "@/lib/timeClock";

interface Company {
  id: string;
  name: string;
  slug: string;
  owner_email?: string | null;
}
interface Employee {
  id: string;
  name: string;
  avatar_url: string | null;
  is_active: boolean | null;
  registration_number: number | null;
}
interface Summary {
  employee_id: string;
  work_date: string;
  status: SummaryStatus;
  clock_in_at: string | null;
  break_start_at: string | null;
  break_end_at: string | null;
  clock_out_at: string | null;
  worked_minutes: number | null;
  break_minutes: number | null;
  expected_minutes: number | null;
  late_minutes: number;
  early_leave_minutes: number;
  overtime_minutes: number;
  overtime_pay_mode: "money" | "bank" | null;
  /** Motivo da pendência (2305); ausente sem a migration. */
  incomplete_reason?: string | null;
  /** Corte do "resolver" (2329); ausente sem a migration. */
  resolver_after_at?: string | null;
  is_complete: boolean;
  is_absent: boolean;
}
interface EffectivePunch {
  id: string;
  employee_id: string;
  punch_type: PunchType;
  original_punched_at: string;
  effective_punched_at: string;
  is_voided: boolean;
  last_adjustment_reason: string | null;
  work_date: string;
  selfie_path: string | null;
  source: "kiosk" | "manual";
  identity_status?: "verified" | "pending_review" | "legacy" | null;
}
interface Adjustment {
  id: string;
  employee_id: string;
  work_date: string;
  adjustment_type: "correct_time" | "add_punch" | "void_punch";
  punch_type: PunchType;
  original_punched_at: string | null;
  corrected_punched_at: string | null;
  reason: string;
  created_by: string | null;
  created_at: string;
}
interface Device {
  id: string;
  name: string;
  is_active: boolean;
  last_seen_at: string | null;
  created_at: string;
}
interface Closure {
  id: string;
  period_start: string;
  period_end: string;
  action: "close" | "reopen";
  reason: string | null;
  created_at: string;
}

const ADJUSTMENT_LABEL: Record<Adjustment["adjustment_type"], string> = {
  correct_time: "Correção de horário",
  add_punch: "Registro adicionado",
  void_punch: "Registro anulado",
};

const ADJUST_FIELD_LABEL: Record<PunchType, string> = {
  clock_in: "Entrada",
  break_start: "Saída para intervalo",
  break_end: "Volta do intervalo",
  clock_out: "Saída",
};

function monthRange() {
  const today = todaySaoPaulo();
  return { start: `${today.slice(0, 8)}01`, end: today };
}

function addDaysISO(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export default function HrTimeClock() {
  const { slug } = useParams<{ slug: string }>();
  const { toast } = useToast();
  const [company, setCompany] = useState<Company | null>(null);
  const [currentUser, setCurrentUser] = useState<{ id: string; email?: string } | null>(null);
  const [userRole, setUserRole] = useState("employee");
  const [loading, setLoading] = useState(true);
  const [migrationMissing, setMigrationMissing] = useState(false);
  // Intervalo programado da empresa (min): corte do "resolver" das
  // 2 batidas = saída pro intervalo + intervalo + 1h (Luis, 24/12).
  const [breakDurationMinutes, setBreakDurationMinutes] = useState<number | null>(null);
  const [absenceEnabled, setAbsenceEnabled] = useState(true);
  const [absenceOffsets, setAbsenceOffsets] = useState<number[]>([0, 15, 30]);
  const [absenceClientNotice, setAbsenceClientNotice] = useState(true);
  const saveAbsence = async (enabled: boolean, offsets: number[], clientNotice: boolean) => {
    setAbsenceEnabled(enabled); setAbsenceOffsets(offsets); setAbsenceClientNotice(clientNotice);
    if (!company) return;
    const { error } = await supabase.rpc("hr_absence_alert_settings_save", {
      p_company: company.id, p_enabled: enabled, p_offsets: offsets, p_client_notice: clientNotice,
    });
    if (error) toast({ title: "Erro ao salvar alerta de ausência", description: error.message, variant: "destructive" });
  };
  const dayCtx = { breakDurationMinutes };

  const [employees, setEmployees] = useState<Employee[]>([]);
  const [summaries, setSummaries] = useState<Summary[]>([]);
  const [punches, setPunches] = useState<EffectivePunch[]>([]);
  const [adjustments, setAdjustments] = useState<Adjustment[]>([]);
  const [adjustmentAuthors, setAdjustmentAuthors] = useState<Record<string, string>>({});
  const [devices, setDevices] = useState<Device[]>([]);
  const [closures, setClosures] = useState<Closure[]>([]);
  const [pinStatus, setPinStatus] = useState<
    Record<
      string,
      {
        has_pin: boolean;
        locked_until: string | null;
        code_state: PinCodeState | null;
        code_expires_at: string | null;
      }
    >
  >({});
  const [selfieUrls, setSelfieUrls] = useState<Record<string, string>>({});

  const initial = monthRange();
  // Padrao da aba do dia: hoje. Ao ampliar inicio/fim, a aba lista
  // todos os dias/registros do periodo (Luis, 28/12).
  const [periodStart, setPeriodStart] = useState(todaySaoPaulo());
  const [periodEnd, setPeriodEnd] = useState(todaySaoPaulo());
  const [employeeFilter, setEmployeeFilter] = useState("all");
  const [refreshing, setRefreshing] = useState(false);

  const [deviceName, setDeviceName] = useState("");
  // Token recém-gerado, rotulado com aparelho/empresa para não colar
  // no tablet errado; rotated avisa que o anterior morreu.
  const [newToken, setNewToken] = useState<{
    token: string;
    deviceName: string;
    companyName: string;
    rotated: boolean;
  } | null>(null);
  const [newPinCode, setNewPinCode] = useState<{
    employeeName: string;
    code: string;
    expiresAt: string;
  } | null>(null);

  const [adjustOpen, setAdjustOpen] = useState(false);
  const [adjustEmployeeId, setAdjustEmployeeId] = useState("");
  const [adjustDate, setAdjustDate] = useState(todaySaoPaulo());
  // Quatro campos separados (Luis, 28/12): registro real já vem
  // preenchido; faltante fica livre p/ preencher. Salvar grava só o
  // que mudou (adicionar/corrigir/anular), com motivo e histórico.
  type AdjustField = {
    time: string;
    date: string;
    originalAt: string | null;
    voided: boolean;
    source: string | null;
  };
  const emptyAdjustFields = (date: string): Record<PunchType, AdjustField> => ({
    clock_in: { time: "", date, originalAt: null, voided: false, source: null },
    break_start: { time: "", date, originalAt: null, voided: false, source: null },
    break_end: { time: "", date, originalAt: null, voided: false, source: null },
    clock_out: { time: "", date, originalAt: null, voided: false, source: null },
  });
  const [adjustFields, setAdjustFields] = useState<Record<PunchType, AdjustField>>(
    () => emptyAdjustFields(todaySaoPaulo()),
  );
  const [adjustDayLoading, setAdjustDayLoading] = useState(false);
  const [adjustHistory, setAdjustHistory] = useState<Adjustment[]>([]);
  // Horário programado na escala por campo, só sugestão: nunca
  // preenche nem registra sozinho; o gestor confirma com motivo.
  const [adjustSuggestions, setAdjustSuggestions] = useState<
    Partial<Record<PunchType, { time: string; date: string }>>
  >({});
  const [adjustReason, setAdjustReason] = useState("");
  const [adjustSubmitting, setAdjustSubmitting] = useState(false);
  const [timesheetRefresh, setTimesheetRefresh] = useState(0);
  // Trava os demais botões de ação do painel enquanto um envio está em
  // andamento, para clique repetido não duplicar aparelho, token, código
  // de PIN nem fechamento (mesmo problema corrigido no ajuste).
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [closeStart, setCloseStart] = useState(initial.start);
  const [closeEnd, setCloseEnd] = useState(initial.end);
  const [closeReason, setCloseReason] = useState("");

  const {
    hasPermission,
    loading: permissionLoading,
    userRole: permissionRole,
  } = usePermissions(company?.id, currentUser as never);
  const isAdministrator =
    userRole === "owner" ||
    userRole === "admin" ||
    permissionRole === "owner" ||
    permissionRole === "admin";
  const canView =
    isAdministrator || hasPermission("hr.view") || hasPermission("hr.manage_attendance");
  const canManage =
    isAdministrator ||
    hasPermission("hr.manage_attendance") ||
    hasPermission("hr.manage_employees");

  const loadData = useCallback(async () => {
    if (!slug) return;
    setLoading(true);
    try {
      const [{ data: companyData, error: companyError }, { data: authData }] = await Promise.all([
        supabase.from("companies").select("id,name,slug,owner_email").eq("slug", slug).single(),
        supabase.auth.getUser(),
      ]);
      if (companyError) throw companyError;
      if (!companyData || !authData.user) return;
      setCompany(companyData as Company);
      setCurrentUser(authData.user);
      const { data: employee } = await supabase
        .from("employees")
        .select("id,role")
        .eq("company_id", companyData.id)
        .eq("user_id", authData.user.id)
        .maybeSingle();
      const isOwner =
        String(companyData.owner_email ?? "")
          .trim()
          .toLowerCase() ===
        String(authData.user.email ?? "")
          .trim()
          .toLowerCase();
      setUserRole(isOwner ? "owner" : employee?.role || "employee");

      const { data: fixed } = await supabase
        .from("employees")
        .select("id,name,avatar_url,is_active,registration_number")
        .eq("company_id", companyData.id)
        .eq("employee_type", "fixo")
        .order("name");
      setEmployees((fixed ?? []) as Employee[]);
    } catch (error) {
      console.error("Erro ao carregar o ponto:", error);
    } finally {
      setLoading(false);
    }
  }, [slug]);

  const rangeStart = periodStart <= periodEnd ? periodStart : periodEnd;
  const rangeEnd = periodStart <= periodEnd ? periodEnd : periodStart;
  const loadTimeClock = useCallback(async () => {
    if (!company) return;
    const [summariesRes, punchesRes, adjustmentsRes, devicesRes, closuresRes, pinsRes, journeyRes, identityRes] =
      await Promise.all([
        supabase
          .from("hr_time_clock_daily_summaries")
          .select("*")
          .eq("company_id", company.id)
          .gte("work_date", rangeStart)
          .lte("work_date", rangeEnd)
          .order("work_date", { ascending: false })
          .limit(5000),
        supabase
          .from("hr_time_clock_effective_punches")
          .select("*")
          .eq("company_id", company.id)
          .gte("work_date", rangeStart)
          .lte("work_date", rangeEnd)
          .order("effective_punched_at", { ascending: true })
          .limit(10000),
        supabase
          .from("hr_time_clock_adjustments")
          .select("*")
          .eq("company_id", company.id)
          .gte("work_date", rangeStart)
          .lte("work_date", rangeEnd)
          .order("created_at", { ascending: false }),
        supabase
          .from("hr_time_clock_devices")
          .select("id,name,is_active,last_seen_at,created_at")
          .eq("company_id", company.id)
          .order("created_at"),
        supabase
          .from("hr_time_clock_period_closures")
          .select("*")
          .eq("company_id", company.id)
          .order("created_at", { ascending: false })
          .limit(20),
        supabase.rpc("hr_time_clock_pin_status", { p_company_id: company.id }),
        supabase
          .from("company_work_journey_settings")
          .select("break_duration_minutes,default_break_start,default_break_end,absence_alert_enabled,absence_alert_offsets,absence_client_notice")
          .eq("company_id", company.id)
          .maybeSingle(),
        supabase
          .from("hr_time_clock_punches")
          .select("id,identity_status")
          .eq("company_id", company.id)
          .gte("work_date", rangeStart)
          .lte("work_date", rangeEnd),
      ]);

    if (summariesRes.error || devicesRes.error) {
      setMigrationMissing(true);
      return;
    }
    setMigrationMissing(false);
    const journey = (journeyRes.data || null) as {
      break_duration_minutes?: number | null;
      absence_alert_enabled?: boolean | null;
      absence_alert_offsets?: number[] | null;
      absence_client_notice?: boolean | null;
      default_break_start?: string | null;
      default_break_end?: string | null;
    } | null;
    if (journey?.break_duration_minutes != null) {
      setBreakDurationMinutes(Number(journey.break_duration_minutes));
    } else if (journey?.default_break_start && journey?.default_break_end) {
      const toMin = (v: string) => {
        const [h, m] = v.split(":").map(Number);
        return (h || 0) * 60 + (m || 0);
      };
      const span = toMin(journey.default_break_end) - toMin(journey.default_break_start);
      setBreakDurationMinutes(span > 0 ? span : span + 1440);
    }
    if (journey) {
      setAbsenceEnabled(journey.absence_alert_enabled !== false);
      if (Array.isArray(journey.absence_alert_offsets) && journey.absence_alert_offsets.length)
        setAbsenceOffsets(journey.absence_alert_offsets);
      setAbsenceClientNotice(journey.absence_client_notice !== false);
    }
    setSummaries((summariesRes.data ?? []) as Summary[]);
    const identityById = new Map(
      ((identityRes.data ?? []) as { id: string; identity_status: EffectivePunch["identity_status"] }[])
        .map((row) => [row.id, row.identity_status]),
    );
    setPunches(
      ((punchesRes.data ?? []) as EffectivePunch[]).map((punch) => ({
        ...punch,
        identity_status: identityById.get(punch.id) ?? punch.identity_status ?? "legacy",
      })),
    );
    const adjustmentRows = (adjustmentsRes.data ?? []) as Adjustment[];
    setAdjustments(adjustmentRows);
    // Responsável de cada ajuste (auditoria): nome de quem registrou.
    const authorIds = Array.from(
      new Set(adjustmentRows.map((a) => a.created_by).filter(Boolean)),
    ) as string[];
    if (authorIds.length > 0) {
      const { data: authors } = await supabase
        .from("employees")
        .select("id,name,user_id")
        .eq("company_id", company.id)
        .in("user_id", authorIds);
      const map: Record<string, string> = {};
      for (const a of (authors ?? []) as Array<{ name: string; user_id: string }>) {
        map[a.user_id] = a.name;
      }
      setAdjustmentAuthors(map);
    }
    setDevices((devicesRes.data ?? []) as Device[]);
    setClosures((closuresRes.data ?? []) as Closure[]);
    const pins: Record<
      string,
      {
        has_pin: boolean;
        locked_until: string | null;
        code_state: PinCodeState | null;
        code_expires_at: string | null;
      }
    > = {};
    for (const row of (pinsRes.data ?? []) as Array<{
      employee_id: string;
      has_pin: boolean;
      locked_until: string | null;
      code_state?: PinCodeState | null;
      code_expires_at?: string | null;
    }>) {
      pins[row.employee_id] = {
        has_pin: row.has_pin,
        locked_until: row.locked_until,
        code_state: row.code_state ?? null,
        code_expires_at: row.code_expires_at ?? null,
      };
    }
    setPinStatus(pins);
  }, [company, rangeStart, rangeEnd]);

  useEffect(() => {
    void loadData();
  }, [loadData]);
  useEffect(() => {
    if (company && canView) void loadTimeClock();
  }, [company, canView, loadTimeClock]);

  // URLs assinadas das selfies (bucket privado; só gestor lê).
  useEffect(() => {
    if (!canManage) return;
    const missing = punches.filter((p) => p.selfie_path && !selfieUrls[p.id]);
    if (missing.length === 0) return;
    void (async () => {
      const entries: Record<string, string> = {};
      for (const punch of missing.slice(0, 60)) {
        const { data } = await supabase.storage
          .from("time-clock-selfies")
          .createSignedUrl(punch.selfie_path as string, 3600);
        if (data?.signedUrl) entries[punch.id] = data.signedUrl;
      }
      if (Object.keys(entries).length > 0) {
        setSelfieUrls((current) => ({ ...current, ...entries }));
      }
    })();
  }, [punches, canManage, selfieUrls]);

  const reviewIdentity = async (punchId: string) => {
    const { data, error } = await supabase.rpc("hr_time_clock_review_identity", {
      p_punch_id: punchId,
    });
    if (error || !data?.ok) {
      toast({ title: "Não foi possível confirmar", description: error?.message ?? "Tente de novo.", variant: "destructive" });
      return;
    }
    setPunches((current) =>
      current.map((punch) => (punch.id === punchId ? { ...punch, identity_status: "verified" } : punch)),
    );
    toast({ title: "Identidade confirmada", description: "Registro conferido com a foto de admissão." });
  };

  const employeeName = useCallback(
    (id: string) => employees.find((e) => e.id === id)?.name ?? "Colaborador",
    [employees],
  );

  const today = todaySaoPaulo();
  // A aba segue o filtro inteiro: um dia so mostra aquele dia (com
  // quem nao tem registro); periodo maior lista um registro por
  // colaborador/dia dentro de inicio-fim, respeitando o colaborador.
  const isSingleDay = rangeStart === rangeEnd;
  const isToday = isSingleDay && rangeStart === today;
  const tabLabel = isToday ? "Hoje" : isSingleDay ? "Dia selecionado" : "Período selecionado";
  const periodLabel = isSingleDay
    ? formatDateBR(rangeStart)
    : `${formatDateBR(rangeStart)} a ${formatDateBR(rangeEnd)}`;
  const filteredSummaries = useMemo(
    () => summaries.filter((s) => employeeFilter === "all" || s.employee_id === employeeFilter),
    [summaries, employeeFilter],
  );
  const filteredPunches = useMemo(
    () => punches.filter((p) => employeeFilter === "all" || p.employee_id === employeeFilter),
    [punches, employeeFilter],
  );
  const totals = useMemo(() => {
    // Dia pendente (batida esquecida) fora de atraso/extra: nada
    // desconta, debita ou paga até a tratativa resolver.
    const resolved = filteredSummaries.filter((s) => !isPendingDay(s, dayCtx));
    const sum = (fn: (s: Summary) => number) =>
      resolved.reduce((acc, s) => acc + fn(s), 0);
    return {
      worked: sum((s) => s.worked_minutes ?? 0),
      overtimeMoney: sum((s) => (s.overtime_pay_mode === "money" ? s.overtime_minutes : 0)),
      overtimeBank: sum((s) => (s.overtime_pay_mode === "bank" ? s.overtime_minutes : 0)),
      late: sum((s) => s.late_minutes),
      absences: filteredSummaries.filter((s) => s.is_absent).length,
      incomplete: filteredSummaries.filter((s) => isPendingDay(s, dayCtx)).length,
    };
  }, [filteredSummaries, breakDurationMinutes]);

  const periodIsClosed = useMemo(() => {
    const covering = closures.filter(
      (c) => closeStart >= c.period_start && closeEnd <= c.period_end,
    );
    return covering.length > 0 && covering[0].action === "close";
  }, [closures, closeStart, closeEnd]);

  const refreshSummaries = async () => {
    if (!company) return;
    setRefreshing(true);
    const { error } = await supabase.rpc("hr_time_clock_refresh_summaries", {
      p_company_id: company.id,
      p_start: periodStart,
      p_end: periodEnd,
    });
    setRefreshing(false);
    if (error) {
      toast({
        title: "Não foi possível recalcular",
        description: error.message,
        variant: "destructive",
      });
      return;
    }
    toast({ title: "Resumo recalculado" });
    void loadTimeClock();
  };

  // Copiar só anuncia sucesso depois que a área de transferência
  // confirma; se o navegador bloquear, avisa para copiar na mão.
  const copyText = async (text: string, busyKey: string, successTitle: string) => {
    if (busyAction) return;
    setBusyAction(busyKey);
    try {
      await navigator.clipboard.writeText(text);
      toast({ title: successTitle });
    } catch {
      toast({
        title: "Não foi possível copiar automaticamente",
        description: "Selecione o texto na tela e copie manualmente.",
        variant: "destructive",
      });
    } finally {
      setBusyAction(null);
    }
  };

  const createDevice = async () => {
    if (!company || !deviceName.trim() || busyAction) return;
    setBusyAction("create-device");
    try {
      const { data, error } = await supabase.rpc("hr_time_clock_create_device", {
        p_company_id: company.id,
        p_name: deviceName.trim(),
      });
      if (error) {
        toast({
          title: "Não foi possível criar o aparelho",
          description: error.message,
          variant: "destructive",
        });
        return;
      }
      setNewToken({
        token: (data as { device_token: string }).device_token,
        deviceName: deviceName.trim(),
        companyName: company.name,
        rotated: false,
      });
      setDeviceName("");
      void loadTimeClock();
    } finally {
      setBusyAction(null);
    }
  };

  const rotateDevice = async (device: Device) => {
    if (busyAction || !company) return;
    const confirmed = window.confirm(
      `Gerar um novo token para o aparelho “${device.name}” (${company.name})?\n\n` +
        "O token atual para de funcionar imediatamente: o aparelho ficará bloqueado " +
        "até alguém colar o token novo nele, em “Trocar token do aparelho”.",
    );
    if (!confirmed) return;
    setBusyAction(`rotate-${device.id}`);
    try {
      const { data, error } = await supabase.rpc("hr_time_clock_rotate_device", {
        p_device_id: device.id,
      });
      if (error) {
        toast({
          title: "Não foi possível gerar novo token",
          description: error.message,
          variant: "destructive",
        });
        return;
      }
      setNewToken({
        token: (data as { device_token: string }).device_token,
        deviceName: device.name,
        companyName: company.name,
        rotated: true,
      });
      void loadTimeClock();
    } finally {
      setBusyAction(null);
    }
  };

  const toggleDevice = async (device: Device, active: boolean) => {
    if (busyAction) return;
    setBusyAction(`toggle-${device.id}`);
    try {
      const { error } = await supabase
        .from("hr_time_clock_devices")
        .update({ is_active: active, updated_at: new Date().toISOString() })
        .eq("id", device.id);
      if (error) {
        toast({
          title: "Não foi possível atualizar o aparelho",
          description: error.message,
          variant: "destructive",
        });
        return;
      }
      void loadTimeClock();
    } finally {
      setBusyAction(null);
    }
  };

  // O gestor gera o código de credencial (uso único, 7 dias, mostrado
  // uma vez) e entrega ao colaborador, que define o próprio PIN no
  // tablet. Gerar um novo invalida o anterior ainda não usado.
  const generatePinCode = async (employee: Employee) => {
    if (pinStatus[employee.id]?.code_state === "pending") {
      const confirmed = window.confirm(
        `${employee.name} já tem um código aguardando uso. Gerar um novo invalida o anterior. Continuar?`,
      );
      if (!confirmed) return;
    }
    if (busyAction) return;
    setBusyAction(`pin-code-${employee.id}`);
    try {
      const { data, error } = await supabase.rpc("hr_time_clock_generate_pin_code", {
        p_employee_id: employee.id,
      });
      if (error) {
        toast({
          title: "Não foi possível gerar o código",
          description: error.message,
          variant: "destructive",
        });
        return;
      }
      const generated = data as { code: string; expires_at: string };
      setNewPinCode({
        employeeName: employee.name,
        code: generated.code,
        expiresAt: generated.expires_at,
      });
      void loadTimeClock();
    } finally {
      setBusyAction(null);
    }
  };

  // Carrega o dia real (batidas efetivas + histórico + sugestões da
  // escala) ao abrir e ao trocar colaborador/data, independente do
  // filtro da lista.
  useEffect(() => {
    if (!adjustOpen || !company || !adjustEmployeeId || !adjustDate) return;
    let cancelled = false;
    setAdjustDayLoading(true);
    void (async () => {
      const [punchesRes, historyRes, entryRes] = await Promise.all([
        supabase
          .from("hr_time_clock_effective_punches")
          .select("*")
          .eq("company_id", company.id)
          .eq("employee_id", adjustEmployeeId)
          .eq("work_date", adjustDate)
          .order("effective_punched_at", { ascending: true }),
        supabase
          .from("hr_time_clock_adjustments")
          .select("*")
          .eq("company_id", company.id)
          .eq("employee_id", adjustEmployeeId)
          .eq("work_date", adjustDate)
          .order("created_at", { ascending: false }),
        supabase
          .from("schedule_entries")
          .select("*")
          .eq("employee_id", adjustEmployeeId)
          .eq("entry_date", adjustDate)
          .eq("entry_type", "T"),
      ]);
      if (cancelled) return;
      const fields = emptyAdjustFields(adjustDate);
      for (const punch of (punchesRes.data ?? []) as EffectivePunch[]) {
        if (punch.is_voided) continue;
        const at = new Date(punch.effective_punched_at);
        fields[punch.punch_type] = {
          time: at.toLocaleTimeString("pt-BR", {
            hour: "2-digit", minute: "2-digit", hour12: false,
            timeZone: "America/Sao_Paulo",
          }),
          date: at.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }),
          originalAt: punch.effective_punched_at,
          voided: false,
          source: punch.source,
        };
      }
      setAdjustFields(fields);
      setAdjustHistory((historyRes.data ?? []) as Adjustment[]);
      // Sugestões pelo programado da escala aprovada (só exibição).
      const rows = (entryRes.data ?? []) as Array<Record<string, unknown>>;
      let entry = rows[0] ?? null;
      if (rows.length > 1) {
        const { data: schedules } = await supabase
          .from("schedules")
          .select("id,status")
          .in("id", rows.map((r) => String(r.schedule_id)))
          .in("status", ["approved", "partially_approved"]);
        const approved = new Set((schedules ?? []).map((r: { id: string }) => r.id));
        entry = rows.find((r) => approved.has(String(r.schedule_id))) ?? entry;
      }
      if (cancelled) return;
      if (!entry) {
        setAdjustSuggestions({});
      } else {
        const parts = Array.isArray(entry.break_parts)
          ? (entry.break_parts as Array<{ start?: string; end?: string }>)
          : [];
        const hhmm = (v: unknown) => {
          const m = /^(\d{1,2}):(\d{2})/.exec(String(v ?? ""));
          return m ? `${m[1].padStart(2, "0")}:${m[2]}` : null;
        };
        const start = hhmm(entry.start_time);
        const byType: Record<PunchType, string | null> = {
          clock_in: start,
          break_start: hhmm(parts[0]?.start) ?? hhmm(entry.break_start),
          break_end: hhmm(parts[parts.length - 1]?.end) ?? hhmm(entry.break_end),
          clock_out: hhmm(entry.end_time),
        };
        const suggestions: Partial<Record<PunchType, { time: string; date: string }>> = {};
        (Object.keys(byType) as PunchType[]).forEach((type) => {
          const time = byType[type];
          if (!time) return;
          const nextDay = start !== null && type !== "clock_in" && time < start;
          suggestions[type] = {
            time,
            date: nextDay ? addDaysISO(adjustDate, 1) : adjustDate,
          };
        });
        setAdjustSuggestions(suggestions);
      }
      setAdjustDayLoading(false);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adjustOpen, company, adjustEmployeeId, adjustDate]);

  // Ajuste vale para qualquer dia: completo, pendente, folga ou sem
  // registro (ex.: bateu ponto na folga). Motivo obrigatório e
  // histórico auditado no modal/RPC, mesmo com os 4 registros.
  const openAdjustmentFor = (day: Pick<Summary, "employee_id" | "work_date">) => {
    setAdjustEmployeeId(day.employee_id);
    setAdjustDate(day.work_date);
    setAdjustReason("");
    setAdjustOpen(true);
  };

  const adjustChanges = (Object.keys(adjustFields) as PunchType[]).flatMap((type) => {
    const field = adjustFields[type];
    if (field.originalAt && field.voided) {
      return [{ type, adjustment: "void_punch" as const, corrected: null }];
    }
    if (!field.time) return [];
    const corrected = new Date(
      `${field.date || adjustDate}T${field.time}:00-03:00`,
    ).toISOString();
    if (!field.originalAt) {
      return [{ type, adjustment: "add_punch" as const, corrected }];
    }
    // Compara no minuto: o campo não carrega segundos do original.
    if (corrected.slice(0, 16) !== new Date(field.originalAt).toISOString().slice(0, 16)) {
      return [{ type, adjustment: "correct_time" as const, corrected }];
    }
    return [];
  });

  const submitAdjustment = async () => {
    if (!company || !adjustEmployeeId || adjustSubmitting || adjustChanges.length === 0) return;
    setAdjustSubmitting(true);
    try {
      for (const change of adjustChanges) {
        const { error } = await supabase.rpc("hr_time_clock_adjust_punch", {
          p_company_id: company.id,
          p_employee_id: adjustEmployeeId,
          p_work_date: adjustDate,
          p_adjustment_type: change.adjustment,
          p_punch_type: change.type,
          p_corrected_punched_at: change.corrected,
          p_reason: adjustReason,
        });
        if (error) {
          toast({
            title: `Não foi possível ajustar ${ADJUST_FIELD_LABEL[change.type]}`,
            description: error.message,
            variant: "destructive",
          });
          void loadTimeClock();
          return;
        }
      }
      toast({ title: "Ajuste registrado com auditoria" });
      setTimesheetRefresh((v) => v + 1);
      setAdjustOpen(false);
      setAdjustReason("");
      void loadTimeClock();
    } finally {
      setAdjustSubmitting(false);
    }
  };

  const closePeriod = async () => {
    if (!company || busyAction) return;
    setBusyAction("close-period");
    try {
      const { data, error } = await supabase.rpc("hr_time_clock_close_period", {
        p_company_id: company.id,
        p_start: closeStart,
        p_end: closeEnd,
        p_reason: closeReason || null,
      });
      if (error) {
        toast({
          title: "Não foi possível fechar",
          description: error.message,
          variant: "destructive",
        });
        return;
      }
      const incomplete = (data as { incomplete_days?: number })?.incomplete_days ?? 0;
      toast({
        title: "Período fechado",
        description:
          incomplete > 0
            ? `Atenção: ${incomplete} dia(s) incompleto(s) no período — eles não geram horas até serem resolvidos.`
            : "Registros do período travados para ajuste.",
      });
      setCloseReason("");
      void loadTimeClock();
    } finally {
      setBusyAction(null);
    }
  };

  const reopenPeriod = async () => {
    if (!company || busyAction) return;
    setBusyAction("reopen-period");
    try {
      const { error } = await supabase.rpc("hr_time_clock_reopen_period", {
        p_company_id: company.id,
        p_start: closeStart,
        p_end: closeEnd,
        p_reason: closeReason,
      });
      if (error) {
        toast({
          title: "Não foi possível reabrir",
          description: error.message,
          variant: "destructive",
        });
        return;
      }
      toast({ title: "Período reaberto (registrado no histórico)" });
      setCloseReason("");
      void loadTimeClock();
    } finally {
      setBusyAction(null);
    }
  };

  if (loading || permissionLoading) {
    return (
      <BusinessLayout
        companySlug={slug || ""}
        companyName="Carregando..."
        companyId=""
        userRole="loading"
      >
        <div className="flex min-h-[60vh] items-center justify-center">
          <div className="h-8 w-8 animate-spin rounded-full border-b-2 border-primary" />
        </div>
      </BusinessLayout>
    );
  }

  if (!company || !currentUser || !canView) {
    return (
      <BusinessLayout
        companySlug={slug || ""}
        companyName={company?.name || "Acesso Negado"}
        companyId={company?.id || ""}
        userRole={isAdministrator ? "owner" : userRole}
        currentUser={currentUser as never}
      >
        <div className="flex min-h-[60vh] items-center justify-center p-6">
          <Card className="w-full max-w-md">
            <CardHeader className="px-4 sm:px-6">
              <CardTitle>Acesso Negado</CardTitle>
              <CardDescription>Você não possui permissão para visualizar o ponto.</CardDescription>
            </CardHeader>
          </Card>
        </div>
      </BusinessLayout>
    );
  }

  const kioskUrl = `${window.location.origin}/${company.slug}/ponto`;

  return (
    <BusinessLayout
      companySlug={company.slug}
      companyName={company.name}
      companyId={company.id}
      userRole={isAdministrator ? "owner" : userRole}
      currentUser={currentUser as never}
    >
      <div className="w-full min-w-0 max-w-full space-y-6 overflow-x-clip p-4 sm:p-6 lg:px-10">
        <HrTabs companySlug={company.slug} companyId={company.id} currentUser={currentUser} isAdministrator={isAdministrator} />
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div>
            <h1 className="text-2xl font-bold text-gradient sm:text-3xl">Ponto</h1>
            <p className="mt-1 text-muted-foreground">
              Quiosque selfie + PIN, espelho com auditoria e resumo ligado à folha.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline">
              <Link to={`/${company.slug}/ponto`} target="_blank" rel="noreferrer">
                <MonitorSmartphone className="mr-2 h-4 w-4" /> Abrir quiosque
              </Link>
            </Button>
            {canManage && (
              <>
                <Button
                  variant="outline"
                  onClick={() => void refreshSummaries()}
                  disabled={refreshing}
                >
                  <RefreshCw className={`mr-2 h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
                  Recalcular resumo
                </Button>
                <Button variant="neon" onClick={() => setAdjustOpen(true)}>
                  <Plus className="mr-2 h-4 w-4" /> Ajustar ponto
                </Button>
              </>
            )}
          </div>
        </div>

        {migrationMissing && (
          <Card className="border-amber-500/50">
            <CardHeader className="px-4 sm:px-6">
              <CardTitle>Migration 2270 ainda não aplicada</CardTitle>
              <CardDescription>
                Aplique a migration do ponto no Supabase para ativar aparelhos, registros e resumo.
                A tela já está pronta.
              </CardDescription>
            </CardHeader>
          </Card>
        )}

        <div className="grid w-full min-w-0 max-w-full grid-cols-2 items-end gap-3 sm:flex sm:flex-wrap">
          <div className="min-w-0 space-y-1 sm:w-40 sm:flex-none">
            <Label className="text-xs text-muted-foreground">Início</Label>
            <Input
              className="w-full min-w-0 max-w-full"
              type="date"
              value={periodStart}
              onChange={(e) => {
                setPeriodStart(e.target.value);
                if (e.target.value && periodEnd && e.target.value > periodEnd) setPeriodEnd(e.target.value);
              }}
            />
          </div>
          <div className="min-w-0 space-y-1 sm:w-40 sm:flex-none">
            <Label className="text-xs text-muted-foreground">Fim</Label>
            <Input
              className="w-full min-w-0 max-w-full"
              type="date"
              value={periodEnd}
              onChange={(e) => {
                setPeriodEnd(e.target.value);
                if (e.target.value && periodStart && e.target.value < periodStart) setPeriodStart(e.target.value);
              }}
            />
          </div>
          <div className="col-span-2 min-w-0 max-w-full space-y-1 sm:col-span-1 sm:w-56">
            <Label className="text-xs text-muted-foreground">Colaborador</Label>
            <Select value={employeeFilter} onValueChange={setEmployeeFilter}>
              <SelectTrigger className="w-full min-w-0 max-w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos</SelectItem>
                {employees.map((employee) => (
                  <SelectItem key={employee.id} value={employee.id}>
                    {employee.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {canManage && (
          <Card className="mb-4">
            <CardHeader className="px-4 sm:px-6">
              <CardTitle>Alerta de ausência</CardTitle>
              <CardDescription>
                Profissional escalado que não bateu o ponto de entrada: o gestor é
                avisado no sino e os agendamentos de hoje aparecem em risco para
                realocar, remarcar ou cancelar. Nada é cancelado automaticamente.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-x-6 gap-y-3 px-4 sm:px-6">
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={absenceEnabled}
                  onChange={(e) => saveAbsence(e.target.checked, absenceOffsets, absenceClientNotice)} />
                Ativar alerta
              </label>
              {[0, 15, 30].map((off) => (
                <label key={off} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" disabled={!absenceEnabled} checked={absenceOffsets.includes(off)}
                    onChange={(e) => saveAbsence(absenceEnabled,
                      e.target.checked ? [...absenceOffsets, off].sort((a, b) => a - b)
                        : absenceOffsets.filter((x) => x !== off), absenceClientNotice)} />
                  Avisar {off === 0 ? "na hora da entrada" : `${off} min depois`}
                </label>
              ))}
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" disabled={!absenceEnabled} checked={absenceClientNotice}
                  onChange={(e) => saveAbsence(absenceEnabled, absenceOffsets, e.target.checked)} />
                Avisar cliente próximo no último marco
              </label>
            </CardContent>
          </Card>
        )}

        <Tabs defaultValue="today" className="min-w-0 max-w-full">
          <TabsList className="flex h-auto max-w-full flex-wrap justify-start">
            <TabsTrigger value="today">{tabLabel}</TabsTrigger>
            <TabsTrigger value="mirror">Espelho e resumo</TabsTrigger>
            <TabsTrigger value="devices">Aparelhos e PINs</TabsTrigger>
            <TabsTrigger value="closing">Fechamento</TabsTrigger>
            <TabsTrigger value="timesheet">Folha de ponto</TabsTrigger>
            <TabsTrigger value="time-bank">Banco de horas</TabsTrigger>
          </TabsList>

          <TabsContent value="today">
            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle>{tabLabel} ({periodLabel})</CardTitle>
                <CardDescription>
                  Quem entrou, quem está em intervalo, quem já saiu e quem faltou ou atrasou.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6">
                <Table>
                  <TableHeader>
                    <TableRow>
                      {!isSingleDay && <TableHead>Data</TableHead>}
                      <TableHead>Colaborador</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Entrada</TableHead>
                      <TableHead>Intervalo</TableHead>
                      <TableHead>Saída</TableHead>
                      <TableHead>Trabalhado</TableHead>
                      <TableHead>Atraso</TableHead>
                      <TableHead>Hora extra</TableHead>
                      {canManage && <TableHead>Ação</TableHead>}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(isSingleDay
                      ? employees
                          .filter((e) => employeeFilter === "all" || e.id === employeeFilter)
                          .map((employee) => ({
                            employee,
                            summary: summaries.find(
                              (s) => s.employee_id === employee.id && s.work_date === rangeStart,
                            ),
                          }))
                      : filteredSummaries
                          .slice()
                          .sort((a, b) => b.work_date.localeCompare(a.work_date))
                          .map((summary) => ({
                            employee: employees.find((e) => e.id === summary.employee_id) ?? {
                              id: summary.employee_id,
                              name: employeeName(summary.employee_id),
                              avatar_url: null,
                            },
                            summary,
                          }))
                    ).map(({ employee, summary }) => {
                        return (
                          <TableRow key={`${employee.id}-${summary?.work_date ?? rangeStart}`}>
                            {!isSingleDay && (
                              <TableCell className="whitespace-nowrap">
                                {summary ? formatDateBR(summary.work_date) : "—"}
                              </TableCell>
                            )}
                            <TableCell>
                              <div className="flex items-center gap-2">
                                <Avatar className="h-8 w-8 shrink-0">
                                  {employee.avatar_url && (
                                    <AvatarImage src={employee.avatar_url} alt="" />
                                  )}
                                  <AvatarFallback>{initials(employee.name)}</AvatarFallback>
                                </Avatar>
                                <span className="min-w-0 break-words font-medium">{employee.name}</span>
                              </div>
                            </TableCell>
                            <TableCell>
                              <Badge
                                variant={
                                  summary && isPendingDay(summary, dayCtx) ? "destructive" : "outline"
                                }
                              >
                                {summary ? dayStatusLabel(summary, dayCtx) : "Sem registro"}
                              </Badge>
                              {summary && incompleteReason(summary, dayCtx) && (
                                <span className="mt-1 block text-xs text-destructive">
                                  Pendente: {incompleteReason(summary, dayCtx)}
                                  {canManage && (
                                    <Button
                                      variant="link"
                                      className="h-auto p-0 pl-2 text-xs"
                                      onClick={() => openAdjustmentFor(summary)}
                                    >
                                      Resolver
                                    </Button>
                                  )}
                                </span>
                              )}
                            </TableCell>
                            <TableCell>{formatTime(summary?.clock_in_at)}</TableCell>
                            <TableCell>
                              {formatTime(summary?.break_start_at)} –{" "}
                              {formatTime(summary?.break_end_at)}
                            </TableCell>
                            <TableCell>{formatTime(summary?.clock_out_at)}</TableCell>
                            <TableCell>{formatMinutes(summary?.worked_minutes)}</TableCell>
                            <TableCell>
                              {summary && isPendingDay(summary, dayCtx)
                                ? "—"
                                : formatMinutes(summary?.late_minutes ?? 0)}
                            </TableCell>
                            <TableCell>
                              {summary && !isPendingDay(summary, dayCtx) && summary.overtime_minutes > 0
                                ? `${formatMinutes(summary.overtime_minutes)} (${summary.overtime_pay_mode === "bank" ? "banco" : "dinheiro"})`
                                : "—"}
                            </TableCell>
                            {canManage && (
                              <TableCell>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() =>
                                    openAdjustmentFor(
                                      summary ?? { employee_id: employee.id, work_date: rangeStart },
                                    )
                                  }
                                >
                                  Ajustar
                                </Button>
                              </TableCell>
                            )}
                          </TableRow>
                        );
                      })}
                    {!isSingleDay && filteredSummaries.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={canManage ? 10 : 9} className="text-center text-muted-foreground">
                          Nenhum registro de ponto neste período.
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="mirror" className="space-y-6">
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
              {[
                ["Horas trabalhadas", formatMinutes(totals.worked)],
                ["Hora extra (dinheiro)", formatMinutes(totals.overtimeMoney)],
                ["Hora extra (banco)", formatMinutes(totals.overtimeBank)],
                ["Atrasos", formatMinutes(totals.late)],
                ["Faltas / incompletos", `${totals.absences} / ${totals.incomplete}`],
              ].map(([label, value]) => (
                <Card key={label}>
                  <CardContent className="p-4 sm:p-5">
                    <p className="text-sm text-muted-foreground">{label}</p>
                    <p className="mt-1 text-2xl font-bold">{value}</p>
                  </CardContent>
                </Card>
              ))}
            </div>

            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle>Resumo diário</CardTitle>
                <CardDescription>
                  Alimenta jornada, hora extra e banco de horas da base de RH. Dia em curso
                  (trabalhando/em intervalo) e dia incompleto não geram horas até completar ou
                  ser resolvido.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Data</TableHead>
                      <TableHead>Colaborador</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Entrada</TableHead>
                      <TableHead>Intervalo</TableHead>
                      <TableHead>Saída</TableHead>
                      <TableHead>Trabalhado</TableHead>
                      <TableHead>Carga esperada</TableHead>
                      <TableHead>Extra</TableHead>
                      {canManage && <TableHead>Ação</TableHead>}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredSummaries.map((summary) => (
                      <TableRow key={`${summary.employee_id}-${summary.work_date}`}>
                        <TableCell>{formatDateBR(summary.work_date)}</TableCell>
                        <TableCell className="font-medium">
                          {employeeName(summary.employee_id)}
                        </TableCell>
                        <TableCell>
                          <Badge
                            variant={isPendingDay(summary, dayCtx) ? "destructive" : "outline"}
                          >
                            {dayStatusLabel(summary, dayCtx)}
                          </Badge>
                          {incompleteReason(summary, dayCtx) && (
                            <span className="mt-1 block text-xs text-destructive">
                              Pendente: {incompleteReason(summary, dayCtx)} — sem desconto,
                              débito ou hora extra até resolver.
                              {canManage && (
                                <Button
                                  variant="link"
                                  className="h-auto p-0 pl-2 text-xs"
                                  onClick={() => openAdjustmentFor(summary)}
                                >
                                  Completar/corrigir
                                </Button>
                              )}
                            </span>
                          )}
                        </TableCell>
                        <TableCell>{formatTime(summary.clock_in_at)}</TableCell>
                        <TableCell>{formatMinutes(summary.break_minutes)}</TableCell>
                        <TableCell>{formatTime(summary.clock_out_at)}</TableCell>
                        <TableCell>{formatMinutes(summary.worked_minutes)}</TableCell>
                        <TableCell>{formatMinutes(summary.expected_minutes)}</TableCell>
                        <TableCell>
                          {!isPendingDay(summary, dayCtx) && summary.overtime_minutes > 0
                            ? `${formatMinutes(summary.overtime_minutes)} (${summary.overtime_pay_mode === "bank" ? "banco" : "dinheiro"})`
                            : "—"}
                        </TableCell>
                        {canManage && (
                          <TableCell>
                            <Button size="sm" variant="outline" onClick={() => openAdjustmentFor(summary)}>
                              Ajustar
                            </Button>
                          </TableCell>
                        )}
                      </TableRow>
                    ))}
                    {filteredSummaries.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={canManage ? 10 : 9} className="text-center text-muted-foreground">
                          Sem resumo no período. Use "Recalcular resumo".
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle>Registros e selfies</CardTitle>
                <CardDescription>
                  Registro original nunca é apagado; correção e anulação ficam no histórico.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Selfie</TableHead>
                      <TableHead>Data</TableHead>
                      <TableHead>Colaborador</TableHead>
                      <TableHead>Tipo</TableHead>
                      <TableHead>Horário efetivo</TableHead>
                      <TableHead>Origem</TableHead>
                      <TableHead>Identidade</TableHead>
                      <TableHead>Ajuste</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredPunches.map((punch) => (
                      <TableRow key={punch.id} className={punch.is_voided ? "opacity-50" : ""}>
                        <TableCell>
                          {punch.selfie_path && selfieUrls[punch.id] ? (
                            <a href={selfieUrls[punch.id]} target="_blank" rel="noreferrer">
                              <img
                                src={selfieUrls[punch.id]}
                                alt="Selfie do registro"
                                className="h-12 w-12 rounded-md object-cover"
                              />
                            </a>
                          ) : (
                            <Camera className="h-5 w-5 text-muted-foreground" />
                          )}
                        </TableCell>
                        <TableCell>{formatDateBR(punch.work_date)}</TableCell>
                        <TableCell className="font-medium">
                          {employeeName(punch.employee_id)}
                        </TableCell>
                        <TableCell>{PUNCH_LABEL[punch.punch_type]}</TableCell>
                        <TableCell>
                          {formatTime(punch.effective_punched_at)}
                          {punch.effective_punched_at !== punch.original_punched_at && (
                            <span className="block text-xs text-muted-foreground">
                              original {formatTime(punch.original_punched_at)}
                            </span>
                          )}
                        </TableCell>
                        <TableCell>{punch.source === "kiosk" ? "Quiosque" : "Manual"}</TableCell>
                        <TableCell>
                          {punch.identity_status === "verified" ? (
                            <Badge variant="outline">Rosto conferido</Badge>
                          ) : punch.identity_status === "pending_review" ? (
                            <span className="flex flex-col items-start gap-1">
                              <Badge variant="secondary">Revisar identidade</Badge>
                              <Button size="sm" variant="outline" onClick={() => void reviewIdentity(punch.id)}>
                                É a pessoa — confirmar
                              </Button>
                            </span>
                          ) : (
                            <span className="text-xs text-muted-foreground">Anterior à foto</span>
                          )}
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col items-start gap-1">
                            {punch.is_voided ? (
                              <Badge variant="destructive">Anulado</Badge>
                            ) : punch.last_adjustment_reason ? (
                              <span className="text-xs text-muted-foreground">
                                {punch.last_adjustment_reason}
                              </span>
                            ) : null}
                            {canManage && (
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() =>
                                  openAdjustmentFor({
                                    employee_id: punch.employee_id,
                                    work_date: punch.work_date,
                                  })
                                }
                              >
                                Ajustar dia
                              </Button>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                    {filteredPunches.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={8} className="text-center text-muted-foreground">
                          Nenhum registro no período.
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
                {adjustments.length > 0 && (
                  <div className="mt-6 space-y-2">
                    <h3 className="font-semibold">Histórico de ajustes</h3>
                    {adjustments
                      .filter((a) => employeeFilter === "all" || a.employee_id === employeeFilter)
                      .map((adjustment) => (
                        <p key={adjustment.id} className="text-sm text-muted-foreground">
                          {formatDateBR(adjustment.work_date)} ·{" "}
                          {employeeName(adjustment.employee_id)} ·{" "}
                          {ADJUSTMENT_LABEL[adjustment.adjustment_type]} (
                          {PUNCH_LABEL[adjustment.punch_type]})
                          {adjustment.original_punched_at &&
                            ` de ${formatTime(adjustment.original_punched_at)}`}
                          {adjustment.corrected_punched_at &&
                            ` para ${formatTime(adjustment.corrected_punched_at)}`}
                          {" — "}
                          {adjustment.reason}
                          {" · responsável: "}
                          {(adjustment.created_by &&
                            adjustmentAuthors[adjustment.created_by]) ||
                            "gestor"}
                          {" em "}
                          {formatDateBR(adjustment.created_at.slice(0, 10))}{" "}
                          {formatTime(adjustment.created_at)}
                        </p>
                      ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="devices" className="space-y-6">
            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle>Aparelhos de ponto</CardTitle>
                <CardDescription>
                  Crie o aparelho, copie o token (ele só aparece uma vez) e ative o tablet em{" "}
                  <span className="break-all font-medium">{kioskUrl}</span>.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-4">
                {canManage && (
                  <div className="flex flex-wrap gap-2">
                    <Input
                      value={deviceName}
                      onChange={(e) => setDeviceName(e.target.value)}
                      placeholder="Nome do aparelho (ex.: Recepção)"
                      className="min-w-0 flex-1 basis-[180px] sm:max-w-xs"
                    />
                    <Button
                      onClick={() => void createDevice()}
                      disabled={!deviceName.trim() || busyAction !== null}
                    >
                      <Plus className="mr-2 h-4 w-4" />{" "}
                      {busyAction === "create-device" ? "Criando..." : "Criar aparelho"}
                    </Button>
                  </div>
                )}
                {newToken && (
                  <div className="rounded-md border border-primary/40 bg-primary/5 p-4">
                    <p className="text-sm font-medium">
                      Token do aparelho “{newToken.deviceName}” · {newToken.companyName} — copie
                      agora, ele não será mostrado de novo:
                    </p>
                    {newToken.rotated && (
                      <p className="mt-1 text-sm text-destructive">
                        O token anterior deste aparelho já não funciona. Cole este token novo no
                        aparelho, em “Trocar token do aparelho”, para liberar o registro de ponto.
                      </p>
                    )}
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <code className="break-all rounded bg-muted px-2 py-1 text-sm">
                        {newToken.token}
                      </code>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyAction !== null}
                        onClick={() => void copyText(newToken.token, "copy-token", "Token copiado")}
                      >
                        <Copy className="mr-1 h-4 w-4" />{" "}
                        {busyAction === "copy-token" ? "Copiando..." : "Copiar"}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setNewToken(null)}>
                        Fechar
                      </Button>
                    </div>
                  </div>
                )}
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Aparelho</TableHead>
                      <TableHead>Ativo</TableHead>
                      <TableHead>Último uso</TableHead>
                      <TableHead className="text-right">Ações</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {devices.map((device) => (
                      <TableRow key={device.id}>
                        <TableCell className="font-medium">{device.name}</TableCell>
                        <TableCell>
                          <Switch
                            checked={device.is_active}
                            disabled={!canManage || busyAction !== null}
                            onCheckedChange={(checked) => void toggleDevice(device, checked)}
                          />
                        </TableCell>
                        <TableCell>
                          {device.last_seen_at
                            ? `${formatDateBR(device.last_seen_at.slice(0, 10))} ${formatTime(device.last_seen_at)}`
                            : "Nunca"}
                        </TableCell>
                        <TableCell className="text-right">
                          {canManage && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busyAction !== null}
                              onClick={() => void rotateDevice(device)}
                            >
                              <RotateCcw className="mr-1 h-4 w-4" />{" "}
                              {busyAction === `rotate-${device.id}` ? "Gerando..." : "Novo token"}
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                    {devices.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={4} className="text-center text-muted-foreground">
                          Nenhum aparelho criado ainda.
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle>PINs dos colaboradores</CardTitle>
                <CardDescription>
                  O colaborador define o próprio PIN no tablet com um código de credencial de uso
                  único gerado aqui (validade de 7 dias, mostrado uma única vez). Serve para o
                  primeiro PIN e para redefinir quando esquecer. PIN de 4 a 8 dígitos, guardado com
                  hash; cinco erros bloqueiam por 15 minutos.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-4">
                {newPinCode && (
                  <div className="rounded-md border border-primary/40 bg-primary/5 p-4">
                    <p className="text-sm font-medium">
                      Código de {newPinCode.employeeName} — copie e entregue ao colaborador agora,
                      ele não será mostrado de novo (válido até{" "}
                      {formatDateBR(newPinCode.expiresAt.slice(0, 10))}):
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <code className="rounded bg-muted px-3 py-1 text-lg font-semibold tracking-widest">
                        {newPinCode.code}
                      </code>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyAction !== null}
                        onClick={() => void copyText(newPinCode.code, "copy-pin-code", "Código copiado")}
                      >
                        <Copy className="mr-1 h-4 w-4" />{" "}
                        {busyAction === "copy-pin-code" ? "Copiando..." : "Copiar"}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setNewPinCode(null)}>
                        Já entreguei
                      </Button>
                    </div>
                  </div>
                )}
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Colaborador</TableHead>
                      <TableHead>PIN</TableHead>
                      <TableHead>Código de credencial</TableHead>
                      <TableHead className="text-right">Ações</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {employees.map((employee) => {
                      const status = pinStatus[employee.id];
                      const locked =
                        status?.locked_until && new Date(status.locked_until) > new Date();
                      return (
                        <TableRow key={employee.id}>
                          <TableCell className="font-medium">{employee.name}</TableCell>
                          <TableCell>
                            {locked ? (
                              <Badge variant="destructive">
                                Bloqueado até {formatTime(status.locked_until)}
                              </Badge>
                            ) : status?.has_pin ? (
                              <Badge variant="outline">Cadastrado</Badge>
                            ) : (
                              <Badge variant="secondary">Sem PIN</Badge>
                            )}
                          </TableCell>
                          <TableCell>
                            {status?.code_state ? (
                              <Badge
                                variant={status.code_state === "pending" ? "outline" : "secondary"}
                              >
                                {PIN_CODE_STATE_LABEL[status.code_state]}
                                {status.code_state === "pending" && status.code_expires_at
                                  ? ` até ${formatDateBR(status.code_expires_at.slice(0, 10))}`
                                  : ""}
                              </Badge>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </TableCell>
                          <TableCell className="text-right">
                            {canManage && (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={busyAction !== null}
                                onClick={() => void generatePinCode(employee)}
                              >
                                <KeyRound className="mr-1 h-4 w-4" />
                                {busyAction === `pin-code-${employee.id}`
                                  ? "Gerando..."
                                  : status?.code_state === "pending"
                                    ? "Gerar novo código"
                                    : "Gerar código"}
                              </Button>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="closing" className="space-y-6">
            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
                  {periodIsClosed ? <Lock className="h-5 w-5" /> : <Unlock className="h-5 w-5" />}
                  Fechamento do período
                </CardTitle>
                <CardDescription>
                  Fechar trava registros e ajustes das datas escolhidas. Reabrir exige motivo e fica
                  no histórico.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-4">
                <div className="flex flex-wrap items-end gap-3">
                  <div className="min-w-0 flex-1 basis-32 space-y-1 sm:flex-none">
                    <Label className="text-xs text-muted-foreground">Início</Label>
                    <Input
                      type="date"
                      value={closeStart}
                      onChange={(e) => setCloseStart(e.target.value)}
                    />
                  </div>
                  <div className="min-w-0 flex-1 basis-32 space-y-1 sm:flex-none">
                    <Label className="text-xs text-muted-foreground">Fim</Label>
                    <Input
                      type="date"
                      value={closeEnd}
                      onChange={(e) => setCloseEnd(e.target.value)}
                    />
                  </div>
                  <Badge variant={periodIsClosed ? "destructive" : "outline"}>
                    {periodIsClosed ? "Período fechado" : "Período aberto"}
                  </Badge>
                </div>
                <div className="max-w-full space-y-1">
                  <Label className="text-xs text-muted-foreground">
                    Motivo (obrigatório para reabrir)
                  </Label>
                  <Textarea
                    value={closeReason}
                    onChange={(e) => setCloseReason(e.target.value)}
                    placeholder="Ex.: fechamento da folha de dezembro"
                  />
                </div>
                {canManage && (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      onClick={() => void closePeriod()}
                      disabled={periodIsClosed || busyAction !== null}
                    >
                      <Lock className="mr-2 h-4 w-4" />{" "}
                      {busyAction === "close-period" ? "Fechando..." : "Fechar período"}
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => void reopenPeriod()}
                      disabled={
                        !periodIsClosed || closeReason.trim().length < 3 || busyAction !== null
                      }
                    >
                      <Unlock className="mr-2 h-4 w-4" />{" "}
                      {busyAction === "reopen-period" ? "Reabrindo..." : "Reabrir período"}
                    </Button>
                  </div>
                )}
                {closures.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="flex items-center gap-2 font-semibold">
                      <CalendarClock className="h-4 w-4" /> Histórico
                    </h3>
                    {closures.map((closure) => (
                      <p key={closure.id} className="text-sm text-muted-foreground">
                        {closure.action === "close" ? "Fechamento" : "Reabertura"} de{" "}
                        {formatDateBR(closure.period_start)} a {formatDateBR(closure.period_end)}
                        {closure.reason ? ` — ${closure.reason}` : ""} (
                        {formatDateBR(closure.created_at.slice(0, 10))}{" "}
                        {formatTime(closure.created_at)})
                      </p>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="timesheet" className="space-y-6">
            <TimesheetPanel
              companyId={company.id}
              companyName={company.name}
              employees={employees}
              refreshKey={timesheetRefresh}
              onAdjustDay={
                canManage
                  ? (employeeId, workDate) =>
                      openAdjustmentFor({ employee_id: employeeId, work_date: workDate })
                  : undefined
              }
            />
          </TabsContent>

          <TabsContent value="time-bank" className="space-y-6">
            <TimeBankPanel companyId={company.id} employees={employees} />
          </TabsContent>
        </Tabs>
      </div>

      <Dialog open={adjustOpen} onOpenChange={setAdjustOpen}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-[calc(100vw-2rem)] overflow-x-hidden overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Ajustar ponto</DialogTitle>
            <DialogDescription>
              Registros reais já vêm preenchidos; o que faltar, complete no
              campo. O original nunca é apagado: o ajuste fica no histórico
              com motivo.
            </DialogDescription>
          </DialogHeader>
          <div className="min-w-0 space-y-4">
            <div className="min-w-0 space-y-1">
              <Label>Colaborador</Label>
              <Select value={adjustEmployeeId} onValueChange={setAdjustEmployeeId}>
                <SelectTrigger className="w-full min-w-0">
                  <SelectValue placeholder="Selecione" />
                </SelectTrigger>
                <SelectContent>
                  {employees.map((employee) => (
                    <SelectItem key={employee.id} value={employee.id}>
                      {employee.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="min-w-0 space-y-1">
              <Label>Data</Label>
              <Input
                type="date"
                className="w-full min-w-0"
                value={adjustDate}
                onChange={(e) => setAdjustDate(e.target.value)}
              />
            </div>
            {!adjustEmployeeId ? (
              <p className="text-sm text-muted-foreground">
                Selecione o colaborador para ver os registros do dia.
              </p>
            ) : adjustDayLoading ? (
              <p className="text-sm text-muted-foreground">Carregando registros do dia…</p>
            ) : (
              <div className="min-w-0 space-y-3">
                {(Object.keys(ADJUST_FIELD_LABEL) as PunchType[]).map((type) => {
                  const field = adjustFields[type];
                  const suggestion = adjustSuggestions[type];
                  const setField = (patch: Partial<typeof field>) =>
                    setAdjustFields((prev) => ({
                      ...prev,
                      [type]: { ...prev[type], ...patch },
                    }));
                  return (
                    <div
                      key={type}
                      className="min-w-0 space-y-2 rounded-lg border p-3"
                    >
                      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                        <Label>{ADJUST_FIELD_LABEL[type]}</Label>
                        <span className="text-xs text-muted-foreground">
                          {field.voided
                            ? "Será anulado ao salvar"
                            : field.originalAt
                              ? field.source === "manual"
                                ? "Registro manual"
                                : "Registro real"
                              : "Sem registro — preencha se houve"}
                        </span>
                      </div>
                      <div className="grid min-w-0 grid-cols-1 gap-2 min-[420px]:grid-cols-2 [&>*]:min-w-0">
                        <Input
                          type="time"
                          aria-label={`Horário: ${ADJUST_FIELD_LABEL[type]}`}
                          className="w-full min-w-0"
                          value={field.time}
                          disabled={field.voided}
                          onChange={(e) => setField({ time: e.target.value })}
                        />
                        <Input
                          type="date"
                          aria-label={`Data do horário: ${ADJUST_FIELD_LABEL[type]}`}
                          className="w-full min-w-0"
                          value={field.date}
                          disabled={field.voided}
                          onChange={(e) => setField({ date: e.target.value })}
                        />
                      </div>
                      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                        {field.originalAt && (
                          <Button
                            type="button"
                            variant="link"
                            className="h-auto p-0 text-xs text-destructive"
                            onClick={() => setField({ voided: !field.voided })}
                          >
                            {field.voided ? "Desfazer anulação" : "Anular este registro"}
                          </Button>
                        )}
                        {!field.originalAt && suggestion && !field.time && (
                          <Button
                            type="button"
                            variant="link"
                            className="h-auto p-0 text-xs"
                            onClick={() =>
                              setField({ time: suggestion.time, date: suggestion.date })
                            }
                          >
                            Usar sugestão da escala: {suggestion.time}
                            {suggestion.date !== adjustDate
                              ? ` de ${formatDateBR(suggestion.date)}`
                              : ""}
                          </Button>
                        )}
                        {type === "break_end" &&
                          !field.originalAt &&
                          !field.time &&
                          adjustFields.break_start.originalAt &&
                          !suggestion && (
                            <Button
                              type="button"
                              variant="link"
                              className="h-auto p-0 text-xs"
                              onClick={() => {
                                const fix = forgotBreakReturnCorrection(
                                  adjustFields.break_start.originalAt as string,
                                  breakDurationMinutes,
                                );
                                const end = new Date(fix.breakEndAt);
                                setField({
                                  time: end.toLocaleTimeString("pt-BR", {
                                    hour: "2-digit",
                                    minute: "2-digit",
                                    hour12: false,
                                    timeZone: "America/Sao_Paulo",
                                  }),
                                  date: end.toLocaleDateString("en-CA", {
                                    timeZone: "America/Sao_Paulo",
                                  }),
                                });
                              }}
                            >
                              Usar fim do intervalo programado
                            </Button>
                          )}
                      </div>
                    </div>
                  );
                })}
                {Object.keys(adjustSuggestions).length === 0 && (
                  <p className="text-xs text-muted-foreground">
                    Sem escala neste dia (folga ou sem programação): os quatro
                    campos continuam editáveis — preencha só se ele trabalhou.
                  </p>
                )}
                <p className="text-xs text-muted-foreground">
                  Plantão noturno: volta/saída depois da meia-noite ficam com
                  a data do dia seguinte no próprio campo. Esqueceu a volta,
                  mas trabalhou? Preencha o fim do intervalo programado — a
                  folha desconta só o intervalo.
                </p>
              </div>
            )}
            <div className="min-w-0 space-y-1">
              <Label>Motivo / observação do responsável (obrigatório)</Label>
              <Textarea
                value={adjustReason}
                onChange={(e) => setAdjustReason(e.target.value)}
                placeholder="Ex.: esqueceu de registrar a saída — confirmado com o responsável do setor"
              />
              <p className="text-xs text-muted-foreground">
                Mínimo de 10 caracteres. Fica na auditoria com o seu nome,
                data e horário — resolver sem observação não grava.
              </p>
            </div>
            {adjustHistory.length > 0 && (
              <div className="min-w-0 space-y-2">
                <Label>Histórico de ajustes deste dia</Label>
                <ul className="min-w-0 space-y-2 text-sm">
                  {adjustHistory.map((item) => (
                    <li key={item.id} className="min-w-0 rounded-lg border p-3">
                      <p className="font-medium">
                        {ADJUSTMENT_LABEL[item.adjustment_type]} —{" "}
                        {ADJUST_FIELD_LABEL[item.punch_type]}
                        {item.original_punched_at
                          ? ` — original ${formatTime(item.original_punched_at)}`
                          : ""}
                        {item.corrected_punched_at
                          ? ` → ${formatTime(item.corrected_punched_at)}`
                          : ""}
                      </p>
                      <p className="break-words text-muted-foreground">{item.reason}</p>
                      <p className="text-xs text-muted-foreground">
                        {new Date(item.created_at).toLocaleString("pt-BR", {
                          timeZone: "America/Sao_Paulo",
                        })}
                      </p>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          <DialogFooter className="flex-wrap gap-2">
            <Button
              variant="ghost"
              onClick={() => setAdjustOpen(false)}
              disabled={adjustSubmitting}
            >
              Cancelar
            </Button>
            <Button
              onClick={() => void submitAdjustment()}
              disabled={
                adjustSubmitting ||
                adjustDayLoading ||
                !adjustEmployeeId ||
                adjustChanges.length === 0 ||
                adjustReason.trim().length < 10
              }
            >
              {adjustSubmitting
                ? "Salvando..."
                : adjustChanges.length > 0
                  ? `Salvar ${adjustChanges.length} ajuste(s)`
                  : "Salvar ajustes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </BusinessLayout>
  );
}
