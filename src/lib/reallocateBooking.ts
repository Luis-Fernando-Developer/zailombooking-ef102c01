import { supabase } from "@/lib/supabaseClient";

// Realocação pelo caminho único do servidor (booking-reallocate):
// quem atende recebe — comissão do fixo pelo trigger, divisão do
// Zailom Pay transferida ANTES de trocar o profissional (falha no Pay
// = não realoca, com o motivo em português), repasse/metadata idem
// no pago no local. Nunca atualizar bookings.employee_id direto.

export interface ReallocateBookingInput {
  booking_id: string;
  new_employee_id: string;
  booking_date?: string;
  start_time?: string;
  end_time?: string;
}

export interface ReallocateBookingResult {
  booking: any;
  from_employee_id: string | null;
  to_employee_id: string;
  payment_state: "online_confirmed" | "online_pending" | "local" | "unpaid";
  pay_reallocated: boolean;
  split: {
    autonomous_amount: number;
    company_amount: number;
    zailom_fee_amount: number;
  } | null;
}

async function invokeOnce(body: Record<string, unknown>) {
  const { data, error } = await supabase.functions.invoke("booking-reallocate", { body });
  if (!error) return { data, status: 200, message: null as string | null };
  let status = Number((error as any)?.context?.status ?? 0);
  let message: string | null = null;
  try {
    const ctx = (error as any)?.context;
    const parsed = ctx ? await ctx.clone().json() : null;
    if (parsed?.error) message = parsed.error;
    else if (status === 401 || /invalid jwt|jwt expired/i.test(String(parsed?.message ?? ""))) {
      message = "Sua sessão expirou. Entre novamente e tente realocar outra vez.";
    } else if (parsed?.message) message = parsed.message;
  } catch { /* mantém mensagem padrão abaixo */ }
  if (!status && /failed to fetch|network/i.test(String((error as any)?.message ?? ""))) {
    message = "Sem conexão com o servidor agora. Confira a internet e tente novamente.";
  }
  return { data: null, status, message };
}

export async function reallocateBooking(
  input: ReallocateBookingInput,
): Promise<ReallocateBookingResult> {
  // Uma operação por confirmação: o retry de sessão reusa o mesmo id
  // (idempotência no servidor e no Pay, sem mover a divisão 2x).
  const body = { ...input, operation_id: crypto.randomUUID() };
  let r = await invokeOnce(body);
  if (r.status === 401) {
    const { data: refreshed } = await supabase.auth.refreshSession().catch(() => ({ data: null }));
    if (refreshed?.session) r = await invokeOnce(body);
  }
  if (r.message || !r.data) {
    throw new Error(r.message ?? "Não foi possível realocar agora. Tente novamente.");
  }
  if ((r.data as any)?.error) throw new Error((r.data as any).error);
  return (r.data as any).data as ReallocateBookingResult;
}
