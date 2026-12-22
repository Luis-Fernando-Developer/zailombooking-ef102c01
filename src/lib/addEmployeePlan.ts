// Parte pura de "adicionar colaborador numa escala de setor" (sem banco):
// o motor da prévia decide a fase do novo contra quem já está na escala.
// A camada de banco fica em addEmployeeToSectorSchedule.ts.

import {
  generateSectorSchedule,
  type EngineEmployee,
  type GeneratedEntry,
  type SectorScheduleConfig,
} from "@/lib/scheduleEngine";
import { fmtDateBR } from "@/lib/sectorTransition";

export interface ExistingScheduleMember {
  id: string;
  name: string;
  /** Entradas já gravadas dele nesta escala (viram locked no motor). */
  entries: GeneratedEntry[];
}

export interface AdditionPlan {
  entries: GeneratedEntry[];
  anchorDate: string | null;
  workDays: number;
  offDays: number;
  sundayWorkDays: number;
  summary: string;
}

/** Âncora inferida das entradas: 12x36 = 1º plantão; 5x2 = 1ª folga. */
export function inferAnchor(
  model: "5x2" | "12x36",
  entries: Array<{ date: string; entryType: string }>,
): string | null {
  const sorted = [...entries].sort((a, b) => a.date.localeCompare(b.date));
  const hit = model === "12x36"
    ? sorted.find((e) => e.entryType === "T")
    : sorted.find((e) => e.entryType === "F" || e.entryType === "DO");
  return hit ? hit.date.slice(0, 10) : null;
}

/**
 * Gera as entradas do novo funcionário pelo motor do setor, contra quem
 * já está na escala, só a partir de `effectiveDate` (vigência). A fase é
 * decidida no período inteiro para não quebrar o padrão ao filtrar.
 */
export function planNewEmployeeEntries(input: {
  config: SectorScheduleConfig;
  periodStart: string;
  periodEnd: string;
  existing: ExistingScheduleMember[];
  employee: EngineEmployee;
  effectiveDate: string;
}): AdditionPlan {
  const { config, periodStart, periodEnd, existing, employee } = input;
  const effective = input.effectiveDate < periodStart ? periodStart : input.effectiveDate;

  const employees: EngineEmployee[] = [
    ...existing.map((m) => ({
      id: m.id,
      name: m.name,
      anchorDate: inferAnchor(config.model, m.entries),
    })),
    employee,
  ];
  const lockedEntries = existing.flatMap((m) => m.entries);
  const result = generateSectorSchedule({
    config,
    employees,
    periodStart,
    periodEnd,
    // repeat_previous: quem já está mantém a fase; o novo, sem âncora,
    // entra na fase mais vazia respeitando limites e domingo.
    mode: "repeat_previous",
    lockedEntries,
  });

  const entries = result.entries
    .filter((e) => e.employeeId === employee.id && e.date.slice(0, 10) >= effective)
    .map((e) => ({ ...e, date: e.date.slice(0, 10), origin: "generated" as const }));

  const assignment = result.assignments.find((a) => a.employeeId === employee.id);
  const workDays = entries.filter((e) => e.entryType === "T").length;
  const offDays = entries.filter((e) => e.entryType === "F" || e.entryType === "DO").length;
  const sundayWorkDays = entries.filter(
    (e) => e.entryType === "T" && new Date(`${e.date}T00:00:00Z`).getUTCDay() === 0,
  ).length;
  const shift = employee.shiftOverride ?? config.shift;
  const summary = entries.length
    ? `${config.model} ${shift.start}–${shift.end}: ${workDays} dia(s) de trabalho e ${offDays} de folga`
      + (sundayWorkDays ? `, trabalhando ${sundayWorkDays} domingo(s)` : ", sem trabalhar domingo")
      + `, a partir de ${fmtDateBR(effective)}.`
    : `Sem dias nesta escala a partir de ${fmtDateBR(effective)}; entra no próximo ciclo.`;
  return {
    entries,
    anchorDate: assignment?.anchorDate ?? inferAnchor(config.model, entries),
    workDays,
    offDays,
    sundayWorkDays,
    summary,
  };
}

