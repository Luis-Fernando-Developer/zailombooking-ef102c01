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
import { localExternalReference, mapZailomPayStatus, normalizeKycStatus, payEnvironment, verifyZailomPaySignature, zailomPayChargeMismatch, zailomPayConfigFromEnv } from "../_shared/zailom-pay.ts";
import { applyZailomPayStatus } from "../_shared/zailom-pay-apply.ts";
import { cancelBookingWithRefund } from "../_shared/booking-cancel.ts";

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
  // Evento de recebedor/KYC: { type: "recipient.kyc_updated",
  // recipient: { participant_id, recipient_id, kyc_status, simulation } }
  const recipientEvent = event?.recipient ?? null;
  const isRecipientEvent = /^(recipient|kyc)[._]/.test(eventType) || !!recipientEvent;
  if (!eventId || (!chargeId && !isRecipientEvent)) {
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
      charge_id: chargeId || String(recipientEvent?.participant_id ?? recipientEvent?.participantId ?? "recipient"),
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
    if (isRecipientEvent) {
      const participantId = String(
        recipientEvent?.participant_id ?? recipientEvent?.participantId ?? "",
      ).trim();
      const recipientId = String(
        recipientEvent?.recipient_id ?? recipientEvent?.recipientId ??
          recipientEvent?.external_recipient_id ?? "",
      ).trim();
      const simulated = recipientEvent?.simulation === true;
      let status = normalizeKycStatus(
        recipientEvent?.kyc_status ?? recipientEvent?.kycStatus ?? recipientEvent?.status,
      );
      // Simulação nunca aprova: pendente até confirmação real.
      if (simulated && status === "approved") status = "pending";
      const config = zailomPayConfigFromEnv((name) => Deno.env.get(name));
      const patch: Record<string, unknown> = {
        zailom_pay_kyc_status: status,
        zailom_pay_kyc_simulated: simulated,
        zailom_pay_environment: config ? payEnvironment(config) : null,
        zailom_pay_kyc_updated_at: new Date().toISOString(),
      };
      if (recipientId) patch.zailom_pay_recipient_id = recipientId;
      let updated = 0;
      for (const table of ["company_payment_settings", "company_partners", "employee_payment_settings"]) {
        // Mesmo titular em vários papéis: status sincronizado em todos
        // os cadastros com o mesmo recebedor do provedor.
        const column = participantId ? "zailom_pay_participant_id" : "zailom_pay_recipient_id";
        const value = participantId || recipientId;
        if (!value) break;
        const { data: rows, error } = await supabase.from(table)
          .update(patch).eq(column, value).select("recipient_document");
        if (error) throw new Error(`recipient_update_failed:${table}:${error.message}`);
        updated += rows?.length ?? 0;
        const documents = [...new Set((rows ?? []).map((r: any) => r.recipient_document).filter(Boolean))];
        for (const document of documents) {
          await supabase.from(table).update(patch).eq("recipient_document", document);
        }
      }
      // Propaga também para os outros papéis do mesmo documento.
      if (participantId || recipientId) {
        const docs = new Set<string>();
        for (const table of ["company_payment_settings", "company_partners", "employee_payment_settings"]) {
          const { data: rows } = await supabase.from(table)
            .select("recipient_document")
            .eq(participantId ? "zailom_pay_participant_id" : "zailom_pay_recipient_id",
              participantId || recipientId);
          for (const r of rows ?? []) if (r.recipient_document) docs.add(r.recipient_document);
        }
        for (const table of ["company_payment_settings", "company_partners", "employee_payment_settings"]) {
          for (const document of docs) {
            await supabase.from(table).update(patch).eq("recipient_document", document);
          }
        }
      }
      await supabase.from("zailom_pay_webhook_events")
        .update({ processed_at: new Date().toISOString(), result: `recipient_kyc:${status}:${updated}` })
        .eq("id", eventRow.id);
      return json({ received: true, result: `recipient_kyc:${status}` });
    }

    const { data: paymentRow, error: paymentError } = await supabase
      .from("booking_payments")
      .select("id, booking_id, company_id, provider, provider_payment_id, status, amount, external_reference, metadata")
      .eq("provider", "zailom_pay")
      .eq("provider_payment_id", chargeId)
      .maybeSingle();
    if (paymentError) throw new Error(`payment_lookup_failed:${paymentError.message}`);

    if (!paymentRow) {
      // Cobrança desconhecida neste Booking pode ser webhook chegando antes
      // do registro local da cobrança: apaga o evento e responde 500 para o
      // Pay reenviar depois, em vez de consumir o evento com 200 e perder
      // a confirmação para sempre.
      const { error: deleteError } = await supabase
        .from("zailom_pay_webhook_events").delete().eq("id", eventRow.id);
      if (deleteError) console.error("[ZAILOM_PAY_WEBHOOK] Falha ao apagar evento desconhecido:", deleteError.message);
      console.warn(`[ZAILOM_PAY_WEBHOOK] Cobrança ${chargeId} sem pagamento local; pedindo reenvio.`);
      return json({ error: "Pagamento local ainda não encontrado; reenvie o evento." }, 500);
    }

    // Valor e referência do evento precisam bater com o pagamento local.
    // Divergência não confirma: registra no log, apaga o evento e responde
    // erro retryável para o Pay reenviar (ou a divergência ser corrigida).
    const chargeAmount = Number(charge?.amount);
    const mismatch = zailomPayChargeMismatch(
      {
        amount: Number.isFinite(chargeAmount) ? chargeAmount : null,
        external_reference: typeof charge?.external_reference === "string" ? charge.external_reference : null,
      },
      {
        amount: Number(paymentRow.amount ?? 0),
        externalReference: localExternalReference(paymentRow),
      },
    );
    if (mismatch) {
      console.error(`[ZAILOM_PAY_WEBHOOK] Charge mismatch (${mismatch}) charge=${chargeId} event=${eventId}`);
      const { error: deleteError } = await supabase
        .from("zailom_pay_webhook_events").delete().eq("id", eventRow.id);
      if (deleteError) console.error("[ZAILOM_PAY_WEBHOOK] Falha ao apagar evento divergente:", deleteError.message);
      return json({ error: "Cobrança divergente do pagamento local; reenvie o evento." }, 500);
    }

    const newStatus = mapZailomPayStatus(String(charge?.status ?? ""));
    let result = "ignored_status";
    // Estorno PARCIAL (política de cancelamento/falta): cobrança segue
    // paga; só registra o parcial. Nunca marca refunded (zeraria o retido).
    if (String(eventType).toLowerCase() === "charge.partially_refunded") {
      const refund = (event as any)?.refund ?? charge?.refund ?? {};
      const refundedAmt = Number(refund.total_refunded_amount ?? refund.amount ?? 0);
      const retainedAmt = Math.max(0, Number(paymentRow.amount ?? 0) - refundedAmt);
      await supabase.from("booking_payments").update({
        refund_status: "partially_refunded",
        refund_amount: refundedAmt || null,
        retained_amount: retainedAmt,
        partial_refunded_at: new Date().toISOString(),
        refund_error: null, refund_next_attempt_at: null, refund_claimed_until: null,
      }).eq("id", paymentRow.id);
      if (paymentRow.booking_id) {
        await supabase.from("bookings").update({
          refund_status: "partially_refunded", refund_error: null,
          refund_updated_at: new Date().toISOString(),
        }).eq("id", paymentRow.booking_id);
      }
      result = "applied:partially_refunded";
    } else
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
      // Corrida: cliente pagou depois de cancelar (Pix atrasado). O
      // dinheiro entrou num agendamento cancelado: pede o estorno já,
      // pela mesma chave idempotente do cancelamento.
      if (newStatus === "confirmed" && paymentRow.booking_id) {
        const { data: bk } = await supabase.from("bookings")
          .select("booking_status").eq("id", paymentRow.booking_id).maybeSingle();
        if (["cancelled", "canceled"].includes(String(bk?.booking_status ?? "").toLowerCase())) {
          let cfg = null;
          try { cfg = zailomPayConfigFromEnv((n) => Deno.env.get(n)); } catch { /* fica falho/visível */ }
          const refund = await cancelBookingWithRefund(supabase, cfg, {
            bookingId: paymentRow.booking_id, reason: "Pagamento confirmado após o cancelamento",
          });
          result += `:refund_${refund.refund_status ?? "none"}`;
        }
      }
    }

    const { error: updateError } = await supabase
      .from("zailom_pay_webhook_events")
      .update({
        booking_payment_id: paymentRow.id,
        processed_at: new Date().toISOString(),
        result,
      })
      .eq("id", eventRow.id);
    if (updateError) throw new Error(`event_update_failed:${updateError.message}`);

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
