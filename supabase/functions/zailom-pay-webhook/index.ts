// ============================================================================
// zailom-pay-webhook — confirmação/estorno dos pagamentos dos clientes
// recebidos pelo Zailom Pay (decisão de Luis, 2026-12-16).
//
// Contrato: docs/zailom-pay-contrato.md.
//   POST { id, type, charge: { id, external_reference, status, paid_at } }
//   Header x-zailom-pay-signature: sha256=<HMAC-SHA256 do corpo cru>
//
// Segurança:
//   - verify_jwt = false (config.toml): quem chama é o Zailom Pay, sem JWT
//     do Supabase. A autenticação é a assinatura HMAC com
//     ZAILOM_PAY_WEBHOOK_SECRET. Sem segredo configurado, recusa tudo (503)
//     em vez de aceitar confirmação sem prova.
//   - Idempotente: cada event_id é gravado uma única vez em
//     zailom_pay_webhook_events (2287); reenvio responde 200 sem reaplicar.
//     A aplicação do status também é idempotente (_shared/zailom-pay-apply).
//   - O repasse é só registrado (mode 'zailom_pay'); o motor de repasse do
//     Booking não transfere de novo. Carteira reflete pelos triggers.
//
// DEPLOY (manual, agente principal):
//   1. Aplicar a migration 2287.
//   2. supabase secrets set ZAILOM_PAY_WEBHOOK_SECRET="<segredo combinado
//      com o Zailom Pay>" (e ZAILOM_PAY_API_URL / ZAILOM_PAY_API_KEY).
//   3. supabase functions deploy zailom-pay-webhook
//      (verify_jwt=false já está no config.toml)
// ============================================================================
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { mapZailomPayStatus, verifyZailomPaySignature } from "../_shared/zailom-pay.ts";
import { applyZailomPayStatus } from "../_shared/zailom-pay-apply.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-zailom-pay-signature",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
    status,
  });
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Método não suportado." }, 405);

  const secret = Deno.env.get("ZAILOM_PAY_WEBHOOK_SECRET");
  if (!(secret ?? "").trim()) {
    console.error("[ZAILOM_PAY_WEBHOOK] ZAILOM_PAY_WEBHOOK_SECRET não configurado; recusando.");
    return json({ error: "Webhook do Zailom Pay não configurado." }, 503);
  }

  const rawBody = await req.text();
  const signatureOk = await verifyZailomPaySignature(
    rawBody,
    req.headers.get("x-zailom-pay-signature"),
    secret,
  );
  if (!signatureOk) {
    console.error("[ZAILOM_PAY_WEBHOOK] Assinatura inválida; recusando.");
    return json({ error: "Assinatura inválida." }, 401);
  }

  let event: any;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return json({ error: "Corpo inválido." }, 400);
  }

  const eventId = String(event?.id ?? "").trim();
  const eventType = String(event?.type ?? "").trim();
  const charge = event?.charge ?? {};
  const chargeId = String(charge?.id ?? "").trim();
  if (!eventId || !chargeId) {
    return json({ error: "Evento sem id ou cobrança sem id." }, 400);
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } },
  );

  // Idempotência: grava o evento antes de aplicar. Se já existia, é
  // reenvio do Pay — responde 200 sem reaplicar nada.
  const { data: eventRow, error: eventError } = await supabase
    .from("zailom_pay_webhook_events")
    .insert({
      event_id: eventId,
      event_type: eventType || "unknown",
      charge_id: chargeId,
      payload: event,
    })
    .select("id")
    .single();
  if (eventError) {
    if (String(eventError.code) === "23505") {
      return json({ received: true, duplicate: true });
    }
    console.error("[ZAILOM_PAY_WEBHOOK] Falha ao gravar evento:", eventError.message);
    return json({ error: "Falha ao registrar o evento." }, 500);
  }

  try {
    const { data: paymentRow } = await supabase
      .from("booking_payments")
      .select("id, booking_id, company_id, provider, provider_payment_id, status, amount, metadata")
      .eq("provider", "zailom_pay")
      .eq("provider_payment_id", chargeId)
      .maybeSingle();

    if (!paymentRow) {
      // Cobrança desconhecida neste Booking: registra e responde 200 para o
      // Pay não ficar reenviando; nada é confirmado sem pagamento local.
      await supabase
        .from("zailom_pay_webhook_events")
        .update({ processed_at: new Date().toISOString(), result: "payment_not_found" })
        .eq("id", eventRow.id);
      console.warn(`[ZAILOM_PAY_WEBHOOK] Cobrança ${chargeId} sem pagamento local.`);
      return json({ received: true, payment_not_found: true });
    }

    const newStatus = mapZailomPayStatus(String(charge?.status ?? ""));
    let result = "ignored_status";
    if (newStatus && newStatus !== "pending") {
      const applied = await applyZailomPayStatus(
        supabase,
        paymentRow,
        newStatus,
        charge?.paid_at ?? null,
      );
      result = applied.applied
        ? `applied:${applied.previousStatus}->${applied.newStatus}`
        : `noop:${applied.previousStatus}->${applied.newStatus}`;
    }

    await supabase
      .from("zailom_pay_webhook_events")
      .update({
        booking_payment_id: paymentRow.id,
        processed_at: new Date().toISOString(),
        result,
      })
      .eq("id", eventRow.id);

    console.info(`[ZAILOM_PAY_WEBHOOK] ${eventType} charge=${chargeId} result=${result}`);
    return json({ received: true, result });
  } catch (e) {
    // Erro ao aplicar: apaga o registro do evento para o reenvio do Pay
    // poder tentar de novo (senão a idempotência travaria a confirmação).
    await supabase.from("zailom_pay_webhook_events").delete().eq("id", eventRow.id);
    console.error("[ZAILOM_PAY_WEBHOOK] Erro ao aplicar evento:", (e as Error)?.message);
    return json({ error: "Falha ao aplicar o evento." }, 500);
  }
});
