/**
 * Regras puras do intervalo intrajornada (redesenho de 2026-12-22).
 *
 * O intervalo deixa de ser um horário fixo igual para todos: a jornada
 * define a DURAÇÃO (e em quantas partes ela pode ser fracionada) e a
 * escala individual distribui o horário de cada funcionário de forma
 * escalonada (`staggerBreaks`), para não parar todo mundo ao mesmo tempo.
 *
 * Sem React, sem Supabase, sem relógio, sem aleatoriedade: mesma entrada
 * -> mesma saída. A tela usa `breakDurationError` para validar o campo de
 * duração, o motor de escala (`scheduleEngine.ts`) usa `staggerBreaks`
 * ao gerar as entries, e o ponto/folha usam `suppressedBreak` e
 * `interjornadaError` nos alertas.
 *
 * Convenções:
 * - `journeyWorkMinutes` = minutos de TRABALHO efetivo da jornada, sem
 *   contar o próprio intervalo (ex.: turno 08:00–17:00 com 1h de
 *   intervalo = 480). É sobre essa faixa que a CLT art. 71 incide.
 * - Horários são `HH:MM` de relógio; turno noturno vira a meia-noite
 *   (19:00–07:00) e os horários de intervalo retornados também são de
 *   relógio (podem ser 01:00, 02:30 etc.).
 */

/** Descanso mínimo entre duas jornadas (CLT art. 66): 11 horas. */
export const MIN_INTERJORNADA_MINUTES = 660;

/* ------------------------------------------------------------------ */
/* Duração do intervalo por faixa de jornada (CLT art. 71)             */
/* ------------------------------------------------------------------ */

/**
 * Valida a duração do intervalo para uma jornada.
 *
 * Faixas (trabalho efetivo, sem o intervalo):
 * - acima de 6h: 60–120 min; com acordo coletivo ativo, 30–120 min
 *   (CLT art. 71, §3º / art. 611-A, III — redução só via acordo).
 * - de 4h a 6h (inclusive): mínimo de 15 min.
 * - até 4h: intervalo é opcional — 0 é válido; duração maior que 0 só
 *   como opção prevista em acordo coletivo, então sem acordo ativo
 *   retorna erro orientando ligar o acordo ou zerar a duração.
 *
 * Retorna `null` quando a duração é válida, ou a mensagem de erro em
 * português pronta para mostrar junto ao campo.
 */
export function breakDurationError(
  journeyWorkMinutes: number,
  durationMinutes: number,
  collectiveAgreement: boolean,
): string | null {
  if (!Number.isFinite(journeyWorkMinutes) || journeyWorkMinutes <= 0) {
    return 'Informe a duração da jornada de trabalho antes de definir o intervalo.';
  }
  if (!Number.isFinite(durationMinutes) || durationMinutes < 0) {
    return 'A duração do intervalo não pode ser negativa.';
  }
  if (!Number.isInteger(durationMinutes)) {
    return 'A duração do intervalo deve ser em minutos inteiros.';
  }

  if (journeyWorkMinutes > 6 * 60) {
    const min = collectiveAgreement ? 30 : 60;
    if (durationMinutes < min) {
      return collectiveAgreement
        ? 'Jornada acima de 6 horas exige intervalo de pelo menos 30 minutos, mesmo com acordo coletivo. Aumente a duração do intervalo.'
        : 'Jornada acima de 6 horas exige intervalo de pelo menos 1 hora. Para reduzir até 30 minutos, é preciso acordo coletivo ativo com o documento anexado.';
    }
    if (durationMinutes > 120) {
      return 'O intervalo não pode passar de 2 horas. Reduza a duração do intervalo.';
    }
    return null;
  }

  if (journeyWorkMinutes > 4 * 60) {
    if (durationMinutes < 15) {
      return 'Jornada de 4 a 6 horas exige intervalo de pelo menos 15 minutos. Aumente a duração do intervalo.';
    }
    return null;
  }

  // Até 4h: opcional; pausa nessa faixa é opção de acordo coletivo.
  if (durationMinutes > 0 && !collectiveAgreement) {
    return 'Jornada de até 4 horas não tem intervalo obrigatório: pausa nessa faixa só como opção de acordo coletivo. Ligue o acordo coletivo (com o documento anexado) ou deixe a duração do intervalo em 0.';
  }
  return null;
}

/** Duração padrão sugerida do intervalo para a jornada (sem acordo). */
export function defaultBreakMinutes(journeyWorkMinutes: number): number {
  if (journeyWorkMinutes > 6 * 60) return 60;
  if (journeyWorkMinutes > 4 * 60) return 15;
  return 0;
}

/* ------------------------------------------------------------------ */
/* Fracionamento                                                       */
/* ------------------------------------------------------------------ */

/**
 * Divide a duração em 1–3 partes o mais iguais possível; o resto da
 * divisão vai para as primeiras partes (61 em 2 = [31, 30]).
 * `parts` fora de 1–3 (ou duração zerada) retorna a duração inteira
 * numa parte só — nunca lança, para a geração da escala não quebrar
 * por configuração inválida (a tela valida antes).
 */
export function splitBreakParts(durationMinutes: number, parts: number): number[] {
  const duration = Math.max(0, Math.round(durationMinutes || 0));
  const count = Math.floor(parts);
  if (duration === 0 || !Number.isFinite(count) || count < 1 || count > 3) {
    return [duration];
  }
  const base = Math.floor(duration / count);
  const remainder = duration - base * count;
  return Array.from({ length: count }, (_, i) => base + (i < remainder ? 1 : 0));
}

/* ------------------------------------------------------------------ */
/* Escalonamento dos horários de intervalo                             */
/* ------------------------------------------------------------------ */

export interface BreakPartWindow {
  /** Início da parte, `HH:MM` de relógio (vira a meia-noite no noturno). */
  start: string;
  /** Fim da parte, `HH:MM` de relógio. */
  end: string;
}

export interface StaggerBreaksInput {
  /** Início do turno, `HH:MM`. */
  start: string;
  /** Fim do turno, `HH:MM` (menor que o início = vira o dia). */
  end: string;
  /** 1 quando o fim cai no dia seguinte (plantão noturno). */
  endDayOffset?: number;
  /** Duração total do intervalo, em minutos (0 = sem intervalo). */
  durationMinutes: number;
  /** Em quantas partes fracionar (1–3; padrão 1). */
  parts?: number;
  /** Funcionários trabalhando nesse dia, na ordem da escala. */
  employeeIds: string[];
  /**
   * Máximo de pessoas em intervalo ao mesmo tempo. `null`/ausente =
   * sem limite rígido (só escalona os inícios). Quando informado, o
   * escalonamento nunca passa dele se couber na jornada; se a janela
   * central não comportar, ela é ampliada até o turno inteiro. Se
   * mesmo assim for fisicamente impossível (ex.: intervalo igual ao
   * turno inteiro com limite menor que a equipe), vale o menor
   * estouro possível em vez de travar a geração.
   */
  maxSimultaneous?: number | null;
  /**
   * Rodízio determinístico: desloca o horário preferido de cada
   * funcionário. O motor passa o número do dia, então a mesma pessoa
   * não cai sempre no mesmo horário de intervalo.
   */
  rotationSeed?: number;
  /** Passo entre inícios candidatos, em minutos (padrão 30). */
  stepMinutes?: number;
}

export interface StaggeredBreak {
  employeeId: string;
  /**
   * Início da primeira parte (`HH:MM`), ou `null` sem intervalo.
   * Com mais de uma parte, `breakStart`/`breakEnd` são o começo da
   * primeira e o fim da última — a lista `parts` é a fonte da verdade
   * (entre as partes há trabalho, não intervalo).
   */
  breakStart: string | null;
  breakEnd: string | null;
  parts: BreakPartWindow[];
}

function parseClockMinutes(value: string): number {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(value).trim());
  if (!match) throw new Error(`Horário inválido (esperado HH:MM): ${value}`);
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) {
    throw new Error(`Horário inválido (esperado HH:MM): ${value}`);
  }
  return hours * 60 + minutes;
}

function formatClockMinutes(minutesFromMidnight: number): string {
  const wrapped = ((Math.round(minutesFromMidnight) % 1440) + 1440) % 1440;
  const h = String(Math.floor(wrapped / 60)).padStart(2, '0');
  const m = String(wrapped % 60).padStart(2, '0');
  return `${h}:${m}`;
}

/** Intervalo em minutos desde o início do turno: [início, fim). */
type RelativeInterval = [number, number];

/** Maior nº de pessoas em intervalo ao mesmo tempo, com o candidato. */
function maxConcurrencyWith(
  placed: RelativeInterval[][],
  candidate: RelativeInterval[],
): number {
  const events: Array<[number, number]> = [];
  const push = (intervals: RelativeInterval[]) => {
    for (const [s, e] of intervals) {
      events.push([s, 1]);
      events.push([e, -1]);
    }
  };
  for (const intervals of placed) push(intervals);
  push(candidate);
  // Fim antes de início no mesmo minuto: quem volta às 12:30 e quem sai
  // às 12:30 não estão em intervalo ao mesmo tempo.
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let current = 0;
  let peak = 0;
  for (const [, delta] of events) {
    current += delta;
    peak = Math.max(peak, current);
  }
  return peak;
}

/**
 * Distribui o horário de intervalo de cada funcionário do dia.
 *
 * Desenho: as partes nascem centradas em frações iguais da jornada
 * (1 parte no meio; 2 partes a 1/3 e 2/3; 3 a 1/4, 2/4 e 3/4, com
 * trabalho entre elas) e o conjunto inteiro desliza em passos de
 * 30 min dentro da janela central — sem começar na primeira hora nem
 * terminar na última, quando isso cabe. Cada funcionário prefere um
 * passo deslocado pela posição na lista + `rotationSeed` (rodízio por
 * dia); respeitado o `maxSimultaneous`, ele anda para o próximo passo
 * livre. Turno noturno funciona com o relógio virando a meia-noite.
 */
export function staggerBreaks(input: StaggerBreaksInput): StaggeredBreak[] {
  const employeeIds = input.employeeIds ?? [];
  const duration = Math.max(0, Math.round(input.durationMinutes || 0));
  if (employeeIds.length === 0) return [];
  if (duration === 0) {
    return employeeIds.map((employeeId) => ({
      employeeId,
      breakStart: null,
      breakEnd: null,
      parts: [],
    }));
  }

  const shiftStart = parseClockMinutes(input.start);
  let span = parseClockMinutes(input.end) + (input.endDayOffset ?? 0) * 1440 - shiftStart;
  if (span <= 0) span += 1440;

  const partDurations = splitBreakParts(duration, input.parts ?? 1);
  const partCount = partDurations.length;

  // Posição-base de cada parte (minutos desde o início do turno).
  let baseStarts = partDurations.map((partDuration, i) =>
    Math.round((span * (i + 1)) / (partCount + 1) - partDuration / 2),
  );
  const blockSpan = () =>
    baseStarts[partCount - 1] + partDurations[partCount - 1] - baseStarts[0];
  if (blockSpan() > span) {
    // Turno curto demais para fracionar com trabalho entre as partes:
    // partes encostadas, bloco centrado (ou maior que o turno, aí
    // começa junto com ele — configuração que a tela deve barrar).
    let cursor = Math.max(0, Math.round((span - duration) / 2));
    baseStarts = partDurations.map((partDuration) => {
      const startAt = cursor;
      cursor += partDuration;
      return startAt;
    });
  }

  const step = Math.max(1, Math.round(input.stepMinutes ?? 30));
  const seed = Math.trunc(input.rotationSeed ?? 0);
  const limit =
    input.maxSimultaneous != null && input.maxSimultaneous > 0
      ? Math.floor(input.maxSimultaneous)
      : null;

  const intervalsAt = (offset: number): RelativeInterval[] =>
    baseStarts.map((startAt, i) => [startAt + offset, startAt + offset + partDurations[i]]);

  /** Deslocamentos candidatos dentro de [earliest, latest] do bloco. */
  const candidateOffsets = (earliest: number, latestEnd: number): number[] => {
    const minOffset = earliest - baseStarts[0];
    const maxOffset = latestEnd - (baseStarts[partCount - 1] + partDurations[partCount - 1]);
    if (maxOffset < minOffset) return [Math.round((minOffset + maxOffset) / 2)];
    const offsets: number[] = [];
    for (let offset = minOffset; offset <= maxOffset; offset += step) offsets.push(offset);
    if (offsets[offsets.length - 1] !== maxOffset) offsets.push(maxOffset);
    return offsets;
  };

  /**
   * Atribui um deslocamento por funcionário. Retorna `null` se algum
   * funcionário não couber no limite nessa janela (para ampliar).
   */
  const assign = (offsets: number[], enforceLimit: boolean): number[] | null => {
    const placed: RelativeInterval[][] = [];
    const chosen: number[] = [];
    for (let index = 0; index < employeeIds.length; index++) {
      const preferred = (((index + seed) % offsets.length) + offsets.length) % offsets.length;
      let picked: number | null = null;
      let leastBad: { offset: number; peak: number } | null = null;
      for (let k = 0; k < offsets.length; k++) {
        const offset = offsets[(preferred + k) % offsets.length];
        if (limit == null) {
          picked = offset;
          break;
        }
        const peak = maxConcurrencyWith(placed, intervalsAt(offset));
        if (peak <= limit) {
          picked = offset;
          break;
        }
        if (leastBad == null || peak < leastBad.peak) leastBad = { offset, peak };
      }
      if (picked == null) {
        if (enforceLimit) return null;
        picked = (leastBad as { offset: number }).offset;
      }
      chosen.push(picked);
      placed.push(intervalsAt(picked));
    }
    return chosen;
  };

  // Janela central: fora da primeira e da última hora, quando cabe.
  const fitsCentralWindow = blockSpan() <= span - 120;
  const central = candidateOffsets(fitsCentralWindow ? 60 : 0, fitsCentralWindow ? span - 60 : span);
  let chosen = assign(central, limit != null);
  if (chosen == null) {
    // Não coube no limite: amplia para o turno inteiro e, se ainda
    // assim for impossível, fica com o menor estouro.
    chosen = assign(candidateOffsets(0, span), false) as number[];
  }

  return employeeIds.map((employeeId, index) => {
    const parts = intervalsAt(chosen[index]).map(([s, e]) => ({
      start: formatClockMinutes(shiftStart + s),
      end: formatClockMinutes(shiftStart + e),
    }));
    return {
      employeeId,
      breakStart: parts[0].start,
      breakEnd: parts[parts.length - 1].end,
      parts,
    };
  });
}

/* ------------------------------------------------------------------ */
/* Intervalo suprimido e interjornada                                  */
/* ------------------------------------------------------------------ */

export interface SuppressedBreak {
  /** Minutos do intervalo devido que não foram gozados. */
  suppressedMinutes: number;
  /**
   * Minutos indenizatórios devidos pelo suprimido: 50% dele
   * (CLT art. 71, §4º — período suprimido + adicional de 50%, de
   * natureza indenizatória). Pode vir com ,5 (suprimido ímpar).
   */
  indemnityMinutes: number;
}

/** Intervalo devido x gozado -> suprimido e indenização de 50%. */
export function suppressedBreak(dueMinutes: number, takenMinutes: number): SuppressedBreak {
  const due = Math.max(0, dueMinutes || 0);
  const taken = Math.max(0, takenMinutes || 0);
  const suppressedMinutes = Math.max(0, due - taken);
  return { suppressedMinutes, indemnityMinutes: suppressedMinutes / 2 };
}

export interface InterjornadaCheck {
  /** Minutos de descanso entre a saída e a próxima entrada. */
  restMinutes: number | null;
  /** `true` quando o descanso ficou abaixo das 11h legais. */
  violates: boolean;
  /** Mensagem pronta para alerta, ou `null` quando está tudo certo. */
  error: string | null;
}

/**
 * Confere o descanso entre o fim de uma jornada e o início da próxima
 * (CLT art. 66: mínimo de 11 horas consecutivas). Recebe datetimes ISO
 * da saída anterior e da próxima entrada.
 */
export function interjornadaError(
  prevClockOutISO: string,
  nextClockInISO: string,
): InterjornadaCheck {
  const prev = Date.parse(prevClockOutISO);
  const next = Date.parse(nextClockInISO);
  if (Number.isNaN(prev) || Number.isNaN(next)) {
    return {
      restMinutes: null,
      violates: false,
      error: 'Não foi possível conferir a interjornada: horário de saída ou de entrada inválido.',
    };
  }
  const restMinutes = Math.round((next - prev) / 60_000);
  if (restMinutes >= MIN_INTERJORNADA_MINUTES) {
    return { restMinutes, violates: false, error: null };
  }
  const hours = Math.floor(Math.max(0, restMinutes) / 60);
  const minutes = Math.max(0, restMinutes) % 60;
  const formatted = minutes > 0 ? `${hours}h${String(minutes).padStart(2, '0')}` : `${hours}h`;
  return {
    restMinutes,
    violates: true,
    error: `Descanso entre jornadas de ${formatted}, abaixo das 11 horas mínimas da interjornada. Ajuste a escala para garantir pelo menos 11 horas de descanso.`,
  };
}
