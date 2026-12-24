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

/** Batidas efetivas do dia (resumo diário), para a tratativa de esquecida. */
export interface DayPunches {
  clock_in_at: string | null;
  break_start_at: string | null;
  break_end_at: string | null;
  clock_out_at: string | null;
  status?: string | null;
  /** Motivo gravado pelo resumo (2305); ausente sem a migration. */
  incomplete_reason?: string | null;
}

/**
 * Tratativa de batida esquecida (Luis, 2026-12-22): dia ímpar ou em
 * sequência impossível é PENDENTE com motivo em português — nunca
 * debita banco, desconta atraso nem paga extra até o gestor
 * completar/corrigir pelo ajuste auditado. Mesma regra da função de
 * resumo na migration 2305; aqui ela também cobre resumo antigo
 * (sem incomplete_reason, ou "completo" gravado antes da regra, ex.:
 * retorno de intervalo sem saída para o intervalo).
 * Cenário A: entrada, saída p/ intervalo, saída final (esqueceu o
 * retorno) → "Falta retorno do intervalo".
 * Cenário B: entrada, saída p/ intervalo, retorno (esqueceu a saída
 * final) → "Falta saída final".
 * Entrada+saída sem intervalo continua completo (intervalo suprimido
 * é alerta próprio, não pendência de batida).
 */
export function incompleteReason(day: DayPunches): string | null {
  if (day.status === "incomplete" && day.incomplete_reason) {
    return day.incomplete_reason;
  }
  const t = (v: string | null) => (v ? Date.parse(v) : null);
  const clockIn = t(day.clock_in_at);
  const breakStart = t(day.break_start_at);
  const breakEnd = t(day.break_end_at);
  const clockOut = t(day.clock_out_at);
  if (clockIn === null && breakStart === null && breakEnd === null && clockOut === null) {
    return null;
  }
  if (breakEnd !== null && breakStart === null) {
    return "Batida fora de ordem: retorno de intervalo sem saída para o intervalo";
  }
  if (breakStart !== null && clockIn !== null && breakStart < clockIn) {
    return "Batida fora de ordem: saída para o intervalo antes da entrada";
  }
  if (breakEnd !== null && breakStart !== null && breakEnd < breakStart) {
    return "Batida fora de ordem: retorno antes da saída para o intervalo";
  }
  if (clockOut !== null && breakEnd !== null && clockOut < breakEnd) {
    return "Batida fora de ordem: saída final antes do retorno do intervalo";
  }
  if (clockOut !== null && breakStart !== null && breakEnd === null && clockOut < breakStart) {
    return "Batida fora de ordem: saída final antes da saída para o intervalo";
  }
  if (clockOut !== null && clockIn !== null && clockOut <= clockIn) {
    return "Batida fora de ordem: saída final antes ou junto da entrada";
  }
  if (clockOut !== null && clockIn !== null && clockOut - clockIn > 24 * 60 * 60 * 1000) {
    return "Batida fora de ordem: saída final mais de 24h depois da entrada";
  }
  if (clockIn === null) return "Falta entrada";
  if (breakStart !== null && breakEnd === null && clockOut !== null) {
    return "Falta retorno do intervalo";
  }
  if (breakStart !== null && breakEnd === null) {
    return "Falta retorno do intervalo e saída final";
  }
  if (clockOut === null) return "Falta saída final";
  return null;
}

/** Dia pendente de tratativa: não debita, não desconta, não paga extra. */
export function isPendingDay(day: DayPunches): boolean {
  return day.status === "incomplete" || incompleteReason(day) !== null;
}

/** Registro que falta completar no ajuste do gestor (null = nenhum). */
export function missingPunchType(day: DayPunches): PunchType | null {
  if (day.break_end_at && !day.break_start_at) return "break_start";
  if (!day.clock_in_at && (day.break_start_at || day.break_end_at || day.clock_out_at)) {
    return "clock_in";
  }
  if (day.break_start_at && !day.break_end_at) return "break_end";
  if (day.clock_in_at && !day.clock_out_at) return "clock_out";
  return null;
}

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
  company: {
    id: string;
    name: string;
    slug: string;
    /**
     * Endereço público (booking_subdomain). Ausente (undefined) só
     * quando a Edge Function antiga ainda não foi reimplantada; null
     * significa empresa sem subdomínio. A rota do quiosque pode usar
     * o slug interno OU este subdomínio — os dois são da mesma
     * empresa (ex.: slug "teste-sbdomain-..." com subdomínio
     * "teste-subdomain1"), então a conferência aceita qualquer um.
     */
    booking_subdomain?: string | null;
  };
  device: { id: string; name: string };
  employees: KioskEmployee[];
}

/** Formato do token do aparelho: "zlm_ponto_" + 48 hex = 58 caracteres. */
export const DEVICE_TOKEN_LENGTH = 58;
const DEVICE_TOKEN_PATTERN = /zlm_ponto_[0-9a-f]{48}/;

/**
 * Normaliza o token colado/digitado no aparelho: minúsculas, sem
 * espaços/quebras de linha e extraindo o padrão de dentro de texto
 * colado junto (ex.: a frase inteira do painel). Devolve null quando
 * não há um token completo no formato — a tela avisa o formato em
 * vez de enviar lixo para o servidor.
 */
export function normalizeDeviceToken(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const cleaned = input.toLowerCase().replace(/\s+/g, "");
  const match = cleaned.match(DEVICE_TOKEN_PATTERN);
  return match ? match[0] : null;
}

export function isValidDeviceToken(input: unknown): boolean {
  return normalizeDeviceToken(input) !== null;
}

/** Chave antiga, global (um token para todas as empresas): só leitura/migração. */
export const LEGACY_DEVICE_TOKEN_STORAGE_KEY = "zailom-time-clock-device-token";

/** Token guardado por empresa (slug/subdomínio da rota do quiosque). */
export function deviceTokenStorageKey(routeSlug: string | null | undefined): string {
  const normalized = (routeSlug ?? "").trim().toLowerCase();
  return normalized
    ? `${LEGACY_DEVICE_TOKEN_STORAGE_KEY}:${normalized}`
    : LEGACY_DEVICE_TOKEN_STORAGE_KEY;
}

/** Erros em que o token guardado não serve mais e precisa ser trocado. */
export function isDeviceTokenError(error: KioskError): boolean {
  return (
    error.error === "invalid_device" ||
    error.error === "device_inactive" ||
    error.error === "company_mismatch"
  );
}

/**
 * O token pertence à empresa do endereço aberto? A rota usa o slug
 * interno ou o booking_subdomain; aceita os dois. Com a Edge
 * Function antiga (sem booking_subdomain na resposta) não bloqueia:
 * não dá para distinguir subdomínio de token de outra empresa, e
 * bloquear quebraria o quiosque até a função ser reimplantada.
 */
export function kioskRouteMatchesCompany(
  routeSlug: string | null | undefined,
  company: KioskBootstrap["company"],
): boolean {
  const route = (routeSlug ?? "").trim().toLowerCase();
  if (!route) return true;
  if (route === company.slug.trim().toLowerCase()) return true;
  if (company.booking_subdomain === undefined) return true;
  return route === (company.booking_subdomain ?? "").trim().toLowerCase();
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
      return "O token guardado neste aparelho não é mais válido — ele pode ter sido substituído no painel. Peça ao gestor o token atual e toque em “Trocar token do aparelho” para colar o novo.";
    case "device_inactive":
      return "Este aparelho está desativado no painel. Fale com o gestor para reativá-lo ou gerar um token de outro aparelho e tocar em “Trocar token do aparelho”.";
    case "company_mismatch":
      return "Este token é de outra empresa, não da empresa deste endereço. Peça ao gestor o token certo e toque em “Trocar token do aparelho”.";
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
  // Token sempre normalizado (minúsculas, sem espaços) em qualquer ação.
  if (typeof payload.device_token === "string") {
    payload = {
      ...payload,
      device_token: normalizeDeviceToken(payload.device_token) ?? payload.device_token.trim().toLowerCase(),
    };
  }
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
