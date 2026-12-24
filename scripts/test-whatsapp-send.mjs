// Testes puros do envio WhatsApp/Flow (sem rede/banco): formato da chave,
// tradução de códigos do Flow, ranking direct, autoenvio e saneamento.
//   node --test scripts/test-whatsapp-send.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../supabase/functions/whatsapp-integration/index.ts", import.meta.url), "utf8");
const pure = src.split("// __PURE_WA_SEND_START__")[1].split("// __PURE_WA_SEND_END__")[0]
  .replace(/: Record<string, string>/g, "")
  .replace(/: string \| null/g, "").replace(/: any\[\]/g, "")
  .replace(/: any/g, "").replace(/: string/g, "").replace(/: boolean/g, "");
const m = await import(`data:text/javascript,${encodeURIComponent(pure +
  "\nexport { isValidFlowApiKey, flowErrorCode, flowErrorMessage, FLOW_ERROR_MESSAGES, canonicalBrPhone, isMirroredInstance, rankDirectInstances, sanitizeProviderError, shouldFallbackDirect };")}`);

test("chave Flow: só zf_live_ + 64 hex", () => {
  assert.equal(m.isValidFlowApiKey("zf_live_" + "a".repeat(64)), true);
  assert.equal(m.isValidFlowApiKey("zf_live_" + "0123456789abcdef".repeat(4)), true);
  assert.equal(m.isValidFlowApiKey("tmk_" + "a".repeat(64)), false);
  assert.equal(m.isValidFlowApiKey("zf_live_" + "a".repeat(63)), false);
  assert.equal(m.isValidFlowApiKey("zf_live_" + "g".repeat(64)), false);
  assert.equal(m.isValidFlowApiKey(""), false);
  assert.equal(m.isValidFlowApiKey(null), false);
});

test("códigos do Flow traduzem em português específico", () => {
  for (const code of ["missing_key", "not_found", "revoked", "expired", "insufficient_scope"]) {
    assert.equal(m.flowErrorCode({ code }), code);
    assert.equal(m.flowErrorCode({ error: { code } }), code);
    assert.ok(m.flowErrorMessage({ code }, 401).length > 30);
    assert.ok(!m.flowErrorMessage({ code }, 401).includes("flow_instances_http"));
  }
  assert.equal(m.flowErrorCode({ code: "insufficient_scopes" }), "insufficient_scope");
  assert.match(m.flowErrorMessage({}, 401), /revogada, expirada ou sem permissão/);
  assert.match(m.FLOW_ERROR_MESSAGES.invalid_format, /zf_live_/);
});

test("ranking direct: default, não-espelhada, mais antiga; elegíveis só auto/direct_only", () => {
  const rows = [
    { wa_instance_id: "mirror-new", is_default: false, created_at: "2026-12-23T10:00:00Z",
      channel_preference: "auto", metadata: { created_via: "flow", shared_remote: true } },
    { wa_instance_id: "booking-old", is_default: false, created_at: "2026-12-20T10:00:00Z",
      channel_preference: "auto", metadata: { created_via: "booking" } },
    { wa_instance_id: "booking-newer", is_default: false, created_at: "2026-12-22T10:00:00Z",
      channel_preference: null, metadata: {} },
    { wa_instance_id: "disabled", is_default: true, created_at: "2026-12-19T10:00:00Z",
      channel_preference: "disabled", metadata: { created_via: "booking" } },
    { wa_instance_id: "flow-only", is_default: true, created_at: "2026-12-19T10:00:00Z",
      channel_preference: "flow_only", metadata: { created_via: "booking" } },
  ];
  assert.deepEqual(m.rankDirectInstances(rows).map((r) => r.wa_instance_id),
    ["booking-old", "booking-newer", "mirror-new"]);
  const withDefault = [...rows, { wa_instance_id: "mirror-default", is_default: true,
    created_at: "2026-12-23T11:00:00Z", channel_preference: "direct_only",
    metadata: { shared_remote: true } }];
  assert.equal(m.rankDirectInstances(withDefault)[0].wa_instance_id, "mirror-default");
});

test("autoenvio: canoniza 9º dígito e DDI", () => {
  assert.equal(m.canonicalBrPhone("5511999998888"), m.canonicalBrPhone("11999998888"));
  assert.equal(m.canonicalBrPhone("5511999998888"), m.canonicalBrPhone("551199998888"));
  assert.equal(m.canonicalBrPhone("5511999998888@s.whatsapp.net"), "1199998888");
  assert.notEqual(m.canonicalBrPhone("5511999998888"), m.canonicalBrPhone("5511988887777"));
  assert.equal(m.canonicalBrPhone("123"), null);
});

test("fallback: 5xx/desconectado/autoenvio sim; 4xx comum não", () => {
  assert.equal(m.shouldFallbackDirect(500, { message: "boom" }, false), true);
  assert.equal(m.shouldFallbackDirect(0, null, false), true);
  assert.equal(m.shouldFallbackDirect(400, { message: "instance disconnected" }, false), true);
  assert.equal(m.shouldFallbackDirect(400, { message: "invalid number" }, true), true);
  assert.equal(m.shouldFallbackDirect(400, { message: "invalid number" }, false), false);
  assert.equal(m.shouldFallbackDirect(422, { message: "bad payload" }, false), false);
});

test("erro do provedor saneado, sem chave/token", () => {
  const out = m.sanitizeProviderError({ message: "falha zf_live_" + "a".repeat(64) + " Bearer abcdefghijklmnopqrstuvwxyz0123456789" });
  assert.ok(!out.includes("a".repeat(32)));
  assert.match(out, /chave oculta/);
  assert.equal(m.sanitizeProviderError({ message: "instance not connected" }), "instance not connected");
});
