// Pagamento no local: cliente paga na recepcao (dinheiro, Pix direto
// na empresa, cartao na maquininha). Nao passa pelo Zailom Pay, entao
// nao vira saldo sacavel: entra no caixa da empresa.

export const LOCAL_PAYMENT_METHODS = [
  { value: "cash", label: "Dinheiro" },
  { value: "pix_direct", label: "Pix direto na empresa" },
  { value: "card_machine", label: "Cartão na maquininha" },
  { value: "other", label: "Outro" },
] as const;

export type LocalPaymentMethod = (typeof LOCAL_PAYMENT_METHODS)[number]["value"];

export function localPaymentMethodLabel(method?: string | null): string {
  return LOCAL_PAYMENT_METHODS.find((m) => m.value === method)?.label ?? "No local";
}

export function isLocalPaymentMethod(method?: string | null): method is LocalPaymentMethod {
  return LOCAL_PAYMENT_METHODS.some((m) => m.value === method);
}

/** Recepcao pode confirmar o recebimento deste agendamento? */
export function canConfirmLocalPayment(booking: {
  payment_method?: string | null;
  payment_status?: string | null;
  booking_status?: string | null;
}): boolean {
  return (
    String(booking.payment_method ?? "").toLowerCase() === "local" &&
    String(booking.payment_status ?? "").toLowerCase() === "pending" &&
    !["cancelled", "canceled", "no_show"].includes(
      String(booking.booking_status ?? "").toLowerCase(),
    )
  );
}

export function localPaymentBadge(booking: {
  payment_method?: string | null;
  payment_status?: string | null;
  local_payment_method?: string | null;
}): string {
  if (String(booking.payment_method ?? "").toLowerCase() !== "local") return "Online";
  if (String(booking.payment_status ?? "").toLowerCase() === "confirmed") {
    return `Pago no local · ${localPaymentMethodLabel(booking.local_payment_method)}`;
  }
  return "Pagar na hora";
}
