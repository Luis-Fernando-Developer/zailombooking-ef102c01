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
  | "no_schedule"
  // Dia em curso (2329): batida parcial normal durante a jornada
  // NÃO é pendência. "working" cobre também quem já voltou do
  // intervalo (a tela distingue pelo retorno registrado).
  | "working"
  | "on_break";

export const SUMMARY_STATUS_LABEL: Record<SummaryStatus, string> = {
  complete: "Completo",
  incomplete: "Incompleto — resolver",
  absent: "Falta",
  day_off: "Folga",
  awaiting: "Aguardando registro",
  no_schedule: "Completo (sem escala)",
  working: "Trabalhando",
  on_break: "Em intervalo",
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
  /** Data do dia de trabalho; sem ela, vale a regra antiga (pendente já). */
  work_date?: string | null;
  /**
   * Instante a partir do qual a batida que falta vira pendência
   * "resolver" (2329, calculado no resumo: 2 batidas = saída pro
   * intervalo + intervalo programado da empresa + 1h; 3 batidas =
   * fim da jornada programada + tolerância de hora extra; só
   * entrada = fim do dia). Ausente/null sem a migration: a tela
   * calcula o corte das 2 batidas e usa o fim do work_date no resto.
   */
  resolver_after_at?: string | null;
}

export interface DayClockContext {
  /** "Agora" para decidir se o dia ainda está em curso (teste injeta). */
  now?: Date | string | number;
  /**
   * Intervalo programado da empresa em minutos
   * (company_work_journey_settings.break_duration_minutes). Usado no
   * corte das 2 batidas quando resolver_after_at ainda não veio do
   * banco: saiu pro intervalo às 11:00 com intervalo de 1h, o
   * "resolver" só aparece às 13:00 (intervalo + 1h de folga).
   * Sem o valor, assume 60.
   */
  breakDurationMinutes?: number | null;
}

/**
 * Estado do dia para a tela. "returned" é quem voltou do intervalo e
 * ainda não bateu a saída; no banco ele é gravado como "working".
 */
export type DayClockState =
  | "awaiting"
  | "working"
  | "on_break"
  | "returned"
  | "complete"
  | "no_schedule"
  | "incomplete"
  | "absent"
  | "day_off";

export const DAY_CLOCK_STATE_LABEL: Record<DayClockState, string> = {
  awaiting: "Aguardando registro",
  working: "Trabalhando",
  on_break: "Em intervalo",
  returned: "Trabalhando — voltou do intervalo",
  complete: "Completo",
  no_schedule: "Completo (sem escala)",
  incomplete: "Incompleto — resolver",
  absent: "Falta",
  day_off: "Folga",
};

function contextNow(ctx?: DayClockContext): Date {
  if (ctx?.now === undefined) return new Date();
  const d = ctx.now instanceof Date ? ctx.now : new Date(ctx.now);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

/**
 * Motivo "cru" da batida que falta, sem olhar o relógio. É a mesma
 * regra da função de resumo no banco (2305, textos atualizados na
 * 2329). Quem decide se o motivo já vira pendência é
 * incompleteReason, com o corte de horário.
 */
function rawIncompleteReason(day: DayPunches): string | null {
  const t = (v: string | null) => (v ? Date.parse(v) : null);
  const clockIn = t(day.clock_in_at);
  const breakStart = t(day.break_start_at);
  const breakEnd = t(day.break_end_at);
  const clockOut = t(day.clock_out_at);
  if (clockIn === null && breakStart === null && breakEnd === null && clockOut === null) {
    return null;
  }
  // Duplicada do mesmo tipo só o banco enxerga (o resumo guarda uma
  // batida por tipo): o motivo gravado é a única fonte aqui.
  if (
    day.status === "incomplete" &&
    day.incomplete_reason &&
    /duplicada/i.test(day.incomplete_reason)
  ) {
    return day.incomplete_reason;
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
    // Cenário do Luis (24/12/2026): saiu pro intervalo, esqueceu o
    // retorno e bateu a saída final. Não é intervalo gigante: é
    // pendência pro RH conferir se trabalhou depois do intervalo.
    return "Falta retorno do intervalo — confira se trabalhou depois do intervalo";
  }
  if (breakStart !== null && breakEnd === null) {
    return "Falta retorno do intervalo e saída final — pode ter ido embora no intervalo ou esquecido os registros";
  }
  if (clockOut === null && breakEnd !== null) {
    // Cenário B: retornou do intervalo e esqueceu a saída final.
    return "Falta saída final";
  }
  if (clockOut === null) {
    // Só a entrada: durante o dia é "trabalhando"; o motivo só
    // aparece quando o dia já encerrou (corte em incompleteReason).
    return "Só a entrada registrada — falta o restante do dia";
  }
  return null;
}

/**
 * A pendência já venceu o corte e deve aparecer como "resolver"?
 *
 * Regra do Luis (24/12/2026): dia normal tem 4 batidas. Com 1 ou 4
 * não aparece incompleto durante o dia; com 2 ou 3 aparece resolver
 * só depois do fim da jornada, nunca prematuramente. Durante o dia
 * o estado é trabalhando/em intervalo/voltou, sem pendência.
 *
 * Cortes (refino do Luis, 24/12/2026):
 * - Sequência impossível, duplicada, falta entrada ou saída final
 *   sem retorno do intervalo: resolver na hora (nenhuma batida
 *   futura conserta sozinha).
 * - 2 batidas (entrada + saída pro intervalo, sem a 3ª): quando
 *   passar o intervalo programado da empresa + 1h sem retorno.
 *   Intervalo de 1h, saiu 11:00 → resolver às 13:00. Intervalo de
 *   2h → resolver 3h depois da saída pro intervalo. Gravado em
 *   resolver_after_at pelo resumo; sem ele, a tela calcula da
 *   saída pro intervalo + intervalo programado + 1h.
 * - 3 batidas (voltou do intervalo, sem saída): depois da jornada /
 *   saída esperada (+ tolerância de hora extra), via
 *   resolver_after_at.
 * - 1 batida (só entrada): fim do dia (work_date encerrado) ou fim
 *   da jornada + tolerância no plantão que vira a meia-noite, o que
 *   for mais tarde — também via resolver_after_at. Quem só bateu a
 *   entrada pode estar trabalhando (hora extra, sem intervalo).
 * - 4 batidas: completo, nunca resolver.
 * - Sem resolver_after_at e sem corte calculável (migration 2329
 *   ainda não aplicada ou resumo antigo): fim do work_date no fuso
 *   de São Paulo. Sem work_date: regra antiga, pendente já (objeto
 *   sem data não tem como provar que o dia está em curso).
 */
function resolverDue(day: DayPunches, reason: string, ctx?: DayClockContext): boolean {
  const immediate =
    /duplicada|fora de ordem/i.test(reason) ||
    reason === "Falta entrada" ||
    (day.break_start_at !== null &&
      day.break_end_at === null &&
      day.clock_out_at !== null);
  if (immediate) return true;
  const now = contextNow(ctx);
  if (day.resolver_after_at) {
    const cutoff = Date.parse(day.resolver_after_at);
    if (!Number.isNaN(cutoff)) return now.getTime() >= cutoff;
  }
  // 2 batidas sem resolver_after_at: saída pro intervalo +
  // intervalo programado da empresa + 1h de folga (Luis, 24/12).
  if (day.break_start_at && !day.break_end_at && !day.clock_out_at) {
    const breakStart = Date.parse(day.break_start_at);
    if (!Number.isNaN(breakStart)) {
      const programmed =
        ctx?.breakDurationMinutes != null && ctx.breakDurationMinutes > 0
          ? ctx.breakDurationMinutes
          : 60;
      return now.getTime() >= breakStart + (programmed + 60) * 60 * 1000;
    }
  }
  if (day.work_date) {
    return day.work_date < todaySaoPaulo(now);
  }
  return true;
}

/**
 * Tratativa de batida esquecida (Luis, 2026-12-22; corte de horário
 * em 2026-12-24): dia ímpar ou em sequência impossível é PENDENTE
 * com motivo em português — mas só depois do corte (ver resolverDue).
 * Antes do corte o dia está em curso e o motivo é null: nada de
 * "Incompleto — resolver" para quem acabou de bater a entrada.
 * Pendente nunca debita banco, desconta atraso nem paga extra até o
 * gestor completar/corrigir pelo ajuste auditado; dia em curso
 * também não gera minutos (resumo grava zero/null até completar).
 * Entrada+saída sem intervalo continua completo (intervalo
 * suprimido é alerta próprio, não pendência de batida).
 */
export function incompleteReason(day: DayPunches, ctx?: DayClockContext): string | null {
  const reason = rawIncompleteReason(day);
  if (reason === null) return null;
  return resolverDue(day, reason, ctx) ? reason : null;
}

/** Dia pendente de tratativa: não debita, não desconta, não paga extra. */
export function isPendingDay(day: DayPunches, ctx?: DayClockContext): boolean {
  return incompleteReason(day, ctx) !== null;
}

/** Estado do dia para exibição, já com o corte de horário aplicado. */
export function dayClockState(day: DayPunches, ctx?: DayClockContext): DayClockState {
  const hasPunch = Boolean(
    day.clock_in_at || day.break_start_at || day.break_end_at || day.clock_out_at,
  );
  if (!hasPunch) {
    if (day.status === "absent" || day.status === "day_off" || day.status === "no_schedule") {
      return day.status;
    }
    return "awaiting";
  }
  if (isPendingDay(day, ctx)) return "incomplete";
  if (day.clock_in_at && day.clock_out_at && (!day.break_start_at || day.break_end_at)) {
    return day.status === "no_schedule" ? "no_schedule" : "complete";
  }
  if (day.break_start_at && !day.break_end_at && !day.clock_out_at) return "on_break";
  if (day.break_end_at && !day.clock_out_at) return "returned";
  return "working";
}

/** Rótulo do estado do dia (badge da tela Hoje/espelho/folha). */
export function dayStatusLabel(day: DayPunches, ctx?: DayClockContext): string {
  return DAY_CLOCK_STATE_LABEL[dayClockState(day, ctx)];
}

/** Dia em curso: trabalhando, em intervalo ou voltou do intervalo. */
export function isDayInProgress(day: DayPunches, ctx?: DayClockContext): boolean {
  const state = dayClockState(day, ctx);
  return state === "working" || state === "on_break" || state === "returned";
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
  /** Foto de admissão assinada por 2 min (só no resultado da busca). */
  avatar_url: string | null;
  has_pin: boolean;
  /** Foto de admissão + descritor cadastrados (2340). */
  has_identity?: boolean;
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
  identity_status?: "verified" | "pending_review";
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
    case "search_too_short":
      return "Digite pelo menos 3 letras do seu nome ou o CPF completo.";
    case "search_locked":
      return "Muitas buscas neste aparelho. Aguarde alguns minutos ou fale com o gestor.";
    case "challenge_expired":
      return "A confirmação demorou demais e expirou. O ponto NÃO foi registrado — comece de novo.";
    case "face_mismatch":
      return "O rosto não confere com a foto de admissão deste cadastro. O ponto NÃO foi registrado. Se você é a pessoa do cadastro, fale com o gestor para atualizar sua foto.";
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

export interface KioskSearchResult {
  ok: true;
  server_time: string;
  employees: KioskEmployee[];
}

/** Busca por nome/CPF: o servidor devolve só quem bate (máx. 6). */
export function kioskSearch(deviceToken: string, query: string) {
  return kioskRequest<KioskSearchResult>({ action: "search", device_token: deviceToken, query });
}

export interface KioskChallenge {
  ok: true;
  server_time: string;
  challenge_id: string;
  steps: string[];
  expires_at: string;
}

/** Confere o PIN e recebe o desafio de movimentos sorteado. */
export function kioskVerifyPin(deviceToken: string, employeeId: string, pin: string) {
  return kioskRequest<KioskChallenge>({
    action: "verify_pin",
    device_token: deviceToken,
    employee_id: employeeId,
    pin,
  });
}

export interface KioskIdentityProof {
  challengeId: string;
  descriptor: number[] | null;
  stepsDone: string[];
  fallback: string | null;
}

export function kioskPunch(
  deviceToken: string,
  employeeId: string,
  pin: string,
  selfieBase64: string,
  proof?: KioskIdentityProof,
) {
  return kioskRequest<KioskPunchResult>({
    action: "punch",
    device_token: deviceToken,
    employee_id: employeeId,
    pin,
    selfie_base64: selfieBase64,
    challenge_id: proof?.challengeId ?? "",
    descriptor: proof?.descriptor ?? null,
    liveness: { steps_done: proof?.stepsDone ?? [], fallback: proof?.fallback ?? null },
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
export function todaySaoPaulo(date: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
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

/**
 * Correção "esqueceu a volta do intervalo, mas trabalhou" (Luis,
 * 24/12/2026): o retorno que o RH adiciona cai no fim do intervalo
 * programado DELE (escala individual; fallback empresa) a partir da
 * saída pro intervalo. Assim a folha desconta só o intervalo e o
 * resto do período conta como trabalhado — nunca a jornada inteira
 * como intervalo gigante. O ajuste exige motivo/observação do
 * responsável e fica na auditoria (hr_time_clock_adjustments).
 */
export function forgotBreakReturnCorrection(
  breakStartAt: string,
  programmedBreakMinutes: number | null | undefined,
): { breakEndAt: string; breakMinutes: number } {
  const minutes =
    programmedBreakMinutes != null && programmedBreakMinutes > 0
      ? programmedBreakMinutes
      : 60;
  const end = new Date(Date.parse(breakStartAt) + minutes * 60 * 1000);
  return { breakEndAt: end.toISOString(), breakMinutes: minutes };
}
