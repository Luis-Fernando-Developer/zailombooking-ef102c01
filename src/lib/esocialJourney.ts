/**
 * Jornada do vínculo para o eSocial (EC 141/2026, NT S-1.3 08/2026).
 * Deriva o tpJornada da escala/jornada que o Booking já conhece —
 * nenhuma fonte nova. Sem jornada derivável = pendência explicada,
 * nunca código chutado (D2). Ajuste manual do RH vence o automático.
 */

export const TP_JORNADA_LABEL: Record<number, string> = {
  2: "Jornada 12x36",
  7: "Turno ininterrupto de revezamento",
  9: "Demais tipos de jornada",
  13: "Um DSR sempre no domingo e outro em dia fixo da semana",
  14: "Um DSR sempre no domingo e outro em dia variável",
  15: "Dois DSR em dias variáveis, com coincidência periódica com o domingo",
  16: "Dois DSR em dias fixos distintos do domingo, com folga extra periódica no domingo",
  17: "Dois DSR em dias variáveis, nunca coincidentes com o domingo",
  18: "Dois DSR em dias fixos, nunca coincidentes com o domingo",
  19: "Regime compensatório diferente do 5x2 (convenção/acordo/portaria), média de duas folgas semanais",
};

export const TP_JORNADA_MANUAL_CODES = [2, 7, 9, 13, 14, 15, 16, 17, 18, 19];

export interface JourneyDerivationInput {
  model: "5x2" | "12x36" | null;
  restDistribution: "consecutive" | "separated" | null;
  /** 5x2: primeiro dia de folga do par; 12x36: dia de plantão. */
  anchorDate: string | null;
  phaseRotationWeeks: number | null;
  sundayExtraOffAuto: boolean | null;
  weeklyHours: number | null;
  shiftStart: string | null;
  shiftEnd: string | null;
  breakStart: string | null;
  breakEnd: string | null;
  overrideCode: number | null;
}

export interface JourneyDerivation {
  code: number | null;
  weeklyHours: number | null;
  night: boolean;
  source: "manual" | "automatic" | "pending";
  pendingReason: string | null;
  description: string;
  signature: string;
}

const WEEKDAY = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];

function weekdayOf(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).getDay();
}

export function journeyDescription(input: JourneyDerivationInput, changeDate: string): string {
  if (changeDate >= "2026-12-16" && changeDate <= "2027-12-15") {
    return "Horário de trabalho durante período de transição da EC 141/2026";
  }
  const parts: string[] = [];
  if (input.model) parts.push(input.model);
  if (input.shiftStart && input.shiftEnd) {
    parts.push(`${input.shiftStart.slice(0, 5)} às ${input.shiftEnd.slice(0, 5)}`);
  }
  if (input.breakStart && input.breakEnd) {
    parts.push(`intervalo ${input.breakStart.slice(0, 5)} às ${input.breakEnd.slice(0, 5)}`);
  }
  if (input.model === "5x2" && input.anchorDate) {
    const phase = weekdayOf(input.anchorDate);
    const other = input.restDistribution === "separated" ? (phase + 3) % 7 : (phase + 1) % 7;
    parts.push(`folgas ${WEEKDAY[phase]} e ${WEEKDAY[other]}`);
  }
  return parts.join(", ") || "Jornada conforme escala configurada";
}

function isNight(shiftStart: string | null, shiftEnd: string | null): boolean {
  if (!shiftStart || !shiftEnd) return false;
  const start = Number(shiftStart.slice(0, 2));
  const end = Number(shiftEnd.slice(0, 2));
  return end <= start || start >= 18 || end <= 5;
}

export function deriveJourney(input: JourneyDerivationInput): JourneyDerivation {
  const weeklyHours = input.weeklyHours && input.weeklyHours > 0
    ? Math.round(input.weeklyHours * 100) / 100 : null;
  const base = {
    weeklyHours,
    night: isNight(input.shiftStart, input.shiftEnd),
    description: journeyDescription(input, "2026-12-16"),
  };
  const signature = [
    input.model ?? "-", input.restDistribution ?? "-",
    input.anchorDate ?? "-", input.phaseRotationWeeks ?? "-",
    input.sundayExtraOffAuto ? "extra" : "-",
    weeklyHours ?? "-", input.shiftStart ?? "-", input.shiftEnd ?? "-",
    input.overrideCode ?? "-",
  ].join("|");
  if (input.overrideCode && TP_JORNADA_LABEL[input.overrideCode]) {
    return { ...base, code: input.overrideCode, source: "manual", pendingReason: null, signature };
  }
  if (!input.model) {
    return {
      ...base, code: null, source: "pending", signature,
      pendingReason: "Sem escala/jornada configurada para o setor do funcionário. Configure em Horários → Escalas ou ajuste o código manualmente.",
    };
  }
  if (!weeklyHours) {
    return {
      ...base, code: null, source: "pending", signature,
      pendingReason: "Horas semanais da jornada não configuradas (setor ou jornada da empresa).",
    };
  }
  if (input.model === "12x36") {
    return { ...base, code: 2, source: "automatic", pendingReason: null, signature };
  }
  // 5x2 com rodízio de fase: repousos variáveis coincidindo com domingo.
  if (input.phaseRotationWeeks && input.phaseRotationWeeks >= 1) {
    return { ...base, code: 15, source: "automatic", pendingReason: null, signature };
  }
  if (!input.anchorDate) {
    return {
      ...base, code: null, source: "pending", signature,
      pendingReason: "Escala 5x2 sem fase do funcionário (gere a escala do setor para gravar a atribuição) — sem a fase não dá para saber em que dias caem as folgas.",
    };
  }
  const phase = weekdayOf(input.anchorDate);
  const other = input.restDistribution === "separated" ? (phase + 3) % 7 : (phase + 1) % 7;
  const includesSunday = phase === 0 || other === 0;
  if (includesSunday) {
    return { ...base, code: 13, source: "automatic", pendingReason: null, signature };
  }
  if (input.sundayExtraOffAuto) {
    return { ...base, code: 16, source: "automatic", pendingReason: null, signature };
  }
  return { ...base, code: 18, source: "automatic", pendingReason: null, signature };
}

/** Teto semanal da EC 141/2026 na data da alteração. */
export function weeklyHoursCap(changeDate: string): number {
  return changeDate >= "2027-12-16" ? 40 : 42;
}

export function journeyWarnings(
  derived: JourneyDerivation, changeDate: string,
): string[] {
  const warnings: string[] = [];
  if (derived.weeklyHours && derived.weeklyHours > weeklyHoursCap(changeDate)) {
    warnings.push(
      `Jornada de ${String(derived.weeklyHours).replace(".", ",")}h/semana acima do teto de ${weeklyHoursCap(changeDate)}h da EC 141/2026 — confira a jornada configurada com o contador.`,
    );
  }
  if (derived.code === 9) {
    warnings.push("Código 9 é o genérico (demais tipos): confirme com o contador se não há código específico.");
  }
  return warnings;
}
