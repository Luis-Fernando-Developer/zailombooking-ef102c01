// Verificação ATIVA no Zailom Pay (não depende do webhook chegar).
// Pagamento de cliente é só pelo Zailom Pay; pagamento antigo de outro
// provider responde só pelo estado local, sem consultar gateway nenhum.
// Roda no Supabase externo do projeto — nenhuma dependência de infra Lovable.
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  getZailomPayCharge,
  mapZailomPayStatus,
  zailomPayConfigFromEnv,
} from "../_shared/zailom-pay.ts";
import { applyZailomPayStatus } from "../_shared/zailom-pay-apply.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-retry-count, traceparent, tracestate, baggage",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
};

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status,
    });

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } },
    );

    const authHeader = req.headers.get("Authorization") ?? "";
    const jwt = authHeader.replace(/^Bearer\s+/i, "").trim();
    const serviceRoleKey = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();
    const isTrustedInternalCall = Boolean(serviceRoleKey && jwt === serviceRoleKey);

    if (!jwt) return json({ error: "Sessão não autenticada." }, 401);

    if (!isTrustedInternalCall) {
      const { data: authData, error: authError } = await supabase.auth.getUser(jwt);
      if (authError || !authData?.user) {
        console.error("[BOOKING_STATUS] Auth error:", authError?.message);
        return json({ error: "Sessão inválida ou expirada." }, 401);
      }
    }

    const body = await req.json().catch(() => ({}));
    let booking_id = body?.booking_id ?? null;
    const payment_id = body?.payment_id ?? null;

    let paymentRow: any = null;

    // O identificador retornado ao checkout é o da cobrança no Zailom Pay.
    // Mantemos fallback por asaas_id e UUID interno só para leitura
    // histórica de pagamentos antigos; nada é consultado em gateway.
    if (payment_id) {
      const selectFields = "id, booking_id, company_id, asaas_id, provider_payment_id, provider, status, amount, metadata"
      let genericQuery = supabase.from("booking_payments").select(selectFields).eq("provider_payment_id", payment_id)
      if (body?.provider) genericQuery = genericQuery.eq("provider", String(body.provider).toLowerCase())
      const { data: genericRow } = await genericQuery.maybeSingle()
      let row = genericRow
      // asaas_id é uma coluna UUID em bancos legados. Só consultar esse
      // campo quando o identificador recebido também tiver formato UUID.
      const isInternalPaymentUuid =
        typeof payment_id === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payment_id);

      if (!row && isInternalPaymentUuid) {
        const { data: legacyRow } = await supabase
          .from("booking_payments").select(selectFields)
          .eq("asaas_id", payment_id).maybeSingle()
        row = legacyRow
      }

      if (!row && isInternalPaymentUuid) {
        const { data: internalRow } = await supabase
          .from("booking_payments").select(selectFields)
          .eq("id", payment_id).maybeSingle()
        row = internalRow
      }
      paymentRow = row ?? null
      booking_id = paymentRow?.booking_id ?? booking_id
    }

    if (!booking_id && !paymentRow && !payment_id) {
      return json({ error: "booking_id ou payment_id é obrigatório" }, 400);
    }

    // 1) Estado atual no banco (fonte de verdade local)
    let local: Record<string, any> = {};
    if (booking_id) {
      const { data: statusRow } = await supabase.rpc("check_booking_payment_status", {
        _booking_id: booking_id,
      });
      local = (statusRow ?? {}) as Record<string, any>;
      // Zailom Pay confirmado localmente ainda passa pela consulta/apply
      // abaixo: é idempotente e garante o registro do repasse se a
      // primeira aplicação parou no meio.
      if (local.is_paid && String(paymentRow?.provider || "").toLowerCase() !== "zailom_pay") {
        return json({ is_paid: true, source: "db", ...local });
      }
    }

    const providerPaymentId: string | null = paymentRow?.provider_payment_id ?? local.provider_payment_id ?? payment_id ?? null;
    const provider = String(paymentRow?.provider || body?.provider || "").toLowerCase() || null;
    const localIsPaid = Boolean(local.is_paid) ||
      ["confirmed", "paid", "received"].includes(String(paymentRow?.status ?? "").toLowerCase());

    // Pagamento antigo de outro provider (ou sem cobrança no Pay para
    // consultar): só o estado local. Não há gateway para consultar e o
    // motor de repasse antigo não existe mais.
    if (provider !== "zailom_pay" || !paymentRow || !providerPaymentId) {
      return json({
        ...local,
        is_paid: localIsPaid,
        source: "db",
        provider,
        payment_status: local.payment_status ?? paymentRow?.status ?? null,
      });
    }

    // Pagamento pelo Zailom Pay: consulta o Pay (o webhook é o caminho
    // principal; isto cobre o polling enquanto ele não chega) e aplica
    // pela mesma função idempotente do webhook, que confirma/estorna e
    // registra o repasse já dividido pelo Pay.
    const payConfig = zailomPayConfigFromEnv((name) => Deno.env.get(name));
    if (!payConfig) {
      return json({ ...local, is_paid: localIsPaid, source: "db", provider: "zailom_pay" });
    }
    try {
      const charge = await getZailomPayCharge(payConfig, providerPaymentId);
      const mapped = mapZailomPayStatus(charge.status);
      let applied = false;
      if (mapped && mapped !== "pending") {
        const res = await applyZailomPayStatus(
          supabase,
          paymentRow,
          mapped,
          (charge.raw as any)?.paid_at ?? null,
        );
        applied = res.applied;
      }
      return json({
        is_paid: mapped ? mapped === "confirmed" : localIsPaid,
        source: "zailom_pay",
        provider: "zailom_pay",
        transaction_status: charge.status,
        booking_status: local.booking_status,
        payment_status: mapped === "confirmed" ? "confirmed" : (local.payment_status ?? paymentRow.status),
        applied,
      });
    } catch (e) {
      // Pay fora do ar não confirma nada e não derruba o polling.
      console.error("[BOOKING_STATUS] Zailom Pay indisponível:", (e as Error)?.message);
      return json({
        ...local,
        is_paid: localIsPaid,
        source: "db",
        provider: "zailom_pay",
        error: (e as Error)?.message,
      });
    }
  } catch (error: any) {
    console.error("[BOOKING_STATUS] Error:", error?.message);
    // Nunca derruba o polling do front.
    return json({ is_paid: false, error: error?.message ?? "erro" }, 200);
  }
});