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

async function invoke(action: string, bookingId: string, reason?: string): Promise<CancelBookingResult> {
  const { data, error } = await supabase.functions.invoke("booking-cancel", {
    body: { action, booking_id: bookingId, reason: reason ?? null },
  });
  if (error) {
    let message = "Não foi possível cancelar agora. Tente novamente.";
    try {
      const ctx = (error as any)?.context;
      const body = ctx ? await ctx.json() : null;
      if (body?.error) message = body.error;
    } catch { /* mantém mensagem padrão */ }
    throw new Error(message);
  }
  if ((data as any)?.error) throw new Error((data as any).error);
  return (data as any).data as CancelBookingResult;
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
