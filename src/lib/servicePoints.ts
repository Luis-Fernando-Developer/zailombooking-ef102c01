// Pontos de atendimento (PA) + painel de chamadas + pausa
// temporária (2026-12-17). Regras puras, espelhadas nas RPCs e
// triggers da migration 2295 — o banco é a trava de verdade
// (índice único parcial: um funcionário por PA no dia), aqui é
// a mesma regra para a tela explicar antes de tentar.
//
// Desenho (Luis):
//   - PA tem nome livre (cadeira 1, guichê 2, sala 3); a empresa
//     cadastra quantos tiver e liga/desliga o painel de chamadas
//     (desligado: chama no grito e nada trava).
//   - Funcionário escolhe o PA todo dia, SÓ depois de bater o
//     ponto de entrada; quem chegou primeiro escolhe primeiro.
//     Intervalo (break_start) e saída (clock_out) liberam o PA
//     na hora; ao voltar do intervalo, escolhe um PA novo entre
//     os livres. Folga não ocupa PA (sem entrada, sem escolha).
//   - Pausa temporária é separada do intervalo e só existe no
//     painel do funcionário: NÃO libera o PA nem chama o
//     próximo; só marca o funcionário como em pausa temporária
//     e impede a chamada automática enquanto ativa.
//   - Pessoa autorizada (profissional, recepção, dono/gestor)
//     pode chamar o próximo de qualquer profissional, mas só
//     depois que o cliente atual dele registra a saída na
//     recepção (finalizar o procedimento não basta); aí, com o
//     painel ligado e fora de pausa, ele é chamado para o PA.

export type PunchType = "clock_in" | "break_start" | "break_end" | "clock_out";

/** Estado do ponto no dia: sem entrada, trabalhando, em intervalo ou saiu. */
export type ClockState = "not_arrived" | "working" | "on_break" | "left";

export const CLOCK_STATE_LABEL: Record<ClockState, string> = {
  not_arrived: "Ainda não bateu a entrada",
  working: "Trabalhando",
  on_break: "Em intervalo",
  left: "Já bateu a saída",
};

/** Estado a partir dos tipos de ponto efetivos do dia (sem os anulados). */
export function clockStateFromPunches(
  punchTypes: readonly string[],
): ClockState {
  const types = new Set(punchTypes);
  if (types.has("clock_out")) return "left";
  if (types.has("break_start") && !types.has("break_end")) return "on_break";
  if (types.has("clock_in")) return "working";
  return "not_arrived";
}

/** Intervalo e saída liberam o PA na hora; entrada/retorno, não. */
export function punchReleasesServicePoint(punchType: string): boolean {
  return punchType === "break_start" || punchType === "clock_out";
}

export interface ServicePoint {
  id: string;
  company_id: string;
  name: string;
  is_active: boolean;
  sort_order: number;
}

export interface ServicePointAssignment {
  id: string;
  company_id: string;
  employee_id: string;
  service_point_id: string | null;
  service_point_name: string;
  work_date: string; // YYYY-MM-DD
  status: "active" | "released";
  claimed_at: string;
  released_at: string | null;
  release_reason: string | null;
  /** Nome do funcionário, quando a tela junta (join). */
  employee_name?: string | null;
}

export interface TemporaryPause {
  id: string;
  company_id: string;
  employee_id: string;
  work_date: string;
  started_at: string;
  ended_at: string | null;
  reason: string | null;
  employee_name?: string | null;
}

export interface CallQueueCall {
  id: string;
  company_id: string;
  booking_id: string;
  employee_id: string | null;
  service_point_id: string | null;
  service_point_name: string;
  client_name: string | null;
  attendance_code: string | null;
  work_date: string;
  status: "called" | "superseded";
  origin: "auto" | "manual";
  called_at: string;
}

/** Ocupação ativa de um PA no dia (null = livre). */
export function activeAssignmentForPoint(
  assignments: readonly ServicePointAssignment[],
  servicePointId: string,
  workDate: string,
): ServicePointAssignment | null {
  return (
    assignments.find(
      (a) =>
        a.status === "active" &&
        a.work_date === workDate &&
        a.service_point_id === servicePointId,
    ) ?? null
  );
}

/** PA ativo do funcionário no dia (null = ainda não escolheu). */
export function activeAssignmentForEmployee(
  assignments: readonly ServicePointAssignment[],
  employeeId: string,
  workDate: string,
): ServicePointAssignment | null {
  return (
    assignments.find(
      (a) =>
        a.status === "active" &&
        a.work_date === workDate &&
        a.employee_id === employeeId,
    ) ?? null
  );
}

export interface ClaimCheck {
  ok: boolean;
  /** Motivo em português quando não pode (mesmo texto das RPCs). */
  reason: string | null;
}

/**
 * Pode escolher este PA agora? Espelho de service_point_claim:
 * só depois da entrada, fora de intervalo/saída, PA ativo e
 * livre (ou já sendo o PA dele — escolher de novo é ok).
 */
export function canClaimServicePoint(input: {
  clockState: ClockState;
  point: Pick<ServicePoint, "id" | "is_active">;
  occupiedByEmployeeId: string | null;
  employeeId: string;
  /** Autônomo não bate ponto: escolher o PA é a presença dele (2318). */
  isAutonomous?: boolean;
}): ClaimCheck {
  if (!input.point.is_active) {
    return { ok: false, reason: "Este ponto de atendimento está desativado." };
  }
  if (!input.isAutonomous && input.clockState === "not_arrived") {
    return {
      ok: false,
      reason:
        "Bata o ponto de entrada antes de escolher o ponto de atendimento.",
    };
  }
  if (!input.isAutonomous && input.clockState === "on_break") {
    return {
      ok: false,
      reason:
        "Você está em intervalo. Ao voltar, escolha um ponto de atendimento livre.",
    };
  }
  if (!input.isAutonomous && input.clockState === "left") {
    return { ok: false, reason: "Você já bateu a saída de hoje." };
  }
  if (
    input.occupiedByEmployeeId &&
    input.occupiedByEmployeeId !== input.employeeId
  ) {
    return { ok: false, reason: "Este ponto já está ocupado por outro funcionário." };
  }
  return { ok: true, reason: null };
}

/** Pausa temporária ativa do funcionário no dia (null = sem pausa). */
export function activeTemporaryPause(
  pauses: readonly TemporaryPause[],
  employeeId: string,
  workDate: string,
): TemporaryPause | null {
  return (
    pauses.find(
      (p) =>
        p.employee_id === employeeId &&
        p.work_date === workDate &&
        !p.ended_at,
    ) ?? null
  );
}

/**
 * Efeito da pausa temporária sobre o PA: nenhum. O funcionário
 * mantém o PA (o cliente do atendimento atual continua com ele)
 * e nenhum próximo é chamado por causa da pausa.
 */
export function temporaryPauseEffect(input: {
  assignment: ServicePointAssignment | null;
}): { keepsServicePoint: boolean; callsNext: boolean } {
  return { keepsServicePoint: input.assignment !== null, callsNext: false };
}

/**
 * A chamada automática pode acontecer? Só com painel ligado na
 * empresa, funcionário com PA escolhido e fora de pausa
 * temporária. (Chamada manual é decisão de quem chama e não
 * passa por aqui.)
 */
export function canAutoCall(input: {
  panelEnabled: boolean;
  hasServicePoint: boolean;
  onTemporaryPause: boolean;
}): boolean {
  return input.panelEnabled && input.hasServicePoint && !input.onTemporaryPause;
}

export interface QueueBooking {
  id: string;
  employee_id: string | null;
  booking_date: string; // YYYY-MM-DD
  booking_time?: string | null; // HH:mm[:ss]
  booking_status: string;
  checked_in_at?: string | null;
  checked_out_at?: string | null;
}

/**
 * Fila do funcionário em ordem de chamada: presença registrada,
 * agendamento ainda aberto, hoje, ainda não chamado; ordem de
 * horário do agendamento e depois de chegada.
 */
export function queueForEmployee<T extends QueueBooking>(
  bookings: readonly T[],
  input: {
    employeeId: string;
    workDate: string;
    calledBookingIds: ReadonlySet<string> | readonly string[];
  },
): T[] {
  const called = new Set(input.calledBookingIds);
  return bookings
    .filter(
      (b) =>
        b.employee_id === input.employeeId &&
        b.booking_date === input.workDate &&
        !!b.checked_in_at &&
        !b.checked_out_at &&
        ["pending", "confirmed"].includes(
          String(b.booking_status ?? "").toLowerCase(),
        ) &&
        !called.has(b.id),
    )
    .slice()
    .sort((a, b) => {
      const timeA = a.booking_time ?? "99:99";
      const timeB = b.booking_time ?? "99:99";
      if (timeA !== timeB) return timeA < timeB ? -1 : 1;
      const arrivedA = a.checked_in_at ?? "";
      const arrivedB = b.checked_in_at ?? "";
      if (arrivedA !== arrivedB) return arrivedA < arrivedB ? -1 : 1;
      return 0;
    });
}

/**
 * Fila da empresa inteira para pessoa autorizada (recepção/dono/gestor): todos os profissionais,
 * mesma regra da fila individual (chegada registrada, aberto, hoje,
 * sem saída e ainda não chamado). Sem isso, o dono logado só via a
 * própria fila e o cliente de outro profissional sumia da tela.
 */
export function queueForCompany<T extends QueueBooking>(
  bookings: readonly T[],
  input: {
    workDate: string;
    calledBookingIds: ReadonlySet<string> | readonly string[];
  },
): T[] {
  const called = new Set(input.calledBookingIds);
  return bookings
    .filter(
      (b) =>
        b.booking_date === input.workDate &&
        !!b.checked_in_at &&
        !b.checked_out_at &&
        ["pending", "confirmed"].includes(
          String(b.booking_status ?? "").toLowerCase(),
        ) &&
        !called.has(b.id),
    )
    .slice()
    .sort((a, b) => {
      const timeA = a.booking_time ?? "99:99";
      const timeB = b.booking_time ?? "99:99";
      if (timeA !== timeB) return timeA < timeB ? -1 : 1;
      const arrivedA = a.checked_in_at ?? "";
      const arrivedB = b.checked_in_at ?? "";
      if (arrivedA !== arrivedB) return arrivedA < arrivedB ? -1 : 1;
      return 0;
    });
}

/** Próximo cliente da fila do funcionário (null = fila vazia). */
export function nextInQueue<T extends QueueBooking>(
  bookings: readonly T[],
  input: {
    employeeId: string;
    workDate: string;
    calledBookingIds: ReadonlySet<string> | readonly string[];
  },
): T | null {
  return queueForEmployee(bookings, input)[0] ?? null;
}

/** Hoje no fuso do ponto (America/Sao_Paulo), YYYY-MM-DD. */
export function todayInSaoPaulo(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** Rótulo da chamada no painel: senha quando houver, senão o nome. */
export function callDisplayLabel(
  call: Pick<CallQueueCall, "attendance_code" | "client_name">,
): string {
  const code = call.attendance_code?.trim();
  if (code) return code;
  return call.client_name?.trim() || "Cliente";
}
