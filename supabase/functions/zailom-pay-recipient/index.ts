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
  createZailomPayKycLink,
  createZailomPayWithdrawal,
  getZailomPayBalance,
  isKycApproved,
  listZailomPayWithdrawals,
  normalizeKycStatus,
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
      const { data: allowed, error } = await scoped.rpc("user_has_company_permission", {
        _company_id: companyId,
        _permission_code: "settings.view_payments",
      });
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

    function recipientView(settings: Record<string, any> | null, registration?: any) {
      return {
        participant_id: settings?.zailom_pay_participant_id ?? null,
        recipient_id: settings?.zailom_pay_recipient_id ?? null,
        kyc_status: settings?.zailom_pay_kyc_status ?? "not_registered",
        kyc_approved: isKycApproved(settings?.zailom_pay_kyc_status),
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

    const payConfig = zailomPayConfigFromEnv((name) => Deno.env.get(name));
    if (!payConfig) {
      throw new ZailomPayError(
        "O recebimento pelo Zailom Pay ainda não está configurado no servidor.",
        503,
        "zailom_pay_not_configured",
      );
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
      await saveSettings({
        recipient_name: validated.value.name,
        recipient_document: validated.value.document,
        recipient_email: validated.value.email,
        recipient_phone: validated.value.phone,
        recipient_type: validated.value.type,
        [pixKeyColumn]: validated.value.pixKey,
        [pixKeyTypeColumn]: validated.value.pixKeyType,
        zailom_pay_participant_id: recipient.participantId,
        zailom_pay_recipient_id: recipient.recipientId,
        zailom_pay_kyc_status: recipient.kycStatus,
        zailom_pay_kyc_updated_at: new Date().toISOString(),
      });
      return recipient;
    }

    switch (action) {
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
        await saveSettings({
          recipient_name: validated.value.name,
          recipient_document: validated.value.document,
          recipient_email: validated.value.email,
          recipient_phone: validated.value.phone,
          recipient_type: validated.value.type,
          [pixKeyColumn]: validated.value.pixKey,
          [pixKeyTypeColumn]: validated.value.pixKeyType,
          zailom_pay_participant_id: recipient.participantId,
          zailom_pay_recipient_id: recipient.recipientId,
          zailom_pay_kyc_status: recipient.kycStatus,
          zailom_pay_kyc_updated_at: new Date().toISOString(),
        });
        // O Pay pode devolver o link de KYC já no cadastro: repassa para a
        // tela mostrar na hora, sem persistir (link efêmero).
        return json({
          recipient: recipientView(await loadSettings(), recipient),
          kyc_url: recipient.kycUrl,
        });
      }

      case "status": {
        if (!participantId) return json({ recipient: recipientView(settings) });
        // Participante sem recebedor no provedor: atualizar status
        // tenta concluir/reaproveitar o cadastro com os dados salvos,
        // em vez de só responder "aguardando cadastro".
        if (!settings?.zailom_pay_recipient_id) {
          const recipient = await registerStoredRecipient();
          return json({
            recipient: recipientView(await loadSettings(), recipient),
            kyc_url: recipient.kycUrl,
          });
        }
        const recipient = await syncZailomPayRecipient(payConfig, participantId);
        await saveSettings({
          zailom_pay_recipient_id: recipient.recipientId ?? settings?.zailom_pay_recipient_id ?? null,
          zailom_pay_kyc_status: normalizeKycStatus(recipient.kycStatus),
          zailom_pay_kyc_updated_at: new Date().toISOString(),
        });
        return json({ recipient: recipientView(await loadSettings()) });
      }

      case "kyc_link": {
        if (!participantId) {
          throw new UserError("Cadastre os dados do recebedor primeiro para gerar o link de verificação.");
        }
        if (isKycApproved(settings?.zailom_pay_kyc_status)) {
          throw new UserError("A verificação de identidade já está aprovada; não precisa de novo link.");
        }
        let effectiveParticipantId = participantId;
        if (!settings?.zailom_pay_recipient_id) {
          const recipient = await registerStoredRecipient();
          effectiveParticipantId = recipient.participantId!;
          if (!recipient.recipientId) {
            throw new UserError(
              "O cadastro ainda não foi criado no Zailom Pay, então não há link de verificação. Confira nome, CPF/CNPJ, e-mail e chave PIX do mesmo titular e toque em Atualizar cadastro.",
              409,
            );
          }
          if (recipient.kycUrl) {
            return json({ kyc_url: recipient.kycUrl, expires_at: null });
          }
        }
        const link = await createZailomPayKycLink(payConfig, effectiveParticipantId);
        return json({ kyc_url: link.kycUrl, expires_at: link.expiresAt });
      }

      case "balance": {
        if (!participantId) {
          throw new UserError("Recebedor ainda não cadastrado no Zailom Pay: não há saldo para consultar.");
        }
        const balance = await getZailomPayBalance(payConfig, participantId);
        return json({
          balance: { available: balance.available, pending: balance.pending, currency: balance.currency },
          recipient: recipientView(settings),
        });
      }

      case "withdraw": {
        await assertCompanyOwner();
        if (!participantId) {
          throw new UserError("Cadastre o recebedor e conclua a verificação de identidade antes de sacar.");
        }
        if (!isKycApproved(settings?.zailom_pay_kyc_status)) {
          throw new UserError(
            "Saque bloqueado: a verificação de identidade (KYC) ainda não foi aprovada no Zailom Pay. Conclua a verificação para liberar o saque.",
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
        // Confere o saldo antes para recusar com motivo claro; o Pay
        // repete a conferência e a idempotência no pedido.
        const balance = await getZailomPayBalance(payConfig, participantId);
        // Carteira da empresa: salário de fixo, custos e demais reservas
        // ativas (wallet_reserves) não sacam. O teto é o saldo no Pay
        // menos as reservas; sem conseguir conferir, não saca no escuro.
        let withdrawableCap = balance.available;
        if (scope === "company") {
          const { data: reserves, error: reservesError } = await admin
            .from("wallet_reserves")
            .select("amount")
            .eq("company_id", companyId)
            .eq("active", true);
          if (reservesError) {
            throw new UserError(
              "Não foi possível conferir as reservas da carteira (salários e custos) antes do saque. Tente novamente em instantes.",
              503,
            );
          }
          const reservedTotal = (reserves ?? []).reduce(
            (sum: number, r: any) => sum + (Number(r.amount) || 0),
            0,
          );
          withdrawableCap = Math.max(0, Math.round((balance.available - reservedTotal) * 100) / 100);
        }
        const validated = validateWithdrawalAmount(body.amount, withdrawableCap);
        if (!validated.ok && scope === "company" && withdrawableCap < balance.available) {
          throw new UserError(
            "Saque acima do disponível: parte do saldo está reservada para salários, custos e valores com destinação, e valor reservado não saca.",
            422,
          );
        }
        if (!validated.ok) throw new UserError(validated.error, 422);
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
      },
      known && typeof error.status === "number" ? error.status : 500,
    );
  }
});
