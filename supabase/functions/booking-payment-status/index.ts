// Verificação ATIVA no Zailom Pay (não depende do webhook chegar).
// Pagamento de cliente é só pelo Zailom Pay; pagamento antigo de outro
// provider responde só pelo estado local, sem consultar gateway nenhum.
// Roda no Supabase externo do projeto — nenhuma dependência de infra Lovable.
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  getZailomPayCharge,
  localExternalReference,
  mapZailomPayStatus,
  zailomPayChargeMismatch,
  zailomPayConfigFromEnv,
} from "../_shared/zailom-pay.ts";
import { applyZailomPayStatus } from "../_shared/zailom-pay-apply.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-retry-count, traceparent, tracestate, baggage",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
};

const PAID_STATUSES = ["confirmed", "paid", "received"];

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

    let authUserId: string | null = null;
    if (!isTrustedInternalCall) {
      const { data: authData, error: authError } = await supabase.auth.getUser(jwt);
      if (authError || !authData?.user) {
        console.error("[BOOKING_STATUS] Auth error:", authError?.message);
        return json({ error: "Sessão inválida ou expirada." }, 401);
      }
      authUserId = authData.user.id;
    }

    const body = await req.json().catch(() => ({}));
    let booking_id = body?.booking_id ?? null;
    const payment_id = body?.payment_id ?? null;
    if (!booking_id && !payment_id) {
      return json({ error: "booking_id ou payment_id é obrigatório" }, 400);
    }

    const selectFields = "id, booking_id, company_id, asaas_id, provider_payment_id, provider, status, amount, external_reference, metadata";
    let paymentRow: any = null;

    // O identificador retornado ao checkout é o da cobrança no Zailom Pay.
    // Mantemos fallback por asaas_id e UUID interno só para leitura
    // histórica de pagamentos antigos; nada é consultado em gateway.
    if (payment_id) {
      let genericQuery = supabase.from("booking_payments").select(selectFields).eq("provider_payment_id", payment_id);
      if (body?.provider) genericQuery = genericQuery.eq("provider", String(body.provider).toLowerCase());
      const { data: genericRow, error: genericError } = await genericQuery.maybeSingle();
      if (genericError) throw new Error(`payment_lookup_failed:${genericError.message}`);
      let row = genericRow;
      // asaas_id é uma coluna UUID em bancos legados. Só consultar esse
      // campo quando o identificador recebido também tiver formato UUID.
      const isInternalPaymentUuid =
        typeof payment_id === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payment_id);

      if (!row && isInternalPaymentUuid) {
        const { data: legacyRow, error: legacyError } = await supabase
          .from("booking_payments").select(selectFields)
          .eq("asaas_id", payment_id).maybeSingle();
        if (legacyError) throw new Error(`payment_lookup_failed:${legacyError.message}`);
        row = legacyRow;
      }
      if (!row && isInternalPaymentUuid) {
        const { data: internalRow, error: internalError } = await supabase
          .from("booking_payments").select(selectFields)
          .eq("id", payment_id).maybeSingle();
        if (internalError) throw new Error(`payment_lookup_failed:${internalError.message}`);
        row = internalRow;
      }
      paymentRow = row ?? null;
      if (!paymentRow) return json({ is_paid: false, error: "Pagamento não encontrado.", payment_status: null }, 404);
      if (booking_id && paymentRow.booking_id && String(paymentRow.booking_id) !== String(booking_id)) {
        return json({ is_paid: false, error: "Pagamento não encontrado.", payment_status: null }, 404);
      }
      booking_id = paymentRow.booking_id ?? booking_id;
    } else if (booking_id) {
      // Só booking_id: o pagamento é o mais recente dele.
      const { data: rows, error: rowsError } = await supabase
        .from("booking_payments").select(selectFields)
        .eq("booking_id", booking_id)
        .order("created_at", { ascending: false })
        .limit(1);
      if (rowsError) throw new Error(`payment_lookup_failed:${rowsError.message}`);
      paymentRow = rows?.[0] ?? null;
    }

    // Dono: cliente do pagamento/agendamento ou funcionário da empresa.
    // Sem isso, qualquer usuário logado consultaria (e dispararia a
    // aplicação de status de) pagamento alheio pelo id.
    let bookingRow: any = null;
    if (booking_id) {
      const { data, error } = await supabase
        .from("bookings")
        .select("id, company_id, client_id, booking_status, payment_status")
        .eq("id", booking_id)
        .maybeSingle();
      if (error) throw new Error(`booking_lookup_failed:${error.message}`);
      bookingRow = data;
      if (!bookingRow && !paymentRow) {
        return json({ is_paid: false, error: "Agendamento não encontrado.", payment_status: null }, 404);
      }
    }
    if (!isTrustedInternalCall) {
      const companyId = paymentRow?.company_id ?? bookingRow?.company_id ?? null;
      const clientId = bookingRow?.client_id ?? paymentRow?.metadata?.client_id ?? null;
      let isOwner = false;
      if (clientId && companyId) {
        const { data: ownerClient } = await supabase
          .from("clients").select("id")
          .eq("id", clientId).eq("company_id", companyId).eq("user_id", authUserId ?? "")
          .maybeSingle();
        isOwner = Boolean(ownerClient);
      }
      if (!isOwner && companyId) {
        const { data: staffRow } = await supabase
          .from("employees").select("id")
          .eq("company_id", companyId).eq("user_id", authUserId ?? "")
          .maybeSingle();
        isOwner = Boolean(staffRow);
      }
      if (!isOwner) {
        return json({ is_paid: false, error: "Pagamento não encontrado.", payment_status: null }, 404);
      }
    }

    // Estado local é a fonte de verdade do is_paid: só confirma depois que
    // a aplicação do status gravou o estado final local.
    const localStatus = String(paymentRow?.status ?? "").toLowerCase() || null;
    const localIsPaid = PAID_STATUSES.includes(localStatus ?? "") ||
      PAID_STATUSES.includes(String(bookingRow?.payment_status ?? "").toLowerCase());
    const provider = String(paymentRow?.provider || body?.provider || "").toLowerCase() || null;
    const providerPaymentId: string | null = paymentRow?.provider_payment_id ?? null;

    // Pagamento antigo de outro provider (ou sem cobrança no Pay para
    // consultar): só o estado local. Não há gateway para consultar e o
    // motor de repasse antigo não existe mais.
    if (provider !== "zailom_pay" || !paymentRow || !providerPaymentId) {
      return json({
        is_paid: localIsPaid,
        source: "db",
        provider,
        booking_status: bookingRow?.booking_status ?? null,
        payment_status: localStatus ?? bookingRow?.payment_status ?? null,
      });
    }

    // Pagamento pelo Zailom Pay: consulta o Pay (o webhook é o caminho
    // principal; isto cobre o polling enquanto ele não chega) e aplica
    // pela mesma função idempotente do webhook, que confirma/estorna e
    // registra o repasse já dividido pelo Pay. Mesmo já confirmado
    // localmente passa por aqui: repara agendamento/repasse se a primeira
    // aplicação parou no meio.
    let payConfig = null;
    try {
      payConfig = zailomPayConfigFromEnv((name) => Deno.env.get(name));
    } catch (configError: any) {
      console.error("[BOOKING_STATUS] Zailom Pay config error:", configError?.message);
    }
    if (!payConfig) {
      return json({
        is_paid: localIsPaid,
        source: "db",
        provider: "zailom_pay",
        booking_status: bookingRow?.booking_status ?? null,
        payment_status: localStatus,
      });
    }
    try {
      const charge = await getZailomPayCharge(payConfig, providerPaymentId);
      // Valor e referência precisam bater com o pagamento local; divergência
      // não confirma nada e responde erro para o polling tentar de novo.
      const mismatch = zailomPayChargeMismatch(charge, {
        amount: Number(paymentRow.amount ?? 0),
        externalReference: localExternalReference(paymentRow),
      });
      if (mismatch) {
        console.error(`[BOOKING_STATUS] Charge mismatch (${mismatch}) charge=${providerPaymentId}`);
        if (localIsPaid) {
          return json({
            is_paid: true, source: "db", provider: "zailom_pay",
            booking_status: bookingRow?.booking_status ?? null, payment_status: localStatus,
          });
        }
        return json({
          is_paid: false, source: "zailom_pay", provider: "zailom_pay",
          payment_status: localStatus,
          error: "A cobrança retornada pelo Zailom Pay não confere com este pagamento. Nenhum pagamento foi confirmado.",
        }, 502);
      }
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
      // Relê o estado final local: is_paid só com confirmação gravada aqui,
      // nunca só pela palavra do Pay nesta resposta.
      const { data: finalRow, error: finalError } = await supabase
        .from("booking_payments")
        .select("status")
        .eq("id", paymentRow.id)
        .maybeSingle();
      if (finalError) throw new Error(`payment_reread_failed:${finalError.message}`);
      const finalStatus = String(finalRow?.status ?? localStatus ?? "").toLowerCase() || null;
      return json({
        is_paid: PAID_STATUSES.includes(finalStatus ?? ""),
        source: "zailom_pay",
        provider: "zailom_pay",
        transaction_status: charge.status,
        booking_status: bookingRow?.booking_status ?? null,
        payment_status: finalStatus,
        applied,
      });
    } catch (e) {
      // Pay fora do ar não confirma nada e não derruba o polling. A
      // mensagem interna fica no log; o cliente recebe só o estado local.
      console.error("[BOOKING_STATUS] Zailom Pay indisponível:", (e as Error)?.message);
      return json({
        is_paid: localIsPaid,
        source: "db",
        provider: "zailom_pay",
        booking_status: bookingRow?.booking_status ?? null,
        payment_status: localStatus,
        error: "Não foi possível consultar o Zailom Pay agora.",
      });
    }
  } catch (error: any) {
    console.error("[BOOKING_STATUS] Error:", error?.message);
    // Nunca derruba o polling do front, e nunca vaza erro interno.
    return json({ is_paid: false, error: "Não foi possível consultar o pagamento agora." }, 200);
  }
});
