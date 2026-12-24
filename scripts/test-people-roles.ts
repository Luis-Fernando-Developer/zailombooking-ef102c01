// Testes puros da separação empresa/pessoas (Luis, 2026-12-23).
// Rodar: bun run scripts/test-people-roles.ts
import assert from "node:assert/strict";
import {
  findPartnerForEmployee,
  partnerCompensationSummary,
  partnerTotals,
  shouldShowFixedSalary,
  splitAutonomousService,
} from "../src/lib/peopleRoles";
import { buildClosingItems, splitProfit } from "../src/lib/partnerDistribution";

let passed = 0;
const check = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

// Cenário barbearia: 3 sócios com cota igual, os três atendendo como
// autônomos a 95%. Quem cadastrou a empresa é só um dos três.
const barbers = [
  { id: "a", name: "Cadastrou a empresa", quota_pct: 100 / 3, pro_labore_amount: 0, works_in_operation: false, active: true },
  { id: "b", name: "Autônomo 2", quota_pct: 100 / 3, pro_labore_amount: 0, works_in_operation: false, active: true },
  { id: "c", name: "Autônomo 3", quota_pct: 100 / 3, pro_labore_amount: 0, works_in_operation: false, active: true },
];

check("serviço de R$ 100 a 95%: R$ 95 do autônomo, R$ 5 da empresa", () => {
  assert.deepEqual(splitAutonomousService(100, 95), { autonomous: 95, company: 5 });
  assert.deepEqual(splitAutonomousService(33.33, 95), { autonomous: 31.66, company: 1.67 });
});

check("lucro de R$ 9.000 divide igual entre os 3, sem vantagem de quem cadastrou", () => {
  const shares = splitProfit(9000, barbers);
  assert.deepEqual(shares.map((s) => s.amount), [3000, 3000, 3000]);
});

check("ninguém ganha pró-labore só por ter cadastrado a empresa", () => {
  const items = buildClosingItems(9000, barbers);
  assert.equal(items.filter((i) => i.kind === "pro_labore").length, 0);
  assert.equal(items.length, 3);
});

check("investidor que não trabalha: só lucro pela cota, sem pró-labore", () => {
  const items = buildClosingItems(10000, [
    { id: "inv", name: "Investidor", quota_pct: 30, pro_labore_amount: 5000, works_in_operation: false, active: true },
    { id: "dono", name: "Dono que trabalha", quota_pct: 70, pro_labore_amount: 3000, works_in_operation: true, active: true },
  ]);
  assert.deepEqual(
    items.filter((i) => i.partner_id === "inv").map((i) => [i.kind, i.amount]),
    [["profit", 3000]],
  );
  assert.deepEqual(
    items.filter((i) => i.partner_id === "dono").map((i) => [i.kind, i.amount]),
    [["profit", 7000], ["pro_labore", 3000]],
  );
});

check("lucro acumulado não diminui quando o investidor saca parte", () => {
  const totals = partnerTotals([
    { kind: "profit", amount: 3000, payment_status: "paid", competence: "2026-11-01" },
    { kind: "profit", amount: 2500, payment_status: "pending", competence: "2026-12-01" },
    { kind: "profit", amount: 999, payment_status: "cancelled", competence: "2026-12-01" },
    { kind: "pro_labore", amount: 1000, payment_status: "paid", competence: "2026-12-01" },
  ]);
  assert.equal(totals.accumulatedProfit, 5500);
  assert.equal(totals.accumulated, 6500);
  assert.equal(totals.paid, 4000);
  assert.equal(totals.pending, 2500);
  assert.equal(totals.profitByYear["2026"], 5500);
});

check("dono que realiza serviços não mostra salário de fixo", () => {
  const ownerEmployee = {
    id: "emp-owner", user_id: "user-owner", email: "dono@empresa.com",
    role: "owner", employee_type: "fixo",
  };
  const partner = {
    id: "partner-owner", employee_id: null, user_id: "user-owner",
    email: "dono@empresa.com", partner_kind: "owner", quota_pct: 60,
    works_in_operation: true, pro_labore_amount: 3000,
    available_for_service: true, active: true,
  };
  assert.equal(findPartnerForEmployee(ownerEmployee, [partner])?.id, "partner-owner");
  assert.equal(shouldShowFixedSalary(ownerEmployee, partner), false);
  assert.equal(shouldShowFixedSalary(ownerEmployee, null), false);
  assert.deepEqual(partnerCompensationSummary(partner), {
    kind: "owner", kindLabel: "Dono", quotaPct: 60,
    proLaboreMonthly: 3000, worksInOperation: true, availableForService: true,
  });
});

check("sócio/investidor vinculado não mostra salário; fixo sem papel mostra", () => {
  const partner = {
    id: "partner-investor", employee_id: "emp-1", partner_kind: "investor",
    quota_pct: 40, works_in_operation: true, pro_labore_amount: 5000,
    available_for_service: true, active: true,
  };
  const linked = { id: "emp-1", email: "inv@empresa.com", role: "employee", employee_type: "fixo" };
  const fixed = { id: "emp-2", email: "fixo@empresa.com", role: "employee", employee_type: "fixo" };
  assert.equal(shouldShowFixedSalary(linked, findPartnerForEmployee(linked, [partner])), false);
  assert.equal(shouldShowFixedSalary(fixed, findPartnerForEmployee(fixed, [partner])), true);
  assert.equal(partnerCompensationSummary(partner).proLaboreMonthly, 0);
  assert.equal(partnerCompensationSummary(partner).availableForService, false);
});

console.log(`\n${passed} testes passaram`);
