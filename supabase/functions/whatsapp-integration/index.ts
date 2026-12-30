// ============================================================================
// whatsapp-integration — proxy fino do Booking → wa-service (wa.zailom.com)
// ----------------------------------------------------------------------------
// Toda comunicação com o WhatsApp acontece via `wa-service`. Esta função:
//   • Provisiona tenant + API key JIT no wa-service para cada company
//   • Guarda `wa_tenant_id` + `wa_api_key` em `whatsapp_integration`
//   • Guarda `wa_instance_id` em `whatsapp_instances`
//   • Traduz as ações usadas pela UI para chamadas REST do wa-service
//
// Ações: list-providers, save, disconnect, create-instance, delete-instance,
// get-qrcode, refresh-status, send-test, list-templates, save-template,
// delete-template, set-default-instance, set-channel-preference,
// set-instance-channel-preference, get-plan-limits, get-settings,
// set-settings, get-webhook, set-webhook, get-bot, set-bot, delete-bot,
// set-presence, logout-instance, restart-instance.
// ============================================================================
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.38.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// ─── Providers (mantidos por compat com a UI) ───────────────────────────────
const PROVIDERS = [
  { id: "evolution",       label: "API WhatsApp - 1", enabled: true  },
  { id: "wppconnect",      label: "API WhatsApp - 2", enabled: false },
  { id: "baileys",         label: "API WhatsApp - 3", enabled: false },
  { id: "whatsapp-web-js", label: "API WhatsApp - 4", enabled: false },
  { id: "gowa",            label: "API WhatsApp - 5", enabled: false },
] as const;

// ─── Env do wa-service ──────────────────────────────────────────────────────
const WA_BASE = (Deno.env.get("WA_SERVICE_BASE_URL") ?? "https://wa.zailom.com").replace(/\/$/, "");
const WA_ADMIN_TOKEN = Deno.env.get("WA_SERVICE_ADMIN_TOKEN") ?? "";
// Webhook público para o wa-service devolver eventos (via api-booking.zailom.com)
const WA_WEBHOOK_URL = Deno.env.get("WA_WEBHOOK_PUBLIC_URL")
  ?? "https://api-booking.zailom.com/wa/webhook";

const channelPreferences = new Set(["auto", "flow_only", "direct_only", "disabled"]);
const templateEvents = new Set([
  "booking_created",
  "booking_pending",
  "booking_confirmed",
  "booking_cancelled",
  "booking_completed",
  "booking_no_show",
  "booking_rescheduled",
  "booking_reallocated",
  "booking_reminder",
  "payment_confirmed",
  "payment_pending",
]);

// ─── HTTP helpers ───────────────────────────────────────────────────────────
type WaResp = { ok: boolean; status: number; body: unknown; raw: string };

async function waAdminFetch(path: string, init: RequestInit = {}): Promise<WaResp> {
  const res = await fetch(`${WA_BASE}${path}`, {
    ...init,
    headers: {
      "X-Admin-Token": WA_ADMIN_TOKEN,
      // Sem corpo, sem Content-Type: application/json com corpo vazio faz o
      // Fastify do wa-service recusar a requisição (ex.: DELETE da instância).
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
  const raw = await res.text();
  let body: unknown = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = { raw }; }
  return { ok: res.ok, status: res.status, body, raw };
}

async function waFetch(apiKey: string, path: string, init: RequestInit = {}): Promise<WaResp> {
  const method = (init.method ?? "GET").toUpperCase();
  // Fastify rejects POST/PUT/PATCH with Content-Type: application/json and empty body
  // (FST_ERR_CTP_EMPTY_JSON_BODY). Ensure body-carrying methods always send at least "{}".
  const needsBody = method !== "GET" && method !== "HEAD" && method !== "DELETE";
  const finalBody = init.body ?? (needsBody ? "{}" : undefined);
  const res = await fetch(`${WA_BASE}${path}`, {
    ...init,
    body: finalBody,
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      ...(finalBody !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
  const raw = await res.text();
  let body: unknown = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = { raw }; }
  return { ok: res.ok, status: res.status, body, raw };
}

function prefixOf(k: string) { return k ? k.substring(0, 12) : null; }

// ─── Pareamento por número (código de 8 caracteres) ────────────────────────
// O Hub (wa-service) aceita `number` no create/connect e devolve
// `pairing_code` validado + `pairing_code_error` específico. Aqui só
// repassamos o número (só dígitos, com DDI) e revalidamos o código: o campo
// `code` cru é o payload do QR ("2@..."), nunca código de pareamento nem
// imagem, e nunca é repassado como um dos dois.
function normalizePairingNumber(raw: unknown): { number: string | null; invalid: boolean } {
  if (raw === undefined || raw === null || raw === "") return { number: null, invalid: false };
  const digits = String(raw).replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return { number: null, invalid: true };
  return { number: digits, invalid: false };
}

const PAIRING_NUMBER_ERROR = {
  error: "invalid_pairing_number",
  message: "Informe o número do WhatsApp com DDI e DDD (ex.: 5511999999999) para gerar o código de conexão.",
};

type PairingCodeError = { code: string; message: string };

function extractPairing(body: any, requested: boolean): {
  pairing_code: string | null;
  pairing_code_error: PairingCodeError | null;
} {
  const candidate =
    body?.pairing_code ?? body?.pairingCode ??
    body?.qrcode?.pairing_code ?? body?.qrcode?.pairingCode ??
    body?.instance?.pairing_code ?? body?.instance?.pairingCode ??
    body?.instance?.qrcode?.pairingCode ??
    body?.data?.pairing_code ?? body?.data?.pairingCode ??
    body?.data?.qrcode?.pairing_code ?? body?.data?.qrcode?.pairingCode ?? null;
  const rawError =
    body?.pairing_code_error ?? body?.pairingCodeError ??
    body?.qrcode?.pairing_code_error ?? body?.qrcode?.pairingCodeError ??
    body?.instance?.pairing_code_error ?? body?.instance?.pairingCodeError ??
    body?.data?.pairing_code_error ?? body?.data?.pairingCodeError ??
    body?.data?.qrcode?.pairing_code_error ?? body?.data?.qrcode?.pairingCodeError ?? null;
  const upstreamError: PairingCodeError | null =
    rawError && typeof rawError === "object" && typeof rawError.code === "string"
      ? { code: rawError.code, message: String(rawError.message ?? rawError.code) }
      : null;

  if (typeof candidate === "string" && candidate.trim() !== "") {
    const normalized = candidate.replace(/[\s-]/g, "").toUpperCase();
    if (/^[A-Z0-9]{8}$/.test(normalized)) {
      return { pairing_code: normalized, pairing_code_error: null };
    }
    return {
      pairing_code: null,
      pairing_code_error: upstreamError ?? {
        code: "pairing_code_invalid_format",
        message: "O código de conexão retornado veio em formato inválido. Tente gerar de novo ou conecte pelo QR Code.",
      },
    };
  }
  if (upstreamError) return { pairing_code: null, pairing_code_error: upstreamError };
  if (requested) {
    return {
      pairing_code: null,
      pairing_code_error: {
        code: "pairing_code_not_returned",
        message: "Não foi possível gerar o código para esse número. Confira o número (com DDI e DDD), tente de novo ou conecte pelo QR Code.",
      },
    };
  }
  return { pairing_code: null, pairing_code_error: null };
}

// Só imagem de QR de verdade (data URI ou base64 longo). Payload cru do QR
// (campo `code`, "2@...") não é imagem e nunca sai daqui como qrcode.
function extractQrImage(body: any): string | null {
  const candidates = [
    body?.qr_code, body?.qrCode, body?.base64,
    body?.qrcode?.qr_code, body?.qrcode?.qrCode, body?.qrcode?.base64,
    body?.instance?.base64, body?.instance?.qrcode?.base64,
    body?.data?.qr_code, body?.data?.qrCode, body?.data?.base64,
    body?.data?.qrcode?.qr_code, body?.data?.qrcode?.qrCode, body?.data?.qrcode?.base64,
  ];
  for (const c of candidates) {
    if (typeof c !== "string") continue;
    const v = c.trim();
    if (v.startsWith("data:image/")) return v;
    if (v.length >= 100 && /^[A-Za-z0-9+/=\s]+$/.test(v)) return v;
  }
  return null;
}


// __PURE_MIRROR_START__
// Espelho Booking <-> Flow (funções puras, testadas em scripts/test-whatsapp-mirror.mjs).
// Duas fontes, só com o Flow provisionado:
//  - wa-service GET /v1/instances/all-instances (tenant do Booking: booking/<company_id>)
//  - Flow API  GET /v1/instances (flow_api_key do chatbot_integration)
// A segunda fonte é indispensável: o provisionamento Booking->Flow nunca
// enviou o wa_tenant_id do Booking nem recebeu o tenant do Flow, então uma
// instância criada no Flow pode viver em outro tenant do wa-service e nunca
// aparecer no inventário do Booking (cada painel via só a sua conexão).
const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function extractInstanceList(body: any): any[] {
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== "object") return [];
  for (const key of ["instances", "data", "results", "items"]) {
    const v = body[key];
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") {
      const nested = extractInstanceList(v);
      if (nested.length) return nested;
    }
  }
  return [];
}

function mapRemoteStatus(rawState: any): string {
  const s = String(rawState ?? "").trim().toLowerCase();
  if (["open", "connected", "online", "authenticated", "ready", "open_connection", "connection_open"].includes(s)) return "connected";
  if (["close", "closed", "disconnected", "offline", "connection_closed", "logout", "logged_out"].includes(s)) return "disconnected";
  if (["qrcode", "qr", "qr_code", "waiting_qr"].includes(s)) return "qrcode";
  if (["connecting", "pairing", "connection_pending"].includes(s)) return "connecting";
  return "unknown";
}

function normalizeRemoteInstance(raw: any, source: string): any {
  const inst = (raw && typeof raw === "object" && raw.instance && typeof raw.instance === "object")
    ? { ...raw, ...raw.instance }
    : (raw ?? {});
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = inst[k];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (typeof v === "number") return String(v);
    }
    return "";
  };
  const evolutionName = pick("evolution_instance_name", "evolutionInstanceName");
  const instanceName = evolutionName
    || pick("instance_name", "instanceName", "name", "label", "id", "instanceId", "instance_id", "uuid");
  if (!instanceName) return null;
  // Nome amigável: o "name" do Flow ("Flow-whast empresa geral"); no wa-service
  // "name" é o nome pedido na criação, só vale se diferir do nome Evolution.
  const friendlyName = pick("friendly_name", "friendlyName", "display_name", "displayName", "label")
    || (pick("name") && pick("name") !== instanceName ? pick("name") : "")
    || instanceName;
  // wa_instance_id é o UUID no wa-service. O id genérico só é esse UUID na
  // fonte wa-service; na API do Flow ele é o id da linha do Flow e gravá-lo
  // aqui faria o refresh chamar o wa-service com id errado (404 -> órfã).
  const explicitWaId = pick("wa_instance_id", "waInstanceId", "wa_id", "waId");
  const genericId = pick("id", "instanceId", "instance_id", "uuid");
  const waInstanceId = UUID_RX.test(explicitWaId) ? explicitWaId
    : (source === "wa" && UUID_RX.test(genericId) ? genericId : null);
  const status = mapRemoteStatus(
    inst.state ?? inst.status ?? inst.connectionStatus ?? inst.connection_state ?? inst.connectionState,
  );
  return { instanceName, friendlyName, waInstanceId, status, source, rawId: genericId || null };
}

function dedupeRemotes(remotes: any[]): any[] {
  const byKey = new Map();
  for (const r of remotes) {
    if (!r) continue;
    const keys = [
      r.waInstanceId ? `wa:${r.waInstanceId.toLowerCase()}` : "",
      `name:${r.instanceName.toLowerCase()}`,
    ].filter(Boolean);
    const foundKey = keys.find((k) => byKey.has(k));
    if (!foundKey) {
      byKey.set(keys[0], r);
      for (const k of keys) byKey.set(k, r);
      continue;
    }
    const prev = byKey.get(foundKey);
    // Mesma instância nas duas fontes: nome amigável do Flow, id/status do wa.
    const merged = {
      ...prev,
      friendlyName: r.source === "flow" && r.friendlyName !== r.instanceName ? r.friendlyName : prev.friendlyName,
      waInstanceId: prev.waInstanceId ?? r.waInstanceId,
      status: prev.status !== "unknown" ? prev.status : r.status,
      source: prev.source === r.source ? prev.source : "wa+flow",
    };
    for (const k of [...keys, `name:${merged.instanceName.toLowerCase()}`,
      merged.waInstanceId ? `wa:${merged.waInstanceId.toLowerCase()}` : ""]) {
      if (k) byKey.set(k, merged);
    }
  }
  return [...new Set(byKey.values())];
}

function planMirror(existing: any[], remotes: any[]) {
  const inserts = [];
  const updates = [];
  const takenFriendly = new Map(
    existing.map((row) => [String(row.friendly_name ?? "").trim().toLowerCase(), row.id]),
  );
  for (const remote of dedupeRemotes(remotes)) {
    const match = existing.find((row) =>
      (remote.waInstanceId && row.wa_instance_id === remote.waInstanceId) ||
      String(row.instance_name ?? "").toLowerCase() === remote.instanceName.toLowerCase() ||
      (remote.waInstanceId && row.instance_name === remote.waInstanceId) ||
      (remote.friendlyName !== remote.instanceName &&
        String(row.friendly_name ?? "").trim().toLowerCase() === remote.friendlyName.toLowerCase())
    );
    if (match) {
      const patch = {};
      if (remote.waInstanceId && match.wa_instance_id !== remote.waInstanceId) {
        patch.wa_instance_id = remote.waInstanceId;
      }
      if (remote.status !== "unknown" && match.status !== remote.status) patch.status = remote.status;
      // Só troca o nome exibido se ele ainda é o nome técnico espelhado;
      // nome que o usuário editou no Booking nunca é sobrescrito.
      const currentFriendly = String(match.friendly_name ?? "").trim();
      if (remote.friendlyName !== remote.instanceName &&
          (!currentFriendly || currentFriendly === match.instance_name)) {
        patch.friendly_name = remote.friendlyName;
      }
      if (Object.keys(patch).length) updates.push({ id: match.id, patch, remote });
      continue;
    }
    let friendly = remote.friendlyName;
    if (takenFriendly.has(friendly.toLowerCase())) {
      friendly = `${friendly} (Flow)`;
      let n = 2;
      while (takenFriendly.has(friendly.toLowerCase())) friendly = `${remote.friendlyName} (Flow ${n++})`;
    }
    takenFriendly.set(friendly.toLowerCase(), `new:${remote.instanceName}`);
    inserts.push({ ...remote, friendlyName: friendly });
  }
  return { inserts, updates };
}

function shouldDeleteOrphan({ flowProvisioned, inventoryOk, flowOk, inventoryWaIds, flowWaIds, waInstanceId }: any): boolean {
  // Nunca apaga com fonte indisponível: tenant divergente ou API fora do ar
  // não pode virar exclusão da conexão espelhada.
  if (!flowProvisioned || !inventoryOk || !flowOk || !waInstanceId) return false;
  return !inventoryWaIds.has(waInstanceId) && !flowWaIds.has(waInstanceId);
}
// __PURE_MIRROR_END__

// __PURE_WA_SEND_START__
// Helpers puros (testados em scripts/test-whatsapp-send.mjs): formato da
// chave da Flow API, tradução dos códigos de erro do Flow, ranking
// determinístico da instância direct, autoenvio e erro do provedor saneado.
const FLOW_API_KEY_RX = /^zf_live_[0-9a-f]{64}$/i;
function isValidFlowApiKey(key: any): boolean {
  return typeof key === "string" && FLOW_API_KEY_RX.test(key.trim());
}
const FLOW_ERROR_MESSAGES: Record<string, string> = {
  missing_key: "A chave da API do Flow não está salva no vínculo da empresa. Reprovisione a integração do Flow (ou gere uma chave nova no Flow e salve em Integração) e sincronize de novo.",
  invalid_format: "A chave da API do Flow salva está em formato antigo/inválido: a Flow API só aceita chave nova no formato zf_live_ seguido de 64 caracteres hexadecimais. Reprovisione a integração do Flow para gerar uma chave válida; enquanto isso a sincronização com o Flow fica pulada.",
  not_found: "A chave da API do Flow salva não foi encontrada no Flow (pode ser chave antiga ou de outro workspace). Reprovisione a integração do Flow ou gere uma chave nova no Flow e salve em Integração.",
  revoked: "A chave da API do Flow salva foi revogada no Flow. Gere uma chave nova no Flow (ou reprovisione a integração) e salve em Integração.",
  expired: "A chave da API do Flow salva expirou. Gere uma chave nova no Flow (ou reprovisione a integração) e salve em Integração.",
  insufficient_scope: "A chave da API do Flow salva não tem permissão (scope) para esta operação. Gere uma chave nova no Flow com os scopes workspace:read, instances:read e bots:read e salve em Integração.",
};
function flowErrorCode(body: any): string | null {
  const raw = body?.code ?? body?.error_code ?? body?.errorCode ??
    (typeof body?.error === "string" ? body.error : body?.error?.code) ??
    body?.data?.code ?? body?.data?.error_code ?? null;
  if (typeof raw !== "string") return null;
  const code = raw.trim().toLowerCase();
  const aliases: Record<string, string> = {
    api_key_missing: "missing_key", missing_api_key: "missing_key", no_api_key: "missing_key",
    api_key_not_found: "not_found", key_not_found: "not_found", invalid_api_key: "not_found",
    api_key_revoked: "revoked", key_revoked: "revoked",
    api_key_expired: "expired", key_expired: "expired",
    insufficient_scopes: "insufficient_scope", missing_scope: "insufficient_scope",
    missing_scopes: "insufficient_scope", scope_not_allowed: "insufficient_scope",
    invalid_key_format: "invalid_format", malformed_key: "invalid_format",
  };
  const normalized = aliases[code] ?? code;
  return FLOW_ERROR_MESSAGES[normalized] ? normalized : null;
}
function flowErrorMessage(body: any, status: any): string {
  const code = flowErrorCode(body);
  if (code) return FLOW_ERROR_MESSAGES[code];
  if (status === 401 || status === 403) {
    return "O Flow recusou a chave da API salva (erro " + status + "). Ela pode estar revogada, expirada ou sem permissão: reprovisione a integração do Flow ou gere uma chave nova e salve em Integração.";
  }
  return "Não foi possível falar com a API do Flow" + (status ? " (erro " + status + ")" : "") + ". Tente sincronizar de novo em instantes.";
}
// Canoniza telefone BR para comparar destino x número conectado: só DDD +
// assinante de 8 dígitos (o 9º dígito do celular é opcional na comparação).
function canonicalBrPhone(raw: any): string | null {
  let d = String(raw ?? "").split("@")[0].replace(/\D/g, "");
  if (d.startsWith("55") && (d.length === 12 || d.length === 13)) d = d.slice(2);
  if (d.length === 11 && d[2] === "9") d = d.slice(0, 2) + d.slice(3);
  return d.length === 10 ? d : null;
}
function isMirroredInstance(inst: any): boolean {
  const meta = (inst?.metadata && typeof inst.metadata === "object") ? inst.metadata : {};
  if (meta.shared_remote === true) return true;
  const via = String(meta.created_via ?? "").toLowerCase();
  return via !== "" && via !== "booking";
}
// Ranking determinístico do envio direct: só conectadas elegíveis
// (channel_preference auto/direct_only), is_default primeiro, depois
// não-espelhada (criada no Booking) antes da espelhada do Flow, depois a
// mais antiga. Sem isso, empate de is_default escolhia qualquer linha —
// inclusive espelhada nova que o wa-service recusa com 500.
function rankDirectInstances(rows: any): any[] {
  const list = Array.isArray(rows) ? rows : [];
  return list
    .filter((inst: any) => inst?.wa_instance_id &&
      ["auto", "direct_only"].includes(String(inst.channel_preference ?? "auto")))
    .slice()
    .sort((a: any, b: any) =>
      (Number(b.is_default === true) - Number(a.is_default === true)) ||
      (Number(isMirroredInstance(a)) - Number(isMirroredInstance(b))) ||
      String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")) ||
      String(a.wa_instance_id).localeCompare(String(b.wa_instance_id)));
}
function sanitizeProviderError(body: any): string | null {
  let text = "";
  if (typeof body === "string") text = body;
  else if (body && typeof body === "object") {
    const pick = body.message ?? body.error?.message ?? body.error ?? body.detail ?? body.code ?? "";
    text = typeof pick === "string" ? pick : "";
    if (!text) { try { text = JSON.stringify(body); } catch { text = ""; } }
  }
  text = String(text || "")
    .replace(/zf_live_[0-9a-f]+/gi, "[chave oculta]")
    .replace(/\btmk_[A-Za-z0-9_-]+/g, "[chave oculta]")
    .replace(/Bearer\s+\S+/gi, "Bearer [oculto]")
    .replace(/[A-Za-z0-9_-]{40,}/g, "[oculto]")
    .replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 200) : null;
}
function isDisconnectedProviderError(body: any): boolean {
  const text = (typeof body === "string" ? body : JSON.stringify(body ?? "")).toLowerCase();
  return /disconnect|offline|not.?connected|desconectad|instance.*(close|closed)|connection.*close/.test(text);
}
// Fallback (uma vez) para outra instância conectada: erro 5xx, provedor
// dizendo desconectado, ou autoenvio recusado (destino = número da própria
// instância). 4xx comum (número inválido etc.) não tenta outra.
function shouldFallbackDirect(status: any, body: any, selfSend: any): boolean {
  if (!status || status >= 500) return true;
  if (isDisconnectedProviderError(body)) return true;
  return selfSend === true;
}
// __PURE_WA_SEND_END__

// ─── Provisioning ───────────────────────────────────────────────────────────
async function ensureTenantAndKey(
  supabase: SupabaseClient,
  companyId: string,
): Promise<{ tenantId: string; apiKey: string } | { error: unknown; status: number }> {
  if (!WA_ADMIN_TOKEN) return { error: "wa_service_admin_token_missing", status: 500 };

  const { data: integ } = await supabase.from("whatsapp_integration")
    .select("wa_tenant_id, wa_api_key")
    .eq("company_id", companyId).maybeSingle();

  if (integ?.wa_tenant_id && integ?.wa_api_key) {
    return { tenantId: integ.wa_tenant_id, apiKey: integ.wa_api_key };
  }

  // 1. tenant (idempotente por (product, product_tenant_id))
  const { data: company } = await supabase.from("companies")
    .select("name").eq("id", companyId).maybeSingle();
  const tenantRes = await waAdminFetch("/v1/admin/tenants", {
    method: "POST",
    body: JSON.stringify({
      product: "booking",
      product_tenant_id: companyId,
      name: (company as { name?: string } | null)?.name ?? `company_${companyId}`,
    }),
  });
  if (!tenantRes.ok) {
    return { error: { code: "tenant_create_failed", provider: tenantRes.body }, status: tenantRes.status };
  }
  const tenantId = (tenantRes.body as { id?: string } | null)?.id;
  if (!tenantId) return { error: "tenant_id_missing", status: 500 };

  // 2. api key
  const keyRes = await waAdminFetch("/v1/admin/api-keys", {
    method: "POST",
    body: JSON.stringify({ tenant_id: tenantId, name: `booking-${companyId}` }),
  });
  if (!keyRes.ok) {
    return { error: { code: "api_key_create_failed", provider: keyRes.body }, status: keyRes.status };
  }
  const apiKey = (keyRes.body as { api_key?: string } | null)?.api_key;
  if (!apiKey) return { error: "api_key_missing_in_response", status: 500 };

  // 3. persiste
  await supabase.from("whatsapp_integration").upsert({
    company_id: companyId,
    evolution_base_url: WA_BASE, // legacy col: reaproveita
    is_active: true,
    wa_tenant_id: tenantId,
    wa_api_key: apiKey,
    wa_api_key_prefix: prefixOf(apiKey),
    last_synced_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }, { onConflict: "company_id" });

  return { tenantId, apiKey };
}

// ─── Handler ────────────────────────────────────────────────────────────────
serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    );

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "unauthorized", message: "Sessão expirada. Entre novamente para enviar." }, 401);
    const { data: { user }, error: authError } = await supabase.auth.getUser(
      authHeader.replace("Bearer ", ""),
    );
    if (authError || !user) return json({ error: "unauthorized", message: "Sessão expirada ou inválida. Entre novamente para enviar." }, 401);

    const body = await req.json().catch(() => ({}));
    const { action, company_id } = body ?? {};
    if (!action)     return json({ error: "Missing action" }, 400);
    if (!company_id) return json({ error: "Missing company_id" }, 400);

    const { data: perm } = await supabase.rpc("user_belongs_to_company", {
      _user_id: user.id, _company_id: company_id,
    });
    if (perm === false) return json({ error: "forbidden", message: "Você não tem acesso a esta empresa para enviar campanhas." }, 403);

    // ---------- LIST PROVIDERS -------------------------------------------
    if (action === "list-providers") {
      return json({ success: true, providers: PROVIDERS });
    }

    // ---------- PLAN LIMITS ----------------------------------------------
    if (action === "get-plan-limits") {
      const { data, error } = await supabase.rpc("whatsapp_get_plan_limits", { p_company: company_id });
      if (error) throw error;
      return json({ success: true, limits: data });
    }

    // ---------- CHANNEL PREFERENCE ---------------------------------------
    if (action === "set-channel-preference") {
      const { preference } = body;
      if (typeof preference !== "string" || !channelPreferences.has(preference)) {
        return json({ error: "invalid_channel_preference" }, 400);
      }
      const { error } = await supabase.from("companies")
        .update({ whatsapp_channel_preference: preference }).eq("id", company_id);
      if (error) throw error;
      return json({ success: true, preference });
    }
    if (action === "set-instance-channel-preference") {
      const { instance_id, preference } = body;
      if (!instance_id) return json({ error: "Missing instance_id" }, 400);
      if (typeof preference !== "string" || !channelPreferences.has(preference)) {
        return json({ error: "invalid_channel_preference" }, 400);
      }
      const { error } = await supabase.from("whatsapp_instances")
        .update({ channel_preference: preference, updated_at: new Date().toISOString() })
        .eq("id", instance_id).eq("company_id", company_id);
      if (error) throw error;
      return json({ success: true, preference });
    }

    // ---------- SAVE (provisiona tenant + key) ---------------------------
    if (action === "save" || action === "setup-integration") {
      const r = await ensureTenantAndKey(supabase, company_id);
      if ("error" in r) return json({ error: r.error }, r.status);
      return json({ success: true, tenant_id: r.tenantId, key_prefix: prefixOf(r.apiKey) });
    }

    // ---------- Loader que garante credencial pronta ---------------------
    async function ensure(): Promise<
      | { tenantId: string; apiKey: string }
      | { errorResp: Response }
    > {
      const r = await ensureTenantAndKey(supabase, company_id);
      if ("error" in r) return { errorResp: json({ error: r.error }, r.status) };
      return r;
    }

    // ---------- DISCONNECT global ----------------------------------------
    if (action === "disconnect") {
      const { data: rows } = await supabase.from("whatsapp_instances")
        .select("wa_instance_id").eq("company_id", company_id);
      const cur = await ensureTenantAndKey(supabase, company_id);
      if (!("error" in cur)) {
        for (const row of (rows ?? []) as { wa_instance_id: string | null }[]) {
          if (!row.wa_instance_id) continue;
          for (const p of [
            `/v1/instances/${row.wa_instance_id}`,
            `/v1/instances/${row.wa_instance_id}/delete`,
          ]) {
            const res = await waFetch(cur.apiKey, p, { method: "DELETE" });
            console.log(`[disconnect] ${p} -> ${res.status}`);
            if (res.ok || res.status === 404) break;
          }
        }
      }
      await supabase.from("whatsapp_instances").delete().eq("company_id", company_id);
      await supabase.from("whatsapp_integration")
        .update({
          is_active: false,
          wa_api_key: null,
          wa_api_key_prefix: null,
          wa_tenant_id: null,
          evolution_global_api_key: null,
          api_key_prefix: null,
          updated_at: new Date().toISOString(),
        }).eq("company_id", company_id);
      return json({ success: true });
    }

    async function guardConnectionLimit() {
      const { data } = await supabase.rpc("whatsapp_get_plan_limits", { p_company: company_id });
      const limits = data as {
        connections_allowed?: boolean; max_connections?: number | null;
        current_connections?: number; plan_tier?: string;
      } | null;
      if (limits && limits.connections_allowed === false) {
        return {
          blocked: true as const,
          payload: {
            error: "connection_limit_reached",
            message: `Limite de conexões WhatsApp do plano ${limits.plan_tier} atingido (${limits.current_connections}/${limits.max_connections}).`,
            limits,
          },
        };
      }
      return { blocked: false as const };
    }

    // Loader para ações por-instância
    async function loadInstance(instance_id: unknown) {
      if (!instance_id || typeof instance_id !== "string") {
        return { error: json({ error: "Missing instance_id" }, 400) } as const;
      }
      const { data: inst } = await supabase.from("whatsapp_instances")
        .select("id, wa_instance_id, instance_name, connected_number, status")
        .eq("id", instance_id).eq("company_id", company_id).maybeSingle();
      if (!inst || !inst.wa_instance_id) {
        return { error: json({ error: "instance_not_paired" }, 404) } as const;
      }
      const cred = await ensure();
      if ("errorResp" in cred) return { error: cred.errorResp } as const;
      return { inst, apiKey: cred.apiKey } as const;
    }

    // ---------- EVOLUTION BOT (configuração compartilhada no wa-service) ----
    if (action === "get-bot" || action === "set-bot" || action === "delete-bot") {
      const r = await loadInstance(body.instance_id);
      if ("error" in r) return r.error;
      const path = `/v1/instances/${encodeURIComponent(r.inst.wa_instance_id)}/bot`;

      if (action === "get-bot") {
        const result = await waFetch(r.apiKey, path);
        // A 404 means this instance has no Evolution Bot configuration yet.
        if (result.status === 404) return json({ success: true, bot: null });
        if (!result.ok) return json({ error: "get_bot_failed", provider_response: result.body }, result.status);
        const raw = result.body as any;
        return json({ success: true, bot: raw?.evolutionBot ?? raw?.bot ?? raw });
      }

      if (action === "set-bot") {
        const botSettings = body.bot_settings;
        if (!botSettings || typeof botSettings !== "object" || Array.isArray(botSettings)) {
          return json({ error: "Missing bot_settings" }, 400);
        }
        const result = await waFetch(r.apiKey, path, { method: "POST", body: JSON.stringify(botSettings) });
        if (!result.ok) return json({ error: "set_bot_failed", provider_response: result.body }, result.status);
        return json({ success: true, bot: (result.body as any)?.evolutionBot ?? (result.body as any)?.bot ?? result.body });
      }

      const result = await waFetch(r.apiKey, path, { method: "DELETE" });
      if (!result.ok) return json({ error: "delete_bot_failed", provider_response: result.body }, result.status);
      return json({ success: true });
    }

    // ---------- CREATE instance ------------------------------------------
    if (action === "create-instance") {
      const providerId = String(body.provider ?? "evolution");
      const providerConf = PROVIDERS.find((p) => p.id === providerId);
      if (!providerConf) return json({ error: "invalid_provider" }, 400);
      if (!providerConf.enabled) return json({ error: "provider_unavailable" }, 400);

      const friendlyName = String(body.friendly_name ?? "").trim();
      if (!friendlyName) return json({ error: "Missing friendly_name" }, 400);

      const pairing = normalizePairingNumber(body.number);
      if (pairing.invalid) return json(PAIRING_NUMBER_ERROR, 400);

      const guard = await guardConnectionLimit();
      if (guard.blocked) return json(guard.payload, 402);

      const cred = await ensure();
      if ("errorResp" in cred) return cred.errorResp;

      // Reserva linha local para pegar display_index
      const placeholder = `pending-${crypto.randomUUID()}`;
      const { data: reserved, error: reserveErr } = await supabase.from("whatsapp_instances").insert({
        company_id,
        provider: providerId,
        instance_name: placeholder,
        friendly_name: friendlyName,
        channel_preference: channelPreferences.has(String(body.channel_preference))
          ? String(body.channel_preference) : "auto",
        status: "connecting",
        is_default: !!body.set_default,
      }).select("id, display_index").single();
      if (reserveErr) {
        if (String(reserveErr.message).includes("uq_whatsapp_instances_friendly_name")) {
          return json({ error: "friendly_name_taken" }, 409);
        }
        throw reserveErr;
      }

      const waRes = await waFetch(cred.apiKey, "/v1/instances/create", {
        method: "POST",
        body: JSON.stringify({
          name: `booking-${company_id.slice(0, 8)}-${reserved.display_index}-${friendlyName.slice(0, 20)}`
            .toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").slice(0, 60),
          ...(pairing.number ? { number: pairing.number } : {}),
          webhook_url: WA_WEBHOOK_URL,
          webhook_events: ["MESSAGES_UPSERT", "CONNECTION_UPDATE", "QRCODE_UPDATED"],
        }),
      });
      if (!waRes.ok) {
        await supabase.from("whatsapp_instances").delete().eq("id", reserved.id);
        return json({ error: "wa_service_error", provider_response: waRes.body }, waRes.status);
      }

      const rb = waRes.body as { id?: string; qr_code?: string; status?: string } | null;
      const { data: updated, error: updErr } = await supabase.from("whatsapp_instances").update({
        wa_instance_id: rb?.id ?? null,
        instance_name: rb?.id ?? placeholder,
        status: "qrcode",
        metadata: { created_via: "booking", provider: providerId, wa_service_response: waRes.body },
        last_synced_at: new Date().toISOString(),
      }).eq("id", reserved.id)
        .select("id, wa_instance_id, instance_name, friendly_name, provider, display_index, status, is_default")
        .single();
      if (updErr) throw updErr;

      const pairingResult = extractPairing(waRes.body, Boolean(pairing.number));
      return json({
        success: true,
        instance: updated,
        instance_id: updated.id,
        qrcode: extractQrImage(waRes.body),
        pairing_code: pairingResult.pairing_code,
        pairing_code_error: pairingResult.pairing_code_error,
      });
    }

    // ---------- DELETE instance ------------------------------------------
    if (action === "delete-instance") {
      const r = await loadInstance(body.instance_id);
      const remote: { attempts: Array<{ path: string; method: string; status: number; ok: boolean; body?: unknown }>; warning?: string } = { attempts: [] };
      if (!("error" in r) && r.inst.wa_instance_id) {
        const waId = encodeURIComponent(r.inst.wa_instance_id);
        const localStatus = String((r.inst as any).status ?? "").trim().toLowerCase();
        const localOffline = ["disconnected", "qrcode", "connecting", "pairing", "close", "closed", "offline"].includes(localStatus);
        const statusRes = await waFetch(r.apiKey, `/v1/instances/${waId}/refresh-status`, { method: "POST" });
        // 404 = já removida no serviço compartilhado. Outro erro de status não
        // trava a exclusão de quem já está desconectada aqui: tenta excluir
        // mesmo assim e, se o serviço não confirmar, remove local com aviso.
        let confirmedOffline = localOffline;
        if (statusRes.status !== 404 && statusRes.ok) {
          const stateBody = statusRes.body as Record<string, unknown> | null;
          const stateInstance = stateBody?.instance as Record<string, unknown> | undefined;
          const rawState = String(
            stateInstance?.state ?? stateInstance?.connectionStatus ?? stateInstance?.status ??
            stateBody?.state ?? stateBody?.connectionStatus ?? stateBody?.status ?? "",
          ).trim().toLowerCase();
          const online = ["open", "connected", "online", "authenticated", "ready"].includes(rawState);
          const offline = ["close", "closed", "disconnected", "offline", "qrcode", "qr", "connecting", "pairing"].includes(rawState);
          if (online) {
            return json({ error: "instance_online_disconnect_before_delete",
              message: "Esta conexão está conectada ao WhatsApp. Desconecte antes de excluir." }, 409);
          }
          if (offline) confirmedOffline = true;
          else if (!localOffline) {
            return json({ error: "instance_state_unknown_delete_blocked", state: rawState || null,
              message: "Não foi possível confirmar se esta conexão está desconectada. Sincronize e tente excluir de novo." }, 409);
          }
        } else if (statusRes.status !== 404 && !statusRes.ok && !localOffline) {
          return json({ error: "instance_status_unavailable", provider_response: statusRes.body,
            message: "Não foi possível confirmar o estado desta conexão no serviço do WhatsApp. Sincronize e tente excluir de novo." }, 502);
        }

        if (statusRes.status !== 404) {
          // DELETE canônico, legado /delete e POST /delete (rotas do wa-service).
          const attempts: Array<{ path: string; method: string }> = [
            { path: `/v1/instances/${waId}`, method: "DELETE" },
            { path: `/v1/instances/${waId}/delete`, method: "DELETE" },
            { path: `/v1/instances/${waId}/delete`, method: "POST" },
          ];
          let deletedUpstream = false;
          for (const a of attempts) {
            const res = await waFetch(r.apiKey, a.path, { method: a.method });
            remote.attempts.push({ path: a.path, method: a.method, status: res.status, ok: res.ok, body: res.ok ? undefined : res.body });
            console.log(`[delete-instance] ${a.method} ${a.path} -> ${res.status}`, res.ok ? "ok" : JSON.stringify(res.body));
            if (res.ok || res.status === 404) { deletedUpstream = true; break; }
          }
          if (!deletedUpstream && !confirmedOffline) {
            return json({ error: "wa_service_delete_failed", remote,
              message: "O serviço do WhatsApp não confirmou a exclusão desta conexão. Sincronize e tente de novo." }, 502);
          }
          if (!deletedUpstream) {
            // Desconectada confirmada: não fica refém do serviço. Remove do
            // Booking e avisa que o serviço não confirmou a remoção dele.
            remote.warning = "Conexão excluída do Booking. O serviço do WhatsApp não confirmou a remoção da instância desconectada; se ela voltar ao sincronizar, exclua de novo.";
            console.warn("[delete-instance] upstream não confirmou; removendo local (desconectada)", JSON.stringify(remote.attempts));
          }
        }
      }
      const { error: delErr } = await supabase.from("whatsapp_instances")
        .delete().eq("id", body.instance_id).eq("company_id", company_id);
      if (delErr) return json({ error: "db_delete_failed", details: delErr.message, remote,
        message: "Não foi possível excluir esta conexão agora. Tente de novo em instantes." }, 500);
      return json({ success: true, remote, ...(remote.warning ? { warning: remote.warning } : {}) });
    }

    // ---------- GET QRCODE / CONNECT (QR ou código por número) ------------
    if (action === "get-qrcode" || action === "connect") {
      const pairing = normalizePairingNumber(body.number);
      if (pairing.invalid) return json(PAIRING_NUMBER_ERROR, 400);
      const r = await loadInstance(body.instance_id);
      if ("error" in r) return r.error;
      const waId = encodeURIComponent(r.inst.wa_instance_id);
      const connect = () => waFetch(r.apiKey, `/v1/instances/${waId}/connect`, {
        method: "POST",
        body: JSON.stringify(pairing.number ? { number: pairing.number } : {}),
      });
      let res = await connect();
      if (!res.ok) return json({ error: "wa_service_error", provider_response: res.body }, res.status);

      // Código de pareamento só nasce num socket novo, com o número já no
      // primeiro connect (é assim que o Flow conecta: escolhe o método antes
      // de qualquer connect, e na criação o número vai junto). Instância
      // existente que já entrou em modo QR (connect sem número, ex.: abrir o
      // modal) responde ao connect com número só com QR, sem pairing_code —
      // foi o erro "WhatsApp não devolveu código" na instância espelhada do
      // Flow, enquanto a instância nova do Flow conectou. Recuperação sem
      // apagar a instância: confirmar que NÃO está conectada, reiniciar o
      // socket e repetir o connect já com o número; se ainda não vier,
      // logout (limpa a sessão morta) e connect com número de novo.
      if (pairing.number && !extractPairing(res.body, true).pairing_code) {
        const statusRes = await waFetch(r.apiKey, `/v1/instances/${waId}/refresh-status`, { method: "POST" });
        const sb = statusRes.body as Record<string, any> | null;
        const rawState = String(
          sb?.instance?.state ?? sb?.instance?.connectionStatus ?? sb?.instance?.status ??
          sb?.state ?? sb?.connectionStatus ?? sb?.status ?? "",
        ).trim().toLowerCase();
        const online = ["open", "connected", "online", "authenticated", "ready"].includes(rawState);
        if (online) {
          return json({
            error: "instance_already_connected",
            message: "Esta conexão já está conectada ao WhatsApp. Desconecte antes de gerar um novo código.",
          }, 409);
        }
        // Só mexe no socket com o estado confirmado como não-conectado;
        // falha ao consultar o estado não vira restart/logout às cegas.
        if (statusRes.ok && rawState) {
          for (const step of ["restart", "logout"] as const) {
            const stepRes = await waFetch(r.apiKey, `/v1/instances/${waId}/${step}`, { method: "POST" });
            console.warn(`[get-qrcode] pairing sem código; ${step} -> ${stepRes.status}`);
            if (!stepRes.ok && stepRes.status !== 404) continue;
            await new Promise((resolve) => setTimeout(resolve, 1200));
            const retry = await connect();
            if (retry.ok) {
              res = retry;
              if (extractPairing(res.body, true).pairing_code) break;
            } else {
              console.warn(`[get-qrcode] connect após ${step} -> ${retry.status}`);
            }
          }
        } else {
          console.warn(`[get-qrcode] pairing sem código e estado não confirmado (${statusRes.status}/${rawState || "vazio"}); sem restart`);
        }
      }

      const pairingResult = extractPairing(res.body, Boolean(pairing.number));
      const qrImage = extractQrImage(res.body);
      return json({
        success: true,
        qrcode: qrImage ? { qr_code: qrImage } : null,
        qr_code: qrImage,
        pairing_code: pairingResult.pairing_code,
        pairing_code_error: pairingResult.pairing_code_error,
      });
    }

    // ---------- REFRESH STATUS -------------------------------------------
    if (action === "refresh-status") {
      const cred = await ensure();
      if ("errorResp" in cred) return cred.errorResp;

      // Reconcilia Booking <-> Flow. Regra (Luis, 2026-12-23): só sincroniza
      // se o Flow estiver provisionado para esta empresa
      // (chatbot_integration.talkmap_provisioned). Empresa só com Booking,
      // sem chatbot, funciona sozinha e nada é espelhado/apagado. Com Flow
      // provisionado, sincroniza mesmo offline/desconectada.
      // Fontes (ver helpers puros no topo): inventário do wa-service E API
      // do Flow — o tenant do wa-service pode divergir entre os painéis.
      const { data: flowLink } = await supabase.from("chatbot_integration")
        .select("talkmap_provisioned, flow_api_key, flow_api_base_url")
        .eq("company_id", company_id).maybeSingle();
      const flowProvisioned = flowLink?.talkmap_provisioned === true;

      const syncErrors: string[] = [];
      let mirrored = 0;
      let inventoryOk = false;
      let inventoryStatus = 0;
      let flowOk = false;
      let flowStatus = 0;
      let flowSkipped = !flowProvisioned;
      let flowError: { code: string; message: string } | null = null;
      const inventoryWaIds = new Set<string>();
      const flowWaIds = new Set<string>();
      let inventoryCount = 0;
      let flowCount = 0;

      if (flowProvisioned) {
        const flowBase = String(flowLink?.flow_api_base_url || "https://api-flowbuilder.zailom.com/functions/v1/flow-api").replace(/\/$/, "");
        const flowKey = String(flowLink?.flow_api_key || "").trim();
        // Pré-checagem de formato: chave legada/inválida nem chama a Flow
        // API (era 401 cru no toast). Mensagem específica em português.
        const flowKeyProblem = !flowKey ? "missing_key"
          : !isValidFlowApiKey(flowKey) ? "invalid_format" : null;
        if (flowKeyProblem) {
          flowSkipped = true;
          flowError = { code: flowKeyProblem, message: FLOW_ERROR_MESSAGES[flowKeyProblem] };
          syncErrors.push(flowError.message);
          console.warn("[refresh-status] Flow sync pulado:", flowKeyProblem);
        }
        const [inventory, flowList] = await Promise.all([
          waFetch(cred.apiKey, "/v1/instances/all-instances").catch((e) => {
            syncErrors.push(`wa_inventory:${(e as Error).message}`);
            return { ok: false, status: 0, body: null, raw: "" };
          }),
          flowKey && !flowKeyProblem
            ? fetch(`${flowBase}/v1/instances`, {
                headers: {
                  "Authorization": `Bearer ${flowKey}`,
                  "x-flow-api-key": flowKey,
                  "Content-Type": "application/json",
                },
              }).then(async (res) => {
                const raw = await res.text();
                let body: unknown = null;
                try { body = raw ? JSON.parse(raw) : null; } catch { body = { raw }; }
                return { ok: res.ok, status: res.status, body };
              }).catch((e) => {
                console.warn("[refresh-status] Flow instances unreachable:", (e as Error).message);
                return { ok: false, status: 0, body: null };
              })
            : Promise.resolve(null),
        ]);

        inventoryOk = inventory.ok;
        inventoryStatus = inventory.status;
        if (!inventory.ok) {
          syncErrors.push(`wa_inventory_http_${inventory.status}`);
          console.warn("[refresh-status] wa inventory unavailable:", inventory.status, inventory.body);
        }
        if (flowList === null) {
          flowSkipped = true;
          if (!flowError) {
            flowError = { code: "missing_key", message: FLOW_ERROR_MESSAGES.missing_key };
            syncErrors.push(flowError.message);
          }
        } else {
          flowOk = flowList.ok;
          flowStatus = flowList.status;
          if (!flowList.ok) {
            // Traduz missing_key/not_found/revoked/expired/
            // insufficient_scope (e 401/403 genérico) em português
            // específico; nunca flow_instances_http_401 cru na tela.
            const code = flowErrorCode(flowList.body) ??
              (flowList.status === 401 || flowList.status === 403 ? "unauthorized" : "flow_unavailable");
            flowError = { code, message: flowErrorMessage(flowList.body, flowList.status) };
            syncErrors.push(flowError.message);
            console.warn("[refresh-status] Flow instances unavailable:", flowList.status,
              code, sanitizeProviderError(flowList.body));
          }
        }

        const waRemotes = inventoryOk
          ? extractInstanceList(inventory.body).map((raw: any) => normalizeRemoteInstance(raw, "wa")).filter(Boolean)
          : [];
        const flowRemotes = flowOk
          ? extractInstanceList((flowList as any)?.body).map((raw: any) => normalizeRemoteInstance(raw, "flow")).filter(Boolean)
          : [];
        inventoryCount = waRemotes.length;
        flowCount = flowRemotes.length;
        for (const r of waRemotes) if (r.waInstanceId) inventoryWaIds.add(r.waInstanceId);
        for (const r of flowRemotes) if (r.waInstanceId) flowWaIds.add(r.waInstanceId);

        const { data: existingRows, error: existingErr } = await supabase.from("whatsapp_instances")
          .select("id, wa_instance_id, instance_name, friendly_name, status")
          .eq("company_id", company_id);
        if (existingErr) throw existingErr;
        const existing = (existingRows ?? []) as Array<{
          id: string; wa_instance_id: string | null; instance_name: string;
          friendly_name: string | null; status: string;
        }>;

        const plan = planMirror(existing, [...waRemotes, ...flowRemotes]);
        for (const remote of plan.inserts) {
          const { error: insertError } = await supabase.from("whatsapp_instances").insert({
            company_id,
            provider: "evolution",
            instance_name: remote.instanceName,
            friendly_name: remote.friendlyName,
            wa_instance_id: remote.waInstanceId,
            status: remote.status,
            metadata: { created_via: remote.source === "wa" ? "flow" : remote.source, shared_remote: true },
            last_synced_at: new Date().toISOString(),
          });
          if (insertError) {
            // Não engole: o painel mostra o erro em vez de "Sincronizadas 1".
            syncErrors.push(`mirror_insert:${remote.instanceName}:${insertError.message}`);
            console.warn("[refresh-status] could not mirror instance:", remote.instanceName, insertError.message);
          } else {
            mirrored++;
          }
        }
        for (const upd of plan.updates) {
          const { error: updateError } = await supabase.from("whatsapp_instances")
            .update({ ...upd.patch, last_synced_at: new Date().toISOString() })
            .eq("id", upd.id).eq("company_id", company_id);
          if (updateError) syncErrors.push(`mirror_update:${upd.id}:${updateError.message}`);
        }
      }

      const q = supabase.from("whatsapp_instances")
        .select("id, wa_instance_id").eq("company_id", company_id);
      const { data: rows } = body.instance_id ? await q.eq("id", body.instance_id) : await q;

      let updated = mirrored;
      for (const r of (rows ?? []) as { id: string; wa_instance_id: string | null }[]) {
        if (!r.wa_instance_id) continue;
        const res = await waFetch(cred.apiKey, `/v1/instances/${r.wa_instance_id}/refresh-status`, { method: "POST" });
        if (res.status === 404) {
          // Só apaga órfã com as duas fontes OK e o id ausente nas duas.
          if (shouldDeleteOrphan({
            flowProvisioned, inventoryOk, flowOk, inventoryWaIds, flowWaIds,
            waInstanceId: r.wa_instance_id,
          })) {
            const { error: orphanErr } = await supabase.from("whatsapp_instances")
              .delete().eq("id", r.id).eq("company_id", company_id);
            if (!orphanErr) updated++;
            else console.error("[refresh-status] failed to remove orphan instance:", orphanErr.message);
          }
          continue;
        }
        if (!res.ok) continue;
        const b = res.body as Record<string, unknown> | null;
        const rawState =
          ((b?.instance as Record<string, unknown> | undefined)?.state as string | undefined) ??
          ((b?.instance as Record<string, unknown> | undefined)?.connectionStatus as string | undefined) ??
          ((b?.instance as Record<string, unknown> | undefined)?.status as string | undefined) ??
          (b?.state as string | undefined) ??
          (b?.connectionStatus as string | undefined) ??
          (b?.status as string | undefined) ??
          "unknown";
        const mapped = mapRemoteStatus(rawState);

        // Deep-scan any string field that looks like a phone / jid.
        const phoneKeyRx = /(number|phone|owner|jid|wid|msisdn|remotejid|user|me|wuid)/i;
        const digitsOnly = (v: unknown) => {
          if (v == null) return null;
          const raw = String(v).trim();
          const jid = raw.match(/^([0-9]{10,15})(?::[0-9]+)?@s\.whatsapp\.net$/i);
          if (jid) return jid[1];
          const d = raw.split("@")[0].split(":")[0].replace(/\D/g, "");
          return d.length >= 10 && d.length <= 15 ? d : null;
        };
        const findPhone = (val: unknown, keyHint = ""): string | null => {
          if (val == null) return null;
          if (typeof val === "string" || typeof val === "number") {
            const raw = String(val).trim();
            if (/@s\.whatsapp\.net$/i.test(raw)) return digitsOnly(raw);
            if (phoneKeyRx.test(keyHint)) return digitsOnly(raw);
            return null;
          }
          if (Array.isArray(val)) {
            for (const item of val) { const f = findPhone(item, keyHint); if (f) return f; }
            return null;
          }
          if (typeof val === "object") {
            const record = val as Record<string, unknown>;
            for (const key of ["me", "user", "owner", "wid", "jid", "wuid", "phone", "number"]) {
              if (key in record) {
                const found = findPhone(record[key], key);
                if (found) return found;
              }
            }
            for (const [k, v] of Object.entries(record)) {
              const f = findPhone(v, k);
              if (f) return f;
            }
          }
          return null;
        };
        const num = findPhone(b);

        const patch: Record<string, unknown> = {
          status: mapped,
          last_synced_at: new Date().toISOString(),
        };
        if (num) patch.connected_number = num;
        if (mapped === "disconnected") patch.connected_number = null;
        await supabase.from("whatsapp_instances").update(patch).eq("id", r.id);
        updated++;
      }

      const { count: total } = await supabase.from("whatsapp_instances")
        .select("id", { count: "exact", head: true }).eq("company_id", company_id);
      return json({
        success: true,
        updated,
        mirrored,
        total: total ?? (rows ?? []).length,
        flow_provisioned: flowProvisioned,
        inventory: { ok: inventoryOk, status: inventoryStatus, count: inventoryCount },
        flow: { ok: flowOk, status: flowStatus, count: flowCount, skipped: flowSkipped,
          error: flowError },
        errors: syncErrors,
      });
    }

    // ---------- SEND TEST ------------------------------------------------
    if (action === "send-test") {
      const r = await loadInstance(body.instance_id);
      if ("error" in r) return r.error;
      const to = String(body.to ?? "").replace(/\D/g, "");
      if (!to) return json({ error: "Missing to" }, 400);
      const { data: reservedTest, error: reserveTestErr } = await supabase.rpc("whatsapp_reserve_message", { p_company: company_id, p_kind: "chatbot" });
      const testAllowed = reservedTest === true || reservedTest?.allowed === true;
      if (!testAllowed) {
        if (reserveTestErr) console.error("[send-test] reserve falhou", reserveTestErr.code, reserveTestErr.message);
        return json({ error: reserveTestErr ? "reserve_failed" : "message_limit_reached", message: reserveTestErr ? "Não foi possível conferir o limite de mensagens agora. Tente de novo em instantes." : "Limite de mensagens do plano atingido ou assinatura suspensa." }, reserveTestErr ? 502 : 403);
      }
      const res = await waFetch(r.apiKey,
        `/v1/instances/${r.inst.wa_instance_id}/message/sendText`, {
          method: "POST",
          body: JSON.stringify({
            number: to,
            text: body.message || "Teste de conexão WhatsApp — Zailom Booking ✅",
          }),
        });
      const selfSend = !!canonicalBrPhone(to) &&
        canonicalBrPhone((r.inst as any).connected_number) === canonicalBrPhone(to);
      if (!res.ok) {
        await supabase.rpc("whatsapp_release_message", { p_company: company_id });
        const providerError = sanitizeProviderError(res.body);
        console.warn("[send-test] recusado", res.status, providerError, selfSend ? "(autoenvio)" : "");
        return json({ error: "send_failed", provider_response: res.body, provider_error: providerError,
          self_send: selfSend,
          message: `O envio de teste foi recusado (erro ${res.status})${providerError ? `: ${providerError}` : ""}.` +
            (selfSend ? " O número de destino é o próprio número conectado (autoenvio), que o WhatsApp costuma recusar; teste com outro número." : "") },
          res.status);
      }
      return json({ success: true, provider_response: res.body, self_send: selfSend,
        ...(selfSend ? { message: "Teste enviado para o próprio número conectado (autoenvio)." } : {}) });
    }

    // ---------- BROADCAST (Disparos em massa) --------------------------------
    if (action === "broadcast") {
      let message = String(body.message ?? "").trim();
      let recipients: string[] = Array.isArray(body.recipients) ? body.recipients : [];
      let campaignId: string | null = null;
      let skippedCampaign = 0;
      let sentPhones = new Set<string>();
      // Ordem das travas: primeiro instância da empresa conectada, depois
      // assinatura suspensa, só então a campanha. Sem isso, empresa sem
      // WhatsApp conectado/suspensa recebia "campanha não encontrada" e o
      // motivo real do bloqueio ficava escondido.
      // Sincroniza o estado remoto antes de resolver a rota. Isso evita que
      // uma conexão já autenticada no WhatsApp permaneça localmente como
      // "connecting" e seja descartada pelo disparo.
      const cred = await ensure();
      if ("errorResp" in cred) {
        // Mesmo sem credencial do wa-service, o motivo mostrado é o real:
        // sem instância conectada ou assinatura suspensa vêm antes de
        // qualquer conferência de campanha.
        const { data: localConnected } = await supabase.from("whatsapp_instances")
          .select("id").eq("company_id", company_id).eq("status", "connected").limit(1);
        if (!localConnected?.length) {
          return json({ error: "no_connected_instance", message: "Nenhum WhatsApp da empresa está conectado, então a campanha não foi enviada. Conecte um número em Integrações > WhatsApp e tente de novo." }, 409);
        }
        const { data: companyRow } = await supabase.from("companies")
          .select("status").eq("id", company_id).maybeSingle();
        if (["suspended", "blocked", "paused", "cancelled", "canceled"].includes(String(companyRow?.status))) {
          return json({ error: "subscription_suspended", message: "Envios pausados: a assinatura da empresa está suspensa. Regularize o pagamento em Gerenciar Plano para voltar a enviar campanhas." }, 403);
        }
        return cred.errorResp;
      }
      const { data: statusRows } = await supabase.from("whatsapp_instances")
        .select("id, wa_instance_id")
        .eq("company_id", company_id);
      for (const row of (statusRows ?? []) as { id: string; wa_instance_id: string | null }[]) {
        if (!row.wa_instance_id) continue;
        try {
          const sync = await waFetch(
            cred.apiKey,
            `/v1/instances/${row.wa_instance_id}/refresh-status`,
            { method: "POST" },
          );
          if (!sync.ok) continue;
          const sb = sync.body as Record<string, unknown> | null;
          const raw = String(
            sb?.status ??
            sb?.state ??
            sb?.connectionStatus ??
            ((sb?.instance as Record<string, unknown> | undefined)?.status ?? "") ??
            ((sb?.instance as Record<string, unknown> | undefined)?.state ?? "") ??
            "",
          ).trim().toLowerCase();
          const status =
            ["open", "connected", "online"].includes(raw) ? "connected" :
            ["close", "closed", "disconnected", "offline"].includes(raw) ? "disconnected" :
            ["connecting", "pairing"].includes(raw) ? "connecting" :
            ["qrcode", "qr", "qr_code"].includes(raw) ? "qrcode" :
            null;
          if (status) {
            await supabase.from("whatsapp_instances")
              .update({
                status,
                last_synced_at: new Date().toISOString(),
              })
              .eq("id", row.id);
          }
        } catch {
          // O disparo continua; a consulta abaixo usa o último estado conhecido.
        }
      }

      // Campanha só sai pela instância da própria empresa, conectada.
      // Sem instância conectada não envia (nem cai para outro canal).
      const { data: connectedRows } = await supabase.from("whatsapp_instances")
        .select("id").eq("company_id", company_id).eq("status", "connected").limit(1);
      if (!connectedRows?.length) {
        return json({ error: "no_connected_instance", message: "Nenhum WhatsApp da empresa está conectado, então a campanha não foi enviada. Conecte um número em Integrações > WhatsApp e tente de novo." }, 409);
      }
      const { data: billingStatus, error: billingErr } = await supabase.rpc("company_billing_status", { _company_id: company_id });
      let suspended = ["suspended", "blocked", "paused", "cancelled", "canceled"].includes(String(billingStatus));
      if (billingErr) {
        // RPC falhando não pode liberar envio de empresa suspensa nem
        // esconder o motivo atrás da consulta da campanha: cai para o
        // status gravado da empresa.
        console.error("[broadcast] company_billing_status falhou", billingErr.code, billingErr.message);
        const { data: companyRow } = await supabase.from("companies")
          .select("status").eq("id", company_id).maybeSingle();
        suspended = ["suspended", "blocked", "paused", "cancelled", "canceled"].includes(String(companyRow?.status));
      }
      if (suspended) {
        return json({ error: "subscription_suspended", message: "Envios pausados: a assinatura da empresa está suspensa. Regularize o pagamento em Gerenciar Plano para voltar a enviar campanhas." }, 403);
      }
      if (body.campaign_id) {
        campaignId = String(body.campaign_id).trim();
        if (!UUID_RX.test(campaignId)) {
          return json({ error: "campaign_not_found", message: "Campanha não encontrada nesta empresa. Atualize a página e escolha a campanha de novo." }, 404);
        }
        // select("*") + maybeSingle: lista de colunas divergente no banco
        // vivo (ou .single() sem linha) virava campaign_lookup_failed mesmo
        // com a campanha existindo, aprovada e com WhatsApp selecionado.
        let { data: camp, error: campErr } = await supabase.from("marketing_campaigns")
          .select("*")
          .eq("id", campaignId).eq("company_id", company_id).maybeSingle();
        if (campErr) {
          console.error("[broadcast] consulta da campanha falhou", campErr.code, campErr.message, campErr.details, campErr.hint);
          const retry = await supabase.from("marketing_campaigns")
            .select("id,company_id,status,name,description")
            .eq("id", campaignId).eq("company_id", company_id).maybeSingle();
          camp = retry.data;
          campErr = retry.error;
          if (campErr) {
            console.error("[broadcast] reconsulta da campanha falhou", campErr.code, campErr.message, campErr.details, campErr.hint);
            return json({ error: "campaign_lookup_failed", message: `Não foi possível conferir a campanha agora (${campErr.message}). Tente enviar de novo em instantes.` }, 502);
          }
        }
        if (!camp) return json({ error: "campaign_not_found", message: "Campanha não encontrada nesta empresa. Atualize a página e escolha a campanha de novo." }, 404);
        const reusableBirthday = body.audience === "birthday_month" && ["completed", "ended"].includes(camp.status);
        if (!["approved", "active", "scheduled"].includes(camp.status) && !reusableBirthday) return json({ error: "campaign_not_approved", message: "A campanha precisa estar aprovada para enviar WhatsApp." }, 409);
        if (Array.isArray(camp.placements) && !camp.placements.includes("whatsapp")) return json({ error: "whatsapp_not_selected", message: "Selecione WhatsApp na publicação da campanha." }, 409);
        const nowMs = Date.now();
        if ((camp.start_at && new Date(camp.start_at).getTime() > nowMs) || (camp.end_at && new Date(camp.end_at).getTime() < nowMs))
          return json({ error: "campaign_out_of_window", message: "Campanha fora do período de envio." }, 409);
        // A mensagem enviada é SOMENTE a mensagem de WhatsApp da campanha
        // selecionada. Descrição/nome são textos internos da campanha e
        // nunca podem virar a mensagem do cliente.
        message = String(camp.placement_config?.whatsapp?.message ?? "").trim();
        if (!message) return json({ error: "campaign_message_missing", message: "A campanha selecionada está sem mensagem de WhatsApp. Escreva a mensagem dela em Marketing > Campanhas e tente de novo." }, 409);
        const [{ data: optClients }, { data: optLeads }, { data: already }] = await Promise.all([
          supabase.from("clients").select("id,name,phone,birth_date").eq("company_id", company_id).eq("marketing_whatsapp_opt_in", true).not("phone", "is", null),
          supabase.from("company_leads").select("name,phone").eq("company_id", company_id).eq("consent", true).not("phone", "is", null),
          supabase.from("marketing_campaign_whatsapp_sends").select("phone").eq("campaign_id", campaignId).eq("status", "sent"),
        ]);
        sentPhones = new Set((already ?? []).map((r: any) => String(r.phone).replace(/\D/g, "")));
        let eligibleClients = optClients ?? [];
        let eligibleLeads = optLeads ?? [];
        if (body.audience === "birthday_month") {
          const ids = new Set(Array.isArray(body.client_ids) ? body.client_ids.map(String) : []);
          const month = Number(new Intl.DateTimeFormat("en-US", { month: "numeric", timeZone: "America/Sao_Paulo" }).format(new Date()));
          eligibleClients = eligibleClients.filter((c: any) => ids.has(String(c.id)) && c.birth_date && Number(String(c.birth_date).slice(5, 7)) === month);
          eligibleLeads = [];
          skippedCampaign += Math.max(0, ids.size - eligibleClients.length);
        }
        const byPhone = new Map<string, { name: string; clientId: string | null }>();
        const isBirthday = body.audience === "birthday_month";
        for (const r of [...eligibleClients, ...eligibleLeads] as any[]) {
          const phone = String(r.phone ?? "").replace(/\D/g, "");
          // Aniversário aceita vários envios no mês (estratégias diferentes
          // ou a mesma campanha de novo, sempre por ação explícita da
          // empresa); campanha comum continua sem repetir quem já recebeu.
          if (phone.length >= 10 && (isBirthday || !sentPhones.has(phone))) {
            byPhone.set(phone, { name: String(r.name ?? ""), clientId: r.id ? String(r.id) : null });
          } else skippedCampaign++;
        }
        recipients = [...byPhone.keys()];
        (body as any).__campaign_recipients = Object.fromEntries(byPhone);
        if (!recipients.length) return json({ success: true, sent: 0, failed: 0, skipped: skippedCampaign, message: "Nenhum cliente/lead autorizado para esta campanha." });
      }
      if (!message) return json({ error: "message_required", message: "A campanha está sem mensagem de WhatsApp. Escreva a mensagem em Marketing e tente de novo." }, 400);
      if (recipients.length === 0) return json({ error: "no_recipients", message: "Nenhum destinatário autorizado para esta campanha." }, 400);

      // Resolve via RPC somente depois da sincronização.
      const { data: channel } = await supabase.rpc("resolve_whatsapp_channel", { p_company: company_id });
      if (!channel || channel === "none") return json({ error: "channel_disabled", message: "Nenhum WhatsApp conectado para enviar. Conecte um número em Integrações > WhatsApp e tente de novo." }, 409);

      const { data: companyNameRow } = await supabase.from("companies").select("name").eq("id", company_id).maybeSingle();
      const companyName = String(companyNameRow?.name ?? "");
      const results: Array<{ to: string; ok: boolean; error?: string }> = [];
      for (const raw of recipients) {
        const to = String(raw ?? "").replace(/\D/g, "");
        if (!to) { results.push({ to: String(raw), ok: false, error: "invalid_number" }); continue; }
        const { data: reservedBroadcast, error: reserveErr } = await supabase.rpc("whatsapp_reserve_message", { p_company: company_id, p_kind: "chatbot" });
        const allowed = reservedBroadcast === true || reservedBroadcast?.allowed === true;
        if (!allowed) {
          if (reserveErr) console.error("[broadcast] reserve falhou", reserveErr.code, reserveErr.message);
          results.push({ to, ok: false, error: reserveErr ? "reserve_failed" : (reservedBroadcast?.reason || "message_limit_reached") });
          continue;
        }
        try {
          const campName = (body as any).__campaign_recipients?.[to]?.name ?? "";
          const personalized = message
            .replace(/\{\{\s*(phone|telefone)\s*\}\}/g, to)
            .replace(/\{\{\s*(name|nome)\s*\}\}/g, campName)
            .replace(/\{\{\s*(company|empresa)\s*\}\}/g, companyName);
          if (channel === "direct") {
            const { data: instRows } = await supabase.from("whatsapp_instances")
              .select("wa_instance_id, channel_preference, is_default, created_at, metadata, connected_number")
              .eq("company_id", company_id).eq("status", "connected")
              .order("is_default", { ascending: false })
              .order("created_at", { ascending: true });
            const candidates = rankDirectInstances(instRows ?? []);
            const { data: integRow } = await supabase.from("whatsapp_integration")
              .select("wa_api_key").eq("company_id", company_id).maybeSingle();
            if (candidates.length === 0 || !integRow?.wa_api_key) {
              results.push({ to, ok: false, error: candidates.length === 0 && (instRows ?? []).length > 0
                ? "instance_channel_disabled" : "no_connected_instance" });
              await supabase.rpc("whatsapp_release_message", { p_company: company_id }); continue;
            }
            const destCanon = canonicalBrPhone(to);
            let sent = false;
            let lastError = "send_failed";
            for (let attempt = 0; attempt < Math.min(2, candidates.length); attempt++) {
              const inst = candidates[attempt];
              const instSelf = !!destCanon && canonicalBrPhone(inst.connected_number) === destCanon;
              const res = await waFetch(integRow.wa_api_key,
                `/v1/instances/${inst.wa_instance_id}/message/sendText`,
                { method: "POST", body: JSON.stringify({ number: to, text: personalized }) });
              if (res.ok) { sent = true; break; }
              lastError = sanitizeProviderError(res.body) ?? String(res.status);
              console.warn("[broadcast] direct recusado", res.status, lastError, instSelf ? "(autoenvio)" : "");
              if (!(attempt + 1 < Math.min(2, candidates.length) &&
                    shouldFallbackDirect(res.status, res.body, instSelf))) break;
            }
            results.push({ to, ok: sent, error: sent ? undefined : lastError });
          } else {
            const { data: cb } = await supabase.from("chatbot_integration")
              .select("flow_api_key, flow_api_base_url, flow_selected_instance_name, flow_default_bot_id")
              .eq("company_id", company_id).maybeSingle();
            if (!cb?.flow_api_key) { results.push({ to, ok: false, error: "flow_not_configured" });
              await supabase.rpc("whatsapp_release_message", { p_company: company_id }); continue; }
            if (!isValidFlowApiKey(cb.flow_api_key)) {
              results.push({ to, ok: false, error: FLOW_ERROR_MESSAGES.invalid_format });
              await supabase.rpc("whatsapp_release_message", { p_company: company_id }); continue;
            }
            const base = (cb.flow_api_base_url || "https://api-flowbuilder.zailom.com/functions/v1/flow-api").replace(/\/$/, "");
            const res = await fetch(`${base}/v1/messages/send`, {
              method: "POST",
              headers: { "Authorization": `Bearer ${cb.flow_api_key}`, "x-flow-api-key": cb.flow_api_key, "Content-Type": "application/json" },
              body: JSON.stringify({ instance: cb.flow_selected_instance_name, bot_id: cb.flow_default_bot_id, to, text: personalized }),
            });
            const respBody = await res.text().then((t) => { try { return JSON.parse(t); } catch { return t; }});
            if (!res.ok) console.warn("[broadcast] flow recusado", res.status, sanitizeProviderError(respBody));
            results.push({ to, ok: res.ok,
              error: res.ok ? undefined : flowErrorMessage(respBody, res.status) });
          }
          if (!results[results.length - 1].ok) {
            await supabase.rpc("whatsapp_release_message", { p_company: company_id });
          }
        } catch (e: any) {
          await supabase.rpc("whatsapp_release_message", { p_company: company_id });
          results.push({ to, ok: false, error: e?.message ?? "send_failed" });
        }
      }
      const okCount = results.filter((r) => r.ok).length;
      console.log("[broadcast] fim", { campaign_id: campaignId, sent: okCount, failed: results.length - okCount, total: results.length, via: channel });
      if (campaignId && results.length) {
        // Histórico: uma linha por envio, sem sobrescrever a anterior.
        // É isso que alimenta o contador de campanhas do aniversariante.
        const { error: historyErr } = await supabase.from("marketing_campaign_whatsapp_sends").insert(
          results.map((r) => ({
            campaign_id: campaignId,
            company_id,
            client_id: (body as any).__campaign_recipients?.[r.to.replace(/\D/g, "")]?.clientId ?? null,
            audience: body.audience === "birthday_month" ? "birthday_month" : null,
            phone: r.to.replace(/\D/g, ""),
            status: r.ok ? "sent" : "failed",
            error: r.error ?? null,
          })),
        );
        if (historyErr) console.error("[broadcast] histórico de envio falhou", historyErr.code, historyErr.message);
        const { data: campTotals } = await supabase.from("marketing_campaigns")
          .select("sent_count,failed_count,total_recipients").eq("id", campaignId).maybeSingle();
        await supabase.from("marketing_campaigns").update({
          status: okCount > 0 ? "ended" : "approved",
          sent_count: Number(campTotals?.sent_count ?? 0) + okCount,
          failed_count: Number(campTotals?.failed_count ?? 0) + (results.length - okCount),
          total_recipients: Number(campTotals?.total_recipients ?? 0) + results.length,
          updated_at: new Date().toISOString(),
        }).eq("id", campaignId).eq("company_id", company_id);
      }
      const failReason = results.find((r) => !r.ok)?.error;
      const failMessages: Record<string, string> = {
        message_limit_reached: "Limite de mensagens do plano atingido ou assinatura suspensa. Confira o plano em Gerenciar Plano.",
        no_connected_instance: "Nenhum WhatsApp conectado para enviar. Conecte um número em Integrações > WhatsApp e tente de novo.",
        instance_channel_disabled: "O WhatsApp conectado está com o canal de envio desativado. Ative em Integrações > WhatsApp.",
        flow_not_configured: "O canal Flow não está configurado para esta empresa. Configure em Integrações ou conecte o WhatsApp direto.",
        invalid_number: "Número de WhatsApp inválido no cadastro do cliente.",
      };
      return json({ success: okCount > 0, sent: okCount, failed: results.length - okCount, skipped: skippedCampaign, via: channel, results,
        ...(okCount === 0 && failReason ? { message: failMessages[failReason] ?? `O WhatsApp recusou o envio: ${failReason}` } : {}) });
    }


    // ---------- TEMPLATES (locais no Booking) ----------------------------
    if (action === "list-templates") {
      const { data, error } = await supabase.from("whatsapp_templates")
        .select("*").eq("company_id", company_id).order("event_key");
      if (error) throw error;
      return json({ success: true, templates: data });
    }
    if (action === "save-template") {
      const { event_key, template, enabled } = body;
      if (!event_key || !template) return json({ error: "Missing event_key/template" }, 400);
      if (typeof event_key !== "string" || !templateEvents.has(event_key)) {
        return json({ error: "invalid_template_event_key", event_key }, 400);
      }
      const { data, error } = await supabase.from("whatsapp_templates").upsert({
        company_id, event_key, template,
        enabled: enabled !== false,
        updated_at: new Date().toISOString(),
      }, { onConflict: "company_id,event_key" }).select().single();
      if (error) {
        console.error("[save-template] db error:", error);
        return json({
          error: "template_save_failed",
          code: error.code,
          detail: error.message,
          hint: error.hint,
        }, 500);
      }
      return json({ success: true, template: data });
    }
    if (action === "delete-template") {
      const { event_key } = body;
      if (!event_key) return json({ error: "Missing event_key" }, 400);
      await supabase.from("whatsapp_templates")
        .delete().eq("company_id", company_id).eq("event_key", event_key);
      return json({ success: true });
    }

    // ---------- SET DEFAULT ----------------------------------------------
    if (action === "set-default-instance") {
      const { instance_id } = body;
      if (!instance_id) return json({ error: "Missing instance_id" }, 400);
      const { error } = await supabase.from("whatsapp_instances")
        .update({ is_default: true }).eq("id", instance_id).eq("company_id", company_id);
      if (error) throw error;
      return json({ success: true });
    }

    // ---------- SETTINGS -------------------------------------------------
    if (action === "get-settings") {
      const r = await loadInstance(body.instance_id);
      if ("error" in r) return r.error;
      const res = await waFetch(r.apiKey, `/v1/instances/${r.inst.wa_instance_id}/settings/find`);
      if (!res.ok) return json({ error: "wa_service_error", provider_response: res.body }, res.status);
      return json({ success: true, settings: res.body });
    }
    if (action === "set-settings") {
      const r = await loadInstance(body.instance_id);
      if ("error" in r) return r.error;
      const s = (body.settings ?? {}) as Record<string, unknown>;
      const payload = {
        rejectCall: !!s.rejectCall,
        msgCall: typeof s.msgCall === "string" ? s.msgCall : "",
        groupsIgnore: !!s.groupsIgnore,
        alwaysOnline: !!s.alwaysOnline,
        readMessages: !!s.readMessages,
        readStatus: !!s.readStatus,
        syncFullHistory: !!s.syncFullHistory,
      };
      const res = await waFetch(r.apiKey, `/v1/instances/${r.inst.wa_instance_id}/settings/set`, {
        method: "POST", body: JSON.stringify(payload),
      });
      if (!res.ok) return json({ error: "wa_service_error", provider_response: res.body }, res.status);
      return json({ success: true, settings: res.body });
    }

    // ---------- WEBHOOK --------------------------------------------------
    if (action === "get-webhook") {
      const r = await loadInstance(body.instance_id);
      if ("error" in r) return r.error;
      const res = await waFetch(r.apiKey, `/v1/instances/${r.inst.wa_instance_id}/webhook/find`);
      if (!res.ok) return json({ error: "wa_service_error", provider_response: res.body }, res.status);
      return json({ success: true, webhook: res.body });
    }
    if (action === "set-webhook") {
      const r = await loadInstance(body.instance_id);
      if ("error" in r) return r.error;
      const w = (body.webhook ?? {}) as Record<string, unknown>;
      const events = Array.isArray(w.events) ? w.events.filter((e) => typeof e === "string") : [];
      // wa-service aceita o contrato plano { url, byEvents, base64, events }.
      // O contrato aninhado { webhook: {...} } era rejeitado pelo schema com 422.
      const configuredUrl = typeof w.url === "string" && w.url.trim()
        ? w.url.trim()
        : WA_WEBHOOK_URL;
      const payload = {
        url: w.enabled ? configuredUrl : null,
        byEvents: !!w.byEvents,
        base64: !!w.base64,
        events,
      };
      const res = await waFetch(r.apiKey, `/v1/instances/${r.inst.wa_instance_id}/webhook/set`, {
        method: "POST", body: JSON.stringify(payload),
      });
      if (!res.ok) return json({ error: "wa_service_error", provider_response: res.body }, res.status);
      return json({ success: true, webhook: res.body });
    }

    // ---------- PRESENCE / LIFECYCLE -------------------------------------
    if (action === "set-presence") {
      const r = await loadInstance(body.instance_id);
      if ("error" in r) return r.error;
      const presence = String(body.presence ?? "available");
      const res = await waFetch(r.apiKey,
        `/v1/instances/${r.inst.wa_instance_id}/chat/updatePresence`, {
          method: "POST", body: JSON.stringify({ presence }),
        });
      if (!res.ok) return json({ error: "wa_service_error", provider_response: res.body }, res.status);
      return json({ success: true });
    }
    if (action === "logout-instance") {
      const r = await loadInstance(body.instance_id);
      if ("error" in r) return r.error;
      const res = await waFetch(r.apiKey, `/v1/instances/${r.inst.wa_instance_id}/logout`, { method: "POST" });
      if (!res.ok) return json({ error: "wa_service_error", provider_response: res.body }, res.status);
      await supabase.from("whatsapp_instances")
        .update({ status: "disconnected", connected_number: null, last_synced_at: new Date().toISOString() })
        .eq("id", r.inst.id);
      return json({ success: true });
    }
    if (action === "restart-instance") {
      const r = await loadInstance(body.instance_id);
      if ("error" in r) return r.error;
      const res = await waFetch(r.apiKey, `/v1/instances/${r.inst.wa_instance_id}/restart`, { method: "POST" });
      if (!res.ok) return json({ error: "wa_service_error", provider_response: res.body }, res.status);
      return json({ success: true });
    }

    return json({ error: "Invalid action" }, 400);
  } catch (e) {
    console.error("[whatsapp-integration] error:", e);
    return json({ error: (e as Error).message, message: (e as Error).message }, 500);
  }
});
