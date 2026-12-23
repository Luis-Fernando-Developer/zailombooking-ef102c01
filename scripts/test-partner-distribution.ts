// Testes puros de sócios: cotas, divisão no centavo, pró-labore e travas.
// Rodar: bun run scripts/test-partner-distribution.ts
import assert from "node:assert/strict";
import {
  buildClosingItems,
  closingTotal,
  duplicateClosingError,
  paymentGateError,
  proLaboreOf,
  quotaValidationError,
  splitProfit,
} from "../src/lib/partnerDistribution";

let passed = 0;
const check = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

const partners = [
  { id: "a", name: "Dono", quota_pct: 60, pro_labore_amount: 3000, works_in_operation: true, active: true },
  { id: "b", name: "Sócia investidora", quota_pct: 40, pro_labore_amount: 9999, works_in_operation: false, active: true },
];

check("cotas somando 100 passam; fora disso, erro em português", () => {
  assert.equal(quotaValidationError(partners), null);
  assert.match(quotaValidationError([{ ...partners[0], quota_pct: 90 }]) ?? "", /somam 90%/);
  assert.match(quotaValidationError([]) ?? "", /pelo menos um sócio/);
  assert.match(quotaValidationError([{ ...partners[0], quota_pct: 0 }, partners[1]]) ?? "", /maior que 0%/);
});

check("divisão fecha no centavo (maior resto)", () => {
  const thirds = [1, 2, 3].map((i) => ({
    id: String(i), name: `S${i}`, quota_pct: i === 3 ? 33.34 : 33.33, active: true,
  }));
  const shares = splitProfit(100, thirds);
  assert.equal(shares.reduce((s, x) => s + Math.round(x.amount * 100), 0), 10000);
  const shares2 = splitProfit(0.05, partners);
  assert.equal(shares2.reduce((s, x) => s + Math.round(x.amount * 100), 0), 5);
});

check("lucro zero ou negativo não distribui", () => {
  assert.deepEqual(splitProfit(0, partners).map((s) => s.amount), [0, 0]);
  assert.deepEqual(splitProfit(-500, partners).map((s) => s.amount), [0, 0]);
});

check("pró-labore só de quem trabalha; zero não gera item", () => {
  assert.equal(proLaboreOf(partners[0]), 3000);
  assert.equal(proLaboreOf(partners[1]), 0);
  assert.equal(proLaboreOf({ ...partners[0], pro_labore_amount: 0 }), 0);
  const items = buildClosingItems(10000, partners);
  assert.deepEqual(
    items.map((i) => [i.partner_id, i.kind, i.amount]),
    [["a", "profit", 6000], ["a", "pro_labore", 3000], ["b", "profit", 4000]],
  );
  assert.equal(closingTotal(items), 13000);
  assert.deepEqual(buildClosingItems(0, [{ ...partners[0], pro_labore_amount: 0 }, partners[1]]), []);
});

check("fechamento duplicado do mesmo mês é bloqueado; cancelado libera", () => {
  const closings = [{ competence: "2026-12-01", status: "confirmed" }];
  assert.match(duplicateClosingError(closings, "2026-12-01") ?? "", /já existe um fechamento/i);
  assert.equal(duplicateClosingError([{ competence: "2026-12-01", status: "cancelled" }], "2026-12-01"), null);
  assert.equal(duplicateClosingError(closings, "2027-01-01"), null);
});

check("pagamento respeita o disponível não reservado", () => {
  assert.equal(paymentGateError(500, 1000), null);
  assert.match(paymentGateError(1500, 1000) ?? "", /Saldo insuficiente/);
  // Item pendente já descontado do disponível: o dinheiro dele está separado.
  assert.equal(paymentGateError(1500, 0, 1500), null);
  assert.match(paymentGateError(0, 1000) ?? "", /maior que zero/);
});

console.log(`\n${passed} testes passaram`);
