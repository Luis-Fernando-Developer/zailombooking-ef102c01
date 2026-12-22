// Horário especial permanente por funcionário (2026-12-22).
//
// O funcionário tem entrada/saída próprias dentro do setor (ex.: setor
// 06:00–15:24, ele 05:00–14:24 ou 07:00–16:24 todo dia). A escala nasce
// com o horário dele, então o ponto compara com ele: deslocamento
// combinado não vira atraso nem hora extra. O vínculo é funcionário ×
// setor (employee_special_shifts, migration 2309): trocar de setor não
// carrega o especial em silêncio — a tela pergunta manter ou voltar ao
// padrão do setor novo.

import type { ShiftConfig } from "@/lib/scheduleEngine";

export interface SpecialShift {
  employeeId: string;
  sectorId: string;
  start: string; // HH:MM
  end: string; // HH:MM
}

export function timeToMinutes(value: string): number | null {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(value ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** Duração de relógio do turno, virando o dia no noturno. */
export function shiftSpanMinutes(start: string, end: string): number | null {
  const s = timeToMinutes(start);
  const e = timeToMinutes(end);
  if (s === null || e === null) return null;
  const diff = e - s;
  return diff > 0 ? diff : diff + 24 * 60;
}

export interface SpecialShiftCheck {
  /** Erro que impede salvar (português). */
  error: string | null;
  /** Diferença de carga diária vs setor, em minutos (0 = mesma carga). */
  loadDiffMinutes: number;
  /** Aviso de carga diferente; exige confirmação explícita. */
  warning: string | null;
}

export function checkSpecialShift(input: {
  sectorStart: string;
  sectorEnd: string;
  start: string;
  end: string;
  breakMinutes: number;
}): SpecialShiftCheck {
  const sectorSpan = shiftSpanMinutes(input.sectorStart, input.sectorEnd);
  const span = shiftSpanMinutes(input.start, input.end);
  if (span === null) {
    return {
      error: "Informe a entrada e a saída do horário especial (HH:MM).",
      loadDiffMinutes: 0, warning: null,
    };
  }
  if (span <= input.breakMinutes) {
    return {
      error: `O turno especial (${input.start}–${input.end}) não comporta o intervalo de ${input.breakMinutes} min do setor. Alongue o turno ou ajuste o intervalo do setor.`,
      loadDiffMinutes: 0, warning: null,
    };
  }
  if (span > 16 * 60) {
    return {
      error: "Turno especial maior que 16 horas não é permitido. Confira entrada e saída.",
      loadDiffMinutes: 0, warning: null,
    };
  }
  const diff = sectorSpan === null ? 0 : span - sectorSpan;
  const warning = diff !== 0
    ? `A carga diária dele fica ${Math.abs(diff)} min ${diff > 0 ? "maior" : "menor"} que a do setor `
      + `(${input.sectorStart}–${input.sectorEnd}). Se é jornada ${diff > 0 ? "alongada" : "reduzida"} combinada, confirme para salvar.`
    : null;
  return { error: null, loadDiffMinutes: diff, warning };
}

/** ShiftConfig do motor para o funcionário com horário especial. */
export function specialShiftConfig(
  sectorShift: ShiftConfig,
  special: { start: string; end: string },
): ShiftConfig {
  return {
    ...sectorShift,
    start: special.start,
    end: special.end,
    // Intervalo continua o do setor (duração escalonada dentro do
    // turno dele); horário fixo legado não acompanha o deslocamento.
    breakStart: null,
    breakEnd: null,
  };
}

function rowToSpecial(row: any): SpecialShift {
  return {
    employeeId: row.employee_id,
    sectorId: row.sector_id,
    start: String(row.shift_start).slice(0, 5),
    end: String(row.shift_end).slice(0, 5),
  };
}

export function specialFor(
  shifts: SpecialShift[], employeeId: string, sectorId: string | null,
): SpecialShift | null {
  if (!sectorId) return null;
  return shifts.find((s) => s.employeeId === employeeId && s.sectorId === sectorId) ?? null;
}
