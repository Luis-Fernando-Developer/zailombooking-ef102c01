// Edição manual de um dia na escala gerada por setor.
//
// O RH clica num dia e ajusta: tipo (trabalho/folga/férias/atestado/
// ausência), entrada/saída daquele dia (horário especial pontual, ex.:
// setor 06:00–15:24 e ele 07:00–16:24) e intervalo. O ponto, a folha
// e os slots leem schedule_entries, então o horário editado é o
// esperado — atraso/hora extra contam a partir dele, sem gerar
// atraso/extra pelo deslocamento combinado.
//
// Regras puras aqui; gravação/auditoria/ausência ficam no diálogo.

import { INTERJORNADA_MINUTES, fmtDuration, toMinutes } from "@/lib/interjornada";
import { fmtDateBR } from "@/lib/sectorTransition";

export type DayEditKind = "work" | "off" | "vacation" | "sick" | "absence";

export const DAY_EDIT_LABEL: Record<DayEditKind, string> = {
  work: "Trabalho",
  off: "Folga",
  vacation: "Férias",
  sick: "Atestado médico",
  absence: "Ausência",
};

/** Tipo gravado em schedule_entries para cada escolha da tela. */
export function entryTypeFor(kind: DayEditKind): "T" | "F" | "FE" | "A" {
  switch (kind) {
    case "work": return "T";
    case "off": return "F";
    case "vacation": return "FE";
    default: return "A";
  }
}

/** Tipo gravado em employee_absences (null = não é ausência). */
export function absenceTypeFor(kind: DayEditKind): string | null {
  switch (kind) {
    case "vacation": return "vacation";
    case "sick": return "sick_leave";
    case "absence": return "other";
    default: return null;
  }
}

export function kindFromEntry(entryType: string, absenceType?: string | null): DayEditKind {
  if (entryType === "T") return "work";
  if (entryType === "FE") return "vacation";
  if (entryType === "A") return absenceType === "sick_leave" ? "sick" : "absence";
  return "off";
}

export interface DayEditInput {
  kind: DayEditKind;
  startTime: string;
  endTime: string;
  breakStart: string;
  breakEnd: string;
  reason: string;
}

export interface NeighborShift {
  date: string;
  startTime: string | null;
  endTime: string | null;
  endDayOffset?: number | null;
}

function hhmmToMin(t: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(t.slice(0, 5));
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * Valida o ajuste do dia. Devolve erro em português ou null.
 * Turno que vira a meia-noite (saída menor que entrada) é plantão
 * noturno válido; intervalo precisa caber dentro do turno.
 */
export function validateDayEdit(input: DayEditInput): string | null {
  if ((input.kind === "sick" || input.kind === "absence") && !input.reason.trim()) {
    return input.kind === "sick"
      ? "Informe o motivo do atestado para salvar."
      : "Informe o motivo da ausência para salvar.";
  }
  if (input.kind !== "work") return null;

  const start = hhmmToMin(input.startTime);
  const endRaw = hhmmToMin(input.endTime);
  if (start == null || endRaw == null) {
    return "Informe o horário de entrada e o de saída daquele dia.";
  }
  const end = endRaw <= start ? endRaw + 1440 : endRaw;
  if (end - start < 30) {
    return "A jornada daquele dia ficou menor que 30 minutos — confira entrada e saída.";
  }
  if (end - start > 16 * 60) {
    return "A jornada daquele dia passou de 16 horas — confira entrada e saída.";
  }

  const hasBreakStart = !!input.breakStart;
  const hasBreakEnd = !!input.breakEnd;
  if (hasBreakStart !== hasBreakEnd) {
    return "Informe o início e o fim do intervalo, ou deixe os dois vazios.";
  }
  if (hasBreakStart && hasBreakEnd) {
    let bs = hhmmToMin(input.breakStart)!;
    let be = hhmmToMin(input.breakEnd)!;
    if (bs < start) bs += 1440;
    if (be <= bs) be += 1440;
    if (bs < start || be > end) {
      return "O intervalo precisa ficar dentro do horário de trabalho daquele dia.";
    }
    if (be - bs > 4 * 60) {
      return "O intervalo passou de 4 horas — confira o início e o fim da pausa.";
    }
  }
  return null;
}

/**
 * Descanso de 11h contra os dias vizinhos de trabalho. Devolve a
 * mensagem de bloqueio em português ou null quando está tudo certo.
 */
export function interjornadaBlock(input: {
  date: string;
  kind: DayEditKind;
  startTime: string;
  endTime: string;
  prev: NeighborShift | null;
  next: NeighborShift | null;
}): string | null {
  if (input.kind !== "work") return null;
  const startMin = toMinutes(input.date, input.startTime);
  const endRaw = toMinutes(input.date, input.endTime);
  const endMin = endRaw <= startMin ? endRaw + 1440 : endRaw;

  if (input.prev?.endTime) {
    const prevEnd = toMinutes(input.prev.date, input.prev.endTime, input.prev.endDayOffset ?? 0);
    const rest = startMin - prevEnd;
    if (rest < INTERJORNADA_MINUTES) {
      const earliest = prevEnd + INTERJORNADA_MINUTES;
      const hh = String(Math.floor((earliest % 1440) / 60)).padStart(2, "0");
      const mm = String(earliest % 60).padStart(2, "0");
      return `Descanso entre jornadas menor que 11h: ele sai ${fmtDateBR(input.prev.date)} `
        + `às ${input.prev.endTime.slice(0, 5)} e entraria ${fmtDateBR(input.date)} às `
        + `${input.startTime.slice(0, 5)} — só ${fmtDuration(rest)} de descanso. `
        + `Atrase a entrada para ${hh}:${mm} ou ajuste o dia anterior. Nada foi salvo.`;
    }
  }
  if (input.next?.startTime) {
    const nextStart = toMinutes(input.next.date, input.next.startTime);
    const rest = nextStart - endMin;
    if (rest < INTERJORNADA_MINUTES) {
      return `Descanso entre jornadas menor que 11h: ele sairia ${fmtDateBR(input.date)} `
        + `às ${input.endTime.slice(0, 5)} e entra de novo ${fmtDateBR(input.next.date)} às `
        + `${input.next.startTime.slice(0, 5)} — só ${fmtDuration(rest)} de descanso. `
        + "Encurte este dia ou ajuste o dia seguinte. Nada foi salvo.";
    }
  }
  return null;
}

/** Patch de schedule_entries para o ajuste (sem origin/nota). */
export function dayEditPatch(input: DayEditInput) {
  if (input.kind !== "work") {
    return {
      entry_type: entryTypeFor(input.kind),
      start_time: null,
      end_time: null,
      break_start: null,
      break_end: null,
      break_parts: null,
      end_day_offset: 0,
      rest_kind: input.kind === "off" ? "compensatory" : null,
    };
  }
  const start = hhmmToMin(input.startTime)!;
  const end = hhmmToMin(input.endTime)!;
  const hasBreak = !!input.breakStart && !!input.breakEnd;
  return {
    entry_type: "T" as const,
    start_time: input.startTime.slice(0, 5),
    end_time: input.endTime.slice(0, 5),
    break_start: hasBreak ? input.breakStart.slice(0, 5) : null,
    break_end: hasBreak ? input.breakEnd.slice(0, 5) : null,
    break_parts: hasBreak
      ? [{ start: input.breakStart.slice(0, 5), end: input.breakEnd.slice(0, 5) }]
      : null,
    end_day_offset: end <= start ? 1 : 0,
    rest_kind: null,
  };
}

export function describeDayEdit(input: DayEditInput): string {
  if (input.kind === "work") {
    const brk = input.breakStart && input.breakEnd
      ? `, intervalo ${input.breakStart.slice(0, 5)}–${input.breakEnd.slice(0, 5)}`
      : ", sem intervalo";
    return `trabalho ${input.startTime.slice(0, 5)}–${input.endTime.slice(0, 5)}${brk}`;
  }
  const base = DAY_EDIT_LABEL[input.kind].toLowerCase();
  return input.reason.trim() ? `${base} (${input.reason.trim()})` : base;
}
