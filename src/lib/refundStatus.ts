import { supabase } from "@/lib/supabaseClient";

// Estado do estorno de um agendamento cancelado (migration 2384).
// requested/processing/failed = estorno online ainda não provado;
// refunded = devolvido pelo Zailom Pay; manual = pago no local,
// devolução manual com a empresa (nunca fingir estorno online).
export type RefundStatus =
  | "requested" | "processing" | "refunded" | "failed"
  | "manual" | "manual_returned" | null | undefined;

export const REFUND_LABEL: Record<string, string> = {
  requested: "Estorno solicitado",
  processing: "Estorno em processamento",
  refunded: "Estorno realizado",
  failed: "Estorno falhou — tentar novamente",
  manual: "Devolução no local pendente",
  manual_returned: "Devolução no local confirmada",
};

export function refundLabel(status: RefundStatus): string | null {
  return status ? REFUND_LABEL[status] ?? null : null;
}

export interface CancelBookingResult {
  booking_id: string;
  booking_status: string;
  refund_status: RefundStatus;
  refund_message: string;
  already_cancelled: boolean;
}

async function invokeOnce(action: string, bookingId: string, reason?: string) {
  const { data, error } = await supabase.functions.invoke("booking-cancel", {
    body: { action, booking_id: bookingId, reason: reason ?? null },
  });
  if (!error) return { data, status: 200, message: null as string | null };
  // A função responde { error } em português; o gateway (JWT vencido)
  // responde { code, message: "Invalid JWT" } — sem ler message/code,
  // a tela mostrava só o genérico e a 1ª tentativa parecia defeito do
  // cancelamento quando era a sessão.
  let status = Number((error as any)?.context?.status ?? 0);
  let message: string | null = null;
  try {
    const ctx = (error as any)?.context;
    const body = ctx ? await ctx.clone().json() : null;
    if (body?.error) message = body.error;
    else if (status === 401 || /invalid jwt|jwt expired/i.test(String(body?.message ?? ""))) {
      message = "Sua sessão expirou. Entre novamente e tente cancelar outra vez.";
    } else if (body?.message) message = body.message;
  } catch { /* mantém mensagem padrão abaixo */ }
  if (!status && /failed to fetch|network/i.test(String((error as any)?.message ?? ""))) {
    message = "Sem conexão com o servidor agora. Confira a internet e tente novamente.";
  }
  return { data: null, status, message };
}

async function invoke(action: string, bookingId: string, reason?: string): Promise<CancelBookingResult> {
  let r = await invokeOnce(action, bookingId, reason);
  if (r.status === 401) {
    // Sessão vencida: renova uma vez e repete a mesma chamada
    // idempotente — cancelar de novo não duplica estorno.
    const { data: refreshed } = await supabase.auth.refreshSession().catch(() => ({ data: null }));
    if (refreshed?.session) r = await invokeOnce(action, bookingId, reason);
  }
  if (r.message || !r.data) {
    throw new Error(r.message ?? "Não foi possível cancelar agora. Tente novamente.");
  }
  if ((r.data as any)?.error) throw new Error((r.data as any).error);
  return (r.data as any).data as CancelBookingResult;
}

/** Cancela pelo caminho central: estorno online automático quando pago
 * online; devolução manual sinalizada quando pago no local. */
export const cancelBookingWithRefund = (bookingId: string, reason?: string) =>
  invoke("cancel", bookingId, reason);

/** Tenta o estorno de novo (mesma chave idempotente no servidor). */
export const retryBookingRefund = (bookingId: string) =>
  invoke("retry_refund", bookingId);

/** Empresa confirma que devolveu o pagamento feito no local. */
export const confirmManualRefundReturned = (bookingId: string) =>
  invoke("manual_returned", bookingId);
