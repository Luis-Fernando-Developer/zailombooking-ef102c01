// Adicional noturno (Luis, 2026-12-22): CLT art. 73.
// Janela legal fixa 22:00–05:00, percentual mínimo de 20% sobre a
// hora diurna, hora noturna reduzida de 52min30s (cada 52,5 min
// reais contam 60 min pagos) e prorrogação: jornada que atravessou
// o período noturno e continua depois das 05:00 mantém o adicional
// nas horas prorrogadas (Súmula 60, II, do TST). Regras puras,
// espelhadas no trigger da migration 2310 que grava night_minutes /
// night_payable_minutes no resumo diário do ponto.

export const NIGHT_WINDOW_START_MIN = 22 * 60;
export const NIGHT_WINDOW_END_MIN = 5 * 60;
export const NIGHT_MIN_PERCENT = 20;
export const NIGHT_REDUCED_FACTOR = 60 / 52.5;

export interface NightConfig {
  percent: number;
  reducedHour: boolean;
  extensionAfter5: boolean;
}

export const DEFAULT_NIGHT_CONFIG: NightConfig = {
  percent: NIGHT_MIN_PERCENT,
  reducedHour: true,
  extensionAfter5: true,
};

/** Erro em português quando o percentual fica abaixo do mínimo legal. */
export function nightPercentError(value: number | null | undefined): string | null {
  if (value == null || !Number.isFinite(value)) {
    return "Informe o percentual do adicional noturno (mínimo legal de 20%).";
  }
  if (value < NIGHT_MIN_PERCENT) {
    return `O adicional noturno mínimo da lei é 20% (CLT, art. 73). ${String(value).replace(".", ",")}% está abaixo do legal — use 20% ou mais, conforme convenção coletiva.`;
  }
  if (value > 200) return "Percentual acima de 200% parece erro de digitação. Confira o campo.";
  return null;
}

export function nightConfigFromJourney(j: any): NightConfig {
  const pct = j?.night_premium_percent != null ? Number(j.night_premium_percent) : NIGHT_MIN_PERCENT;
  return {
    percent: Number.isFinite(pct) && pct >= NIGHT_MIN_PERCENT ? pct : NIGHT_MIN_PERCENT,
    reducedHour: j?.night_reduced_hour !== false,
    extensionAfter5: j?.night_extension_after_5 !== false,
  };
}

// Horário de parede America/Sao_Paulo (UTC-3, sem horário de verão
// desde 2019): minutos absolutos deslocados, para a janela 22–05
// ser comparável sem depender do fuso do navegador.
const SP_OFFSET_MS = -3 * 60 * 60 * 1000;
function wallMinutes(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return (t + SP_OFFSET_MS) / 60000;
}

interface Segment { start: number; end: number }

function workedSegments(input: {
  clockInAt?: string | null; breakStartAt?: string | null;
  breakEndAt?: string | null; clockOutAt?: string | null;
}): Segment[] {
  const inM = wallMinutes(input.clockInAt);
  const outM = wallMinutes(input.clockOutAt);
  if (inM == null || outM == null || outM <= inM) return [];
  const bs = wallMinutes(input.breakStartAt);
  const be = wallMinutes(input.breakEndAt);
  if (bs != null && be != null && be > bs && bs >= inM && be <= outM) {
    return [
      { start: inM, end: bs },
      { start: be, end: outM },
    ].filter((s) => s.end > s.start);
  }
  return [{ start: inM, end: outM }];
}

/** Minutos do segmento dentro da janela 22:00–05:00 (sem prorrogação). */
function segmentNightMinutes(seg: Segment): number {
  let total = 0;
  const firstDay = Math.floor(seg.start / 1440) - 1;
  const lastDay = Math.floor(seg.end / 1440) + 1;
  for (let d = firstDay; d <= lastDay; d++) {
    const winStart = d * 1440 + NIGHT_WINDOW_START_MIN;
    const winEnd = (d + 1) * 1440 + NIGHT_WINDOW_END_MIN;
    const overlap = Math.min(seg.end, winEnd) - Math.max(seg.start, winStart);
    if (overlap > 0) total += overlap;
  }
  return total;
}

export interface NightDayResult {
  /** Minutos reais trabalhados na janela/prorrogação. */
  nightMinutes: number;
  /** Minutos pagos (com hora reduzida, quando ligada). */
  nightPayableMinutes: number;
  /** Parcela da hora extra do dia que caiu no período noturno (pagável). */
  nightOvertimePayableMinutes: number;
}

/**
 * Minutos noturnos de um dia completo a partir das batidas reais,
 * descontado o intervalo real. Dia incompleto (sem entrada/saída)
 * retorna zero — adicional só nasce com o dia resolvido, igual às
 * demais verbas. `overtimeMinutes` é o extra já apurado do dia: a
 * parcela noturna dele é o que caiu na janela além da jornada
 * esperada (ordem cronológica), para a folha acumular extra +
 * noturno sobre a mesma hora.
 */
export function nightMinutesForDay(input: {
  clockInAt?: string | null; breakStartAt?: string | null;
  breakEndAt?: string | null; clockOutAt?: string | null;
  overtimeMinutes?: number;
  config?: Partial<NightConfig>;
}): NightDayResult {
  const cfg: NightConfig = { ...DEFAULT_NIGHT_CONFIG, ...(input.config ?? {}) };
  const segments = workedSegments(input);
  if (segments.length === 0) {
    return { nightMinutes: 0, nightPayableMinutes: 0, nightOvertimePayableMinutes: 0 };
  }
  const worked = segments.reduce((s, seg) => s + (seg.end - seg.start), 0);
  const overtime = Math.max(0, Math.min(input.overtimeMinutes ?? 0, worked));
  const overtimeThreshold = worked - overtime; // minutos trabalhados até aqui são jornada

  let night = 0;
  let nightOvertime = 0;
  let elapsed = 0;
  for (const seg of segments) {
    const segNight = segmentNightMinutes(seg);
    night += segNight;
    if (overtime > 0 && segNight > 0) {
      // Parcela do segmento além do limiar da jornada, intersectada
      // com a janela noturna (aproximação cronológica documentada).
      const excessStart = seg.start + Math.max(0, overtimeThreshold - elapsed);
      if (excessStart < seg.end) {
        nightOvertime += segmentNightMinutes({ start: excessStart, end: seg.end });
      }
    }
    elapsed += seg.end - seg.start;
  }

  // Prorrogação: atravessou a janela e seguiu depois das 05:00 —
  // os minutos das 05:00 até a saída (ou até o fim do segmento que
  // cruza as 05:00) também são noturnos.
  let extension = 0;
  let extensionOvertime = 0;
  // Só prorroga jornada predominantemente noturna (ex.: 19:00–07:00);
  // turno que só encosta na janela no começo (04:00–12:00) não
  // transforma a manhã inteira em hora noturna.
  if (cfg.extensionAfter5 && night > 0 && night * 2 >= worked) {
    elapsed = 0;
    for (const seg of segments) {
      const firstDay = Math.floor(seg.start / 1440) - 1;
      const lastDay = Math.floor(seg.end / 1440) + 1;
      for (let d = firstDay; d <= lastDay; d++) {
        const fiveAm = (d + 1) * 1440 + NIGHT_WINDOW_END_MIN;
        // Só prorroga a manhã seguinte a uma janela efetivamente
        // trabalhada neste segmento ou em segmento anterior do dia.
        const windowStart = d * 1440 + NIGHT_WINDOW_START_MIN;
        const workedInWindow = segments.some(
          (s) => Math.min(s.end, fiveAm) - Math.max(s.start, windowStart) > 0,
        );
        if (!workedInWindow) continue;
        const from = Math.max(seg.start, fiveAm);
        if (seg.end > from) {
          extension += seg.end - from;
          if (overtime > 0) {
            const excessStart = seg.start + Math.max(0, overtimeThreshold - elapsed);
            const otFrom = Math.max(from, excessStart);
            if (seg.end > otFrom) extensionOvertime += seg.end - otFrom;
          }
        }
      }
      elapsed += seg.end - seg.start;
    }
  }

  const factor = cfg.reducedHour ? NIGHT_REDUCED_FACTOR : 1;
  const nightMinutes = Math.round(night + extension);
  return {
    nightMinutes,
    nightPayableMinutes: Math.round((night + extension) * factor),
    nightOvertimePayableMinutes: Math.round((nightOvertime + extensionOvertime) * factor),
  };
}

/** Valor do adicional: percentual sobre o valor-hora diurno. */
export function nightPremiumAmount(input: {
  nightPayableMinutes: number;
  hourValue: number;
  percent: number;
}): number {
  if (input.nightPayableMinutes <= 0 || input.hourValue <= 0) return 0;
  const v = (input.nightPayableMinutes / 60) * input.hourValue * (input.percent / 100);
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

/**
 * Acúmulo extra + noturno: a hora extra noturna vale
 * hora × (1 + noturno) × (1 + extra). A folha já paga a extra
 * sobre a hora diurna e o adicional sobre todas as horas noturnas;
 * falta a parcela cruzada (percentual do noturno sobre o acréscimo
 * da extra), que é este valor.
 */
export function nightOvertimeCrossAmount(input: {
  nightOvertimePayableMinutes: number;
  hourValue: number;
  nightPercent: number;
  overtimeRatePct: number;
}): number {
  if (input.nightOvertimePayableMinutes <= 0 || input.hourValue <= 0) return 0;
  const v = (input.nightOvertimePayableMinutes / 60) * input.hourValue
    * (input.nightPercent / 100) * (input.overtimeRatePct / 100);
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

/** Turno (HH:MM–HH:MM) que encosta na janela noturna — para o alerta ao RH. */
export function shiftTouchesNight(startHHMM: string, endHHMM: string): boolean {
  const toMin = (v: string) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(v || "");
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const s = toMin(startHHMM);
  const e = toMin(endHHMM);
  if (s == null || e == null) return false;
  const end = e <= s ? e + 1440 : e;
  return segmentNightMinutes({ start: s, end }) > 0;
}
