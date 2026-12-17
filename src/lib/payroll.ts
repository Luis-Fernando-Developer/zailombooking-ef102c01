// Cálculo da folha/holerite (desenho aprovado por Luis em 15/12/2026).
// Funções puras, sem Supabase: datas de pagamento (dia útil da CLT:
// sábado conta, domingo e feriado não), feriados nacionais, período de
// apuração, IRRF progressivo com redutor da Lei 15.270/2025, proporcional,
// férias, décimo terceiro e aviso prévio.
import { roundMoney } from "@/lib/hrSalary";

export type PayrollRunKind =
  | "monthly"
  | "advance"
  | "vacation"
  | "thirteenth_first"
  | "thirteenth_second"
  | "termination";

export const PAYROLL_KIND_LABEL: Record<PayrollRunKind, string> = {
  monthly: "Folha mensal",
  advance: "Adiantamento (vale)",
  vacation: "Férias",
  thirteenth_first: "13º salário — 1ª parcela",
  thirteenth_second: "13º salário — 2ª parcela",
  termination: "Rescisão",
};

// ---------------------------------------------------------------- datas
export function toISODate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function parseISODate(s: string): Date {
  const [y, m, d] = s.slice(0, 10).split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

export function addDays(d: Date, days: number): Date {
  const next = new Date(d);
  next.setDate(next.getDate() + days);
  return next;
}

export function formatDateBR(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = parseISODate(iso);
  return d.toLocaleDateString("pt-BR");
}

/** Páscoa pelo algoritmo de Meeus/Jones/Butcher (para feriados móveis). */
function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day);
}

/** Feriados nacionais do ano: fixos + Sexta-feira Santa e Corpus Christi. */
export function nationalHolidays(year: number): Map<string, string> {
  const easter = easterSunday(year);
  const map = new Map<string, string>([
    [`${year}-01-01`, "Confraternização Universal"],
    [`${year}-04-21`, "Tiradentes"],
    [`${year}-05-01`, "Dia do Trabalho"],
    [`${year}-09-07`, "Independência"],
    [`${year}-10-12`, "Nossa Senhora Aparecida"],
    [`${year}-11-02`, "Finados"],
    [`${year}-11-15`, "Proclamação da República"],
    [`${year}-11-20`, "Consciência Negra"],
    [`${year}-12-25`, "Natal"],
    [toISODate(addDays(easter, -2)), "Sexta-feira Santa"],
    [toISODate(addDays(easter, 60)), "Corpus Christi"],
    // Carnaval não é feriado nacional; ponto facultativo fica de fora.
  ]);
  return map;
}

export function isHoliday(date: Date, municipal: Set<string>): boolean {
  return (
    nationalHolidays(date.getFullYear()).has(toISODate(date)) ||
    municipal.has(toISODate(date))
  );
}

/** Dia útil para prazo de salário (CLT): sábado conta; domingo/feriado não. */
export function isSalaryBusinessDay(date: Date, municipal: Set<string>): boolean {
  return date.getDay() !== 0 && !isHoliday(date, municipal);
}

/** Dia útil bancário: segunda a sexta, sem feriado. */
export function isBankBusinessDay(date: Date, municipal: Set<string>): boolean {
  const dow = date.getDay();
  return dow >= 1 && dow <= 5 && !isHoliday(date, municipal);
}

/** N-ésimo dia útil (CLT) do mês. */
export function nthSalaryBusinessDay(
  year: number,
  month1: number,
  n: number,
  municipal: Set<string>,
): Date {
  let date = new Date(year, month1 - 1, 1);
  let count = 0;
  for (;;) {
    if (isSalaryBusinessDay(date, municipal)) {
      count += 1;
      if (count === n) return date;
    }
    date = addDays(date, 1);
  }
}

/** Antecipa para o dia útil bancário anterior (nunca adia o prazo legal). */
export function anticipateToBankDay(date: Date, municipal: Set<string>): Date {
  let d = new Date(date);
  while (!isBankBusinessDay(d, municipal)) d = addDays(d, -1);
  return d;
}

export interface PaymentDateResult {
  /** Prazo legal (N-ésimo dia útil) ou data fixa configurada. */
  deadline: string;
  /** Data sugerida de pagamento (antecipada se cair em sábado/domingo/feriado). */
  paymentDate: string;
}

/**
 * Data de pagamento da competência: mês seguinte, no N-ésimo dia útil
 * (padrão legal 5º) ou em dia fixo. Ex.: dia 1 terça e dia 5 sábado →
 * prazo sábado dia 5, pagamento sugerido sexta dia 4.
 */
export function monthlyPaymentDate(input: {
  competenceYear: number;
  competenceMonth: number;
  rule: "business_day" | "fixed_day";
  businessDay: number;
  fixedDay: number;
  municipalHolidays: Set<string>;
}): PaymentDateResult {
  const next = new Date(input.competenceYear, input.competenceMonth, 1); // mês seguinte
  const year = next.getFullYear();
  const month = next.getMonth() + 1;
  const deadline =
    input.rule === "business_day"
      ? nthSalaryBusinessDay(year, month, input.businessDay, input.municipalHolidays)
      : new Date(year, month - 1, Math.min(input.fixedDay, 28));
  return {
    deadline: toISODate(deadline),
    paymentDate: toISODate(anticipateToBankDay(deadline, input.municipalHolidays)),
  };
}

/** Período de apuração do ponto: mês fechado ou corte em dia fixo. */
export function apurationPeriod(
  competenceYear: number,
  competenceMonth: number,
  cutDay: number | null,
): { start: string; end: string } {
  if (!cutDay) {
    const start = new Date(competenceYear, competenceMonth - 1, 1);
    const end = new Date(competenceYear, competenceMonth, 0);
    return { start: toISODate(start), end: toISODate(end) };
  }
  const end = new Date(competenceYear, competenceMonth - 1, cutDay);
  const start = new Date(competenceYear, competenceMonth - 2, cutDay + 1);
  return { start: toISODate(start), end: toISODate(end) };
}

/** Competência além do mês corrente (ex.: criar janeiro estando em dezembro). */
export function isFutureCompetence(
  competenceYear: number, competenceMonth: number, today: Date = new Date(),
): boolean {
  return competenceYear > today.getFullYear() ||
    (competenceYear === today.getFullYear() && competenceMonth > today.getMonth() + 1);
}

/**
 * Folha mensal cuja apuração ainda não fechou: pode calcular como
 * prévia/rascunho, mas disponibilizar holerite e marcar como paga só
 * depois do último dia da apuração (mês fechado ou corte configurado),
 * porque falta, atraso e hora extra ainda mudam até lá. Adiantamento,
 * férias, 13º e rescisão têm regra própria e não entram nesta trava.
 */
export function monthlyApurationStillOpen(input: {
  kind: string; apurationEnd: string | null; today?: Date;
}): boolean {
  if (input.kind !== "monthly" || !input.apurationEnd) return false;
  return toISODate(input.today ?? new Date()) <= input.apurationEnd;
}

/** Abono pecuniário: a lei permite vender no máximo 1/3 das férias. */
export const VACATION_SOLD_DAYS_MAX = 10;

/**
 * Valida gozo + dias vendidos sem cortar em silêncio: acima do limite
 * não salva, com o motivo. Retorna a mensagem de erro ou null.
 */
export function vacationDaysError(days: number, soldDays: number): string | null {
  if (!Number.isInteger(days) || days < 1 || days > 30) {
    return "Dias de gozo: informe de 1 a 30 dias.";
  }
  if (!Number.isInteger(soldDays) || soldDays < 0) {
    return "Dias vendidos (abono): informe 0 ou mais dias.";
  }
  if (soldDays > VACATION_SOLD_DAYS_MAX) {
    return `Dias vendidos acima do limite: a lei permite vender no máximo 1/3 das férias, ou seja, ${VACATION_SOLD_DAYS_MAX} dias em 30. Você informou ${soldDays}. Reduza para ${VACATION_SOLD_DAYS_MAX} ou menos.`;
  }
  if (days + soldDays > 30) {
    return `Gozo (${days}) + dias vendidos (${soldDays}) passa de 30 dias. Quem vende ${soldDays} dia(s) descansa no máximo ${30 - soldDays}; ajuste os dias de gozo.`;
  }
  return null;
}

// Férias completas x fracionadas (desenho de Luis, 17/12/2026;
// CLT art. 134 §1º): fracionar em até 3 partes, uma com pelo menos
// 14 dias corridos e as demais com pelo menos 5. O abono é no
// máximo 10 dias no período inteiro, não por parte, e nada é vendido
// automaticamente: o que sobrar o RH escolhe entre outra parte ou
// vender dentro do limite, com o saldo restante explícito.
export const VACATION_TOTAL_DAYS = 30;
export const VACATION_FRACTION_MAX_PARTS = 3;
export const VACATION_FRACTION_MAIN_MIN_DAYS = 14;
export const VACATION_FRACTION_OTHER_MIN_DAYS = 5;
export type VacationType = "complete" | "fractional";

export interface VacationPlanSummary {
  gozoDays: number;
  soldDays: number;
  totalDays: number;
  /** Saldo do período que ainda falta programar (0 = conta fechada). */
  remainingDays: number;
  partsCount: number;
  /** Simulador: alguma parte (já registrada ou do plano) tem 14+ dias. */
  hasMainPart: boolean;
  /**
   * Simulador: teto do campo "dias vendidos" deste plano — o menor
   * entre o saldo que falta para fechar 30 (antes de vender) e o
   * limite legal de abono ainda livre no período (10 menos o já
   * vendido). Ex.: gozo 14 + 6 = 20, pode vender até 10;
   * 14 + 6 + 9 = 29, pode vender o 1 dia que sobra;
   * 14 + 16 = 30, vender indisponível (0).
   */
  maxSellableDays: number;
  /** Simulador: ainda dá para vender algum dia neste plano. */
  canSell: boolean;
}

export function vacationPlanSummary(input: {
  partDays: number[];
  soldDays: number;
  existingPartDays?: number[];
  existingSoldDays?: number;
}): VacationPlanSummary {
  const existing = input.existingPartDays ?? [];
  const existingSold = input.existingSoldDays ?? 0;
  const allParts = [...existing, ...input.partDays];
  const gozoDays = allParts
    .reduce((s, d) => s + (Number.isFinite(d) ? d : 0), 0);
  const soldDays = existingSold + input.soldDays;
  const totalDays = gozoDays + soldDays;
  const maxSellableDays = Math.max(0, Math.min(
    VACATION_TOTAL_DAYS - gozoDays - existingSold,
    VACATION_SOLD_DAYS_MAX - existingSold,
  ));
  return {
    gozoDays,
    soldDays,
    totalDays,
    remainingDays: VACATION_TOTAL_DAYS - totalDays,
    partsCount: existing.length + input.partDays.length,
    hasMainPart: allParts.some((d) => d >= VACATION_FRACTION_MAIN_MIN_DAYS),
    maxSellableDays,
    canSell: maxSellableDays > 0,
  };
}

/**
 * Valida um plano de férias (completa ou fracionada) somando o que o
 * mesmo período aquisitivo já consumiu (`existingPartDays`/
 * `existingSoldDays`: partes efetivadas ou pré-programadas do mesmo
 * período). Retorna a mensagem de erro ou null. Saldo restante é
 * permitido (programar o resto depois), mas fracionada sem nenhuma
 * parte de 14 dias (contando as já registradas do período) trava:
 * o simulador sugere aumentar uma das partes.
 */
export function vacationPlanError(input: {
  type: VacationType;
  partDays: number[];
  soldDays: number;
  existingPartDays?: number[];
  existingSoldDays?: number;
}): string | null {
  const existing = input.existingPartDays ?? [];
  const existingSold = input.existingSoldDays ?? 0;
  if (!Number.isInteger(input.soldDays) || input.soldDays < 0) {
    return "Dias vendidos (abono): informe 0 ou mais dias.";
  }
  if (existingSold + input.soldDays > VACATION_SOLD_DAYS_MAX) {
    return `Dias vendidos acima do limite: a lei permite vender no máximo 1/3 das férias, ou seja, ${VACATION_SOLD_DAYS_MAX} dias em 30 no período inteiro (não por parte). ` +
      `${existingSold ? `Este período já tem ${existingSold} dia(s) vendido(s); ` : ""}` +
      `você informou mais ${input.soldDays}. Reduza para ${Math.max(0, VACATION_SOLD_DAYS_MAX - existingSold)} ou menos.`;
  }
  if (input.partDays.length === 0) {
    return "Informe pelo menos uma parte de férias com os dias de gozo.";
  }
  if (input.partDays.some((d) => !Number.isInteger(d) || d < 1)) {
    return "Dias de gozo de cada parte: informe números inteiros de 1 dia ou mais.";
  }
  const summary = vacationPlanSummary(input);
  if (input.type === "complete") {
    if (existing.length > 0 || existingSold > 0) {
      return "Este período já tem parte(s) de férias registrada(s), então o saldo é parcial: use Férias fracionadas para programar o restante.";
    }
    if (input.partDays.length !== 1 || input.partDays[0] !== VACATION_TOTAL_DAYS - input.soldDays) {
      return `Férias completas são os ${VACATION_TOTAL_DAYS} dias do período: quem vende ${input.soldDays} dia(s) descansa ${VACATION_TOTAL_DAYS - input.soldDays}. Para descansar menos agora e o resto depois, use Férias fracionadas.`;
    }
    return null;
  }
  if (summary.partsCount > VACATION_FRACTION_MAX_PARTS) {
    return `Férias fracionadas são no máximo ${VACATION_FRACTION_MAX_PARTS} partes (CLT art. 134). Este período já teria ${summary.partsCount} parte(s); junte dias em menos partes.`;
  }
  const shortPart = input.partDays.find((d) => d < VACATION_FRACTION_OTHER_MIN_DAYS);
  if (shortPart !== undefined) {
    return `Parte de ${shortPart} dia(s) não pode: nas férias fracionadas, uma parte tem pelo menos ${VACATION_FRACTION_MAIN_MIN_DAYS} dias corridos e as demais pelo menos ${VACATION_FRACTION_OTHER_MIN_DAYS} dias cada (CLT art. 134).`;
  }
  if (summary.totalDays > VACATION_TOTAL_DAYS) {
    return `A conta passa de ${VACATION_TOTAL_DAYS} dias: gozo das partes (${summary.gozoDays}) + vendidos (${summary.soldDays}) = ${summary.totalDays}, ou seja, ${summary.totalDays - VACATION_TOTAL_DAYS} dia(s) a mais. Reduza as partes ou os dias vendidos para liberar o registro.`;
  }
  const allParts = [...existing, ...input.partDays];
  if (!summary.hasMainPart) {
    const biggest = Math.max(...allParts);
    return `Nenhuma parte tem ${VACATION_FRACTION_MAIN_MIN_DAYS} dias de gozo: nas férias fracionadas, uma das partes precisa ter pelo menos ${VACATION_FRACTION_MAIN_MIN_DAYS} dias corridos e as demais pelo menos ${VACATION_FRACTION_OTHER_MIN_DAYS} (CLT art. 134). ` +
      `Aumente uma das partes para ${VACATION_FRACTION_MAIN_MIN_DAYS} dias ou mais (a maior tem ${biggest}, faltam ${VACATION_FRACTION_MAIN_MIN_DAYS - biggest}).`;
  }
  return null;
}

/**
 * Férias são programadas para frente: nenhuma parte pode começar
 * antes de hoje. Registrar início no passado simularia um gozo que
 * não aconteceu (ex.: "dar" as férias retroativas quando o prazo do
 * concessivo está vencendo). Vale para completas, para cada parte
 * das fracionadas, pré-programação, aprovação e pedido do
 * funcionário. Hoje e amanhã são aceitos. `today` é injetável para
 * teste; no uso normal é a data local do aparelho.
 */
export function vacationStartDateError(
  startDates: Array<string | null | undefined>,
  today: string = toISODate(new Date()),
): string | null {
  const past = startDates
    .map((d) => d?.slice(0, 10))
    .filter((d): d is string => Boolean(d) && d! < today);
  if (past.length === 0) return null;
  const list = [...new Set(past)].map((d) => formatDateBR(d)).join(", ");
  return `Data de início no passado (${list}): férias são programadas para frente, ` +
    `não dá para registrar para trás. Escolha hoje (${formatDateBR(today)}) ou uma data depois de hoje.`;
}

/**
 * Início das férias e feriado/descanso semanal (CLT art. 134 §3º):
 * é proibido começar as férias nos 2 dias que antecedem feriado ou
 * dia de repouso semanal remunerado. Ou seja, se feriado/descanso
 * cai em X, começar em X-1 ou X-2 é proibido. Feriados: nacionais
 * calculados + municipais/regionais cadastrados pela empresa
 * (company_holidays, mesma fonte da folha). Descanso semanal: vem
 * da escala do funcionário (schedule_entries, folga F/DO) —
 * `restDates` com as datas de folga da escala no período; sem
 * escala no período (`restDates` null), o descanso padrão é o
 * domingo e o aviso diz isso.
 */
export interface VacationStartRuleOptions {
  /** Feriados municipais/regionais cadastrados (ISO). */
  municipalHolidays?: Set<string>;
  /**
   * Datas de folga/descanso da escala do funcionário (ISO) cobrindo
   * o período consultado, ou null quando não há escala no período
   * (aí vale o domingo como descanso padrão).
   */
  restDates?: Set<string> | null;
}

interface VacationStartBlock {
  startDate: string;
  /** Data do feriado/descanso que bloqueia. */
  blockedByDate: string;
  reason: string;
  suggestedDate: string;
}

function vacationStartBlockFor(
  startISO: string, options: VacationStartRuleOptions,
): Omit<VacationStartBlock, "suggestedDate"> | null {
  const municipal = options.municipalHolidays ?? new Set<string>();
  const start = parseISODate(startISO);
  // Os 2 dias que antecedem o feriado/descanso.
  for (let offset = 1; offset <= 2; offset += 1) {
    const day = addDays(start, offset);
    const iso = toISODate(day);
    const nationalName = nationalHolidays(day.getFullYear()).get(iso);
    if (nationalName || municipal.has(iso)) {
      const name = nationalName ?? "feriado municipal/regional cadastrado";
      return {
        startDate: startISO,
        blockedByDate: iso,
        reason: `${formatDateBR(startISO)} é ${offset === 1 ? "véspera" : "antevéspera"} ` +
          `de feriado (${name} em ${formatDateBR(iso)})`,
      };
    }
    const isRest = options.restDates
      ? options.restDates.has(iso)
      : day.getDay() === 0;
    if (isRest) {
      const source = options.restDates
        ? "descanso semanal da escala"
        : "descanso semanal (domingo, sem escala cadastrada no período)";
      return {
        startDate: startISO,
        blockedByDate: iso,
        reason: `${formatDateBR(startISO)} é ${offset === 1 ? "véspera" : "antevéspera"} ` +
          `do ${source} (${formatDateBR(iso)})`,
      };
    }
  }
  return null;
}

/**
 * Próxima data de início permitida a partir da data bloqueada.
 * A sugestão também pula o próprio feriado/descanso: começar nele
 * desperdiçaria um dia que já era do funcionário.
 */
export function nextAllowedVacationStart(
  startISO: string, options: VacationStartRuleOptions = {},
): string {
  const municipal = options.municipalHolidays ?? new Set<string>();
  let candidate = parseISODate(startISO);
  for (let i = 0; i < 62; i += 1) {
    const iso = toISODate(candidate);
    const isHolidayOrRest =
      nationalHolidays(candidate.getFullYear()).has(iso) ||
      municipal.has(iso) ||
      (options.restDates ? options.restDates.has(iso) : candidate.getDay() === 0);
    if (!isHolidayOrRest && !vacationStartBlockFor(iso, options)) return iso;
    candidate = addDays(candidate, 1);
  }
  return toISODate(candidate);
}

/**
 * Trava do art. 134 §3º para uma ou mais datas de início (completas
 * ou cada parte das fracionadas). Retorna a mensagem com a data
 * proibida, o motivo e a próxima data permitida, ou null.
 */
export function vacationStartRuleError(
  startDates: Array<string | null | undefined>,
  options: VacationStartRuleOptions = {},
): string | null {
  const blocks: VacationStartBlock[] = [];
  for (const raw of startDates) {
    const startISO = raw?.slice(0, 10);
    if (!startISO) continue;
    const block = vacationStartBlockFor(startISO, options);
    if (block && !blocks.some((b) => b.startDate === startISO)) {
      blocks.push({
        ...block,
        suggestedDate: nextAllowedVacationStart(
          toISODate(addDays(parseISODate(startISO), 1)), options,
        ),
      });
    }
  }
  if (blocks.length === 0) return null;
  const details = blocks.map((b) =>
    `não pode começar em ${formatDateBR(b.startDate)}: ${b.reason}. ` +
    `Próxima data permitida: ${formatDateBR(b.suggestedDate)}`,
  ).join("; ");
  return `Início de férias proibido (CLT art. 134): as férias não podem começar ` +
    `nos 2 dias que antecedem feriado ou descanso semanal — ${details}.`;
}

/**
 * Aviso de férias com pelo menos 30 dias de antecedência
 * (CLT art. 135): alerta informativo, NÃO trava o registro, porque
 * na prática empresa e funcionário combinam o início. Retorna o
 * texto do alerta ou null quando falta 30 dias ou mais.
 */
export function vacationNoticeWarning(
  startDates: Array<string | null | undefined>,
  today: string = toISODate(new Date()),
): string | null {
  const soon = startDates
    .map((d) => d?.slice(0, 10))
    .filter((d): d is string => Boolean(d) && d! >= today)
    .map((d) => ({
      date: d,
      days: Math.round(
        (parseISODate(d).getTime() - parseISODate(today).getTime()) / 86400000,
      ),
    }))
    .filter((s) => s.days < 30)
    .sort((a, b) => a.days - b.days)[0];
  if (!soon) return null;
  return `Alerta (não trava o registro): o início em ${formatDateBR(soon.date)} ` +
    `está a ${soon.days} dia(s); a lei pede aviso de férias com pelo menos ` +
    `30 dias de antecedência (CLT art. 135). Se foi combinado com o ` +
    `funcionário, pode registrar assim mesmo.`;
}

/**
 * Fim do gozo e retorno pelo calendário real (dias corridos):
 * meses de 31 dias, fevereiro com 28 (29 em ano bissexto) e virada
 * de mês/ano entram na conta via Date. Ex.: início 20/01 com 14
 * dias termina 02/02 e retorna 03/02; início 20/02/2028 (bissexto)
 * com 14 dias termina 04/03 e retorna 05/03.
 */
export function vacationEndDate(startDate: string, days: number): string {
  return toISODate(addDays(parseISODate(startDate), days - 1));
}

/** Data de retorno ao trabalho: dia seguinte ao fim do gozo. */
export function vacationReturnDate(startDate: string, days: number): string {
  return toISODate(addDays(parseISODate(startDate), days));
}

// ------------------------------------------------------------------ IRRF
export interface IrrfBracket {
  competence_year: number;
  bracket_order: number;
  salary_from: number;
  salary_to: number | null;
  rate: number;
  deduction: number;
}

export interface IrrfSettings {
  competence_year: number;
  dependent_deduction: number;
  simplified_deduction: number;
  reducer_exempt_up_to: number;
  reducer_up_to: number;
  reducer_base: number;
  reducer_factor: number;
}

export interface IrrfResult {
  amount: number;
  base: number;
  rate: number;
  deductionUsed: number;
  simplifiedUsed: boolean;
  reducer: number;
  competenceYear: number;
}

export function currentIrrfBrackets(
  brackets: IrrfBracket[],
  year: number,
): IrrfBracket[] {
  const years = brackets
    .map((b) => b.competence_year)
    .filter((y) => y <= year)
    .sort((a, b) => b - a);
  if (years.length === 0) return [];
  return brackets
    .filter((b) => b.competence_year === years[0])
    .sort((a, b) => a.bracket_order - b.bracket_order);
}

export function currentIrrfSettings(
  settings: IrrfSettings[],
  year: number,
): IrrfSettings | null {
  const eligible = settings
    .filter((s) => s.competence_year <= year)
    .sort((a, b) => b.competence_year - a.competence_year);
  return eligible[0] ?? null;
}

/**
 * IRRF mensal: base = rendimento tributável − maior dedução entre
 * (INSS + dependentes) e o desconto simplificado; tabela progressiva
 * (base × alíquota − parcela a deduzir); depois o redutor da Lei
 * 15.270/2025 sobre o rendimento tributável (até R$ 5.000 zera;
 * até R$ 7.350 reduz 978,62 − 0,133145 × rendimento), limitado ao
 * imposto calculado.
 */
export function irrfProgressive(input: {
  taxableIncome: number;
  inssAmount: number;
  dependents: number;
  brackets: IrrfBracket[];
  settings: IrrfSettings | null;
}): IrrfResult | null {
  const { brackets, settings } = input;
  if (brackets.length === 0 || !settings) return null;
  const legalDeduction =
    input.inssAmount + Math.max(0, input.dependents) * settings.dependent_deduction;
  const simplifiedUsed = settings.simplified_deduction > legalDeduction;
  const deductionUsed = simplifiedUsed ? settings.simplified_deduction : legalDeduction;
  const base = Math.max(0, roundMoney(input.taxableIncome - deductionUsed));
  const bracket =
    brackets.find((b) => b.salary_to === null || base <= b.salary_to) ??
    brackets[brackets.length - 1];
  let tax = Math.max(0, roundMoney(base * (bracket.rate / 100) - bracket.deduction));
  let reducer = 0;
  if (input.taxableIncome <= settings.reducer_exempt_up_to) {
    reducer = tax;
  } else if (input.taxableIncome <= settings.reducer_up_to) {
    reducer = Math.min(
      tax,
      Math.max(0, roundMoney(settings.reducer_base - settings.reducer_factor * input.taxableIncome)),
    );
  }
  tax = roundMoney(tax - reducer);
  return {
    amount: tax,
    base,
    rate: bracket.rate,
    deductionUsed: roundMoney(deductionUsed),
    simplifiedUsed,
    reducer: roundMoney(reducer),
    competenceYear: settings.competence_year,
  };
}

// ------------------------------------------------------------- proporcional
/** Dias trabalhados na competência (admissão/desligamento), base 30. */
export function workedDaysInCompetence(input: {
  competenceYear: number;
  competenceMonth: number;
  admissionDate: string | null;
  terminationDate: string | null;
}): number {
  const start = new Date(input.competenceYear, input.competenceMonth - 1, 1);
  const end = new Date(input.competenceYear, input.competenceMonth, 0);
  let from = start;
  let to = end;
  if (input.admissionDate) {
    const adm = parseISODate(input.admissionDate);
    if (adm > end) return 0;
    if (adm > from) from = adm;
  }
  if (input.terminationDate) {
    const term = parseISODate(input.terminationDate);
    if (term < start) return 0;
    if (term < to) to = term;
  }
  const days = Math.floor((to.getTime() - from.getTime()) / 86400000) + 1;
  return Math.min(30, Math.max(0, days));
}

export function proportional(amount: number, days: number): number {
  if (days >= 30) return roundMoney(amount);
  return roundMoney((amount / 30) * days);
}

// ------------------------------------------------------------------ férias
/** Período aquisitivo vigente e dias de direito pelo tempo de casa. */
export function vacationEntitlement(input: {
  admissionDate: string;
  referenceDate: Date;
  unjustifiedAbsenceDays?: number;
}): { acquisitionStart: string; acquisitionEnd: string; entitledDays: number; completedPeriods: number } {
  const adm = parseISODate(input.admissionDate);
  let periods = 0;
  let start = new Date(adm);
  for (;;) {
    const next = new Date(start);
    next.setFullYear(next.getFullYear() + 1);
    if (next <= input.referenceDate) {
      periods += 1;
      start = next;
    } else break;
  }
  const acquisitionStart = periods > 0 ? addDays(start, -365) : adm;
  // Período aquisitivo completo mais recente (ou o em curso).
  const baseStart = periods > 0 ? new Date(adm) : adm;
  if (periods > 0) baseStart.setFullYear(baseStart.getFullYear() + periods - 1);
  const baseEnd = addDays(new Date(baseStart.getFullYear() + 1, baseStart.getMonth(), baseStart.getDate()), -1);
  const absences = input.unjustifiedAbsenceDays ?? 0;
  const entitledDays =
    absences <= 5 ? 30 : absences <= 14 ? 24 : absences <= 23 ? 18 : absences <= 32 ? 12 : 0;
  return {
    acquisitionStart: toISODate(periods > 0 ? baseStart : acquisitionStart),
    acquisitionEnd: toISODate(baseEnd),
    entitledDays,
    completedPeriods: periods,
  };
}

export function vacationAmounts(input: {
  monthlyGross: number;
  days: number;
  soldDays: number;
}): { vacationPay: number; third: number; soldPay: number; soldThird: number; total: number } {
  const vacationPay = roundMoney((input.monthlyGross / 30) * input.days);
  const third = roundMoney(vacationPay / 3);
  const soldPay = roundMoney((input.monthlyGross / 30) * input.soldDays);
  const soldThird = roundMoney(soldPay / 3);
  return {
    vacationPay,
    third,
    soldPay,
    soldThird,
    total: roundMoney(vacationPay + third + soldPay + soldThird),
  };
}

/** Regra interna da empresa para liberar férias (2281). */
export interface VacationReleaseRule {
  releaseMonths: number;
  releaseDays: number;
  alertMonths: number;
}

/**
 * Data em que a empresa libera as férias do período aquisitivo
 * `periodIndex` (0 = primeiro ano): admissão + 12 meses por período
 * anterior + regra da empresa (meses e dias). Ex.: admissão
 * 05/11/2026, regra de 14 meses -> 05/01/2028; regra de 12 meses e
 * 15 dias -> 20/11/2027.
 */
export function vacationReleaseDate(
  admissionDate: string,
  rule: Pick<VacationReleaseRule, "releaseMonths" | "releaseDays">,
  periodIndex = 0,
): string {
  const adm = parseISODate(admissionDate);
  return toISODate(addDays(
    addMonthsClamped(adm, periodIndex * 12 + rule.releaseMonths),
    rule.releaseDays,
  ));
}

/** Início do alerta de férias próximas: liberação menos a antecedência. */
export function vacationAlertStartDate(
  admissionDate: string,
  rule: VacationReleaseRule,
  periodIndex = 0,
): string {
  return toISODate(addMonthsClamped(
    parseISODate(vacationReleaseDate(admissionDate, rule, periodIndex)),
    -rule.alertMonths,
  ));
}

/**
 * Fim do período concessivo legal do período `periodIndex`:
 * admissão + 24 meses (12 aquisitivos + 12 concessivos). Conceder
 * depois disso gera pagamento em dobro (CLT art. 137).
 */
export function vacationConcessiveEndDate(
  admissionDate: string,
  periodIndex = 0,
): string {
  return toISODate(addMonthsClamped(
    parseISODate(admissionDate), periodIndex * 12 + 24,
  ));
}

/** Índice do período aquisitivo (0 = primeiro ano) pelo seu início. */
export function vacationPeriodIndex(
  admissionDate: string,
  acquisitionStart: string,
): number {
  const adm = parseISODate(admissionDate);
  const start = parseISODate(acquisitionStart);
  const months = (start.getFullYear() - adm.getFullYear()) * 12 +
    (start.getMonth() - adm.getMonth());
  return Math.max(0, Math.round(months / 12));
}

/**
 * Estouro do período concessivo: todo o gozo precisa caber dentro
 * dos 12 meses concessivos; os dias de gozo depois do fim são pagos
 * em dobro (CLT art. 137). Não basta começar antes do prazo.
 */
export function vacationConcessiveOverflow(input: {
  admissionDate: string;
  acquisitionStart: string;
  endDate: string;
}): { concessiveEndDate: string; overflowDays: number } {
  const concessiveEndDate = vacationConcessiveEndDate(
    input.admissionDate,
    vacationPeriodIndex(input.admissionDate, input.acquisitionStart),
  );
  const overflowDays = Math.max(0, Math.round(
    (parseISODate(input.endDate).getTime() -
      parseISODate(concessiveEndDate).getTime()) / 86400000,
  ));
  return { concessiveEndDate, overflowDays };
}

export interface VacationAlertInfo {
  periodIndex: number;
  acquisitionStart: string;
  releaseDate: string;
  alertStartDate: string;
  concessiveEndDate: string;
  /** Dias ainda não gozados/vendidos do período (direito de 30). */
  remainingDays: number;
  /** Dias até a liberação; negativo = já liberado. */
  daysUntilRelease: number;
  /** true quando hoje já passou do fim do concessivo (risco de dobro). */
  overdueDoubleRisk: boolean;
}

/**
 * Próximo período de férias ainda não totalmente gozado e se ele já
 * entrou na janela de alerta da empresa. `takenDays` conta só férias
 * efetivadas (programadas/pagas/gozadas), nunca pré-programações.
 */
export function vacationAlertInfo(input: {
  admissionDate: string;
  rule: VacationReleaseRule;
  takenDays: number;
  referenceDate: Date;
}): VacationAlertInfo {
  const periodIndex = Math.floor(Math.max(0, input.takenDays) / 30);
  const releaseDate = vacationReleaseDate(input.admissionDate, input.rule, periodIndex);
  const concessiveEndDate = vacationConcessiveEndDate(input.admissionDate, periodIndex);
  const today = new Date(
    input.referenceDate.getFullYear(),
    input.referenceDate.getMonth(),
    input.referenceDate.getDate(),
  );
  return {
    periodIndex,
    acquisitionStart: toISODate(addMonthsClamped(
      parseISODate(input.admissionDate), periodIndex * 12,
    )),
    releaseDate,
    alertStartDate: vacationAlertStartDate(input.admissionDate, input.rule, periodIndex),
    concessiveEndDate,
    remainingDays: (periodIndex + 1) * 30 - Math.max(0, input.takenDays),
    daysUntilRelease: Math.floor(
      (parseISODate(releaseDate).getTime() - today.getTime()) / 86400000,
    ),
    overdueDoubleRisk: today > parseISODate(concessiveEndDate),
  };
}

// ------------------------------------------------------------ décimo terceiro
/** Meses do ano com 15+ dias trabalhados (contam para o 13º). */
export function thirteenthMonths(input: {
  year: number;
  admissionDate: string | null;
  terminationDate: string | null;
}): number {
  let months = 0;
  for (let month = 1; month <= 12; month += 1) {
    const days = workedDaysInCompetence({
      competenceYear: input.year,
      competenceMonth: month,
      admissionDate: input.admissionDate,
      terminationDate: input.terminationDate,
    });
    // workedDaysInCompetence limita a 30; mês cheio = 30 aqui.
    const start = new Date(input.year, month - 1, 1);
    const end = new Date(input.year, month, 0);
    let from = start;
    let to = end;
    if (input.admissionDate) {
      const adm = parseISODate(input.admissionDate);
      if (adm > from) from = adm;
    }
    if (input.terminationDate) {
      const term = parseISODate(input.terminationDate);
      if (term < to) to = term;
    }
    const realDays =
      to < from ? 0 : Math.floor((to.getTime() - from.getTime()) / 86400000) + 1;
    if (realDays >= 15 || days >= 15) months += 1;
  }
  return months;
}

export function thirteenthAmount(monthlyGross: number, months: number): number {
  // Sem teto de 12: na rescisão a projeção do aviso indenizado pode
  // cruzar o ano e gerar 12 avos do ano da saída + avos do ano seguinte.
  return roundMoney((monthlyGross / 12) * Math.max(0, months));
}

// ---------------------------------------------------------------- rescisão
export type TerminationType =
  | "resignation"
  | "dismissal_without_cause"
  | "dismissal_with_cause"
  | "mutual_agreement"
  | "contract_end";

export type NoticeType = "worked" | "indemnified" | "waived" | "none";

/**
 * Aviso prévio proporcional (Lei 12.506/2011): 30 dias + 3 por ano
 * completo, teto de 90. É direito do empregado na dispensa sem justa
 * causa e base do acordo do art. 484-A — não vale para pedido de
 * demissão (30 dias fixos), justa causa nem fim de contrato (sem
 * aviso por padrão).
 */
export function proportionalNoticeDays(
  admissionDate: string | null,
  lastWorkDate: string,
): number {
  if (!admissionDate) return 30;
  const adm = parseISODate(admissionDate);
  const end = parseISODate(lastWorkDate);
  let years = end.getFullYear() - adm.getFullYear();
  const anniversary = new Date(end.getFullYear(), adm.getMonth(), adm.getDate());
  if (end < anniversary) years -= 1;
  return Math.min(90, 30 + Math.max(0, years) * 3);
}

/** Dias de aviso pelo padrão legal de cada tipo de desligamento. */
export function defaultNoticeDays(
  admissionDate: string | null,
  lastWorkDate: string,
  terminationType?: string,
): number {
  switch (terminationType) {
    case "resignation":
      return 30; // pedido de demissão: 30 dias fixos, sem proporcional
    case "dismissal_with_cause":
    case "contract_end":
      return 0; // justa causa e fim de contrato: sem aviso por padrão
    case "dismissal_without_cause":
    case "mutual_agreement":
    default:
      // Sem tipo informado mantém o comportamento antigo (proporcional).
      return proportionalNoticeDays(admissionDate, lastWorkDate);
  }
}

/**
 * Compatibilidade: sem o tipo de desligamento devolve o proporcional;
 * com o tipo, devolve o padrão legal daquele tipo.
 */
export function noticeDaysFor(
  admissionDate: string | null,
  lastWorkDate: string,
  terminationType?: string,
): number {
  return defaultNoticeDays(admissionDate, lastWorkDate, terminationType);
}

export interface NormalizedNotice {
  noticeType: NoticeType;
  noticeDays: number;
  /** Padrão legal do tipo de desligamento (para mostrar na tela). */
  defaultDays: number;
  /** true quando o RH informou os dias manualmente (ex.: convenção). */
  manual: boolean;
}

/**
 * Normaliza tipo/dias do aviso ao registrar o desligamento.
 * Sem dias manuais vale o padrão legal do tipo (justa causa e fim de
 * contrato viram "sem aviso", 0 dias). Dias informados manualmente
 * são respeitados — convenção coletiva pode prever outra regra —,
 * inclusive nesses tipos; 0 dias manuais também vira "sem aviso".
 */
export function normalizeNotice(input: {
  terminationType: string;
  noticeType: string;
  manualDays?: number | null;
  admissionDate: string | null;
  lastWorkDate: string;
}): NormalizedNotice {
  const defaultDays = defaultNoticeDays(
    input.admissionDate,
    input.lastWorkDate,
    input.terminationType,
  );
  const manual =
    input.manualDays !== null &&
    input.manualDays !== undefined &&
    Number.isFinite(input.manualDays);
  const noticeDays = manual
    ? Math.max(0, Math.round(input.manualDays as number))
    : defaultDays;
  let noticeType = (["worked", "indemnified", "waived", "none"].includes(
    input.noticeType,
  )
    ? input.noticeType
    : "worked") as NoticeType;
  if (noticeDays === 0) noticeType = "none";
  else if (noticeType === "none") {
    // Dias informados com "sem aviso" selecionado: o RH quis registrar
    // um aviso (ex.: convenção); trata como indenizado para não sumir
    // do cálculo. Sem dias manuais isso não acontece (padrão 0 acima).
    noticeType = "indemnified";
  }
  return { noticeType, noticeDays, defaultDays, manual };
}

/**
 * Dias de aviso que podem ser exigidos trabalhados. Na dispensa sem
 * justa causa só 30: a proporcionalidade é direito do empregado e o
 * excedente é indenizado (jurisprudência do TST), não trabalhado.
 */
export function workedNoticeDays(
  terminationType: string,
  noticeType: string,
  noticeDays: number,
): number {
  if (noticeType !== "worked") return 0;
  const days = Math.max(0, noticeDays || 0);
  return terminationType === "dismissal_without_cause"
    ? Math.min(days, 30)
    : days;
}

export interface IndemnifiedNotice {
  /** Dias de aviso a que se refere o pagamento. */
  days: number;
  /** 1 = integral; 0,5 = metade no acordo do art. 484-A. */
  factor: number;
  /** Dias efetivamente pagos (days × factor; pode ser fracionário). */
  paidDays: number;
  /**
   * Dias projetados como tempo de serviço a partir do último dia
   * trabalhado, para férias e 13º proporcionais (CLT art. 487, §1º).
   */
  projectionDays: number;
  /** true quando é o excedente de aviso trabalhado acima de 30 dias. */
  excess: boolean;
}

/**
 * Parcela indenizada do aviso, quando existe:
 * - aviso indenizado: integral na dispensa sem justa causa, metade no
 *   acordo (art. 484-A, I, "a"); em outros tipos só aparece se o RH
 *   registrou dias manualmente (convenção), e aí é integral;
 * - aviso trabalhado na dispensa sem justa causa acima de 30 dias: o
 *   excedente é indenizado integralmente.
 * O aviso indenizado não entra na base de INSS nem de IRRF (natureza
 * indenizatória), mas o FGTS de 8% incide sobre ele (Súmula 305/TST).
 *
 * Projeção no acordo: a lei manda pagar metade, mas não diz se projeta
 * metade ou o período integral — há divergência. Adotamos projetar os
 * dias correspondentes à metade paga (leitura comum/conservadora),
 * arredondados para o dia inteiro mais próximo quando ímpares. Se a
 * convenção ou o contador da empresa usar a projeção integral, os avos
 * de férias/13º podem ganhar um avo a mais nesse caso.
 */
export function indemnifiedNotice(
  terminationType: string,
  noticeType: string,
  noticeDays: number,
): IndemnifiedNotice | null {
  const days = Math.max(0, noticeDays || 0);
  if (days === 0) return null;
  if (noticeType === "indemnified") {
    const factor = terminationType === "mutual_agreement" ? 0.5 : 1;
    const paidDays = days * factor;
    return {
      days,
      factor,
      paidDays,
      projectionDays: Math.round(paidDays),
      excess: false,
    };
  }
  if (noticeType === "worked" && terminationType === "dismissal_without_cause") {
    const excessDays = days - 30;
    if (excessDays <= 0) return null;
    return {
      days: excessDays,
      factor: 1,
      paidDays: excessDays,
      // Só o excedente indenizado projeta, a partir do último dia
      // efetivamente trabalhado (os 30 trabalhados já estão no saldo).
      projectionDays: excessDays,
      excess: true,
    };
  }
  return null;
}

/** Data projetada de fim de contrato (tempo de serviço) pelo aviso. */
export function projectedTerminationDate(
  lastWorkDate: string,
  terminationType: string,
  noticeType: string,
  noticeDays: number,
): string {
  const indemnified = indemnifiedNotice(terminationType, noticeType, noticeDays);
  if (!indemnified || indemnified.projectionDays === 0) return lastWorkDate;
  return toISODate(
    addDays(parseISODate(lastWorkDate), indemnified.projectionDays),
  );
}

/**
 * Prazo de pagamento da rescisão: 10 dias corridos do último dia
 * efetivamente trabalhado (CLT art. 477, §6º), sem somar a projeção
 * do aviso indenizado. É a leitura segura para não atrasar (tese
 * recente do TRT-12 nesse sentido); projetar o aviso para férias/13º
 * não empurra o prazo de pagar. Os parâmetros de aviso ficam na
 * assinatura só por compatibilidade com as chamadas existentes.
 */
export function terminationDeadline(
  lastWorkDate: string,
  _noticeType?: string,
  _noticeDays?: number,
): string {
  return toISODate(addDays(parseISODate(lastWorkDate), 10));
}

/** Soma meses mantendo o dia âncora (31/01 + 1 mês = 28/02). */
export function addMonthsClamped(date: Date, months: number): Date {
  const target = new Date(date.getFullYear(), date.getMonth() + months, 1);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(date.getDate(), lastDay));
  return target;
}

/**
 * Avos de férias proporcionais no período aquisitivo em curso até a
 * data de referência (já projetada pelo aviso indenizado, quando
 * houver): mês completo conta 1 avo e fração de 15 dias ou mais
 * também conta 1 avo. Se a referência cruza o aniversário do
 * contrato, o período se completa (vira férias vencidas) e os avos
 * passam a ser os do período novo.
 */
export function proportionalVacationMonths(
  admissionDate: string,
  referenceDate: string,
): number {
  const adm = parseISODate(admissionDate);
  const ref = parseISODate(referenceDate);
  if (ref < adm) return 0;
  let years = ref.getFullYear() - adm.getFullYear();
  if (addMonthsClamped(adm, years * 12) > ref) years -= 1;
  const periodStart = addMonthsClamped(adm, Math.max(0, years) * 12);
  let months = 0;
  for (let k = 0; k < 12; k += 1) {
    const monthStart = addMonthsClamped(periodStart, k);
    if (monthStart > ref) break;
    const elapsedDays =
      Math.floor((ref.getTime() - monthStart.getTime()) / 86400000) + 1;
    if (elapsedDays >= 15) months += 1;
    else break;
  }
  return Math.min(12, months);
}

export interface ThirteenthAvos {
  total: number;
  /** Avos por ano, do ano do último dia até o ano da projeção. */
  byYear: Array<{ year: number; months: number }>;
}

/**
 * Avos de 13º proporcional até a data projetada pelo aviso
 * indenizado. Se a projeção cruza o ano, entram os 12 avos do ano do
 * desligamento mais os avos do ano seguinte (fração de 15+ dias).
 */
export function thirteenthAvosForTermination(input: {
  admissionDate: string | null;
  lastWorkDate: string;
  projectedDate: string;
}): ThirteenthAvos {
  const startYear = parseISODate(input.lastWorkDate).getFullYear();
  const endYear = Math.max(
    startYear,
    parseISODate(input.projectedDate).getFullYear(),
  );
  const byYear: Array<{ year: number; months: number }> = [];
  for (let year = startYear; year <= endYear; year += 1) {
    const months = thirteenthMonths({
      year,
      admissionDate: input.admissionDate,
      terminationDate: input.projectedDate,
    });
    if (months > 0) byYear.push({ year, months });
  }
  return {
    total: byYear.reduce((sum, entry) => sum + entry.months, 0),
    byYear,
  };
}

// ------------------------------------------------- redução do aviso (488)
/**
 * Redução de jornada do aviso prévio trabalhado (CLT art. 488): só
 * vale quando a empresa dispensa sem justa causa e o aviso é
 * trabalhado — não vale em pedido de demissão, acordo, justa causa
 * nem fim de contrato. O empregado escolhe reduzir 2 horas por dia ou
 * faltar os últimos 7 dias corridos, sem prejuízo do salário. O RH
 * registra a escolha manual; quando nada é definido manualmente
 * ("auto"), o sistema aplica o padrão automático de 2 horas por dia
 * (sair 2h mais cedo), que mantém o funcionário na escala. "none" só
 * existe como escolha manual confirmada pelo RH.
 */
export type NoticeReductionChoice = "auto" | "two_hours" | "last_seven_days" | "none";
export type NoticeReductionApplied = "two_hours" | "last_seven_days" | "none";

export const NOTICE_REDUCTION_LABEL: Record<NoticeReductionApplied, string> = {
  two_hours: "2 horas por dia",
  last_seven_days: "últimos 7 dias corridos",
  none: "sem redução",
};

/**
 * Redução aplicada a partir da escolha; null fora do aviso trabalhado
 * da dispensa sem justa causa (quando o tipo de desligamento é
 * informado).
 */
export function resolveNoticeReduction(
  choice: string | null | undefined,
  noticeType: string,
  terminationType?: string,
): NoticeReductionApplied | null {
  if (noticeType !== "worked") return null;
  if (terminationType && terminationType !== "dismissal_without_cause") {
    return null;
  }
  if (choice === "two_hours" || choice === "last_seven_days" || choice === "none") {
    return choice;
  }
  return "two_hours"; // automática: padrão quando nada foi definido
}

/** Período do aviso trabalhado: notice_days corridos até o último dia. */
export function noticePeriod(
  lastWorkDate: string,
  noticeDays: number,
): { start: string; end: string } {
  const end = parseISODate(lastWorkDate);
  const days = Math.max(1, noticeDays || 1);
  return { start: toISODate(addDays(end, -(days - 1))), end: lastWorkDate };
}

/** Janela em que a redução vale dentro do período do aviso. */
export function noticeReductionWindow(
  applied: NoticeReductionApplied | null,
  lastWorkDate: string,
  noticeDays: number,
): { start: string; end: string } | null {
  if (!applied || applied === "none") return null;
  const period = noticePeriod(lastWorkDate, noticeDays);
  if (applied === "two_hours") return period;
  const lastSevenStart = toISODate(addDays(parseISODate(lastWorkDate), -6));
  return {
    start: lastSevenStart > period.start ? lastSevenStart : period.start,
    end: period.end,
  };
}

// ------------------------------------------------------- seguro-desemprego
/**
 * Seguro-desemprego informativo (Lei 7.998/1990, art. 4º, redação da
 * Lei 13.134/2015). Estimativa pelos dados do cadastro: quem libera é
 * o governo, que confere histórico de pedidos, outra renda e os
 * salários informados. Só dispensa sem justa causa (e rescisão
 * indireta, que não é um tipo do sistema) gera direito; acordo do
 * art. 484-A, pedido de demissão, justa causa e fim de contrato não.
 *
 * Carência por solicitação: 1ª vez, 12 meses trabalhados nos últimos
 * 18; 2ª vez, 9 nos últimos 12; 3ª em diante, 6 meses seguidos.
 * Parcelas pelo tempo trabalhado: 6-11 meses = 3 (só 2ª solicitação
 * em diante), 12-23 = 4, 24+ = 5. Na 1ª solicitação não há 3
 * parcelas, porque a carência já exige 12 meses.
 *
 * Valor: média dos 3 últimos salários, faixas reajustadas todo ano
 * pelo MTE. Tabela 2026 (vigência 11/01/2026, Portal FAT/MTE,
 * conferida em gov.br em 16/12/2026): até R$ 2.222,17 = 80% da
 * média; até R$ 3.703,99 = R$ 1.777,74 + 50% do excedente; acima,
 * teto de R$ 2.518,65; piso de um salário mínimo (R$ 1.621,00).
 * Ano sem tabela cadastrada usa a mais recente, com aviso na tela.
 */
export interface UnemploymentTable {
  year: number;
  firstBandLimit: number;
  firstBandBase: number;
  secondBandLimit: number;
  ceiling: number;
  minimumWage: number;
}

export const UNEMPLOYMENT_TABLES: UnemploymentTable[] = [
  {
    year: 2026,
    firstBandLimit: 2222.17,
    firstBandBase: 1777.74,
    secondBandLimit: 3703.99,
    ceiling: 2518.65,
    minimumWage: 1621.0,
  },
];

export function unemploymentTableFor(year: number): UnemploymentTable {
  const sorted = [...UNEMPLOYMENT_TABLES].sort((a, b) => a.year - b.year);
  let chosen = sorted[0];
  for (const table of sorted) if (table.year <= year) chosen = table;
  return chosen;
}

/** Valor estimado de cada parcela pela média dos últimos salários. */
export function unemploymentInstallment(
  averageSalary: number,
  year: number,
): number {
  const table = unemploymentTableFor(year);
  let value: number;
  if (averageSalary <= table.firstBandLimit) {
    value = averageSalary * 0.8;
  } else if (averageSalary <= table.secondBandLimit) {
    value = table.firstBandBase + (averageSalary - table.firstBandLimit) * 0.5;
  } else {
    value = table.ceiling;
  }
  return roundMoney(Math.min(table.ceiling, Math.max(table.minimumWage, value)));
}

/** Meses completos entre admissão e último dia trabalhado. */
export function fullMonthsBetween(startISO: string, endISO: string): number {
  const start = parseISODate(startISO);
  const end = parseISODate(endISO);
  let months =
    (end.getFullYear() - start.getFullYear()) * 12 +
    (end.getMonth() - start.getMonth());
  if (end.getDate() < start.getDate()) months -= 1;
  return Math.max(0, months);
}

export interface UnemploymentEstimate {
  eligible: boolean;
  /** Motivo em português, para tela e termo de rescisão. */
  reason: string;
  /** Solicitação atual: 1 = primeira vez. */
  requestNumber: number;
  workedMonths: number;
  requiredMonths: number;
  installments: number;
  /** Valor estimado por parcela, se houver média salarial. */
  installmentValue: number | null;
  tableYear: number;
  /** Janela legal do pedido: 7º ao 120º dia após a dispensa. */
  requestWindow: { start: string; end: string } | null;
}

export function unemploymentEstimate(input: {
  terminationType: string;
  admissionDate: string | null;
  lastWorkDate: string;
  /** Quantas vezes já pediu antes (informado pelo RH; padrão 0). */
  previousRequests?: number | null;
  /** Média dos últimos salários disponíveis no sistema. */
  averageSalary?: number | null;
}): UnemploymentEstimate {
  const previous = Math.max(0, Math.floor(input.previousRequests ?? 0));
  const requestNumber = previous + 1;
  const requiredMonths = requestNumber === 1 ? 12 : requestNumber === 2 ? 9 : 6;
  const workedMonths = input.admissionDate
    ? fullMonthsBetween(input.admissionDate, input.lastWorkDate)
    : 0;
  const year = parseISODate(input.lastWorkDate).getFullYear();
  const table = unemploymentTableFor(year);
  const base: UnemploymentEstimate = {
    eligible: false,
    reason: "",
    requestNumber,
    workedMonths,
    requiredMonths,
    installments: 0,
    installmentValue: null,
    tableYear: table.year,
    requestWindow: null,
  };
  if (input.terminationType !== "dismissal_without_cause") {
    const label =
      input.terminationType === "mutual_agreement"
        ? "acordo entre as partes (art. 484-A) não dá direito ao seguro-desemprego"
        : input.terminationType === "resignation"
          ? "pedido de demissão não dá direito ao seguro-desemprego"
          : input.terminationType === "dismissal_with_cause"
            ? "dispensa com justa causa não dá direito ao seguro-desemprego"
            : "este tipo de desligamento não dá direito ao seguro-desemprego";
    return { ...base, reason: label };
  }
  if (!input.admissionDate) {
    return {
      ...base,
      reason: "sem data de admissão não dá para estimar a carência",
    };
  }
  if (workedMonths < requiredMonths) {
    return {
      ...base,
      reason:
        `carência não cumprida: ${workedMonths} mês(es) trabalhados, ` +
        `a ${requestNumber}ª solicitação exige ${requiredMonths}`,
    };
  }
  const installments = workedMonths >= 24 ? 5 : workedMonths >= 12 ? 4 : 3;
  const last = parseISODate(input.lastWorkDate);
  return {
    ...base,
    eligible: true,
    reason:
      `direito estimado: ${installments} parcela(s) ` +
      `(${workedMonths} meses trabalhados, ${requestNumber}ª solicitação)`,
    installments,
    installmentValue:
      input.averageSalary && input.averageSalary > 0
        ? unemploymentInstallment(input.averageSalary, year)
        : null,
    requestWindow: {
      start: toISODate(addDays(last, 7)),
      end: toISODate(addDays(last, 120)),
    },
  };
}
