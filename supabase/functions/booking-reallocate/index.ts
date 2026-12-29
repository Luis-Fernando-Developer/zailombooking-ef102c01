// booking-reallocate — caminho ÚNICO de realocação (quem atende recebe).
// verify_jwt = true (config.toml) + sessão/permissão conferidas aqui.
// Usado por ReassignBookingDialog, ReallocateDialog (troca e reagendamento)
// e IntervalConflictAlerts; AffectedBookingsDialog e AbsenceRiskAlerts
// chegam neles. Troca direta de bookings.employee_id pelo navegador é
// barrada pelo trigger da migration 2395.
//
// Regra (todas as combinações autônomo/fixo):
//  - Comissão de fixo: trigger trg_hr_sync_service_commission
//    (AFTER UPDATE OF employee_id/booking_date) chama
//    hr_apply_service_commission, que lê o employee ATUAL: fixo novo
//    ganha a comissão, autônomo reverte a do fixo anterior. Antes da
//    comprovação não há comissão; ela nasce já para quem atendeu.
//  - Pagamento online (Zailom Pay) confirmado OU pendente com divisão
//    divergente: POST /v1/charges/{id}/reallocate-split ANTES de trocar
//    employee_id, taxa intacta. Falha no Pay = NÃO realoca (erro em PT).
//    fixo->fixo: divisão é só empresa, nada muda no Pay.
//    autônomo->fixo: autonomous=null, empresa fica com total-taxa.
//    fixo->autônomo: repasse = % do acordo (autonomous_share_pct).
//    autônomo->autônomo: novo participante, % do acordo atual.
//  - Depois: bookings.employee_id/data/horário, booking_payments.metadata
//    (employee_id + divisão), autonomous_payouts criado/atualizado/
//    revertido conforme o novo tipo, histórico e aviso ao cliente.
//  - Pago no local: sem Pay; metadata + repasse 'local' pendente
//    (obrigação da empresa) criado/atualizado/revertido idem.
//  - Sem pagamento: nenhum registro monetário nasce antes do dinheiro;
//    a cobrança futura já calcula a divisão pelo novo profissional.
//    Repasse existente é atualizado/revertido mesmo assim.
// Idempotência: operation_id do cliente (mesmo em retry de sessão) vira
// a idempotency_key do Pay e a trava em booking_reallocation_requests
// (2395). Repetir a mesma realocação já feita só repara registros.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  reallocateZailomPaySplit,
  recipientGateError,
  zailomPayConfigFromEnv,
  ZailomPayError,
} from "../_shared/zailom-pay.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

class UserError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
const cents = (v: unknown) => Math.round((Number(v) || 0) * 100);
const lower = (v: unknown) => String(v ?? "").toLowerCase();
const PAID = ["confirmed", "paid", "received"];

/** "2026-12-29T14:00:00" | "14:00" | timestamptz -> "14:00:00" (relógio da parede). */
function toHHMMSS(v: unknown): string {
  const s = String(v ?? "");
  const iso = s.match(/T(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (iso) return `${iso[1]}:${iso[2]}:${iso[3] ?? "00"}`;
  const plain = s.match(/^(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (plain) return `${plain[1]}:${plain[2]}:${plain[3] ?? "00"}`;
  return "";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Método não permitido." }, 405);

  let admin: any = null;
  let claimId: string | null = null;
  let bookingMoved = false;
  try {
    const url = Deno.env.get("SUPABASE_URL") ?? "";
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!url || !anonKey || !serviceKey) throw new Error("supabase_env_missing");
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (!jwt) return json({ error: "Sessão não autenticada." }, 401);

    admin = createClient(url, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
    const { data: authData, error: authError } = await admin.auth.getUser(jwt);
    if (authError || !authData?.user) return json({ error: "Sessão inválida ou expirada." }, 401);
    const userId = authData.user.id;

    const body = await req.json().catch(() => ({}));
    const bookingId = String(body.booking_id ?? "").trim();
    const newEmployeeId = String(body.new_employee_id ?? "").trim();
    const operationId = String(body.operation_id ?? "").trim() || crypto.randomUUID();
    if (!bookingId || !newEmployeeId) {
      return json({ error: "Informe o agendamento e o novo profissional." }, 400);
    }

    const { data: booking, error: bErr } = await admin.from("bookings")
      .select("*").eq("id", bookingId).maybeSingle();
    if (bErr) throw new Error(`Falha ao ler o agendamento: ${bErr.message}`);
    if (!booking) return json({ error: "Agendamento não encontrado." }, 404);
    const companyId = String(booking.company_id);
    const fromEmployeeId: string | null = booking.employee_id ?? null;
    const employeeChanged = fromEmployeeId !== newEmployeeId;
    const state = lower(booking.booking_status);
    if (["cancelled", "canceled"].includes(state)) {
      throw new UserError("Agendamento cancelado não pode ser realocado.", 409);
    }
    if (state === "no_show" && employeeChanged) {
      throw new UserError("Agendamento com falta só pode ser reagendado com o mesmo profissional.", 409);
    }

    // Permissão conforme a tela: bookings.edit/manage_all, ou
    // bookings.manage_own no próprio atendimento (RPC oficial, sessão).
    const userClient = createClient(url, anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
      global: { headers: { Authorization: `Bearer ${jwt}` } },
    });
    const hasPerm = async (code: string) => {
      const { data, error } = await userClient.rpc("user_has_company_permission", {
        _company_id: companyId, _permission_code: code,
      });
      return !error && data === true;
    };
    const [canEdit, canAll, canOwn] = await Promise.all([
      hasPerm("bookings.edit"), hasPerm("bookings.manage_all"), hasPerm("bookings.manage_own"),
    ]);
    let isOwn = false;
    if (!canEdit && !canAll && canOwn && fromEmployeeId) {
      const { data: emp } = await admin.from("employees")
        .select("user_id").eq("id", fromEmployeeId).maybeSingle();
      isOwn = emp?.user_id === userId;
    }
    if (!canEdit && !canAll && !isOwn) {
      return json({ error: "Você não tem permissão para realocar este agendamento." }, 403);
    }

    // Novo profissional: mesma empresa; ativo quando troca quem atende.
    const { data: newEmp, error: neErr } = await admin.from("employees")
      .select("id, name, employee_type, is_active, company_id")
      .eq("id", newEmployeeId).eq("company_id", companyId).maybeSingle();
    if (neErr) throw new Error(`Falha ao ler o novo profissional: ${neErr.message}`);
    if (!newEmp) throw new UserError("O novo profissional não pertence a esta empresa.", 404);
    if (employeeChanged && newEmp.is_active === false) {
      throw new UserError("O novo profissional está inativo nesta empresa.", 409);
    }
    const newIsAutonomous = lower(newEmp.employee_type) === "autonomo";
    let oldIsAutonomous = false;
    if (fromEmployeeId && fromEmployeeId !== newEmployeeId) {
      const { data: oldEmp } = await admin.from("employees")
        .select("employee_type").eq("id", fromEmployeeId).maybeSingle();
      oldIsAutonomous = lower(oldEmp?.employee_type) === "autonomo";
    } else if (fromEmployeeId) {
      oldIsAutonomous = newIsAutonomous;
    }

    // Data/horário alvo (troca mantém; reagendamento move).
    const targetDate = String(body.booking_date ?? booking.booking_date ?? "").slice(0, 10);
    const targetStartRaw = body.start_time ?? booking.start_time ?? booking.booking_time;
    const targetStart = toHHMMSS(targetStartRaw);
    const scheduleChanged = targetDate !== String(booking.booking_date ?? "").slice(0, 10) ||
      (targetStart !== "" && targetStart !== toHHMMSS(booking.start_time ?? booking.booking_time));

    // Disponibilidade conforme o gate existente (mesmo das telas):
    // serviço único -> is_slot_available ignorando este agendamento.
    // Combo (sem service_id) mantém a conferência manual de hoje.
    if ((employeeChanged || scheduleChanged) && booking.service_id) {
      if (employeeChanged) {
        const { data: es, error: esErr } = await admin.from("employee_services")
          .select("employee_id").eq("service_id", booking.service_id)
          .eq("employee_id", newEmployeeId).maybeSingle();
        if (esErr) throw new Error(`Falha ao conferir o serviço do profissional: ${esErr.message}`);
        if (!es) throw new UserError("Este profissional não executa o serviço deste agendamento.", 409);
      }
      if (!targetDate || !targetStart) {
        throw new UserError("Data ou horário do agendamento inválidos para realocar.", 400);
      }
      const { data: ok, error: gateErr } = await userClient.rpc("is_slot_available", {
        p_company: companyId,
        p_employee: newEmployeeId,
        p_service: booking.service_id,
        p_date: targetDate,
        p_start: targetStart,
        p_ignore_booking: bookingId,
      });
      if (gateErr) throw new Error(`Falha ao conferir a disponibilidade: ${gateErr.message}`);
      if (!ok) {
        throw new UserError("Horário indisponível para este profissional. Escolha outro profissional ou outra data/horário.", 409);
      }
    }

    // Pagamentos do agendamento: online ativo, local confirmado, ou nenhum.
    const { data: payments, error: pErr } = await admin.from("booking_payments")
      .select("id, booking_id, company_id, provider, provider_payment_id, amount, status, method, paid_at, metadata, external_reference")
      .eq("booking_id", bookingId).order("created_at", { ascending: true });
    if (pErr) throw new Error(`Falha ao ler o pagamento: ${pErr.message}`);
    const rows: any[] = payments ?? [];
    const onlineActive = rows.filter((p) =>
      lower(p.provider) === "zailom_pay" && (PAID.includes(lower(p.status)) || lower(p.status) === "pending"));
    const onlineConfirmed = onlineActive.filter((p) => PAID.includes(lower(p.status)));
    const localConfirmed = rows.filter((p) =>
      lower(p.provider) === "local" && PAID.includes(lower(p.status)));
    const paymentState = onlineConfirmed.length ? "online_confirmed"
      : onlineActive.length ? "online_pending"
      : localConfirmed.length ? "local" : "unpaid";

    // Acordo e recebedores (só quando há dinheiro/divisão envolvida).
    let sharePct = 95;
    let companySide: { participant_id: string | null; recipient_id: string | null; kyc: string | null } =
      { participant_id: null, recipient_id: null, kyc: null };
    let autonomousSide: typeof companySide = { participant_id: null, recipient_id: null, kyc: null };
    if (onlineActive.length || localConfirmed.length) {
      const { data: settings, error: sErr } = await admin.from("company_payment_settings")
        .select("*").eq("company_id", companyId).maybeSingle();
      if (sErr) throw new Error(`Falha ao ler as configurações de pagamento: ${sErr.message}`);
      if (onlineActive.length && !settings) {
        throw new UserError("Não foi possível realocar: as configurações de recebimento desta empresa não foram encontradas. O agendamento continua com o profissional atual.", 409);
      }
      sharePct = Number(settings?.autonomous_share_pct ?? 95);
      companySide = {
        participant_id: String(settings?.zailom_pay_participant_id || "").trim() || null,
        recipient_id: String(settings?.zailom_pay_recipient_id || "").trim() || null,
        kyc: settings?.zailom_pay_kyc_status ?? null,
      };
      if (newIsAutonomous) {
        const { data: eps, error: epsErr } = await admin.from("employee_payment_settings")
          .select("zailom_pay_participant_id, zailom_pay_recipient_id, zailom_pay_kyc_status")
          .eq("employee_id", newEmployeeId).eq("company_id", companyId).maybeSingle();
        if (epsErr) throw new Error(`Falha ao ler o cadastro de recebedor do profissional: ${epsErr.message}`);
        autonomousSide = {
          participant_id: String(eps?.zailom_pay_participant_id || "").trim() || null,
          recipient_id: String(eps?.zailom_pay_recipient_id || "").trim() || null,
          kyc: eps?.zailom_pay_kyc_status ?? null,
        };
      }
    }

    // Plano da divisão por cobrança online. Taxa sempre a da cobrança
    // original (metadata.zailom_pay_split); empresa absorve o resto.
    interface Plan {
      payment: any;
      split: { autonomous_amount: number; zailom_fee_amount: number; company_amount: number; autonomous_share_pct: number };
      divergent: boolean;
    }
    const plans: Plan[] = [];
    for (const payment of onlineActive) {
      const amount = round2(Number(payment.amount) || 0);
      const oldSplit = payment.metadata?.zailom_pay_split ?? null;
      if (!oldSplit && (oldIsAutonomous || newIsAutonomous)) {
        throw new UserError("Não foi possível realocar: a divisão original deste pagamento online não está registrada, então não dá para transferir a parte do profissional com segurança. O agendamento continua com o profissional atual; fale com o suporte.", 409);
      }
      const fee = round2(Number(oldSplit?.zailom_fee_amount ?? 0));
      const autonomousAmount = newIsAutonomous ? round2(amount * sharePct / 100) : 0;
      const companyAmount = round2(amount - autonomousAmount - fee);
      if (companyAmount < 0) {
        throw new UserError("Não foi possível realocar: com a taxa já cobrada nesta cobrança, a parte do profissional pelo acordo atual não cabe no valor pago (a parte da empresa ficaria negativa). O agendamento continua com o profissional atual; ajuste o percentual do acordo ou fale com o suporte.", 409);
      }
      const split = {
        autonomous_amount: autonomousAmount,
        zailom_fee_amount: fee,
        company_amount: companyAmount,
        autonomous_share_pct: newIsAutonomous ? sharePct : 0,
      };
      const metaEmployee = payment.metadata?.employee_id ??
        payment.metadata?.booking_data?.employee_id ?? null;
      const storedParts = payment.metadata?.split_participants ?? null;
      const divergent = Boolean(oldSplit) && (
        cents(oldSplit.autonomous_amount) !== cents(autonomousAmount) ||
        cents(oldSplit.company_amount) !== cents(companyAmount) ||
        (autonomousAmount > 0 && metaEmployee !== newEmployeeId) ||
        (storedParts != null && (
          (storedParts.company_participant_id ?? null) !== companySide.participant_id ||
          (storedParts.company_recipient_id ?? null) !== companySide.recipient_id ||
          (autonomousAmount > 0 && (
            (storedParts.autonomous_participant_id ?? null) !== autonomousSide.participant_id ||
            (storedParts.autonomous_recipient_id ?? null) !== autonomousSide.recipient_id))
        ))
      );
      plans.push({ payment, split, divergent });
    }
    const divergentPlans = plans.filter((p) => p.divergent);

    // Trava/idempotência da operação (2395): uma realocação por vez
    // neste agendamento; mesma operation_id retoma a mesma operação.
    const staleBefore = new Date(Date.now() - 5 * 60_000).toISOString();
    await admin.from("booking_reallocation_requests")
      .update({ status: "failed", error: "operação abandonada (sem conclusão)", updated_at: new Date().toISOString() })
      .eq("booking_id", bookingId).eq("status", "processing").lt("updated_at", staleBefore);
    {
      const claimFields = {
        booking_id: bookingId,
        company_id: companyId,
        from_employee_id: fromEmployeeId,
        to_employee_id: newEmployeeId,
        payment_id: plans[0]?.payment?.id ?? localConfirmed[0]?.id ?? null,
        status: "processing",
        split: plans[0]?.split ?? null,
        error: null,
        created_by: userId,
        updated_at: new Date().toISOString(),
      };
      const { data: sameOp } = await admin.from("booking_reallocation_requests")
        .select("id, status").eq("operation_id", operationId).maybeSingle();
      if (sameOp) {
        const { error } = await admin.from("booking_reallocation_requests")
          .update(claimFields).eq("id", sameOp.id);
        if (error) {
          if (String(error.code) === "23505") {
            throw new UserError("Já existe uma realocação em andamento para este agendamento. Aguarde alguns instantes e confira o profissional atual antes de tentar de novo.", 409);
          }
          throw new Error(`Falha ao registrar a realocação: ${error.message}`);
        }
        claimId = sameOp.id;
      } else {
        const { data: claim, error: claimErr } = await admin.from("booking_reallocation_requests")
          .insert({ operation_id: operationId, ...claimFields })
          .select("id").single();
        if (claimErr) {
          if (String(claimErr.code) === "23505") {
            throw new UserError("Já existe uma realocação em andamento para este agendamento. Aguarde alguns instantes e confira o profissional atual antes de tentar de novo.", 409);
          }
          throw new Error(`Falha ao registrar a realocação: ${claimErr.message}`);
        }
        claimId = claim.id;
      }
    }

    // 1) Pay ANTES de trocar quem atende. Falha = não realoca.
    let payReallocated = false;
    if (divergentPlans.length) {
      for (const plan of divergentPlans) {
        const gate = recipientGateError([
          { amount: plan.split.company_amount, participantId: companySide.participant_id, recipientId: companySide.recipient_id, kycStatus: companySide.kyc, label: "a empresa" },
          { amount: plan.split.autonomous_amount, participantId: autonomousSide.participant_id, recipientId: autonomousSide.recipient_id, kycStatus: autonomousSide.kyc, label: "o novo profissional autônomo" },
        ]);
        if (gate) {
          throw new UserError(`Não foi possível realocar: ${gate.replace(/^O pagamento online está bloqueado: /, "").replace(/ Nenhum pagamento foi gerado;.*$/, "")} O agendamento continua com o profissional atual.`, 422);
        }
      }
      let config = null;
      try {
        config = zailomPayConfigFromEnv((n) => Deno.env.get(n));
      } catch (e) {
        throw new UserError(`Não foi possível realocar: ${(e as Error).message} O agendamento continua com o profissional atual.`, 503);
      }
      if (!config) {
        throw new UserError("Não foi possível realocar: o recebimento pelo Zailom Pay ainda não está configurado no servidor, então a divisão não pôde ser transferida. O agendamento continua com o profissional atual.", 503);
      }
      for (const plan of divergentPlans) {
        try {
          await reallocateZailomPaySplit(config, {
            chargeId: String(plan.payment.provider_payment_id ?? ""),
            // Uma chave por operação+cobrança: retry da mesma operação
            // não move saldo duas vezes; operação nova manda a divisão
            // absoluta de novo (sem duplicar).
            idempotencyKey: `booking-reallocate:${operationId}:${plan.payment.id}`,
            company: {
              participant_id: companySide.participant_id,
              recipient_id: companySide.recipient_id,
              amount: plan.split.company_amount,
            },
            autonomous: plan.split.autonomous_amount > 0 ? {
              participant_id: autonomousSide.participant_id,
              recipient_id: autonomousSide.recipient_id,
              amount: plan.split.autonomous_amount,
            } : null,
          });
        } catch (e) {
          const msg = e instanceof ZailomPayError ? e.message
            : "Não foi possível falar com o Zailom Pay agora.";
          throw new UserError(`Não foi possível realocar: ${msg} A divisão não foi transferida e o agendamento continua com o profissional atual. Tente novamente; se repetir, fale com o suporte.`, e instanceof ZailomPayError ? e.status : 503);
        }
        payReallocated = true;
      }
    }

    // 2) Troca quem atende (trigger de comissão segue o novo employee).
    const updatePayload: Record<string, unknown> = { employee_id: newEmployeeId };
    if (body.booking_date) updatePayload.booking_date = targetDate;
    if (body.start_time) {
      updatePayload.start_time = body.start_time;
      // booking_time é a fonte de verdade local (2054): sem ele o
      // trigger de normalização reaplica o horário antigo na nova data.
      if (targetStart) updatePayload.booking_time = targetStart;
    }
    if (body.end_time) updatePayload.end_time = body.end_time;
    let updateQuery = admin.from("bookings").update(updatePayload).eq("id", bookingId);
    updateQuery = fromEmployeeId
      ? updateQuery.eq("employee_id", fromEmployeeId)
      : updateQuery.is("employee_id", null);
    const { data: updatedRows, error: updErr } = await updateQuery.select("*");
    if (updErr) throw new Error(`Falha ao realocar o agendamento: ${updErr.message}`);
    if (!updatedRows?.length) {
      throw new UserError("Este agendamento foi alterado por outra pessoa agora há pouco. Confira o profissional atual antes de tentar realocar de novo.", 409);
    }
    const updated = updatedRows[0];
    bookingMoved = true;

    // 3) Registros do dinheiro conforme o novo tipo.
    const nowIso = new Date().toISOString();
    for (const plan of plans) {
      const meta = { ...(plan.payment.metadata ?? {}) };
      meta.employee_id = newEmployeeId;
      if (meta.booking_data && typeof meta.booking_data === "object") {
        meta.booking_data = { ...meta.booking_data, employee_id: newEmployeeId };
      }
      meta.zailom_pay_split = plan.split;
      meta.split_participants = {
        company_participant_id: companySide.participant_id,
        company_recipient_id: companySide.recipient_id,
        autonomous_participant_id: plan.split.autonomous_amount > 0 ? autonomousSide.participant_id : null,
        autonomous_recipient_id: plan.split.autonomous_amount > 0 ? autonomousSide.recipient_id : null,
      };
      meta.reallocated_at = nowIso;
      meta.reallocated_from_employee_id = fromEmployeeId;
      const { error } = await admin.from("booking_payments")
        .update({ metadata: meta }).eq("id", plan.payment.id);
      if (error) throw new Error(`Falha ao atualizar a divisão registrada do pagamento: ${error.message}`);
    }
    // Local: metadata registra quem atende e a divisão do acordo (sem taxa).
    let localSplit: { autonomous_amount: number; company_amount: number } | null = null;
    for (const payment of localConfirmed) {
      const amount = round2(Number(payment.amount) || 0);
      const autonomousAmount = newIsAutonomous ? round2(amount * sharePct / 100) : 0;
      localSplit = { autonomous_amount: autonomousAmount, company_amount: round2(amount - autonomousAmount) };
      const meta = { ...(payment.metadata ?? {}) };
      meta.employee_id = newEmployeeId;
      meta.reallocation_split = {
        ...localSplit,
        zailom_fee_amount: 0,
        autonomous_share_pct: newIsAutonomous ? sharePct : 0,
      };
      meta.reallocated_at = nowIso;
      meta.reallocated_from_employee_id = fromEmployeeId;
      const { error } = await admin.from("booking_payments")
        .update({ metadata: meta }).eq("id", payment.id);
      if (error) throw new Error(`Falha ao atualizar o registro do pagamento no local: ${error.message}`);
    }

    // Repasse (autonomous_payouts): um por agendamento.
    const confirmedTotal = onlineConfirmed.length
      ? round2(onlineConfirmed.reduce((s, p) => s + (Number(p.amount) || 0), 0))
      : localConfirmed.length
        ? round2(localConfirmed.reduce((s, p) => s + (Number(p.amount) || 0), 0))
        : 0;
    const desiredAutonomous = onlineConfirmed.length
      ? round2(plans.filter((p) => PAID.includes(lower(p.payment.status)))
          .reduce((s, p) => s + p.split.autonomous_amount, 0))
      : localConfirmed.length ? (localSplit?.autonomous_amount ?? 0) : 0;
    const desiredCompany = onlineConfirmed.length
      ? round2(plans.filter((p) => PAID.includes(lower(p.payment.status)))
          .reduce((s, p) => s + p.split.company_amount, 0))
      : localConfirmed.length ? (localSplit?.company_amount ?? 0) : 0;

    const { data: existingPayout, error: epErr } = await admin.from("autonomous_payouts")
      .select("id, status, employee_id").eq("booking_id", bookingId).maybeSingle();
    if (epErr) throw new Error(`Falha ao conferir o repasse: ${epErr.message}`);

    if (newIsAutonomous && desiredAutonomous > 0) {
      const isOnline = onlineConfirmed.length > 0;
      const payoutRow = {
        company_id: companyId,
        employee_id: newEmployeeId,
        booking_id: bookingId,
        amount_total: confirmedTotal,
        amount_to_employee: desiredAutonomous,
        amount_to_company: desiredCompany,
        company_provider: isOnline ? "zailom_pay" : "local",
        employee_provider: isOnline ? "zailom_pay" : "local",
        mode: isOnline ? "zailom_pay" : "local",
        // Online confirmado: o Pay já dividiu (registro pago). Local: a
        // empresa deve a parte ao autônomo (obrigação pendente).
        status: isOnline ? "paid" : "pending",
        external_payout_id: isOnline
          ? String(onlineConfirmed[0].provider_payment_id ?? "")
          : `local:${bookingId}`,
        paid_at: isOnline ? (onlineConfirmed[0].paid_at ?? nowIso) : null,
        updated_at: nowIso,
      };
      if (existingPayout) {
        const { error } = await admin.from("autonomous_payouts")
          .update(payoutRow).eq("id", existingPayout.id);
        if (error) throw new Error(`Falha ao atualizar o repasse do novo profissional: ${error.message}`);
      } else {
        const { error } = await admin.from("autonomous_payouts").insert(payoutRow);
        if (error && String(error.code) !== "23505") {
          throw new Error(`Falha ao registrar o repasse do novo profissional: ${error.message}`);
        }
        if (error) {
          // Corrida com webhook/confirmacao: atualiza a linha que nasceu.
          const { error: upErr } = await admin.from("autonomous_payouts")
            .update(payoutRow).eq("booking_id", bookingId);
          if (upErr) throw new Error(`Falha ao atualizar o repasse do novo profissional: ${upErr.message}`);
        }
      }
    } else if (!newIsAutonomous || desiredAutonomous <= 0) {
      // Novo fixo (ou acordo 0%): sem repasse; comissão é do trigger.
      // Sem pagamento confirmado e novo autônomo: nada nasce ainda, mas
      // repasse existente acompanha quem atende.
      if (existingPayout && (!newIsAutonomous || confirmedTotal > 0)) {
        if (lower(existingPayout.status) !== "reversed") {
          const { error } = await admin.from("autonomous_payouts")
            .update({ status: "reversed", updated_at: nowIso }).eq("id", existingPayout.id);
          if (error) throw new Error(`Falha ao reverter o repasse anterior: ${error.message}`);
        }
      } else if (existingPayout && newIsAutonomous &&
        existingPayout.employee_id !== newEmployeeId &&
        !["reversed", "refunded"].includes(lower(existingPayout.status))) {
        const { error } = await admin.from("autonomous_payouts")
          .update({ employee_id: newEmployeeId, updated_at: nowIso }).eq("id", existingPayout.id);
        if (error) throw new Error(`Falha ao atualizar o repasse para o novo profissional: ${error.message}`);
      }
    }

    // Histórico + aviso (best-effort, como nas telas antigas).
    await admin.from("booking_history").insert({
      booking_id: bookingId,
      changed_by: userId,
      change_type: "reallocation",
      old_data: booking,
      new_data: updated,
    }).then(() => {}, () => {});
    admin.functions.invoke("notify-booking-change", {
      body: { booking_id: bookingId, change_type: "reallocation", previous: booking, current: updated },
    }).catch(() => {});

    if (claimId) {
      await admin.from("booking_reallocation_requests")
        .update({ status: "done", error: null, updated_at: new Date().toISOString() })
        .eq("id", claimId);
    }

    return json({
      data: {
        booking: updated,
        from_employee_id: fromEmployeeId,
        to_employee_id: newEmployeeId,
        payment_state: paymentState,
        pay_reallocated: payReallocated,
        split: plans[0]?.split ?? (localSplit ? { ...localSplit, zailom_fee_amount: 0 } : null),
      },
    });
  } catch (e: any) {
    if (admin && claimId) {
      await admin.from("booking_reallocation_requests")
        .update({ status: "failed", error: String(e?.message ?? e).slice(0, 500), updated_at: new Date().toISOString() })
        .eq("id", claimId).then(() => {}, () => {});
    }
    const status = Number(e?.status) || 500;
    console.error("[BOOKING_REALLOCATE]", e?.message);
    if (e instanceof UserError) return json({ error: e.message }, status);
    const msg = String(e?.message ?? "");
    if (/^Falha ao/.test(msg)) {
      return json({
        error: bookingMoved
          ? `${msg} O agendamento já foi realocado; confirme a realocação de novo para reparar o registro.`
          : `${msg} O agendamento continua com o profissional atual.`,
      }, 500);
    }
    return json({ error: "Não foi possível realocar agora por uma falha interna. Confira o profissional atual e tente novamente; se repetir, avise a empresa." }, status);
  }
});
