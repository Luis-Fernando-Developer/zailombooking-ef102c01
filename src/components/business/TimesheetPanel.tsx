// Folha de ponto de cada funcionário (pedido de Luis, 21/12/2026):
// dias do período com entrada/intervalo/saída, carga esperada x realizado,
// atraso, saída antecipada, hora extra, falta e folga, saldo do
// período, saldo acumulado do banco, horas devendo e a compensar —
// com impressão em documento próprio, no padrão do holerite.
// Fontes existentes: resumos diários do ponto + extrato do banco
// (2302/2303). RH vê todos; funcionário vê só a própria (RLS).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, FileClock, Printer } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { formatBRL, formatRegistration } from "@/lib/hrSalary";
import {
  defaultBreakMinutes, interjornadaError, suppressedBreak,
} from "@/lib/breakRules";
import {
  dayStatusLabel, formatDateBR, formatMinutes, formatTime, incompleteReason,
  isPendingDay, todaySaoPaulo, type SummaryStatus,
} from "@/lib/timeClock";
import {
  expiryStatus, formatBankMinutes, timeBankBalance, type TimeBankEntry,
} from "@/lib/timeBank";
import { competenceLabel } from "@/lib/timeBankCycle";
import {
  DEFAULT_NIGHT_CONFIG, nightConfigFromJourney, nightMinutesForDay,
  type NightConfig,
} from "@/lib/nightPremium";

export interface TimesheetEmployee {
  id: string;
  name: string;
  is_active?: boolean | null;
  registration_number?: number | null;
}

interface DaySummary {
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
  /** Intervalo excedente (2305); ausente sem a migration. */
  break_excess_minutes?: number | null;
  /** Motivo da pendência (2305); ausente sem a migration (deriva das batidas). */
  incomplete_reason?: string | null;
  /** Corte do "resolver" (2329); ausente sem a migration. */
  resolver_after_at?: string | null;
  is_complete: boolean;
  is_absent: boolean;
}

const BANK_COLUMNS =
  "id,employee_id,entry_date,kind,minutes,source,source_ref,reason,expires_at,created_at," +
  "apuration_year,apuration_month,target_year,target_month";
/** Duração de relógio HH:MM -> HH:MM, virando o dia. */
function clockSpan(start: string, end: string): number {
  const toMin = (v: string) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(v || "");
    return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
  };
  const diff = toMin(end) - toMin(start);
  return diff > 0 ? diff : diff + 24 * 60;
}

interface DayAlert {
  suppressedMinutes: number;
  indemnityMinutes: number;
  dueMinutes: number;
  takenMinutes: number;
  interjornada: string | null;
  restMinutes: number | null;
}

const BANK_COLUMNS_OLD =
  "id,employee_id,entry_date,kind,minutes,source,source_ref,reason,expires_at,created_at";

/** "Intervalo excedente: 25 min" + destino (banco debita, dinheiro desconta). */
function breakExcessLabel(d: DaySummary): string | null {
  // Dia pendente (batida esquecida) não debita nem desconta excedente.
  if (isPendingDay(d)) return null;
  const excess = Math.max(0, d.break_excess_minutes ?? 0);
  if (excess <= 0) return null;
  const destino = d.overtime_pay_mode === "bank"
    ? " (debitado do banco de horas)"
    : d.overtime_pay_mode === "money"
      ? " (desconta na folha)"
      : "";
  return `Intervalo excedente: ${excess} min${destino}`;
}

export function TimesheetPanel({
  companyId,
  companyName,
  employees,
  fixedEmployeeId,
  onAdjustDay,
  refreshKey = 0,
}: {
  companyId: string;
  companyName: string;
  employees: TimesheetEmployee[];
  /** Funcionário logado vendo a própria folha: sem seletor. */
  fixedEmployeeId?: string;
  /** Gestor: ajustar qualquer dia da folha, inclusive completo. */
  onAdjustDay?: (employeeId: string, workDate: string) => void;
  /** Incrementa após ajuste para recarregar sem perder filtro. */
  refreshKey?: number;
}) {
  const { toast } = useToast();
  const today = todaySaoPaulo();
  const [employeeId, setEmployeeId] = useState(fixedEmployeeId ?? "");
  const [start, setStart] = useState(`${today.slice(0, 8)}01`);
  const [end, setEnd] = useState(today);
  const [days, setDays] = useState<DaySummary[]>([]);
  const [bank, setBank] = useState<TimeBankEntry[]>([]);
  const [bankMissing, setBankMissing] = useState(false);
  // Intervalo devido configurado (jornada/setor) e salário-hora estimado
  // para os alertas de intervalo suprimido/interjornada (2026-12-22).
  const [configuredBreak, setConfiguredBreak] = useState<{
    minutes: number | null; collective: boolean; indemnified: boolean;
  }>({ minutes: null, collective: false, indemnified: false });
  const [entryBreakByDate, setEntryBreakByDate] = useState<Map<string, number>>(new Map());
  const [hourlyRate, setHourlyRate] = useState<number | null>(null);
  const [nightCfg, setNightCfg] = useState<NightConfig>(DEFAULT_NIGHT_CONFIG);
  const [loading, setLoading] = useState(false);
  const [printJob, setPrintJob] = useState<{ requestedAt: Date; totalPages: number | null } | null>(null);
  const printRef = useRef<HTMLDivElement | null>(null);
  const printedRef = useRef(false);

  useEffect(() => {
    if (fixedEmployeeId) setEmployeeId(fixedEmployeeId);
    else if (!employeeId && employees.length > 0) setEmployeeId(employees[0].id);
  }, [employees, employeeId, fixedEmployeeId]);

  const load = useCallback(async () => {
    if (!employeeId || !start || !end || start > end) return;
    setLoading(true);
    const summaryQuery = (withBreakExcess: boolean, withReason = false, withResolver = false) =>
      supabase.from("hr_time_clock_daily_summaries")
        .select("work_date,status,clock_in_at,break_start_at,break_end_at,clock_out_at," +
          "worked_minutes,break_minutes,expected_minutes,late_minutes,early_leave_minutes," +
          "overtime_minutes,overtime_pay_mode,is_complete,is_absent" +
          (withBreakExcess ? ",break_excess_minutes" : "") +
          (withReason ? ",incomplete_reason" : "") +
          (withResolver ? ",resolver_after_at" : ""))
        .eq("company_id", companyId).eq("employee_id", employeeId)
        .gte("work_date", start).lte("work_date", end)
        .order("work_date", { ascending: true });
    let [summaryRes, bankRes, journeyRes, employeeRes, settingsRes, entryRes] = await Promise.all([
      summaryQuery(true, true, true),
      supabase.from("hr_time_bank_entries")
        .select(BANK_COLUMNS)
        .eq("company_id", companyId).eq("employee_id", employeeId)
        .order("entry_date", { ascending: true }),
      supabase.from("company_work_journey_settings").select("*")
        .eq("company_id", companyId).maybeSingle(),
      supabase.from("employees")
        .select("org_group_id,base_salary_override").eq("id", employeeId).maybeSingle(),
      supabase.from("company_payroll_settings").select("monthly_hours")
        .eq("company_id", companyId).maybeSingle(),
      supabase.from("schedule_entries")
        .select("schedule_id,entry_date,entry_type,break_start,break_end,break_parts")
        .eq("employee_id", employeeId)
        .gte("entry_date", start).lte("entry_date", end),
    ]);
    if (summaryRes.error) {
      // Sem resolver_after_at (2329 não aplicada): corte pelo fim do
      // work_date. Sem incomplete_reason (2305 parcial/antiga): motivo
      // derivado das batidas na tela; sem break_excess_minutes, antiga.
      summaryRes = await summaryQuery(true, true) as typeof summaryRes;
      if (summaryRes.error) {
        summaryRes = await summaryQuery(true) as typeof summaryRes;
      }
      if (summaryRes.error) {
        summaryRes = await summaryQuery(false) as typeof summaryRes;
      }
    }
    if (summaryRes.error) {
      toast({
        title: "Folha de ponto indisponível",
        description: summaryRes.error.message,
        variant: "destructive",
      });
    }
    setDays((summaryRes.data || []) as unknown as DaySummary[]);
    setNightCfg(nightConfigFromJourney(journeyRes.data));
    if (bankRes.error) {
      // Degrada com mensagem clara: 2302/2303 ainda não aplicadas.
      const retry = await supabase.from("hr_time_bank_entries")
        .select(BANK_COLUMNS_OLD)
        .eq("company_id", companyId).eq("employee_id", employeeId)
        .order("entry_date", { ascending: true });
      if (retry.error) {
        setBankMissing(true);
        setBank([]);
      } else {
        setBankMissing(false);
        setBank((retry.data || []) as unknown as TimeBankEntry[]);
      }
    } else {
      setBankMissing(false);
      setBank((bankRes.data || []) as unknown as TimeBankEntry[]);
    }
    // Intervalo devido: escala do dia (break_parts/break_start-end) ou
    // duração configurada (override do setor > jornada > legado).
    let entryRows = (entryRes.data || []) as any[];
    if (entryRes.error) {
      // Sem a coluna break_parts (2305): tenta sem ela.
      const retry = await supabase.from("schedule_entries")
        .select("schedule_id,entry_date,entry_type,break_start,break_end")
        .eq("employee_id", employeeId)
        .gte("entry_date", start).lte("entry_date", end);
      entryRows = (retry.data || []) as any[];
    }
    // Só escala aprovada define o devido (rascunho não vale ainda).
    const scheduleIds = [...new Set(entryRows.map((r) => r.schedule_id).filter(Boolean))];
    let approvedIds = new Set<string>(scheduleIds);
    if (scheduleIds.length) {
      const { data: scheduleRows } = await supabase.from("schedules")
        .select("id,status").in("id", scheduleIds)
        .in("status", ["approved", "partially_approved"]);
      if (scheduleRows) approvedIds = new Set(scheduleRows.map((r: any) => r.id));
    }
    const byDate = new Map<string, number>();
    for (const row of entryRows) {
      if (row.schedule_id && !approvedIds.has(row.schedule_id)) continue;
      if (row.entry_type !== "T") continue;
      const date = String(row.entry_date).slice(0, 10);
      if (Array.isArray(row.break_parts) && row.break_parts.length) {
        byDate.set(date, row.break_parts.reduce(
          (sum: number, part: any) => sum + clockSpan(String(part.start), String(part.end)), 0,
        ));
      } else if (row.break_start && row.break_end) {
        byDate.set(date, clockSpan(String(row.break_start), String(row.break_end)));
      }
    }
    setEntryBreakByDate(byDate);

    const journey = (journeyRes.data || null) as any;
    const legacyJourney = journey?.default_break_start && journey?.default_break_end
      ? clockSpan(String(journey.default_break_start), String(journey.default_break_end))
      : null;
    let breakMinutes: number | null = journey?.break_duration_minutes != null
      ? Number(journey.break_duration_minutes) : legacyJourney;
    let indemnified = false;
    const emp = (employeeRes.data || null) as any;
    let groupBase: number | null = null;
    if (emp?.org_group_id) {
      const { data: group } = await supabase.from("company_groups")
        .select("sector_id,base_salary").eq("id", emp.org_group_id).maybeSingle();
      groupBase = (group as any)?.base_salary != null ? Number((group as any).base_salary) : null;
      const sectorId = (group as any)?.sector_id;
      if (sectorId) {
        const { data: config } = await supabase.from("schedule_sector_configs")
          .select("*").eq("company_id", companyId).eq("sector_id", sectorId).maybeSingle();
        const cfg = config as any;
        if (cfg) {
          indemnified = cfg.model === "12x36" && cfg.break_mode === "indenizado";
          if (cfg.break_duration_minutes != null) breakMinutes = Number(cfg.break_duration_minutes);
          else if (cfg.break_start && cfg.break_end) {
            breakMinutes = clockSpan(String(cfg.break_start), String(cfg.break_end));
          }
        }
      }
    }
    setConfiguredBreak({
      minutes: breakMinutes,
      collective: journey?.collective_agreement_enabled === true,
      indemnified,
    });
    const baseSalary = emp?.base_salary_override != null
      ? Number(emp.base_salary_override) : groupBase;
    const monthlyHours = Number((settingsRes.data as any)?.monthly_hours ?? 220);
    setHourlyRate(baseSalary && baseSalary > 0 && monthlyHours > 0
      ? baseSalary / monthlyHours : null);
    setLoading(false);
  }, [companyId, employeeId, start, end, toast]);

  useEffect(() => { void load(); }, [load, refreshKey]);

  const employee = employees.find((e) => e.id === employeeId);
  const totals = useMemo(() => {
    // Dia pendente (batida esquecida) fica fora de atraso/extra/
    // excedente: prévia identificada como pendente, sem desconto,
    // débito ou pagamento até a tratativa resolver.
    const resolved = days.filter((d) => !isPendingDay(d));
    const sum = (fn: (d: DaySummary) => number) => resolved.reduce((s, d) => s + fn(d), 0);
    return {
      worked: sum((d) => d.worked_minutes ?? 0),
      expected: days.reduce((s, d) => s + (d.expected_minutes ?? 0), 0),
      late: sum((d) => d.late_minutes),
      early: sum((d) => d.early_leave_minutes),
      overtimeMoney: sum((d) => (d.overtime_pay_mode === "money" ? d.overtime_minutes : 0)),
      overtimeBank: sum((d) => (d.overtime_pay_mode === "bank" ? d.overtime_minutes : 0)),
      breakExcess: sum((d) => Math.max(0, d.break_excess_minutes ?? 0)),
      breakExcessBank: sum((d) => (d.overtime_pay_mode === "bank"
        ? Math.max(0, d.break_excess_minutes ?? 0) : 0)),
      absences: days.filter((d) => d.is_absent).length,
      daysOff: days.filter((d) => d.status === "day_off").length,
      incomplete: days.filter((d) => isPendingDay(d)).length,
    };
  }, [days]);
  // Alertas por dia: intervalo suprimido (devido x tirado, indenizatório
  // de 50% sobre o suprimido) e interjornada abaixo de 11h.
  const alertsByDate = useMemo(() => {
    const map = new Map<string, DayAlert>();
    let prevOut: string | null = null;
    for (const d of days) {
      const taken = d.break_minutes ?? (d.break_start_at && d.break_end_at
        ? Math.max(0, Math.round(
            (Date.parse(d.break_end_at) - Date.parse(d.break_start_at)) / 60000,
          ))
        : 0);
      // Dia pendente não gera alerta de intervalo suprimido: no
      // cenário A (esqueceu o retorno) o intervalo "tirado" é
      // desconhecido, não suprimido.
      const workedDay = Boolean(d.clock_in_at && d.clock_out_at)
        && !d.is_absent && d.status !== "day_off" && d.status !== "absent"
        && !isPendingDay(d);
      let due = 0;
      if (workedDay && !configuredBreak.indemnified) {
        due = entryBreakByDate.get(d.work_date)
          ?? configuredBreak.minutes
          ?? defaultBreakMinutes(d.expected_minutes ?? d.worked_minutes ?? 0);
        if (!configuredBreak.collective) {
          // Dia curto não deve o intervalo da jornada cheia.
          const journeyActual = (d.worked_minutes ?? 0) + taken;
          if (journeyActual <= 240) due = 0;
          else if (journeyActual <= 360) due = Math.min(due, 15);
        }
      }
      const { suppressedMinutes, indemnityMinutes } = workedDay
        ? suppressedBreak(due, taken)
        : { suppressedMinutes: 0, indemnityMinutes: 0 };
      let interjornada: string | null = null;
      let restMinutes: number | null = null;
      if (prevOut && d.clock_in_at) {
        const check = interjornadaError(prevOut, d.clock_in_at);
        if (check.violates) {
          interjornada = check.error;
          restMinutes = check.restMinutes;
        }
      }
      if (d.clock_out_at) prevOut = d.clock_out_at;
      if (suppressedMinutes > 0 || interjornada) {
        map.set(d.work_date, {
          suppressedMinutes, indemnityMinutes,
          dueMinutes: due, takenMinutes: taken,
          interjornada, restMinutes,
        });
      }
    }
    return map;
  }, [days, configuredBreak, entryBreakByDate]);
  const alertTotals = useMemo(() => {
    let suppressed = 0; let indemnity = 0; let interjornadaDays = 0;
    for (const a of alertsByDate.values()) {
      suppressed += a.suppressedMinutes;
      indemnity += a.indemnityMinutes;
      if (a.interjornada) interjornadaDays += 1;
    }
    return {
      suppressed, indemnity, interjornadaDays,
      amount: hourlyRate !== null ? (indemnity / 60) * hourlyRate : null,
    };
  }, [alertsByDate, hourlyRate]);
  const alertLine = alertTotals.suppressed > 0 || alertTotals.interjornadaDays > 0
    ? [
        alertTotals.suppressed > 0
          ? `Intervalo suprimido no período: ${formatMinutes(alertTotals.suppressed)} · ` +
            `indenizatório de 50%: ${formatMinutes(Math.round(alertTotals.indemnity))}` +
            (alertTotals.amount !== null
              ? ` ≈ ${formatBRL(alertTotals.amount)} estimado pelo salário base (RH confirma na folha via verba variável; nada é pago automaticamente)`
              : " (sem salário base configurado para estimar em R$)")
          : null,
        alertTotals.interjornadaDays > 0
          ? `Interjornada abaixo de 11h em ${alertTotals.interjornadaDays} dia(s) — confira a coluna Alertas`
          : null,
      ].filter(Boolean).join(" · ")
    : null;
  const periodBalance = useMemo(
    () => bank
      .filter((e) => e.entry_date >= start && e.entry_date <= end)
      .reduce((s, e) => s + e.minutes, 0),
    [bank, start, end],
  );
  const accumulated = timeBankBalance(bank, end);
  const expiry = expiryStatus(bank.filter((e) => e.entry_date <= end), end);
  const nextTargets = useMemo(() => {
    const byTarget = new Map<string, number>();
    for (const e of bank) {
      if (e.minutes > 0 && e.target_year && e.target_month) {
        const key = competenceLabel({ year: e.target_year, month: e.target_month });
        byTarget.set(key, (byTarget.get(key) ?? 0) + e.minutes);
      }
    }
    return [...byTarget.entries()].sort();
  }, [bank]);

  const print = () => {
    if (printJob) return;
    printedRef.current = false;
    setPrintJob({ requestedAt: new Date(), totalPages: null });
  };

  useEffect(() => {
    if (!printJob || printedRef.current) return;
    if (printJob.totalPages === null) {
      const height = printRef.current?.scrollHeight ?? 980;
      setPrintJob((prev) => prev && {
        ...prev,
        totalPages: Math.max(1, Math.ceil(height / 980)),
      });
      return;
    }
    printedRef.current = true;
    const previousTitle = document.title;
    document.title = `Folha de ponto — ${employee?.name ?? ""} — ${formatDateBR(start)} a ${formatDateBR(end)}`;
    const restore = () => {
      document.title = previousTitle;
      setPrintJob(null);
      window.removeEventListener("afterprint", restore);
    };
    window.addEventListener("afterprint", restore);
    const raf = requestAnimationFrame(() => window.print());
    return () => cancelAnimationFrame(raf);
  }, [printJob, employee, start, end]);

  const summaryLine = (
    <>
      Trabalhado {formatMinutes(totals.worked)} de {formatMinutes(totals.expected)} de carga esperada ·
      atraso {formatMinutes(totals.late)} · saída antecipada {formatMinutes(totals.early)} ·
      {totals.breakExcess > 0
        ? ` intervalo excedente ${totals.breakExcess} min` +
          (totals.breakExcessBank > 0
            ? ` (${totals.breakExcessBank} min debitados do banco)` : "") + " ·"
        : ""}
      hora extra em dinheiro {formatBankMinutes(totals.overtimeMoney)} ·
      hora extra em banco {formatBankMinutes(totals.overtimeBank)} ·
      {totals.absences} falta(s) · {totals.daysOff} folga(s)
      {totals.incomplete > 0
        ? ` · ${totals.incomplete} dia(s) pendente(s) de tratativa (sem desconto, débito ou hora extra até resolver)`
        : ""}
    </>
  );
  const balanceLine = bankMissing
    ? "Banco de horas indisponível: a migration do banco (2302/2303) ainda não foi aplicada."
    : `Saldo do período ${formatBankMinutes(periodBalance)} · saldo acumulado do banco ` +
      `${formatBankMinutes(accumulated)}` +
      (accumulated < 0 ? " (devendo)" : accumulated > 0 ? " (a compensar)" : "") +
      (expiry.expiredMinutes > 0
        ? ` · ${formatBankMinutes(expiry.expiredMinutes)} vencidas, devem ser pagas` : "") +
      (nextTargets.length > 0
        ? ` · créditos por folha-alvo: ${nextTargets.map(([k, v]) => `${k}: ${formatBankMinutes(v)}`).join(" · ")}`
        : "");

  return (
    <Card className="min-w-0 max-w-full overflow-hidden">
      <CardHeader className="px-4 sm:px-6">
        <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
          <FileClock className="h-5 w-5" /> Folha de ponto
        </CardTitle>
        <CardDescription>
          {fixedEmployeeId
            ? "Sua folha de ponto do período, com saldo de horas. Imprima ou salve em PDF."
            : "Folha de ponto de cada funcionário no período, com saldo de horas e impressão."}
        </CardDescription>
      </CardHeader>
      <CardContent className="min-w-0 max-w-full px-4 sm:px-6 space-y-4">
        <div className="grid min-w-0 max-w-full grid-cols-1 items-end gap-3 sm:flex sm:flex-wrap">
          {!fixedEmployeeId && (
            <div className="min-w-0 max-w-full sm:flex-1 sm:basis-56">
              <Label>Funcionário</Label>
              <Select value={employeeId} onValueChange={setEmployeeId}>
                <SelectTrigger className="w-full min-w-0 max-w-full [&>span]:truncate"><SelectValue placeholder="Selecione" /></SelectTrigger>
                <SelectContent>
                  {employees.map((e) => (
                    <SelectItem key={e.id} value={e.id}>
                      {e.name}{e.is_active === false ? " (desligado)" : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="grid min-w-0 max-w-full grid-cols-2 gap-3 sm:contents">
            <div className="min-w-0 max-w-full sm:w-40 sm:flex-none">
              <Label>De</Label>
              <Input type="date" className="w-full min-w-0 max-w-full" value={start} onChange={(e) => setStart(e.target.value)} />
            </div>
            <div className="min-w-0 max-w-full sm:w-40 sm:flex-none">
              <Label>Até</Label>
              <Input type="date" className="w-full min-w-0 max-w-full" value={end} onChange={(e) => setEnd(e.target.value)} />
            </div>
          </div>
          <Button className="w-full min-w-0 max-w-full whitespace-normal sm:w-auto" onClick={print} disabled={loading || printJob !== null || !employeeId}>
            <Printer className="mr-2 h-4 w-4" />
            {printJob ? "Preparando..." : "Imprimir folha de ponto"}
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={accumulated < 0 ? "destructive" : "secondary"} className="text-sm">
            Saldo acumulado: {formatBankMinutes(accumulated)}
            {accumulated < 0 ? " (devendo)" : accumulated > 0 ? " (a compensar)" : ""}
          </Badge>
          <Badge variant="outline">Saldo do período: {formatBankMinutes(periodBalance)}</Badge>
          {expiry.expiredMinutes > 0 && (
            <Badge variant="destructive">
              <AlertTriangle className="mr-1 h-3 w-3" />
              {formatBankMinutes(expiry.expiredMinutes)} vencidas — devem ser pagas
            </Badge>
          )}
        </div>
        {alertTotals.suppressed > 0 && (
          <Badge variant="destructive" className="max-w-full whitespace-normal text-left">
            <AlertTriangle className="mr-1 h-3 w-3" />
            Intervalo suprimido: {formatMinutes(alertTotals.suppressed)} no período
            {" "}(indenizatório {formatMinutes(Math.round(alertTotals.indemnity))}
            {alertTotals.amount !== null ? ` ≈ ${formatBRL(alertTotals.amount)}` : ""})
          </Badge>
        )}
        {alertTotals.interjornadaDays > 0 && (
          <Badge variant="destructive" className="max-w-full whitespace-normal text-left">
            <AlertTriangle className="mr-1 h-3 w-3" />
            Interjornada &lt; 11h em {alertTotals.interjornadaDays} dia(s)
          </Badge>
        )}
        {totals.incomplete > 0 && (
          <Badge variant="destructive" className="max-w-full whitespace-normal text-left">
            <AlertTriangle className="mr-1 h-3 w-3" />
            {totals.incomplete} dia(s) com batida pendente —{" "}
            {fixedEmployeeId
              ? "procure o gestor para completar o registro; nada é descontado ou debitado até resolver"
              : "complete pelo ajuste auditado em Ponto; nada é descontado ou debitado até resolver"}
          </Badge>
        )}
        <p className="text-sm text-muted-foreground">{summaryLine}</p>
        <p className="text-xs text-muted-foreground">
          <strong>Carga esperada</strong> é a carga do dia pela escala: do horário de
          entrada até o de saída, menos o intervalo programado (ex.: 06:00–15:24 com
          1h de intervalo = 8h24). Não é o primeiro registro do dia — o que foi
          realmente batido aparece em Entrada, Intervalo, Saída e Realizado.
        </p>
        {alertLine && (
          <p className="flex items-start gap-1.5 break-words text-sm text-destructive">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" /> {alertLine}
          </p>
        )}
        <p className="text-sm text-muted-foreground">{balanceLine}</p>

        {loading ? (
          <p className="text-sm text-muted-foreground">Carregando folha de ponto...</p>
        ) : days.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nenhum registro de ponto neste período para este funcionário.
          </p>
        ) : (
          <div className="max-w-full overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Dia</TableHead>
                  <TableHead>Entrada</TableHead>
                  <TableHead>Intervalo</TableHead>
                  <TableHead>Saída</TableHead>
                  <TableHead title="Carga esperada: horário da escala do dia (entrada até a saída) menos o intervalo programado">Carga esperada</TableHead>
                  <TableHead>Realizado</TableHead>
                  <TableHead>Atraso</TableHead>
                  <TableHead>Saída ant.</TableHead>
                  <TableHead>Hora extra</TableHead>
                  <TableHead>Noturno</TableHead>
                  <TableHead>Situação</TableHead>
                  <TableHead>Alertas</TableHead>
                  {onAdjustDay && <TableHead>Ação</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {days.map((d) => (
                  <TableRow key={d.work_date}>
                    <TableCell>{formatDateBR(d.work_date)}</TableCell>
                    <TableCell>{formatTime(d.clock_in_at)}</TableCell>
                    <TableCell>
                      {d.break_start_at
                        ? `${formatTime(d.break_start_at)}–${formatTime(d.break_end_at)}`
                        : "—"}
                    </TableCell>
                    <TableCell>{formatTime(d.clock_out_at)}</TableCell>
                    <TableCell>{formatMinutes(d.expected_minutes)}</TableCell>
                    <TableCell>{formatMinutes(d.worked_minutes)}</TableCell>
                    <TableCell>{!isPendingDay(d) && d.late_minutes > 0 ? formatMinutes(d.late_minutes) : "—"}</TableCell>
                    <TableCell>{!isPendingDay(d) && d.early_leave_minutes > 0 ? formatMinutes(d.early_leave_minutes) : "—"}</TableCell>
                    <TableCell>
                      {!isPendingDay(d) && d.overtime_minutes > 0
                        ? `${formatBankMinutes(d.overtime_minutes)} (${d.overtime_pay_mode === "bank" ? "banco" : "dinheiro"})`
                        : "—"}
                    </TableCell>
                    <TableCell>
                      {(() => {
                        if (isPendingDay(d) || d.is_absent) return "—";
                        const n = nightMinutesForDay({
                          clockInAt: d.clock_in_at, breakStartAt: d.break_start_at,
                          breakEndAt: d.break_end_at, clockOutAt: d.clock_out_at,
                          config: nightCfg,
                        });
                        return n.nightPayableMinutes > 0
                          ? `${formatBankMinutes(n.nightPayableMinutes)} pagáveis`
                          : "—";
                      })()}
                    </TableCell>
                    <TableCell>
                      {incompleteReason(d)
                        ? `Pendente — ${incompleteReason(d)}`
                        : dayStatusLabel(d)}
                    </TableCell>
                    <TableCell>
                      {(() => {
                        const a = alertsByDate.get(d.work_date);
                        const excess = breakExcessLabel(d);
                        const pending = incompleteReason(d);
                        if (!a && !excess && !pending) return "—";
                        return (
                          <div className="flex flex-col items-start gap-1">
                            {pending && (
                              <Badge variant="destructive"
                                title="Batida esquecida/fora de ordem aguardando tratativa do gestor. Enquanto pendente: sem desconto na folha, sem débito no banco e sem hora extra deste dia.">
                                Pendente: {pending}
                              </Badge>
                            )}
                            {excess && (
                              <Badge variant="outline"
                                title="Retorno de intervalo além do devido, já descontada a tolerância de atraso. Setor em banco debita do banco de horas; setor em dinheiro desconta na folha.">
                                {excess}
                              </Badge>
                            )}
                            {a && a.suppressedMinutes > 0 && (
                              <Badge variant="destructive"
                                title={`Devido ${formatMinutes(a.dueMinutes)}, tirado ${formatMinutes(a.takenMinutes)}. Indenizatório de 50% sobre o suprimido: ${formatMinutes(Math.round(a.indemnityMinutes))}${hourlyRate !== null ? ` ≈ ${formatBRL((a.indemnityMinutes / 60) * hourlyRate)}` : ""}.`}>
                                Intervalo suprimido: {formatMinutes(a.suppressedMinutes)}
                              </Badge>
                            )}
                            {a && a.interjornada && (
                              <Badge variant="destructive" title={a.interjornada}>
                                Interjornada: {a.restMinutes !== null
                                  ? formatMinutes(Math.max(0, a.restMinutes)) : "< 11h"} de descanso
                              </Badge>
                            )}
                          </div>
                        );
                      })()}
                    </TableCell>
                    {onAdjustDay && (
                      <TableCell>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => onAdjustDay(employeeId, d.work_date)}
                        >
                          Ajustar
                        </Button>
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>

      {printJob && createPortal(
        <div ref={printRef} className="payslip-print-root" aria-hidden="true">
          <div className="payslip-print-requested">
            Impressão solicitada em {printJob.requestedAt.toLocaleString("pt-BR", {
              day: "2-digit", month: "2-digit", year: "numeric",
              hour: "2-digit", minute: "2-digit",
            })}
          </div>
          <div className="payslip-print-company">{companyName}</div>
          <h1 className="payslip-print-title">FOLHA DE PONTO</h1>
          <div className="payslip-print-kind">
            {formatDateBR(start)} a {formatDateBR(end)}
          </div>
          <div className="payslip-print-employee">
            <div><strong>Colaborador:</strong> {employee?.name ?? "—"}</div>
            <div>
              <strong>Matrícula:</strong>{" "}
              {employee?.registration_number
                ? formatRegistration(employee.registration_number) : "—"}
            </div>
          </div>
          <table className="payslip-print-table timesheet-print-table">
            <thead>
              <tr>
                <th>Dia</th><th>Entrada</th><th>Intervalo</th><th>Saída</th>
                <th>Carga esperada</th><th>Realizado</th><th>Atraso</th>
                <th>Saída ant.</th><th>Hora extra</th><th>Situação</th>
              </tr>
            </thead>
            <tbody>
              {days.map((d) => (
                <tr key={d.work_date}>
                  <td>{formatDateBR(d.work_date)}</td>
                  <td>{formatTime(d.clock_in_at)}</td>
                  <td>{d.break_start_at
                    ? `${formatTime(d.break_start_at)}–${formatTime(d.break_end_at)}` : "—"}</td>
                  <td>{formatTime(d.clock_out_at)}</td>
                  <td>{formatMinutes(d.expected_minutes)}</td>
                  <td>{formatMinutes(d.worked_minutes)}</td>
                  <td>{!isPendingDay(d) && d.late_minutes > 0 ? formatMinutes(d.late_minutes) : "—"}</td>
                  <td>{!isPendingDay(d) && d.early_leave_minutes > 0 ? formatMinutes(d.early_leave_minutes) : "—"}</td>
                  <td>{!isPendingDay(d) && d.overtime_minutes > 0
                    ? `${formatBankMinutes(d.overtime_minutes)} (${d.overtime_pay_mode === "bank" ? "banco" : "dinheiro"})`
                    : "—"}</td>
                  <td>
                    {incompleteReason(d)
                      ? `Pendente — ${incompleteReason(d)} (sem desconto/débito até resolver)`
                      : dayStatusLabel(d)}
                    {breakExcessLabel(d) ? ` · ${breakExcessLabel(d)}` : ""}
                    {(() => {
                      const a = alertsByDate.get(d.work_date);
                      if (!a) return null;
                      return (
                        <>
                          {a.suppressedMinutes > 0 &&
                            ` · Intervalo suprimido: ${formatMinutes(a.suppressedMinutes)} (indenizatório ${formatMinutes(Math.round(a.indemnityMinutes))})`}
                          {a.interjornada &&
                            ` · Interjornada: ${a.restMinutes !== null ? formatMinutes(Math.max(0, a.restMinutes)) : "< 11h"} de descanso`}
                        </>
                      );
                    })()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="timesheet-print-totals">
            <p><strong>Totais do período:</strong> {summaryLine}</p>
            <p><strong>Banco de horas:</strong> {balanceLine}</p>
            {alertLine && <p><strong>Alertas:</strong> {alertLine}</p>}
          </div>
          <div className="payslip-print-footer">
            Página 1 de {printJob.totalPages ?? 1}
          </div>
        </div>,
        document.body,
      )}
    </Card>
  );
}
