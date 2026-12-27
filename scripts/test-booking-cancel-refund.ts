// Testes puros do estorno por cancelamento (sem rede real).
// Rodar: bun run scripts/test-booking-cancel-refund.ts
import assert from "node:assert/strict";
import {
  mapZailomPayRefundStatus,
  refundZailomPayCharge,
} from "../supabase/functions/_shared/zailom-pay.ts";
import { cancelBookingWithRefund } from "../supabase/functions/_shared/booking-cancel.ts";

assert.equal(mapZailomPayRefundStatus("refunded"), "refunded");
assert.equal(mapZailomPayRefundStatus("processing"), "processing");
assert.equal(mapZailomPayRefundStatus("pending"), "processing");
assert.equal(mapZailomPayRefundStatus("failed"), "failed");
assert.equal(mapZailomPayRefundStatus("qualquer-coisa"), "processing");

const config = { apiUrl: "https://pay.example", apiKey: "zpk_test_x" } as any;
let seen: any = null;
const fakeFetch = async (url: string, init: any) => {
  seen = { url, init };
  return new Response(JSON.stringify({
    refund: { id: "ref_1", charge_id: "chg_1", status: "processing", amount: 50 },
  }), { status: 202, headers: { "Content-Type": "application/json" } });
};
const refund = await refundZailomPayCharge(config, {
  chargeId: "chg_1", idempotencyKey: "booking-refund:b1:p1", amount: 50,
}, fakeFetch as any);
assert.equal(seen.url, "https://pay.example/v1/charges/chg_1/refund");
assert.equal(seen.init.headers["Idempotency-Key"], "booking-refund:b1:p1");
assert.equal(refund.status, "processing");

function fakeAdmin(state: any) {
  const table = (name: string) => {
    let filters: [string, any][] = []; let patch: any = null; let notIn: any = null;
    const match = (r: any) =>
      filters.every(([k, v]) => String(v).startsWith("neq:") ? r[k] !== v.slice(4) : r[k] === v) &&
      (!notIn || !notIn[1].includes(r[notIn[0]]));
    const q: any = {
      select: () => q, order: () => q,
      eq: (k: string, v: any) => { filters.push([k, v]); return q; },
      neq: (k: string, v: any) => { filters.push([k, `neq:${v}`]); return q; },
      not: (k: string, _op: string, v: string) => {
        notIn = [k, v.replace(/[()]/g, "").split(",")]; return q;
      },
      update: (p: any) => { patch = p; (state.__patches ??= []).push({ table: name, patch: p }); return q; },
      maybeSingle: async () => ({ data: state[name].filter(match)[0] ?? null, error: null }),
      then: (resolve: any) => {
        const matched = state[name].filter(match);
        if (patch) matched.forEach((r: any) => Object.assign(r, patch));
        resolve({ data: patch ? matched.map((r: any) => ({ id: r.id })) : matched, error: null });
      },
    };
    return q;
  };
  return { from: table, rpc: async () => ({ data: null, error: null }) };
}

const state: any = {
  bookings: [{ id: "b1", company_id: "c1", booking_status: "confirmed", payment_status: "confirmed", payment_method: "online", refund_status: null }],
  booking_payments: [{ id: "p1", booking_id: "b1", company_id: "c1", provider: "zailom_pay", provider_payment_id: "chg_1", status: "confirmed", amount: 50, external_reference: "ref-b1", refund_status: null, refund_attempts: 0, metadata: {} }],
  autonomous_payouts: [],
  hr_service_commissions: [],
};
let payCalls = 0;
const payOk = async () => {
  payCalls++;
  return new Response(JSON.stringify({ refund: { id: "ref_1", status: "refunded", amount: 50 } }),
    { status: 200, headers: { "Content-Type": "application/json" } });
};
const r1 = await cancelBookingWithRefund(fakeAdmin(state), config, { bookingId: "b1", fetchImpl: payOk as any });
assert.equal(r1.refund_status, "refunded");
// Claim da 1a tentativa: so status+motivo (trava de finalizacao);
// refund_* vai em UPDATE separado, nunca no mesmo.
const claimPatch = state.__patches.find((x: any) => x.table === "bookings" && x.patch.booking_status === "cancelled");
assert.deepEqual(Object.keys(claimPatch.patch).sort(), ["booking_status", "cancellation_reason"]);
assert.equal(state.bookings[0].booking_status, "cancelled");
assert.equal(state.booking_payments[0].status, "refunded");
const r2 = await cancelBookingWithRefund(fakeAdmin(state), config, { bookingId: "b1", fetchImpl: payOk as any });
assert.equal(r2.refund_status, "refunded");
assert.equal(payCalls, 1);

state.bookings[0].booking_status = "confirmed";
state.booking_payments[0].status = "confirmed";
state.booking_payments[0].refund_status = null;
const payFail = async () => new Response(JSON.stringify({ error: { code: "refund_failed" } }),
  { status: 422, headers: { "Content-Type": "application/json" } });
const r3 = await cancelBookingWithRefund(fakeAdmin(state), config, { bookingId: "b1", fetchImpl: payFail as any });
assert.equal(r3.booking_status, "cancelled");
assert.equal(r3.refund_status, "failed");
assert.match(r3.refund_message, /não foi confirmado/);

// Pago no local: nunca chama o Pay, fica devolução manual.
state.bookings[0].booking_status = "confirmed";
state.booking_payments[0] = { id: "p2", booking_id: "b1", company_id: "c1", provider: "local", provider_payment_id: null, status: "confirmed", amount: 50, refund_status: null };
const r4 = await cancelBookingWithRefund(fakeAdmin(state), config, { bookingId: "b1", fetchImpl: payOk as any });
assert.equal(r4.refund_status, "manual");
assert.equal(payCalls, 1);

console.log("test-booking-cancel-refund: OK");
