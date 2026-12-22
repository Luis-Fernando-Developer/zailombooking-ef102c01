/**
 * Motor puro da nova escala do Zailom Booking (5x2 e 12x36, por setor).
 *
 * Sem banco, sem relógio, sem aleatoriedade: mesma entrada -> mesma saída.
 * A tela/Edge Function busca os dados, chama `generateSectorSchedule` e
 * grava as entries; este módulo decide fases, folgas extras de domingo e
 * o relatório (desenho em docs/desenho-nova-escala-5x2-12x36.md, seções 4-7).
 *
 * Convenções que a tela precisa conhecer:
 * - Datas `YYYY-MM-DD`; dia da semana 0 = domingo ... 6 = sábado.
 * - 5x2: ciclo de 7 dias, âncora = PRIMEIRO dia de folga do par. Seguidas:
 *   âncora e âncora+1 (sábado -> sáb+dom). Separadas: âncora e âncora+3
 *   (domingo -> dom+qua; terça -> ter+sex), trechos de trabalho de 2 e 3
 *   dias. São 7 fases e cada dia da semana é folga em exatamente 2 fases.
 * - 12x36: âncora = dia de PLANTÃO conhecido; trabalha na mesma paridade
 *   da âncora e folga no dia seguinte (conta no limite daquele dia).
 * - Domingo: folga num domingo pelo menos 1 vez a cada
 *   `sundayMaxIntervalWeeks` semanas, contando `lastSundayOffDate` (sem
 *   ele, o prazo conta do início do período/admissão). Com
 *   `sundayExtraOffAuto`, insere `DO` num domingo até o prazo e reancora,
 *   nunca passando de 5 dias seguidos (5x2) nem dobrando plantão (12x36).
 *   Desligado, prazo perdido vira violação no relatório.
 * - Limite do dia: efetivo = menor entre `maxOff` e `equipe - minOnDuty`.
 *   Ausência/férias não contam como folga no limite, mas derrubam a
 *   cobertura (violação se furar `minOnDuty`). Estouro vai para
 *   `report.limitOverflows`, nunca silencioso.
 * - Ausência/férias por cima sem mudar a fase; sem entries antes da
 *   admissão; `D` a partir do desligamento; célula travada preservada.
 * - `repeat_previous` mantém âncora/turno de quem tem âncora (folga extra
 *   de domingo, se ligada, entra como `DO` sem trocar a âncora). Novo
 *   entra na fase mais vazia respeitando limites, viés para domingo. No
 *   `auto`, reancorar quem tem fase só se pagar o custo da troca.
 * - `assignments` traz a âncora final para persistir (primeiro dia de
 *   folga do par no 5x2, dia de plantão no 12x36).
 * - Intervalo: turno com `breakDurationMinutes` definido gera horário
 *   de intervalo ESCALONADO por funcionário/dia (`breakRules.ts`,
 *   rodízio pelo dia, `breakParts` na entry); sem duração, legado de
 *   horário fixo `breakStart`/`breakEnd` igual para todos.
 */

import { staggerBreaks } from './breakRules';

export type ScheduleModel = '5x2' | '12x36';
export type RestDistribution = 'consecutive' | 'separated';

export interface ShiftConfig {
  start: string;
  end: string;
  breakStart: string | null;
  breakEnd: string | null;
  breakMode: 'concedido' | 'indenizado';
  /**
   * Redesenho de 2026-12-22: quando definido (inclusive 0), o intervalo
   * é pela DURAÇÃO e o horário de cada funcionário é escalonado na
   * geração (`staggerBreaks`), ignorando `breakStart`/`breakEnd`.
   * Ausente/`null` = legado, horário fixo igual para todos.
   */
  breakDurationMinutes?: number | null;
  /** Fracionamento do intervalo em 1–3 partes (padrão 1). */
  breakParts?: number;
  /** Máximo de pessoas em intervalo ao mesmo tempo; `null` = sem limite. */
  maxSimultaneousBreaks?: number | null;
}

export interface SectorScheduleConfig {
  model: ScheduleModel;
  restDistribution: RestDistribution;
  shift: ShiftConfig;
  sundayMaxIntervalWeeks: number;
  sundayExtraOffAuto: boolean;
  weeklyHoursCap: number;
  limits: Array<{ dayOfWeek: number; maxOff: number | null; minOnDuty: number | null }>;
}

export interface EngineEmployee {
  id: string;
  name: string;
  anchorDate: string | null;
  modelOverride?: ScheduleModel | null;
  restDistributionOverride?: RestDistribution | null;
  shiftOverride?: ShiftConfig | null;
  admissionDate?: string | null;
  terminationDate?: string | null;
  absences?: Array<{ start: string; end: string; type: 'A' | 'FE' }>;
  lastSundayOffDate?: string | null;
}

export interface GeneratedEntry {
  employeeId: string;
  date: string;
  entryType: 'T' | 'F' | 'A' | 'FE' | 'DO' | 'D';
  startTime: string | null;
  endTime: string | null;
  breakStart: string | null;
  breakEnd: string | null;
  /**
   * Partes do intervalo escalonado (`[{start, end}]` em HH:MM), quando
   * o turno usa duração (`breakDurationMinutes`). `breakStart` é o
   * início da primeira parte e `breakEnd` o fim da última; entre as
   * partes há trabalho. Ausente no legado de horário fixo.
   */
  breakParts?: Array<{ start: string; end: string }> | null;
  endDayOffset: number;
  restKind: 'dsr' | 'extra_sunday' | 'compensatory' | 'holiday' | null;
  origin: 'generated' | 'manual' | 'repeat' | 'absence' | 'vacation' | 'termination';
  locked?: boolean;
  /** Nota de histórico (ex.: ajuste interjornada 11h). */
  notes?: string | null;
}

export interface GenerationReport {
  violations: string[];
  limitOverflows: Array<{ date: string; dayOfWeek: number; off: number; limit: number }>;
  sundayOffByEmployee: Record<string, number>;
  phaseChanges: Array<{ employeeId: string; reason: string }>;
  extraSundayOffs: Array<{ employeeId: string; date: string }>;
  offByWeekday: Array<{ dayOfWeek: number; limit: number | null; averageOff: number; worstOff: number }>;
  coverage: { minOnDuty: number; maxOnDuty: number };
}

export interface GenerationResult {
  entries: GeneratedEntry[];
  report: GenerationReport;
  assignments: Array<{ employeeId: string; anchorDate: string; model: ScheduleModel }>;
}

/* Datas e horários */

const DAY_MS = 86_400_000;

function parseDate(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new Error(`Data inválida (esperado YYYY-MM-DD): ${value}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const date = new Date(ms);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error(`Data inválida (esperado YYYY-MM-DD): ${value}`);
  }
  return ms / DAY_MS;
}

function formatDate(dayNumber: number): string {
  const date = new Date(dayNumber * DAY_MS);
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${date.getUTCFullYear()}-${m}-${d}`;
}

/** 0 = domingo ... 6 = sábado. */
function dayOfWeek(dayNumber: number): number {
  return new Date(dayNumber * DAY_MS).getUTCDay();
}

function parseTimeMinutes(value: string): number {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) throw new Error(`Horário inválido (esperado HH:MM): ${value}`);
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] ? Number(match[3]) : 0;
  if (hours > 23 || minutes > 59 || seconds > 59) {
    throw new Error(`Horário inválido (esperado HH:MM): ${value}`);
  }
  return hours * 60 + minutes + seconds / 60;
}

/** Duração de relógio, virando o dia quando o fim <= início. */
function clockSpanMinutes(start: string, end: string): number {
  const diff = parseTimeMinutes(end) - parseTimeMinutes(start);
  return diff > 0 ? diff : diff + 24 * 60;
}

function shiftSpanMinutes(shift: ShiftConfig): number {
  return clockSpanMinutes(shift.start, shift.end);
}

function shiftEndDayOffset(shift: ShiftConfig): number {
  return parseTimeMinutes(shift.end) <= parseTimeMinutes(shift.start) ? 1 : 0;
}

/* Jornada */

/**
 * Minutos trabalhados do turno: duração (virando o dia no noturno) menos
 * o intervalo concedido. Indenizado não desconta (12x36 indenizado = 12h
 * pagas; concedido de 1h = 11h trabalhadas).
 */
export function shiftWorkMinutes(shift: ShiftConfig): number {
  const span = shiftSpanMinutes(shift);
  if (shift.breakMode !== 'concedido') return Math.round(span);
  // Duração definida manda (redesenho 2026-12-22); sem ela, legado
  // pelo horário fixo breakStart/breakEnd.
  if (shift.breakDurationMinutes != null) {
    return Math.round(Math.max(0, span - Math.max(0, shift.breakDurationMinutes)));
  }
  if (!shift.breakStart || !shift.breakEnd) return Math.round(span);
  const breakMinutes = clockSpanMinutes(shift.breakStart, shift.breakEnd);
  return Math.round(Math.max(0, span - breakMinutes));
}

/** Horas semanais: 5x2 = dia x 5; 12x36 = média semanal (plantão a cada 2 dias). */
export function weeklyWorkHours(config: SectorScheduleConfig): number {
  const dayMinutes = shiftWorkMinutes(config.shift);
  return (config.model === '5x2' ? dayMinutes * 5 : dayMinutes * 3.5) / 60;
}

/**
 * Classifica um dia contra o turno fixo esperado (datetimes ISO). No
 * plantão que vira o dia, `expectedEnd` pode vir no dia seguinte ou no
 * mesmo dia com `endDayOffset: 1` (19:00 -> 07:00). `breakMinutes`
 * desconta do esperado e do trabalhado.
 *
 * Hora extra é o que passa do turno fixo, antes ou depois. Tolerância
 * legal (CLT art. 58, §1º): até 5 min por marcação e 10 min no dia não
 * vira extra nem atraso (trabalhado = esperado); passando, a variação
 * conta integral, inclusive a marcação dentro dos 5 min. Marcação
 * incompleta devolve só o esperado, resto zerado.
 */
export function classifyWorkDay(input: {
  expectedStart: string;
  expectedEnd: string;
  endDayOffset?: number;
  breakMinutes: number;
  actualStart: string | null;
  actualEnd: string | null;
}): {
  expectedMinutes: number;
  workedMinutes: number;
  overtimeMinutes: number;
  lateMinutes: number;
  earlyLeaveMinutes: number;
} {
  const breakMinutes = Math.max(0, input.breakMinutes || 0);
  const expectedStartMs = Date.parse(input.expectedStart);
  let expectedEndMs = Date.parse(input.expectedEnd);
  if (Number.isNaN(expectedStartMs) || Number.isNaN(expectedEndMs)) {
    throw new Error('classifyWorkDay: expectedStart/expectedEnd devem ser datetimes ISO válidos.');
  }
  if (expectedEndMs <= expectedStartMs) {
    expectedEndMs += Math.max(1, input.endDayOffset ?? 1) * DAY_MS;
  }
  const expectedMinutes = Math.max(
    0,
    Math.round((expectedEndMs - expectedStartMs) / 60_000) - breakMinutes,
  );
  const zero = {
    expectedMinutes,
    workedMinutes: 0,
    overtimeMinutes: 0,
    lateMinutes: 0,
    earlyLeaveMinutes: 0,
  };
  if (!input.actualStart || !input.actualEnd) return zero;
  const actualStartMs = Date.parse(input.actualStart);
  const actualEndMs = Date.parse(input.actualEnd);
  if (Number.isNaN(actualStartMs) || Number.isNaN(actualEndMs) || actualEndMs <= actualStartMs) {
    return zero;
  }
  const startDelta = Math.round((actualStartMs - expectedStartMs) / 60_000);
  const endDelta = Math.round((actualEndMs - expectedEndMs) / 60_000);
  const withinTolerance =
    Math.abs(startDelta) <= 5 &&
    Math.abs(endDelta) <= 5 &&
    Math.abs(startDelta) + Math.abs(endDelta) <= 10;
  if (withinTolerance) return { ...zero, workedMinutes: expectedMinutes };
  return {
    expectedMinutes,
    workedMinutes: Math.max(0, Math.round((actualEndMs - actualStartMs) / 60_000) - breakMinutes),
    overtimeMinutes: Math.max(0, -startDelta) + Math.max(0, endDelta),
    lateMinutes: Math.max(0, startDelta),
    earlyLeaveMinutes: Math.max(0, -endDelta),
  };
}

/* Viabilidade dos limites (seção 6.1 do desenho) */

interface DayLimit {
  maxOff: number | null;
  minOnDuty: number | null;
}

function limitsByWeekday(config: SectorScheduleConfig): Array<DayLimit | null> {
  const result: Array<DayLimit | null> = [null, null, null, null, null, null, null];
  for (const limit of config.limits ?? []) {
    if (limit.dayOfWeek >= 0 && limit.dayOfWeek <= 6) {
      result[limit.dayOfWeek] = { maxOff: limit.maxOff, minOnDuty: limit.minOnDuty };
    }
  }
  return result;
}

function effectiveLimit(limit: DayLimit | null, teamSize: number): number | null {
  if (!limit) return null;
  const candidates: number[] = [];
  if (limit.maxOff != null) candidates.push(limit.maxOff);
  if (limit.minOnDuty != null) candidates.push(teamSize - limit.minOnDuty);
  return candidates.length ? Math.min(...candidates) : null;
}

/**
 * Folgas médias necessárias por dia da semana. 5x2: 2N/7, e no domingo
 * pelo menos N/intervalo (comércio N/3 > 2N/7). 12x36: N/2.
 * `infeasible` = limite abaixo da média; `tight` = igual ao mínimo sugerido.
 */
export function scheduleViability(
  config: SectorScheduleConfig,
  teamSize: number,
): Array<{
  dayOfWeek: number;
  limit: number | null;
  neededAverage: number;
  suggestedMin: number;
  status: 'ok' | 'tight' | 'infeasible' | 'no_limit';
}> {
  const limits = limitsByWeekday(config);
  const n = Math.max(0, teamSize);
  return limits.map((dayLimit, dow) => {
    let neededAverage: number;
    if (config.model === '12x36') {
      neededAverage = n / 2;
    } else {
      neededAverage = (2 * n) / 7;
      if (dow === 0 && config.sundayMaxIntervalWeeks > 0) {
        neededAverage = Math.max(neededAverage, n / config.sundayMaxIntervalWeeks);
      }
    }
    const suggestedMin = Math.ceil(neededAverage - 1e-9);
    const limit = effectiveLimit(dayLimit, n);
    let status: 'ok' | 'tight' | 'infeasible' | 'no_limit';
    if (limit == null) status = 'no_limit';
    else if (limit < neededAverage - 1e-9) status = 'infeasible';
    else if (limit <= suggestedMin) status = 'tight';
    else status = 'ok';
    return { dayOfWeek: dow, limit, neededAverage, suggestedMin, status };
  });
}

/* Geração */

type EntryType = GeneratedEntry['entryType'];

// Objetivo (seção 5.3): limite >> manter fase >> equilibrar domingos >>
// equilibrar folgas >> minimizar folgas extras.
const W_OVERFLOW = 1000;
const W_BALANCE = 10;
const W_SUNDAY_VARIANCE = 10;
const W_OFF_VARIANCE = 2;
const W_SUNDAY_SHORTFALL = 10;
const COST_EXTRA_OFF = 50;
const COST_HOME_CHANGE = 300;
const costInitialPhaseChange = (periodDays: number) => 1000 + 100 * periodDays;
const COST_SUNDAY_VIOLATION = 10_000;

interface EmployeeContext {
  employee: EngineEmployee;
  model: ScheduleModel;
  distribution: RestDistribution;
  shift: ShiftConfig;
  originalPhase: number | null;
  admissionDay: number | null;
  terminationDay: number | null;
  eligibleStart: number;
  eligibleEnd: number;
  absenceByDay: Map<number, 'A' | 'FE'>;
  lockedByDay: Map<number, GeneratedEntry>;
}

interface Segment {
  fromDay: number;
  phase: number;
}

interface Plan {
  ctx: EmployeeContext;
  initialPhase: number;
  extraOffDays: Set<number>;
  finalTypeByDay: Map<number, EntryType | null>;
  offCount: number;
  sundayOffCount: number;
  extraOffCount: number;
  sundayViolations: string[];
  phaseChanges: Array<{ employeeId: string; reason: string }>;
  extraSundayOffs: Array<{ employeeId: string; date: string }>;
  finalAnchorDay: number;
}

function phaseOffWeekdays(phase: number, distribution: RestDistribution): [number, number] {
  return [phase, distribution === 'consecutive' ? (phase + 1) % 7 : (phase + 3) % 7];
}

function phaseIncludesSunday(
  model: ScheduleModel,
  distribution: RestDistribution,
  phase: number,
): boolean {
  if (model === '12x36') return false;
  return phaseOffWeekdays(phase, distribution).includes(0);
}

function patternIsOff(ctx: EmployeeContext, phase: number, day: number): boolean {
  if (ctx.model === '12x36') return ((day % 2) + 2) % 2 !== phase;
  const dow = dayOfWeek(day);
  const [a, b] = phaseOffWeekdays(phase, ctx.distribution);
  return dow === a || dow === b;
}

function allPhases(model: ScheduleModel): number[] {
  return model === '12x36' ? [0, 1] : [0, 1, 2, 3, 4, 5, 6];
}

/** Desempate de fases: primeiro as que incluem o domingo (viés). */
function phaseTieOrder(ctx: EmployeeContext): number[] {
  return allPhases(ctx.model).sort((a, b) => {
    const aSunday = phaseIncludesSunday(ctx.model, ctx.distribution, a) ? 0 : 1;
    const bSunday = phaseIncludesSunday(ctx.model, ctx.distribution, b) ? 0 : 1;
    return aSunday - bSunday || a - b;
  });
}

export function generateSectorSchedule(input: {
  config: SectorScheduleConfig;
  employees: EngineEmployee[];
  periodStart: string;
  periodEnd: string;
  mode: 'auto' | 'repeat_previous';
  lockedEntries?: GeneratedEntry[];
}): GenerationResult {
  const { config, employees, mode } = input;
  const periodStart = parseDate(input.periodStart);
  const periodEnd = parseDate(input.periodEnd);
  const periodDays = Math.max(0, periodEnd - periodStart + 1);
  const teamSize = employees.length;
  const limits = limitsByWeekday(config);
  const effectiveLimits = limits.map((limit) => effectiveLimit(limit, teamSize));
  const sundayIntervalDays =
    config.sundayMaxIntervalWeeks > 0 ? Math.round(config.sundayMaxIntervalWeeks) * 7 : null;

  const lockedEntries = (input.lockedEntries ?? []).filter((entry) => {
    const day = parseDate(entry.date);
    return day >= periodStart && day <= periodEnd;
  });
  const lockedByEmployee = new Map<string, Map<number, GeneratedEntry>>();
  for (const entry of lockedEntries) {
    let byDay = lockedByEmployee.get(entry.employeeId);
    if (!byDay) {
      byDay = new Map();
      lockedByEmployee.set(entry.employeeId, byDay);
    }
    byDay.set(parseDate(entry.date), entry);
  }

  const contexts: EmployeeContext[] = employees.map((employee) => {
    const model = employee.modelOverride ?? config.model;
    const admissionDay = employee.admissionDate ? parseDate(employee.admissionDate) : null;
    const terminationDay = employee.terminationDate ? parseDate(employee.terminationDate) : null;
    const absenceByDay = new Map<number, 'A' | 'FE'>();
    for (const absence of employee.absences ?? []) {
      for (let day = parseDate(absence.start); day <= parseDate(absence.end); day++) {
        absenceByDay.set(day, absence.type);
      }
    }
    let originalPhase: number | null = null;
    if (employee.anchorDate) {
      const anchorDay = parseDate(employee.anchorDate);
      originalPhase = model === '12x36' ? ((anchorDay % 2) + 2) % 2 : dayOfWeek(anchorDay);
    }
    return {
      employee,
      model,
      distribution: employee.restDistributionOverride ?? config.restDistribution,
      shift: employee.shiftOverride ?? config.shift,
      originalPhase,
      admissionDay,
      terminationDay,
      eligibleStart: Math.max(periodStart, admissionDay ?? periodStart),
      eligibleEnd: Math.min(periodEnd, terminationDay != null ? terminationDay - 1 : periodEnd),
      absenceByDay,
      lockedByDay: lockedByEmployee.get(employee.id) ?? new Map(),
    };
  });

  const knownIds = new Set(employees.map((employee) => employee.id));
  const orphanLocked = lockedEntries.filter((entry) => !knownIds.has(entry.employeeId));

  interface DayCounts {
    off: Map<number, number>;
    onDuty: Map<number, number>;
  }
  const addToCounts = (counts: DayCounts, day: number, type: EntryType | null, delta: number) => {
    if (type === 'F' || type === 'DO') counts.off.set(day, (counts.off.get(day) ?? 0) + delta);
    else if (type === 'T') counts.onDuty.set(day, (counts.onDuty.get(day) ?? 0) + delta);
  };
  const orphanCounts: DayCounts = { off: new Map(), onDuty: new Map() };
  for (const entry of orphanLocked) {
    addToCounts(orphanCounts, parseDate(entry.date), entry.entryType, 1);
  }

  const sundayTarget =
    sundayIntervalDays != null
      ? Math.min(
          Math.ceil(teamSize / config.sundayMaxIntervalWeeks),
          effectiveLimits[0] ?? Number.POSITIVE_INFINITY,
        )
      : 0;

  const dayCost = (day: number, off: number, onDuty: number): number => {
    const dow = dayOfWeek(day);
    let cost = W_BALANCE * off * off;
    const limit = effectiveLimits[dow];
    if (limit != null && off > limit) {
      const overflow = off - limit;
      cost += W_OVERFLOW * (overflow * overflow + overflow);
    }
    const minOnDuty = limits[dow]?.minOnDuty;
    if (minOnDuty != null && onDuty < minOnDuty) {
      const shortfall = minOnDuty - onDuty;
      cost += W_OVERFLOW * (shortfall * shortfall + shortfall);
    }
    if (dow === 0 && sundayIntervalDays != null && off < sundayTarget) {
      const shortfall = sundayTarget - off;
      cost += W_SUNDAY_SHORTFALL * shortfall * shortfall;
    }
    return cost;
  };

  const variance = (values: number[]): number => {
    if (values.length === 0) return 0;
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    return values.reduce((sum, value) => sum + (value - mean) * (value - mean), 0);
  };

  const countsOfPlans = (plans: Plan[]): DayCounts => {
    const counts: DayCounts = {
      off: new Map(orphanCounts.off),
      onDuty: new Map(orphanCounts.onDuty),
    };
    for (const plan of plans) {
      for (const [day, type] of plan.finalTypeByDay) addToCounts(counts, day, type, 1);
    }
    return counts;
  };

  const plansCost = (plans: Plan[]): number => {
    const counts = countsOfPlans(plans);
    let cost = 0;
    for (let day = periodStart; day <= periodEnd; day++) {
      cost += dayCost(day, counts.off.get(day) ?? 0, counts.onDuty.get(day) ?? 0);
    }
    cost += W_SUNDAY_VARIANCE * variance(plans.map((plan) => plan.sundayOffCount));
    cost += W_OFF_VARIANCE * variance(plans.map((plan) => plan.offCount));
    for (const plan of plans) {
      cost += COST_EXTRA_OFF * plan.extraOffCount;
      // Com o rodízio desligado, a violação de domingo é para aparecer no
      // relatório, não para o motor reancorar escondido: custo baixo só
      // para desempatar entre fases que já seriam trocadas por limite.
      cost +=
        (config.sundayExtraOffAuto ? COST_SUNDAY_VIOLATION : 100) * plan.sundayViolations.length;
      cost +=
        COST_HOME_CHANGE * plan.phaseChanges.filter((c) => c.reason.includes('domingo')).length;
      if (plan.ctx.originalPhase != null && plan.initialPhase !== plan.ctx.originalPhase) {
        cost += costInitialPhaseChange(periodDays);
      }
    }
    return cost;
  };

  /** Plano de um funcionário numa fase inicial, com rodízio de domingo. */
  const buildPlan = (ctx: EmployeeContext, initialPhase: number, others: DayCounts): Plan => {
    const segments: Segment[] = [];
    const extraOffDays = new Set<number>();
    const phaseChanges: Plan['phaseChanges'] = [];
    const extraSundayOffs: Plan['extraSundayOffs'] = [];
    const sundayViolations: string[] = [];
    let finalAnchorDay: number;

    if (ctx.originalPhase != null && initialPhase !== ctx.originalPhase) {
      // Reancoragem: fase antiga até o primeiro dia de folga da nova,
      // que vira DO se era trabalho. Encurta o trecho, nunca alonga.
      let transitionDay = periodStart;
      if (ctx.model === '12x36') {
        while (patternIsOff(ctx, ctx.originalPhase, transitionDay)) transitionDay++;
      } else {
        while (dayOfWeek(transitionDay) !== initialPhase) transitionDay++;
      }
      segments.push({ fromDay: periodStart, phase: ctx.originalPhase });
      segments.push({ fromDay: transitionDay, phase: initialPhase });
      if (!patternIsOff(ctx, ctx.originalPhase, transitionDay)) {
        extraOffDays.add(transitionDay);
        if (dayOfWeek(transitionDay) === 0) {
          extraSundayOffs.push({ employeeId: ctx.employee.id, date: formatDate(transitionDay) });
        }
      }
      finalAnchorDay = transitionDay;
      phaseChanges.push({
        employeeId: ctx.employee.id,
        reason: `Fase trocada a partir de ${formatDate(transitionDay)} para respeitar os limites do setor.`,
      });
    } else {
      segments.push({ fromDay: periodStart, phase: initialPhase });
      if (ctx.originalPhase != null) {
        finalAnchorDay = parseDate(ctx.employee.anchorDate as string);
      } else if (ctx.model === '12x36') {
        let day = ctx.eligibleStart;
        while (patternIsOff(ctx, initialPhase, day)) day++;
        finalAnchorDay = day;
      } else {
        let day = ctx.eligibleStart;
        while (dayOfWeek(day) !== initialPhase) day++;
        finalAnchorDay = day;
      }
    }

    const phaseAt = (day: number): number => {
      let phase = segments[0].phase;
      for (const segment of segments) if (segment.fromDay <= day) phase = segment.phase;
      return phase;
    };
    const finalType = (day: number, baseType: EntryType): EntryType | null => {
      const locked = ctx.lockedByDay.get(day);
      if (locked) return locked.entryType;
      if (ctx.admissionDay != null && day < ctx.admissionDay) return null;
      if (ctx.terminationDay != null && day >= ctx.terminationDay) return 'D';
      return ctx.absenceByDay.get(day) ?? baseType;
    };
    const baseTypeAt = (day: number): EntryType => {
      if (extraOffDays.has(day)) return 'DO';
      return patternIsOff(ctx, phaseAt(day), day) ? 'F' : 'T';
    };

    if (sundayIntervalDays != null && ctx.eligibleStart <= ctx.eligibleEnd) {
      const interval = sundayIntervalDays;
      let lastSundayOff: number | null = null;
      if (ctx.employee.lastSundayOffDate) {
        const last = parseDate(ctx.employee.lastSundayOffDate);
        if (ctx.admissionDay == null || last >= ctx.admissionDay) lastSundayOff = last;
      }
      let deadline =
        lastSundayOff != null ? lastSundayOff + interval : ctx.eligibleStart + interval;
      const isSunday = (day: number) => dayOfWeek(day) === 0;
      const eligibleSunday = (day: number) =>
        isSunday(day) && day >= ctx.eligibleStart && day <= ctx.eligibleEnd;
      const sundaySatisfied = (day: number): boolean => {
        const type = finalType(day, baseTypeAt(day));
        return type === 'F' || type === 'DO' || type === 'A' || type === 'FE';
      };
      const canInsertExtraOff = (day: number): boolean =>
        eligibleSunday(day) &&
        !ctx.lockedByDay.has(day) &&
        !ctx.absenceByDay.has(day) &&
        !patternIsOff(ctx, phaseAt(day), day) &&
        !extraOffDays.has(day);

      const extraOffChoiceCost = (
        sunday: number,
        homePhase: number,
        horizonStart: number,
      ): number => {
        const currentPhase = phaseAt(sunday);
        // Horizonte fixo para todos os candidatos: comparar só a partir
        // do domingo escolhido premiaria adiar o DO (menos dias somados)
        // e concentraria todas as folgas extras no último domingo.
        let cost = COST_EXTRA_OFF + Math.max(0, deadline - sunday) / 70;
        if (homePhase !== currentPhase) cost += COST_HOME_CHANGE;
        let sundaysOff = 0;
        let offDays = 0;
        for (let day = horizonStart; day <= ctx.eligibleEnd; day++) {
          const futureExtraOff =
            day > sunday &&
            isSunday(day) &&
            (day - sunday) % interval === 0 &&
            !phaseIncludesSunday(ctx.model, ctx.distribution, homePhase) &&
            (ctx.model !== '12x36' || homePhase === currentPhase) &&
            !ctx.lockedByDay.has(day) &&
            !ctx.absenceByDay.has(day) &&
            !patternIsOff(ctx, homePhase, day);
          if (futureExtraOff) cost += COST_EXTRA_OFF;
          const base: EntryType =
            day === sunday || futureExtraOff
              ? 'DO'
              : day < sunday
                ? baseTypeAt(day)
                : patternIsOff(ctx, homePhase, day)
                  ? 'F'
                  : 'T';
          const type = finalType(day, base);
          const isOff = type === 'F' || type === 'DO';
          if (isOff) offDays++;
          if (isSunday(day) && isOff) sundaysOff++;
          const othersOff = others.off.get(day) ?? 0;
          const othersOnDuty = others.onDuty.get(day) ?? 0;
          cost +=
            dayCost(day, othersOff + (isOff ? 1 : 0), othersOnDuty + (type === 'T' ? 1 : 0)) -
            dayCost(day, othersOff, othersOnDuty);
        }
        let priorSundaysOff = 0;
        let priorOff = 0;
        for (let day = periodStart; day < horizonStart; day++) {
          const type = finalType(day, baseTypeAt(day));
          if (type === 'F' || type === 'DO') {
            priorOff++;
            if (isSunday(day)) priorSundaysOff++;
          }
        }
        cost += 2 * ((priorSundaysOff + sundaysOff) ** 2 - priorSundaysOff ** 2);
        cost += 0.2 * ((priorOff + offDays) ** 2 - priorOff ** 2);
        return cost;
      };

      const applyExtraSundayOff = (sunday: number, homePhase: number) => {
        const currentPhase = phaseAt(sunday);
        extraOffDays.add(sunday);
        extraSundayOffs.push({ employeeId: ctx.employee.id, date: formatDate(sunday) });
        if (homePhase !== currentPhase) {
          segments.push({ fromDay: sunday, phase: homePhase });
          let anchorDay = sunday;
          if (ctx.model === '12x36') {
            while (patternIsOff(ctx, homePhase, anchorDay)) anchorDay++;
          } else {
            while (dayOfWeek(anchorDay) !== homePhase) anchorDay++;
          }
          finalAnchorDay = anchorDay;
          phaseChanges.push({
            employeeId: ctx.employee.id,
            reason: `Folga extra de domingo em ${formatDate(sunday)} com troca de fase para cumprir o domingo de folga.`,
          });
        }
      };

      const chooseExtraOff = (candidates: number[]): { sunday: number; homePhase: number } => {
        const currentPhase = phaseAt(candidates[0]);
        const homeOptions =
          mode === 'repeat_previous'
            ? [currentPhase]
            : ctx.model === '12x36'
              ? [currentPhase, 1 - currentPhase]
              : allPhases(ctx.model);
        let best: { sunday: number; homePhase: number; cost: number } | null = null;
        for (const sunday of candidates) {
          for (const homePhase of homeOptions) {
            const cost = extraOffChoiceCost(sunday, homePhase, candidates[0]);
            const better =
              best == null ||
              cost < best.cost - 1e-9 ||
              (Math.abs(cost - best.cost) <= 1e-9 &&
                ((homePhase === currentPhase && best.homePhase !== currentPhase) ||
                  (homePhase === best.homePhase && sunday > best.sunday)));
            if (better) best = { sunday, homePhase, cost };
          }
        }
        return best as { sunday: number; homePhase: number };
      };

      let guard = 0;
      while (deadline <= ctx.eligibleEnd && guard++ < 1000) {
        let firstSatisfied: number | null = null;
        for (let day = ctx.eligibleStart; day <= ctx.eligibleEnd; day++) {
          if (!eligibleSunday(day)) continue;
          if (lastSundayOff != null && day <= lastSundayOff) continue;
          if (sundaySatisfied(day)) {
            firstSatisfied = day;
            break;
          }
        }
        if (firstSatisfied != null && firstSatisfied <= deadline) {
          lastSundayOff = firstSatisfied;
          deadline = firstSatisfied + interval;
          continue;
        }
        const candidates: number[] = [];
        for (let day = ctx.eligibleStart; day <= Math.min(deadline, ctx.eligibleEnd); day++) {
          if (lastSundayOff != null && day <= lastSundayOff) continue;
          if (canInsertExtraOff(day)) candidates.push(day);
        }
        if (config.sundayExtraOffAuto && candidates.length > 0) {
          const choice = chooseExtraOff(candidates);
          applyExtraSundayOff(choice.sunday, choice.homePhase);
          lastSundayOff = choice.sunday;
          deadline = choice.sunday + interval;
          continue;
        }
        sundayViolations.push(
          `${ctx.employee.name} (${ctx.employee.id}): sem domingo de folga até ${formatDate(deadline)} ` +
            `(prazo de ${config.sundayMaxIntervalWeeks} semanas` +
            (lastSundayOff != null ? ` desde o domingo de ${formatDate(lastSundayOff)}` : '') +
            `).`,
        );
        if (config.sundayExtraOffAuto) {
          const lateCandidates: number[] = [];
          for (let day = Math.max(ctx.eligibleStart, deadline + 1); day <= ctx.eligibleEnd; day++) {
            if (firstSatisfied != null && day >= firstSatisfied) break;
            if (canInsertExtraOff(day)) lateCandidates.push(day);
          }
          if (lateCandidates.length > 0) {
            const choice = chooseExtraOff([lateCandidates[0]]);
            applyExtraSundayOff(choice.sunday, choice.homePhase);
            lastSundayOff = choice.sunday;
            deadline = choice.sunday + interval;
            continue;
          }
        }
        if (firstSatisfied != null && firstSatisfied <= deadline + interval) {
          lastSundayOff = firstSatisfied;
          deadline = firstSatisfied + interval;
        } else {
          deadline += interval;
        }
      }
    }

    const finalTypeByDay = new Map<number, EntryType | null>();
    let offCount = 0;
    let sundayOffCount = 0;
    for (let day = periodStart; day <= periodEnd; day++) {
      const type = finalType(day, baseTypeAt(day));
      finalTypeByDay.set(day, type);
      if (type === 'F' || type === 'DO') {
        offCount++;
        if (dayOfWeek(day) === 0) sundayOffCount++;
      }
    }
    extraSundayOffs.sort((a, b) => a.date.localeCompare(b.date));
    return {
      ctx,
      initialPhase,
      extraOffDays,
      finalTypeByDay,
      offCount,
      sundayOffCount,
      extraOffCount: extraOffDays.size,
      sundayViolations,
      phaseChanges,
      extraSundayOffs,
      finalAnchorDay,
    };
  };

  const allowedPhases = (ctx: EmployeeContext): number[] =>
    ctx.originalPhase != null && mode === 'repeat_previous'
      ? [ctx.originalPhase]
      : phaseTieOrder(ctx);

  // Guloso: ancorados primeiro na fase deles; novos na fase mais vazia.
  const plans: Array<Plan | null> = contexts.map(() => null);
  const assignmentOrder = contexts
    .map((ctx, index) => ({ ctx, index }))
    .sort((a, b) => {
      const aAnchored = a.ctx.originalPhase != null ? 0 : 1;
      const bAnchored = b.ctx.originalPhase != null ? 0 : 1;
      return aAnchored - bAnchored || a.index - b.index;
    });
  for (const { ctx, index } of assignmentOrder) {
    const assigned = plans.filter((plan): plan is Plan => plan != null);
    const others = countsOfPlans(assigned);
    if (ctx.originalPhase != null) {
      plans[index] = buildPlan(ctx, ctx.originalPhase, others);
    } else {
      // Custo marginal sobre quem já entrou: a fase mais vazia ganha.
      // (Custo global da equipe parcial distorceria pela variância de
      // uma equipe ainda incompleta.)
      const sundaysInPeriod = Math.floor((periodEnd - periodStart) / 7) + 1;
      const sundayTargetPerPerson =
        sundayIntervalDays != null
          ? sundaysInPeriod / config.sundayMaxIntervalWeeks
          : sundaysInPeriod * (ctx.model === '12x36' ? 0.5 : 2 / 7);
      const expectedOff = periodDays * (ctx.model === '12x36' ? 0.5 : 2 / 7);
      let best: { plan: Plan; cost: number } | null = null;
      for (const phase of allowedPhases(ctx)) {
        const plan = buildPlan(ctx, phase, others);
        let cost = COST_EXTRA_OFF * plan.extraOffCount;
        cost +=
          (config.sundayExtraOffAuto ? COST_SUNDAY_VIOLATION : 100) *
          plan.sundayViolations.length;
        cost += W_SUNDAY_VARIANCE * (plan.sundayOffCount - sundayTargetPerPerson) ** 2;
        cost += W_OFF_VARIANCE * (plan.offCount - expectedOff) ** 2;
        for (let day = periodStart; day <= periodEnd; day++) {
          const type = plan.finalTypeByDay.get(day);
          const othersOff = others.off.get(day) ?? 0;
          const othersOnDuty = others.onDuty.get(day) ?? 0;
          cost +=
            dayCost(
              day,
              othersOff + (type === 'F' || type === 'DO' ? 1 : 0),
              othersOnDuty + (type === 'T' ? 1 : 0),
            ) - dayCost(day, othersOff, othersOnDuty);
        }
        // Desempate estrutural: fase com menos gente primeiro. Sem isso,
        // empates no fim da fila concentram fases e a busca local de um
        // funcionário por vez não desfaz (precisaria trocar um par).
        cost +=
          5 *
          assigned.filter(
            (plan) =>
              plan.initialPhase === phase &&
              plan.ctx.model === ctx.model &&
              plan.ctx.distribution === ctx.distribution,
          ).length;
        if (phaseIncludesSunday(ctx.model, ctx.distribution, phase)) cost -= 0.01;
        if (best == null || cost < best.cost - 1e-9) best = { plan, cost };
      }
      plans[index] = (best as { plan: Plan }).plan;
    }
  }
  const finalPlans = plans as Plan[];

  // Busca local determinística: um funcionário por vez contra os outros.
  let currentCost = plansCost(finalPlans);
  for (let pass = 0; pass < 8; pass++) {
    let improved = false;
    for (let index = 0; index < contexts.length; index++) {
      const ctx = contexts[index];
      const others = countsOfPlans(finalPlans.filter((_, i) => i !== index));
      let bestPlan = finalPlans[index];
      let bestCost = currentCost;
      for (const phase of allowedPhases(ctx)) {
        const candidate = buildPlan(ctx, phase, others);
        const trial = finalPlans.map((plan, i) => (i === index ? candidate : plan));
        const cost = plansCost(trial);
        if (cost < bestCost - 1e-9) {
          bestPlan = candidate;
          bestCost = cost;
        }
      }
      if (bestPlan !== finalPlans[index] && bestCost < currentCost - 1e-9) {
        finalPlans[index] = bestPlan;
        currentCost = bestCost;
        improved = true;
      }
    }
    if (!improved) break;
  }

  /* Entries */

  const entries: GeneratedEntry[] = [];
  // Entries 'T' com intervalo por duração: o horário sai escalonado por
  // funcionário/dia depois do loop (precisa do grupo do dia inteiro).
  const staggeredPending: Array<{ entry: GeneratedEntry; day: number; shift: ShiftConfig }> = [];
  for (const plan of finalPlans) {
    const { ctx } = plan;
    for (let day = periodStart; day <= periodEnd; day++) {
      const locked = ctx.lockedByDay.get(day);
      if (locked) {
        entries.push({ ...locked });
        continue;
      }
      const type = plan.finalTypeByDay.get(day);
      if (type == null) continue;
      const date = formatDate(day);
      if (type === 'T') {
        const concedido = ctx.shift.breakMode === 'concedido';
        const byDuration = concedido && ctx.shift.breakDurationMinutes != null;
        const entry: GeneratedEntry = {
          employeeId: ctx.employee.id,
          date,
          entryType: 'T',
          startTime: ctx.shift.start,
          endTime: ctx.shift.end,
          // Por duração, breakStart/breakEnd são preenchidos no
          // escalonamento abaixo; legado mantém o horário fixo.
          breakStart: concedido && !byDuration ? ctx.shift.breakStart : null,
          breakEnd: concedido && !byDuration ? ctx.shift.breakEnd : null,
          endDayOffset: shiftEndDayOffset(ctx.shift),
          restKind: null,
          origin: mode === 'repeat_previous' ? 'repeat' : 'generated',
        };
        entries.push(entry);
        if (byDuration) staggeredPending.push({ entry, day, shift: ctx.shift });
      } else if (type === 'F' || type === 'DO') {
        entries.push({
          employeeId: ctx.employee.id,
          date,
          entryType: type,
          startTime: null,
          endTime: null,
          breakStart: null,
          breakEnd: null,
          endDayOffset: 0,
          restKind: type === 'F' ? 'dsr' : dayOfWeek(day) === 0 ? 'extra_sunday' : 'compensatory',
          origin: type === 'DO' || mode === 'auto' ? 'generated' : 'repeat',
        });
      } else if (type === 'A' || type === 'FE') {
        entries.push({
          employeeId: ctx.employee.id,
          date,
          entryType: type,
          startTime: null,
          endTime: null,
          breakStart: null,
          breakEnd: null,
          endDayOffset: 0,
          restKind: null,
          origin: type === 'FE' ? 'vacation' : 'absence',
        });
      } else {
        entries.push({
          employeeId: ctx.employee.id,
          date,
          entryType: 'D',
          startTime: null,
          endTime: null,
          breakStart: null,
          breakEnd: null,
          endDayOffset: 0,
          restKind: null,
          origin: 'termination',
        });
      }
    }
  }
  // Escalonamento do intervalo por duração: agrupa quem trabalha no
  // mesmo dia com o mesmo turno (override de turno forma grupo próprio)
  // e distribui os inícios. O rodízio usa o número do dia, então a
  // mesma pessoa não cai sempre no mesmo horário. Entries travadas e
  // órfãs não entram no grupo nem são alteradas.
  const staggerGroups = new Map<
    string,
    { day: number; shift: ShiftConfig; items: typeof staggeredPending }
  >();
  for (const item of staggeredPending) {
    const { shift } = item;
    const key = [
      item.day,
      shift.start,
      shift.end,
      shift.breakDurationMinutes,
      shift.breakParts ?? 1,
      shift.maxSimultaneousBreaks ?? '',
    ].join('|');
    let group = staggerGroups.get(key);
    if (!group) {
      group = { day: item.day, shift, items: [] };
      staggerGroups.set(key, group);
    }
    group.items.push(item);
  }
  for (const group of staggerGroups.values()) {
    const staggered = staggerBreaks({
      start: group.shift.start,
      end: group.shift.end,
      endDayOffset: shiftEndDayOffset(group.shift),
      durationMinutes: group.shift.breakDurationMinutes as number,
      parts: group.shift.breakParts ?? 1,
      employeeIds: group.items.map((item) => item.entry.employeeId),
      maxSimultaneous: group.shift.maxSimultaneousBreaks ?? null,
      rotationSeed: group.day,
    });
    staggered.forEach((result, index) => {
      const { entry } = group.items[index];
      entry.breakStart = result.breakStart;
      entry.breakEnd = result.breakEnd;
      entry.breakParts = result.parts;
    });
  }

  const orphanSorted = [...orphanLocked].sort(
    (a, b) => a.employeeId.localeCompare(b.employeeId) || a.date.localeCompare(b.date),
  );
  for (const entry of orphanSorted) entries.push({ ...entry });

  /* Relatório */

  const totalCounts = countsOfPlans(finalPlans);
  const limitOverflows: GenerationReport['limitOverflows'] = [];
  const offByWeekday: GenerationReport['offByWeekday'] = [];
  for (let dow = 0; dow <= 6; dow++) {
    let totalOff = 0;
    let worstOff = 0;
    let days = 0;
    for (let day = periodStart; day <= periodEnd; day++) {
      if (dayOfWeek(day) !== dow) continue;
      days++;
      const off = totalCounts.off.get(day) ?? 0;
      totalOff += off;
      worstOff = Math.max(worstOff, off);
    }
    offByWeekday.push({
      dayOfWeek: dow,
      limit: effectiveLimits[dow],
      averageOff: days > 0 ? totalOff / days : 0,
      worstOff,
    });
  }
  const violations: string[] = [];
  let minOnDutyCoverage = Number.POSITIVE_INFINITY;
  let maxOnDutyCoverage = 0;
  for (let day = periodStart; day <= periodEnd; day++) {
    const dow = dayOfWeek(day);
    const off = totalCounts.off.get(day) ?? 0;
    const onDuty = totalCounts.onDuty.get(day) ?? 0;
    minOnDutyCoverage = Math.min(minOnDutyCoverage, onDuty);
    maxOnDutyCoverage = Math.max(maxOnDutyCoverage, onDuty);
    const limit = effectiveLimits[dow];
    if (limit != null && off > limit) {
      limitOverflows.push({ date: formatDate(day), dayOfWeek: dow, off, limit });
    }
    const minOnDuty = limits[dow]?.minOnDuty;
    if (minOnDuty != null && onDuty < minOnDuty && (limit == null || off <= limit)) {
      violations.push(
        `${formatDate(day)}: ${onDuty} trabalhando, abaixo do mínimo de ${minOnDuty} do setor.`,
      );
    }
  }
  for (const plan of finalPlans) violations.push(...plan.sundayViolations);

  if (config.weeklyHoursCap > 0) {
    const sectorHours = weeklyWorkHours(config);
    if (sectorHours > config.weeklyHoursCap + 1e-9) {
      violations.push(
        `Turno do setor soma ${sectorHours.toFixed(2)}h/semana, acima do teto de ${config.weeklyHoursCap}h.`,
      );
    }
    for (const ctx of contexts) {
      if (!ctx.employee.shiftOverride && !ctx.employee.modelOverride) continue;
      const hours = (shiftWorkMinutes(ctx.shift) * (ctx.model === '5x2' ? 5 : 3.5)) / 60;
      if (hours > config.weeklyHoursCap + 1e-9) {
        violations.push(
          `${ctx.employee.name} (${ctx.employee.id}): turno de exceção soma ${hours.toFixed(2)}h/semana, acima do teto de ${config.weeklyHoursCap}h.`,
        );
      }
    }
  }
  const checkInterjornada = (shift: ShiftConfig, model: ScheduleModel, label: string) => {
    if (model === '5x2' && shiftSpanMinutes(shift) > 13 * 60) {
      violations.push(`${label}: turno acima de 13h deixa menos de 11h de interjornada no 5x2.`);
    }
  };
  checkInterjornada(config.shift, config.model, 'Turno do setor');
  for (const ctx of contexts) {
    if (ctx.employee.shiftOverride || ctx.employee.modelOverride) {
      checkInterjornada(ctx.shift, ctx.model, `${ctx.employee.name} (${ctx.employee.id})`);
    }
  }

  for (const plan of finalPlans) {
    const maxStreak = plan.ctx.model === '12x36' ? 1 : 5;
    let streakStart: number | null = null;
    let streak = 0;
    const flush = (endDay: number) => {
      if (streak > maxStreak && streakStart != null) {
        violations.push(
          `${plan.ctx.employee.name} (${plan.ctx.employee.id}): ${streak} dias seguidos de trabalho ` +
            `de ${formatDate(streakStart)} a ${formatDate(endDay)} no ${plan.ctx.model}.`,
        );
      }
    };
    for (let day = periodStart; day <= periodEnd; day++) {
      if (plan.finalTypeByDay.get(day) === 'T') {
        if (streak === 0) streakStart = day;
        streak++;
      } else {
        flush(day - 1);
        streak = 0;
        streakStart = null;
      }
    }
    flush(periodEnd);
  }

  const sundayOffByEmployee: Record<string, number> = {};
  for (const plan of finalPlans) sundayOffByEmployee[plan.ctx.employee.id] = plan.sundayOffCount;
  for (const entry of orphanLocked) {
    if (
      (entry.entryType === 'F' || entry.entryType === 'DO') &&
      dayOfWeek(parseDate(entry.date)) === 0
    ) {
      sundayOffByEmployee[entry.employeeId] = (sundayOffByEmployee[entry.employeeId] ?? 0) + 1;
    }
  }

  return {
    entries,
    report: {
      violations: [...new Set(violations)],
      limitOverflows,
      sundayOffByEmployee,
      phaseChanges: finalPlans.flatMap((plan) => plan.phaseChanges),
      extraSundayOffs: finalPlans.flatMap((plan) => plan.extraSundayOffs),
      offByWeekday,
      coverage: {
        minOnDuty: Number.isFinite(minOnDutyCoverage) ? minOnDutyCoverage : 0,
        maxOnDuty: maxOnDutyCoverage,
      },
    },
    assignments: finalPlans.map((plan) => ({
      employeeId: plan.ctx.employee.id,
      anchorDate: formatDate(plan.finalAnchorDay),
      model: plan.ctx.model,
    })),
  };
}
