// Banco de horas com saldo (migration 2302).
// Crédito nasce do resumo diário do ponto em setor com regra "bank";
// compensação é lançamento manual do RH; saldo positivo na rescisão
// é pago como hora extra. Intervalo excedente (2305): retorno de
// intervalo além do devido debita do banco em setor "bank" (kind
// "debit", source "break_excess") e desconta em dinheiro via
// late_minutes em setor "money" — nunca os dois. Regras puras, sem
// banco nem relógio.

export interface TimeBankEntry {
  id?: string;
  employee_id: string;
  entry_date: string;
  kind: "credit" | "compensation" | "payout" | "adjustment" | "debit";
  /** Assinado: crédito positivo, compensação/pagamento/débito negativo. */
  minutes: number;
  source: string;
  source_ref: string | null;
  reason: string | null;
  expires_at: string | null;
  created_at?: string;
  /** Ciclo (2303): competência de apuração e folha-alvo do crédito. */
  apuration_year?: number | null;
  apuration_month?: number | null;
  target_year?: number | null;
  target_month?: number | null;
}

export const TIME_BANK_KIND_LABEL: Record<TimeBankEntry["kind"], string> = {
  credit: "Crédito (hora extra)",
  compensation: "Compensação",
  payout: "Pagamento do saldo",
  adjustment: "Ajuste do RH",
  debit: "Débito (intervalo excedente)",
};

/** Rótulo do lançamento no extrato: débito do ponto se chama pelo fato. */
export function timeBankEntryLabel(
  entry: Pick<TimeBankEntry, "kind" | "source">,
): string {
  if (entry.source === "break_excess") return "Intervalo excedente";
  return TIME_BANK_KIND_LABEL[entry.kind] ?? entry.kind;
}

/**
 * Intervalo excedente (2305): minutos de retorno além do break_end
 * devido, descontada a tolerância de atraso. Retorno 30 além com
 * tolerância 5 → 25; retorno exato ou dentro da tolerância → 0.
 * É a mesma porção que o resumo grava em break_excess_minutes e já
 * inclui em late_minutes.
 */
export function breakExcessMinutes(
  returnDelayMinutes: number,
  lateToleranceMinutes: number,
): number {
  const delay = Number.isFinite(returnDelayMinutes) ? returnDelayMinutes : 0;
  const tolerance = Number.isFinite(lateToleranceMinutes)
    ? Math.max(0, lateToleranceMinutes) : 0;
  return Math.max(0, Math.round(delay) - tolerance);
}

export interface LateDeductionDay {
  late_minutes: number;
  early_leave_minutes: number;
  /** Ausente sem a 2305: degrada para 0 (desconto antigo inteiro). */
  break_excess_minutes?: number | null;
  overtime_pay_mode?: string | null;
  /** Dia incompleto/pendente (batida esquecida): nada desconta/debita. */
  status?: string | null;
  pending?: boolean;
}

/** Batida esquecida pendente de tratativa: sem desconto nem débito. */
function isPendingDay(day: LateDeductionDay): boolean {
  return day.pending === true || day.status === "incomplete";
}

/**
 * Atraso/saída antecipada que a folha desconta EM DINHEIRO, sem
 * dupla contagem: em dia de setor em banco, a porção de intervalo
 * excedente já debitou do banco de horas, então sai do late
 * dedutível (late - excedente, sem comer a saída antecipada).
 * Setor em dinheiro mantém o late inteiro, excedente incluso.
 */
export function deductibleLateMinutes(day: LateDeductionDay): number {
  // Dia pendente (falta retorno/saída, fora de ordem): a folha não
  // desconta atraso/saída antecipada dele até a tratativa resolver,
  // mesmo se um resumo antigo tiver minutos gravados.
  if (isPendingDay(day)) return 0;
  const late = Math.max(0, day.late_minutes || 0);
  const early = Math.max(0, day.early_leave_minutes || 0);
  const excessInBank = day.overtime_pay_mode === "bank"
    ? Math.min(late, Math.max(0, day.break_excess_minutes ?? 0))
    : 0;
  return late - excessInBank + early;
}

/** Excedente que foi (ou vai) para o banco: só dias de setor banco
 *  e resolvidos — dia pendente não debita (excedente dele é 0). */
export function breakExcessBankMinutes(days: LateDeductionDay[]): number {
  return days
    .filter((d) => d.overtime_pay_mode === "bank" && !isPendingDay(d))
    .reduce((sum, d) => sum + Math.max(0, d.break_excess_minutes ?? 0), 0);
}

export function timeBankBalance(entries: TimeBankEntry[], until?: string): number {
  return entries
    .filter((e) => !until || e.entry_date <= until)
    .reduce((sum, e) => sum + e.minutes, 0);
}

export function formatBankMinutes(minutes: number): string {
  const sign = minutes < 0 ? "-" : "";
  const abs = Math.abs(Math.round(minutes));
  return `${sign}${Math.floor(abs / 60)}h${String(abs % 60).padStart(2, "0")}`;
}

/**
 * Créditos ainda não consumidos (FIFO: compensação consome o crédito
 * mais antigo primeiro), para alerta de vencimento. Débito além dos
 * créditos vira saldo negativo e não consome crédito futuro aqui.
 */
export function openCredits(entries: TimeBankEntry[]): Array<{ entry: TimeBankEntry; remaining: number }> {
  const sorted = [...entries].sort((a, b) =>
    a.entry_date === b.entry_date
      ? (a.created_at ?? "").localeCompare(b.created_at ?? "")
      : a.entry_date.localeCompare(b.entry_date));
  const credits: Array<{ entry: TimeBankEntry; remaining: number }> = [];
  let debt = 0;
  for (const e of sorted) {
    if (e.minutes > 0) {
      const used = Math.min(debt, e.minutes);
      debt -= used;
      credits.push({ entry: e, remaining: e.minutes - used });
    } else {
      let toConsume = -e.minutes;
      for (const c of credits) {
        if (toConsume <= 0) break;
        const used = Math.min(c.remaining, toConsume);
        c.remaining -= used;
        toConsume -= used;
      }
      debt += toConsume;
    }
  }
  return credits.filter((c) => c.remaining > 0);
}

export interface ExpiryStatus {
  expiredMinutes: number;
  expiringSoonMinutes: number;
  nextExpiry: string | null;
}

/** Vencido = prazo de compensação passou: deve ser pago. */
export function expiryStatus(entries: TimeBankEntry[], todayISO: string, soonDays = 30): ExpiryStatus {
  const soon = new Date(`${todayISO}T00:00:00`);
  soon.setDate(soon.getDate() + soonDays);
  const soonISO = soon.toISOString().slice(0, 10);
  let expired = 0;
  let expiringSoon = 0;
  let nextExpiry: string | null = null;
  for (const { entry, remaining } of openCredits(entries)) {
    if (!entry.expires_at) continue;
    if (entry.expires_at < todayISO) expired += remaining;
    else if (entry.expires_at <= soonISO) {
      expiringSoon += remaining;
      if (!nextExpiry || entry.expires_at < nextExpiry) nextExpiry = entry.expires_at;
    }
  }
  return { expiredMinutes: expired, expiringSoonMinutes: expiringSoon, nextExpiry };
}

/** Valor do saldo positivo pago na rescisão: hora com adicional. */
export function timeBankPayoutAmount(
  balanceMinutes: number,
  gross: number,
  monthlyHours: number,
  ratePct = 50,
): number {
  if (balanceMinutes <= 0 || gross <= 0 || monthlyHours <= 0) return 0;
  const hourValue = (gross / monthlyHours) * (1 + ratePct / 100);
  return Math.round((balanceMinutes / 60) * hourValue * 100) / 100;
}

export function compensationError(
  balanceMinutes: number,
  compensateMinutes: number,
  allowNegative: boolean,
): string | null {
  if (!Number.isFinite(compensateMinutes) || compensateMinutes <= 0) {
    return "Informe quantos minutos serão compensados.";
  }
  if (!allowNegative && compensateMinutes > balanceMinutes) {
    return `Compensação maior que o saldo (${formatBankMinutes(balanceMinutes)}). ` +
      "Saldo negativo só com a configuração da empresa ligada.";
  }
  return null;
}
