// Folha de ponto de cada funcionário (pedido de Luis, 21/12/2026):
// dias do período com entrada/intervalo/saída, esperado x realizado,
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
import { formatRegistration } from "@/lib/hrSalary";
import {
  SUMMARY_STATUS_LABEL, formatDateBR, formatMinutes, formatTime, todaySaoPaulo,
  type SummaryStatus,
} from "@/lib/timeClock";
import {
  expiryStatus, formatBankMinutes, timeBankBalance, type TimeBankEntry,
} from "@/lib/timeBank";
import { competenceLabel } from "@/lib/timeBankCycle";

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
  is_complete: boolean;
  is_absent: boolean;
}

const BANK_COLUMNS =
  "id,employee_id,entry_date,kind,minutes,source,source_ref,reason,expires_at,created_at," +
  "apuration_year,apuration_month,target_year,target_month";
const BANK_COLUMNS_OLD =
  "id,employee_id,entry_date,kind,minutes,source,source_ref,reason,expires_at,created_at";

export function TimesheetPanel({
  companyId,
  companyName,
  employees,
  fixedEmployeeId,
}: {
  companyId: string;
  companyName: string;
  employees: TimesheetEmployee[];
  /** Funcionário logado vendo a própria folha: sem seletor. */
  fixedEmployeeId?: string;
}) {
  const { toast } = useToast();
  const today = todaySaoPaulo();
  const [employeeId, setEmployeeId] = useState(fixedEmployeeId ?? "");
  const [start, setStart] = useState(`${today.slice(0, 8)}01`);
  const [end, setEnd] = useState(today);
  const [days, setDays] = useState<DaySummary[]>([]);
  const [bank, setBank] = useState<TimeBankEntry[]>([]);
  const [bankMissing, setBankMissing] = useState(false);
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
    const [summaryRes, bankRes] = await Promise.all([
      supabase.from("hr_time_clock_daily_summaries")
        .select("work_date,status,clock_in_at,break_start_at,break_end_at,clock_out_at," +
          "worked_minutes,break_minutes,expected_minutes,late_minutes,early_leave_minutes," +
          "overtime_minutes,overtime_pay_mode,is_complete,is_absent")
        .eq("company_id", companyId).eq("employee_id", employeeId)
        .gte("work_date", start).lte("work_date", end)
        .order("work_date", { ascending: true }),
      supabase.from("hr_time_bank_entries")
        .select(BANK_COLUMNS)
        .eq("company_id", companyId).eq("employee_id", employeeId)
        .order("entry_date", { ascending: true }),
    ]);
    if (summaryRes.error) {
      toast({
        title: "Folha de ponto indisponível",
        description: summaryRes.error.message,
        variant: "destructive",
      });
    }
    setDays((summaryRes.data || []) as unknown as DaySummary[]);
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
    setLoading(false);
  }, [companyId, employeeId, start, end, toast]);

  useEffect(() => { void load(); }, [load]);

  const employee = employees.find((e) => e.id === employeeId);
  const totals = useMemo(() => {
    const sum = (fn: (d: DaySummary) => number) => days.reduce((s, d) => s + fn(d), 0);
    return {
      worked: sum((d) => d.worked_minutes ?? 0),
      expected: sum((d) => d.expected_minutes ?? 0),
      late: sum((d) => d.late_minutes),
      early: sum((d) => d.early_leave_minutes),
      overtimeMoney: sum((d) => (d.overtime_pay_mode === "money" ? d.overtime_minutes : 0)),
      overtimeBank: sum((d) => (d.overtime_pay_mode === "bank" ? d.overtime_minutes : 0)),
      absences: days.filter((d) => d.is_absent).length,
      daysOff: days.filter((d) => d.status === "day_off").length,
      incomplete: days.filter((d) => d.status === "incomplete").length,
    };
  }, [days]);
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
      Trabalhado {formatMinutes(totals.worked)} de {formatMinutes(totals.expected)} esperado ·
      atraso {formatMinutes(totals.late)} · saída antecipada {formatMinutes(totals.early)} ·
      hora extra em dinheiro {formatBankMinutes(totals.overtimeMoney)} ·
      hora extra em banco {formatBankMinutes(totals.overtimeBank)} ·
      {totals.absences} falta(s) · {totals.daysOff} folga(s)
      {totals.incomplete > 0 ? ` · ${totals.incomplete} dia(s) incompleto(s)` : ""}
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
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <FileClock className="h-5 w-5" /> Folha de ponto
        </CardTitle>
        <CardDescription>
          {fixedEmployeeId
            ? "Sua folha de ponto do período, com saldo de horas. Imprima ou salve em PDF."
            : "Folha de ponto de cada funcionário no período, com saldo de horas e impressão."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-end gap-3">
          {!fixedEmployeeId && (
            <div className="min-w-56 flex-1">
              <Label>Funcionário</Label>
              <Select value={employeeId} onValueChange={setEmployeeId}>
                <SelectTrigger><SelectValue placeholder="Selecione" /></SelectTrigger>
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
          <div>
            <Label>De</Label>
            <Input type="date" value={start} onChange={(e) => setStart(e.target.value)} />
          </div>
          <div>
            <Label>Até</Label>
            <Input type="date" value={end} onChange={(e) => setEnd(e.target.value)} />
          </div>
          <Button onClick={print} disabled={loading || printJob !== null || !employeeId}>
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
        <p className="text-sm text-muted-foreground">{summaryLine}</p>
        <p className="text-sm text-muted-foreground">{balanceLine}</p>

        {loading ? (
          <p className="text-sm text-muted-foreground">Carregando folha de ponto...</p>
        ) : days.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nenhum registro de ponto neste período para este funcionário.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Dia</TableHead>
                  <TableHead>Entrada</TableHead>
                  <TableHead>Intervalo</TableHead>
                  <TableHead>Saída</TableHead>
                  <TableHead>Esperado</TableHead>
                  <TableHead>Realizado</TableHead>
                  <TableHead>Atraso</TableHead>
                  <TableHead>Saída ant.</TableHead>
                  <TableHead>Hora extra</TableHead>
                  <TableHead>Situação</TableHead>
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
                    <TableCell>{d.late_minutes > 0 ? formatMinutes(d.late_minutes) : "—"}</TableCell>
                    <TableCell>{d.early_leave_minutes > 0 ? formatMinutes(d.early_leave_minutes) : "—"}</TableCell>
                    <TableCell>
                      {d.overtime_minutes > 0
                        ? `${formatBankMinutes(d.overtime_minutes)} (${d.overtime_pay_mode === "bank" ? "banco" : "dinheiro"})`
                        : "—"}
                    </TableCell>
                    <TableCell>{SUMMARY_STATUS_LABEL[d.status] ?? d.status}</TableCell>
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
                <th>Esperado</th><th>Realizado</th><th>Atraso</th>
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
                  <td>{d.late_minutes > 0 ? formatMinutes(d.late_minutes) : "—"}</td>
                  <td>{d.early_leave_minutes > 0 ? formatMinutes(d.early_leave_minutes) : "—"}</td>
                  <td>{d.overtime_minutes > 0
                    ? `${formatBankMinutes(d.overtime_minutes)} (${d.overtime_pay_mode === "bank" ? "banco" : "dinheiro"})`
                    : "—"}</td>
                  <td>{SUMMARY_STATUS_LABEL[d.status] ?? d.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="timesheet-print-totals">
            <p><strong>Totais do período:</strong> {summaryLine}</p>
            <p><strong>Banco de horas:</strong> {balanceLine}</p>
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
