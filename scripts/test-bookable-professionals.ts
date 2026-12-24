import { bookableWindow } from "../src/lib/bookableWindow";
let fail = 0;
const eq = (name: string, got: any, want: any) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fail++; console.log("FAIL", name, got, "!=", want); }
};
// 24/12/2026 17:36 local: hoje entra na janela, 31 dias até 23/01/2027.
eq("hoje na janela", bookableWindow(new Date(2026, 11, 24, 17, 36)),
  { from: "2026-12-24", to: "2027-01-23" });
// Virada de mês/ano e horário perto da meia-noite não desloca o dia.
eq("virada de ano", bookableWindow(new Date(2026, 11, 31, 23, 59), 2),
  { from: "2026-12-31", to: "2027-01-01" });
eq("um dia", bookableWindow(new Date(2026, 0, 5, 0, 1), 1),
  { from: "2026-01-05", to: "2026-01-05" });
console.log(fail ? `${fail} falhas` : "todos passaram");
if (fail) process.exit(1);
