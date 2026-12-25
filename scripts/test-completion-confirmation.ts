// Saida depois de marcar realizado (2342): manual fica aguardando
// sem comissao; senha do cliente confirma; cancelado/falta e
// contestado continuam bloqueados; pagamento nao e presenca.
import {
  checkoutDecision,
  commissionEligible,
  hasPresenceSignal,
  shouldSendConfirmationLink,
  showCheckoutPassword,
} from "../src/lib/completionConfirmation";

let failures = 0;
function eq(name: string, got: unknown, want: unknown) {
  if (got !== want) {
    failures++;
    console.error(`FAIL ${name}: got ${String(got)} want ${String(want)}`);
  } else {
    console.log(`ok ${name}`);
  }
}

const arrived = "2026-12-24T22:00:00.000Z";

// Foto do defeito: realizado + aguardando + chegada registrada.
eq("realizado aguardando, saida manual",
  checkoutDecision({ bookingStatus: "completed", confirmationStatus: "awaiting", checkedInAt: arrived, withClientCode: false }),
  "awaiting");
eq("realizado aguardando, saida com senha",
  checkoutDecision({ bookingStatus: "completed", confirmationStatus: "awaiting", checkedInAt: arrived, withClientCode: true }),
  "confirm");
eq("realizado sem chegada, manual exige chegada",
  checkoutDecision({ bookingStatus: "completed", confirmationStatus: "awaiting", checkedInAt: null, withClientCode: false }),
  "needs_checkin");
eq("realizado sem chegada, senha registra chegada+saida",
  checkoutDecision({ bookingStatus: "completed", confirmationStatus: "awaiting", checkedInAt: null, withClientCode: true }),
  "confirm");
eq("aberto, saida manual conclui aguardando",
  checkoutDecision({ bookingStatus: "confirmed", confirmationStatus: null, checkedInAt: arrived, withClientCode: false }),
  "awaiting");
eq("cancelado nao tem saida",
  checkoutDecision({ bookingStatus: "cancelled", confirmationStatus: "awaiting", checkedInAt: arrived, withClientCode: false }),
  "closed");
eq("falta nao tem saida",
  checkoutDecision({ bookingStatus: "no_show", confirmationStatus: "awaiting", checkedInAt: arrived, withClientCode: true }),
  "closed");
eq("contestado bloqueia ate gestor",
  checkoutDecision({ bookingStatus: "completed", confirmationStatus: "contested", checkedInAt: arrived, withClientCode: true }),
  "blocked_contested");
eq("comprovacao encerrada nao reabre",
  checkoutDecision({ bookingStatus: "completed", confirmationStatus: "rejected", checkedInAt: arrived, withClientCode: true }),
  "closed");

// Comissao so nasce confirmada: manual aguardando nao forja.
eq("aguardando sem comissao", commissionEligible("awaiting"), false);
eq("confirmado com comissao", commissionEligible("confirmed"), true);

// Presenca e chegada/saida, nunca pagamento sozinho (2341).
eq("pagamento nao e presenca",
  hasPresenceSignal({ paymentStatus: "confirmed" }), false);
eq("chegada e presenca", hasPresenceSignal({ checkedInAt: arrived }), true);
eq("saida e presenca", hasPresenceSignal({ checkedOutAt: arrived }), true);

// Saida registrada: some o confirmar com senha, entra o link.
eq("antes da saida mostra senha",
  showCheckoutPassword({ checkedOutAt: null, confirmationStatus: "awaiting" }), true);
eq("depois da saida esconde senha",
  showCheckoutPassword({ checkedOutAt: arrived, confirmationStatus: "awaiting" }), false);
eq("confirmado esconde senha",
  showCheckoutPassword({ checkedOutAt: null, confirmationStatus: "confirmed" }), false);
eq("link apos saida aguardando",
  shouldSendConfirmationLink({ bookingStatus: "completed", checkedOutAt: arrived, confirmationStatus: "awaiting" }), true);
eq("sem saida nao envia link",
  shouldSendConfirmationLink({ bookingStatus: "completed", checkedOutAt: null, confirmationStatus: "awaiting" }), false);
eq("confirmado nao envia link",
  shouldSendConfirmationLink({ bookingStatus: "completed", checkedOutAt: arrived, confirmationStatus: "confirmed" }), false);

if (failures > 0) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("test-completion-confirmation: all passed");
