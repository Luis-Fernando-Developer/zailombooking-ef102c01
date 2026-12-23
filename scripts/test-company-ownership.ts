// Rodar: bun run scripts/test-company-ownership.ts
import assert from "node:assert/strict";
import { HOUR, activationDeadline, confirmRemindersDue, isSameOwnerEmail, linkDeadline, linkRemindersDue, menuAllowedDuringOwnership, ownershipExpired } from "../src/lib/companyOwnership";
let passed = 0; const check = (n: string, f: () => void) => { f(); passed++; console.log("ok - " + n); };
const t0 = Date.UTC(2026, 11, 23, 12, 0, 0);
check("lembretes de confirmacao aos 30min e 1h, sem repetir", () => {
  assert.deepEqual(confirmRemindersDue(t0, null, [], t0 + 29 * 60000), []);
  assert.deepEqual(confirmRemindersDue(t0, null, [], t0 + 30 * 60000), [30]);
  assert.deepEqual(confirmRemindersDue(t0, null, [30], t0 + 61 * 60000), [60]);
  assert.deepEqual(confirmRemindersDue(t0, t0 + HOUR, [], t0 + 2 * HOUR), []);
});
check("relogio 24h para vincular + 24h para ativar = 48h", () => {
  assert.equal(linkDeadline(t0), t0 + 24 * HOUR);
  assert.equal(activationDeadline(t0 + 24 * HOUR), t0 + 48 * HOUR);
});
check("avisos a cada 3h dentro da janela", () => {
  assert.deepEqual(linkRemindersDue(t0, null, [], t0 + 3 * HOUR), [3]);
  assert.deepEqual(linkRemindersDue(t0, null, [3, 6], t0 + 9 * HOUR), [9]);
  assert.deepEqual(linkRemindersDue(t0, t0 + HOUR, [], t0 + 9 * HOUR), []);
});
check("mesmo e-mail vira permanente; outro espera confirmacao", () => {
  assert.equal(isSameOwnerEmail(" Dono@X.com ", "dono@x.com"), true);
  assert.equal(isSameOwnerEmail("temp@x.com", "dono@x.com"), false);
});
check("48h sem fechar expira nos dois estagios", () => {
  assert.equal(ownershipExpired({ status: "temporary", confirmedAt: t0, linkedAt: null }, t0 + 24 * HOUR), true);
  assert.equal(ownershipExpired({ status: "awaiting_real_owner", confirmedAt: t0, linkedAt: t0 + 24 * HOUR }, t0 + 48 * HOUR), true);
  assert.equal(ownershipExpired({ status: "permanent", confirmedAt: t0, linkedAt: t0 }, t0 + 99 * HOUR), false);
});
check("menus bloqueados menos Colaboradores", () => {
  for (const u of ["/admin/dashboard", "/admin/agendamentos", "/admin/clientes", "/admin/horarios", "/admin/carteira"])
    assert.equal(menuAllowedDuringOwnership("temporary", u), false, u);
  assert.equal(menuAllowedDuringOwnership("temporary", "/admin/colaboradores"), true);
  assert.equal(menuAllowedDuringOwnership("permanent", "/admin/dashboard"), true);
  assert.equal(menuAllowedDuringOwnership(null, "/admin/dashboard"), true);
});
console.log(passed + " testes passaram");
