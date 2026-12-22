// Banco de horas com saldo (migration 2302).
// Crédito nasce do resumo diário do ponto em setor com regra "bank";
// compensação é lançamento manual do RH; saldo positivo na rescisão
// é pago como hora extra. Regras puras, sem banco nem relógio.

export interface TimeBankEntry {
  id?: string;
  employee_id: string;
  entry_date: string;
  kind: "credit" | "compensation" | "payout" | "adjustment";
  /** Assinado: crédito positivo, compensação/pagamento negativo. */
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
};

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
