/**
 * Enfileira S-2206 de jornada (EC 141/2026) na fila esocial_events:
 * atualização em massa, ajuste manual e mudanças futuras de
 * setor/escala/jornada. Nunca transmite sozinho — nasce validado ou
 * com erro explicado, como os demais eventos, e o RH transmite.
 */
import { supabase } from "@/lib/supabaseClient";
import {
  buildS2206Xml, validateS2206,
  type EmployerEsocialSettings, type EsocialEmployee,
} from "@/lib/esocial";
import {
  deriveJourney, journeyDescription, journeyWarnings,
  type JourneyDerivation, type JourneyDerivationInput,
} from "@/lib/esocialJourney";

export interface JourneyRow {
  employee: EsocialEmployee & { org_group_id: string | null; sectorName: string | null };
  input: JourneyDerivationInput;
  derived: JourneyDerivation;
  overrideReason: string | null;
  lastStatus: string | null;
  alreadyUpdated: boolean;
}

type Row = Record<string, any>;

export async function loadJourneyRows(companyId: string): Promise<JourneyRow[]> {
  const [emps, groups, sectors, configs, assignments, journeySettings, overrides, events] =
    await Promise.all([
      supabase.from("employees")
        .select("id,name,is_active,registration_number,admission_date,created_at,org_group_id,termination_effective_date")
        .eq("company_id", companyId).eq("employee_type", "fixo").order("name"),
      supabase.from("company_groups").select("id,sector_id").eq("company_id", companyId),
      supabase.from("company_sectors").select("id,name").eq("company_id", companyId),
      supabase.from("schedule_sector_configs").select("*").eq("company_id", companyId),
      supabase.from("schedule_employee_assignments").select("*")
        .eq("company_id", companyId).order("valid_from", { ascending: false }),
      supabase.from("company_work_journey_settings").select("*")
        .eq("company_id", companyId).maybeSingle(),
      supabase.from("employee_esocial_journey").select("*").eq("company_id", companyId),
      supabase.from("esocial_events")
        .select("employee_id,event_type,reference_key,status,xml")
        .eq("company_id", companyId).in("event_type", ["S-2206", "S-2200"]),
    ]);
  const dataRows = await supabase.from("employee_esocial_data")
    .select("*").eq("company_id", companyId);
  const dataByEmployee = new Map((dataRows.data ?? []).map((d: Row) => [d.employee_id, d]));
  const sectorByGroup = new Map((groups.data ?? []).map((g: Row) => [g.id, g.sector_id]));
  const sectorName = new Map((sectors.data ?? []).map((s: Row) => [s.id, s.name]));
  const configBySector = new Map(
    (configs.data ?? []).filter((c: Row) => c.active !== false)
      .map((c: Row) => [c.sector_id, c]),
  );
  const today = new Date().toISOString().slice(0, 10);
  const assignmentByEmployee = new Map<string, Row>();
  for (const a of assignments.data ?? []) {
    if (a.valid_from <= today && (!a.valid_to || a.valid_to >= today) &&
        !assignmentByEmployee.has(a.employee_id)) {
      assignmentByEmployee.set(a.employee_id, a);
    }
  }
  const overrideByEmployee = new Map(
    (overrides.data ?? []).map((o: Row) => [o.employee_id, o]),
  );
  const updatedEmployees = new Set<string>();
  for (const e of events.data ?? []) {
    if (!e.employee_id) continue;
    if (e.status === "transmitted" || e.status === "exported") {
      // S-2206 transmitido, ou S-2200 cujo XML já leva horContratual.
      // S-2200 antigo (antes do pacote) não conta: esse vínculo ainda
      // precisa do S-2206 de atualização até 15/01/2027.
      const s2200ComJornada =
        e.event_type === "S-2200" && String(e.xml ?? "").includes("<horContratual");
      if (e.event_type === "S-2206" || s2200ComJornada) {
        updatedEmployees.add(e.employee_id);
      }
    }
  }
  const companyJourney = journeySettings.data as Row | null;
  return (emps.data ?? [])
    .filter((e: Row) => e.is_active !== false && !e.termination_effective_date)
    .map((e: Row) => {
      const sectorId = e.org_group_id ? sectorByGroup.get(e.org_group_id) : null;
      const config = sectorId ? configBySector.get(sectorId) : null;
      const assignment = assignmentByEmployee.get(e.id);
      const override = overrideByEmployee.get(e.id);
      const input: JourneyDerivationInput = {
        model: assignment?.model ?? config?.model ?? null,
        restDistribution:
          assignment?.rest_distribution ?? config?.rest_distribution ?? null,
        anchorDate: assignment?.anchor_date ?? null,
        phaseRotationWeeks: config?.phase_rotation_weeks ?? null,
        sundayExtraOffAuto: config?.sunday_extra_off_auto ?? null,
        weeklyHours:
          (config?.weekly_hours != null ? Number(config.weekly_hours) : null) ??
          (companyJourney?.weekly_hours != null ? Number(companyJourney.weekly_hours) : null),
        shiftStart: assignment?.shift_start ?? config?.shift_start ??
          companyJourney?.default_shift_start ?? null,
        shiftEnd: assignment?.shift_end ?? config?.shift_end ??
          companyJourney?.default_shift_end ?? null,
        breakStart: assignment?.break_start ?? config?.break_start ??
          companyJourney?.default_break_start ?? null,
        breakEnd: assignment?.break_end ?? config?.break_end ??
          companyJourney?.default_break_end ?? null,
        overrideCode: override?.tp_jornada_override ?? null,
      };
      return {
        employee: {
          id: e.id, name: e.name,
          registration_number: e.registration_number,
          admission_date: e.admission_date ??
            (e.created_at ? String(e.created_at).slice(0, 10) : null),
          is_active: e.is_active,
          data: dataByEmployee.get(e.id) ?? null,
          org_group_id: e.org_group_id,
          sectorName: sectorId ? sectorName.get(sectorId) ?? null : null,
        },
        input,
        derived: deriveJourney(input),
        overrideReason: override?.override_reason ?? null,
        lastStatus: override?.last_status ?? null,
        alreadyUpdated: updatedEmployees.has(e.id),
      } satisfies JourneyRow;
    });
}

export interface QueueJourneyResult {
  queued: number;
  skipped: number;
  pending: number;
  warnings: string[];
}

/**
 * Gera S-2206 para os funcionários indicados (ou todos os fixos
 * ativos). Sem `force`, só enfileira quem mudou de assinatura desde
 * o último enfileiramento. Evento exportado/transmitido com a mesma
 * referência nunca é sobrescrito.
 */
export async function queueJourneyEvents(input: {
  companyId: string;
  userId: string | null;
  changeDate: string;
  description: string;
  employeeIds?: string[] | null;
  sectorId?: string | null;
  force?: boolean;
}): Promise<QueueJourneyResult> {
  const result: QueueJourneyResult = { queued: 0, skipped: 0, pending: 0, warnings: [] };
  const { data: settingsRow } = await supabase
    .from("company_esocial_settings").select("*")
    .eq("company_id", input.companyId).maybeSingle();
  if (!settingsRow) {
    result.warnings.push(
      "Configuração do eSocial ainda não salva: S-2206 de jornada não foi enfileirado.",
    );
    return result;
  }
  const settings = settingsRow as EmployerEsocialSettings;
  let rows = await loadJourneyRows(input.companyId);
  if (input.employeeIds?.length) {
    const wanted = new Set(input.employeeIds);
    rows = rows.filter((r) => wanted.has(r.employee.id));
  }
  if (input.sectorId) {
    const { data: groups } = await supabase.from("company_groups")
      .select("id").eq("company_id", input.companyId).eq("sector_id", input.sectorId);
    const groupIds = new Set((groups ?? []).map((g: Row) => g.id));
    rows = rows.filter((r) => r.employee.org_group_id && groupIds.has(r.employee.org_group_id));
  }
  const { data: existing } = await supabase.from("esocial_events")
    .select("reference_key,status").eq("company_id", input.companyId)
    .eq("event_type", "S-2206");
  const preserved = new Set(
    (existing ?? [])
      .filter((e: Row) => e.status === "exported" || e.status === "transmitted")
      .map((e: Row) => e.reference_key),
  );
  const { data: journeyRows } = await supabase
    .from("employee_esocial_journey").select("*").eq("company_id", input.companyId);
  const lastByEmployee = new Map(
    (journeyRows ?? []).map((j: Row) => [j.employee_id, j]),
  );

  const eventRows: Row[] = [];
  const journeyUpserts: Row[] = [];
  let sequence = 0;
  for (const row of rows) {
    const last = lastByEmployee.get(row.employee.id);
    if (!input.force && last?.last_signature === row.derived.signature) {
      result.skipped += 1;
      continue;
    }
    const referenceKey =
      `S-2206:${row.employee.id}:${input.changeDate}:${row.derived.signature}`;
    if (preserved.has(referenceKey)) { result.skipped += 1; continue; }
    const journey = {
      tpJornada: row.derived.code,
      weeklyHours: row.derived.weeklyHours,
      description: journeyDescription(row.input, input.changeDate),
      night: row.derived.night,
      pendingReason: row.derived.pendingReason,
    };
    const errors = validateS2206(settings, {
      employee: row.employee, changeDate: input.changeDate,
      description: input.description, journey,
    });
    result.warnings.push(...journeyWarnings(row.derived, input.changeDate)
      .map((w) => `${row.employee.name}: ${w}`));
    if (errors.length) result.pending += 1;
    sequence += 1;
    eventRows.push({
      company_id: input.companyId,
      employee_id: row.employee.id,
      event_type: "S-2206",
      competence_year: null, competence_month: null,
      reference_key: referenceKey,
      status: errors.length ? "validation_error" : "validated",
      xml: errors.length ? null : buildS2206Xml(settings, {
        employee: row.employee, changeDate: input.changeDate,
        description: input.description, journey,
      }, { sequence }),
      validation_errors: errors,
      source_table: "employee_esocial_journey",
      source_id: row.employee.id,
      exported_at: null,
      created_by: input.userId,
      updated_at: new Date().toISOString(),
    });
    journeyUpserts.push({
      company_id: input.companyId,
      employee_id: row.employee.id,
      tp_jornada_override: row.input.overrideCode,
      override_reason: row.overrideReason,
      last_code: row.derived.code,
      last_weekly_hours: row.derived.weeklyHours,
      last_signature: row.derived.signature,
      last_event_reference: referenceKey,
      last_status: errors.length ? "validation_error" : "validated",
      updated_at: new Date().toISOString(),
    });
    result.queued += 1;
  }
  if (eventRows.length) {
    const { error } = await supabase.from("esocial_events")
      .upsert(eventRows, { onConflict: "company_id,reference_key" });
    if (error) throw error;
    const { error: journeyError } = await supabase
      .from("employee_esocial_journey")
      .upsert(journeyUpserts, { onConflict: "company_id,employee_id" });
    if (journeyError) throw journeyError;
  }
  return result;
}
