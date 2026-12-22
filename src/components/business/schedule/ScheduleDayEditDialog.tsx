import { useEffect, useState } from "react";
import { format, parseISO } from "date-fns";
import { ptBR } from "date-fns/locale";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/lib/supabaseClient";
import type { ScheduleEntry, ScheduleRow } from "@/lib/api/schedules";
import {
  DAY_EDIT_LABEL, absenceTypeFor, dayEditPatch, describeDayEdit,
  interjornadaBlock, kindFromEntry, validateDayEdit,
  type DayEditKind, type NeighborShift,
} from "@/lib/scheduleDayEdit";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  schedule: ScheduleRow;
  tenantId: string;
  employeeName: string;
  entry: ScheduleEntry | null;
  /** Entradas do mesmo funcionário nesta escala (para as 11h). */
  employeeEntries: ScheduleEntry[];
  onSaved: () => void;
}

const KINDS: DayEditKind[] = ["work", "off", "vacation", "sick", "absence"];

function friendlyError(e: any): string {
  const msg = String(e?.message ?? "");
  if (/vacation|férias/i.test(msg) && /past|passado|anterior/i.test(msg)) {
    return "Férias não podem começar no passado. Para registrar fato já ocorrido, use atestado ou ausência.";
  }
  if (/permission|policy|rls/i.test(msg)) {
    return "Você não tem permissão para ajustar este dia. Peça ao RH ou ao dono da empresa.";
  }
  return "Não foi possível salvar o ajuste agora. Confira a conexão e tente de novo.";
}

export function ScheduleDayEditDialog({
  open, onOpenChange, schedule, tenantId, employeeName, entry, employeeEntries, onSaved,
}: Props) {
  const { toast } = useToast();
  const [kind, setKind] = useState<DayEditKind>("work");
  const [startTime, setStartTime] = useState("");
  const [endTime, setEndTime] = useState("");
  const [breakStart, setBreakStart] = useState("");
  const [breakEnd, setBreakEnd] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !entry) return;
    setKind(kindFromEntry(entry.entry_type));
    setStartTime(entry.start_time?.slice(0, 5) ?? "");
    setEndTime(entry.end_time?.slice(0, 5) ?? "");
    setBreakStart(entry.break_start?.slice(0, 5) ?? "");
    setBreakEnd(entry.break_end?.slice(0, 5) ?? "");
    setReason("");
    setError(null);
  }, [open, entry]);

  if (!entry) return null;
  const date = entry.entry_date.slice(0, 10);
  const isManual = entry.origin === "manual" || entry.locked;
  const approved = schedule.status === "approved" || schedule.status === "partially_approved";

  const neighbor = (dir: -1 | 1): NeighborShift | null => {
    const work = employeeEntries
      .filter((e) => e.entry_type === "T" && e.entry_date.slice(0, 10) !== date)
      .sort((a, b) => a.entry_date.localeCompare(b.entry_date));
    const found = dir < 0
      ? [...work].reverse().find((e) => e.entry_date.slice(0, 10) < date)
      : work.find((e) => e.entry_date.slice(0, 10) > date);
    if (!found) return null;
    return {
      date: found.entry_date.slice(0, 10),
      startTime: found.start_time,
      endTime: found.end_time,
      endDayOffset: found.end_day_offset ?? 0,
    };
  };

  const actorName = async () => {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return { userId: null as string | null, name: "RH" };
    const { data } = await supabase
      .from("employees").select("name")
      .eq("company_id", tenantId).eq("user_id", user.id).maybeSingle();
    return { userId: user.id, name: data?.name ?? user.email ?? "RH" };
  };

  const audit = async (snapshot: Record<string, unknown>, reasonText: string) => {
    const { userId } = await actorName();
    await supabase.from("schedule_audit_log").insert({
      schedule_id: schedule.id,
      tenant_id: tenantId,
      action: "edited",
      actor_user_id: userId,
      reason: reasonText,
      snapshot,
    });
  };

  const save = async () => {
    if (busy) return;
    const input = { kind, startTime, endTime, breakStart, breakEnd, reason };
    const validation = validateDayEdit(input);
    if (validation) { setError(validation); return; }
    const block = interjornadaBlock({
      date, kind, startTime, endTime, prev: neighbor(-1), next: neighbor(1),
    });
    if (block) { setError(block); return; }

    setBusy(true);
    setError(null);
    try {
      const absenceType = absenceTypeFor(kind);
      let absenceId: string | null = null;
      let absenceCreated = false;

      // Ausência/atestado/férias: employee_absences é a fonte que
      // ponto, folha e slots leem. Reaproveita registro que já cobre
      // o dia; só cria o de 1 dia quando não existe nenhum.
      const { data: covering, error: coverErr } = await supabase
        .from("employee_absences")
        .select("id,start_date,end_date,absence_type")
        .eq("company_id", tenantId)
        .eq("employee_id", entry.employee_id)
        .lte("start_date", date)
        .gte("end_date", date);
      if (coverErr) throw coverErr;
      const existing = (covering ?? [])[0] ?? null;

      if (absenceType) {
        if (existing) {
          absenceId = existing.id;
        } else {
          const { userId } = await actorName();
          const { data, error: insErr } = await supabase
            .from("employee_absences")
            .insert({
              company_id: tenantId,
              employee_id: entry.employee_id,
              start_date: date,
              end_date: date,
              absence_type: absenceType,
              reason: reason.trim() || null,
              created_by: userId,
            })
            .select("id").single();
          if (insErr) throw insErr;
          absenceId = data.id;
          absenceCreated = true;
        }
      } else if (existing && (entry.entry_type === "A" || entry.entry_type === "FE")) {
        // Saindo de ausência/férias: registro de 1 dia deste dia sai
        // junto; período maior é ajustado na tela de Ausências para
        // não divergir da escala.
        if (existing.start_date.slice(0, 10) === date && existing.end_date.slice(0, 10) === date) {
          const { error: delErr } = await supabase
            .from("employee_absences").delete().eq("id", existing.id);
          if (delErr) throw delErr;
        } else {
          setError(
            "Este dia faz parte de um período de ausência/férias já registrado. "
            + "Ajuste o período em Horários → Ausências para a escala e o registro não divergirem.",
          );
          setBusy(false);
          return;
        }
      }

      const { name } = await actorName();
      const stamp = format(new Date(), "dd/MM 'às' HH:mm");
      const note = `[Ajuste manual ${stamp} por ${name}] ${describeDayEdit(input)}.`;
      const patch = {
        ...dayEditPatch(input),
        origin: "manual",
        locked: true,
        notes: entry.notes ? `${entry.notes}\n${note}` : note,
      };
      const before = {
        entry_type: entry.entry_type, start_time: entry.start_time,
        end_time: entry.end_time, break_start: entry.break_start,
        break_end: entry.break_end, break_parts: entry.break_parts ?? null,
        end_day_offset: entry.end_day_offset ?? 0, rest_kind: entry.rest_kind ?? null,
        origin: entry.origin ?? "generated", locked: entry.locked ?? false,
        notes: entry.notes,
      };
      const { error: updErr } = await supabase
        .from("schedule_entries").update(patch).eq("id", entry.id);
      if (updErr) {
        if (absenceCreated && absenceId) {
          await supabase.from("employee_absences").delete().eq("id", absenceId);
        }
        throw updErr;
      }
      await audit(
        { entry_id: entry.id, employee_id: entry.employee_id, date, before, after: patch, absence_id: absenceId, absence_created: absenceCreated },
        `Ajuste manual do dia ${format(parseISO(date), "dd/MM/yyyy")} de ${employeeName}: ${describeDayEdit(input)}`,
      );
      toast({
        title: "Dia ajustado",
        description: `${employeeName}, ${format(parseISO(date), "dd/MM")}: ${describeDayEdit(input)}. `
          + "Ponto, folha e agendamentos já leem este horário.",
      });
      onSaved();
      onOpenChange(false);
    } catch (e: any) {
      setError(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  const undo = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const { data: rows, error: readErr } = await supabase
        .from("schedule_audit_log")
        .select("snapshot,created_at")
        .eq("schedule_id", schedule.id)
        .eq("action", "edited")
        .order("created_at", { ascending: false })
        .limit(50);
      if (readErr) throw readErr;
      const found = (rows ?? []).find(
        (r: any) => r.snapshot?.entry_id === entry.id && r.snapshot?.before,
      ) as any;
      if (!found) {
        setError("Não achei o registro do ajuste anterior para desfazer. Ajuste o dia manualmente para o horário gerado.");
        return;
      }
      const before = found.snapshot.before;
      const { error: updErr } = await supabase
        .from("schedule_entries").update(before).eq("id", entry.id);
      if (updErr) throw updErr;
      if (found.snapshot.absence_created && found.snapshot.absence_id) {
        await supabase.from("employee_absences").delete().eq("id", found.snapshot.absence_id);
      }
      await audit(
        { entry_id: entry.id, employee_id: entry.employee_id, date, undo: true },
        `Desfeito o ajuste manual do dia ${format(parseISO(date), "dd/MM/yyyy")} de ${employeeName}`,
      );
      toast({ title: "Ajuste desfeito", description: "O dia voltou ao que o motor da escala gerou." });
      onSaved();
      onOpenChange(false);
    } catch (e: any) {
      setError(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!busy) onOpenChange(v); }}>
      <DialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-md max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {employeeName} · {format(parseISO(date), "EEEE, dd/MM/yyyy", { locale: ptBR })}
          </DialogTitle>
          <DialogDescription>
            Ajuste só deste dia. O ponto compara com este horário: entrar no
            horário especial não gera atraso nem hora extra pelo deslocamento.
            {approved ? " A escala está aprovada; o ajuste fica no histórico." : ""}
            {isManual ? " Este dia já tem ajuste manual." : ""}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label>Tipo do dia</Label>
            <Select value={kind} onValueChange={(v) => setKind(v as DayEditKind)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {KINDS.map((k) => (
                  <SelectItem key={k} value={k}>{DAY_EDIT_LABEL[k]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {kind === "work" && (
            <>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="day-start">Entrada</Label>
                  <Input id="day-start" type="time" value={startTime}
                    onChange={(e) => setStartTime(e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="day-end">Saída</Label>
                  <Input id="day-end" type="time" value={endTime}
                    onChange={(e) => setEndTime(e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="day-break-start">Intervalo — início</Label>
                  <Input id="day-break-start" type="time" value={breakStart}
                    onChange={(e) => setBreakStart(e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="day-break-end">Intervalo — fim</Label>
                  <Input id="day-break-end" type="time" value={breakEnd}
                    onChange={(e) => setBreakEnd(e.target.value)} />
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                Saída menor que a entrada é plantão que vira a meia-noite.
                Deixe o intervalo vazio para dia sem pausa registrada.
              </p>
            </>
          )}

          {(kind === "sick" || kind === "absence" || kind === "vacation") && (
            <div className="space-y-1.5">
              <Label htmlFor="day-reason">
                Motivo{kind === "vacation" ? " (opcional)" : " *"}
              </Label>
              <Input id="day-reason" value={reason} maxLength={200}
                placeholder={kind === "sick" ? "Ex.: atestado de 1 dia, CID informado" : "Ex.: falta justificada"}
                onChange={(e) => setReason(e.target.value)} />
              <p className="text-xs text-muted-foreground">
                Fica registrado nas ausências do colaborador, sem duplicar se já
                houver registro cobrindo este dia.
              </p>
            </div>
          )}

          {error && (
            <p className="text-sm font-medium text-destructive" role="alert">{error}</p>
          )}
        </div>

        <DialogFooter className="flex-col gap-2 sm:flex-row">
          {isManual && (
            <Button variant="outline" disabled={busy} onClick={undo} className="sm:mr-auto">
              Desfazer ajuste manual
            </Button>
          )}
          <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancelar
          </Button>
          <Button disabled={busy} onClick={save}>
            {busy ? "Salvando…" : "Salvar ajuste do dia"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
