// Testes puros do espelho Booking <-> Flow (sem rede/banco).
// Extrai os helpers entre os marcadores da Edge Function e roda com node:
//   node --test scripts/test-whatsapp-mirror.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../supabase/functions/whatsapp-integration/index.ts", import.meta.url), "utf8");
const pure = src.split("// __PURE_MIRROR_START__")[1].split("// __PURE_MIRROR_END__")[0]
  .replace(/: any\[\]/g, "").replace(/: any/g, "").replace(/: string\[\]/g, "")
  .replace(/: string/g, "").replace(/: boolean/g, "");
const { extractInstanceList, normalizeRemoteInstance, planMirror, shouldDeleteOrphan } =
  await import(`data:text/javascript,${encodeURIComponent(pure + "\nexport { extractInstanceList, normalizeRemoteInstance, planMirror, shouldDeleteOrphan };")}`);

const bookingRow = {
  id: "row-1", wa_instance_id: "1f4df4a2-0f86-4744-b4a1-322c85df5420",
  instance_name: "1f4df4a2-0f86-4744-b4a1-322c85df5420",
  friendly_name: "Empresa - WhatsApp geral", status: "disconnected",
};

test("extract: formatos aninhados do wa-service e do Flow", () => {
  assert.equal(extractInstanceList([{ id: 1 }]).length, 1);
  assert.equal(extractInstanceList({ instances: [{ id: 1 }] }).length, 1);
  assert.equal(extractInstanceList({ data: { instances: [{ id: 1 }] } }).length, 1);
  assert.equal(extractInstanceList({ data: [{ id: 1 }] }).length, 1);
  assert.equal(extractInstanceList(null).length, 0);
});

test("instância do Flow offline entra no Booking mesmo fora do tenant wa", () => {
  // Inventário wa só tem a do Booking; API do Flow tem a dele (offline).
  const wa = [normalizeRemoteInstance({
    id: bookingRow.wa_instance_id,
    evolution_instance_name: "booking-3ae9801a-booking-8c1ac0b1-1-empresa-whats-b889",
    status: "close",
  }, "wa")];
  const flow = [normalizeRemoteInstance({
    id: "f92dab9b-0a60-4b9a-af1d-2d69f827bc9d", // id da linha no Flow, NÃO wa
    name: "Flow-whast empresa geral", status: "offline",
  }, "flow")];
  const plan = planMirror([bookingRow], [...wa, ...flow]);
  assert.equal(plan.inserts.length, 1);
  assert.equal(plan.inserts[0].friendlyName, "Flow-whast empresa geral");
  assert.equal(plan.inserts[0].status, "disconnected");
  assert.equal(plan.inserts[0].waInstanceId, null); // nunca grava id do Flow como wa
});

test("mesma instância nas duas fontes não duplica e ganha nome do Flow", () => {
  const wa = normalizeRemoteInstance({
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    evolution_instance_name: "flow-xyz-empresa-geral", status: "open",
  }, "wa");
  const flow = normalizeRemoteInstance({
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    name: "Flow-whast empresa geral", instance_name: "flow-xyz-empresa-geral", status: "offline",
  }, "flow");
  const plan = planMirror([], [wa, flow]);
  assert.equal(plan.inserts.length, 1);
  assert.equal(plan.inserts[0].friendlyName, "Flow-whast empresa geral");
  assert.equal(plan.inserts[0].waInstanceId, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  assert.equal(plan.inserts[0].status, "connected");
});

test("nome editado pelo usuário não é sobrescrito; nome técnico é", () => {
  const remote = normalizeRemoteInstance({
    name: "Nome do Flow", instance_name: bookingRow.instance_name, status: "open",
  }, "flow");
  assert.equal(planMirror([bookingRow], [remote]).updates.length, 1); // só status
  const technical = { ...bookingRow, friendly_name: bookingRow.instance_name, status: "connected" };
  const plan = planMirror([technical], [remote]);
  assert.equal(plan.updates[0].patch.friendly_name, "Nome do Flow");
});

test("órfã só apaga com as duas fontes OK e id ausente nas duas", () => {
  const base = { flowProvisioned: true, inventoryOk: true, flowOk: true,
    inventoryWaIds: new Set(), flowWaIds: new Set(), waInstanceId: "x" };
  assert.equal(shouldDeleteOrphan(base), true);
  assert.equal(shouldDeleteOrphan({ ...base, inventoryOk: false }), false);
  assert.equal(shouldDeleteOrphan({ ...base, flowOk: false }), false);
  assert.equal(shouldDeleteOrphan({ ...base, flowProvisioned: false }), false);
  assert.equal(shouldDeleteOrphan({ ...base, flowWaIds: new Set(["x"]) }), false);
});
