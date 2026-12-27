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

export type RefundStatus =
  | "requested" | "processing" | "refunded" | "failed"
  | "manual" | "manual_returned" | null;

export interface CancelResult {
  booking_id: string;
  booking_status: string;
  refund_status: RefundStatus;
  refund_message: string;
  already_cancelled: boolean;
}

export const REFUND_MESSAGE: Record<string, string> = {
  requested: "Estorno solicitado. Aguardando a confirmação do Zailom Pay.",
  processing: "Estorno em processamento no Zailom Pay. O valor volta pelo mesmo meio de pagamento assim que for confirmado.",
  refunded: "Estorno realizado. O valor foi devolvido pelo mesmo meio de pagamento.",
  failed: "O estorno não foi confirmado pelo Zailom Pay. Ele continua pendente: tente novamente pelo botão de estorno.",
  manual: "Pagamento feito no local: a devolução é manual, direto com a empresa (dinheiro, maquininha ou Pix da empresa). Não há estorno online.",
  manual_returned: "Devolução no local confirmada pela empresa.",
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
  for (const k of ["failed", "processing", "requested", "manual", "refunded", "manual_returned"]) {
    if (s.includes(k)) {
      // refunded+manual_returned juntos = tudo devolvido
      if (k === "refunded" && s.every((x) => x === "refunded" || x === "manual_returned")) return "refunded";
      return k as RefundStatus;
    }
  }
  return null;
}

async function mirrorBookingRefund(admin: any, bookingId: string, status: RefundStatus, error: string | null) {
  const { error: mErr } = await admin.from("bookings").update({
    refund_status: status,
    refund_error: error,
    refund_updated_at: new Date().toISOString(),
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
  input: { bookingId: string; reason?: string | null; fetchImpl?: typeof fetch },
): Promise<CancelResult> {
  const { data: booking, error: bErr } = await admin.from("bookings")
    .select("id, company_id, booking_status, payment_status, payment_method, refund_status")
    .eq("id", input.bookingId).maybeSingle();
  if (bErr) throw new Error(`Falha ao buscar agendamento: ${bErr.message}`);
  if (!booking) throw Object.assign(new Error("Agendamento não encontrado."), { status: 404 });

  const state = lower(booking.booking_status);
  const already = state === "cancelled" || state === "canceled";
  if (!already && (state === "completed" || state === "no_show")) {
    throw Object.assign(
      new Error(state === "completed"
        ? "Agendamento já realizado não pode ser cancelado. Para devolver um pagamento, fale com a empresa."
        : "Agendamento com falta registrada não pode ser cancelado; reagende ou fale com a empresa."),
      { status: 409 },
    );
  }

  const { data: payments, error: pErr } = await admin.from("booking_payments")
    .select("*").eq("booking_id", booking.id).order("created_at", { ascending: true });
  if (pErr) throw new Error(`Falha ao buscar pagamentos: ${pErr.message}`);
  const rows: any[] = payments ?? [];
  const onlinePaid = rows.filter((p) => lower(p.provider) === "zailom_pay" &&
    (PAID.includes(lower(p.status)) || lower(p.status) === "refunded"));
  const localPaid = rows.filter((p) => lower(p.provider) === "local" && PAID.includes(lower(p.status)));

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
      booking_status: "cancelled",
      cancellation_reason: input.reason?.trim() || "Cancelado",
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

  for (const p of localPaid) {
    if (lower(p.refund_status) === "manual_returned") { statuses.push("manual_returned"); continue; }
    if (lower(p.refund_status) !== "manual") {
      await admin.from("booking_payments").update({
        refund_status: "manual", refund_amount: Number(p.amount ?? 0),
        refund_requested_at: new Date().toISOString(), refund_error: null,
      }).eq("id", p.id);
    }
    statuses.push("manual");
  }

  for (const p of onlinePaid) {
    if (lower(p.status) === "refunded" || lower(p.refund_status) === "refunded") {
      if (lower(p.refund_status) !== "refunded") {
        await admin.from("booking_payments").update({
          refund_status: "refunded", refunded_at: p.refunded_at ?? new Date().toISOString(),
        }).eq("id", p.id);
      }
      statuses.push("refunded"); continue;
    }
    const key = refundIdempotencyKey(booking.id, p);
    // Claim do estorno: grava a chave da tentativa + contagem antes de
    // chamar o Pay, para retry (clique, webhook, API) nunca gerar
    // segundo estorno nem ficar preso no failed da tentativa anterior.
    const { data: claimedPay } = await admin.from("booking_payments").update({
      refund_status: "requested",
      refund_idempotency_key: key,
      refund_amount: Number(p.amount ?? 0),
      refund_requested_at: p.refund_requested_at ?? new Date().toISOString(),
      refund_attempts: Number(p.refund_attempts ?? 0) + 1,
      refund_error: null,
    }).eq("id", p.id).neq("status", "refunded").select("id");
    if (!claimedPay?.length) { statuses.push(lower(p.refund_status) || "requested"); continue; }

    if (!config) {
      const msg = "O Zailom Pay não está configurado no servidor, então o estorno ainda não foi pedido. Configure e tente novamente.";
      await admin.from("booking_payments").update({ refund_status: "failed", refund_error: msg }).eq("id", p.id);
      statuses.push("failed"); firstError ??= msg; continue;
    }
    try {
      const refund = await refundZailomPayCharge(config, {
        chargeId: String(p.provider_payment_id ?? ""),
        idempotencyKey: key,
        amount: Number(p.amount ?? 0),
        reason: "Agendamento cancelado",
        externalReference: p.external_reference ?? null,
      }, input.fetchImpl);
      if (refund.status === "refunded") {
        // Prova do Pay: reverte repasse/carteira pelo caminho do webhook.
        await applyZailomPayStatus(admin, p, "refunded", null);
        await admin.from("booking_payments").update({
          refund_status: "refunded", refund_id: refund.id,
          refund_amount: refund.amount ?? Number(p.amount ?? 0),
          refunded_at: new Date().toISOString(), refund_error: null,
        }).eq("id", p.id);
        await refreshWallet(admin, booking.company_id);
        statuses.push("refunded");
      } else if (refund.status === "failed") {
        const msg = refund.message ??
          "O Zailom Pay recusou o estorno agora. Ele continua pendente: tente novamente.";
        await admin.from("booking_payments").update({
          refund_status: "failed", refund_id: refund.id, refund_error: msg,
        }).eq("id", p.id);
        statuses.push("failed"); firstError ??= msg;
      } else {
        await admin.from("booking_payments").update({
          refund_status: "processing", refund_id: refund.id, refund_error: null,
        }).eq("id", p.id);
        statuses.push("processing");
      }
    } catch (e) {
      // Falha de rede/recusa: NÃO finge. Fica falho e visível p/ retry
      // com chave nova derivada da tentativa (se o Pay processou e a
      // resposta se perdeu, ele devolve o estorno vivo/confirmado em
      // vez de criar outro).
      const msg = e instanceof ZailomPayError
        ? e.message
        : "Não foi possível confirmar o estorno no Zailom Pay agora. Ele continua pendente: tente novamente.";
      await admin.from("booking_payments").update({ refund_status: "failed", refund_error: msg }).eq("id", p.id);
      statuses.push("failed"); firstError ??= msg;
    }
  }

  const refundStatus = aggregate(statuses);
  await mirrorBookingRefund(admin, booking.id, refundStatus, firstError);
  return {
    booking_id: booking.id,
    booking_status: "cancelled",
    refund_status: refundStatus,
    refund_message: firstError && refundStatus === "failed"
      ? `Agendamento cancelado, mas o estorno não foi confirmado: ${firstError}`
      : REFUND_MESSAGE[refundStatus ?? "none"],
    already_cancelled: already,
  };
}

/** Empresa confirma que devolveu o pagamento local (dinheiro/maquininha/
 * Pix direto). Só então o registro local sai da carteira. */
export async function markManualRefundReturned(admin: any, bookingId: string): Promise<CancelResult> {
  const { data: booking } = await admin.from("bookings")
    .select("id, company_id, booking_status").eq("id", bookingId).maybeSingle();
  if (!booking) throw Object.assign(new Error("Agendamento não encontrado."), { status: 404 });
  if (!["cancelled", "canceled"].includes(lower(booking.booking_status))) {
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
  await admin.from("bookings").update({ payment_status: "refunded" }).eq("id", bookingId);
  await refreshWallet(admin, booking.company_id);
  // Recalcula o espelho (pode haver também estorno online).
  const { data: rows } = await admin.from("booking_payments")
    .select("refund_status").eq("booking_id", bookingId).not("refund_status", "is", null);
  const status = aggregate((rows ?? []).map((r: any) => r.refund_status));
  await mirrorBookingRefund(admin, bookingId, status, null);
  return {
    booking_id: bookingId, booking_status: "cancelled", refund_status: status,
    refund_message: REFUND_MESSAGE.manual_returned, already_cancelled: true,
  };
}
