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
  return roundMoney((monthlyGross / 12) * Math.min(12, Math.max(0, months)));
}

// ---------------------------------------------------------------- rescisão
/** Aviso prévio proporcional: 30 dias + 3 por ano completo, teto 90. */
export function noticeDaysFor(admissionDate: string | null, lastWorkDate: string): number {
  if (!admissionDate) return 30;
  const adm = parseISODate(admissionDate);
  const end = parseISODate(lastWorkDate);
  let years = end.getFullYear() - adm.getFullYear();
  const anniversary = new Date(end.getFullYear(), adm.getMonth(), adm.getDate());
  if (end < anniversary) years -= 1;
  return Math.min(90, 30 + Math.max(0, years) * 3);
}

/** Prazo legal da rescisão: até 10 dias corridos do término do contrato. */
export function terminationDeadline(lastWorkDate: string, noticeType: string, noticeDays: number): string {
  const end = parseISODate(lastWorkDate);
  const contractEnd =
    noticeType === "indemnified" ? addDays(end, noticeDays) : end;
  return toISODate(addDays(contractEnd, 10));
}

// ------------------------------------------------- redução do aviso (488)
/**
 * Redução de jornada do aviso prévio trabalhado (CLT art. 488): o
 * empregado escolhe reduzir 2 horas por dia ou faltar os últimos 7 dias
 * corridos, sem prejuízo do salário. O RH registra a escolha manual;
 * quando nada é definido manualmente ("auto"), o sistema aplica o
 * padrão automático de 2 horas por dia (sair 2h mais cedo), que mantém
 * o funcionário na escala. "none" só existe como escolha manual
 * confirmada pelo RH.
 */
export type NoticeReductionChoice = "auto" | "two_hours" | "last_seven_days" | "none";
export type NoticeReductionApplied = "two_hours" | "last_seven_days" | "none";

export const NOTICE_REDUCTION_LABEL: Record<NoticeReductionApplied, string> = {
  two_hours: "2 horas por dia",
  last_seven_days: "últimos 7 dias corridos",
  none: "sem redução",
};

/** Redução aplicada a partir da escolha; null fora do aviso trabalhado. */
export function resolveNoticeReduction(
  choice: string | null | undefined,
  noticeType: string,
): NoticeReductionApplied | null {
  if (noticeType !== "worked") return null;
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
