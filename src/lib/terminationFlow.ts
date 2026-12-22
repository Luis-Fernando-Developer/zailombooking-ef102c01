// Fluxo de desligamento (programado/imediato, cancelar, recontratar,
// fechamento de acordo). Fonte única dos rótulos e das regras puras;
// o cálculo da rescisão continua em payroll.ts / RH → Holerites.

export const TERMINATION_TYPE_LABEL: Record<string, string> = {
  resignation: "Pedido de demissão",
  dismissal_without_cause: "Dispensa sem justa causa",
  dismissal_with_cause: "Dispensa com justa causa",
  mutual_agreement: "Acordo (art. 484-A)",
  contract_end: "Fim de contrato",
};

export const NOTICE_TYPE_LABEL: Record<string, string> = {
  worked: "Aviso prévio trabalhado",
  indemnified: "Aviso prévio indenizado (não trabalha)",
  waived: "Aviso dispensado",
  none: "Sem aviso prévio (desligamento imediato)",
};

export const LEGAL_SETTLEMENT_DAYS = 10;

export type TerminationState = "active" | "scheduled" | "terminated";

export function terminationState(input: {
  status?: string | null;
  lastWorkDate?: string | null;
  today: string;
}): TerminationState {
  if (!input.lastWorkDate || input.status === "cancelled") return "active";
  if (input.status === "scheduled" && input.lastWorkDate > input.today) {
    return "scheduled";
  }
  return input.lastWorkDate > input.today ? "scheduled" : "terminated";
}

/** Status gravado: data futura = programado; hoje/passado = efetivado. */
export function terminationStatusForDate(lastWorkDate: string, today: string): "scheduled" | "open" {
  return lastWorkDate > today ? "scheduled" : "open";
}

/** Ativo até a véspera do desligamento programado; desligado não fica ativo. */
export function employeeIsActiveAfterTermination(
  lastWorkDate: string,
  today: string,
): boolean {
  return lastWorkDate > today;
}

export function settlementReleaseDate(lastWorkDate: string, releaseDays: number): string {
  const days = Math.max(0, Math.round(releaseDays || 0));
  const d = new Date(`${lastWorkDate}T00:00:00`);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

export function settlementExceedsLegalLimit(releaseDays: number): boolean {
  return Math.round(releaseDays || 0) > LEGAL_SETTLEMENT_DAYS;
}

export function canCancelTermination(status?: string | null): boolean {
  return status === "scheduled" || status === "open";
}

export function canRehire(input: {
  status?: string | null;
  lastWorkDate?: string | null;
  today: string;
}): boolean {
  return terminationState(input) === "terminated";
}
