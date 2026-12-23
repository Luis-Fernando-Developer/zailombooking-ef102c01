// Aviso WhatsApp por profissional: um remetente (numero da empresa),
// destino e o WhatsApp pessoal do profissional do agendamento.
export type EmployeeWhatsappEvent =
  | "employee_booking_created" | "employee_booking_cancelled"
  | "employee_booking_rescheduled" | "employee_client_arrived"
  | "employee_booking_reminder";

export interface EmployeeWhatsappPrefs {
  created: boolean; cancelled: boolean; rescheduled: boolean;
  client_arrived: boolean; reminder: boolean;
}
export const DEFAULT_EMPLOYEE_WHATSAPP_PREFS: EmployeeWhatsappPrefs = {
  created: true, cancelled: true, rescheduled: true, client_arrived: true, reminder: true,
};
const PREF_BY_EVENT: Record<EmployeeWhatsappEvent, keyof EmployeeWhatsappPrefs> = {
  employee_booking_created: "created",
  employee_booking_cancelled: "cancelled",
  employee_booking_rescheduled: "rescheduled",
  employee_client_arrived: "client_arrived",
  employee_booking_reminder: "reminder",
};

/** Normaliza para DDI+DDD+numero (55...). Retorna null se invalido. */
export function normalizeWhatsappPhone(raw: string | null | undefined): string | null {
  let d = String(raw ?? "").replace(/\D/g, "");
  if (d.startsWith("0")) d = d.slice(1);
  if (d.length === 10 || d.length === 11) d = "55" + d;
  if (d.length !== 12 && d.length !== 13) return null;
  if (!d.startsWith("55")) return null;
  const ddd = Number(d.slice(2, 4));
  if (ddd < 11 || ddd > 99) return null;
  const local = d.slice(4);
  if (local.length === 9 && !local.startsWith("9")) return null;
  if (/^(\d)\1+$/.test(local)) return null;
  return d;
}
export function whatsappPhoneError(raw: string): string | null {
  if (!raw.trim()) return null;
  return normalizeWhatsappPhone(raw) ? null
    : "Informe DDD + número válido, ex.: (11) 99999-9999.";
}
export function employeeWhatsappEnabled(
  emp: { whatsapp_notice_phone?: string | null; whatsapp_notice_opt_in_at?: string | null;
         whatsapp_notice_prefs?: Partial<EmployeeWhatsappPrefs> | null } | null | undefined,
  event: EmployeeWhatsappEvent,
): boolean {
  if (!emp?.whatsapp_notice_opt_in_at) return false;
  if (!normalizeWhatsappPhone(emp.whatsapp_notice_phone)) return false;
  const prefs = { ...DEFAULT_EMPLOYEE_WHATSAPP_PREFS, ...(emp.whatsapp_notice_prefs ?? {}) };
  return prefs[PREF_BY_EVENT[event]] !== false;
}
export function employeeNoticeDedupeKey(
  bookingId: string, event: EmployeeWhatsappEvent, employeeId: string,
  date: string, time: string,
): string {
  return [bookingId, event, employeeId, date, String(time).slice(0, 5)].join(":");
}
/** Realocacao: avisa quem perdeu e quem ganhou (sem repetir se for o mesmo). */
export function reallocationRecipients<T extends { id: string }>(
  previous: T | null | undefined, current: T | null | undefined,
): T[] {
  const out: T[] = [];
  for (const e of [previous, current]) {
    if (e && !out.some((x) => x.id === e.id)) out.push(e);
  }
  return out;
}
