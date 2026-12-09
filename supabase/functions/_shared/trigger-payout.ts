// Disparo best-effort do motor de repasse (process-autonomous-payout).
//
// Uso: import { triggerAutonomousPayout } from "../_shared/trigger-payout.ts";
//
// Chamado pelas funções que confirmam um pagamento (booking-payment-status
// e asaas-webhook) logo depois de persistirem a confirmação no banco, e
// somente na transição para confirmado — nunca em polls/retornos de um
// pagamento que já estava confirmado, para não criar repasses para
// agendamentos confirmados antes deste recurso existir.
//
// A função nunca lança exceção e nunca deve falhar a confirmação do
// pagamento: se o disparo falhar (rede, função indisponível, etc.), o erro
// é apenas registrado em log e devolvido no resultado. O repasse em si é
// idempotente dentro de process-autonomous-payout (trava por booking_id),
// então disparos repetidos para o mesmo agendamento não duplicam o repasse.

export interface PayoutTriggerResult {
  triggered: boolean;
  ok?: boolean;
  status?: number;
  payoutStatus?: string;
  message?: string;
  error?: string;
}

export async function triggerAutonomousPayout(
  supabaseUrl: string,
  serviceRoleKey: string,
  bookingId: string,
  logPrefix: string,
): Promise<PayoutTriggerResult> {
  if (!supabaseUrl || !serviceRoleKey || !bookingId) {
    return { triggered: false, error: "parâmetros insuficientes para disparar o repasse" };
  }

  try {
    const res = await fetch(
      `${supabaseUrl.replace(/\/$/, "")}/functions/v1/process-autonomous-payout`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // process-autonomous-payout usa verify_jwt padrão (true): a chamada
          // interna precisa do service_role key como Bearer e como apikey,
          // mesmo padrão usado por send-booking-reminders.
          Authorization: `Bearer ${serviceRoleKey}`,
          apikey: serviceRoleKey,
        },
        body: JSON.stringify({ booking_id: bookingId }),
      },
    );

    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const payout = body?.payout as Record<string, unknown> | undefined;

    if (!res.ok) {
      console.error(
        `[${logPrefix}] disparo do repasse falhou (HTTP ${res.status}):`,
        (body as any)?.error ?? body,
      );
      return {
        triggered: true,
        ok: false,
        status: res.status,
        error: String((body as any)?.error ?? `HTTP ${res.status}`),
      };
    }

    console.info(
      `[${logPrefix}] repasse disparado para booking ${bookingId}:`,
      payout?.status ?? (body as any)?.message ?? "ok",
    );
    return {
      triggered: true,
      ok: true,
      status: res.status,
      payoutStatus: payout ? String(payout.status ?? "") : undefined,
      message: (body as any)?.message ? String((body as any).message) : undefined,
      error: (body as any)?.error ? String((body as any).error) : undefined,
    };
  } catch (e) {
    // Best-effort: falha de rede nunca derruba a confirmação do pagamento.
    console.error(
      `[${logPrefix}] erro ao disparar repasse para booking ${bookingId}:`,
      (e as Error)?.message,
    );
    return { triggered: true, ok: false, error: (e as Error)?.message ?? "erro de rede" };
  }
}
