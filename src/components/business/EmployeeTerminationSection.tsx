import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { supabase } from "@/lib/supabaseClient";
import { syncFlowMembers } from "@/lib/flowMembers";
import { useToast } from "@/hooks/use-toast";
import {
  normalizeNotice,
  noticePeriod,
  noticeReductionWindow,
  resolveNoticeReduction,
  workedNoticeDays,
} from "@/lib/payroll";
import {
  LEGAL_SETTLEMENT_DAYS,
  NOTICE_TYPE_LABEL,
  TERMINATION_TYPE_LABEL,
  canCancelTermination,
  canRehire,
  employeeIsActiveAfterTermination,
  settlementExceedsLegalLimit,
  settlementReleaseDate,
  terminationState,
  terminationStatusForDate,
} from "@/lib/terminationFlow";
import { formatBankMinutes, timeBankBalance, type TimeBankEntry } from "@/lib/timeBank";

interface TerminationRow {
  id: string;
  termination_type: string;
  last_work_date: string;
  notice_type: string;
  notice_days: number;
  notice_reduction_applied: string | null;
  notice_reduction_absence_id: string | null;
  reason: string | null;
  status: string;
  settlement_release_days: number | null;
  settlement_release_date: string | null;
  rehired_at: string | null;
}

const todayISO = () => new Date().toLocaleDateString("en-CA");
const fmt = (iso?: string | null) =>
  iso ? new Date(`${iso.slice(0, 10)}T00:00:00`).toLocaleDateString("pt-BR") : "—";

/**
 * Desligamento do colaborador: programar (data futura) ou imediato,
 * com tipo, motivo, aviso prévio e fechamento do acordo. Cancelar e
 * recontratar revertem o estado sem apagar o histórico.
 * O cálculo da rescisão continua em RH → Holerites → Desligamentos,
 * usando este mesmo registro (employee_terminations).
 */
export function EmployeeTerminationSection({
  employeeId,
  companyId,
  admissionDate,
  onChanged,
}: {
  employeeId: string;
  companyId: string;
  admissionDate?: string | null;
  onChanged: () => void;
}) {
  const { toast } = useToast();
  const [current, setCurrent] = useState<TerminationRow | null>(null);
  const [bankBalance, setBankBalance] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [rehireDate, setRehireDate] = useState(todayISO());
  const [draft, setDraft] = useState({
    mode: "scheduled",
    last_work_date: "",
    termination_type: "dismissal_without_cause",
    reason: "",
    notice_type: "worked",
    notice_days: "",
    notice_reduction_choice: "auto",
    settlement_release_days: String(LEGAL_SETTLEMENT_DAYS),
  });

  const load = useCallback(async () => {
    setLoading(true);
    const { data } = await supabase
      .from("employee_terminations")
      .select("*")
      .eq("employee_id", employeeId)
      .in("status", ["scheduled", "open", "paid"])
      .is("rehired_at", null)
      .order("last_work_date", { ascending: false })
      .limit(1);
    setCurrent((data?.[0] as TerminationRow) || null);
    const { data: bankRows } = await supabase
      .from("hr_time_bank_entries")
      .select("employee_id,entry_date,kind,minutes,source,source_ref,reason,expires_at")
      .eq("company_id", companyId).eq("employee_id", employeeId);
    setBankBalance(bankRows ? timeBankBalance(bankRows as TimeBankEntry[]) : null);
    setLoading(false);
  }, [employeeId, companyId]);

  useEffect(() => { void load(); }, [load]);

  const today = todayISO();
  const state = terminationState({
    status: current?.status,
    lastWorkDate: current?.last_work_date,
    today,
  });
  const releaseDays = Math.max(0, Math.round(Number(draft.settlement_release_days) || 0));
  const overLegal = settlementExceedsLegalLimit(releaseDays);

  const register = async () => {
    const lastWork = draft.mode === "immediate" ? today : draft.last_work_date;
    if (!lastWork) {
      toast({ title: "Informe a data do desligamento", variant: "destructive" });
      return;
    }
    if (draft.mode === "scheduled" && lastWork <= today) {
      toast({
        title: "Data programada precisa ser futura",
        description: "Para desligar hoje, use Desligamento imediato.",
        variant: "destructive",
      });
      return;
    }
    const normalized = normalizeNotice({
      terminationType: draft.termination_type,
      noticeType: draft.notice_type,
      manualDays: draft.notice_days.trim() ? Number(draft.notice_days) : null,
      admissionDate: admissionDate || null,
      lastWorkDate: lastWork,
    });
    const reductionChoice = normalized.noticeType === "worked"
      ? draft.notice_reduction_choice : "auto";
    const reductionApplied = resolveNoticeReduction(
      reductionChoice, normalized.noticeType, draft.termination_type,
    );
    setBusy("register");
    try {
      const { data: auth } = await supabase.auth.getUser();
      let absenceId: string | null = null;
      if (reductionApplied === "last_seven_days") {
        const worked = workedNoticeDays(draft.termination_type, normalized.noticeType, normalized.noticeDays);
        const window = noticeReductionWindow(reductionApplied, lastWork, worked);
        if (window) {
          const { data: absence, error } = await supabase.from("employee_absences")
            .insert({
              company_id: companyId, employee_id: employeeId,
              start_date: window.start, end_date: window.end,
              absence_type: "notice_reduction",
              reason: "Redução do aviso prévio trabalhado: últimos 7 dias corridos (CLT art. 488)",
              created_by: auth.user?.id ?? null,
            }).select("id").single();
          if (error) throw error;
          absenceId = absence.id;
        }
      }
      const worked = workedNoticeDays(draft.termination_type, normalized.noticeType, normalized.noticeDays);
      const period = noticePeriod(lastWork, Math.max(1, worked));
      const { error } = await supabase.from("employee_terminations").insert({
        company_id: companyId,
        employee_id: employeeId,
        termination_type: draft.termination_type,
        last_work_date: lastWork,
        notice_type: normalized.noticeType,
        notice_days: normalized.noticeDays,
        notice_reduction_choice: reductionChoice,
        notice_reduction_applied: reductionApplied,
        notice_start_date: normalized.noticeType === "worked" ? period.start : null,
        notice_reduction_absence_id: absenceId,
        settlement_release_days: releaseDays,
        settlement_release_date: settlementReleaseDate(lastWork, releaseDays),
        payment_deadline: settlementReleaseDate(lastWork, releaseDays),
        reason: draft.reason || null,
        status: terminationStatusForDate(lastWork, today),
        created_by: auth.user?.id ?? null,
      });
      if (error) {
        if (absenceId) await supabase.from("employee_absences").delete().eq("id", absenceId);
        throw error;
      }
      const { error: empError } = await supabase.from("employees").update({
        termination_effective_date: lastWork,
        termination_reason: TERMINATION_TYPE_LABEL[draft.termination_type],
        is_active: employeeIsActiveAfterTermination(lastWork, today),
      }).eq("id", employeeId);
      if (empError) throw empError;
      toast({
        title: lastWork > today ? "Desligamento programado" : "Desligamento registrado",
        description: `Último dia: ${fmt(lastWork)}. Valores liberados em ${fmt(settlementReleaseDate(lastWork, releaseDays))}. A rescisão é calculada em RH → Holerites → Desligamentos.`,
      });
      setShowForm(false);
      await load();
      void syncFlowMembers(companyId, "termination_changed");
      onChanged();
    } catch (e: any) {
      toast({ title: "Não foi possível registrar o desligamento", description: e?.message, variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };

  const cancel = async () => {
    if (!current) return;
    setBusy("cancel");
    try {
      const { data: auth } = await supabase.auth.getUser();
      const { error } = await supabase.from("employee_terminations").update({
        status: "cancelled",
        cancelled_at: new Date().toISOString(),
        cancelled_by: auth.user?.id ?? null,
        cancellation_reason: cancelReason || null,
      }).eq("id", current.id);
      if (error) throw error;
      if (current.notice_reduction_absence_id) {
        await supabase.from("employee_absences").delete()
          .eq("id", current.notice_reduction_absence_id);
      }
      const { error: empError } = await supabase.from("employees").update({
        termination_effective_date: null,
        termination_reason: null,
        is_active: true,
      }).eq("id", employeeId);
      if (empError) throw empError;
      toast({ title: "Desligamento cancelado", description: "O colaborador volta a ficar ativo. O registro fica no histórico." });
      setCancelReason("");
      await load();
      void syncFlowMembers(companyId, "termination_changed");
      onChanged();
    } catch (e: any) {
      toast({ title: "Não foi possível cancelar", description: e?.message, variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };

  const rehire = async () => {
    if (!current || !rehireDate) return;
    setBusy("rehire");
    try {
      const { data: auth } = await supabase.auth.getUser();
      const { error } = await supabase.from("employee_terminations").update({
        rehired_at: new Date().toISOString(),
        rehired_by: auth.user?.id ?? null,
      }).eq("id", current.id);
      if (error) throw error;
      const { error: empError } = await supabase.from("employees").update({
        admission_date: rehireDate,
        termination_effective_date: null,
        termination_reason: null,
        is_active: true,
      }).eq("id", employeeId);
      if (empError) throw empError;
      toast({ title: "Colaborador recontratado", description: `Nova admissão em ${fmt(rehireDate)}. O desligamento anterior fica no histórico.` });
      await load();
      void syncFlowMembers(companyId, "termination_changed");
      onChanged();
    } catch (e: any) {
      toast({ title: "Não foi possível recontratar", description: e?.message, variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };

  if (loading) return <p className="text-sm text-muted-foreground">Carregando desligamento...</p>;

  return (
    <div className="space-y-3">
      {state === "active" && !current && (
        <p className="text-sm">
          <strong>Ativo</strong> — sem desligamento registrado ou programado.
        </p>
      )}
      {current && state !== "active" && (
        <div className="space-y-1 text-sm">
          <p>
            <strong>{state === "scheduled" ? "Desligamento programado" : "Desligado"}</strong>
            {" "}· último dia {fmt(current.last_work_date)}
          </p>
          <p className="text-muted-foreground">
            {TERMINATION_TYPE_LABEL[current.termination_type] || current.termination_type}
            {current.reason ? ` · ${current.reason}` : ""}
            {" · "}{NOTICE_TYPE_LABEL[current.notice_type] || current.notice_type}
            {current.notice_days ? ` (${current.notice_days} dias)` : ""}
          </p>
          <p className="text-muted-foreground">
            Fechamento do acordo: liberar os valores em {fmt(current.settlement_release_date)}
            {current.settlement_release_days != null
              ? ` (${current.settlement_release_days} dias após o desligamento)` : ""}.
            A partir do último dia, escalas futuras são marcadas Desligado (D) e ele sai da disponibilidade.
          </p>
        </div>
      )}

      {bankBalance !== null && bankBalance !== 0 && (
        <p className="rounded-md border px-3 py-2 text-sm">
          Banco de horas: saldo atual de <strong>{formatBankMinutes(bankBalance)}</strong>.
          {bankBalance > 0
            ? " Se não for compensado até o último dia, entra pago no acerto da rescisão como hora extra."
            : " Saldo negativo não desconta sozinho: o RH decide e registra."}
          {" "}Horas além da jornada reduzida do aviso entram no banco pelo ponto.
        </p>
      )}

      {!current && !showForm && (
        <Button type="button" variant="outline" className="h-auto min-h-10 max-w-full whitespace-normal text-left" onClick={() => setShowForm(true)}>
          Programar ou registrar desligamento
        </Button>
      )}

      {!current && showForm && (
        <div className="space-y-3 rounded-md border p-3">
          <div className="grid gap-3 [&>*]:min-w-0 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>Quando</Label>
              <Select value={draft.mode} onValueChange={(v) => setDraft((p) => ({ ...p, mode: v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="scheduled">Programar para uma data</SelectItem>
                  <SelectItem value="immediate">Desligamento imediato (hoje)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {draft.mode === "scheduled" && (
              <div className="space-y-1">
                <Label>Último dia trabalhado</Label>
                <Input type="date" min={today} value={draft.last_work_date}
                  onChange={(e) => setDraft((p) => ({ ...p, last_work_date: e.target.value }))} />
              </div>
            )}
            <div className="space-y-1">
              <Label>Tipo de desligamento</Label>
              <Select value={draft.termination_type}
                onValueChange={(v) => setDraft((p) => ({ ...p, termination_type: v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(TERMINATION_TYPE_LABEL).map(([value, label]) => (
                    <SelectItem key={value} value={value}>{label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>Motivo</Label>
              <Input value={draft.reason} placeholder="Ex.: pediu para sair, redução de equipe..."
                onChange={(e) => setDraft((p) => ({ ...p, reason: e.target.value }))} />
            </div>
            <div className="space-y-1">
              <Label>Aviso prévio</Label>
              <Select value={draft.notice_type}
                onValueChange={(v) => setDraft((p) => ({ ...p, notice_type: v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(NOTICE_TYPE_LABEL).map(([value, label]) => (
                    <SelectItem key={value} value={value}>{label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>Dias de aviso (vazio = padrão legal)</Label>
              <Input type="number" min="0" max="90" value={draft.notice_days}
                onChange={(e) => setDraft((p) => ({ ...p, notice_days: e.target.value }))} />
            </div>
            {draft.notice_type === "worked" && draft.termination_type === "dismissal_without_cause" && (
              <div className="space-y-1">
                <Label>Redução do aviso trabalhado</Label>
                <Select value={draft.notice_reduction_choice}
                  onValueChange={(v) => setDraft((p) => ({ ...p, notice_reduction_choice: v }))}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">Automática: 2 horas por dia</SelectItem>
                    <SelectItem value="two_hours">Trabalhar 2 horas a menos por dia</SelectItem>
                    <SelectItem value="last_seven_days">Faltar os últimos 7 dias</SelectItem>
                    <SelectItem value="none">Sem redução (escolha do empregado)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
            <div className="space-y-1">
              <Label>Fechamento: liberar valores (dias após o desligamento)</Label>
              <Input type="number" min="0" max="90" value={draft.settlement_release_days}
                onChange={(e) => setDraft((p) => ({ ...p, settlement_release_days: e.target.value }))} />
              {overLegal ? (
                <p className="text-xs font-medium text-destructive">
                  Atenção: {releaseDays} dias passa do prazo legal de {LEGAL_SETTLEMENT_DAYS} dias
                  corridos (CLT art. 477). Pagar depois disso gera multa para a empresa.
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  O prazo legal é de até {LEGAL_SETTLEMENT_DAYS} dias corridos após o último dia trabalhado.
                </p>
              )}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={busy !== null} onClick={register}>
              {busy === "register" ? "Registrando..." : draft.mode === "immediate" ? "Desligar agora" : "Programar desligamento"}
            </Button>
            <Button type="button" variant="outline" disabled={busy !== null} onClick={() => setShowForm(false)}>
              Voltar
            </Button>
          </div>
        </div>
      )}

      {current && canCancelTermination(current.status) && (
        <div className="space-y-2 rounded-md border p-3">
          <Label>Cancelar este desligamento</Label>
          <Input value={cancelReason} placeholder="Motivo do cancelamento (opcional)"
            onChange={(e) => setCancelReason(e.target.value)} />
          <Button type="button" variant="outline" disabled={busy !== null} onClick={cancel}>
            {busy === "cancel" ? "Cancelando..." : "Cancelar desligamento"}
          </Button>
          <p className="text-xs text-muted-foreground">
            Volta a ficar ativo, com registro de quem cancelou e quando. Nada é apagado do histórico.
          </p>
        </div>
      )}

      {current && canRehire({ status: current.status, lastWorkDate: current.last_work_date, today }) && (
        <div className="space-y-2 rounded-md border p-3">
          <Label>Recontratar — nova data de admissão</Label>
          <Input type="date" value={rehireDate} onChange={(e) => setRehireDate(e.target.value)} />
          <Button type="button" disabled={busy !== null || !rehireDate} onClick={rehire}>
            {busy === "rehire" ? "Recontratando..." : "Recontratar colaborador"}
          </Button>
          <p className="text-xs text-muted-foreground">
            Volta ativo com nova admissão; o desligamento anterior fica no histórico.
          </p>
        </div>
      )}
    </div>
  );
}
