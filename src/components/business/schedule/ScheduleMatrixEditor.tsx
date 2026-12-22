import { useEffect, useMemo, useState } from "react";
import { format, eachDayOfInterval, parseISO } from "date-fns";
import { ptBR } from "date-fns/locale";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/hooks/use-toast";
import { Send, RefreshCw, Trash2, UserPlus } from "lucide-react";
import {
  ScheduleRow,
  ScheduleEntry,
  EntryType,
  ENTRY_TYPE_LABEL,
  ENTRY_TYPE_COLOR,
  fetchScheduleEntries,
  bulkUpdateEntries,
  listSchedulableEmployees,
  removeEmployeesFromSchedule,
  SCHEDULE_STATUS_LABEL,
} from "@/lib/api/schedules";
import { SubmitScheduleDialog } from "./SubmitScheduleDialog";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  addEmployeeToSectorSchedule,
  findPriorSchedules,
  previewAddEmployee,
  type AddMode,
  type InterjornadaAdjustment,
  type InterjornadaConflict,
  type PriorSchedule,
} from "@/lib/addEmployeeToSectorSchedule";
import { fmtDateBR } from "@/lib/sectorTransition";
import { ScheduleDayEditDialog } from "./ScheduleDayEditDialog";

interface Props {
  schedule: ScheduleRow;
  tenantId: string;
  readOnly?: boolean;
  currentEmployeeId?: string | null;
  onChanged?: () => void;
  onClose?: () => void;
}

interface Emp {
  id: string;
  name: string;
}


// Lote só para tipos sem motivo/registro próprio: férias, atestado e
// ausência são ajustados dia a dia no diálogo, com motivo e registro
// em employee_absences sem duplicar.
const ENTRY_TYPES: EntryType[] = ["T", "F", "DO"];

export function ScheduleMatrixEditor({ schedule, tenantId, readOnly, currentEmployeeId, onChanged, onClose }: Props) {
  const { toast } = useToast();
  const [employees, setEmployees] = useState<Emp[]>([]);
  const [entryEmployees, setEntryEmployees] = useState<Emp[]>([]);
  const [entries, setEntries] = useState<ScheduleEntry[]>([]);
  const [selectedRows, setSelectedRows] = useState<Set<string>>(new Set());
  const [selectedCells, setSelectedCells] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);
  // Colaborador com escala anterior aprovada sobreposta: o RH escolhe
  // manter até fechar o ciclo ou corrigir já na escala nova.
  const [pendingAdd, setPendingAdd] = useState<{
    employee: Emp;
    prior: PriorSchedule[];
  } | null>(null);
  // Conflito de interjornada 11h aguardando o ajuste do RH.
  const [dayEdit, setDayEdit] = useState<{ employee: Emp; entry: ScheduleEntry } | null>(null);
  const [pendingAdjustment, setPendingAdjustment] = useState<{
    employee: Emp;
    mode: AddMode;
    prior: PriorSchedule[];
    conflict: InterjornadaConflict;
  } | null>(null);

  const days = useMemo(
    () => eachDayOfInterval({ start: parseISO(schedule.period_start), end: parseISO(schedule.period_end) }),
    [schedule.period_start, schedule.period_end],
  );

  const load = async () => {
    const [emps, ents] = await Promise.all([
      listSchedulableEmployees(tenantId, schedule.period_start).catch(() => [] as Array<{ id: string; name: string }>),
      fetchScheduleEntries(schedule.id),
    ]);
    setEmployees(emps.map((e) => ({ id: e.id, name: e.name })));
    setEntries(ents);
    setSelectedRows(new Set());

    // Para garantir visibilidade de todos os colaboradores presentes na escala
    // (incluindo o próprio supervisor e pares que a RPC não retorna),
    // buscamos os nomes diretamente da tabela employees pelos IDs das entries.
    const empIdsInEntries = Array.from(new Set(ents.map((e) => e.employee_id)));
    if (empIdsInEntries.length > 0) {
      const { supabase } = await import("@/lib/supabaseClient");
      const { data: rows } = await supabase
        .from("employees")
        .select("id, name")
        .in("id", empIdsInEntries);
      setEntryEmployees((rows ?? []) as Emp[]);
    } else {
      setEntryEmployees([]);
    }
  };
  useEffect(() => {
    load(); /* eslint-disable-next-line */
  }, [schedule.id]);

  const entryMap = useMemo(() => {
    const m = new Map<string, ScheduleEntry>();
    entries.forEach((e) => m.set(`${e.employee_id}|${e.entry_date}`, e));
    return m;
  }, [entries]);

  const visibleEmployees = useMemo(() => {
    if (entries.length === 0) return [] as Emp[];
    const ids = Array.from(new Set(entries.map((e) => e.employee_id)));
    const dict = new Map<string, Emp>();
    employees.forEach((e) => dict.set(e.id, e));
    entryEmployees.forEach((e) => dict.set(e.id, e));
    return ids
      .map((id) => dict.get(id) ?? { id, name: "(colaborador)" })
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [employees, entryEmployees, entries]);

  const availableToAdd = useMemo(() => {
    const inMatrix = new Set(visibleEmployees.map((e) => e.id));
    return employees.filter((e) => !inMatrix.has(e.id));
  }, [employees, visibleEmployees]);


  const canEdit = !readOnly;

  const todayISO = () => new Date().toISOString().slice(0, 10);

  const doAddEmployee = async (employee: Emp, mode: AddMode, prior: PriorSchedule[], adjustment?: InterjornadaAdjustment) => {
    setBusy(true);
    try {
      const result = await addEmployeeToSectorSchedule({
        companyId: tenantId,
        schedule,
        employee,
        mode,
        prior,
        today: todayISO(),
        adjustment: adjustment ?? null,
      });
      setPendingAdd(null);
      setPendingAdjustment(null);
      await load();
      onChanged?.();
      toast({
        title: result.inserted
          ? `${employee.name} adicionado(a) à escala`
          : `${employee.name} entra no próximo ciclo`,
        description: result.summary
          + (prior.length && !result.transitionRecorded
            ? " A vigência da troca não foi registrada (migration 2306 pendente) — confira a próxima geração."
            : ""),
      });
    } catch (e: any) {
      toast({
        title: "Não foi possível adicionar",
        description: e?.message ?? "Tente de novo.",
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  const chooseAddMode = async (employee: Emp, mode: AddMode, prior: PriorSchedule[]) => {
    setBusy(true);
    try {
      const preview = await previewAddEmployee({
        companyId: tenantId, schedule, employee, mode, prior, today: todayISO(),
      });
      if (preview.interjornada) {
        setPendingAdd(null);
        setPendingAdjustment({ employee, mode, prior, conflict: preview.interjornada });
        return;
      }
    } catch (e: any) {
      toast({
        title: "Não foi possível conferir o descanso de 11h",
        description: e?.message ?? "Tente de novo.",
        variant: "destructive",
      });
      return;
    } finally {
      setBusy(false);
    }
    await doAddEmployee(employee, mode, prior);
  };

  const handleAddEmployee = async (employee: Emp) => {
    if (busy) return;
    if (!schedule.sector_id) {
      toast({
        title: "Escala do modelo antigo",
        description:
          "Esta escala não é de um setor, então adicionar colaborador aqui geraria pelo horário de funcionamento, fora da regra 5x2/12x36. Gere a escala pela prévia do setor em Horários → Escalas.",
        variant: "destructive",
      });
      return;
    }
    setBusy(true);
    try {
      const prior = await findPriorSchedules({
        employeeId: employee.id,
        scheduleId: schedule.id,
        periodStart: schedule.period_start.slice(0, 10),
        periodEnd: schedule.period_end.slice(0, 10),
      });
      if (!prior.length) {
        setBusy(false);
        await chooseAddMode(employee, "direct", []);
        return;
      }
      setPendingAdd({ employee, prior });
    } catch (e: any) {
      toast({
        title: "Não foi possível conferir a escala anterior",
        description: e?.message ?? "Tente de novo.",
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveSelected = async () => {
    const ids = Array.from(selectedRows).filter((id) => id !== currentEmployeeId);
    if (!ids.length) {
      toast({
        title: "Nada a remover",
        description: "Você não pode remover a si mesmo da escala.",
        variant: "destructive",
      });
      return;
    }
    if (
      !confirm(`Remover ${ids.length} colaborador(es) desta escala? Os agendamentos existentes não serão cancelados.`)
    )
      return;
    setBusy(true);
    try {
      await removeEmployeesFromSchedule(schedule.id, ids);
      await load();
      onChanged?.();
      toast({ title: "Colaboradores removidos" });
    } catch (e: any) {
      toast({ title: "Erro", description: e.message, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };


  const toggleCell = (empId: string, date: string) => {
    if (!canEdit) return;
    const key = `${empId}|${date}`;
    const next = new Set(selectedCells);
    next.has(key) ? next.delete(key) : next.add(key);
    setSelectedCells(next);
  };

  const bulkSetType = async (type: EntryType) => {
    const ids = Array.from(selectedCells)
      .map((k) => entryMap.get(k)?.id)
      .filter(Boolean) as string[];
    if (!ids.length) return;
    setBusy(true);
    try {
      await bulkUpdateEntries(ids, type === "T"
        ? { entry_type: type, origin: "manual", locked: true }
        : {
            entry_type: type, start_time: null, end_time: null,
            break_start: null, break_end: null, break_parts: null,
            end_day_offset: 0, origin: "manual", locked: true,
          });
      await load();
      setSelectedCells(new Set());
    } catch (e: any) {
      toast({ title: "Erro", description: e.message, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  const toggleRow = (id: string) => {
    if (id === currentEmployeeId) return; // não pode selecionar a si mesmo
    const n = new Set(selectedRows);
    n.has(id) ? n.delete(id) : n.add(id);
    setSelectedRows(n);
  };
  const toggleAllRows = () => {
    const selectable = visibleEmployees.filter((e) => e.id !== currentEmployeeId);
    if (selectedRows.size === selectable.length) setSelectedRows(new Set());
    else setSelectedRows(new Set(selectable.map((e) => e.id)));
  };

  const selectableCount = visibleEmployees.filter((e) => e.id !== currentEmployeeId).length;
  const allChecked = selectableCount > 0 && selectedRows.size === selectableCount;

  return (
    <>

      {/* Description 1: período + status + ações */}
      <div className="px-4 py-2 border-b border-border shrink-0 flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{schedule.name}</span>
        <span className="text-xs text-muted-foreground">
          {format(parseISO(schedule.period_start), "dd/MM/yy")} → {format(parseISO(schedule.period_end), "dd/MM/yy")}
        </span>
        <span className="text-xs px-2 py-0.5 rounded-full bg-muted">
          {SCHEDULE_STATUS_LABEL[schedule.status] ?? schedule.status}
        </span>

        {canEdit && entries.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" disabled={busy || availableToAdd.length === 0}>
                <UserPlus className="w-4 h-4 mr-1" /> Colaborador
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-72 overflow-auto">
              <DropdownMenuLabel>Adicionar à escala</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {availableToAdd.length === 0 && (
                <div className="px-2 py-1.5 text-xs text-muted-foreground">Nenhum disponível</div>
              )}
              {availableToAdd.map((e) => (
                <DropdownMenuItem key={e.id} disabled={busy} onClick={() => handleAddEmployee(e)}>
                  {e.name}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        {canEdit && selectedRows.size > 0 && (
          <Button
            size="sm"
            variant="outline"
            className="text-destructive hover:text-destructive"
            onClick={handleRemoveSelected}
            disabled={busy}
          >
            <Trash2 className="w-4 h-4 mr-1" /> Remover linha ({selectedRows.size})
          </Button>
        )}
      </div>

      {/* Description 2: toolbar de células selecionadas */}
      {canEdit && selectedCells.size > 0 && (
        <div className="px-4 py-2 border-b border-border shrink-0 flex flex-wrap gap-2 items-center bg-primary/5">
          <span className="text-xs">{selectedCells.size} célula(s) selecionada(s):</span>
          {ENTRY_TYPES.map((t) => (
            <Button key={t} size="sm" variant="outline" disabled={busy} onClick={() => bulkSetType(t)}>
              {t} · {ENTRY_TYPE_LABEL[t]}
            </Button>
          ))}
          <Button size="sm" variant="ghost" onClick={() => setSelectedCells(new Set())}>
            Limpar
          </Button>
        </div>
      )}

      {canEdit && entries.length > 0 && (
        <p className="px-4 py-1.5 text-xs text-muted-foreground border-b border-border shrink-0">
          Toque num dia para ajustar entrada, saída, intervalo ou tipo
          (folga, férias, atestado, ausência). A caixinha do dia seleciona
          para ajuste em lote. • = ajuste manual.
        </p>
      )}

      {/* Content: tabela com scroll, colunas fixas */}
      <div className="flex-1 overflow-hidden p-4 min-h-0">
        {entries.length === 0 ? (
          <div className="border border-dashed border-border rounded-md p-4 space-y-2 h-full overflow-auto">
            <p className="text-sm font-medium">Esta escala ainda não tem entradas</p>
            <p className="text-sm text-muted-foreground">
              Escala nova nasce pela prévia do setor em Horários → Escalas, já com o
              modelo 5x2/12x36, o intervalo escalonado e as folgas do setor. O modelo
              antigo de gerar selecionando colaboradores foi removido para não gerar
              fora da regra do setor.
            </p>
          </div>
        ) : (
          <div className="h-full overflow-auto border border-border rounded-md">
            <table className="text-xs border-separate border-spacing-0">
              <thead>
                <tr>
                  <th
                    style={{ width: 32, minWidth: 32, maxWidth: 32, left: 0 }}
                    className="sticky top-0 z-30 bg-muted/60 backdrop-blur border-b border-r border-border p-0 text-center align-middle"
                  >
                    {canEdit && (
                      <div className="flex items-center justify-center">
                        <Checkbox checked={allChecked} onCheckedChange={toggleAllRows} aria-label="Selecionar todos" />
                      </div>
                    )}
                  </th>
                  <th
                    style={{ left: 32, minWidth: 160 }}
                    className="sticky top-0 z-30 bg-muted/60 backdrop-blur border-b border-r border-border text-left px-2"
                  >
                    Colaborador
                  </th>
                  {days.map((d) => (
                    <th
                      key={d.toISOString()}
                      className="sticky top-0 z-20 bg-muted/60 backdrop-blur p-1 text-center border-b border-r border-border min-w-[72px]"
                    >
                      <div className="text-[10px] text-muted-foreground">{format(d, "EEE", { locale: ptBR })}</div>
                      <div>{format(d, "dd/MM")}</div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visibleEmployees.map((emp) => {
                  const rowSelected = selectedRows.has(emp.id);
                  const isSelf = emp.id === currentEmployeeId;
                  return (
                    <tr key={emp.id}>
                      <td
                        style={{ width: 32, minWidth: 32, maxWidth: 32, left: 0 }}
                        className={`sticky z-10 ${rowSelected ? "bg-primary/10" : "bg-background"} border-b border-r border-border p-0 text-center align-middle`}
                      >
                        {canEdit && !isSelf && (
                          <div className="flex items-center justify-center">
                            <Checkbox
                              checked={rowSelected}
                              onCheckedChange={() => toggleRow(emp.id)}
                              aria-label={`Selecionar ${emp.name}`}
                            />
                          </div>
                        )}
                      </td>
                      <td
                        style={{ left: 32 }}
                        className={`sticky z-10 ${rowSelected ? "bg-primary/10" : "bg-background"} border-b border-r border-border px-2 py-2 font-medium`}
                      >
                        {emp.name}
                        {isSelf && <span className="ml-1 text-[10px] text-muted-foreground">(você)</span>}
                      </td>

                      {days.map((d) => {
                        const date = format(d, "yyyy-MM-dd");
                        const entry = entryMap.get(`${emp.id}|${date}`);
                        if (!entry)
                          return <td key={date} className="p-1 border-b border-r border-border bg-muted/10" />;
                        const key = `${emp.id}|${date}`;
                        const selected = selectedCells.has(key);
                        return (
                          <td
                            key={date}
                            onClick={() => canEdit && setDayEdit({ employee: emp, entry })}
                            className={`p-1 border-b border-r border-border align-top ${canEdit ? "cursor-pointer" : ""} ${selected ? "ring-2 ring-primary ring-inset" : ""}`}
                            title={canEdit ? "Toque para ajustar este dia" : undefined}
                          >
                            <div className="flex items-center gap-1">
                              {canEdit && (
                                <span onClick={(e) => e.stopPropagation()} className="shrink-0">
                                  <Checkbox
                                    checked={selected}
                                    onCheckedChange={() => toggleCell(emp.id, date)}
                                    aria-label={`Selecionar ${emp.name} em ${format(d, "dd/MM")} para ajuste em lote`}
                                  />
                                </span>
                              )}
                              <div
                                className={`flex-1 text-center rounded border px-1 py-0.5 ${ENTRY_TYPE_COLOR[entry.entry_type]}`}
                              >
                                {entry.entry_type}
                                {(entry.origin === "manual" || entry.locked) && (
                                  <span title="Ajuste manual" className="ml-0.5">•</span>
                                )}
                              </div>
                            </div>
                            {entry.entry_type === "T" && (
                              <div className="text-[10px] text-center text-muted-foreground mt-0.5 leading-tight">
                                {entry.start_time?.slice(0, 5)}–{entry.end_time?.slice(0, 5)}
                                {entry.break_start && entry.break_end && (
                                  <div>pausa {entry.break_start.slice(0, 5)}–{entry.break_end.slice(0, 5)}</div>
                                )}
                              </div>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="px-4 py-3 border-t border-border shrink-0 flex flex-wrap gap-2 justify-end">
        {canEdit && entries.length > 0 && (
          <>
            <Button variant="outline" onClick={load} disabled={busy}>
              <RefreshCw className="w-4 h-4 mr-1" /> Recarregar
            </Button>
            {schedule.status !== "pending_approval" && (
              <Button onClick={() => setSubmitOpen(true)} disabled={busy}>
                <Send className="w-4 h-4 mr-1" /> Enviar para aprovação
              </Button>
            )}
          </>
        )}
        <Button variant="ghost" onClick={onClose}>
          Fechar
        </Button>
      </div>

      <AlertDialog
        open={!!pendingAdd}
        onOpenChange={(open) => { if (!open && !busy) setPendingAdd(null); }}
      >
        <AlertDialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingAdd?.employee.name} já tem escala neste período
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                {pendingAdd?.prior.map((p) => (
                  <p key={p.scheduleId}>
                    Escala anterior: <strong>{p.name}</strong> (
                    {fmtDateBR(p.periodStart)} a {fmtDateBR(p.periodEnd)}), com{" "}
                    {p.overlappingDays} dia(s) sobreposto(s) a esta escala.
                  </p>
                ))}
                <p>
                  Ele não pode ficar em duas escalas no mesmo dia. Escolha como ele
                  entra nesta escala, já pela regra do setor novo:
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2">
            <Button
              className="w-full h-auto whitespace-normal text-left justify-start py-3"
              disabled={busy}
              onClick={() => pendingAdd && chooseAddMode(pendingAdd.employee, "cycle_end", pendingAdd.prior)}
            >
              Manter a escala antiga até fechar o ciclo e entrar nesta a partir do
              dia seguinte ao fim dela
            </Button>
            <Button
              variant="outline"
              className="w-full h-auto whitespace-normal text-left justify-start py-3"
              disabled={busy}
              onClick={() => pendingAdd && chooseAddMode(pendingAdd.employee, "immediate", pendingAdd.prior)}
            >
              Corrigir já nesta escala a partir de hoje (encerra os dias futuros
              dele na escala antiga; passado e batidas ficam)
            </Button>
          </div>
          <AlertDialogFooter>
            <Button variant="ghost" disabled={busy} onClick={() => setPendingAdd(null)}>
              Cancelar
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={!!pendingAdjustment}
        onOpenChange={(open) => { if (!open && !busy) setPendingAdjustment(null); }}
      >
        <AlertDialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Descanso de 11h entre jornadas — {pendingAdjustment?.employee.name}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingAdjustment?.conflict.message}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2">
            {pendingAdjustment?.conflict.options.map((option) => (
              <Button
                key={option.kind}
                variant="outline"
                className="w-full h-auto whitespace-normal text-left justify-start py-3"
                disabled={busy || !option.valid}
                onClick={() => pendingAdjustment && doAddEmployee(
                  pendingAdjustment.employee, pendingAdjustment.mode,
                  pendingAdjustment.prior, option.kind)}
              >
                <span>
                  <span className="block font-medium">{option.label}</span>
                  <span className="block text-xs text-muted-foreground">
                    {option.valid ? option.detail : option.invalidReason}
                  </span>
                </span>
              </Button>
            ))}
          </div>
          <AlertDialogFooter>
            <Button variant="ghost" disabled={busy} onClick={() => setPendingAdjustment(null)}>
              Cancelar (nada é salvo)
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <ScheduleDayEditDialog
        open={!!dayEdit}
        onOpenChange={(open) => { if (!open) setDayEdit(null); }}
        schedule={schedule}
        tenantId={tenantId}
        employeeName={dayEdit?.employee.name ?? ""}
        entry={dayEdit?.entry ?? null}
        employeeEntries={dayEdit ? entries.filter((e) => e.employee_id === dayEdit.employee.id) : []}
        onSaved={() => { load(); onChanged?.(); }}
      />

      <SubmitScheduleDialog
        open={submitOpen}
        onOpenChange={setSubmitOpen}
        tenantId={tenantId}
        scheduleId={schedule.id}
        scheduleName={schedule.name}
        onSubmitted={() => {
          onChanged?.();
          onClose?.();
        }}
      />
    </>
  );
}
