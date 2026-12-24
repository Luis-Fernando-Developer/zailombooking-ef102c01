import { bookingStatusErrorMessage } from "../src/lib/bookingStatusError";
let fail = 0;
const has = (name: string, got: string, want: string) => {
  const ok = got.includes(want);
  if (!ok) { fail++; console.log("FAIL", name, got, "sem", want); }
};
// Causa real do teste de 2026-12-24: trava de imutabilidade.
has("imutavel",
  bookingStatusErrorMessage({ code: "P0001", details: "booking_locked_final_status", message: "Agendamento cancelado ou concluído é imutável." }),
  "não pode mudar de status");
has("horario ocupado",
  bookingStatusErrorMessage({ details: "slot_unavailable_on_confirmation", message: "Esse horário não está mais disponível." }),
  "Reagende ou realoque");
has("prazo",
  bookingStatusErrorMessage({ details: "local_booking_expired", message: "O prazo para confirmar este agendamento expirou." }),
  "expirou");
has("permissao rpc",
  bookingStatusErrorMessage({ details: "booking_confirm_permission_denied", message: "Você não tem permissão para confirmar este agendamento." }),
  "não tem permissão para confirmar");
has("permissao rls",
  bookingStatusErrorMessage({ code: "42501", message: "permission denied" }),
  "não tem permissão para alterar");
has("ja confirmado",
  bookingStatusErrorMessage({ details: "booking_not_local_pending", message: "Somente agendamentos pendentes com pagamento no local podem ser confirmados." }),
  "não está mais pendente");
has("sessao",
  bookingStatusErrorMessage({ message: "Não autenticado." }),
  "sessão expirou");
has("interno nao vaza",
  bookingStatusErrorMessage({ message: 'relation "public.bookings" does not exist' }),
  "Tente de novo");
console.log(fail ? `${fail} falhas` : "todos passaram");
if (fail) process.exit(1);
