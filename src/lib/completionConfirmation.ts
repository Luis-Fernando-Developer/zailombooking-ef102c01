// Comprovação do cliente + senha de atendimento (2026-12-17).
// Ao agendar, o cliente recebe a senha de atendimento (6 dígitos)
// na tela, no e-mail e no WhatsApp. A mesma senha vale na chegada
// (marcar compareceu) e na saída (confirmar saída). A comissão do
// funcionário fixo só nasce com presença + saída comprovadas ou
// confirmação equivalente (link/área do cliente, gestor com
// motivo, automática por prazo só com sinal de presença).
// Regras puras espelhadas nas RPCs da migration 2294.

export type ConfirmationStatus =
  | "awaiting"
  | "confirmed"
  | "contested"
  | "rejected"
  | "cancelled"
  | "expired_no_presence"
  | "no_show";

export type ConfirmationChannel =
  | "attendance_code"
  | "link"
  | "client_area"
  | "auto_deadline"
  | "manager"
  | "legacy";

export const CONFIRMATION_STATUS_LABEL: Record<ConfirmationStatus, string> = {
  awaiting: "Aguardando confirmação do cliente",
  confirmed: "Confirmado",
  contested: "Contestado pelo cliente",
  rejected: "Recusado pelo gestor",
  cancelled: "Cancelado",
  expired_no_presence: "Prazo vencido sem presença do cliente",
  no_show: "Falta do cliente",
};

export function confirmationLabel(input: {
  status: string;
  confirmed_channel?: string | null;
}): string {
  if (input.status === "confirmed") {
    switch (input.confirmed_channel) {
      case "attendance_code":
        return "Saída confirmada com a senha do cliente";
      case "link":
        return "Confirmado pelo cliente (link)";
      case "client_area":
        return "Confirmado pelo cliente (área do cliente)";
      case "auto_deadline":
        return "Confirmação automática por prazo (presença registrada)";
      case "manager":
        return "Confirmado pelo gestor";
      case "legacy":
        return "Confirmado";
      default:
        return "Confirmado";
    }
  }
  return (
    CONFIRMATION_STATUS_LABEL[input.status as ConfirmationStatus] ??
    input.status
  );
}

/** Comissão só nasce com comprovação confirmada. */
export function commissionEligible(status: string | null | undefined): boolean {
  return status === "confirmed";
}

/** Cliente ainda pode confirmar/contestar dentro do prazo. */
export function canClientAct(
  status: string,
  deadlineISO: string,
  now: Date = new Date(),
): boolean {
  return status === "awaiting" && now.getTime() <= new Date(deadlineISO).getTime();
}

/** Sinal de presença: só chegada/saída registrada; pagamento sozinho
 * não é presença (espelho da completion_presence_signal da 2341). */
export function hasPresenceSignal(input: {
  checkedInAt?: string | null;
  checkedOutAt?: string | null;
  // Aceito só para compatibilidade de chamada: pagamento confirmado
  // NÃO conta como presença desde a 2341.
  paymentStatus?: string | null;
}): boolean {
  return Boolean(input.checkedInAt) || Boolean(input.checkedOutAt);
}

/**
 * Prazo vencido aguardando: com presença confirma automaticamente;
 * sem presença vence sem comissão e sinaliza para o gestor.
 * Contestado nunca confirma sozinho: bloqueia até o gestor decidir.
 */
export function autoConfirmDecision(
  status: string,
  deadlineISO: string,
  presence: boolean,
  now: Date = new Date(),
): "confirm" | "expire_no_presence" | "none" {
  if (status !== "awaiting" || now.getTime() <= new Date(deadlineISO).getTime()) {
    return "none";
  }
  return presence ? "confirm" : "expire_no_presence";
}

export function isDueForAutoConfirm(
  status: string,
  deadlineISO: string,
  presence: boolean,
  now: Date = new Date(),
): boolean {
  return autoConfirmDecision(status, deadlineISO, presence, now) === "confirm";
}

export function deadlineFrom(requestedAt: Date, autoConfirmHours: number): Date {
  const hours = Math.min(720, Math.max(1, Math.round(autoConfirmHours || 48)));
  return new Date(requestedAt.getTime() + hours * 60 * 60 * 1000);
}

// ------------------------------------------------------------------
// Senha de atendimento
// ------------------------------------------------------------------

/** Só os dígitos da senha informada ("123 456" -> "123456"). */
export function normalizeAttendanceCode(value: string | null | undefined): string {
  return String(value ?? "").replace(/\D/g, "");
}

export function isAttendanceCode(value: string | null | undefined): boolean {
  return normalizeAttendanceCode(value).length === 6 &&
    /^[0-9 .-]+$/.test(String(value ?? "").trim());
}

/** Como a recepção está buscando: senha, CPF ou nome. */
export function classifyAttendanceSearch(
  query: string,
): "code" | "cpf" | "name" | "empty" {
  const trimmed = query.trim();
  if (trimmed.length < 2) return "empty";
  if (isAttendanceCode(trimmed)) return "code";
  const digits = normalizeAttendanceCode(trimmed);
  if (digits.length >= 3 && !/[A-Za-zÀ-ÿ]/.test(trimmed)) return "cpf";
  return "name";
}

/** Rótulo do pagamento para a recepção: pago online x pagar na hora. */
export function paymentAttendanceLabel(input: {
  paymentMethod?: string | null;
  paymentStatus?: string | null;
}): string {
  const method = String(input.paymentMethod ?? "").toLowerCase();
  const status = String(input.paymentStatus ?? "").toLowerCase();
  if (status === "free" || method === "reward") return "Isento / brinde";
  if (status === "confirmed") {
    return method === "local" ? "Pago no local" : "Pago online";
  }
  if (method === "online") return "Pagamento online pendente";
  return "Pagar na hora";
}

/**
 * Decisão da saída, espelho de booking_confirm_checkout:
 * - vale também depois de marcar realizado (completed aguardando):
 *   registrar a saída não é editar o agendamento concluído (2342);
 * - contestado bloqueia até o gestor decidir;
 * - saída com a senha do cliente confirma (presença + saída);
 * - saída registrada só pela equipe exige chegada registrada e
 *   fica aguardando (cliente/gestor/prazo com presença), sem
 *   gerar comissão na hora.
 */
export function checkoutDecision(input: {
  bookingStatus: string;
  confirmationStatus?: string | null;
  checkedInAt?: string | null;
  withClientCode: boolean;
}): "confirm" | "awaiting" | "blocked_contested" | "needs_checkin" | "closed" {
  const status = String(input.bookingStatus ?? "").toLowerCase();
  if (status === "cancelled" || status === "no_show") return "closed";
  if (input.confirmationStatus === "contested") return "blocked_contested";
  if (
    input.confirmationStatus &&
    ["rejected", "no_show", "cancelled"].includes(input.confirmationStatus)
  ) {
    return "closed";
  }
  if (input.withClientCode) return "confirm";
  if (!input.checkedInAt) return "needs_checkin";
  return "awaiting";
}

/** Mensagem para os retornos de senha das RPCs de chegada/saída. */
export function attendanceCodeResultMessage(result: string): string | null {
  switch (result) {
    case "wrong_code":
      return "Senha incorreta. Confira a senha com o cliente.";
    case "code_locked":
      return "Senha bloqueada por tentativas. Gere uma nova senha para o cliente.";
    case "no_code":
      return "Este agendamento ainda não tem senha de atendimento. Gere uma ou busque pelo nome/CPF.";
    case "contested":
      return "Procedimento contestado pelo cliente: aguardando decisão do gestor.";
    default:
      return null;
  }
}

/**
 * Depois da saida registrada, a senha nao e mais pedida na tela:
 * o cliente confirma pelo link enviado (WhatsApp/e-mail) ou na
 * area dele. A senha so aparece antes da saida (chegada/saida).
 */
export function showCheckoutPassword(input: {
  checkedOutAt?: string | null;
  confirmationStatus?: string | null;
}): boolean {
  if (input.checkedOutAt) return false;
  if (input.confirmationStatus === "confirmed") return false;
  return true;
}

/** Link de confirmacao so faz sentido com saida registrada e
 * comprovacao ainda aberta. */
export function shouldSendConfirmationLink(input: {
  bookingStatus: string;
  checkedOutAt?: string | null;
  confirmationStatus?: string | null;
}): boolean {
  return String(input.bookingStatus ?? "").toLowerCase() === "completed"
    && Boolean(input.checkedOutAt)
    && ["awaiting", "expired_no_presence"].includes(
      String(input.confirmationStatus ?? ""));
}
