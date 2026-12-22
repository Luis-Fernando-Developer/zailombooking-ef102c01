// Descanso interjornada de 11h na transição entre escalas (CLT art. 66).
//
// Ao adicionar/mover para uma escala nova — ou gerar o ciclo novo — a
// primeira entrada não pode nascer a menos de 11h da última saída
// programada na escala anterior. Exemplo do Luis: sai 15:24 na antiga
// e entraria 22:00 no setor novo = só 6h36 de descanso. Nunca gerar
// violando em silêncio: detecta, mostra a conta e oferece ajuste
// explícito do RH (atrasar a entrada, encurtar o último dia antigo ou
// folga no primeiro dia novo).

import type { GeneratedEntry } from "@/lib/scheduleEngine";
import { fmtDateBR } from "@/lib/sectorTransition";

export const INTERJORNADA_MINUTES = 11 * 60;

export interface ShiftBoundary {
  /** YYYY-MM-DD do dia da entrada. */
  date: string;
  /** HH:MM. */
  time: string;
  /** Minutos desde a época (UTC, só para conta). */
  minutes: number;
  entryId?: string;
  scheduleId?: string;
  scheduleName?: string;
}

export type InterjornadaAdjustment = "delay_first" | "shorten_last" | "day_off_first";

export interface InterjornadaOption {
  kind: InterjornadaAdjustment;
  label: string;
  detail: string;
  valid: boolean;
  invalidReason?: string;
}

export interface InterjornadaConflict {
  lastExit: ShiftBoundary;
  firstEntry: ShiftBoundary;
  /** Descanso resultante em minutos (< 660). */
  restMinutes: number;
  options: InterjornadaOption[];
  message: string;
}

export function toMinutes(date: string, time: string, dayOffset = 0): number {
  const [y, m, d] = date.slice(0, 10).split("-").map(Number);
  const [hh, mm] = time.slice(0, 5).split(":").map(Number);
  return Date.UTC(y, m - 1, d + dayOffset, hh, mm) / 60000;
}

export function fromMinutes(minutes: number): { date: string; time: string } {
  const d = new Date(minutes * 60000);
  const date = d.toISOString().slice(0, 10);
  const time = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  return { date, time };
}

export function fmtDuration(minutes: number): string {
  const h = Math.floor(Math.abs(minutes) / 60);
  const m = Math.abs(minutes) % 60;
  return m ? `${h}h${String(m).padStart(2, "0")}` : `${h}h`;
}

function fmtBoundary(b: ShiftBoundary): string {
  return `${fmtDateBR(b.date)} às ${b.time}`;
}

/**
 * Detecta violação entre a última saída antiga e a primeira entrada
 * nova. `firstEndMinutes` = fim programado do primeiro dia novo (para
 * saber se atrasar a entrada ainda cabe naquele dia).
 */
export function detectInterjornada(input: {
  lastExit: ShiftBoundary | null;
  firstEntry: ShiftBoundary | null;
  firstEndMinutes?: number | null;
  lastStartMinutes?: number | null;
  nextWorkDate?: string | null;
}): InterjornadaConflict | null {
  const { lastExit, firstEntry } = input;
  if (!lastExit || !firstEntry) return null;
  const rest = firstEntry.minutes - lastExit.minutes;
  if (rest >= INTERJORNADA_MINUTES) return null;

  const delayedStart = lastExit.minutes + INTERJORNADA_MINUTES;
  const delayed = fromMinutes(delayedStart);
  const firstEnd = input.firstEndMinutes ?? null;
  const delayValid = firstEnd != null && delayedStart < firstEnd;
  const shortenedEnd = firstEntry.minutes - INTERJORNADA_MINUTES;
  const shortened = fromMinutes(shortenedEnd);
  const shortenValid = input.lastStartMinutes == null || shortenedEnd > input.lastStartMinutes;

  const options: InterjornadaOption[] = [
    {
      kind: "delay_first",
      label: `Atrasar a entrada do primeiro dia para ${delayed.time} de ${fmtDateBR(delayed.date)}`,
      detail: delayValid && firstEnd != null
        ? `Completa as 11h de descanso; naquele dia a jornada fica reduzida até ${fromMinutes(firstEnd).time} (${fmtDuration(firstEnd - delayedStart)} de turno).`
        : "Completa as 11h de descanso.",
      valid: delayValid,
      invalidReason: delayValid ? undefined
        : "Atrasando até completar 11h, o turno daquele dia já teria acabado — use a folga.",
    },
    {
      kind: "shorten_last",
      label: `Encurtar o último dia na escala antiga: sair às ${shortened.time} de ${fmtDateBR(shortened.date)}`,
      detail: "Sai mais cedo no último dia antigo para caber o descanso de 11h antes da entrada nova.",
      valid: shortenValid,
      invalidReason: shortenValid ? undefined
        : "Encurtando até caber 11h, ele sairia antes de entrar naquele dia — use a folga.",
    },
    {
      kind: "day_off_first",
      label: `Folga no primeiro dia da escala nova${input.nextWorkDate ? `, começando em ${fmtDateBR(input.nextWorkDate)}` : ""}`,
      detail: "O primeiro dia vira folga e ele começa no próximo dia de trabalho da escala nova, com o descanso completo.",
      valid: true,
    },
  ];

  return {
    lastExit,
    firstEntry,
    restMinutes: rest,
    options,
    message:
      `Descanso entre jornadas menor que 11h: última saída programada ${fmtBoundary(lastExit)}`
      + `${lastExit.scheduleName ? ` em "${lastExit.scheduleName}"` : ""} e primeira entrada `
      + `${fmtBoundary(firstEntry)} — só ${fmtDuration(rest)} de descanso (a lei pede 11h). `
      + "Escolha um ajuste para continuar; sem ajuste, nada é salvo.",
  };
}

/**
 * Aplica o ajuste escolhido nas entradas novas (delay_first/day_off_first).
 * shorten_last mexe na entrada antiga, fora daqui. Devolve as entradas
 * ajustadas e a nota de histórico.
 */
export function applyInterjornadaAdjustment(
  entries: GeneratedEntry[],
  conflict: InterjornadaConflict,
  adjustment: InterjornadaAdjustment,
): { entries: GeneratedEntry[]; note: string } {
  const firstIdx = entries.findIndex((e) => e.entryType === "T");
  if (firstIdx < 0) return { entries, note: "" };
  const first = entries[firstIdx];
  const option = conflict.options.find((o) => o.kind === adjustment);
  if (!option?.valid) {
    throw new Error(option?.invalidReason ?? "Ajuste inválido para completar as 11h de descanso.");
  }
  const note = `Ajuste interjornada 11h: ${option.label}. `
    + `Última saída ${fmtBoundary(conflict.lastExit)}, entrada original ${fmtBoundary(conflict.firstEntry)} `
    + `(descanso de ${fmtDuration(conflict.restMinutes)}).`;
  const next = entries.map((e, i) => {
    if (i !== firstIdx) return e;
    if (adjustment === "delay_first") {
      const delayed = fromMinutes(conflict.lastExit.minutes + INTERJORNADA_MINUTES);
      // Intervalo que cairia antes da entrada atrasada sai do dia
      // (jornada reduzida); o RH pode remarcar na matriz.
      const breakBefore = e.breakStart != null
        && toMinutes(e.date, e.breakStart) < conflict.lastExit.minutes + INTERJORNADA_MINUTES;
      return {
        ...e,
        startTime: delayed.time,
        breakStart: breakBefore ? null : e.breakStart,
        breakEnd: breakBefore ? null : e.breakEnd,
        breakParts: breakBefore ? null : e.breakParts,
        notes: note,
      };
    }
    if (adjustment === "day_off_first") {
      return {
        ...e,
        entryType: "F" as const,
        startTime: null,
        endTime: null,
        breakStart: null,
        breakEnd: null,
        breakParts: null,
        restKind: "compensatory" as const,
        notes: note,
      };
    }
    return { ...e, notes: note };
  });
  return { entries: next, note };
}
