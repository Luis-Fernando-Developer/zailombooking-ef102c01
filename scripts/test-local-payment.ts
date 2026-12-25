import assert from "node:assert";
import {
  canConfirmLocalPayment,
  isLocalPaymentMethod,
  localPaymentBadge,
  localPaymentMethodLabel,
} from "../src/lib/localPayment";

assert.equal(canConfirmLocalPayment({ payment_method: "local", payment_status: "pending", booking_status: "confirmed" }), true);
assert.equal(canConfirmLocalPayment({ payment_method: "local", payment_status: "pending", booking_status: "completed" }), true);
assert.equal(canConfirmLocalPayment({ payment_method: "local", payment_status: "confirmed", booking_status: "completed" }), false);
assert.equal(canConfirmLocalPayment({ payment_method: "local", payment_status: "pending", booking_status: "cancelled" }), false);
assert.equal(canConfirmLocalPayment({ payment_method: "pix", payment_status: "pending", booking_status: "confirmed" }), false);
assert.equal(isLocalPaymentMethod("cash"), true);
assert.equal(isLocalPaymentMethod("zailom_pay"), false);
assert.equal(localPaymentMethodLabel("pix_direct"), "Pix direto na empresa");
assert.equal(localPaymentBadge({ payment_method: "local", payment_status: "pending" }), "Pagar na hora");
assert.equal(
  localPaymentBadge({ payment_method: "local", payment_status: "confirmed", local_payment_method: "cash" }),
  "Pago no local · Dinheiro",
);
console.log("local-payment ok");
