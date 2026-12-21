/**
 * Licença/salário-paternidade (Lei 15.371/2026, desenho aprovado por
 * Luis em 21/12/2026). Módulo puro: duração, trechos por motivo
 * eSocial (Tabela 18, códigos 46–52), sobreposição com a competência
 * e período de estabilidade. O 53 é maternidade e fica fora.
 */

export type PaternityEventType =
  | "birth"
  | "adoption"
  | "guardianship"
  | "surviving_parent"
  | "maternity_equivalence";

export const PATERNITY_EVENT_LABEL: Record<PaternityEventType, string> = {
  birth: "Nascimento",
  adoption: "Adoção",
  guardianship: "Guarda judicial",
  surviving_parent: "Responsável parental sobrevivente",
  maternity_equivalence: "Equiparação à licença-maternidade (pai sozinho)",
};

export type PaternitySegmentType =
  | "legacy"
  | "base"
  | "disability"
  | "empresa_cidada"
  | "hospitalization"
  | "medical"
  | "maternity_equivalence";

export interface PaternitySegment {
  segmentType: PaternitySegmentType;
  /** Motivo Tabela 18; null na regra antiga (antes de 01/01/2027). */
  reasonCode: number | null;
  startDate: string;
  endDate: string;
  days: number;
  /** Empresa paga e Previdência reembolsa (só salário-paternidade). */
  reimbursable: boolean;
  label: string;
}

export interface PaternityPlan {
  legacy: boolean;
  baseDays: number;
  disabilityExtraDays: number;
  empresaCidadaDays: number;
  hospitalizationDays: number;
  medicalDays: number;
  totalDays: number;
  startDate: string;
  endDate: string;
  returnDate: string;
  stabilityEndDate: string;
  segments: PaternitySegment[];
  warnings: string[];
}

function parseISO(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
}
function toISO(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
export function addDaysISO(iso: string, days: number): string {
  const d = parseISO(iso);
  d.setDate(d.getDate() + days);
  return toISO(d);
}
export function addMonthsISO(iso: string, months: number): string {
  const d = parseISO(iso);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, last));
  return toISO(d);
}

/**
 * Duração legal pela data do fato gerador (D10: vale a data do fato).
 * 2029: 20 dias dependem da meta fiscal da LDO — parâmetro da
 * empresa/sistema, nunca chute automático.
 */
export function paternityBaseDays(
  eventDate: string,
  opts: { twentyDays2029Enabled?: boolean } = {},
): number {
  if (eventDate < "2027-01-01") return 5;
  if (eventDate < "2028-01-01") return 10;
  if (eventDate < "2029-01-01") return 15;
  return opts.twentyDays2029Enabled ? 20 : 15;
}

export function paternityPlan(input: {
  eventType: PaternityEventType;
  eventDate: string;
  startDate?: string | null;
  childDisability?: boolean;
  empresaCidada?: boolean;
  hospitalizationDays?: number;
  medicalExtensionDays?: number;
  /** Equiparação 51/52: duração informada pelo RH (D7, só registro). */
  equivalenceDays?: number | null;
  equivalenceReason?: 51 | 52;
  twentyDays2029Enabled?: boolean;
}): PaternityPlan {
  const legacy = input.eventDate < "2027-01-01";
  const warnings: string[] = [];
  const startDate = input.startDate || input.eventDate;
  const segments: PaternitySegment[] = [];
  let cursor = startDate;
  const push = (
    segmentType: PaternitySegmentType,
    reasonCode: number | null,
    days: number,
    reimbursable: boolean,
    label: string,
  ) => {
    if (days <= 0) return;
    const seg: PaternitySegment = {
      segmentType, reasonCode, days, reimbursable, label,
      startDate: cursor, endDate: addDaysISO(cursor, days - 1),
    };
    segments.push(seg);
    cursor = addDaysISO(seg.endDate, 1);
  };

  if (input.eventType === "maternity_equivalence" && !legacy) {
    const days = Math.max(0, Math.floor(input.equivalenceDays ?? 0));
    if (!days) warnings.push(
      "Equiparação à maternidade: informe a duração definida com o contador (o sistema só registra o afastamento nesta etapa).",
    );
    // 51/52 conforme o fato; sem detalhe do registro civil, 52 quando
    // adoção/guarda é o caminho usual do pai sozinho — RH confere.
    push("maternity_equivalence", input.equivalenceReason ?? 52, days, false,
      "Equiparação à licença-maternidade (registro; pagamento manual com o contador)");
    const endDate = segments.length ? segments[segments.length - 1].endDate : startDate;
    return {
      legacy, baseDays: 0, disabilityExtraDays: 0, empresaCidadaDays: 0,
      hospitalizationDays: 0, medicalDays: 0, totalDays: days,
      startDate, endDate, returnDate: addDaysISO(endDate, 1),
      stabilityEndDate: addMonthsISO(endDate, 1), segments, warnings,
    };
  }

  const baseDays = paternityBaseDays(input.eventDate, input);
  if (legacy) {
    warnings.push(
      "Fato gerador antes de 01/01/2027: regra antiga de 5 dias, custeada pela empresa como falta justificada, sem rubrica de benefício e sem S-2230 obrigatório (se gerar, código 16).",
    );
    push("legacy", null, baseDays, false, "Licença-paternidade (regra antiga, 5 dias)");
  } else {
    const baseReason =
      input.eventType === "birth" ? 46 : 48;
    push("base", baseReason, baseDays, true,
      input.eventType === "birth"
        ? "Licença-paternidade"
        : "Licença-paternidade (adoção/guarda/responsável sobrevivente)");
    // +1/3 deficiência, arredondado para cima (D9).
    const disabilityExtraDays = input.childDisability
      ? Math.ceil(baseDays / 3) : 0;
    push("disability", 50, disabilityExtraDays, true,
      "Prorrogação de 1/3 (criança/adolescente com deficiência)");
    const hospitalizationDays = Math.max(0, Math.floor(input.hospitalizationDays ?? 0));
    push("hospitalization", 49, hospitalizationDays, true,
      "Prorrogação por internação (contagem retoma após a alta)");
    const medicalDays = Math.max(0, Math.floor(input.medicalExtensionDays ?? 0));
    push("medical", 49, medicalDays, true,
      "Antecipação/prorrogação mediante atestado médico");
    const empresaCidadaDays = input.empresaCidada ? 15 : 0;
    push("empresa_cidada", 47, empresaCidadaDays, false,
      "Prorrogação Empresa Cidadã (+15 dias, paga pela empresa, sem reembolso)");
    const endDate = segments[segments.length - 1].endDate;
    return {
      legacy, baseDays, disabilityExtraDays,
      empresaCidadaDays, hospitalizationDays, medicalDays,
      totalDays: segments.reduce((s, x) => s + x.days, 0),
      startDate, endDate, returnDate: addDaysISO(endDate, 1),
      stabilityEndDate: addMonthsISO(endDate, 1), segments, warnings,
    };
  }
  const endDate = segments[segments.length - 1].endDate;
  return {
    legacy, baseDays, disabilityExtraDays: 0, empresaCidadaDays: 0,
    hospitalizationDays: 0, medicalDays: 0, totalDays: baseDays,
    startDate, endDate, returnDate: addDaysISO(endDate, 1),
    stabilityEndDate: addMonthsISO(endDate, 1), segments, warnings,
  };
}

/** Dias de um trecho dentro de [fromISO, toISO] (competência). */
export function overlapDays(
  startDate: string, endDate: string, fromISO: string, toISODate: string,
): number {
  const from = startDate > fromISO ? startDate : fromISO;
  const to = endDate < toISODate ? endDate : toISODate;
  if (to < from) return 0;
  return Math.round(
    (parseISO(to).getTime() - parseISO(from).getTime()) / 86400000,
  ) + 1;
}

export const PATERNITY_REASON_LABEL: Record<number, string> = {
  46: "Licença-paternidade",
  47: "Prorrogação Empresa Cidadã",
  48: "Responsável parental sobrevivente ou adoção/guarda judicial",
  49: "Antecipação/prorrogação mediante atestado médico",
  50: "Prorrogação de 1/3 (criança/adolescente com deficiência)",
  51: "Equiparação à maternidade (ausência materna no registro civil)",
  52: "Equiparação à maternidade (adoção/guarda apenas pelo pai)",
};

/** Estabilidade: do início da licença até 1 mês depois do fim. */
export function paternityStabilityWarning(input: {
  terminationType: string;
  lastWorkDate: string;
  leaves: Array<{ start_date: string; end_date: string; status?: string }>;
}): string | null {
  if (input.terminationType !== "dismissal_without_cause") return null;
  for (const leave of input.leaves) {
    if (leave.status === "cancelled") continue;
    const stabilityEnd = addMonthsISO(leave.end_date, 1);
    if (input.lastWorkDate >= leave.start_date && input.lastWorkDate <= stabilityEnd) {
      return `Estabilidade da licença-paternidade: dispensa sem justa causa é proibida de ${leave.start_date} até ${stabilityEnd} (1 mês depois do fim da licença). Confirme apenas se houver orientação do contador/jurídico.`;
    }
  }
  return null;
}
