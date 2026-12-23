// company-ownership — posse temporária da empresa (Luis, 2026-12-23).
// Ações: link_real_owner (temporário logado vincula o proprietário real),
// activate_real_owner (link do e-mail + senha própria; hash em
// employees.password_hash via RPC existente, Auth só guarda o perfil),
// process_deadlines (lembretes 30min/1h e a cada 3h; 48h encerra e
// reembolsa pelo Asaas, registrando sem apagar histórico financeiro).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.38.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
const HOUR = 3600_000;
const norm = (e: unknown) => String(e ?? "").trim().toLowerCase();

async function sendEmail(to: string, subject: string, html: string) {
  const key = (Deno.env.get("RESEND_API_KEY") ?? "").trim();
  if (!key || !to) return false;
  const from = (Deno.env.get("BILLING_EMAIL_FROM") || Deno.env.get("CLIENT_ACCESS_EMAIL_FROM") ||
    "Zailom Booking <atendimento@suport-mail.booking.zailom.com>").trim();
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({ from, to: [to], subject, html }),
  }).catch(() => null);
  return !!r?.ok;
}
const siteUrl = () => (Deno.env.get("SITE_URL") || "https://booking.zailom.com").replace(/\/$/, "");

async function gatewayConfig(admin: any, key: string) {
  const env = (Deno.env.get(key) ?? "").trim();
  if (env) return env;
  const { data } = await admin.from("super_admin_gateway_configs").select("value")
    .eq("provider", "asaas").eq("key", key).maybeSingle();
  return String(data?.value ?? "").trim();
}

/** Encerra o cadastro e reembolsa faturas pagas da assinatura no Asaas. */
async function closeAndRefund(admin: any, claim: any, reason: string) {
  const { data: company } = await admin.from("companies")
    .select("id,name,asaas_subscription_id").eq("id", claim.company_id).maybeSingle();
  let refundStatus = "no_paid_invoice";
  let refundInvoiceId: string | null = null;
  let refundAmount: number | null = null;
  const { data: invoices } = await admin.from("company_invoices")
    .select("id,amount,status,asaas_payment_id,metadata")
    .eq("company_id", claim.company_id).eq("status", "paid");
  const apiKey = await gatewayConfig(admin, "ASAAS_API_KEY");
  if (apiKey && company?.asaas_subscription_id) {
    const sandbox = apiKey.includes("hmlg") || !apiKey.startsWith("$aact_");
    const base = sandbox ? "https://sandbox.asaas.com/api/v3" : "https://api.asaas.com/v3";
    await fetch(`${base}/subscriptions/${company.asaas_subscription_id}`, {
      method: "DELETE", headers: { access_token: apiKey },
    }).catch(() => null);
    for (const inv of invoices ?? []) {
      if (!inv.asaas_payment_id) continue;
      const r = await fetch(`${base}/payments/${encodeURIComponent(inv.asaas_payment_id)}/refund`, {
        method: "POST",
        headers: { access_token: apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ description: "Cadastro encerrado: proprietario real nao confirmado em 48h" }),
      }).catch(() => null);
      if (r?.ok) {
        refundStatus = "refunded";
        refundInvoiceId = inv.id;
        refundAmount = Number(inv.amount || 0);
        await admin.from("company_invoices").update({
          status: "refunded",
          metadata: { ...(inv.metadata || {}), ownership_close_refund_at: new Date().toISOString() },
        }).eq("id", inv.id);
      } else if (refundStatus === "no_paid_invoice") {
        refundStatus = "refund_failed";
        refundInvoiceId = inv.id;
      }
    }
  } else if ((invoices ?? []).length) {
    refundStatus = "refund_failed";
    refundInvoiceId = invoices[0].id;
  }
  await admin.from("company_subscriptions")
    .update({ status: "cancelled", billing_status: "cancelled", updated_at: new Date().toISOString() })
    .eq("company_id", claim.company_id);
  await admin.from("companies").update({ status: "suspended" }).eq("id", claim.company_id);
  await admin.from("employees").update({ is_active: false })
    .eq("company_id", claim.company_id).eq("role", "owner");
  await admin.from("company_ownership_claims").update({
    status: refundStatus === "refunded" ? "closed_refunded" : "closed",
    closed_at: new Date().toISOString(), close_reason: reason,
    refund_status: refundStatus, refund_invoice_id: refundInvoiceId,
    refund_amount: refundAmount,
    refunded_at: refundStatus === "refunded" ? new Date().toISOString() : null,
    activation_token: null, updated_at: new Date().toISOString(),
  }).eq("id", claim.id);
  await sendEmail(claim.possession_email, "Zailom Booking — cadastro da empresa encerrado",
    `<p>O prazo de 48 horas para confirmar o proprietário real da empresa <strong>${company?.name ?? ""}</strong> terminou e o cadastro foi encerrado.</p>` +
    (refundStatus === "refunded"
      ? `<p>O valor pago no cadastro (R$ ${Number(refundAmount || 0).toFixed(2).replace(".", ",")}) foi reembolsado pelo mesmo meio de pagamento.</p>`
      : `<p>Se houve pagamento, o reembolso será processado pelo mesmo meio de pagamento.</p>`));
  return refundStatus;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL") ?? "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      { auth: { autoRefreshToken: false, persistSession: false } });
    const body = await req.json().catch(() => ({}));
    const action = String(body.action ?? "");

    if (action === "process_deadlines") {
      const secret = (Deno.env.get("OWNERSHIP_CRON_SECRET") ?? "").trim();
      const given = req.headers.get("x-cron-secret") ?? "";
      const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      if (!secret || (given !== secret && bearer !== (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""))) {
        return reply({ success: false, error: "Não autorizado." }, 401);
      }
      const now = Date.now();
      const { data: claims } = await admin.from("company_ownership_claims")
        .select("*").in("status", ["awaiting_company_confirmation", "temporary", "awaiting_real_owner"]);
      let reminders = 0, closed = 0;
      for (const claim of claims ?? []) {
        const { data: company } = await admin.from("companies")
          .select("name,slug").eq("id", claim.company_id).maybeSingle();
        if (claim.status === "awaiting_company_confirmation") {
          const created = new Date(claim.created_at).getTime();
          const sent: number[] = claim.confirm_reminders_sent ?? [];
          const due = [30, 60].filter((m) => now >= created + m * 60_000 && !sent.includes(m));
          for (const m of due) {
            if (await sendEmail(claim.possession_email, "Zailom Booking — confirme a criação da sua empresa",
              `<p>Falta confirmar a criação da empresa <strong>${company?.name ?? ""}</strong> pelo link que enviamos após o pagamento.</p><p>Depois de confirmar, você terá 24 horas para vincular o proprietário real.</p>`)) reminders++;
            sent.push(m);
          }
          if (due.length) await admin.from("company_ownership_claims")
            .update({ confirm_reminders_sent: sent, updated_at: new Date().toISOString() }).eq("id", claim.id);
        } else if (claim.status === "temporary") {
          const confirmed = new Date(claim.company_confirmed_at).getTime();
          if (now >= confirmed + 24 * HOUR) { await closeAndRefund(admin, claim, "link_deadline_24h"); closed++; continue; }
          const sent: number[] = claim.link_reminders_sent ?? [];
          const due = [3, 6, 9, 12, 15, 18, 21].filter((h) => now >= confirmed + h * HOUR && !sent.includes(h));
          for (const h of due) {
            const left = Math.max(0, Math.ceil((confirmed + 24 * HOUR - now) / HOUR));
            if (await sendEmail(claim.possession_email, "Zailom Booking — vincule o proprietário real da empresa",
              `<p>Você é o proprietário temporário de <strong>${company?.name ?? ""}</strong> e faltam cerca de ${left}h para vincular o proprietário real no menu Colaboradores.</p><p>Se o prazo terminar sem vínculo e confirmação, o cadastro é encerrado e o valor pago é reembolsado.</p>`)) reminders++;
            sent.push(h);
          }
          if (due.length) await admin.from("company_ownership_claims")
            .update({ link_reminders_sent: sent, updated_at: new Date().toISOString() }).eq("id", claim.id);
        } else if (claim.status === "awaiting_real_owner") {
          const linked = new Date(claim.linked_at).getTime();
          if (now >= linked + 24 * HOUR) { await closeAndRefund(admin, claim, "activation_deadline_24h"); closed++; }
        }
      }
      return reply({ success: true, reminders, closed });
    }

    if (action === "link_real_owner") {
      const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      const { data: auth } = await admin.auth.getUser(jwt);
      if (!auth?.user) return reply({ success: false, error: "Faça login para vincular o proprietário." }, 401);
      const companyId = String(body.company_id ?? "");
      const name = String(body.name ?? "").trim();
      const email = norm(body.email);
      const document = String(body.document ?? "").replace(/\D/g, "");
      if (!companyId || !name || !email.includes("@") || document.length !== 11) {
        return reply({ success: false, error: "Informe nome, e-mail e CPF (11 dígitos) do proprietário real. As permissões de proprietário são liberadas pelo vínculo e-mail + CPF." }, 400);
      }
      const { data: claim } = await admin.from("company_ownership_claims")
        .select("*").eq("company_id", companyId).maybeSingle();
      if (!claim || claim.status !== "temporary") {
        return reply({ success: false, error: "Esta empresa não está em posse temporária." }, 409);
      }
      if (norm(auth.user.email) !== norm(claim.possession_email) && auth.user.id !== claim.possession_user_id) {
        return reply({ success: false, error: "Só o proprietário temporário pode vincular o proprietário real." }, 403);
      }
      if (Date.now() >= new Date(claim.company_confirmed_at).getTime() + 24 * HOUR) {
        return reply({ success: false, error: "O prazo de 24 horas do proprietário temporário terminou." }, 409);
      }
      const { data: company } = await admin.from("companies")
        .select("id,name,slug").eq("id", companyId).maybeSingle();

      if (email === norm(claim.possession_email)) {
        // Mesmo e-mail: vira permanente na hora.
        const { data: partners } = await admin.from("company_partners")
          .select("id").eq("company_id", companyId).eq("active", true);
        const { data: partner, error: partnerError } = await admin.from("company_partners").insert({
          company_id: companyId, name, email, document: document || null,
          partner_kind: "owner", user_id: auth.user.id,
          quota_pct: (partners ?? []).length ? 0.0001 : 100,
          works_in_operation: false, pro_labore_amount: 0, active: true,
          created_by: auth.user.id,
        }).select("id").single();
        if (partnerError) return reply({ success: false, error: partnerError.message }, 400);
        await admin.from("company_ownership_claims").update({
          status: "permanent", real_owner_name: name, real_owner_email: email,
          real_owner_document: document || null, real_owner_user_id: auth.user.id,
          real_owner_employee_id: claim.possession_employee_id, real_owner_partner_id: partner.id,
          linked_at: new Date().toISOString(), permanent_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }).eq("id", claim.id);
        return reply({ success: true, permanent: true });
      }

      // Outro e-mail: perfil no Auth só com e-mail (sem senha), credencial
      // empresarial inativa e link de ativação com mais 24 horas.
      let realUserId: string | null = null;
      const { data: existingId } = await admin.rpc("get_user_id_by_email", { _email: email });
      if (existingId) realUserId = existingId;
      else {
        const { data: created, error: createError } = await admin.auth.admin.createUser({
          email, email_confirm: true, user_metadata: { name, role: "owner" },
        });
        if (createError || !created?.user) return reply({ success: false, error: createError?.message || "Falha ao criar o perfil do proprietário." }, 400);
        realUserId = created.user.id;
      }
      const { data: credential, error: credentialError } = await admin.rpc("create_owner_company_credential", {
        p_user_id: realUserId, p_company_id: companyId, p_email: email,
        p_password: null, p_name: name, p_phone: null,
      });
      if (credentialError || !credential?.success) {
        return reply({ success: false, error: credential?.error || credentialError?.message || "Falha ao vincular o proprietário." }, 400);
      }
      const token = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      await admin.from("company_ownership_claims").update({
        status: "awaiting_real_owner", real_owner_name: name, real_owner_email: email,
        real_owner_document: document || null, real_owner_user_id: realUserId,
        real_owner_employee_id: credential.employee_id, activation_token: token,
        activation_sent_at: nowIso, linked_at: nowIso,
        activation_deadline_at: new Date(Date.now() + 24 * HOUR).toISOString(),
        updated_at: nowIso,
      }).eq("id", claim.id);
      const link = `${siteUrl()}/ativar-proprietario?token=${token}`;
      await sendEmail(email, "Zailom Booking — confirme que você é o proprietário da empresa",
        `<h2>Olá, ${name}!</h2><p>Você foi vinculado como proprietário real da empresa <strong>${company?.name ?? ""}</strong>.</p>` +
        `<p><a href="${link}">Confirmar e criar minha senha</a></p>` +
        `<p>Você tem 24 horas para confirmar. Depois disso o cadastro é encerrado e o valor pago é reembolsado.</p>`);
      return reply({ success: true, permanent: false, activation_sent: true });
    }

    if (action === "activate_real_owner") {
      const token = String(body.token ?? "").trim();
      const password = String(body.password ?? "");
      if (!token) return reply({ success: false, error: "Link inválido." }, 400);
      if (password.length < 8 || new TextEncoder().encode(password).length > 72) {
        return reply({ success: false, error: "A senha deve ter pelo menos 8 caracteres." }, 400);
      }
      const { data: claim } = await admin.from("company_ownership_claims")
        .select("*").eq("activation_token", token).maybeSingle();
      if (!claim || claim.status !== "awaiting_real_owner") {
        return reply({ success: false, error: "Link inválido ou já utilizado." }, 400);
      }
      if (Date.now() >= new Date(claim.linked_at).getTime() + 24 * HOUR) {
        return reply({ success: false, error: "O prazo de 24 horas para confirmar terminou." }, 409);
      }
      // Senha no modelo atual: hash em employees.password_hash pela RPC
      // do link de confirmação do proprietário real.
      const { data: confirmation } = await admin.from("owner_company_confirmations")
        .select("confirmation_token").eq("company_id", claim.company_id)
        .eq("user_id", claim.real_owner_user_id).maybeSingle();
      if (!confirmation?.confirmation_token) {
        return reply({ success: false, error: "Vínculo do proprietário não encontrado." }, 400);
      }
      const { data: setResult, error: setError } = await admin.rpc("set_owner_company_password", {
        p_token: confirmation.confirmation_token, p_password: password,
      });
      if (setError || !setResult?.success) {
        return reply({ success: false, error: setResult?.error || setError?.message || "Não foi possível ativar." }, 400);
      }
      const { data: partners } = await admin.from("company_partners")
        .select("id").eq("company_id", claim.company_id).eq("active", true);
      const { data: partner } = await admin.from("company_partners").insert({
        company_id: claim.company_id, name: claim.real_owner_name, email: claim.real_owner_email,
        document: claim.real_owner_document, partner_kind: "owner",
        user_id: claim.real_owner_user_id, quota_pct: (partners ?? []).length ? 0.0001 : 100,
        works_in_operation: false, pro_labore_amount: 0, active: true,
        created_by: claim.real_owner_user_id,
      }).select("id").single();
      // Temporário encerrado: credencial dele perde o acesso de dono.
      if (claim.possession_employee_id && claim.possession_employee_id !== claim.real_owner_employee_id) {
        await admin.from("employees").update({ is_active: false, password_hash: null })
          .eq("id", claim.possession_employee_id);
      }
      await admin.from("companies").update({
        owner_name: claim.real_owner_name, owner_email: claim.real_owner_email, status: "active",
      }).eq("id", claim.company_id);
      await admin.from("company_ownership_claims").update({
        status: "permanent", real_owner_partner_id: partner?.id ?? null,
        permanent_at: new Date().toISOString(), activation_token: null,
        updated_at: new Date().toISOString(),
      }).eq("id", claim.id);
      return reply({ success: true, company_slug: setResult.company_slug });
    }

    return reply({ success: false, error: "Ação inválida." }, 400);
  } catch (e) {
    console.error("[company-ownership]", e);
    return reply({ success: false, error: e instanceof Error ? e.message : "Erro interno." }, 500);
  }
});
