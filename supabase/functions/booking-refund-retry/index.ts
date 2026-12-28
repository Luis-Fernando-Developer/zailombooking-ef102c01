// booking-refund-retry — tentativa automática do estorno online.
// Cron a cada 1 minuto com header x-cron-secret = REFUND_CRON_SECRET
// (verify_jwt=false; sem o segredo, 401). O ritmo real quem manda é o
// backoff gravado em booking_payments.refund_next_attempt_at
// (1m, 5m, 15m, 30m, 1h, 2h, 4h, 6h com jitter) — o cron de 1 minuto
// só acorda e pega o que venceu, lote pequeno, com claim/lease no
// banco (claim_due_refund_retries, SKIP LOCKED). Idempotência: mesma
// chave enquanto processing/desconhecido; chave nova só após failed
// provado (regra em _shared/booking-cancel.ts). Sem duplicar estorno.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { zailomPayConfigFromEnv } from "../_shared/zailom-pay.ts";
import { cancelBookingWithRefund, refundOrphanPayment } from "../_shared/booking-cancel.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Método não permitido." }, 405);
  const secret = (Deno.env.get("REFUND_CRON_SECRET") ?? "").trim();
  const given = req.headers.get("x-cron-secret") ?? "";
  const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!secret || (given !== secret && bearer !== (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""))) {
    return json({ error: "Não autorizado." }, 401);
  }
  try {
    const url = Deno.env.get("SUPABASE_URL") ?? "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!url || !serviceKey) throw new Error("supabase_env_missing");
    const admin = createClient(url, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });

    let config = null;
    try {
      config = zailomPayConfigFromEnv((n) => Deno.env.get(n));
    } catch (e) {
      console.error("[REFUND_RETRY] config Pay:", (e as Error).message);
    }

    const { data: claimed, error } = await admin.rpc("claim_due_refund_retries", { p_limit: 5 });
    if (error) throw new Error(`Falha ao buscar estornos vencidos: ${error.message}`);
    const bookingIds = [...new Set((claimed ?? []).map((r: any) => r.booking_id).filter(Boolean))];
    const orphanPaymentIds = [...new Set((claimed ?? []).filter((r: any) => !r.booking_id).map((r: any) => r.payment_id).filter(Boolean))];

    let refunded = 0, processing = 0, failed = 0, errors = 0;
    for (const paymentId of orphanPaymentIds) {
      try {
        const result = await refundOrphanPayment(admin, config, { paymentId });
        if (result.refund_status === "refunded") refunded++;
        else if (result.refund_status === "failed") failed++;
        else processing++;
      } catch (e) {
        errors++;
        console.error("[REFUND_RETRY] orphan", paymentId, (e as Error).message);
      }
    }
    for (const bookingId of bookingIds) {
      try {
        const result = await cancelBookingWithRefund(admin, config, { bookingId });
        if (result.refund_status === "refunded") refunded++;
        else if (result.refund_status === "failed") failed++;
        else processing++;
      } catch (e) {
        errors++;
        console.error("[REFUND_RETRY]", bookingId, (e as Error).message);
      }
    }
    return json({ ok: true, claimed: bookingIds.length + orphanPaymentIds.length, refunded, processing, failed, errors });
  } catch (e: any) {
    console.error("[REFUND_RETRY]", e?.message);
    return json({ error: "Não foi possível processar as tentativas de estorno agora." }, 500);
  }
});
