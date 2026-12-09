// ============================================================================
// process-scheduled-payouts
//
// Executor dos repasses agendados do Zailom Booking.
//
// Worker chamado por cron (pg_cron ou agendador externo) a cada 15 minutos.
// Para cada repasse em `autonomous_payouts` com status 'pending' e
// `scheduled_for` vencido (regras end_of_day e interval_days), re-invoca
// `process-autonomous-payout` com o booking_id. O motor executa a
// transferência da linha existente — nunca cria uma segunda linha para o
// mesmo agendamento (idempotência por booking_id + constraint única da
// migration 2267 + reserva atômica para 'processing').
//
// verify_jwt = false (chamado por cron sem sessão de usuário).
// Deploy: supabase functions deploy process-scheduled-payouts --no-verify-jwt
// ============================================================================
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Quantos repasses vencidos processar por execução do cron. Limite baixo de
// propósito: cada execução movimenta dinheiro real no gateway.
const BATCH_LIMIT = 50;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
  const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(SUPABASE_URL, SERVICE_KEY);

  try {
    const now = new Date().toISOString();

    const { data: due, error } = await supabase
      .from("autonomous_payouts")
      .select("id, booking_id, company_id, employee_id, status, scheduled_for")
      .eq("status", "pending")
      .lte("scheduled_for", now)
      .order("scheduled_for", { ascending: true })
      .limit(BATCH_LIMIT);
    if (error) throw error;

    const results: Array<Record<string, unknown>> = [];
    let paid = 0;
    let stillPending = 0;
    let failed = 0;

    for (const row of (due ?? []) as Array<{
      id: string;
      booking_id: string | null;
      scheduled_for: string | null;
    }>) {
      if (!row.booking_id) {
        results.push({ payout_id: row.id, ok: false, reason: "sem booking_id" });
        failed += 1;
        continue;
      }

      try {
        const invokeRes = await fetch(`${SUPABASE_URL}/functions/v1/process-autonomous-payout`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${SERVICE_KEY}`,
            apikey: SERVICE_KEY,
          },
          body: JSON.stringify({ booking_id: row.booking_id }),
        });
        const body = (await invokeRes.text().then((t) => {
          try {
            return JSON.parse(t);
          } catch {
            return t;
          }
        })) as Record<string, unknown>;
        const payout = (body?.payout ?? {}) as Record<string, unknown>;
        const payoutStatus = String(payout?.status ?? "");

        if (payoutStatus === "paid") paid += 1;
        else if (payoutStatus === "pending" || payoutStatus === "processing") stillPending += 1;
        else failed += 1;

        results.push({
          payout_id: row.id,
          booking_id: row.booking_id,
          scheduled_for: row.scheduled_for,
          ok: invokeRes.ok,
          status: invokeRes.status,
          payout_status: payoutStatus || undefined,
          message: (body as any)?.message ?? undefined,
          error: (body as any)?.error ?? undefined,
        });
      } catch (e) {
        failed += 1;
        results.push({
          payout_id: row.id,
          booking_id: row.booking_id,
          ok: false,
          error: (e as Error).message,
        });
      }
    }

    return new Response(
      JSON.stringify({
        ok: true,
        due: (due ?? []).length,
        processed: results.length,
        paid,
        stillPending,
        failed,
        ranAt: now,
        results,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  } catch (e) {
    console.error("[process-scheduled-payouts] error", e);
    return new Response(JSON.stringify({ ok: false, error: (e as Error).message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
