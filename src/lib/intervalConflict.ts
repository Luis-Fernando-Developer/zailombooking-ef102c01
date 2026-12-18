// =====================================================================
// Conflito intervalo x atendimento (2296, desenho aprovado por Luis
// em 2026-12-17).
//
// Regra: o intervalo programado do funcionário NÃO encolhe. Se o
// atendimento anterior invade o início do intervalo (termina depois
// do previsto, ou já estava agendado para invadir), o intervalo
// inteiro é empurrado para frente mantendo a duração, e o próximo
// cliente que cair dentro do intervalo empurrado ganha uma nova
// previsão de atendimento (o retorno do funcionário, com cascata
// para os clientes seguintes).
//
// Exemplo do Luis: cliente 10:30 deveria terminar 10:55, termina
// 11:15; intervalo de 1h programado 11:00-12:00 vira 11:15-12:15;
// próximo cliente às 12:00 passa a ter previsão 12:15.
//
// Este módulo é PURO (sem supabase, sem relógio próprio): recebe os
// atendimentos do dia, o intervalo programado e "agora" em minutos
// desde a meia-noite, e devolve os conflitos. Quem busca os dados e
// dispara aviso é o componente IntervalConflictAlerts.
// =====================================================================

export type IntervalBookingStatus =
  | "pending"
  | "confirmed"
  | "completed"
  | "cancelled"
  | "no_show"
  | string;

export interface IntervalBookingInput {
  id: string;
  /** Início agendado, minutos desde a meia-noite (ex.: 10:30 = 630). */
  startMinutes: number;
  /** Duração prevista do serviço, em minutos. */
  durationMinutes: number;
  status: IntervalBookingStatus;
  /**
   * Fim REAL do atendimento, quando conhecido (ex.: hora em que foi
   * marcado como concluído). Null/undefined = usa o fim previsto, ou
   * "agora" se o atendimento ainda está em andamento além do previsto.
   */
  actualEndMinutes?: number | null;
}

export interface BreakWindow {
  /** Início programado do intervalo, minutos desde a meia-noite. */
  startMinutes: number;
  /** Fim programado (retorno) do intervalo, minutos desde a meia-noite. */
  endMinutes: number;
}

export interface IntervalConflict {
  /** Atendimento que invadiu o intervalo (o que atrasou). */
  causingBookingId: string;
  /** Cliente afetado: cai dentro do intervalo empurrado. */
  affectedBookingId: string;
  /** Fim previsto do atendimento que atrasou. */
  causingScheduledEndMinutes: number;
  /** Fim real/estimado do atendimento que atrasou. */
  causingEffectiveEndMinutes: number;
  /** Intervalo como programado na escala. */
  scheduledBreakStartMinutes: number;
  scheduledBreakEndMinutes: number;
  /** Duração do intervalo (não encolhe). */
  breakDurationMinutes: number;
  /** Intervalo empurrado: começa quando o atendimento termina. */
  pushedBreakStartMinutes: number;
  /** Retorno empurrado do funcionário. */
  pushedReturnMinutes: number;
  /** Quantos minutos o retorno atrasou em relação ao programado. */
  delayMinutes: number;
  /** Horário original do cliente afetado. */
  affectedOriginalStartMinutes: number;
  /** Nova previsão de atendimento do cliente afetado. */
  affectedForecastStartMinutes: number;
  /** Razão legível para a tela da recepcionista. */
  reason: string;
}

const ACTIVE_STATUSES = new Set(["pending", "confirmed"]);
const CAUSING_STATUSES = new Set(["pending", "confirmed", "completed"]);

export function hhmmToMinutes(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = String(value).match(/(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 47 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export function minutesToHHMM(totalMinutes: number): string {
  const normalized = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const hours = Math.floor(normalized / 60);
  const minutes = normalized % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

/**
 * Fim real/estimado de um atendimento:
 * - fim real conhecido manda;
 * - atendimento ativo que já começou e passou do fim previsto sem
 *   ser concluído está "ainda em atendimento": fim estimado = agora
 *   (e cresce enquanto não concluir — por isso a detecção roda de
 *   novo a cada abertura/atualização da tela);
 * - nos demais casos, o fim previsto.
 * Nunca devolve menos que o fim previsto: concluir antes não
 * antecipa o intervalo (o funcionário sai no horário programado).
 */
export function effectiveEndMinutes(
  booking: IntervalBookingInput,
  nowMinutes: number,
): number {
  const scheduledEnd = booking.startMinutes + Math.max(0, booking.durationMinutes);
  let end = scheduledEnd;
  if (booking.actualEndMinutes != null) {
    end = Math.max(end, booking.actualEndMinutes);
  }
  const status = String(booking.status ?? "").toLowerCase();
  if (
    ACTIVE_STATUSES.has(status) &&
    booking.startMinutes <= nowMinutes &&
    nowMinutes > scheduledEnd
  ) {
    end = Math.max(end, nowMinutes);
  }
  return end;
}

/**
 * Detecta os conflitos de UM funcionário em UM dia.
 *
 * Há conflito quando algum atendimento que começou antes do fim do
 * intervalo programado termina (real/estimado) depois do início do
 * intervalo, empurrando o retorno para depois do horário de algum
 * cliente seguinte ainda ativo. Cliente que só começa depois do
 * retorno empurrado não é afetado; sem cliente afetado, não há
 * alerta (o intervalo só desliza, ninguém espera).
 */
export function detectIntervalConflicts(
  bookings: IntervalBookingInput[],
  breakWindow: BreakWindow | null | undefined,
  nowMinutes: number,
): IntervalConflict[] {
  if (!breakWindow) return [];
  const breakStart = breakWindow.startMinutes;
  // Intervalo que cruza a meia-noite (12x36 noturno): fim no dia
  // seguinte conta como +1440 para a conta fechar.
  const breakEnd =
    breakWindow.endMinutes <= breakStart
      ? breakWindow.endMinutes + 1440
      : breakWindow.endMinutes;
  const breakDuration = breakEnd - breakStart;
  if (breakDuration <= 0) return [];

  const sorted = [...bookings]
    .filter((b) => Number.isFinite(b.startMinutes))
    .sort((a, b) => a.startMinutes - b.startMinutes);

  // Quem invadiu: começou antes de o intervalo programado acabar e
  // termina depois de ele começar. Vale o que invadir mais fundo.
  let causing: IntervalBookingInput | null = null;
  let causingEffectiveEnd = breakStart;
  for (const booking of sorted) {
    const status = String(booking.status ?? "").toLowerCase();
    if (!CAUSING_STATUSES.has(status)) continue;
    if (booking.startMinutes >= breakEnd) continue;
    const end = effectiveEndMinutes(booking, nowMinutes);
    if (end > breakStart && end > causingEffectiveEnd) {
      causing = booking;
      causingEffectiveEnd = end;
    }
  }
  if (!causing) return [];

  const pushedBreakStart = Math.max(breakStart, causingEffectiveEnd);
  const pushedReturn = pushedBreakStart + breakDuration;
  if (pushedReturn <= breakEnd) return [];

  const conflicts: IntervalConflict[] = [];
  // Cascata: o primeiro afetado atende no retorno empurrado; o
  // seguinte, só depois que o anterior terminar, e assim por diante.
  let nextFreeMinutes = pushedReturn;
  for (const booking of sorted) {
    const status = String(booking.status ?? "").toLowerCase();
    if (!ACTIVE_STATUSES.has(status)) continue;
    if (booking.id === causing.id) continue;
    // Só quem estava marcado para depois do início do intervalo
    // programado pode estar "esperando o funcionário voltar dele".
    if (booking.startMinutes < breakStart) continue;
    const forecast = Math.max(booking.startMinutes, nextFreeMinutes);
    if (forecast <= booking.startMinutes) continue;
    conflicts.push({
      causingBookingId: causing.id,
      affectedBookingId: booking.id,
      causingScheduledEndMinutes:
        causing.startMinutes + Math.max(0, causing.durationMinutes),
      causingEffectiveEndMinutes: causingEffectiveEnd,
      scheduledBreakStartMinutes: breakStart,
      scheduledBreakEndMinutes: breakEnd,
      breakDurationMinutes: breakDuration,
      pushedBreakStartMinutes: pushedBreakStart,
      pushedReturnMinutes: pushedReturn,
      delayMinutes: pushedReturn - breakEnd,
      affectedOriginalStartMinutes: booking.startMinutes,
      affectedForecastStartMinutes: forecast,
      reason:
        `Funcionário ainda em intervalo: o atendimento anterior ` +
        `terminou às ${minutesToHHMM(causingEffectiveEnd)} e o intervalo ` +
        `de ${breakDuration} min foi empurrado para ` +
        `${minutesToHHMM(pushedBreakStart)}–${minutesToHHMM(pushedReturn)} ` +
        `(programado ${minutesToHHMM(breakStart)}–${minutesToHHMM(breakEnd)}). ` +
        `Cliente das ${minutesToHHMM(booking.startMinutes)} em espera, ` +
        `nova previsão ${minutesToHHMM(forecast)}.`,
    });
    nextFreeMinutes = forecast + Math.max(0, booking.durationMinutes);
  }
  return conflicts;
}

// ---------------------------------------------------------------------
// Mensagem de aviso ao cliente, configurável pela empresa.
// Campos preenchidos pelo sistema: {nome} {hora} {nova_hora}
// {funcionario} {empresa}. Também aceita {{nome}} etc., no padrão
// dos templates de WhatsApp existentes.
// ---------------------------------------------------------------------

export const DEFAULT_INTERVAL_CONFLICT_MESSAGE =
  "Olá, {nome}! Aqui é da {empresa}. O atendimento anterior do(a) " +
  "{funcionario} atrasou um pouco e ele(a) ainda estará em intervalo " +
  "no seu horário das {hora}. A nova previsão para o seu atendimento " +
  "é {nova_hora}. Você pode esperar até esse horário, remarcar ou " +
  "passar para outro profissional livre — é só responder esta " +
  "mensagem ou falar com a recepção. Desculpe o transtorno!";

export interface IntervalMessageVars {
  nome: string;
  hora: string;
  nova_hora: string;
  funcionario: string;
  empresa: string;
}

export function renderIntervalConflictMessage(
  template: string | null | undefined,
  vars: IntervalMessageVars,
): string {
  const text = (template ?? "").trim() || DEFAULT_INTERVAL_CONFLICT_MESSAGE;
  return text.replace(
    /\{\{?\s*(nome|hora|nova_hora|funcionario|empresa)\s*\}?\}\}?/g,
    (_match, key: keyof IntervalMessageVars) => vars[key] ?? "",
  );
}
