// email-addon-billing: contratar/trocar/cancelar adicional de e-mail
// Zailom e comprar pacote extra, cobrando via Asaas (cartao tokenizado
// captura na hora; senao PIX e webhook aplica). Upgrade cobra diferenca
// proporcional aos dias restantes; downgrade/cancelamento valem no fim
// do periodo, sem devolucao (mesma regra da troca de plano).
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { checkEmployeePermission, permissionDeniedResponse } from "../_shared/employee-permissions.ts";

const corsHeaders = { "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b),
  { status: s, headers: { ...corsHeaders, "Content-Type": "application/json" } });
const round2 = (v: number) => Math.round(v * 100) / 100;
const brl = (v: number) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

async function gatewayKey(admin: any) {
  const env = (Deno.env.get("ASAAS_API_KEY") ?? "").trim();
  if (env) return env;
  const { data } = await admin.from("super_admin_gateway_configs").select("value")
    .eq("provider", "asaas").eq("key", "ASAAS_API_KEY").maybeSingle();
  return (data?.value ?? "").trim();
}
async function asaas(key: string, path: string, init: RequestInit = {}) {
  const sandbox = key.includes("hmlg") || !key.startsWith("$aact_");
  const r = await fetch(`${sandbox ? "https://sandbox.asaas.com/api/v3" : "https://www.asaas.com/api/v3"}${path}`,
    { ...init, headers: { access_token: key, "Content-Type": "application/json" } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d?.errors?.[0]?.description || `Erro Asaas (${r.status})`);
  return d;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const url = Deno.env.get("SUPABASE_URL") ?? "", service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const anon = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    const admin = createClient(url, service, { auth: { persistSession: false } });
    const auth = req.headers.get("Authorization") ?? "";
    if (!auth.startsWith("Bearer ")) return json({ error: "Não autorizado." }, 401);
    const userClient = createClient(url, anon, { global: { headers: { Authorization: auth } } });
    const { data: claims } = await userClient.auth.getClaims(auth.replace("Bearer ", ""));
    const userId = claims?.claims?.sub as string | undefined;
    if (!userId) return json({ error: "Não autorizado." }, 401);
    const body = await req.json().catch(() => ({}));
    const companyId = body?.company_id, action = String(body?.action ?? "");
    if (!companyId) return json({ error: "company_id é obrigatório." }, 400);
    const permission = await checkEmployeePermission(admin, userId, companyId, "subscription.manage");
    if (!permission.allowed) return permissionDeniedResponse(permission, corsHeaders);
    const { data: company } = await admin.from("companies")
      .select("id,name,owner_email,owner_name,owner_phone,owner_cpf,cnpj,asaas_customer_id")
      .eq("id", companyId).maybeSingle();
    if (!company) return json({ error: "Empresa não encontrada." }, 404);
    const { data: addon } = await admin.from("company_email_addons").select("*")
      .eq("company_id", companyId).maybeSingle();
    const active = addon?.status === "active" && addon.current_period_end &&
      new Date(addon.current_period_end) > new Date();

    if (action === "cancel") {
      if (!active) return json({ error: "Nenhum adicional ativo para cancelar." }, 400);
      await admin.from("company_email_addons").update(
        { cancel_at_period_end: true, pending_tier_id: null, updated_at: new Date().toISOString() })
        .eq("company_id", companyId);
      return json({ ok: true, cancelled: true, access_until: addon.current_period_end });
    }
    if (action === "reactivate") {
      if (!active) return json({ error: "Nenhum adicional ativo." }, 400);
      await admin.from("company_email_addons").update(
        { cancel_at_period_end: false, updated_at: new Date().toISOString() }).eq("company_id", companyId);
      return json({ ok: true });
    }

    const key = await gatewayKey(admin);
    if (!key) return json({ error: "Gateway da plataforma não configurado (ASAAS_API_KEY)." }, 500);

    // Gera cobranca Asaas p/ fatura existente (renovacao do relogio).
    async function chargeInvoice(invoice: any) {
      if (invoice.asaas_payment_id) return invoice;
      let customerId = company.asaas_customer_id;
      if (!customerId) {
        const created = await asaas(key, "/customers", { method: "POST", body: JSON.stringify({
          name: company.owner_name || company.name, email: company.owner_email,
          cpfCnpj: String(company.cnpj || company.owner_cpf || "").replace(/\D/g, "") || undefined,
          mobilePhone: String(company.owner_phone ?? "").replace(/\D/g, "") || undefined,
          externalReference: `company:${company.id}` }) });
        customerId = created?.id;
        if (customerId) await admin.from("companies").update({ asaas_customer_id: customerId }).eq("id", company.id);
      }
      if (!customerId) throw new Error("Falha ao criar cliente no Asaas.");
      const { data: method } = await admin.from("company_payment_methods").select("id,type")
        .eq("company_id", company.id).eq("is_default", true).eq("is_active", true).maybeSingle();
      let cardToken: string | null = null;
      if (method?.type === "credit_card") {
        const { data: tok } = await admin.from("company_payment_tokens").select("asaas_card_token")
          .eq("payment_method_id", method.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
        cardToken = tok?.asaas_card_token ?? null;
      }
      const base = { customer: customerId, value: Number(invoice.amount),
        dueDate: new Date().toISOString().slice(0, 10), description: invoice.description,
        externalReference: `subscription:${invoice.id}:${company.id}` };
      let payment: any, usedCard = false;
      if (cardToken) {
        try { payment = await asaas(key, "/payments", { method: "POST", body: JSON.stringify(
          { ...base, billingType: "CREDIT_CARD", creditCardToken: cardToken,
            remoteIp: (req.headers.get("x-forwarded-for") ?? "127.0.0.1").split(",")[0].trim() }) });
          usedCard = true;
        } catch { /* cai p/ PIX */ }
      }
      let pixPayload = null, pixQrCode = null;
      if (!payment) {
        payment = await asaas(key, "/payments", { method: "POST",
          body: JSON.stringify({ ...base, billingType: "PIX" }) });
        try { const pix = await asaas(key, `/payments/${payment.id}/pixQrCode`);
          pixPayload = pix?.payload ?? null; pixQrCode = pix?.encodedImage ?? null; } catch { /* link pagavel */ }
      }
      const { data: updated } = await admin.from("company_invoices").update({
        asaas_payment_id: payment.id, asaas_customer_id: customerId,
        billing_type: usedCard ? "CREDIT_CARD" : "PIX", invoice_url: payment.invoiceUrl ?? null,
        pix_payload: pixPayload, pix_qr_code: pixQrCode, updated_at: new Date().toISOString(),
      }).eq("id", invoice.id).select("*").single();
      const paidNow = ["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"].includes(String(payment.status ?? ""));
      if (paidNow) {
        await admin.rpc("mark_subscription_invoice_paid_v2",
          { _asaas_payment_id: payment.id, _invoice_id: invoice.id, _paid_at: new Date().toISOString() });
        await admin.rpc("apply_paid_email_addon", { _invoice_id: invoice.id });
      }
      return { ...updated, applied: paidNow };
    }

    if (action === "charge_invoice") {
      const { data: invoice } = await admin.from("company_invoices").select("*")
        .eq("id", body.invoice_id).eq("company_id", companyId)
        .in("kind", ["email_addon", "email_package"]).maybeSingle();
      if (!invoice) return json({ error: "Fatura do adicional não encontrada." }, 404);
      if (invoice.status === "paid") return json({ ok: true, applied: true, invoice_id: invoice.id });
      const charged = await chargeInvoice(invoice);
      return json({ ok: true, applied: !!charged.applied, invoice_id: invoice.id,
        amount_due: Number(invoice.amount), invoice_url: charged.invoice_url ?? null,
        pix_payload: charged.pix_payload ?? null, pix_qr_code: charged.pix_qr_code ?? null });
    }

    if (!["subscribe", "change", "buy_package"].includes(action))
      return json({ error: "Ação desconhecida." }, 400);
    const { data: tiers } = await admin.from("email_addon_tiers").select("*").eq("is_active", true);
    const tier = (tiers ?? []).find((t: any) => t.id === body.tier_id) ??
      (tiers ?? []).find((t: any) => t.id === addon?.tier_id);
    if (!tier) return json({ error: "Faixa do adicional não encontrada." }, 404);
    const currentTier = (tiers ?? []).find((t: any) => t.id === addon?.tier_id);

    if (action === "change" && active && currentTier) {
      if (tier.id === currentTier.id) return json({ error: "Esta já é a faixa atual." }, 400);
      if (tier.price_cents < currentTier.price_cents) {
        await admin.from("company_email_addons").update(
          { pending_tier_id: tier.id, cancel_at_period_end: false, updated_at: new Date().toISOString() })
          .eq("company_id", companyId);
        return json({ ok: true, immediate: false, amount_due: 0,
          effective_at: addon.current_period_end,
          message: `A faixa ${tier.name} vale a partir da renovação, sem devolução do período pago.` });
      }
      const remainingDays = Math.max(1, Math.ceil(
        (new Date(addon.current_period_end).getTime() - Date.now()) / 86400000));
      const amount = round2((tier.price_cents - currentTier.price_cents) / 100 * Math.min(remainingDays, 30) / 30);
      const { data: invoice, error } = await admin.from("company_invoices").insert({
        company_id: companyId, amount, status: "pending",
        due_date: new Date().toISOString().slice(0, 10), kind: "email_addon",
        description: `Upgrade do adicional de e-mail para ${tier.name}: diferença de ${brl((tier.price_cents - currentTier.price_cents) / 100)} proporcional a ${remainingDays} dia(s) restantes = ${brl(amount)}`,
        metadata: { action: "upgrade", tier_id: tier.id, remaining_days: remainingDays },
      }).select("*").single();
      if (error) return json({ error: `Falha ao criar fatura: ${error.message}` }, 500);
      const charged = await chargeInvoice(invoice);
      return json({ ok: true, immediate: true, applied: !!charged.applied, amount_due: amount,
        invoice_id: invoice.id, invoice_url: charged.invoice_url ?? null,
        pix_payload: charged.pix_payload ?? null, pix_qr_code: charged.pix_qr_code ?? null });
    }

    const isPackage = action === "buy_package";
    if (isPackage && !active)
      return json({ error: "Pacote extra exige o adicional de e-mail ativo." }, 400);
    const amount = (isPackage ? tier.extra_package_price_cents : tier.price_cents) / 100;
    const { data: invoice, error } = await admin.from("company_invoices").insert({
      company_id: companyId, amount, status: "pending",
      due_date: new Date().toISOString().slice(0, 10),
      kind: isPackage ? "email_package" : "email_addon",
      description: isPackage
        ? `Pacote extra de ${tier.extra_package_size} e-mails Zailom: ${brl(amount)}`
        : `Adicional de e-mail Zailom ${tier.name}: ${tier.transactional_month} confirmações/lembretes + ${tier.marketing_month} marketing por mês = ${brl(amount)}/mês`,
      metadata: isPackage
        ? { action: "buy_package", tier_id: tier.id, package_size: tier.extra_package_size }
        : { action: "subscribe", tier_id: tier.id },
    }).select("*").single();
    if (error) return json({ error: `Falha ao criar fatura: ${error.message}` }, 500);
    const charged = await chargeInvoice(invoice);
    return json({ ok: true, immediate: true, applied: !!charged.applied, amount_due: amount,
      invoice_id: invoice.id, invoice_url: charged.invoice_url ?? null,
      pix_payload: charged.pix_payload ?? null, pix_qr_code: charged.pix_qr_code ?? null });
  } catch (e) {
    return json({ error: String((e as Error).message).slice(0, 300) }, 500);
  }
});
