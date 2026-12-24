import { cashAlert, missingBillCategories, monthlyProfit, nextMonthlyDue, nthBusinessDay } from "../src/lib/companyBills";
let fail = 0;
const eq = (name: string, got: any, want: any) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fail++; console.log("FAIL", name, got, "!=", want); }
};
// Jan/2027: dia 1 sexta -> 5º dia útil = 7
eq("5o dia util", nthBusinessDay(2027, 1, 5), "2027-01-07");
eq("recorrencia fim de mes", nextMonthlyDue("2027-01-31"), "2027-02-28");
eq("recorrencia normal", nextMonthlyDue("2026-12-10"), "2027-01-10");
const bills = [
  { category: "rent", amount: 2500, due_date: "2026-12-10", status: "paid" },
  { category: "utilities", amount: 800, due_date: "2026-12-15", status: "reserved" },
  { category: "taxes", amount: 1200, due_date: "2026-12-20", status: "pending" },
  { category: "supplies", amount: 999, due_date: "2026-12-05", status: "cancelled" },
  { category: "rent", amount: 2500, due_date: "2027-01-10", status: "pending" },
];
const p = monthlyProfit({ received: 50000, bills, competence: "2026-12", payroll: 5000, proLabore: 10000, fees: 500 });
eq("contas mes", p.billsTotal, 4500);
eq("impostos", p.taxesTotal, 1200);
eq("lucro 50k", p.profit, 50000 - 4500 - 5000 - 10000 - 500);
eq("sem faltantes", missingBillCategories(bills, "2026-12"), []);
eq("faltantes jan", missingBillCategories(bills, "2027-01").length, 2);
eq("alerta sem saldo", Boolean(cashAlert(bills, "2026-12-18", 100)), true);
eq("sem alerta com saldo", cashAlert(bills, "2026-12-18", 99999)?.includes("vencida") ?? false, true);
console.log(fail ? `${fail} falhas` : "todos passaram");
if (fail) process.exit(1);
