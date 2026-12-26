// ============================================================================
// zailom-pay-recipient — recebedor KYC, saldo e saque PIX (2026-12-23)
//
// Modelo confirmado por Luis: o cliente paga na conta da plataforma no
// Z2PAY via Zailom Pay; a divisão cai no saldo de cada recebedor com KYC
// aprovado (empresa/autônomo); o saldo sai por saque PIX para chave do
// mesmo titular. Sem KYC aprovado não recebe divisão nem saca.
//
// Chamada pelo navegador (verify_jwt LIGADO na implantação) e a sessão é
// conferida aqui também:
//   scope=company    -> exige settings.view_payments na empresa
//   scope=autonomous -> só o próprio autônomo (employees.user_id = sessão)
//   scope=partner    -> dono/sócio/investidor (2323): cadastro/status
//                       pelo próprio ou por finance.manage; saldo e
//                       saque só do próprio sócio.
// A chave do Pay nunca vai ao navegador: só esta função fala com o Pay
// (secrets ZAILOM_PAY_API_URL/ZAILOM_PAY_API_KEY, escopos
// recipients:write/read + payouts:write/read).
//
// Ações (POST JSON {action, scope, company_id?, employee_id?, ...}):
//   register          cadastra/atualiza no Pay e grava vínculo+status
//   status            sincroniza e devolve vínculo+status gravados
//   kyc_link          link efêmero de verificação (não é persistido)
//   balance           saldo do recebedor no Pay
//   withdraw          pede saque PIX (idempotência por pedido)
//   withdrawals       lista saques
//   cancel_withdrawal cancela saque pendente
// ============================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  cancelZailomPayWithdrawal,
  computeFreeBalance,
  createZailomPayKycLink,
  createZailomPayWithdrawal,
  getZailomPayBalance,
  isKycApproved,
  isKycApprovedReal,
  listZailomPayWithdrawals,
  normalizeKycStatus,
  payEnvironment,
  recipientDataLocked,
  registerZailomPayRecipient,
  syncZailomPayRecipient,
  validateRecipientInput,
  validateWithdrawalAmount,
  zailomPayConfigFromEnv,
  ZailomPayError,
} from "../_shared/zailom-pay.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

class UserError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Método não permitido." }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!supabaseUrl || !anonKey || !serviceKey) throw new Error("supabase_env_missing");

    const authorization = req.headers.get("Authorization") ?? "";
    const jwt = authorization.replace(/^Bearer\s+/i, "").trim();
    if (!jwt) throw new UserError("Sessão não autenticada.", 401);

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
    const { data: authData, error: authError } = await admin.auth.getUser(jwt);
    if (authError || !authData?.user) throw new UserError("Sessão inválida ou expirada.", 401);
    const userId = authData.user.id;

    let body: Record<string, any>;
    try {
      body = await req.json();
    } catch {
      throw new UserError("Corpo da requisição inválido.");
    }
    const action = String(body.action ?? "");
    const scope = String(body.scope ?? "");
    if (!["company", "autonomous", "partner"].includes(scope)) {
      throw new UserError("Informe se o recebedor é a empresa, o profissional autônomo ou o sócio.");
    }

    // ---- Resolve o dono do recebedor e confere a permissão --------------
    let companyId = str(body.company_id);
    let employeeId = str(body.employee_id);
    let partnerId = str(body.partner_id);
    let partnerIsSelf = false;
    if (scope === "autonomous") {
      if (!employeeId) throw new UserError("Profissional não identificado.");
      const { data: employee, error } = await admin
        .from("employees")
        .select("id, company_id, user_id, employee_type")
        .eq("id", employeeId)
        .maybeSingle();
      if (error) throw new Error("employee_lookup_failed");
      // Tela pessoal é pessoal: só o próprio autônomo mexe no recebedor,
      // saldo e saque dele — nem o dono da empresa.
      if (!employee || employee.user_id !== userId) {
        throw new UserError("Recebedor não encontrado para a sua sessão.", 404);
      }
      companyId = String(employee.company_id);
    } else if (scope === "partner") {
      if (!partnerId) throw new UserError("Sócio não identificado.");
      const { data: partner, error } = await admin
        .from("company_partners")
        .select("id, company_id, user_id, email, active")
        .eq("id", partnerId)
        .maybeSingle();
      if (error) throw new Error("partner_lookup_failed");
      if (!partner || partner.active === false) {
        throw new UserError("Sócio não encontrado para a sua sessão.", 404);
      }
      partnerIsSelf =
        partner.user_id === userId ||
        (partner.email &&
          String(partner.email).trim().toLowerCase() ===
            String(authData.user.email || "").trim().toLowerCase());
      companyId = String(partner.company_id);
      if (!partnerIsSelf) {
        // Quem gerencia o financeiro pode cadastrar/conferir o KYC do
        // sócio, mas saldo e saque são pessoais: só o próprio sócio.
        if (["balance", "withdraw", "withdrawals", "cancel_withdrawal"].includes(action)) {
          throw new UserError("Saldo e saque da carteira do sócio são só do próprio sócio.", 403);
        }
        const scoped = createClient(supabaseUrl, anonKey, {
          global: { headers: { Authorization: authorization } },
          auth: { autoRefreshToken: false, persistSession: false },
        });
        const { data: allowed, error: permError } = await scoped.rpc(
          "user_has_company_permission",
          { _company_id: companyId, _permission_code: "finance.manage" },
        );
        if (permError || !allowed) {
          throw new UserError("Você não tem permissão para gerenciar o recebedor deste sócio.", 403);
        }
      } else if (!partner.user_id) {
        // Primeiro acesso do sócio: vincula o login ao cadastro dele.
        await admin.from("company_partners").update({ user_id: userId }).eq("id", partnerId);
      }
      employeeId = null;
    } else {
      if (!companyId) throw new UserError("Empresa não identificada.");
      const scoped = createClient(supabaseUrl, anonKey, {
        global: { headers: { Authorization: authorization } },
        auth: { autoRefreshToken: false, persistSession: false },
      });
      // Carteira da empresa: ver, sacar e configurar são permissões
      // separadas; settings.view_payments/finance.manage seguem valendo.
      const walletCodes = action === "withdraw" || action === "cancel_withdrawal"
        ? ["wallet.company_withdraw", "finance.manage"]
        : ["balance", "withdrawals"].includes(action)
          ? ["wallet.company_view", "wallet.company_withdraw", "wallet.company_configure", "finance.view", "settings.view_payments"]
          : ["wallet.company_configure", "settings.view_payments", "finance.manage"];
      let allowed = false; let error: unknown = null;
      for (const code of walletCodes) {
        const res = await scoped.rpc("user_has_company_permission", {
          _company_id: companyId, _permission_code: code,
        });
        if (res.error) { error = res.error; break; }
        if (res.data) { allowed = true; break; }
      }
      if (error || !allowed) {
        throw new UserError("Você não tem permissão para gerenciar o recebimento desta empresa.", 403);
      }
      employeeId = null;
    }

    const table = scope === "company"
      ? "company_payment_settings"
      : scope === "partner"
        ? "company_partners"
        : "employee_payment_settings";
    const pixKeyColumn = scope === "company" ? "zailom_pay_pix_key" : "pix_key";
    const pixKeyTypeColumn = scope === "company" ? "zailom_pay_pix_key_type" : "pix_key_type";
    const ownerFilter = scope === "company"
      ? { column: "company_id", value: companyId! }
      : scope === "partner"
        ? { column: "id", value: partnerId! }
        : { column: "employee_id", value: employeeId! };

    async function loadSettings() {
      const { data, error } = await admin
        .from(table)
        .select("*")
        .eq(ownerFilter.column, ownerFilter.value)
        .maybeSingle();
      if (error) throw new Error("settings_lookup_failed");
      return data as Record<string, any> | null;
    }

    async function saveSettings(patch: Record<string, unknown>) {
      if (scope === "partner") {
        const { error } = await admin.from(table).update(patch).eq("id", partnerId);
        if (error) {
          console.error("[ZAILOM_PAY_RECIPIENT] save error:", error.code, error.message);
          throw new UserError(
            "O Zailom Pay respondeu, mas não foi possível gravar o vínculo aqui. Atualize o status para conferir antes de tentar de novo.",
            503,
          );
        }
        return;
      }
      const base: Record<string, unknown> = scope === "company"
        ? { company_id: companyId }
        : { employee_id: employeeId, company_id: companyId, is_active: true };
      const { error } = await admin
        .from(table)
        .upsert({ ...base, ...patch }, { onConflict: ownerFilter.column });
      if (error) {
        console.error("[ZAILOM_PAY_RECIPIENT] save error:", error.code, error.message);
        throw new UserError(
          "O Zailom Pay respondeu, mas não foi possível gravar o vínculo aqui. Atualize o status para conferir antes de tentar de novo.",
          503,
        );
      }
    }

    const payConfig = zailomPayConfigFromEnv((name) => Deno.env.get(name));
    if (!payConfig) {
      throw new ZailomPayError(
        "O recebimento pelo Zailom Pay ainda não está configurado no servidor.",
        503,
        "zailom_pay_not_configured",
      );
    }

    function recipientView(settings: Record<string, any> | null, registration?: any) {
      return {
        participant_id: settings?.zailom_pay_participant_id ?? null,
        wallet_public_code: scope === "company" ? settings?.wallet_public_code ?? null : null,
        online_wallet_code: scope === "company" ? settings?.online_wallet_code ?? null : null,
        recipient_id: settings?.zailom_pay_recipient_id ?? null,
        kyc_status: settings?.zailom_pay_kyc_status ?? "not_registered",
        kyc_approved: isKycApproved(settings?.zailom_pay_kyc_status),
        kyc_approved_real: isKycApprovedReal({
          status: settings?.zailom_pay_kyc_status,
          simulated: settings?.zailom_pay_kyc_simulated,
          storedEnvironment: settings?.zailom_pay_environment,
          currentEnvironment: payEnvironment(payConfig),
        }),
        kyc_simulated: settings?.zailom_pay_kyc_simulated === true,
        environment: settings?.zailom_pay_environment ?? null,
        test_approval: settings?.zailom_pay_kyc_status === "approved" &&
          settings?.zailom_pay_kyc_simulated !== true &&
          settings?.zailom_pay_environment === "sandbox" &&
          payEnvironment(payConfig) === "sandbox",
        current_environment: payEnvironment(payConfig),
        data_locked: recipientDataLocked({
          participantId: settings?.zailom_pay_participant_id,
          status: settings?.zailom_pay_kyc_status,
        }),
        kyc_updated_at: settings?.zailom_pay_kyc_updated_at ?? null,
        name: settings?.recipient_name ?? null,
        document: settings?.recipient_document ?? null,
        email: settings?.recipient_email ?? null,
        phone: settings?.recipient_phone ?? null,
        type: settings?.recipient_type ?? null,
        pix_key: settings?.[pixKeyColumn] ?? null,
        pix_key_type: settings?.[pixKeyTypeColumn] ?? null,
        registration_status: registration?.registrationStatus ?? null,
        registration_error_code: registration?.registrationErrorCode ?? null,
        retry_scheduled: registration?.retryScheduled ?? false,
      };
    }

    // Saque da carteira da empresa é ato do dono (mesmo que ele também
    // seja funcionário fixo e receba salário como fixo). Cadastro/status/
    // saldo seguem settings.view_payments; sacar/cancelar, só o dono.
    async function assertCompanyOwner() {
      if (scope !== "company") return;
      const [{ data: company }, { data: employee }] = await Promise.all([
        admin.from("companies").select("owner_email").eq("id", companyId).maybeSingle(),
        admin.from("employees").select("role").eq("company_id", companyId).eq("user_id", userId).maybeSingle(),
      ]);
      const isOwner =
        String(company?.owner_email || "").trim().toLowerCase() ===
          String(authData.user.email || "").trim().toLowerCase() ||
        employee?.role === "owner";
      if (!isOwner) {
        throw new UserError("O saque da carteira da empresa é feito pelo dono da empresa.", 403);
      }
    }

    const settings = await loadSettings();
    const participantId = str(settings?.zailom_pay_participant_id);

    const environment = payEnvironment(payConfig);
    const digits = (v: unknown) => String(v ?? "").replace(/\D/g, "");

    // Mesmo titular em outro papel da MESMA empresa (empresa em Config.
    // Pagamentos, sócio em Meu investimento, autônomo): um cadastro de
    // identidade só na Z2PAY (o Pay reaproveita o recebedor pelo
    // documento), status sincronizado entre os papéis, mas saldo
    // separado por carteira — participant_id próprio de cada papel.
    async function sameHolderSiblings(document: string) {
      const doc = digits(document);
      if (!doc) return [] as Array<Record<string, any>>;
      const [companyRes, partnersRes, employeesRes] = await Promise.all([
        admin.from("company_payment_settings").select("*").eq("company_id", companyId).maybeSingle(),
        admin.from("company_partners").select("*").eq("company_id", companyId),
        admin.from("employee_payment_settings").select("*").eq("company_id", companyId),
      ]);
      const rows: Array<Record<string, any>> = [];
      const push = (rowScope: string, row: any, id: string) => {
        if (row && digits(row.recipient_document) === doc &&
            !(rowScope === scope && String(id) === String(ownerFilter.value))) {
          rows.push({ scope: rowScope, id, ...row });
        }
      };
      push("company", companyRes.data, String(companyId));
      for (const r of partnersRes.data ?? []) push("partner", r, String(r.id));
      for (const r of employeesRes.data ?? []) push("autonomous", r, String(r.employee_id));
      return rows;
    }

    async function propagateStatusToSiblings(document: string, patch: Record<string, unknown>) {
      for (const sibling of await sameHolderSiblings(document)) {
        const siblingTable = sibling.scope === "company"
          ? "company_payment_settings"
          : sibling.scope === "partner" ? "company_partners" : "employee_payment_settings";
        const siblingColumn = sibling.scope === "company"
          ? "company_id" : sibling.scope === "partner" ? "id" : "employee_id";
        // Só status/vínculo do provedor sincronizam; dados e saldo de
        // cada papel continuam próprios.
        await admin.from(siblingTable).update(patch).eq(siblingColumn, sibling.id);
      }
    }

    function sameHolderView(siblings: Array<Record<string, any>>) {
      if (!siblings.length) return null;
      const labels: Record<string, string> = {
        company: "empresa (Configurações → Pagamento)",
        partner: "sócio (Meu investimento)",
        autonomous: "profissional autônomo (Minha carteira)",
      };
      return {
        shared: true,
        scopes: siblings.map((x) => x.scope),
        message: `Mesmo titular já cadastrado como ${siblings.map((x) => labels[x.scope]).join(" e ")}: é um cadastro de identidade só, o status da verificação é o mesmo nos dois lugares e o saldo continua separado por carteira.`,
      };
    }

    // Grava vínculo/status vindo do Pay. Aprovação simulada/manual nunca
    // vira "aprovado": fica pendente com a marca de simulação, até o
    // provedor confirmar por sync/webhook. Aprovação que o cadastro já
    // devolve (recebedor reaproveitado) é reconfirmada por sync antes
    // de valer.
    async function persistRecipient(recipient: any, validated?: any) {
      let status = normalizeKycStatus(recipient.kycStatus);
      let simulated = recipient.simulated === true;
      // Prova explícita do Pay neste ambiente. Sandbox: aprovação
      // automática de teste (sem documento), válida só no sandbox.
      // Produção: só com verificação real. Aprovado gravado sem prova
      // (ambiente nulo/divergente) NÃO vale: sincroniza e, sem prova,
      // volta para pendente para gerar o link de documento.
      let proofEnvironment: string | null =
        recipient.kycApproved === true ? (recipient.environment ?? environment) : null;
      if (status === "approved" && !simulated && recipient.participantId &&
          !(recipient.kycApproved === true && proofEnvironment === environment)) {
        try {
          const synced = await syncZailomPayRecipient(payConfig, recipient.participantId);
          simulated = synced.simulated === true;
          proofEnvironment = synced.kycApproved === true
            ? (synced.environment ?? environment) : null;
          status = simulated || proofEnvironment !== environment
            ? "pending" : normalizeKycStatus(synced.kycStatus);
          if (synced.recipientId) recipient.recipientId = synced.recipientId;
          if (synced.kycUrl) recipient.kycUrl = synced.kycUrl;
        } catch {
          // Sem reconfirmar no provedor, não declara aprovado.
          status = "pending";
          proofEnvironment = null;
        }
      } else if (status === "approved" && simulated) {
        status = "pending";
        proofEnvironment = null;
      }
      const storedEnvironment = status === "approved" ? proofEnvironment : environment;
      const patch: Record<string, unknown> = {
        zailom_pay_participant_id: recipient.participantId,
        zailom_pay_recipient_id: recipient.recipientId ?? null,
        zailom_pay_kyc_status: status,
        zailom_pay_kyc_simulated: simulated,
        zailom_pay_environment: storedEnvironment,
        zailom_pay_kyc_updated_at: new Date().toISOString(),
      };
      if (validated) {
        patch.recipient_name = validated.name;
        patch.recipient_document = validated.document;
        patch.recipient_email = validated.email;
        patch.recipient_phone = validated.phone;
        patch.recipient_type = validated.type;
        patch[pixKeyColumn] = validated.pixKey;
        patch[pixKeyTypeColumn] = validated.pixKeyType;
      }
      await saveSettings(patch);
      const document = validated?.document ?? settings?.recipient_document;
      if (document) {
        await propagateStatusToSiblings(document, {
          zailom_pay_recipient_id: patch.zailom_pay_recipient_id,
          zailom_pay_kyc_status: status,
          zailom_pay_kyc_simulated: simulated,
          zailom_pay_environment: storedEnvironment,
          zailom_pay_kyc_updated_at: patch.zailom_pay_kyc_updated_at,
        });
      }
      return { status, simulated, environment: storedEnvironment, testApproval: status === "approved" && storedEnvironment === "sandbox" };
    }

    // Depois de enviar o cadastro, gera o link real de verificação na
    // Z2PAY (via Pay) na hora. Falha do link não desfaz o cadastro:
    // devolve o motivo específico para a tela mostrar.
    async function ensureKycLink(recipient: any, status: string) {
      if (status === "approved") {
        return {
          kyc_url: null, kyc_link_error: null, already_approved: true,
          environment, test_approval: environment === "sandbox",
        };
      }
      if (recipient.kycUrl) return { kyc_url: recipient.kycUrl, kyc_link_error: null, already_approved: false };
      // Sync/cadastro já tentou gerar o link no Pay: não chamar o
      // endpoint de novo (era essa segunda consulta que falhava com
      // erro genérico); mostrar a causa que o Pay já devolveu.
      if (recipient.kycLinkError) return { kyc_url: null, kyc_link_error: recipient.kycLinkError, already_approved: false };
      if (!recipient.participantId || !recipient.recipientId) {
        return {
          kyc_url: null, already_approved: false,
          kyc_link_error: "O cadastro foi enviado, mas ainda não foi criado na Z2PAY, então o link de verificação ainda não existe. Toque em Atualizar status em instantes.",
        };
      }
      try {
        const link = await createZailomPayKycLink(payConfig, recipient.participantId);
        if (link.alreadyApproved) {
          // Pay provou aprovação neste ambiente: grava ambiente/prova
          // aqui (sandbox = teste) em vez de responder "já aprovado"
          // como erro enquanto a tela bloqueava o saque.
          const synced = await syncZailomPayRecipient(payConfig, recipient.participantId);
          const persisted = await persistRecipient({
            ...synced,
            participantId: recipient.participantId,
            recipientId: synced.recipientId ?? recipient.recipientId,
          });
          return {
            kyc_url: null, kyc_link_error: null,
            already_approved: persisted.status === "approved",
            environment: persisted.environment,
            test_approval: persisted.testApproval,
          };
        }
        return { kyc_url: link.kycUrl, kyc_link_error: null, already_approved: false };
      } catch (e: any) {
        return { kyc_url: null, already_approved: false, kyc_link_error: e?.message ?? "Não foi possível gerar o link de verificação agora." };
      }
    }

    // Todas as obrigações da carteira da empresa, linha a linha, sem
    // contar duas vezes: reserva de conta/sócio já está em
    // wallet_reserves; conta pendente ainda sem reserva entra à parte;
    // fechamento de sócio só entra no que passar da reserva dele.
    async function companyObligations() {
      const [reservesRes, billsRes, partnerItemsRes, partnersRes, payoutsRes] =
        await Promise.all([
          admin.from("wallet_reserves").select("amount,kind").eq("company_id", companyId).eq("active", true),
          admin.from("company_bills").select("amount,status").eq("company_id", companyId).in("status", ["pending", "reserved"]),
          admin.from("partner_closing_items")
            .select("amount,kind,partner_id,partner_profit_closings!inner(status)")
            .eq("company_id", companyId).eq("payment_status", "pending")
            .eq("partner_profit_closings.status", "confirmed"),
          admin.from("company_partners").select("id,pro_labore_amount,works_in_operation,active").eq("company_id", companyId),
          admin.from("autonomous_payouts").select("amount_to_employee,status").eq("company_id", companyId)
            .in("status", ["pending", "failed"]),
        ]);
      if (reservesRes.error) {
        throw new UserError("Não foi possível conferir as reservas da carteira (salários e custos). Tente novamente em instantes.", 503);
      }
      const sum = (rows: any[] | null, pick: (r: any) => number) =>
        Math.round((rows ?? []).reduce((acc, r) => acc + (pick(r) || 0), 0) * 100) / 100;
      const reserves = reservesRes.data ?? [];
      const byKind = (kind: string) => sum(reserves.filter((r: any) => r.kind === kind), (r) => Number(r.amount));
      const salary = byKind("salary");
      const billReserved = byKind("bill");
      const partnerReserved = byKind("partner");
      const otherReserved = Math.max(0, sum(reserves, (r) => Number(r.amount)) - salary - billReserved - partnerReserved);
      const billsPending = billsRes.error ? 0
        : sum((billsRes.data ?? []).filter((b: any) => b.status === "pending"), (b) => Number(b.amount));
      const partnerItems = partnerItemsRes.error ? [] : (partnerItemsRes.data ?? []);
      const partnerPending = Math.max(0, sum(partnerItems, (i) => Number(i.amount)) - partnerReserved);
      // Pró-labore do mês ainda sem fechamento confirmado.
      const proLaborePendingByPartner = new Map<string, number>();
      for (const item of partnerItems as any[]) {
        if (item.kind === "pro_labore") {
          proLaborePendingByPartner.set(item.partner_id,
            (proLaborePendingByPartner.get(item.partner_id) ?? 0) + (Number(item.amount) || 0));
        }
      }
      const proLabore = partnersRes.error ? 0 : sum(
        (partnersRes.data ?? []).filter((p: any) => p.active !== false && p.works_in_operation),
        (p) => Math.max(0, (Number(p.pro_labore_amount) || 0) - (proLaborePendingByPartner.get(p.id) ?? 0)),
      );
      const autonomous = payoutsRes.error ? 0 : sum(payoutsRes.data, (r) => Number(r.amount_to_employee));
      return [
        { key: "salary", label: "Salários dos funcionários fixos (reservado)", amount: salary },
        { key: "bills_reserved", label: "Contas da empresa reservadas", amount: billReserved },
        { key: "bills_pending", label: "Contas da empresa pendentes (ainda sem reserva)", amount: billsPending },
        { key: "partner_reserved", label: "Pró-labore/lucro de sócios reservado", amount: partnerReserved },
        { key: "partner_pending", label: "Pró-labore/lucro de sócios confirmado a pagar", amount: partnerPending },
        { key: "pro_labore", label: "Pró-labore do mês ainda sem fechamento", amount: proLabore },
        { key: "autonomous", label: "Parte dos profissionais autônomos a creditar", amount: autonomous },
        { key: "other_reserved", label: "Outras reservas com destinação", amount: otherReserved },
      ];
    }

    async function companyTotalBalance(payAvailable: number) {
      // Saldo total registrado = Pay + banco/maquininha + espécie
      // (wallet_balances). Sem ledger, usa só o Pay (conservador).
      try {
        const { data: wallet } = await admin.from("wallets").select("id")
          .eq("company_id", companyId).eq("owner_type", "company").is("employee_id", null).maybeSingle();
        if (!wallet?.id) return payAvailable;
        const { data: bal } = await admin.from("wallet_balances")
          .select("company_balance,cash_on_hand").eq("wallet_id", wallet.id).maybeSingle();
        return Math.round((payAvailable + (Number(bal?.company_balance) || 0) +
          (Number(bal?.cash_on_hand) || 0)) * 100) / 100;
      } catch {
        return payAvailable;
      }
    }

    async function registerStoredRecipient() {
      const validated = validateRecipientInput({
        name: settings?.recipient_name,
        document: settings?.recipient_document,
        email: settings?.recipient_email,
        phone: settings?.recipient_phone,
        type: settings?.recipient_type,
        pixKey: settings?.[pixKeyColumn],
        pixKeyType: settings?.[pixKeyTypeColumn],
      });
      if (!validated.ok) throw new UserError(validated.error);
      const recipient = await registerZailomPayRecipient(payConfig, {
        externalOrganizationId: scope === "company"
          ? companyId!
          : scope === "partner"
            ? `partner:${partnerId}`
            : `employee:${employeeId}`,
        recipient: validated.value,
      });
      if (!recipient.participantId) {
        throw new ZailomPayError(
          "O Zailom Pay não retornou o identificador do recebedor. Nada foi gravado; tente novamente.",
          503,
          "zailom_pay_bad_response",
        );
      }
      const persisted = await persistRecipient(recipient, validated.value);
      return { recipient, status: persisted.status };
    }

    function balanceView(balance: any, free: any) {
      return {
        available: balance.available,
        pending: balance.pending,
        reserved: balance.reserved,
        gross_available: balance.grossAvailable,
        paid_split: balance.paidSplit,
        withdrawn: balance.withdrawn,
        provider_withdrawable: balance.providerWithdrawable,
        provider_balance_error: balance.providerBalanceError,
        currency: balance.currency,
        obligations: free?.lines ?? [],
        obligations_total: free?.obligationsTotal ?? 0,
        free_total: free?.freeTotal ?? balance.available,
        withdrawable: free?.withdrawable ?? balance.available,
      };
    }

    switch (action) {
      case "link_online_wallet": {
        if (scope !== "company") throw new UserError("Código da carteira é só da empresa.", 400);
        const code = String(body.wallet_code ?? "").trim().toUpperCase();
        if (!code) throw new UserError("Cole o código da carteira da empresa para vincular os pagamentos online.", 422);
        const current = await loadSettings();
        if (!current?.wallet_public_code || !current?.zailom_pay_participant_id) {
          throw new UserError("Carteira da empresa ainda sem código: cadastre a empresa na Carteira da empresa primeiro.", 422);
        }
        if (code !== String(current.wallet_public_code).toUpperCase()) {
          throw new UserError("Código divergente da carteira desta empresa. Pagamentos online bloqueados: confira o código na Carteira da empresa e cole o mesmo aqui.", 422);
        }
        const approvedReal = isKycApprovedReal({ status: current.zailom_pay_kyc_status, simulated: current.zailom_pay_kyc_simulated, storedEnvironment: current.zailom_pay_environment, currentEnvironment: payEnvironment(payConfig) });
        if (!approvedReal) throw new UserError("Carteira da empresa ainda sem verificação aprovada neste ambiente. Conclua o KYC na Carteira da empresa antes de ativar pagamentos online.", 422);
        const previous = current.online_wallet_code ? String(current.online_wallet_code).toUpperCase() : null;
        if (previous && previous !== code) {
          const reason = String(body.change_reason ?? "").trim();
          if (body.confirm_change !== true || reason.length < 10) throw new UserError("Código já salvo e travado. Troca só pelo dono, com confirmação e motivo de pelo menos 10 caracteres.", 422);
          const { data: comp } = await admin.from("companies").select("owner_email").eq("id", companyId).maybeSingle();
          const { data: emp } = await admin.from("employees").select("role").eq("company_id", companyId).eq("user_id", userId).maybeSingle();
          const isOwner = String(comp?.owner_email ?? "").trim().toLowerCase() === String(authData.user.email ?? "").trim().toLowerCase() || emp?.role === "owner";
          if (!isOwner) throw new UserError("Só o dono da empresa pode trocar o código já salvo.", 403);
          await admin.from("wallet_code_changes").insert({ company_id: companyId, changed_by: userId, previous_code: previous, new_code: code, reason });
        }
        await saveSettings({ online_wallet_code: code });
        return json({ recipient: recipientView(await loadSettings()), wallet_linked: true });
      }
      case "register": {
        const validated = validateRecipientInput({
          name: body.name,
          document: body.document,
          email: body.email,
          phone: body.phone,
          type: body.type,
          pixKey: body.pix_key,
          pixKeyType: body.pix_key_type,
        });
        if (!validated.ok) throw new UserError(validated.error);
        // Cadastro já enviado/aprovado: dados travados no servidor.
        // Reenviar os MESMOS dados só sincroniza e gera o link de novo;
        // mudar qualquer dado é só pelo suporte.
        if (recipientDataLocked({ participantId, status: settings?.zailom_pay_kyc_status })) {
          const same = digits(settings?.recipient_document) === validated.value.document &&
            String(settings?.recipient_name ?? "").trim().toLowerCase() === validated.value.name.toLowerCase() &&
            String(settings?.recipient_email ?? "").trim().toLowerCase() === validated.value.email &&
            String(settings?.[pixKeyColumn] ?? "").trim() === validated.value.pixKey;
          if (!same) {
            throw new UserError(
              "Os dados do recebedor já foram enviados ao Zailom Pay e estão travados para alteração. Para corrigir nome, CPF/CNPJ, e-mail ou chave PIX, fale com o suporte.",
              409,
            );
          }
          const { recipient, status } = settings?.zailom_pay_recipient_id
            ? await (async () => {
                const synced = await syncZailomPayRecipient(payConfig, participantId!);
                const persisted = await persistRecipient({
                  ...synced,
                  participantId,
                  recipientId: synced.recipientId ?? settings?.zailom_pay_recipient_id,
                });
                return { recipient: { ...synced, participantId, recipientId: synced.recipientId ?? settings?.zailom_pay_recipient_id }, status: persisted.status };
              })()
            : await registerStoredRecipient();
          const link = await ensureKycLink(recipient, status);
          return json({
            recipient: recipientView(await loadSettings(), recipient),
            same_holder: sameHolderView(await sameHolderSiblings(validated.value.document)),
            ...link,
          });
        }
        const siblings = await sameHolderSiblings(validated.value.document);
        const recipient = await registerZailomPayRecipient(payConfig, {
          externalOrganizationId: scope === "company"
            ? companyId!
            : scope === "partner"
              ? `partner:${partnerId}`
              : `employee:${employeeId}`,
          recipient: validated.value,
        });
        if (!recipient.participantId) {
          throw new ZailomPayError(
            "O Zailom Pay não retornou o identificador do recebedor. Nada foi gravado; tente novamente.",
            503,
            "zailom_pay_bad_response",
          );
        }
        const persisted = await persistRecipient(recipient, validated.value);
        // Link real de verificação gerado na hora (via Pay/Z2PAY) para
        // a tela abrir automaticamente; pendente até sync/webhook.
        const link = await ensureKycLink(recipient, persisted.status);
        return json({
          recipient: recipientView(await loadSettings(), recipient),
          same_holder: sameHolderView(siblings),
          ...link,
        });
      }

      case "status": {
        if (!participantId) {
          const siblings = settings?.recipient_document
            ? await sameHolderSiblings(settings.recipient_document) : [];
          return json({ recipient: recipientView(settings), same_holder: sameHolderView(siblings) });
        }
        // Participante sem recebedor no provedor: atualizar status
        // tenta concluir/reaproveitar o cadastro com os dados salvos.
        if (!settings?.zailom_pay_recipient_id) {
          const { recipient, status } = await registerStoredRecipient();
          const link = await ensureKycLink(recipient, status);
          return json({
            recipient: recipientView(await loadSettings(), recipient),
            same_holder: sameHolderView(await sameHolderSiblings(settings?.recipient_document ?? "")),
            ...link,
          });
        }
        const recipient = await syncZailomPayRecipient(payConfig, participantId);
        const persisted = await persistRecipient({
          ...recipient,
          participantId,
          recipientId: recipient.recipientId ?? settings?.zailom_pay_recipient_id ?? null,
        });
        const link = await ensureKycLink(
          { ...recipient, participantId, recipientId: recipient.recipientId ?? settings?.zailom_pay_recipient_id },
          persisted.status);
        return json({
          recipient: recipientView(await loadSettings()),
          same_holder: sameHolderView(await sameHolderSiblings(settings?.recipient_document ?? "")),
          ...link,
        });
      }

      case "kyc_link": {
        if (!participantId) {
          throw new UserError("Cadastre os dados do recebedor primeiro para gerar o link de verificação.");
        }
        // Nunca decidir pelo status gravado sozinho: aprovado antigo
        // sem ambiente/prova (ex.: só dados Booking→Pay, nenhum
        // documento) sincroniza no Pay primeiro. Com prova sandbox,
        // devolve aprovação de teste rotulada; sem prova, gera o link
        // real de verificação. "Já aprovado" não é erro.
        if (!settings?.zailom_pay_recipient_id) {
          const { recipient, status } = await registerStoredRecipient();
          if (!recipient.recipientId) {
            throw new UserError(
              "O cadastro ainda não foi criado no Zailom Pay, então não há link de verificação. Confira nome, CPF/CNPJ, e-mail e chave PIX do mesmo titular e toque em Atualizar cadastro.",
              409,
            );
          }
          const link = await ensureKycLink(recipient, status);
          return json({
            ...link, expires_at: null,
            recipient: recipientView(await loadSettings()),
          });
        }
        const synced = await syncZailomPayRecipient(payConfig, participantId);
        const persisted = await persistRecipient({
          ...synced,
          participantId,
          recipientId: synced.recipientId ?? settings?.zailom_pay_recipient_id ?? null,
        });
        const link = await ensureKycLink(
          { ...synced, participantId, recipientId: synced.recipientId ?? settings?.zailom_pay_recipient_id },
          persisted.status);
        return json({
          ...link, expires_at: null,
          recipient: recipientView(await loadSettings()),
        });
      }

      case "balance": {
        if (!participantId) {
          throw new UserError("Recebedor ainda não cadastrado no Zailom Pay: não há saldo para consultar. Envie o cadastro primeiro.", 409);
        }
        // Causa exata: erro do Pay sobe com código/mensagem específicos
        // (requestJson), nunca genérico. Status é sincronizado junto
        // para a tela não mostrar aprovado velho/simulado.
        const balance = await getZailomPayBalance(payConfig, participantId);
        let freshSettings = settings;
        try {
          const synced = await syncZailomPayRecipient(payConfig, participantId);
          await persistRecipient({
            ...synced,
            participantId,
            recipientId: synced.recipientId ?? settings?.zailom_pay_recipient_id ?? null,
          });
          freshSettings = await loadSettings();
        } catch (e: any) {
          // Saldo veio, mas o status não confirmou: avisa o motivo sem
          // esconder o saldo nem declarar aprovação.
          return json({
            balance: balanceView(balance, null),
            recipient: recipientView(settings),
            status_sync_error: e?.message ?? "Não foi possível sincronizar o status da verificação agora.",
          });
        }
        const obligations = scope === "company" ? await companyObligations() : [];
        const totalBalance = scope === "company"
          ? await companyTotalBalance(balance.available) : balance.available;
        const free = computeFreeBalance({
          payAvailable: balance.providerWithdrawable != null
            ? Math.min(balance.available, balance.providerWithdrawable)
            : balance.available,
          totalBalance,
          obligations,
        });
        return json({
          balance: balanceView(balance, free),
          recipient: recipientView(freshSettings),
          same_holder: sameHolderView(await sameHolderSiblings(freshSettings?.recipient_document ?? "")),
        });
      }

      case "withdraw": {
        await assertCompanyOwner();
        if (!participantId) {
          throw new UserError("Cadastre o recebedor e conclua a verificação de identidade antes de sacar.");
        }
        // Aprovação precisa ser real e deste ambiente, reconfirmada no
        // provedor agora — simulada/manual/de outro ambiente não saca.
        const synced = await syncZailomPayRecipient(payConfig, participantId);
        const persisted = await persistRecipient({
          ...synced,
          participantId,
          recipientId: synced.recipientId ?? settings?.zailom_pay_recipient_id ?? null,
        });
        if (persisted.status !== "approved" || persisted.simulated) {
          throw new UserError(
            persisted.simulated
              ? "Saque bloqueado: a aprovação registrada é simulada (ambiente de teste/manual) e não vale como verificação aprovada. Conclua a verificação real pelo link para liberar o saque."
              : "Saque bloqueado: a verificação de identidade (KYC) ainda não foi aprovada no Zailom Pay. Conclua a verificação e atualize o status para liberar o saque.",
            422,
          );
        }
        const pixKey = str(settings?.[pixKeyColumn]);
        if (!pixKey) {
          throw new UserError("Cadastre a chave PIX de saque (do mesmo titular) antes de pedir o saque.");
        }
        const idempotencyKey = str(body.idempotency_key);
        if (!idempotencyKey || idempotencyKey.length > 180) {
          throw new UserError("Pedido de saque sem identificador. Recarregue a tela e tente novamente.");
        }
        const balance = await getZailomPayBalance(payConfig, participantId);
        // Teto = livre após TODAS as obrigações (salários fixos,
        // contas/reservas, sócios/pró-labore, autônomos), nunca acima
        // do saldo liberado no Pay/Z2PAY. Sem conferir, não saca.
        const obligations = scope === "company" ? await companyObligations() : [];
        const totalBalance = scope === "company"
          ? await companyTotalBalance(balance.available) : balance.available;
        const free = computeFreeBalance({
          payAvailable: balance.providerWithdrawable != null
            ? Math.min(balance.available, balance.providerWithdrawable)
            : balance.available,
          totalBalance,
          obligations,
        });
        if (free.withdrawable <= 0) {
          throw new UserError(
            scope === "company"
              ? "Sem saldo livre para saque: o saldo está todo comprometido com obrigações (salários, contas, reservas e demais destinações) ou ainda não foi liberado."
              : "Sem saldo livre para saque nesta carteira.",
            422,
          );
        }
        const validated = validateWithdrawalAmount(body.amount, free.withdrawable);
        if (!validated.ok) {
          throw new UserError(
            `Saque acima do saldo livre de R$ ${free.withdrawable.toFixed(2).replace(".", ",")}: obrigações de R$ ${free.obligationsTotal.toFixed(2).replace(".", ",")} (salários, contas, reservas e demais destinações) não sacam.`,
            422,
          );
        }
        const withdrawal = await createZailomPayWithdrawal(payConfig, {
          participantId,
          amount: validated.value,
          pixKey,
          idempotencyKey: `booking-withdrawal:${scope}:${ownerFilter.value}:${idempotencyKey}`,
        });
        return json({
          withdrawal: {
            id: withdrawal.id,
            status: withdrawal.status,
            amount: withdrawal.amount,
            created_at: withdrawal.createdAt,
          },
        });
      }

      case "withdrawals": {
        if (!participantId) return json({ withdrawals: [] });
        const withdrawals = await listZailomPayWithdrawals(payConfig, participantId);
        return json({
          withdrawals: withdrawals.map((w) => ({
            id: w.id,
            status: w.status,
            amount: w.amount,
            created_at: w.createdAt,
          })),
        });
      }

      case "cancel_withdrawal": {
        await assertCompanyOwner();
        if (!participantId) throw new UserError("Recebedor ainda não cadastrado no Zailom Pay.");
        const withdrawalId = str(body.withdrawal_id);
        if (!withdrawalId) throw new UserError("Saque não identificado.");
        const withdrawal = await cancelZailomPayWithdrawal(payConfig, {
          participantId,
          withdrawalId,
        });
        return json({
          withdrawal: { id: withdrawal.id, status: withdrawal.status, amount: withdrawal.amount },
        });
      }

      default:
        throw new UserError("Ação desconhecida.");
    }
  } catch (error: any) {
    console.error("[ZAILOM_PAY_RECIPIENT] Error:", error?.message);
    const known = error instanceof UserError || error instanceof ZailomPayError;
    return json(
      {
        error: known
          ? error.message
          : "Não foi possível concluir a operação no Zailom Pay agora. Tente novamente em instantes.",
        code: error instanceof ZailomPayError ? error.code : undefined,
      },
      known && typeof error.status === "number" ? error.status : 500,
    );
  }
});
