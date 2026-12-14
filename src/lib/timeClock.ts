// Ponto real (quiosque selfie + PIN) — tipos e helpers compartilhados
// entre a tela do tablet e o painel do gestor. A validação de verdade
// (sequência, PIN, horário) acontece no servidor: Edge Function
// time-clock-kiosk + RPCs das migrations 2270/2271. O colaborador
// define o próprio PIN com código de credencial de uso único gerado
// pelo gestor (2271).

export type PunchType = "clock_in" | "break_start" | "break_end" | "clock_out";
export type NextAction = PunchType | "done";

export const PUNCH_LABEL: Record<PunchType, string> = {
  clock_in: "Entrada",
  break_start: "Início de intervalo",
  break_end: "Retorno de intervalo",
  clock_out: "Saída",
};

export const NEXT_ACTION_LABEL: Record<NextAction, string> = {
  ...PUNCH_LABEL,
  done: "Jornada concluída",
};

export type SummaryStatus =
  | "complete"
  | "incomplete"
  | "absent"
  | "day_off"
  | "awaiting"
  | "no_schedule";

export const SUMMARY_STATUS_LABEL: Record<SummaryStatus, string> = {
  complete: "Completo",
  incomplete: "Incompleto — resolver",
  absent: "Falta",
  day_off: "Folga",
  awaiting: "Aguardando registro",
  no_schedule: "Completo (sem escala)",
};

export interface KioskEmployee {
  id: string;
  name: string;
  avatar_url: string | null;
  has_pin: boolean;
  next_action: NextAction;
  last_punch: { punch_type: PunchType; punched_at: string } | null;
}

export interface KioskBootstrap {
  ok: true;
  server_time: string;
  work_date: string;
  company: { id: string; name: string; slug: string };
  device: { id: string; name: string };
  employees: KioskEmployee[];
}

export interface KioskPunchResult {
  ok: true;
  server_time: string;
  punch_type: PunchType;
  punched_at: string;
  employee_name: string;
  next_action: NextAction;
}

export interface KioskSetPinResult {
  ok: true;
  server_time: string;
  employee_name: string;
  pin_set: true;
}

/** Estado do código de credencial mais recente (painel do gestor). */
export type PinCodeState = "pending" | "used" | "expired" | "invalidated";

export const PIN_CODE_STATE_LABEL: Record<PinCodeState, string> = {
  pending: "Aguardando uso",
  used: "Usado",
  expired: "Expirado",
  invalidated: "Invalidado",
};

export interface KioskError {
  ok: false;
  error: string;
  attempts_left?: number | null;
  locked_until?: string | null;
}

export function kioskErrorMessage(error: KioskError): string {
  switch (error.error) {
    case "invalid_device":
      return "Token do aparelho inválido. Peça ao gestor para gerar um novo token.";
    case "device_inactive":
      return "Este aparelho está desativado. Fale com o gestor.";
    case "employee_not_found":
      return "Colaborador não encontrado neste aparelho.";
    case "no_pin":
      return "Você ainda não tem PIN de ponto. Peça ao gestor um código para definir seu PIN.";
    case "invalid_code":
      return error.attempts_left != null
        ? `Código inválido. Confira o código recebido do gestor. Restam ${error.attempts_left} tentativa(s).`
        : "Código inválido. Confira o código recebido do gestor.";
    case "code_locked":
      return "Código bloqueado por tentativas erradas. Aguarde 15 minutos ou peça um novo código ao gestor.";
    case "invalid_new_pin":
      return "O PIN deve ter de 4 a 8 dígitos.";
    case "invalid_pin":
      return error.attempts_left != null
        ? `PIN incorreto. Restam ${error.attempts_left} tentativa(s).`
        : "PIN incorreto.";
    case "pin_locked":
      return "PIN bloqueado por tentativas erradas. Aguarde 15 minutos ou fale com o gestor.";
    case "selfie_required":
    case "selfie_invalid":
      return "A selfie é obrigatória para registrar o ponto.";
    case "duplicate":
      return "Registro muito recente. Aguarde um minuto e tente de novo.";
    case "day_complete":
      return "Sua jornada de hoje já está concluída.";
    case "period_closed":
      return "O período de ponto está fechado. Fale com o gestor.";
    default:
      return "Não foi possível registrar. Verifique a internet e tente de novo.";
  }
}

async function kioskRequest<T>(payload: Record<string, unknown>): Promise<T | KioskError> {
  const url = import.meta.env.VITE_SUPABASE_URL as string;
  const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string;
  const response = await fetch(`${url}/functions/v1/time-clock-kiosk`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: anonKey,
      Authorization: `Bearer ${anonKey}`,
    },
    body: JSON.stringify(payload),
  });
  const data = (await response.json().catch(() => null)) as T | KioskError | null;
  if (!data) return { ok: false, error: "internal_error" };
  return data;
}

export function kioskBootstrap(deviceToken: string) {
  return kioskRequest<KioskBootstrap>({ action: "bootstrap", device_token: deviceToken });
}

export function kioskPunch(
  deviceToken: string,
  employeeId: string,
  pin: string,
  selfieBase64: string,
) {
  return kioskRequest<KioskPunchResult>({
    action: "punch",
    device_token: deviceToken,
    employee_id: employeeId,
    pin,
    selfie_base64: selfieBase64,
  });
}

/** Colaborador define o próprio PIN com o código recebido do gestor. */
export function kioskSetPin(deviceToken: string, employeeId: string, code: string, newPin: string) {
  return kioskRequest<KioskSetPinResult>({
    action: "set_pin",
    device_token: deviceToken,
    employee_id: employeeId,
    code,
    new_pin: newPin,
  });
}

/** "2026-12-14" no fuso de São Paulo (mesmo critério do servidor). */
export function todaySaoPaulo(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Sao_Paulo",
  });
}

export function formatDateBR(date: string): string {
  const [y, m, d] = date.split("-");
  return `${d}/${m}/${y}`;
}

/** Minutos -> "8h30" / "45min" / "—". */
export function formatMinutes(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined) return "—";
  const sign = minutes < 0 ? "-" : "";
  const abs = Math.abs(minutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  if (h === 0) return `${sign}${m}min`;
  return `${sign}${h}h${m.toString().padStart(2, "0")}`;
}

export function initials(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}
