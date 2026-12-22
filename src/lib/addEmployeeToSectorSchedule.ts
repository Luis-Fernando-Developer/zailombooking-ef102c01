// Adicionar colaborador numa escala de setor já existente (2026-12-22).
//
// Antes, o botão "Colaborador" da matriz chamava a Edge Function antiga
// (schedule-generate append), que gerava pelo template/horário de
// funcionamento da empresa — ignorando o modelo 5x2/12x36 do setor,
// a âncora, o intervalo escalonado e a fase de quem já estava na escala.
//
// Agora usa o MESMO motor da prévia por setor (scheduleEngine): quem já
// está na escala entra como entrada travada (locked) com a âncora
// inferida das próprias entradas, e o novo funcionário — sem âncora no
// setor — cai na fase mais vazia contra eles (12x36: fase oposta;
// 5x2: folgas distribuídas respeitando os limites do setor).
//
// Se o colaborador já tem escala anterior aprovada sobreposta, quem
// chama pergunta ao RH (manter até fechar o ciclo x corrigir já) e
// passa a data de vigência; aqui só geramos a partir dela, nunca
// duplicando o funcionário em dois setores no mesmo dia.

import { supabase } from "@/lib/supabaseClient";
import type { SectorScheduleConfig } from "@/lib/scheduleEngine";
import {
  planNewEmployeeEntries,
  type ExistingScheduleMember,
} from "@/lib/addEmployeePlan";

export {
  inferAnchor,
  planNewEmployeeEntries,
  type AdditionPlan,
  type ExistingScheduleMember,
} from "@/lib/addEmployeePlan";
import { addDaysISODate, fmtDateBR } from "@/lib/sectorTransition";
import { specialFor, specialShiftConfig } from "@/lib/specialShift";
import { loadSpecialShifts } from "@/lib/specialShiftDb";
import {
  applyInterjornadaAdjustment,
  detectInterjornada,
  fromMinutes,
  toMinutes,
  type InterjornadaAdjustment,
  type InterjornadaConflict,
  type ShiftBoundary,
} from "@/lib/interjornada";

export type { InterjornadaAdjustment, InterjornadaConflict } from "@/lib/interjornada";

// ---------------------------------------------------------------------------
// Camada de banco
// ---------------------------------------------------------------------------

export interface PriorSchedule {
  scheduleId: string;
  name: string;
  sectorId: string | null;
  periodStart: string;
  periodEnd: string;
  status: string;
  /** Dias dele nessa escala dentro do período da escala nova. */
  overlappingDays: number;
}

function timeHHMM(v: unknown): string {
  return v ? String(v).slice(0, 5) : "";
}

function legacyBreakMinutes(start: unknown, end: unknown): number | null {
  if (!start || !end) return null;
  const toMin = (v: string) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(v);
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const s = toMin(timeHHMM(start));
  const e = toMin(timeHHMM(end));
  if (s === null || e === null) return null;
  const diff = e - s;
  return diff > 0 ? diff : diff + 24 * 60;
}

function isValidConfig(c: any): c is SectorScheduleConfig {
  return !!c && (c.model === "5x2" || c.model === "12x36")
    && typeof c.shift?.start === "string" && typeof c.shift?.end === "string"
    && Array.isArray(c.limits);
}

/**
 * Configuração do motor para esta escala: o snapshot gravado na geração
 * manda (é a regra que a escala nasceu); sem snapshot válido, monta da
 * configuração salva do setor + jornada, como a prévia faz.
 */
export async function loadSectorEngineConfig(
  companyId: string,
  schedule: { sector_id?: string | null; config_snapshot?: unknown },
): Promise<SectorScheduleConfig | null> {
  if (isValidConfig(schedule.config_snapshot)) return schedule.config_snapshot;
  if (!schedule.sector_id) return null;
  const [configRes, journeyRes] = await Promise.all([
    supabase.from("schedule_sector_configs").select("*")
      .eq("company_id", companyId).eq("sector_id", schedule.sector_id).maybeSingle(),
    supabase.from("company_work_journey_settings").select("*")
      .eq("company_id", companyId).maybeSingle(),
  ]);
  const saved: any = configRes.data;
  if (!saved) return null;
  const journey: any = journeyRes.data;
  const journeyDuration = journey?.break_duration_minutes != null
    ? Number(journey.break_duration_minutes)
    : legacyBreakMinutes(journey?.default_break_start, journey?.default_break_end) ?? 60;
  const { data: limitRows } = await supabase
    .from("schedule_sector_day_limits").select("*").eq("config_id", saved.id);
  return {
    model: saved.model === "12x36" ? "12x36" : "5x2",
    restDistribution: saved.rest_distribution === "separated" ? "separated" : "consecutive",
    shift: {
      start: timeHHMM(saved.shift_start),
      end: timeHHMM(saved.shift_end),
      breakStart: null,
      breakEnd: null,
      breakMode: saved.break_mode === "indenizado" ? "indenizado" : "concedido",
      breakDurationMinutes: saved.break_duration_minutes != null
        ? Number(saved.break_duration_minutes)
        : legacyBreakMinutes(saved.break_start, saved.break_end) ?? journeyDuration,
      breakParts: [1, 2, 3].includes(Number(journey?.break_parts)) ? Number(journey.break_parts) : 1,
      maxSimultaneousBreaks: saved.max_simultaneous_breaks != null
        ? Number(saved.max_simultaneous_breaks) : null,
    },
    sundayMaxIntervalWeeks: saved.sunday_max_interval_weeks != null
      ? Math.max(1, Number(saved.sunday_max_interval_weeks)) : 3,
    sundayExtraOffAuto: saved.sunday_extra_off_auto !== false,
    weeklyHoursCap: saved.weekly_hours_cap != null ? Number(saved.weekly_hours_cap) : 42,
    limits: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => {
      const row = ((limitRows ?? []) as any[]).find((r) => r.day_of_week === dayOfWeek);
      return {
        dayOfWeek,
        maxOff: row?.max_off != null ? Number(row.max_off) : null,
        minOnDuty: row?.min_on_duty != null ? Number(row.min_on_duty) : null,
      };
    }),
  };
}

/** Escalas aprovadas anteriores dele sobrepostas ao período (outra escala). */
export async function findPriorSchedules(input: {
  employeeId: string;
  scheduleId: string;
  periodStart: string;
  periodEnd: string;
}): Promise<PriorSchedule[]> {
  const { data: rows, error } = await supabase
    .from("schedule_entries")
    .select("schedule_id,entry_date")
    .eq("employee_id", input.employeeId)
    .neq("schedule_id", input.scheduleId)
    .gte("entry_date", input.periodStart)
    .lte("entry_date", input.periodEnd);
  if (error) throw error;
  if (!rows?.length) return [];
  const ids = [...new Set((rows as any[]).map((r) => r.schedule_id))];
  const { data: schedules, error: schError } = await supabase
    .from("schedules")
    .select("id,name,sector_id,period_start,period_end,status")
    .in("id", ids)
    .in("status", ["approved", "partially_approved"]);
  if (schError) throw schError;
  return ((schedules ?? []) as any[]).map((sch) => ({
    scheduleId: sch.id,
    name: sch.name,
    sectorId: sch.sector_id ?? null,
    periodStart: String(sch.period_start).slice(0, 10),
    periodEnd: String(sch.period_end).slice(0, 10),
    status: sch.status,
    overlappingDays: (rows as any[]).filter((r) => r.schedule_id === sch.id).length,
  })).sort((a, b) => b.periodEnd.localeCompare(a.periodEnd));
}

export type AddMode = "direct" | "cycle_end" | "immediate";

export interface AddResult {
  inserted: number;
  effectiveDate: string;
  summary: string;
  transitionRecorded: boolean;
}

export interface AddInput {
  companyId: string;
  schedule: {
    id: string;
    name: string;
    period_start: string;
    period_end: string;
    status: string;
    sector_id?: string | null;
    config_snapshot?: unknown;
  };
  employee: { id: string; name: string };
  mode: AddMode;
  prior: PriorSchedule[];
  today: string;
  /** Ajuste das 11h escolhido pelo RH; obrigatório se houver conflito. */
  adjustment?: InterjornadaAdjustment | null;
}

export interface AddPreview {
  effectiveDate: string;
  summary: string;
  entriesCount: number;
  interjornada: InterjornadaConflict | null;
}

/**
 * Adiciona o colaborador à escala de setor pelo motor novo.
 * - direct: sem escala anterior; gera o período inteiro.
 * - cycle_end: mantém a antiga até fechar o ciclo; gera só da vigência
 *   em diante nesta escala e registra a transição (2306).
 * - immediate: encerra as entradas futuras dele nas escalas antigas
 *   (passado e batidas ficam) e gera da vigência (hoje) em diante.
 */
async function prepareAddition(input: AddInput) {
  const { companyId, schedule, employee, mode, prior, today } = input;
  const periodStart = schedule.period_start.slice(0, 10);
  const periodEnd = schedule.period_end.slice(0, 10);
  if (!schedule.sector_id) {
    throw new Error(
      "Esta escala é do modelo antigo (sem setor). Adicionar colaborador nela geraria pelo horário de funcionamento, fora da regra 5x2/12x36. Gere a escala pela prévia do setor em Horários → Escalas.",
    );
  }
  const config = await loadSectorEngineConfig(companyId, schedule);
  if (!config) {
    throw new Error(
      "Não encontrei a configuração de escala deste setor. Configure o setor em Horários → Escalas, salve e tente de novo.",
    );
  }

  const cycleEnd = prior.length
    ? prior.map((p) => p.periodEnd).sort().slice(-1)[0]
    : null;
  const effectiveDate = mode === "cycle_end" && cycleEnd
    ? addDaysISODate(cycleEnd, 1)
    : mode === "immediate"
      ? (today > periodStart ? today : periodStart)
      : periodStart;

  // Quem já está na escala (locked) + dados do novo (âncora só se for
  // deste setor/modelo; ausência/férias e admissão/desligamento entram).
  const [entriesRes, empRes, assignRes, absenceRes] = await Promise.all([
    supabase.from("schedule_entries").select("*").eq("schedule_id", schedule.id),
    supabase.from("employees")
      .select("id,name,admission_date,termination_effective_date")
      .eq("id", employee.id).maybeSingle(),
    supabase.from("schedule_employee_assignments").select("*")
      .eq("company_id", companyId).eq("employee_id", employee.id)
      .lte("valid_from", periodEnd)
      .or(`valid_to.is.null,valid_to.gte.${periodStart}`)
      .order("valid_from", { ascending: false }),
    supabase.from("employee_absences")
      .select("absence_type,start_date,end_date")
      .eq("company_id", companyId).eq("employee_id", employee.id)
      .lte("start_date", periodEnd).gte("end_date", periodStart),
  ]);
  if (entriesRes.error) throw entriesRes.error;
  const existingRows = (entriesRes.data ?? []) as any[];
  if (existingRows.some((r) => r.employee_id === employee.id)) {
    throw new Error(`${employee.name} já está nesta escala. Recarregue a tela para ver a linha dele.`);
  }
  const memberIds = [...new Set(existingRows.map((r) => r.employee_id))];
  const { data: memberRows } = memberIds.length
    ? await supabase.from("employees").select("id,name").in("id", memberIds)
    : { data: [] as any[] };
  const nameById = new Map(((memberRows ?? []) as any[]).map((r) => [r.id, r.name]));
  const existing: ExistingScheduleMember[] = memberIds.map((id) => ({
    id,
    name: nameById.get(id) ?? "(colaborador)",
    entries: existingRows
      .filter((r) => r.employee_id === id)
      .map((r) => ({
        employeeId: id,
        date: String(r.entry_date).slice(0, 10),
        entryType: r.entry_type,
        startTime: r.start_time ? timeHHMM(r.start_time) : null,
        endTime: r.end_time ? timeHHMM(r.end_time) : null,
        breakStart: r.break_start ? timeHHMM(r.break_start) : null,
        breakEnd: r.break_end ? timeHHMM(r.break_end) : null,
        breakParts: Array.isArray(r.break_parts) ? r.break_parts : null,
        endDayOffset: r.end_day_offset ?? 0,
        restKind: r.rest_kind ?? null,
        origin: "generated" as const,
        locked: true,
      })),
  }));

  const assignment = ((assignRes.data ?? []) as any[])[0] ?? null;
  const ownAnchor = assignment
    && assignment.sector_id === schedule.sector_id
    && assignment.model === config.model
    ? String(assignment.anchor_date).slice(0, 10)
    : null;
  const emp: any = empRes.data;
  // Horário especial permanente dele neste setor (2309): a escala nasce
  // com o horário dele; sem a migration, segue o padrão do setor.
  const specials = await loadSpecialShifts(companyId);
  const special = specialFor(specials.shifts, employee.id, schedule.sector_id);
  const plan = planNewEmployeeEntries({
    config,
    periodStart,
    periodEnd,
    existing,
    employee: {
      id: employee.id,
      name: employee.name,
      anchorDate: ownAnchor,
      shiftOverride: special ? specialShiftConfig(config.shift, special) : null,
      admissionDate: emp?.admission_date ? String(emp.admission_date).slice(0, 10) : null,
      terminationDate: emp?.termination_effective_date
        ? String(emp.termination_effective_date).slice(0, 10) : null,
      absences: ((absenceRes.data ?? []) as any[]).map((r) => ({
        start: String(r.start_date).slice(0, 10),
        end: String(r.end_date).slice(0, 10),
        type: r.absence_type === "vacation" ? "FE" as const : "A" as const,
      })),
    },
    effectiveDate,
  });

  // Interjornada 11h: última saída programada dele em outra escala
  // aprovada antes da primeira entrada nova x primeira entrada nova.
  const firstWork = plan.entries.find((e) => e.entryType === "T" && e.startTime);
  let interjornada: InterjornadaConflict | null = null;
  let lastExitRow: any = null;
  if (firstWork?.startTime) {
    const firstEntry: ShiftBoundary = {
      date: firstWork.date,
      time: firstWork.startTime,
      minutes: toMinutes(firstWork.date, firstWork.startTime),
    };
    const { data: prevRows } = await supabase
      .from("schedule_entries")
      .select("id,schedule_id,entry_date,start_time,end_time,end_day_offset,notes")
      .eq("employee_id", employee.id)
      .neq("schedule_id", schedule.id)
      .eq("entry_type", "T")
      .gte("entry_date", addDaysISODate(firstWork.date, -3))
      .lte("entry_date", firstWork.date)
      .order("entry_date", { ascending: false });
    const prevIds = [...new Set(((prevRows ?? []) as any[]).map((r) => r.schedule_id))];
    const { data: prevSchedules } = prevIds.length
      ? await supabase.from("schedules").select("id,name,status")
        .in("id", prevIds).in("status", ["approved", "partially_approved"])
      : { data: [] as any[] };
    const approvedPrev = new Map(((prevSchedules ?? []) as any[]).map((x) => [x.id, x.name]));
    let lastExit: ShiftBoundary | null = null;
    for (const r of (prevRows ?? []) as any[]) {
      if (!approvedPrev.has(r.schedule_id) || !r.end_time) continue;
      // No immediate, entradas de hoje em diante da antiga serão
      // encerradas — a última saída que conta é a anterior a hoje.
      const date = String(r.entry_date).slice(0, 10);
      if (mode === "immediate" && date >= today) continue;
      const exitMinutes = toMinutes(date, timeHHMM(r.end_time), r.end_day_offset ?? 0);
      if (exitMinutes > firstEntry.minutes) continue;
      if (!lastExit || exitMinutes > lastExit.minutes) {
        const exit = fromMinutes(exitMinutes);
        lastExit = {
          date: exit.date, time: exit.time, minutes: exitMinutes,
          entryId: r.id, scheduleId: r.schedule_id,
          scheduleName: approvedPrev.get(r.schedule_id),
        };
        lastExitRow = r;
      }
    }
    const nextWork = plan.entries.find(
      (e) => e.entryType === "T" && e.date > firstWork.date);
    interjornada = detectInterjornada({
      lastExit,
      firstEntry,
      firstEndMinutes: firstWork.endTime
        ? toMinutes(firstWork.date, firstWork.endTime, firstWork.endDayOffset ?? 0)
        : null,
      lastStartMinutes: lastExitRow?.start_time
        ? toMinutes(String(lastExitRow.entry_date).slice(0, 10), timeHHMM(lastExitRow.start_time))
        : null,
      nextWorkDate: nextWork?.date ?? null,
    });
  }

  return { config, effectiveDate, plan, assignment, interjornada, lastExitRow, special };
}

/** Prévia sem gravar: resumo + conflito de interjornada, se houver. */
export async function previewAddEmployee(input: AddInput): Promise<AddPreview> {
  const prepared = await prepareAddition(input);
  return {
    effectiveDate: prepared.effectiveDate,
    summary: prepared.plan.summary,
    entriesCount: prepared.plan.entries.length,
    interjornada: prepared.interjornada,
  };
}

export async function addEmployeeToSectorSchedule(input: AddInput): Promise<AddResult> {
  const { companyId, schedule, employee, mode, prior, today } = input;
  const periodStart = schedule.period_start.slice(0, 10);
  const periodEnd = schedule.period_end.slice(0, 10);
  const prepared = await prepareAddition(input);
  const { config, effectiveDate, assignment, interjornada, lastExitRow, special } = prepared;
  let plan = prepared.plan;
  let adjustmentNote = "";
  if (interjornada) {
    if (!input.adjustment) throw new Error(interjornada.message);
    const applied = applyInterjornadaAdjustment(plan.entries, interjornada, input.adjustment);
    plan = { ...plan, entries: applied.entries };
    adjustmentNote = applied.note;
  }

  // Nunca dois setores no mesmo dia: confere os dias gerados contra o
  // que ele já tem em outras escalas aprovadas (fora o que o modo
  // immediate vai encerrar de hoje em diante).
  const generatedDays = new Set(plan.entries.map((e) => e.date));
  if (generatedDays.size) {
    const { data: clashRows, error: clashError } = await supabase
      .from("schedule_entries")
      .select("schedule_id,entry_date")
      .eq("employee_id", employee.id)
      .neq("schedule_id", schedule.id)
      .gte("entry_date", periodStart)
      .lte("entry_date", periodEnd);
    if (clashError) throw clashError;
    const clashIds = [...new Set(((clashRows ?? []) as any[]).map((r) => r.schedule_id))];
    const { data: clashSchedules } = clashIds.length
      ? await supabase.from("schedules").select("id,name,status")
        .in("id", clashIds).in("status", ["approved", "partially_approved"])
      : { data: [] as any[] };
    const approvedIds = new Map(((clashSchedules ?? []) as any[]).map((s) => [s.id, s.name]));
    const clash = ((clashRows ?? []) as any[]).find((r) => {
      const date = String(r.entry_date).slice(0, 10);
      if (!approvedIds.has(r.schedule_id) || !generatedDays.has(date)) return false;
      // No immediate, os dias de hoje em diante da antiga são encerrados.
      return !(mode === "immediate" && date >= today);
    });
    if (clash) {
      throw new Error(
        `${employee.name} já tem o dia ${fmtDateBR(String(clash.entry_date).slice(0, 10))} escalado em "${approvedIds.get(clash.schedule_id)}". `
        + "Ele não pode ficar em duas escalas no mesmo dia — escolha manter a antiga até fechar o ciclo ou corrigir já a partir de hoje.",
      );
    }
  }

  // Immediate: encerra o futuro dele nas escalas antigas aprovadas.
  if (mode === "immediate" && prior.length) {
    const { error } = await supabase.from("schedule_entries").delete()
      .eq("employee_id", employee.id)
      .in("schedule_id", prior.map((p) => p.scheduleId))
      .gte("entry_date", today);
    if (error) throw error;
  }

  // Ajuste interjornada "encurtar o último dia antigo": sai mais cedo
  // na escala anterior, com a nota no histórico da entrada.
  if (interjornada && input.adjustment === "shorten_last" && lastExitRow) {
    const shortened = fromMinutes(interjornada.firstEntry.minutes - 11 * 60);
    const { error } = await supabase.from("schedule_entries").update({
      end_time: shortened.time,
      end_day_offset: shortened.date > String(lastExitRow.entry_date).slice(0, 10) ? 1 : 0,
      notes: [lastExitRow.notes, adjustmentNote].filter(Boolean).join(" "),
    }).eq("id", lastExitRow.id);
    if (error) throw error;
  }

  const decisionStatus = schedule.status === "approved" || schedule.status === "partially_approved"
    ? "approved" : "pending";
  const rows = plan.entries.map((entry) => ({
    schedule_id: schedule.id,
    employee_id: employee.id,
    entry_date: entry.date,
    entry_type: entry.entryType,
    start_time: entry.startTime || null,
    end_time: entry.endTime || null,
    break_start: entry.breakStart || null,
    break_end: entry.breakEnd || null,
    break_parts: Array.isArray(entry.breakParts) && entry.breakParts.length
      ? entry.breakParts : null,
    decision_status: decisionStatus,
    sector_id: schedule.sector_id,
    model: config.model,
    end_day_offset: entry.endDayOffset ?? 0,
    rest_kind: entry.restKind ?? null,
    origin: "generated",
    locked: false,
    notes: entry.notes ?? null,
  }));
  for (let i = 0; i < rows.length; i += 500) {
    const batch = rows.slice(i, i + 500);
    const { error } = await supabase.from("schedule_entries").insert(batch);
    if (error && /break_parts|does not exist|schema cache/i.test(String(error.message ?? ""))) {
      const { error: retryError } = await supabase.from("schedule_entries")
        .insert(batch.map(({ break_parts, ...row }) => row));
      if (retryError) throw retryError;
    } else if (error) throw error;
  }

  // Âncora/fase dele neste setor para o próximo ciclo.
  if (plan.anchorDate) {
    const current = assignment;
    const same = current
      && current.sector_id === schedule.sector_id
      && current.model === config.model
      && String(current.anchor_date).slice(0, 10) === plan.anchorDate
      && !current.valid_to;
    if (!same) {
      if (current && !current.valid_to) {
        await supabase.from("schedule_employee_assignments")
          .update({ valid_to: addDaysISODate(effectiveDate, -1) })
          .eq("id", current.id);
      }
      const { error } = await supabase.from("schedule_employee_assignments").insert({
        company_id: companyId,
        employee_id: employee.id,
        sector_id: schedule.sector_id,
        model: config.model,
        rest_distribution: config.restDistribution,
        // Não grava o turno do setor como exceção individual: especial
        // mora em employee_special_shifts; sem especial, NULL = setor.
        shift_start: special?.start ?? null,
        shift_end: special?.end ?? null,
        break_start: null,
        break_end: null,
        break_mode: config.shift.breakMode,
        anchor_date: plan.anchorDate,
        valid_from: effectiveDate,
        valid_to: null,
        source: "generated",
        notes: null,
      });
      if (error) throw error;
    }
  }

  // Vigência da troca (2306) quando havia escala anterior.
  let transitionRecorded = false;
  if (prior.length && mode !== "direct") {
    const transitionRow = {
      company_id: companyId,
      employee_id: employee.id,
      from_sector_id: prior[0].sectorId,
      to_sector_id: schedule.sector_id,
      effective_date: effectiveDate,
      mode: mode === "immediate" ? "immediate" : "cycle_end",
      notes: adjustmentNote || null,
    };
    let { error } = await supabase.from("schedule_sector_transitions").insert(transitionRow);
    if (error && /notes|does not exist|schema cache/i.test(String(error.message ?? ""))) {
      // Sem a coluna notes (migration 2308): registra sem a nota; o
      // ajuste continua nas entradas afetadas.
      const { notes, ...withoutNotes } = transitionRow;
      ({ error } = await supabase.from("schedule_sector_transitions").insert(withoutNotes));
    }
    transitionRecorded = !error;
  }

  return {
    inserted: rows.length,
    effectiveDate,
    summary: adjustmentNote ? `${plan.summary} ${adjustmentNote}` : plan.summary,
    transitionRecorded,
  };
}
