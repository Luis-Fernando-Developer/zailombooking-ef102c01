// Aplica um status vindo do Zailom Pay em booking_payments, no agendamento
// e no registro do repasse — uma única vez, mesmo com webhook duplicado,
// polling e webhook disputando, ou estorno depois da confirmação.
//
// O repasse aqui é só REGISTRO: quem dividiu e repassou foi o Zailom Pay.
// O motor de repasse do Booking (process-autonomous-payout) não é disparado
// para pagamentos do Pay, e a trava única por booking_id (2267) mais a
// checagem por external_payout_id impedem registro duplicado. A carteira
// (wallet ledger) deriva dos status de booking_payments/autonomous_payouts
// pelos triggers existentes, então confirmar/estornar aqui já reflete nela.

export interface ApplyZailomPayResult {
  applied: boolean;
  previousStatus: string;
  newStatus: string;
  payoutRecorded: boolean;
}

export async function applyZailomPayStatus(
  supabase: any,
  paymentRow: any,
  newStatus: string,
  paidAt: string | null,
): Promise<ApplyZailomPayResult> {
  const previousStatus = String(paymentRow?.status ?? "pending").toLowerCase();
  const result: ApplyZailomPayResult = {
    applied: false,
    previousStatus,
    newStatus,
    payoutRecorded: false,
  };
  if (!paymentRow?.id || !newStatus || newStatus === "pending") return result;

  // Já confirmado e chega confirmação de novo: nada a fazer (o registro do
  // repasse é garantido abaixo mesmo assim, caso a primeira aplicação tenha
  // parado no meio).
  const alreadyConfirmed = ["confirmed", "paid", "received"].includes(previousStatus);

  if (newStatus === "confirmed") {
    if (previousStatus === "refunded") return result; // estorno não volta atrás
    if (!alreadyConfirmed) {
      const { data: updated, error } = await supabase
        .from("booking_payments")
        .update({ status: "confirmed", paid_at: paidAt ?? new Date().toISOString() })
        .eq("id", paymentRow.id)
        .neq("status", "confirmed")
        .select("id");
      if (error) throw new Error(`Falha ao confirmar pagamento do Zailom Pay: ${error.message}`);
      result.applied = Boolean(updated?.length);
    }
    // Repara idempotentemente mesmo no caminho já-confirmado: se a primeira
    // aplicação parou no meio, o agendamento e o registro do repasse são
    // garantidos aqui, sem duplicar nada.
    if (paymentRow.booking_id) {
      const { error: bookingError } = await supabase
        .from("bookings")
        .update({ payment_status: "confirmed" })
        .eq("id", paymentRow.booking_id);
      if (bookingError) throw new Error(`Falha ao confirmar agendamento do Zailom Pay: ${bookingError.message}`);
    }
    result.payoutRecorded = await recordZailomPayPayout(supabase, paymentRow, paidAt);
    return result;
  }

  if (newStatus === "refunded" || newStatus === "cancelled" || newStatus === "failed") {
    if (previousStatus === newStatus) {
      if (newStatus === "refunded") {
        await supabase.from("booking_payments")
          .update({ refund_status: "refunded", refund_error: null, refund_next_attempt_at: null, refund_claimed_until: null }).eq("id", paymentRow.id);
        if (paymentRow.booking_id) {
          await supabase.from("bookings")
            .update({ refund_status: "refunded", refund_error: null, refund_updated_at: new Date().toISOString() })
            .eq("id", paymentRow.booking_id);
        }
      }
      return result;
    }
    // Cancelado/falho não desfaz confirmação; estorno desfaz.
    if (alreadyConfirmed && newStatus !== "refunded") return result;
    const { error } = await supabase
      .from("booking_payments")
      .update(newStatus === "refunded"
        ? { status: newStatus, refund_status: "refunded", refunded_at: new Date().toISOString(), refund_error: null, refund_next_attempt_at: null, refund_claimed_until: null }
        : { status: newStatus })
      .eq("id", paymentRow.id);
    if (error) throw new Error(`Falha ao atualizar pagamento do Zailom Pay: ${error.message}`);
    result.applied = true;
    if (newStatus === "refunded") {
      // Reverte o registro do repasse; o dinheiro é o Pay quem devolve.
      const { error: payoutError } = await supabase
        .from("autonomous_payouts")
        .update({ status: "reversed", updated_at: new Date().toISOString() })
        .eq("external_payout_id", String(paymentRow.provider_payment_id ?? ""))
        .eq("mode", "zailom_pay")
        .eq("status", "paid");
      if (payoutError) throw new Error(`Falha ao reverter repasse do Zailom Pay: ${payoutError.message}`);
      if (paymentRow.booking_id) {
        const { error: bookingError } = await supabase
          .from("bookings")
          .update({ payment_status: "refunded", refund_status: "refunded", refund_error: null, refund_updated_at: new Date().toISOString() })
          .eq("id", paymentRow.booking_id);
        if (bookingError) throw new Error(`Falha ao estornar agendamento do Zailom Pay: ${bookingError.message}`);
      }
    }
    return result;
  }

  return result;
}

async function recordZailomPayPayout(
  supabase: any,
  paymentRow: any,
  paidAt: string | null,
): Promise<boolean> {
  const split = paymentRow?.metadata?.zailom_pay_split;
  const employeeId = paymentRow?.metadata?.employee_id ??
    paymentRow?.metadata?.booking_data?.employee_id ?? null;
  const autonomousAmount = Number(split?.autonomous_amount ?? 0);
  // Sem parte de autônomo (funcionário fixo ou acordo 0%), não há repasse
  // para registrar: a divisão foi empresa x taxa da Zailom.
  if (!split || !employeeId || !(autonomousAmount > 0)) return false;

  const chargeId = String(paymentRow.provider_payment_id ?? "");
  const { data: existing, error: existingError } = await supabase
    .from("autonomous_payouts")
    .select("id")
    .eq("external_payout_id", chargeId)
    .eq("mode", "zailom_pay")
    .maybeSingle();
  if (existingError) throw new Error(`Falha ao conferir repasse do Zailom Pay: ${existingError.message}`);
  if (existing) return false;

  const { error } = await supabase.from("autonomous_payouts").insert({
    company_id: paymentRow.company_id,
    employee_id: employeeId,
    booking_id: paymentRow.booking_id ?? null,
    amount_total: Number(paymentRow.amount ?? 0),
    amount_to_employee: autonomousAmount,
    amount_to_company: Number(split.company_amount ?? 0),
    company_provider: "zailom_pay",
    employee_provider: "zailom_pay",
    mode: "zailom_pay",
    status: "paid",
    external_payout_id: chargeId,
    paid_at: paidAt ?? new Date().toISOString(),
  });
  if (error) {
    // 23505 = outro caminho (polling/webhook) registrou primeiro, ou já
    // existe repasse para este agendamento. Não é erro: é a trava fazendo
    // o trabalho dela de não duplicar.
    if (String(error.code) === "23505") return false;
    throw new Error(`Falha ao registrar repasse do Zailom Pay: ${error.message}`);
  }
  return true;
}
