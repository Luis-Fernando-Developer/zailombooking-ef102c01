// Cancelamento de agendamento + estorno do pagamento online (Zailom Pay).
// Um único caminho para cliente, empresa e API pública/Flow: quem chama
// confere a autorização; aqui mora a regra do dinheiro.
//
// Decisão de fluxo (sem perder dinheiro nem fingir sucesso):
// 1. Claim atômico: o agendamento vira 'cancelled' uma única vez
//    (update condicional). Repetir o cancelamento é idempotente e vira
//    "tentar o estorno de novo" quando ele ficou pendente/falho.
// 2. Pago online (Pix/cartão via Pay): pede o estorno ao Pay com
//    Idempotency-Key booking-refund:{booking}:{pagamento}. Só marca
//    'refunded' com prova do Pay (resposta ou webhook charge.refunded).
//    Processando/falhou fica visível em refund_status. Retry: mesma
//    chave enquanto requested/processing (replay/reconciliação no Pay,
//    sem duplicar); após 'failed' a chave ganha o sufixo da tentativa
//    persistida (:{refund_attempts+1}), porque no Pay a mesma chave
//    só devolve o failed gravado — chave nova cria a nova tentativa,
//    e se na verdade havia estorno vivo/confirmado o Pay devolve o
//    existente em vez de duplicar. O agendamento continua cancelado
//    (horário liberado), mas o estorno nunca é dado como feito sem prova.
// 3. Pago no local (dinheiro/maquininha/Pix direto): NÃO existe estorno
//    online. Fica 'manual' (devolução no local) até a empresa confirmar
//    que devolveu; só aí o registro local é revertido na carteira.
// 4. Reagendar não passa por aqui: o pagamento continua valendo para o
//    novo horário, sem estorno.
import {
  refundZailomPayCharge,
  ZailomPayError,
  type ZailomPayConfig,
} from "./zailom-pay.ts";
import { applyZailomPayStatus } from "./zailom-pay-apply.ts";
import { decideCancellation, normalizeCancellationConfig, splitRefundByDecision, type CancellationDecision, type CancellationKind } from "./cancellation-policy.ts";

export type RefundStatus =
  | "requested" | "processing" | "refunded" | "failed"
  | "manual" | "manual_returned" | "partially_refunded" | "retained" | null;
export type { CancellationKind };

export interface CancelResult {
  booking_id: string;
  booking_status: string;
  refund_status: RefundStatus;
  refund_message: string;
  already_cancelled: boolean;
  /** Protocolo estável (EST-...). Quem expõe decide: empresa desde o
   * início; cliente dono só após 24h sem sucesso; sucesso não exibe. */
  refund_protocol: string | null;
  refund_requested_at: string | null;
  cancellation_kind?: string | null;
  cancellation_fee_mode?: string | null;
  cancellation_fee_percent?: number | null;
  cancellation_fee_fixed_amount?: number | null;
  retained_amount?: number;
  refund_amount?: number;
  decision_reason?: string | null;
}

/** Backoff da tentativa automática (minutos), teto 6h, com jitter.
 * Sem rajada: 1m, 5m, 15m, 30m, 1h, 2h, 4h, 6h... */
export const REFUND_BACKOFF_MINUTES = [1, 5, 15, 30, 60, 120, 240, 360];
export function refundNextAttemptAt(
  autoAttempts: number,
  now: number = Date.now(),
  rand: () => number = Math.random,
): string {
  const idx = Math.min(Math.max(0, Math.floor(autoAttempts) || 0), REFUND_BACKOFF_MINUTES.length - 1);
  const base = REFUND_BACKOFF_MINUTES[idx] * 60_000;
  const jitter = base * 0.2 * (rand() * 2 - 1);
  return new Date(now + Math.max(30_000, base + jitter)).toISOString();
}

const PROVEN_FAILED_CODES = new Set([
  "refund_failed", "refund_refused", "refund_partial_failed",
  "insufficient_balance_for_refund", "refund_not_allowed", "charge_not_paid",
  "charge_not_found", "invalid_transition", "refund_amount_not_supported",
  "charge_reference_required", "charge_reference_conflict",
  "zailom_pay_bad_key", "zailom_pay_bad_url", "zailom_pay_insecure_url",
]);
/** Erro ambíguo (timeout/rede/5xx/resposta ilegível): o Pay pode ter
 * criado o estorno. Fica 'processing' e o retry automático repete a
 * MESMA chave (replay/reconciliação, sem duplicar). Chave nova só após
 * 'failed' provado. */
export function isAmbiguousRefundError(e: unknown): boolean {
  if (e instanceof ZailomPayError) {
    if (PROVEN_FAILED_CODES.has(e.code)) return false;
    return e.status >= 500 || !PROVEN_FAILED_CODES.has(e.code);
  }
  return true;
}

export const REFUND_MESSAGE: Record<string, string> = {
  requested: "Estorno solicitado. Aguardando a confirmação do Zailom Pay.",
  processing: "Estorno em processamento no Zailom Pay. O valor volta pelo mesmo meio de pagamento assim que for confirmado.",
  refunded: "Estorno realizado. O valor foi devolvido pelo mesmo meio de pagamento.",
  failed: "O estorno não foi confirmado pelo Zailom Pay. Ele continua pendente e será tentado novamente automaticamente; a empresa também pode tentar pelo botão de estorno.",
  manual: "Pagamento feito no local: a devolução é manual, direto com a empresa (dinheiro, maquininha ou Pix da empresa). Não há estorno online.",
  manual_returned: "Devolução no local confirmada pela empresa.",
  partially_refunded: "Estorno parcial realizado conforme a política de cancelamento/falta aceita; o restante foi retido pela empresa.",
  retained: "Valor retido integralmente conforme a política de cancelamento/falta aceita. Não há valor a devolver.",
  none: "Agendamento cancelado. Não havia pagamento confirmado para estornar.",
};

const PAID = ["confirmed", "paid", "received"];
const lower = (v: unknown) => String(v ?? "").toLowerCase();

/**
 * Chave de idempotência da próxima tentativa de estorno (contrato com
 * o Pay, reconciliado em 2026-12-27): 1ª tentativa e retries em
 * requested/processing usam a chave base gravada; retry após failed
 * deriva base:{tentativa} da contagem persistida — determinística
 * (cliques concorrentes derivam a mesma chave e o Pay faz replay) e
 * sempre nova em relação à tentativa que falhou.
 */
export function refundIdempotencyKey(
  bookingId: string,
  payment: { id: string; refund_status?: unknown; refund_attempts?: unknown; refund_idempotency_key?: unknown },
): string {
  const stored = typeof payment.refund_idempotency_key === "string" && payment.refund_idempotency_key
    ? payment.refund_idempotency_key
    : `booking-refund:${bookingId}:${payment.id}`;
  if (lower(payment.refund_status) !== "failed") return stored;
  const suffix = stored.startsWith("booking-refund:")
    ? Number(stored.match(/:(\d+)$/)?.[1] ?? 1)
    : 1;
  const base = stored.startsWith("booking-refund:")
    ? stored.replace(/:\d+$/, "")
    : stored;
  // Nunca repete a chave que falhou, mesmo se a contagem dessincronizar.
  const attempt = Math.max(2, Number(payment.refund_attempts ?? 0) + 1, suffix + 1);
  return `${base}:${attempt}`;
}

function aggregate(statuses: (string | null)[]): RefundStatus {
  const s = statuses.filter(Boolean) as string[];
  if (!s.length) return null;
  for (const k of ["failed", "processing", "requested", "manual", "partially_refunded", "retained", "refunded", "manual_returned"]) {
    if (s.includes(k)) {
      // refunded+manual_returned juntos = tudo devolvido
      if (k === "refunded" && s.every((x) => x === "refunded" || x === "manual_returned")) return "refunded";
      return k as RefundStatus;
    }
  }
  return null;
}

async function mirrorBookingRefund(admin: any, bookingId: string, status: RefundStatus, error: string | null, requestedAt?: string | null) {
  const { error: mErr } = await admin.from("bookings").update({
    refund_status: status,
    refund_error: error,
    refund_updated_at: new Date().toISOString(),
    ...(requestedAt ? { refund_requested_at: requestedAt } : {}),
  }).eq("id", bookingId);
  if (mErr) console.error("[BOOKING_CANCEL] espelho final:", mErr.message);
}

async function refreshWallet(admin: any, companyId: string | null) {
  if (!companyId) return;
  const { error } = await admin.rpc("refresh_wallet_ledger", { p_company_id: companyId });
  if (error) console.error("[BOOKING_CANCEL] refresh_wallet_ledger:", error.message);
}

export async function cancelBookingWithRefund(
  admin: any,
  config: ZailomPayConfig | null,
  input: { bookingId: string; reason?: string | null; kind?: CancellationKind; fetchImpl?: typeof fetch },
): Promise<CancelResult> {
  const { data: booking, error: bErr } = await admin.from("bookings")
    .select("id, company_id, booking_status, payment_status, payment_method, refund_status, created_at, start_time, booking_date, booking_time, cancellation_policy_snapshot, policy_accepted_at, cancellation_kind, cancellation_fee_mode, cancellation_fee_percent, cancellation_fee_fixed_amount, cancellation_retained_amount, cancellation_refund_amount, cancellation_decision_reason")
    .eq("id", input.bookingId).maybeSingle();
  if (bErr) throw new Error(`Falha ao buscar agendamento: ${bErr.message}`);
  if (!booking) throw Object.assign(new Error("Agendamento não encontrado."), { status: 404 });

  const state = lower(booking.booking_status);
  const kind: CancellationKind = input.kind ?? "client_cancel";
  const targetStatus = kind === "no_show" ? "no_show" : "cancelled";
  const already = state === "cancelled" || state === "canceled" || state === "no_show";
  if (!already && state === "completed") {
    throw Object.assign(
      new Error("Agendamento já realizado não pode ser cancelado. Para devolver um pagamento, fale com a empresa."),
      { status: 409 },
    );
  }
  // Decisão da política sobre o SNAPSHOT aceito (retry reaproveita a
  // decisão gravada: nunca recalcula com relógio/config novos).
  const cfg = normalizeCancellationConfig(booking.cancellation_policy_snapshot ?? {});
  const startsAt = booking.start_time
    ?? (booking.booking_date && booking.booking_time
      ? `${booking.booking_date}T${String(booking.booking_time).slice(0,8)}-03:00` : null);
  const decision: CancellationDecision = already && booking.cancellation_kind
    ? { kind: booking.cancellation_kind as CancellationKind,
        fee_mode: booking.cancellation_fee_mode === "fixed" ? "fixed" : "percent",
        fee_percent: Number(booking.cancellation_fee_percent ?? 0),
        fee_fixed_amount: Number(booking.cancellation_fee_fixed_amount ?? 0),
        refund_percent: 100 - Number(booking.cancellation_fee_percent ?? 0),
        reason: booking.cancellation_decision_reason ?? "",
        free: Number(booking.cancellation_fee_percent ?? 0) === 0
          && Number(booking.cancellation_fee_fixed_amount ?? 0) === 0 }
    : decideCancellation({ cfg, kind, bookedAt: booking.created_at, startsAt,
        accepted: !!booking.policy_accepted_at });

  const { data: payments, error: pErr } = await admin.from("booking_payments")
    .select("*").eq("booking_id", booking.id).order("created_at", { ascending: true });
  if (pErr) throw new Error(`Falha ao buscar pagamentos: ${pErr.message}`);
  const rows: any[] = payments ?? [];
  const onlinePaid = rows.filter((p) => lower(p.provider) === "zailom_pay" &&
    (PAID.includes(lower(p.status)) || lower(p.status) === "refunded"));
  const localPaid = rows.filter((p) => lower(p.provider) === "local" && PAID.includes(lower(p.status)));
  // Taxa fixa é por AGENDAMENTO (não por pagamento): calcula sobre o
  // total pago e distribui proporcionalmente entre os pagamentos,
  // com teto no total pago. Percentual segue a mesma conta.
  const paidRows = [...localPaid, ...onlinePaid];
  const totalPaid = paidRows.reduce((acc, p) => acc + Number(p.amount ?? 0), 0);
  const decisionSplit = splitRefundByDecision(totalPaid, decision);
  const partsByPayment = new Map<string, { refund: number; retained: number }>();
  {
    let allocated = 0;
    paidRows.forEach((p, i) => {
      const amount = Math.round(Number(p.amount ?? 0) * 100) / 100;
      const retained = i === paidRows.length - 1
        ? Math.round((decisionSplit.retained - allocated) * 100) / 100
        : totalPaid > 0
          ? Math.round(decisionSplit.retained * (amount / totalPaid) * 100) / 100 : 0;
      const safeRetained = Math.min(amount, Math.max(0, retained));
      allocated = Math.round((allocated + safeRetained) * 100) / 100;
      partsByPayment.set(p.id, {
        retained: safeRetained,
        refund: Math.round((amount - safeRetained) * 100) / 100,
      });
    });
  }
  const partsOf = (p: any) => partsByPayment.get(p.id) ?? splitRefundByDecision(Number(p.amount ?? 0), decision);

  if (!already) {
    // Claim atômico: só uma chamada cancela; as outras caem no retry.
    const initial: RefundStatus = onlinePaid.some((p) => lower(p.status) !== "refunded")
      ? "requested" : localPaid.length ? "manual" : onlinePaid.length ? "refunded" : null;
    // Claim só com os campos que a trava de finalização sempre aceitou
    // (status + motivo). Gravar refund_* no mesmo UPDATE dependia da
    // exceção v_refund_only estar nas duas ramificações da trava viva;
    // quando ela faltava numa, a 1ª tentativa morria com erro genérico
    // e nada era gravado (visto em 2026-12-27, empresa e cliente).
    const { data: claimed, error: cErr } = await admin.from("bookings").update({
      booking_status: targetStatus,
      cancellation_reason: input.reason?.trim() || decision.reason || "Cancelado",
    }).eq("id", booking.id)
      .not("booking_status", "in", "(cancelled,completed,no_show)") // enum booking_status não tem "canceled" (1 L): incluí-lo faz o PostgREST recusar o UPDATE inteiro
      .select("id");
    if (cErr) throw new Error(`Falha ao cancelar agendamento: ${cErr.message}`);
    if (!claimed?.length) {
      // Outra chamada cancelou primeiro: segue como retry idempotente.
      return cancelBookingWithRefund(admin, config, input);
    }
    // Espelho inicial do estorno em UPDATE separado (agendamento já
    // cancelado). Se a trava viva recusar, o pagamento continua sendo
    // a fonte do estado e o espelho final tenta de novo — nunca trava
    // o cancelamento nem o estorno por causa do espelho.
    const { error: mirrorErr } = await admin.from("bookings").update({
      cancellation_kind: decision.kind,
      cancellation_fee_mode: decision.fee_mode,
      cancellation_fee_percent: decision.fee_percent,
      cancellation_fee_fixed_amount: decision.fee_fixed_amount,
      cancellation_decision_reason: decision.reason,
      cancellation_decided_at: new Date().toISOString(),
      refund_status: initial,
      refund_error: null,
      refund_updated_at: new Date().toISOString(),
    }).eq("id", booking.id);
    if (mirrorErr) console.error("[BOOKING_CANCEL] espelho inicial:", mirrorErr.message);
    // Comissão só nasce no realizado (que não cancela); se existir linha
    // por algum caminho antigo, cancela junto — sem comissão de cancelado.
    const { error: commErr } = await admin.from("hr_service_commissions")
      .update({ status: "reversed", updated_at: new Date().toISOString() })
      .eq("booking_id", booking.id).neq("status", "reversed");
    if (commErr && !/does not exist|schema cache/i.test(commErr.message)) {
      console.error("[BOOKING_CANCEL] comissão:", commErr.message);
    }
  }

  const statuses: (string | null)[] = [];
  let firstError: string | null = null;
  let refundProtocol: string | null = null;
  let refundRequestedAt: string | null = null;
  for (const p of onlinePaid) {
    refundProtocol ??= typeof p.refund_protocol === "string" ? p.refund_protocol : null;
    if (p.refund_requested_at && (!refundRequestedAt || p.refund_requested_at < refundRequestedAt)) {
      refundRequestedAt = p.refund_requested_at;
    }
  }

  let totalRetained = 0; let totalRefund = 0;
  for (const p of localPaid) {
    const parts = partsOf(p);
    totalRetained += parts.retained; totalRefund += parts.refund;
    if (lower(p.refund_status) === "manual_returned") { statuses.push("manual_returned"); continue; }
    if (parts.refund <= 0) {
      await admin.from("booking_payments").update({
        refund_status: "retained", refund_amount: 0, retained_amount: parts.retained,
        refund_requested_at: p.refund_requested_at ?? new Date().toISOString(), refund_error: null,
      }).eq("id", p.id);
      statuses.push("retained"); continue;
    }
    if (lower(p.refund_status) !== "manual") {
      await admin.from("booking_payments").update({
        refund_status: "manual", refund_amount: parts.refund, retained_amount: parts.retained,
        refund_requested_at: new Date().toISOString(), refund_error: null,
      }).eq("id", p.id);
    }
    statuses.push("manual");
  }

  for (const p of onlinePaid) {
    const parts = partsOf(p);
    totalRetained += parts.retained; totalRefund += parts.refund;
    if (lower(p.refund_status) === "partially_refunded" || lower(p.refund_status) === "retained") {
      statuses.push(lower(p.refund_status)); continue;
    }
    if (parts.refund <= 0 && lower(p.status) !== "refunded") {
      await admin.from("booking_payments").update({
        refund_status: "retained", refund_amount: 0, retained_amount: parts.retained,
        refund_requested_at: p.refund_requested_at ?? new Date().toISOString(),
        refund_error: null, refund_next_attempt_at: null, refund_claimed_until: null,
      }).eq("id", p.id);
      statuses.push("retained"); continue;
    }
    if (lower(p.status) === "refunded" || lower(p.refund_status) === "refunded") {
      if (lower(p.refund_status) !== "refunded") {
        await admin.from("booking_payments").update({
          refund_status: "refunded", refunded_at: p.refunded_at ?? new Date().toISOString(),
          refund_next_attempt_at: null, refund_claimed_until: null,
        }).eq("id", p.id);
      }
      statuses.push("refunded"); continue;
    }
    const key = refundIdempotencyKey(booking.id, p);
    // Claim do estorno: grava a chave da tentativa + contagem antes de
    // chamar o Pay, para retry (clique, webhook, API) nunca gerar
    // segundo estorno nem ficar preso no failed da tentativa anterior.
    const nowMs = Date.now();
    const requestedAt = p.refund_requested_at ?? new Date(nowMs).toISOString();
    refundRequestedAt ??= requestedAt;
    const { data: claimedPay } = await admin.from("booking_payments").update({
      refund_status: "requested",
      refund_idempotency_key: key,
      refund_amount: parts.refund,
      retained_amount: parts.retained,
      refund_requested_at: requestedAt,
      refund_attempts: Number(p.refund_attempts ?? 0) + 1,
      refund_last_attempt_at: new Date(nowMs).toISOString(),
      // Lease + próxima tentativa: se este processo morrer no meio, o
      // retry automático retoma depois do lease, sem rajada nem duplicar.
      refund_claimed_until: new Date(nowMs + 10 * 60_000).toISOString(),
      refund_next_attempt_at: refundNextAttemptAt(Number(p.refund_auto_attempts ?? 0), nowMs),
      refund_error: null,
    }).eq("id", p.id).neq("status", "refunded")
      .select("id, refund_protocol, refund_requested_at");
    if (!claimedPay?.length) { statuses.push(lower(p.refund_status) || "requested"); continue; }
    refundProtocol ??= claimedPay[0]?.refund_protocol ?? null;
    const nextAttempt = () =>
      refundNextAttemptAt(Number(p.refund_auto_attempts ?? 0));

    if (!config) {
      const msg = "O Zailom Pay não está configurado no servidor, então o estorno ainda não foi pedido. Configure e tente novamente.";
      await admin.from("booking_payments").update({
        refund_status: "failed", refund_error: msg,
        refund_next_attempt_at: nextAttempt(), refund_claimed_until: null,
      }).eq("id", p.id);
      statuses.push("failed"); firstError ??= msg; continue;
    }
    try {
      const refund = await refundZailomPayCharge(config, {
        chargeId: String(p.provider_payment_id ?? ""),
        idempotencyKey: key,
        amount: parts.refund,
        reason: decision.reason || "Agendamento cancelado",
        externalReference: p.external_reference ?? null,
      }, input.fetchImpl);
      if (refund.status === "refunded") {
        if (parts.retained > 0) {
          // Parcial: NÃO marca status/refund_status='refunded' (2393
          // zeraria o retido na carteira). Retido fica confirmado.
          await admin.from("booking_payments").update({
            refund_status: "partially_refunded", refund_id: refund.id,
            refund_amount: refund.amount ?? parts.refund, retained_amount: parts.retained,
            partial_refunded_at: new Date().toISOString(), refund_error: null,
            refund_next_attempt_at: null, refund_claimed_until: null,
          }).eq("id", p.id);
          // Repasse do autônomo reduz proporcionalmente ao estornado.
          const { data: payouts } = await admin.from("autonomous_payouts")
            .select("id, amount_to_employee, amount_to_company, amount_total")
            .eq("external_payout_id", String(p.provider_payment_id ?? ""))
            .eq("mode", "zailom_pay").eq("status", "paid");
          for (const po of payouts ?? []) {
            const keep = Number(p.amount ?? 0) > 0 ? parts.refund / Number(p.amount) : 0;
            await admin.from("autonomous_payouts").update({
              amount_to_employee: Math.round(Number(po.amount_to_employee ?? 0) * (1 - keep) * 100) / 100,
              amount_to_company: Math.round(Number(po.amount_to_company ?? 0) * (1 - keep) * 100) / 100,
              updated_at: new Date().toISOString(),
            }).eq("id", po.id);
          }
          await refreshWallet(admin, booking.company_id);
          statuses.push("partially_refunded");
        } else {
        // Prova do Pay: reverte repasse/carteira pelo caminho do webhook.
        await applyZailomPayStatus(admin, p, "refunded", null);
        await admin.from("booking_payments").update({
          refund_status: "refunded", refund_id: refund.id,
          refund_amount: refund.amount ?? Number(p.amount ?? 0), retained_amount: 0,
          refunded_at: new Date().toISOString(), refund_error: null,
          refund_next_attempt_at: null, refund_claimed_until: null,
        }).eq("id", p.id);
        await refreshWallet(admin, booking.company_id);
        statuses.push("refunded");
        }
      } else if (refund.status === "failed") {
        const msg = refund.message ??
          "O Zailom Pay recusou o estorno agora. Ele continua pendente: tente novamente.";
        await admin.from("booking_payments").update({
          refund_status: "failed", refund_id: refund.id, refund_error: msg,
          refund_next_attempt_at: nextAttempt(), refund_claimed_until: null,
        }).eq("id", p.id);
        statuses.push("failed"); firstError ??= msg;
      } else {
        await admin.from("booking_payments").update({
          refund_status: "processing", refund_id: refund.id, refund_error: null,
          refund_next_attempt_at: nextAttempt(), refund_claimed_until: null,
        }).eq("id", p.id);
        statuses.push("processing");
      }
    } catch (e) {
      // Ambíguo (timeout/rede/5xx): o Pay pode ter criado o estorno —
      // fica 'processing' e o retry automático repete a MESMA chave.
      // Recusa provada: 'failed', e só aí a próxima tentativa deriva
      // chave nova. Nunca finge sucesso.
      const ambiguous = isAmbiguousRefundError(e);
      const msg = e instanceof ZailomPayError
        ? e.message
        : "Não foi possível confirmar o estorno no Zailom Pay agora. Ele continua em processamento e será tentado novamente automaticamente.";
      await admin.from("booking_payments").update({
        refund_status: ambiguous ? "processing" : "failed", refund_error: msg,
        refund_next_attempt_at: nextAttempt(), refund_claimed_until: null,
      }).eq("id", p.id);
      statuses.push(ambiguous ? "processing" : "failed"); firstError ??= msg;
    }
  }

  // O webhook do Pay pode ter confirmado durante a chamada (resposta
  // ambígua/processando): relê o banco antes de responder, para não
  // devolver "em processamento" com o estorno já realizado.
  if (statuses.includes("processing") || statuses.includes("requested")) {
    const { data: fresh } = await admin.from("booking_payments")
      .select("refund_status, status").eq("booking_id", booking.id);
    const freshStatuses = (fresh ?? [])
      .filter((r: any) => lower(r.status) === "refunded" || lower(r.refund_status) === "refunded")
      .map(() => "refunded");
    if (freshStatuses.length && freshStatuses.length >= statuses.filter((s) => s === "processing" || s === "requested").length) {
      for (let i = 0; i < statuses.length; i++) {
        if (statuses[i] === "processing" || statuses[i] === "requested") statuses[i] = "refunded";
      }
      firstError = null;
    }
  }
  const refundStatus = aggregate(statuses);
  await admin.from("bookings").update({
    cancellation_retained_amount: Math.round(totalRetained * 100) / 100,
    cancellation_refund_amount: Math.round(totalRefund * 100) / 100,
  }).eq("id", booking.id);
  await mirrorBookingRefund(admin, booking.id, refundStatus, firstError, refundRequestedAt);
  const pendingOnline = ["requested", "processing", "failed"].includes(refundStatus ?? "");
  return {
    booking_id: booking.id,
    booking_status: already ? state : targetStatus,
    refund_status: refundStatus,
    cancellation_kind: decision.kind,
    cancellation_fee_mode: decision.fee_mode,
    cancellation_fee_percent: decision.fee_percent,
    cancellation_fee_fixed_amount: decision.fee_fixed_amount,
    retained_amount: Math.round(totalRetained * 100) / 100,
    refund_amount: Math.round(totalRefund * 100) / 100,
    decision_reason: decision.reason,
    refund_message: firstError && refundStatus === "failed"
      ? `Agendamento cancelado, mas o estorno não foi confirmado: ${firstError}`
      : REFUND_MESSAGE[refundStatus ?? "none"],
    already_cancelled: already,
    // Sucesso invalida o protocolo: não exibir mais.
    refund_protocol: pendingOnline ? refundProtocol : null,
    refund_requested_at: refundRequestedAt,
  };
}

/** Empresa confirma que devolveu o pagamento local (dinheiro/maquininha/
 * Pix direto). Só então o registro local sai da carteira. */
export async function markManualRefundReturned(admin: any, bookingId: string): Promise<CancelResult> {
  const { data: booking } = await admin.from("bookings")
    .select("id, company_id, booking_status").eq("id", bookingId).maybeSingle();
  if (!booking) throw Object.assign(new Error("Agendamento não encontrado."), { status: 404 });
  if (!["cancelled", "canceled", "no_show"].includes(lower(booking.booking_status))) {
    throw Object.assign(new Error("Só agendamento cancelado tem devolução para confirmar."), { status: 409 });
  }
  const { data: updated, error } = await admin.from("booking_payments").update({
    status: "refunded", refund_status: "manual_returned",
    refunded_at: new Date().toISOString(), refund_error: null,
  }).eq("booking_id", bookingId).eq("provider", "local").eq("refund_status", "manual").select("id");
  if (error) throw new Error(`Falha ao confirmar devolução: ${error.message}`);
  if (!updated?.length) {
    throw Object.assign(new Error("Não há devolução no local pendente neste agendamento."), { status: 409 });
  }
  const { data: retainedRows } = await admin.from("booking_payments")
    .select("retained_amount").eq("booking_id", bookingId).gt("retained_amount", 0);
  await admin.from("bookings").update({
    payment_status: retainedRows?.length ? "partially_refunded" : "refunded",
  }).eq("id", bookingId);
  await refreshWallet(admin, booking.company_id);
  // Recalcula o espelho (pode haver também estorno online).
  const { data: rows } = await admin.from("booking_payments")
    .select("refund_status").eq("booking_id", bookingId).not("refund_status", "is", null);
  const status = aggregate((rows ?? []).map((r: any) => r.refund_status));
  await mirrorBookingRefund(admin, bookingId, status, null);
  return {
    booking_id: bookingId, booking_status: "cancelled", refund_status: status,
    refund_message: REFUND_MESSAGE.manual_returned, already_cancelled: true,
    refund_protocol: null, refund_requested_at: null,
  };
}

/** Pagamento online pago que nunca virou agendamento (hold expirado e
 * conversão não concluída): após 24h sem vínculo, estorna integral pelo
 * mesmo caminho idempotente. Nunca apaga o pagamento — ele fica como
 * prova, com refund_status/refunded_at. Se virar agendamento antes,
 * não estorna. */
export async function refundOrphanPayment(
  admin: any,
  config: ZailomPayConfig | null,
  input: { paymentId: string; fetchImpl?: typeof fetch },
): Promise<{ payment_id: string; refund_status: RefundStatus; refund_protocol: string | null }> {
  const { data: p, error } = await admin.from("booking_payments")
    .select("*").eq("id", input.paymentId).maybeSingle();
  if (error) throw new Error(`Falha ao buscar pagamento: ${error.message}`);
  if (!p) throw Object.assign(new Error("Pagamento não encontrado."), { status: 404 });
  if (p.booking_id) return { payment_id: p.id, refund_status: lower(p.refund_status) as RefundStatus, refund_protocol: null };
  if (lower(p.status) === "refunded" || lower(p.refund_status) === "refunded") {
    return { payment_id: p.id, refund_status: "refunded", refund_protocol: null };
  }
  if (lower(p.provider) !== "zailom_pay" || !PAID.includes(lower(p.status))) {
    return { payment_id: p.id, refund_status: lower(p.refund_status) as RefundStatus, refund_protocol: p.refund_protocol ?? null };
  }
  const paidAt = Date.parse(p.paid_at ?? p.created_at ?? "");
  if (!Number.isFinite(paidAt) || paidAt > Date.now() - 24 * 60 * 60_000) {
    return { payment_id: p.id, refund_status: lower(p.refund_status) as RefundStatus, refund_protocol: p.refund_protocol ?? null };
  }
  const holdId = typeof p.metadata?.hold_id === "string" ? p.metadata.hold_id : null;
  if (holdId) {
    const { data: hold } = await admin.from("booking_slot_holds")
      .select("id,status").eq("id", holdId).maybeSingle();
    if (hold && !["expired", "released", "cancelled", "canceled"].includes(lower(hold.status))) {
      return { payment_id: p.id, refund_status: lower(p.refund_status) as RefundStatus, refund_protocol: p.refund_protocol ?? null };
    }
  }
  const key = refundIdempotencyKey("orphan", p);
  const nowMs = Date.now();
  const requestedAt = p.refund_requested_at ?? new Date(nowMs).toISOString();
  const { data: claimed } = await admin.from("booking_payments").update({
    refund_status: "requested",
    refund_idempotency_key: key,
    refund_amount: Number(p.amount ?? 0),
    refund_requested_at: requestedAt,
    refund_attempts: Number(p.refund_attempts ?? 0) + 1,
    refund_last_attempt_at: new Date(nowMs).toISOString(),
    refund_claimed_until: new Date(nowMs + 10 * 60_000).toISOString(),
    refund_next_attempt_at: refundNextAttemptAt(Number(p.refund_auto_attempts ?? 0), nowMs),
    refund_error: null,
  }).eq("id", p.id).is("booking_id", null).neq("status", "refunded")
    .select("id, refund_protocol");
  if (!claimed?.length) {
    return { payment_id: p.id, refund_status: lower(p.refund_status) as RefundStatus, refund_protocol: p.refund_protocol ?? null };
  }
  const protocol = claimed[0]?.refund_protocol ?? p.refund_protocol ?? null;
  const nextAttempt = () => refundNextAttemptAt(Number(p.refund_auto_attempts ?? 0));
  if (!config) {
    const msg = "O Zailom Pay não está configurado no servidor, então o estorno ainda não foi pedido. Configure e tente novamente.";
    await admin.from("booking_payments").update({
      refund_status: "failed", refund_error: msg,
      refund_next_attempt_at: nextAttempt(), refund_claimed_until: null,
    }).eq("id", p.id).is("booking_id", null);
    return { payment_id: p.id, refund_status: "failed", refund_protocol: protocol };
  }
  try {
    const refund = await refundZailomPayCharge(config, {
      chargeId: String(p.provider_payment_id ?? ""),
      idempotencyKey: key,
      amount: Number(p.amount ?? 0),
      reason: "Pagamento sem agendamento concluído",
      externalReference: p.external_reference ?? null,
    }, input.fetchImpl);
    if (refund.status === "refunded") {
      await applyZailomPayStatus(admin, p, "refunded", null);
      await admin.from("booking_payments").update({
        refund_status: "refunded", refund_id: refund.id,
        refund_amount: refund.amount ?? Number(p.amount ?? 0),
        refunded_at: new Date().toISOString(), refund_error: null,
        refund_next_attempt_at: null, refund_claimed_until: null,
      }).eq("id", p.id).is("booking_id", null);
      await refreshWallet(admin, p.company_id ?? null);
      return { payment_id: p.id, refund_status: "refunded", refund_protocol: null };
    }
    const failed = refund.status === "failed";
    await admin.from("booking_payments").update({
      refund_status: failed ? "failed" : "processing", refund_id: refund.id,
      refund_error: failed ? (refund.message ?? "O Zailom Pay recusou o estorno agora. Ele continua pendente: tente novamente.") : null,
      refund_next_attempt_at: nextAttempt(), refund_claimed_until: null,
    }).eq("id", p.id).is("booking_id", null);
    return { payment_id: p.id, refund_status: failed ? "failed" : "processing", refund_protocol: protocol };
  } catch (e) {
    const ambiguous = isAmbiguousRefundError(e);
    const msg = e instanceof ZailomPayError ? e.message
      : "Não foi possível confirmar o estorno no Zailom Pay agora. Ele continua em processamento e será tentado novamente automaticamente.";
    await admin.from("booking_payments").update({
      refund_status: ambiguous ? "processing" : "failed", refund_error: msg,
      refund_next_attempt_at: nextAttempt(), refund_claimed_until: null,
    }).eq("id", p.id).is("booking_id", null);
    return { payment_id: p.id, refund_status: ambiguous ? "processing" : "failed", refund_protocol: protocol };
  }
}
