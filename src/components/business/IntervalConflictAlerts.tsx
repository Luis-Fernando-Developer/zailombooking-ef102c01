import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import {
  DEFAULT_INTERVAL_CONFLICT_MESSAGE,
  detectIntervalConflicts,
  hhmmToMinutes,
  minutesToHHMM,
  renderIntervalConflictMessage,
  type IntervalConflict,
} from "@/lib/intervalConflict";
import {
  AlertTriangle,
  ArrowRight,
  BellRing,
  CalendarClock,
  Check,
  Clock,
  Loader2,
  RefreshCw,
  Settings2,
  UserCheck,
  UserRound,
} from "lucide-react";

// =====================================================================
// Alerta de conflito intervalo x atendimento (2296).
// Desenho aprovado por Luis em 2026-12-17: o intervalo programado
// NÃO encolhe; se o atendimento anterior invade o intervalo, ele
// desliza inteiro, o próximo cliente ganha nova previsão, é avisado
// (WhatsApp/e-mail quando houver canal) e pode esperar, remarcar ou
// passar para outro funcionário livre. Sem canal, a recepcionista
// avisa pessoalmente e registra a decisão aqui.
//
// Como plugar (tela de agendamentos):
//   import { IntervalConflictAlerts } from "@/components/business/IntervalConflictAlerts";
//   <IntervalConflictAlerts companyId={company.id} slug={slug} />
//
// Detecção: roda ao abrir a tela e a cada 60s com ela aberta,
// cruzando os bookings de hoje com schedule_entries.break_start/
// break_end da escala aprovada. Não é tempo real de servidor: se
// ninguém estiver com a tela aberta, o aviso sai na próxima abertura
// (o registro em booking_interval_alerts impede repetir o envio).
// =====================================================================

export interface IntervalConflictAlertsProps {
  companyId: string;
  slug?: string;
}

interface Settings {
  enabled: boolean;
  notify_whatsapp: boolean;
  notify_email: boolean;
  message_template: string;
}

const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  notify_whatsapp: true,
  notify_email: true,
  message_template: DEFAULT_INTERVAL_CONFLICT_MESSAGE,
};

interface EnrichedConflict {
  conflict: IntervalConflict;
  employeeId: string;
  employeeName: string;
  causing: any;
  affected: any;
  alert: any | null;
}

interface Candidate {
  id: string;
  name: string;
  available: boolean;
  reason?: string;
}

function spToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function spNowMinutes(): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Sao_Paulo",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

/** Minutos (America/Sao_Paulo) de um timestamptz, se for de hoje. */
function spMinutesToday(iso: string | null | undefined, today: string): number | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
  if (day !== today) return null;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Sao_Paulo",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

function bookingStartMinutes(booking: any, today: string): number | null {
  const literal = hhmmToMinutes(booking?.booking_time);
  if (literal != null) return literal;
  return spMinutesToday(booking?.start_time, today);
}

function bookingDurationMinutes(booking: any): number {
  const duration = Number(
    booking?.duration_minutes ?? booking?.service?.duration_minutes ?? 30,
  );
  return Number.isFinite(duration) && duration > 0 ? duration : 30;
}

const DECISION_LABEL: Record<string, string> = {
  waiting: "Cliente vai esperar a nova previsão",
  rescheduled: "Remarcado",
  reassigned: "Passado para outro funcionário",
};

export function IntervalConflictAlerts({ companyId, slug }: IntervalConflictAlertsProps) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [companyName, setCompanyName] = useState("");
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [draft, setDraft] = useState<Settings>(DEFAULT_SETTINGS);
  const [showSettings, setShowSettings] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [conflicts, setConflicts] = useState<EnrichedConflict[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [rescheduleInputs, setRescheduleInputs] = useState<
    Record<string, { date: string; time: string }>
  >({});
  const [candidates, setCandidates] = useState<
    Record<string, { loading: boolean; list: Candidate[]; selected: string }>
  >({});
  const userIdRef = useRef<string | null>(null);
  const showSettingsRef = useRef(false);
  showSettingsRef.current = showSettings;
  void slug; // reservado para link da área do cliente; detecção usa companyId
  const loadingRef = useRef(false);

  const notifyAlert = useCallback(
    async (item: EnrichedConflict, currentSettings: Settings, company: string) => {
      const alert = item.alert;
      if (!alert || alert.decision) return;
      if (alert.notify_status !== "pending") return;

      // Trava de envio: só quem virar pending -> sending envia.
      const { data: claimed } = await supabase
        .from("booking_interval_alerts")
        .update({ notify_status: "sending" })
        .eq("id", alert.id)
        .eq("notify_status", "pending")
        .select("*")
        .maybeSingle();
      if (!claimed) return;

      const client = item.affected?.client ?? {};
      const channels: Array<"whatsapp" | "email"> = [];
      if (currentSettings.notify_whatsapp && client.phone) channels.push("whatsapp");
      if (currentSettings.notify_email && client.email) channels.push("email");

      const message = renderIntervalConflictMessage(currentSettings.message_template, {
        nome: client.name ?? "cliente",
        hora: minutesToHHMM(item.conflict.affectedOriginalStartMinutes),
        nova_hora: minutesToHHMM(item.conflict.affectedForecastStartMinutes),
        funcionario: item.employeeName,
        empresa: company || "nossa empresa",
      });

      if (channels.length === 0) {
        await supabase
          .from("booking_interval_alerts")
          .update({
            notify_status: "no_channel",
            notify_error: client.phone || client.email
              ? "Canais de aviso desligados na configuração"
              : "Cliente sem telefone/e-mail cadastrado",
            message_sent: message,
          })
          .eq("id", alert.id);
        return;
      }

      try {
        const { data, error } = await supabase.functions.invoke("notify-booking-change", {
          body: {
            booking_id: item.affected.id,
            change_type: "delay_notice",
            message,
            channels,
            reason: item.conflict.reason,
          },
        });
        if (error) throw error;
        const whatsappOk = Boolean((data as any)?.whatsapp?.ok);
        const emailOk = Boolean((data as any)?.email?.ok);
        const sentChannels = [
          whatsappOk ? "whatsapp" : null,
          emailOk ? "email" : null,
        ].filter(Boolean) as string[];
        if (sentChannels.length > 0) {
          await supabase
            .from("booking_interval_alerts")
            .update({
              notify_status: "sent",
              notify_channel: sentChannels.join("+"),
              notified_at: new Date().toISOString(),
              notify_error: null,
              message_sent: message,
            })
            .eq("id", alert.id);
        } else {
          const errors = [
            channels.includes("whatsapp")
              ? `WhatsApp: ${(data as any)?.whatsapp?.error ?? "falhou"}`
              : null,
            channels.includes("email")
              ? `E-mail: ${(data as any)?.email?.error ?? "falhou"}`
              : null,
          ].filter(Boolean).join("; ");
          await supabase
            .from("booking_interval_alerts")
            .update({
              notify_status: "failed",
              notify_error: errors || "Nenhum canal confirmou o envio",
              message_sent: message,
            })
            .eq("id", alert.id);
        }
      } catch (err: any) {
        await supabase
          .from("booking_interval_alerts")
          .update({
            notify_status: "failed",
            notify_error: err?.message || "Falha ao chamar o aviso",
            message_sent: message,
          })
          .eq("id", alert.id);
      }
    },
    [],
  );

  const load = useCallback(async () => {
    if (!companyId || loadingRef.current) return;
    loadingRef.current = true;
    try {
      const today = spToday();
      const nowMinutes = spNowMinutes();

      if (!userIdRef.current) {
        const { data } = await supabase.auth.getUser();
        userIdRef.current = data?.user?.id ?? null;
      }

      const [companyRes, settingsRes] = await Promise.all([
        supabase.from("companies").select("name").eq("id", companyId).maybeSingle(),
        supabase
          .from("company_interval_conflict_settings")
          .select("enabled, notify_whatsapp, notify_email, message_template")
          .eq("company_id", companyId)
          .maybeSingle(),
      ]);
      if (settingsRes.error) {
        // Migration 2296 ainda não aplicada: não polui a tela.
        console.error("[IntervalConflictAlerts] settings:", settingsRes.error);
        setUnavailable(true);
        return;
      }
      const company = companyRes.data?.name ?? "";
      const currentSettings: Settings = settingsRes.data
        ? { ...DEFAULT_SETTINGS, ...settingsRes.data }
        : DEFAULT_SETTINGS;
      setCompanyName(company);
      setSettings(currentSettings);
      if (!showSettingsRef.current) setDraft(currentSettings);

      if (!currentSettings.enabled) {
        setConflicts([]);
        return;
      }

      const { data: bookings, error: bookingsError } = await supabase
        .from("bookings")
        .select(
          "id, company_id, employee_id, client_id, service_id, booking_date, booking_time, start_time, duration_minutes, booking_status, client:clients(id, name, phone, email), employee:employees(id, name), service:services(id, name, duration_minutes)",
        )
        .eq("company_id", companyId)
        .eq("booking_date", today)
        .in("booking_status", ["pending", "confirmed", "completed"])
        .not("employee_id", "is", null);
      if (bookingsError) throw bookingsError;

      const { data: entries, error: entriesError } = await supabase
        .from("schedule_entries")
        .select(
          "employee_id, break_start, break_end, entry_type, origin, schedule:schedules!inner(tenant_id, status)",
        )
        .eq("entry_date", today)
        .eq("schedule.tenant_id", companyId)
        .in("schedule.status", ["approved", "partially_approved"])
        .not("break_start", "is", null)
        .not("break_end", "is", null);
      if (entriesError) throw entriesError;

      // [2318] Autônomo não tem entry de escala: o intervalo dele é
      // o da disponibilidade do dia, com o mesmo alerta (não encolhe).
      const { data: availabilities } = await supabase
        .from("employee_availability")
        .select("employee_id, break_start, break_end, employee:employees!inner(employee_type)")
        .eq("company_id", companyId)
        .eq("available_date", today)
        .eq("employee.employee_type", "autonomo")
        .not("break_start", "is", null)
        .not("break_end", "is", null);

      // Intervalo do dia por funcionário. Se houver mais de uma
      // escala aprovada cobrindo o dia, a entry da escala nova
      // (generated/manual/repeat) ganha da legada.
      const breakByEmployee = new Map<string, { startMinutes: number; endMinutes: number }>();
      const originRank = (origin: string) => (origin === "legacy" ? 0 : 1);
      const sortedEntries = [...(entries ?? [])].sort(
        (a: any, b: any) => originRank(a.origin) - originRank(b.origin),
      );
      for (const entry of sortedEntries as any[]) {
        if (entry.entry_type && entry.entry_type !== "T") continue;
        const start = hhmmToMinutes(entry.break_start);
        const end = hhmmToMinutes(entry.break_end);
        if (start == null || end == null) continue;
        breakByEmployee.set(entry.employee_id, { startMinutes: start, endMinutes: end });
      }
      for (const avail of (availabilities ?? []) as any[]) {
        const start = hhmmToMinutes(avail.break_start);
        const end = hhmmToMinutes(avail.break_end);
        if (start == null || end == null || end <= start) continue;
        breakByEmployee.set(avail.employee_id, { startMinutes: start, endMinutes: end });
      }

      // Fim real de quem já concluiu: hora em que a conclusão foi
      // registrada (2294). Sem essa tabela/registro, vale o fim
      // previsto ou "agora" para quem ainda está em atendimento.
      const completedIds = (bookings ?? [])
        .filter((b: any) => b.booking_status === "completed")
        .map((b: any) => b.id);
      const actualEndByBooking = new Map<string, number>();
      if (completedIds.length > 0) {
        const { data: confirmations } = await supabase
          .from("booking_completion_confirmations")
          .select("booking_id, requested_at")
          .in("booking_id", completedIds);
        for (const row of confirmations ?? []) {
          const minutes = spMinutesToday((row as any).requested_at, today);
          if (minutes != null) actualEndByBooking.set((row as any).booking_id, minutes);
        }
      }

      const bookingsByEmployee = new Map<string, any[]>();
      for (const booking of bookings ?? []) {
        const list = bookingsByEmployee.get((booking as any).employee_id) ?? [];
        list.push(booking);
        bookingsByEmployee.set((booking as any).employee_id, list);
      }

      const detected: EnrichedConflict[] = [];
      for (const [employeeId, employeeBookings] of bookingsByEmployee) {
        const breakWindow = breakByEmployee.get(employeeId);
        if (!breakWindow) continue;
        const inputs = employeeBookings
          .map((booking: any) => {
            const start = bookingStartMinutes(booking, today);
            if (start == null) return null;
            return {
              id: booking.id,
              startMinutes: start,
              durationMinutes: bookingDurationMinutes(booking),
              status: booking.booking_status,
              actualEndMinutes: actualEndByBooking.get(booking.id) ?? null,
            };
          })
          .filter(Boolean) as any[];
        for (const conflict of detectIntervalConflicts(inputs, breakWindow, nowMinutes)) {
          const causing = employeeBookings.find((b: any) => b.id === conflict.causingBookingId);
          const affected = employeeBookings.find((b: any) => b.id === conflict.affectedBookingId);
          if (!causing || !affected) continue;
          detected.push({
            conflict,
            employeeId,
            employeeName: affected.employee?.name ?? causing.employee?.name ?? "Funcionário",
            causing,
            affected,
            alert: null,
          });
        }
      }

      if (detected.length === 0) {
        setConflicts([]);
        return;
      }

      // Registra/atualiza o alerta de cada afetado (UNIQUE por
      // booking+tipo) e dispara o aviso de quem ainda está pending.
      const { data: existingAlerts, error: alertsError } = await supabase
        .from("booking_interval_alerts")
        .select("*")
        .eq("company_id", companyId)
        .eq("break_date", today)
        .in("booking_id", detected.map((d) => d.affected.id));
      if (alertsError) throw alertsError;
      const alertByBooking = new Map<string, any>(
        (existingAlerts ?? []).map((a: any) => [a.booking_id, a]),
      );

      for (const item of detected) {
        const c = item.conflict;
        const fields = {
          company_id: companyId,
          booking_id: item.affected.id,
          alert_type: "interval_conflict",
          employee_id: item.employeeId,
          causing_booking_id: item.causing.id,
          break_date: today,
          scheduled_break_start: `${minutesToHHMM(c.scheduledBreakStartMinutes)}:00`,
          scheduled_break_end: `${minutesToHHMM(c.scheduledBreakEndMinutes)}:00`,
          pushed_break_start: `${minutesToHHMM(c.pushedBreakStartMinutes)}:00`,
          pushed_return: `${minutesToHHMM(c.pushedReturnMinutes)}:00`,
          original_start: `${minutesToHHMM(c.affectedOriginalStartMinutes)}:00`,
          forecast_start: `${minutesToHHMM(c.affectedForecastStartMinutes)}:00`,
          delay_minutes: c.delayMinutes,
        };
        let alert = alertByBooking.get(item.affected.id) ?? null;
        if (!alert) {
          const { data: inserted, error: insertError } = await supabase
            .from("booking_interval_alerts")
            .insert(fields)
            .select("*")
            .maybeSingle();
          if (insertError) {
            // Outra tela registrou primeiro (unique): relê a linha.
            const { data: reread } = await supabase
              .from("booking_interval_alerts")
              .select("*")
              .eq("booking_id", item.affected.id)
              .eq("alert_type", "interval_conflict")
              .maybeSingle();
            alert = reread ?? null;
          } else {
            alert = inserted;
          }
        } else if (
          !alert.decision &&
          hhmmToMinutes(alert.forecast_start) !== c.affectedForecastStartMinutes
        ) {
          // Atraso cresceu: atualiza a foto, sem reenviar aviso.
          const { data: updated } = await supabase
            .from("booking_interval_alerts")
            .update(fields)
            .eq("id", alert.id)
            .select("*")
            .maybeSingle();
          if (updated) alert = updated;
        }
        item.alert = alert;
      }

      setConflicts(detected);
      for (const item of detected) {
        await notifyAlert(item, currentSettings, company);
      }
      // Recarrega o estado dos avisos depois de enviar.
      const { data: refreshed } = await supabase
        .from("booking_interval_alerts")
        .select("*")
        .eq("company_id", companyId)
        .eq("break_date", today)
        .in("booking_id", detected.map((d) => d.affected.id));
      if (refreshed) {
        const byBooking = new Map<string, any>(
          refreshed.map((a: any) => [a.booking_id, a]),
        );
        setConflicts((prev) =>
          prev.map((item) => ({ ...item, alert: byBooking.get(item.affected.id) ?? item.alert })),
        );
      }
    } catch (err) {
      console.error("[IntervalConflictAlerts] load:", err);
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [companyId, notifyAlert]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    return () => window.clearInterval(timer);
  }, [load]);

  async function saveSettings() {
    if (savingSettings) return;
    setSavingSettings(true);
    try {
      const { data: userData } = await supabase.auth.getUser();
      const { error } = await supabase
        .from("company_interval_conflict_settings")
        .upsert(
          {
            company_id: companyId,
            enabled: draft.enabled,
            notify_whatsapp: draft.notify_whatsapp,
            notify_email: draft.notify_email,
            message_template: draft.message_template.trim() || DEFAULT_INTERVAL_CONFLICT_MESSAGE,
            updated_by: userData?.user?.id ?? null,
          },
          { onConflict: "company_id" },
        );
      if (error) throw error;
      setSettings(draft);
      toast({ title: "Configuração salva", description: "Mensagem e canais do aviso atualizados." });
      void load();
    } catch (err: any) {
      toast({
        title: "Não foi possível salvar",
        description: err?.message || "Só o gestor pode editar esta configuração.",
        variant: "destructive",
      });
    } finally {
      setSavingSettings(false);
    }
  }

  async function recordDecision(
    item: EnrichedConflict,
    decision: "waiting" | "rescheduled" | "reassigned",
    extra: Record<string, unknown> = {},
  ) {
    if (!item.alert) return;
    const { error } = await supabase
      .from("booking_interval_alerts")
      .update({
        decision,
        decision_by: userIdRef.current,
        decision_at: new Date().toISOString(),
        ...extra,
      })
      .eq("id", item.alert.id);
    if (error) throw error;
  }

  async function handleWait(item: EnrichedConflict) {
    const key = `wait-${item.affected.id}`;
    if (busyKey) return;
    setBusyKey(key);
    try {
      await recordDecision(item, "waiting", {
        decision_notes: `Aceitou esperar até ${minutesToHHMM(item.conflict.affectedForecastStartMinutes)}`,
      });
      toast({ title: "Registrado", description: "Cliente vai esperar a nova previsão." });
      await load();
    } catch (err: any) {
      toast({ title: "Erro", description: err?.message || "Falha ao registrar.", variant: "destructive" });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleReschedule(item: EnrichedConflict) {
    const key = `reschedule-${item.affected.id}`;
    if (busyKey) return;
    const input = rescheduleInputs[item.affected.id] ?? {
      date: spToday(),
      time: minutesToHHMM(item.conflict.affectedForecastStartMinutes),
    };
    if (!input.date || !input.time) return;
    setBusyKey(key);
    try {
      const start = input.time.length === 5 ? `${input.time}:00` : input.time;
      if (item.affected.service_id) {
        const { data: ok, error: gateError } = await supabase.rpc("is_slot_available", {
          p_company: companyId,
          p_employee: item.employeeId,
          p_service: item.affected.service_id,
          p_date: input.date,
          p_start: start,
          p_ignore_booking: item.affected.id,
        });
        if (gateError) throw gateError;
        if (!ok) {
          toast({
            title: "Horário indisponível",
            description: "Esse horário não está livre na escala atual (ausência, folga, intervalo ou conflito).",
            variant: "destructive",
          });
          return;
        }
      }
      const previous = { ...item.affected };
      const { error } = await supabase
        .from("bookings")
        .update({ booking_date: input.date, booking_time: start })
        .eq("id", item.affected.id);
      if (error) throw error;
      const current = { ...item.affected, booking_date: input.date, booking_time: start };
      await supabase.from("booking_history").insert({
        booking_id: item.affected.id,
        change_type: "reschedule",
        old_data: previous,
        new_data: current,
      });
      supabase.functions
        .invoke("notify-booking-change", {
          body: { booking_id: item.affected.id, change_type: "reschedule", previous, current },
        })
        .catch((err) => console.error("notify failed", err));
      await recordDecision(item, "rescheduled", {
        new_booking_date: input.date,
        new_start_time: start,
      });
      toast({ title: "Remarcado", description: `Novo horário: ${input.date} às ${input.time}.` });
      await load();
    } catch (err: any) {
      toast({ title: "Erro", description: err?.message || "Falha ao remarcar.", variant: "destructive" });
    } finally {
      setBusyKey(null);
    }
  }

  async function loadCandidates(item: EnrichedConflict) {
    const bookingId = item.affected.id;
    setCandidates((prev) => ({
      ...prev,
      [bookingId]: { loading: true, list: [], selected: "" },
    }));
    try {
      let eligibleIds: string[] | null = null;
      if (item.affected.service_id) {
        const { data: es } = await supabase
          .from("employee_services")
          .select("employee_id")
          .eq("service_id", item.affected.service_id);
        eligibleIds = (es ?? [])
          .map((r: any) => r.employee_id)
          .filter((id: string) => id && id !== item.employeeId);
      }
      let query = supabase
        .from("employees")
        .select("id, name")
        .eq("company_id", companyId)
        .eq("is_active", true)
        .neq("id", item.employeeId);
      if (eligibleIds) {
        if (eligibleIds.length === 0) {
          setCandidates((prev) => ({
            ...prev,
            [bookingId]: { loading: false, list: [], selected: "" },
          }));
          return;
        }
        query = query.in("id", eligibleIds);
      }
      const { data: employees } = await query;
      const list: Candidate[] = [];
      for (const employee of employees ?? []) {
        if (!item.affected.service_id) {
          list.push({ id: employee.id, name: employee.name, available: true, reason: "Combo: confira a agenda" });
          continue;
        }
        try {
          const { data: ok, error: gateError } = await supabase.rpc("is_slot_available", {
            p_company: companyId,
            p_employee: employee.id,
            p_service: item.affected.service_id,
            p_date: item.affected.booking_date,
            p_start: `${minutesToHHMM(item.conflict.affectedOriginalStartMinutes)}:00`,
            p_ignore_booking: item.affected.id,
          });
          if (gateError) throw gateError;
          list.push({
            id: employee.id,
            name: employee.name,
            available: Boolean(ok),
            reason: ok ? undefined : "Sem disponibilidade no horário",
          });
        } catch {
          list.push({ id: employee.id, name: employee.name, available: false, reason: "Erro ao checar agenda" });
        }
      }
      list.sort((a, b) => Number(b.available) - Number(a.available));
      setCandidates((prev) => ({
        ...prev,
        [bookingId]: { loading: false, list, selected: "" },
      }));
    } catch (err) {
      console.error(err);
      setCandidates((prev) => ({
        ...prev,
        [bookingId]: { loading: false, list: [], selected: "" },
      }));
    }
  }

  async function handleReassign(item: EnrichedConflict) {
    const key = `reassign-${item.affected.id}`;
    const selectedId = candidates[item.affected.id]?.selected;
    if (busyKey || !selectedId) return;
    setBusyKey(key);
    try {
      if (item.affected.service_id) {
        const { data: ok, error: gateError } = await supabase.rpc("is_slot_available", {
          p_company: companyId,
          p_employee: selectedId,
          p_service: item.affected.service_id,
          p_date: item.affected.booking_date,
          p_start: `${minutesToHHMM(item.conflict.affectedOriginalStartMinutes)}:00`,
          p_ignore_booking: item.affected.id,
        });
        if (gateError) throw gateError;
        if (!ok) {
          toast({
            title: "Horário indisponível",
            description: "A escala do profissional não permite esse horário.",
            variant: "destructive",
          });
          return;
        }
      }
      const selected = candidates[item.affected.id]?.list.find((c) => c.id === selectedId);
      const previous = { ...item.affected };
      const { error } = await supabase
        .from("bookings")
        .update({ employee_id: selectedId })
        .eq("id", item.affected.id);
      if (error) throw error;
      const current = {
        ...item.affected,
        employee_id: selectedId,
        employee: selected ? { name: selected.name } : item.affected.employee,
      };
      await supabase.from("booking_history").insert({
        booking_id: item.affected.id,
        change_type: "reallocation",
        old_data: previous,
        new_data: current,
      });
      supabase.functions
        .invoke("notify-booking-change", {
          body: { booking_id: item.affected.id, change_type: "reallocation", previous, current },
        })
        .catch((err) => console.error("notify failed", err));
      await recordDecision(item, "reassigned", { new_employee_id: selectedId });
      toast({ title: "Realocado", description: "Agendamento passado para o outro profissional." });
      await load();
    } catch (err: any) {
      toast({ title: "Erro", description: err?.message || "Falha ao realocar.", variant: "destructive" });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleManualNotice(item: EnrichedConflict, mode: "resend" | "in_person") {
    const key = `notice-${item.affected.id}`;
    if (busyKey || !item.alert) return;
    setBusyKey(key);
    try {
      if (mode === "in_person") {
        const { error } = await supabase
          .from("booking_interval_alerts")
          .update({
            notify_status: "sent",
            notify_channel: "in_person",
            notified_at: new Date().toISOString(),
            notify_error: null,
          })
          .eq("id", item.alert.id);
        if (error) throw error;
        toast({ title: "Registrado", description: "Aviso pessoal registrado." });
      } else {
        const { error } = await supabase
          .from("booking_interval_alerts")
          .update({ notify_status: "pending", notify_error: null })
          .eq("id", item.alert.id);
        if (error) throw error;
        await notifyAlert(
          { ...item, alert: { ...item.alert, notify_status: "pending" } },
          settings,
          companyName,
        );
      }
      await load();
    } catch (err: any) {
      toast({ title: "Erro", description: err?.message || "Falha no aviso.", variant: "destructive" });
    } finally {
      setBusyKey(null);
    }
  }

  if (unavailable) return null;
  if (loading && conflicts.length === 0) return null;

  const openConflicts = conflicts.filter((item) => !item.alert?.decision);

  return (
    <Card className="border-amber-500/40">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <AlertTriangle className="h-5 w-5 text-amber-500" />
            Conflito intervalo × atendimento
            {openConflicts.length > 0 && (
              <Badge variant="destructive">{openConflicts.length} em aberto</Badge>
            )}
          </CardTitle>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => void load()} disabled={loading}>
              <RefreshCw className={`mr-1 h-4 w-4 ${loading ? "animate-spin" : ""}`} />
              Atualizar
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setDraft(settings);
                setShowSettings((value) => !value);
              }}
            >
              <Settings2 className="mr-1 h-4 w-4" />
              Mensagem
            </Button>
          </div>
        </div>
        <CardDescription>
          {settings.enabled
            ? conflicts.length === 0
              ? "Nenhum conflito hoje: nenhum atendimento invadiu o intervalo empurrando o próximo cliente."
              : "O intervalo não encolhe: ele desliza inteiro e o próximo cliente ganha nova previsão."
            : "Alerta desligado na configuração da empresa."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {showSettings && (
          <div className="space-y-3 rounded-lg border p-3">
            <div className="flex flex-wrap items-center gap-4">
              <label className="flex items-center gap-2 text-sm">
                <Switch
                  checked={draft.enabled}
                  onCheckedChange={(value) => setDraft((prev) => ({ ...prev, enabled: value }))}
                />
                Alerta ligado
              </label>
              <label className="flex items-center gap-2 text-sm">
                <Switch
                  checked={draft.notify_whatsapp}
                  onCheckedChange={(value) =>
                    setDraft((prev) => ({ ...prev, notify_whatsapp: value }))
                  }
                />
                Avisar por WhatsApp
              </label>
              <label className="flex items-center gap-2 text-sm">
                <Switch
                  checked={draft.notify_email}
                  onCheckedChange={(value) =>
                    setDraft((prev) => ({ ...prev, notify_email: value }))
                  }
                />
                Avisar por e-mail
              </label>
            </div>
            <div className="space-y-1">
              <Label htmlFor="interval-conflict-message">Mensagem ao cliente</Label>
              <Textarea
                id="interval-conflict-message"
                rows={4}
                value={draft.message_template}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, message_template: event.target.value }))
                }
              />
              <p className="text-xs text-muted-foreground">
                Campos preenchidos pelo sistema: {"{nome}"} {"{hora}"} {"{nova_hora}"}{" "}
                {"{funcionario}"} {"{empresa}"}
              </p>
            </div>
            <Button onClick={() => void saveSettings()} disabled={savingSettings}>
              {savingSettings ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Check className="mr-2 h-4 w-4" />
              )}
              {savingSettings ? "Salvando..." : "Salvar configuração"}
            </Button>
          </div>
        )}

        {conflicts.map((item) => (
          <ConflictBlock
            key={item.affected.id}
            item={item}
            busyKey={busyKey}
            rescheduleInput={
              rescheduleInputs[item.affected.id] ?? {
                date: spToday(),
                time: minutesToHHMM(item.conflict.affectedForecastStartMinutes),
              }
            }
            onRescheduleInputChange={(value) =>
              setRescheduleInputs((prev) => ({ ...prev, [item.affected.id]: value }))
            }
            candidateState={candidates[item.affected.id]}
            onLoadCandidates={() => void loadCandidates(item)}
            onSelectCandidate={(selected) =>
              setCandidates((prev) => ({
                ...prev,
                [item.affected.id]: {
                  loading: prev[item.affected.id]?.loading ?? false,
                  list: prev[item.affected.id]?.list ?? [],
                  selected,
                },
              }))
            }
            onWait={() => void handleWait(item)}
            onReschedule={() => void handleReschedule(item)}
            onReassign={() => void handleReassign(item)}
            onManualNotice={(mode) => void handleManualNotice(item, mode)}
          />
        ))}
      </CardContent>
    </Card>
  );
}

function TimelineRow({
  label,
  rangeStart,
  rangeEnd,
  segments,
}: {
  label: string;
  rangeStart: number;
  rangeEnd: number;
  segments: Array<{ start: number; end: number; className: string; title: string }>;
}) {
  const span = Math.max(1, rangeEnd - rangeStart);
  return (
    <div className="space-y-1">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="relative h-5 rounded bg-muted">
        {segments.map((segment, index) => {
          const left = ((segment.start - rangeStart) / span) * 100;
          const width = Math.max(2, ((segment.end - segment.start) / span) * 100);
          return (
            <div
              key={index}
              title={segment.title}
              className={`absolute top-0 flex h-5 items-center justify-center overflow-hidden rounded text-[10px] font-medium text-white ${segment.className}`}
              style={{ left: `${left}%`, width: `${width}%` }}
            >
              {segment.title}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ConflictBlock({
  item,
  busyKey,
  rescheduleInput,
  onRescheduleInputChange,
  candidateState,
  onLoadCandidates,
  onSelectCandidate,
  onWait,
  onReschedule,
  onReassign,
  onManualNotice,
}: {
  item: EnrichedConflict;
  busyKey: string | null;
  rescheduleInput: { date: string; time: string };
  onRescheduleInputChange: (value: { date: string; time: string }) => void;
  candidateState?: { loading: boolean; list: Candidate[]; selected: string };
  onLoadCandidates: () => void;
  onSelectCandidate: (id: string) => void;
  onWait: () => void;
  onReschedule: () => void;
  onReassign: () => void;
  onManualNotice: (mode: "resend" | "in_person") => void;
}) {
  const c = item.conflict;
  const alert = item.alert;
  const decided = Boolean(alert?.decision);
  const causingStart = hhmmToMinutes(item.causing?.booking_time) ?? c.scheduledBreakStartMinutes;
  const affectedDuration = bookingDurationMinutes(item.affected);
  const rangeStart = Math.min(causingStart, c.scheduledBreakStartMinutes) - 10;
  const rangeEnd =
    Math.max(c.pushedReturnMinutes, c.affectedForecastStartMinutes + affectedDuration) + 10;

  const noticeLabel = !alert
    ? "Aviso ainda não registrado"
    : alert.notify_status === "sent"
      ? alert.notify_channel === "in_person"
        ? "Cliente avisado pessoalmente pela recepção"
        : `Cliente avisado por ${alert.notify_channel ?? "canal"}${alert.notified_at ? ` às ${new Date(alert.notified_at).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Sao_Paulo" })}` : ""}`
      : alert.notify_status === "no_channel"
        ? `Sem canal para avisar (${alert.notify_error ?? "sem contato"}) — avise pessoalmente`
        : alert.notify_status === "failed"
          ? `Aviso falhou (${alert.notify_error ?? "erro"}) — avise pessoalmente ou tente de novo`
          : "Aviso pendente de envio";

  return (
    <div className="space-y-3 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <UserRound className="h-4 w-4" />
        <span className="font-medium">{item.employeeName}</span>
        <span className="text-muted-foreground">ainda em intervalo, cliente em espera:</span>
        <span className="font-medium">{item.affected?.client?.name ?? "Cliente"}</span>
        <Badge variant="outline">
          <Clock className="mr-1 h-3 w-3" />
          {minutesToHHMM(c.affectedOriginalStartMinutes)}
          <ArrowRight className="mx-1 h-3 w-3" />
          {minutesToHHMM(c.affectedForecastStartMinutes)} (+{c.delayMinutes} min)
        </Badge>
        {decided && <Badge>{DECISION_LABEL[alert.decision] ?? alert.decision}</Badge>}
      </div>
      <p className="text-sm text-muted-foreground">{c.reason}</p>

      <div className="space-y-2">
        <TimelineRow
          label={`Atendimento anterior (${item.causing?.client?.name ?? "cliente"}): previsto até ${minutesToHHMM(c.causingScheduledEndMinutes)}, fim real/estimado ${minutesToHHMM(c.causingEffectiveEndMinutes)}`}
          rangeStart={rangeStart}
          rangeEnd={rangeEnd}
          segments={[
            {
              start: causingStart,
              end: c.causingScheduledEndMinutes,
              className: "bg-blue-500",
              title: `${minutesToHHMM(causingStart)}–${minutesToHHMM(c.causingScheduledEndMinutes)}`,
            },
            ...(c.causingEffectiveEndMinutes > c.causingScheduledEndMinutes
              ? [
                  {
                    start: c.causingScheduledEndMinutes,
                    end: c.causingEffectiveEndMinutes,
                    className: "bg-red-500",
                    title: `+${c.causingEffectiveEndMinutes - c.causingScheduledEndMinutes}min`,
                  },
                ]
              : []),
          ]}
        />
        <TimelineRow
          label={`Intervalo programado ${minutesToHHMM(c.scheduledBreakStartMinutes)}–${minutesToHHMM(c.scheduledBreakEndMinutes)} → empurrado ${minutesToHHMM(c.pushedBreakStartMinutes)}–${minutesToHHMM(c.pushedReturnMinutes)} (${c.breakDurationMinutes} min, não encolhe)`}
          rangeStart={rangeStart}
          rangeEnd={rangeEnd}
          segments={[
            {
              start: c.scheduledBreakStartMinutes,
              end: c.scheduledBreakEndMinutes,
              className: "bg-gray-400",
              title: `${minutesToHHMM(c.scheduledBreakStartMinutes)}–${minutesToHHMM(c.scheduledBreakEndMinutes)}`,
            },
            {
              start: c.pushedBreakStartMinutes,
              end: c.pushedReturnMinutes,
              className: "bg-amber-500",
              title: `${minutesToHHMM(c.pushedBreakStartMinutes)}–${minutesToHHMM(c.pushedReturnMinutes)}`,
            },
          ]}
        />
        <TimelineRow
          label={`Cliente afetado: horário original ${minutesToHHMM(c.affectedOriginalStartMinutes)}, nova previsão ${minutesToHHMM(c.affectedForecastStartMinutes)}`}
          rangeStart={rangeStart}
          rangeEnd={rangeEnd}
          segments={[
            {
              start: c.affectedOriginalStartMinutes,
              end: c.affectedOriginalStartMinutes + affectedDuration,
              className: "bg-gray-400",
              title: minutesToHHMM(c.affectedOriginalStartMinutes),
            },
            {
              start: c.affectedForecastStartMinutes,
              end: c.affectedForecastStartMinutes + affectedDuration,
              className: "bg-green-600",
              title: minutesToHHMM(c.affectedForecastStartMinutes),
            },
          ]}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <BellRing className="h-4 w-4" />
        <span>{noticeLabel}</span>
        {!decided && alert && alert.notify_status !== "sent" && (
          <>
            {(alert.notify_status === "failed" || alert.notify_status === "no_channel") && (
              <Button
                variant="outline"
                size="sm"
                disabled={Boolean(busyKey)}
                onClick={() => onManualNotice("resend")}
              >
                Tentar avisar de novo
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              disabled={Boolean(busyKey)}
              onClick={() => onManualNotice("in_person")}
            >
              Registrar aviso pessoal
            </Button>
          </>
        )}
      </div>

      {!decided && (
        <div className="grid gap-3 md:grid-cols-3">
          <div className="space-y-2 rounded-md border bg-background/60 p-2">
            <p className="text-sm font-medium">Esperar</p>
            <p className="text-xs text-muted-foreground">
              Cliente aceita a nova previsão das {minutesToHHMM(c.affectedForecastStartMinutes)}.
            </p>
            <Button size="sm" disabled={Boolean(busyKey)} onClick={onWait}>
              {busyKey === `wait-${item.affected.id}` ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Check className="mr-2 h-4 w-4" />
              )}
              Registrar aceite
            </Button>
          </div>

          <div className="space-y-2 rounded-md border bg-background/60 p-2">
            <p className="text-sm font-medium">Remarcar</p>
            <div className="flex gap-2">
              <Input
                type="date"
                value={rescheduleInput.date}
                onChange={(event) =>
                  onRescheduleInputChange({ ...rescheduleInput, date: event.target.value })
                }
              />
              <Input
                type="time"
                value={rescheduleInput.time}
                onChange={(event) =>
                  onRescheduleInputChange({ ...rescheduleInput, time: event.target.value })
                }
              />
            </div>
            <Button size="sm" disabled={Boolean(busyKey)} onClick={onReschedule}>
              {busyKey === `reschedule-${item.affected.id}` ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <CalendarClock className="mr-2 h-4 w-4" />
              )}
              Remarcar
            </Button>
          </div>

          <div className="space-y-2 rounded-md border bg-background/60 p-2">
            <p className="text-sm font-medium">Outro funcionário livre</p>
            {!candidateState ? (
              <Button variant="outline" size="sm" disabled={Boolean(busyKey)} onClick={onLoadCandidates}>
                <UserCheck className="mr-2 h-4 w-4" />
                Ver funcionários livres
              </Button>
            ) : candidateState.loading ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" /> Checando agendas...
              </p>
            ) : candidateState.list.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Nenhum outro funcionário executa este serviço.
              </p>
            ) : (
              <>
                <Select value={candidateState.selected} onValueChange={onSelectCandidate}>
                  <SelectTrigger>
                    <SelectValue placeholder="Escolha o funcionário" />
                  </SelectTrigger>
                  <SelectContent>
                    {candidateState.list.map((candidate) => (
                      <SelectItem
                        key={candidate.id}
                        value={candidate.id}
                        disabled={!candidate.available}
                      >
                        {candidate.name}
                        {candidate.available ? " — livre" : ` — ${candidate.reason ?? "ocupado"}`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  size="sm"
                  disabled={Boolean(busyKey) || !candidateState.selected}
                  onClick={onReassign}
                >
                  {busyKey === `reassign-${item.affected.id}` ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <UserCheck className="mr-2 h-4 w-4" />
                  )}
                  Passar para ele(a)
                </Button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
