// Edge function: asaas-change-plan
// Troca de plano da assinatura da plataforma.
//   - UPGRADE  -> cobrança imediata com PRORAÇÃO (diferença diária x dias
//                 restantes do ciclo). Se houver cartão tokenizado padrão,
//                 a cobrança é capturada na hora e o plano é aplicado.
//                 Caso contrário, gera PIX e o plano é aplicado pelo webhook.
//   - DOWNGRADE / troca de ciclo -> agendado para o fim do ciclo atual.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { checkEmployeePermission, permissionDeniedResponse } from "../_shared/employee-permissions.ts";
import { pauseRecurrenceAndDeleteFuture, reactivateRecurrence } from "../_shared/asaas-recurrence.ts";

async function getGatewayConfig(
  adminClient: any,
  provider: string,
  key: string,
): Promise<string | undefined> {
  const envValue = (Deno.env.get(key) ?? '').trim();
  if (envValue) return envValue;

  const { data, error } = await adminClient
    .from('super_admin_gateway_configs')
    .select('value')
    .eq('provider', provider)
    .eq('key', key)
    .maybeSingle();

  if (error) {
    console.error(`[gateway-config] erro ao ler ${provider}/${key}:`, error.message);
    return undefined;
  }
  return data?.value?.trim() || undefined;
}

async function getGatewayConfigFirst(
  adminClient: any,
  provider: string,
  keys: string[],
): Promise<string | undefined> {
  for (const key of keys) {
    const value = await getGatewayConfig(adminClient, provider, key);
    if (value) return value;
  }
  return undefined;
}

async function getEvolutionBaseUrl(adminClient: any): Promise<string | undefined> {
  const value = await getGatewayConfigFirst(adminClient, 'whatsapp', [
    'EVOLUTION_GLOBAL_BASE_URL',
    'EVOLUTION_GLOBAL_URL',
    'EVOLUTION_MANAGER_URL',
  ]);
  return value?.replace(/\/$/, '');
}

async function getEvolutionApiKey(adminClient: any): Promise<string | undefined> {
  return getGatewayConfigFirst(adminClient, 'whatsapp', [
    'EVOLUTION_GLOBAL_API_KEY',
    'EVOLUTION_MANAGER_KEY',
  ]);
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

const PLAN_LEVELS: Record<string, number> = { starter: 1, professional: 2, enterprise: 3 };
const PERIOD_DAYS: Record<string, number> = { monthly: 30, quarterly: 90, annual: 365 };
const CYCLE: Record<string,string> = { monthly:"MONTHLY", quarterly:"QUARTERLY", annual:"YEARLY" };
async function asaasCall(key:string,path:string,init:RequestInit={}){
 const sandbox=key.includes("hmlg")||!key.startsWith("$aact_");
 const r=await fetch(`${sandbox?"https://sandbox.asaas.com/api/v3":"https://www.asaas.com/api/v3"}${path}`,
  {...init,headers:{access_token:key,"Content-Type":"application/json"}});
 const d=await r.json().catch(()=>({}));
 if(!r.ok) throw new Error(d?.errors?.[0]?.description||`Erro Asaas (${r.status})`);
 return d;
}
// Atualiza recorrencia p/ proximas cobrancas (nao mexe na ja gerada).
async function syncAsaasSubscription(key:string,subId:string|null,price:number,period:string,nextDueDate?:string){
 if(!key||!subId||!(price>0)) return; // zero/desconto: sem cobranca Asaas
 await asaasCall(key,`/subscriptions/${subId}`,{method:"PUT",
  body:JSON.stringify({value:price,cycle:CYCLE[period],updatePendingPayments:false,
   ...(nextDueDate?{nextDueDate}:{})})});
}

function priceOf(plan: any, period: string): number {
  if (period === "annual") return Number(plan?.annual_price ?? 0);
  if (period === "quarterly") return Number(plan?.quarterly_price ?? 0);
  return Number(plan?.monthly_price ?? 0);
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: { ...corsHeaders, "Access-Control-Max-Age": "86400" } });

  const rid = crypto.randomUUID().slice(0, 8);

  try {
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
    const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";

    if (!SUPABASE_URL || !SERVICE_ROLE) return json({ error: "Configuração do servidor ausente." }, 500);

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const ASAAS_API_KEY = (await getGatewayConfig(admin, "asaas", "ASAAS_API_KEY") ?? "").trim();

    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader.startsWith("Bearer ")) return json({ error: "Não autorizado." }, 401);

    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: claimsData, error: claimsErr } = await userClient.auth.getClaims(
      authHeader.replace("Bearer ", ""),
    );
    if (claimsErr || !claimsData?.claims) return json({ error: "Não autorizado." }, 401);

    const userId = claimsData.claims.sub as string;

    const body = await req.json().catch(() => null);
    const companyId: string | undefined = body?.company_id;
    const newPlanId: string | undefined = body?.new_plan_id;
    const newPeriod: string = String(body?.billing_period ?? "monthly");

    if (!companyId) return json({ error: "company_id é obrigatório." }, 400);
    const action = String(body?.action ?? "change");
    if (!["monthly", "quarterly", "annual"].includes(newPeriod)) {
      return json({ error: "billing_period inválido." }, 400);
    }

    const permission = await checkEmployeePermission(
      admin,
      userId,
      companyId,
      'subscription.manage',
    );
    if (!permission.allowed) return permissionDeniedResponse(permission, corsHeaders);

    const { data: company } = await admin
      .from("companies")
      .select("id, name, owner_email, owner_name, owner_phone, owner_cpf, cnpj, asaas_customer_id")
      .eq("id", companyId)
      .maybeSingle();
    if (!company) return json({ error: "Empresa não encontrada." }, 404);

    const { data: sub } = await admin
      .from("company_subscriptions")
      .select("*, subscription_plans(*)")
      .eq("company_id", company.id)
      .maybeSingle();
    if (!sub) return json({ error: "Assinatura não encontrada." }, 404);

    if (action === "cancel") {
      if (sub.asaas_subscription_id) {
        if (!ASAAS_API_KEY) return json({ error: "Gateway da plataforma não configurado." }, 500);
        await asaasCall(ASAAS_API_KEY, `/subscriptions/${sub.asaas_subscription_id}`, { method: "DELETE" });
      }
      await admin.from("company_subscriptions").update({
        cancel_at_period_end: true, cancelled_at: new Date().toISOString(),
        pending_plan_change: null, updated_at: new Date().toISOString(),
      }).eq("id", sub.id);
      return json({ ok: true, cancelled: true, access_until: sub.paid_until ?? null });
    }
    if (action === "sync_invoices") {
      // Conciliacao: webhook perdido nao pode deixar assinatura suspensa
      // sem fatura pagavel. Importa cobrancas da recorrencia e, se ainda
      // faltar a do ciclo vencido, cria fatura+PIX idempotentes.
      let imported = 0;
      let deletedFuture = 0;
      const syncErrors: string[] = [];
      // Reparo/conciliacao na origem: com fatura vencida, pausa a
      // recorrencia e EXCLUI no Asaas as cobrancas de ciclos futuros
      // (jan/fev nao ficam pendentes no nome do cliente). Sem vencida e
      // pausada, reativa para o fim do ciclo pago.
      if (ASAAS_API_KEY && sub.asaas_subscription_id) {
        try {
          const r = await pauseRecurrenceAndDeleteFuture(ASAAS_API_KEY, sub.asaas_subscription_id);
          deletedFuture = r.deleted.length;
          if (r.paused) {
            await admin.from("company_subscriptions").update({
              asaas_recurrence_paused_at: new Date().toISOString(),
              asaas_recurrence_pause_reason: "overdue_invoice",
            }).eq("id", sub.id);
          } else if (sub.asaas_recurrence_paused_at) {
            const next = String(sub.paid_until || sub.next_billing_date || "").slice(0,10);
            if (next) {
              await reactivateRecurrence(ASAAS_API_KEY, sub.asaas_subscription_id, next);
              await admin.from("company_subscriptions").update({
                asaas_recurrence_paused_at: null, asaas_recurrence_pause_reason: null,
              }).eq("id", sub.id);
            }
          }
        } catch (e) { syncErrors.push(`pausar recorrencia: ${(e as Error).message}`); }
      }
      if (ASAAS_API_KEY && sub.asaas_subscription_id) {
        try {
          const list = await asaasCall(ASAAS_API_KEY,
            `/subscriptions/${sub.asaas_subscription_id}/payments?limit=50`);
          for (const p of (list?.data ?? [])) {
            const { error } = await admin.rpc("upsert_asaas_recurring_invoice", {
              _asaas_payment_id: p.id, _asaas_subscription_id: sub.asaas_subscription_id,
              _company_id: company.id, _amount: p.value ?? null,
              _due_date: p.dueDate ?? null, _billing_type: p.billingType ?? null,
              _invoice_url: p.invoiceUrl ?? null, _bank_slip_url: p.bankSlipUrl ?? null,
              _status: p.status ?? null,
            });
            if (!error) imported++;
            else syncErrors.push(`importar ${p.id}: ${error.message}`);
          }
        } catch (e) {
          console.warn(`[SYNC_INVOICES][${rid}] Asaas:`, (e as Error).message);
          syncErrors.push(`Asaas: ${(e as Error).message}`);
        }
      }
      const { data: ensured, error: ensureErr } = await admin.rpc(
        "ensure_overdue_subscription_invoice", { _company_id: company.id });
      if (ensureErr) return json({ error: ensureErr.message }, 500);
      let invoice: any = null;
      if (ensured?.invoice_id) {
        const { data } = await admin.from("company_invoices")
          .select("*").eq("id", ensured.invoice_id).maybeSingle();
        invoice = data;
      }
      // Fatura local sem cobranca: gera PIX no Asaas uma unica vez
      // (claim atomico em metadata; retry nao duplica cobranca).
      if (invoice && !invoice.asaas_payment_id && ASAAS_API_KEY) {
        const claim = crypto.randomUUID();
        const { data: claimed } = await admin.from("company_invoices")
          .update({ metadata: { ...(invoice.metadata ?? {}), asaas_claim: claim } })
          .eq("id", invoice.id).is("asaas_payment_id", null)
          .is("metadata->>asaas_claim", null)
          .select("id").maybeSingle();
        if (claimed?.id) {
          try {
            let customerId: string | null = company.asaas_customer_id ?? null;
            if (!customerId) {
              const cpfCnpj = String(company.cnpj || company.owner_cpf || "").replace(/\D/g, "");
              const created = await asaasCall(ASAAS_API_KEY, "/customers", {
                method: "POST",
                body: JSON.stringify({
                  name: company.owner_name || company.name, email: company.owner_email,
                  cpfCnpj: cpfCnpj || undefined,
                  mobilePhone: String(company.owner_phone ?? "").replace(/\D/g, "") || undefined,
                  externalReference: `company:${company.id}`,
                }),
              });
              customerId = created?.id ?? null;
              if (customerId) await admin.from("companies")
                .update({ asaas_customer_id: customerId }).eq("id", company.id);
            }
            if (customerId) {
              const due = new Date(invoice.due_date);
              const dueDate = (due > new Date() ? due : new Date()).toISOString().slice(0, 10);
              const payment = await asaasCall(ASAAS_API_KEY, "/payments", {
                method: "POST",
                body: JSON.stringify({
                  customer: customerId, billingType: "PIX",
                  value: Number(invoice.amount), dueDate,
                  description: invoice.description,
                  externalReference: `subscription:${invoice.id}:${company.id}`,
                }),
              });
              let pixPayload: string | null = null, pixQrCode: string | null = null;
              try {
                const pix = await asaasCall(ASAAS_API_KEY, `/payments/${payment.id}/pixQrCode`);
                pixPayload = pix?.payload ?? null; pixQrCode = pix?.encodedImage ?? null;
              } catch { /* invoice_url continua pagavel */ }
              const { data: updated } = await admin.from("company_invoices").update({
                asaas_payment_id: payment.id, asaas_customer_id: customerId,
                billing_type: "PIX", invoice_url: payment.invoiceUrl ?? null,
                bank_slip_url: payment.bankSlipUrl ?? null,
                pix_payload: pixPayload, pix_qr_code: pixQrCode,
                updated_at: new Date().toISOString(),
              }).eq("id", invoice.id).select("*").maybeSingle();
              if (updated) invoice = updated;
            }
          } catch (e) {
            console.warn(`[SYNC_INVOICES][${rid}] gerar PIX:`, (e as Error).message);
            syncErrors.push(`gerar PIX: ${(e as Error).message}`);
            const meta = { ...(invoice.metadata ?? {}) }; delete meta.asaas_claim;
            await admin.from("company_invoices").update({ metadata: meta })
              .eq("id", invoice.id).is("asaas_payment_id", null);
          }
        }
      }
      return json({ ok: true, imported, deleted_future_charges: deletedFuture, invoice_id: invoice?.id ?? null,
        invoice_status: invoice?.status ?? null,
        reason: ensured?.reason ?? null, sync_errors: syncErrors });
    }
    if (!newPlanId) return json({ error: "new_plan_id é obrigatório." }, 400);
    const { data: newPlan } = await admin
      .from("subscription_plans")
      .select("*")
      .eq("id", newPlanId)
      .maybeSingle();
    if (!newPlan) return json({ error: "Plano de destino não encontrado." }, 404);

    const currentPlan: any = sub.subscription_plans;
    const currentLevel = PLAN_LEVELS[String(currentPlan?.name ?? "").toLowerCase()] ?? 0;
    const newLevel = PLAN_LEVELS[String(newPlan.name ?? "").toLowerCase()] ?? 0;
    const currentPeriod = String(sub.billing_period ?? "monthly");

    if (newPlanId === sub.plan_id && newPeriod === currentPeriod) {
      return json({ error: "Este já é o plano e ciclo atuais." }, 400);
    }

    const now = new Date();
    const nextBilling = sub.paid_until
      ? new Date(sub.paid_until)
      : sub.next_billing_date ? new Date(sub.next_billing_date)
      : new Date(now.getTime() + PERIOD_DAYS[currentPeriod] * 86400000);
    const remainingDays = Math.max(
      0,
      Math.ceil((nextBilling.getTime() - now.getTime()) / 86400000),
    );

    const isUpgrade = newLevel > currentLevel;
    const newPrice = priceOf(newPlan, newPeriod);

    if (!isUpgrade) {
      const pending = {
        plan_id: newPlanId,
        billing_period: newPeriod,
        price: newPrice,
        effective_at: nextBilling.toISOString(),
        requested_at: now.toISOString(),
      };
      await syncAsaasSubscription(ASAAS_API_KEY, sub.asaas_subscription_id, newPrice, newPeriod, nextBilling.toISOString().slice(0,10));
      const { error: updErr } = await admin
        .from("company_subscriptions")
        .update({ pending_plan_change: pending, updated_at: now.toISOString() })
        .eq("id", sub.id);
      if (updErr) return json({ error: `Falha ao agendar: ${updErr.message}` }, 500);

      return json({
        ok: true,
        immediate: false,
        change_type: newLevel < currentLevel ? "plan_downgrade" : "cycle_change",
        next_billing_date: nextBilling.toISOString(),
        proration_amount: 0,
      });
    }

    const currentDaily = priceOf(currentPlan, currentPeriod) / (PERIOD_DAYS[currentPeriod] || 30);
    const newDaily = newPrice / (PERIOD_DAYS[newPeriod] || 30);
    const prorationRaw = Math.max(0, (newDaily - currentDaily) * remainingDays);
    const prorationAmount = Math.round(prorationRaw * 100) / 100;

    if (prorationAmount < 1) {
      await syncAsaasSubscription(ASAAS_API_KEY, sub.asaas_subscription_id, newPrice, newPeriod);
      await admin
        .from("company_subscriptions")
        .update({
          plan_id: newPlanId,
          billing_period: newPeriod,
          original_price: newPrice,
          pending_plan_change: null,
          updated_at: now.toISOString(),
        })
        .eq("id", sub.id);

      return json({
        ok: true,
        immediate: true,
        applied: true,
        proration_amount: 0,
        next_billing_date: nextBilling.toISOString(),
      });
    }

    if (!ASAAS_API_KEY) {
      return json({ error: "Gateway da plataforma não configurado (ASAAS_API_KEY)." }, 500);
    }

    const { data: invoice, error: invErr } = await admin
      .from("company_invoices")
      .insert({
        company_id: company.id,
        amount: prorationAmount,
        status: "pending",
        due_date: now.toISOString().slice(0, 10),
        description: `Upgrade para ${newPlan.name} (proração de ${remainingDays} dia(s))`,
        kind: "plan_change",
        billing_period: newPeriod,
        metadata: {
          new_plan_id: newPlanId,
          billing_period: newPeriod,
          new_price: newPrice,
          remaining_days: remainingDays,
          previous_plan_id: sub.plan_id,
        },
      })
      .select("*")
      .single();

    if (invErr || !invoice) return json({ error: `Falha ao criar fatura: ${invErr?.message}` }, 500);

    const isSandbox = ASAAS_API_KEY.includes("hmlg") || !ASAAS_API_KEY.startsWith("$aact_");
    const baseUrl = isSandbox ? "https://sandbox.asaas.com/api/v3" : "https://www.asaas.com/api/v3";
    const headers = { access_token: ASAAS_API_KEY, "Content-Type": "application/json" };

    async function asaas(path: string, init: RequestInit = {}) {
      const r = await fetch(`${baseUrl}${path}`, { ...init, headers });
      const text = await r.text();
      let data: any = {};
      try { data = JSON.parse(text); } catch { /* resposta não-JSON */ }
      if (!r.ok) {
        console.error(`[CHANGE_PLAN][${rid}] ${path} -> ${r.status}`);
        throw new Error(data?.errors?.[0]?.description || `Erro Asaas (${r.status})`);
      }
      return data;
    }

    let customerId: string | null = company.asaas_customer_id ?? null;
    if (!customerId) {
      const cpfCnpj = String(company.cnpj || company.owner_cpf || "").replace(/\D/g, "");
      const created = await asaas("/customers", {
        method: "POST",
        body: JSON.stringify({
          name: company.owner_name || company.name,
          email: company.owner_email,
          cpfCnpj: cpfCnpj || undefined,
          mobilePhone: String(company.owner_phone ?? "").replace(/\D/g, "") || undefined,
          externalReference: `company:${company.id}`,
        }),
      });
      customerId = created?.id ?? null;
      if (customerId) {
        await admin.from("companies").update({ asaas_customer_id: customerId }).eq("id", company.id);
      }
    }
    if (!customerId) return json({ error: "Falha ao criar cliente no Asaas." }, 502);

    const { data: defaultMethod } = await admin
      .from("company_payment_methods")
      .select("id, type")
      .eq("company_id", company.id)
      .eq("is_default", true)
      .eq("is_active", true)
      .maybeSingle();

    let cardToken: string | null = null;
    if (defaultMethod?.type === "credit_card") {
      const { data: tok } = await admin
        .from("company_payment_tokens")
        .select("asaas_card_token")
        .eq("payment_method_id", defaultMethod.id)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      cardToken = tok?.asaas_card_token ?? null;
    }

    const externalReference = `subscription:${invoice.id}:${company.id}`;
    const basePayment = {
      customer: customerId,
      value: prorationAmount,
      dueDate: now.toISOString().slice(0, 10),
      description: invoice.description,
      externalReference,
    };

    let payment: any;
    let usedCard = false;

    if (cardToken) {
      try {
        payment = await asaas("/payments", {
          method: "POST",
          body: JSON.stringify({
            ...basePayment,
            billingType: "CREDIT_CARD",
            creditCardToken: cardToken,
            remoteIp: (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "127.0.0.1",
          }),
        });
        usedCard = true;
      } catch (e) {
        console.warn(`[CHANGE_PLAN][${rid}] cartão recusado, caindo para PIX:`, (e as Error).message);
      }
    }

    let pixPayload: string | null = null;
    let pixQrCode: string | null = null;

    if (!payment) {
      payment = await asaas("/payments", {
        method: "POST",
        body: JSON.stringify({ ...basePayment, billingType: "PIX" }),
      });
      try {
        const pix = await asaas(`/payments/${payment.id}/pixQrCode`, { method: "GET" });
        pixPayload = pix?.payload ?? null;
        pixQrCode = pix?.encodedImage ?? null;
      } catch (e) {
        console.warn(`[CHANGE_PLAN][${rid}] pixQrCode falhou:`, (e as Error).message);
      }
    }

    await admin
      .from("company_invoices")
      .update({
        asaas_payment_id: payment?.id ?? null,
        asaas_customer_id: customerId,
        billing_type: usedCard ? "CREDIT_CARD" : "PIX",
        invoice_url: payment?.invoiceUrl ?? null,
        bank_slip_url: payment?.bankSlipUrl ?? null,
        pix_payload: pixPayload,
        pix_qr_code: pixQrCode,
        updated_at: new Date().toISOString(),
      })
      .eq("id", invoice.id);

    const paidNow = ["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"].includes(
      String(payment?.status ?? ""),
    );

    if (paidNow) {
      await admin.rpc("mark_subscription_invoice_paid", {
        _asaas_payment_id: payment.id,
        _invoice_id: invoice.id,
      });
      await admin.rpc("apply_paid_plan_change", { _invoice_id: invoice.id });
      await syncAsaasSubscription(ASAAS_API_KEY, sub.asaas_subscription_id, newPrice, newPeriod);
    } else {
      await admin
        .from("company_subscriptions")
        .update({
          pending_plan_change: {
            plan_id: newPlanId,
            billing_period: newPeriod,
            price: newPrice,
            awaiting_invoice_id: invoice.id,
            effective_at: null,
            requested_at: now.toISOString(),
          },
          updated_at: now.toISOString(),
        })
        .eq("id", sub.id);
    }

    return json({
      ok: true,
      immediate: true,
      applied: paidNow,
      change_type: currentPeriod !== newPeriod ? "upgrade_with_cycle_change" : "plan_upgrade",
      proration_amount: prorationAmount,
      remaining_days: remainingDays,
      invoice_id: invoice.id,
      billing_type: usedCard ? "CREDIT_CARD" : "PIX",
      invoice_url: payment?.invoiceUrl ?? null,
      pix_payload: pixPayload,
      pix_qr_code: pixQrCode,
      next_billing_date: nextBilling.toISOString(),
      environment: isSandbox ? "sandbox" : "production",
    });
  } catch (err) {
    console.error(`[CHANGE_PLAN][${rid}] erro fatal:`, (err as Error).message);
    return json({ error: (err as Error).message || "Erro inesperado." }, 500);
  }
});