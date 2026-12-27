// booking-cancel — cancelar agendamento com estorno automático do
// pagamento online (Zailom Pay), idempotente e sem sucesso falso.
// verify_jwt = true (config.toml) + sessão conferida aqui.
// Quem pode: o cliente dono do agendamento, ou a empresa com
// bookings.cancel / bookings.edit / bookings.manage_all (ou
// bookings.manage_own no próprio atendimento). Retry de estorno:
// cliente dono ou bookings.refund/finance.manage. Confirmar devolução
// no local: só empresa (bookings.refund/finance.manage/manage_all).
// Body: { action?: "cancel"|"retry_refund"|"manual_returned",
//         booking_id, reason? }
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { zailomPayConfigFromEnv } from "../_shared/zailom-pay.ts";
import { cancelBookingWithRefund, markManualRefundReturned } from "../_shared/booking-cancel.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Método não permitido." }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL") ?? "";
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!url || !anonKey || !serviceKey) throw new Error("supabase_env_missing");
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (!jwt) return json({ error: "Sessão não autenticada." }, 401);

    const admin = createClient(url, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
    const { data: authData, error: authError } = await admin.auth.getUser(jwt);
    if (authError || !authData?.user) return json({ error: "Sessão inválida ou expirada." }, 401);
    const userId = authData.user.id;

    const body = await req.json().catch(() => ({}));
    const bookingId = String(body.booking_id ?? "").trim();
    const action = String(body.action ?? "cancel");
    if (!bookingId) return json({ error: "Agendamento não informado." }, 400);
    if (!["cancel", "retry_refund", "manual_returned"].includes(action)) {
      return json({ error: "Ação inválida." }, 400);
    }

    const { data: booking } = await admin.from("bookings")
      .select("id, company_id, client_id, employee_id")
      .eq("id", bookingId).maybeSingle();
    if (!booking) return json({ error: "Agendamento não encontrado." }, 404);

    const { data: client } = booking.client_id
      ? await admin.from("clients").select("user_id").eq("id", booking.client_id).maybeSingle()
      : { data: null };
    const isClientOwner = client?.user_id === userId;

    // Permissões da empresa pela RPC oficial, na sessão do usuário.
    const userClient = createClient(url, anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
      global: { headers: { Authorization: `Bearer ${jwt}` } },
    });
    const hasPerm = async (code: string) => {
      const { data, error } = await userClient.rpc("user_has_company_permission", {
        _company_id: booking.company_id, _permission_code: code,
      });
      return !error && data === true;
    };
    let isOwnEmployee = false;
    if (booking.employee_id) {
      const { data: emp } = await admin.from("employees")
        .select("user_id").eq("id", booking.employee_id).maybeSingle();
      isOwnEmployee = emp?.user_id === userId;
    }
    const [canCancel, canEdit, canAll, canRefund, canFinance, canOwn] = await Promise.all([
      hasPerm("bookings.cancel"), hasPerm("bookings.edit"), hasPerm("bookings.manage_all"),
      hasPerm("bookings.refund"), hasPerm("finance.manage"), hasPerm("bookings.manage_own"),
    ]);
    const companyCanCancel = canCancel || canEdit || canAll || (canOwn && isOwnEmployee);
    const companyCanRefund = canRefund || canFinance || canAll || canCancel;

    if (action === "manual_returned") {
      if (!companyCanRefund || isClientOwner && !companyCanRefund) {
        return json({ error: "Só a empresa pode confirmar a devolução feita no local." }, 403);
      }
      return json({ data: await markManualRefundReturned(admin, bookingId) });
    }
    if (action === "retry_refund") {
      if (!isClientOwner && !companyCanRefund) {
        return json({ error: "Você não tem permissão para pedir o estorno deste agendamento." }, 403);
      }
    } else if (!isClientOwner && !companyCanCancel) {
      return json({ error: "Você não tem permissão para cancelar este agendamento." }, 403);
    }

    let config = null;
    try {
      config = zailomPayConfigFromEnv((n) => Deno.env.get(n));
    } catch (e) {
      // Config quebrada não impede cancelar: estorno fica falho/visível.
      console.error("[BOOKING_CANCEL] config Pay:", (e as Error).message);
    }
    const result = await cancelBookingWithRefund(admin, config, {
      bookingId,
      reason: typeof body.reason === "string" ? body.reason : null,
    });
    // Notificação de cancelamento (best-effort), igual às telas antigas.
    if (!result.already_cancelled) {
      admin.functions.invoke("notify-booking-event", {
        body: { booking_id: bookingId, event_key: "booking_cancelled" },
      }).catch(() => {});
    }
    return json({ data: result });
  } catch (e: any) {
    const status = Number(e?.status) || 500;
    console.error("[BOOKING_CANCEL]", e?.message);
    // Causa conhecida em português vai para a tela como está (trava do
    // banco, permissão, estado do agendamento). Só o desconhecido vira
    // genérico — e mesmo assim nomeando a etapa, nunca sucesso falso.
    const msg = String(e?.message ?? "");
    const knownPt = /^(Falha ao|Agendamento|Você|Só a empresa|Este agendamento|Ao cancelar|O estado do estorno|Não há devolução|Método|Sessão|Ação inválida)/.test(msg)
      || /apenas o status pode ser alterado|imutavel|imutável/i.test(msg);
    return json({
      error: status < 500 || knownPt
        ? msg
        : "Não foi possível cancelar agora por uma falha interna ao registrar o cancelamento. Tente novamente; se repetir, avise a empresa.",
    }, status);
  }
});
