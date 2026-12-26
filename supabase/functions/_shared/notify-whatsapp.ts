// ============================================================================
// _shared/notify-whatsapp.ts
// Helper compartilhado. Resolve o canal WhatsApp ativo para uma empresa e
// envia via Chatbot Zailom (Flow) OU pelo wa-service (wa.zailom.com).
//
// Uso: import { sendWhatsApp } from "../_shared/notify-whatsapp.ts";
//      await sendWhatsApp(supabase, company_id, "5511999999999", "Olá!");
// ============================================================================
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.38.4";

export type WhatsAppSendResult = {
  via: "flow" | "direct" | "none";
  ok: boolean;
  status?: number;
  error?: string;
  message?: string;
  provider_error?: string | null;
  self_send?: boolean;
  attempts?: number;
  bot_id?: string | null;
  response?: unknown;
};

const WA_BASE = (Deno.env.get("WA_SERVICE_BASE_URL") ?? "https://wa.zailom.com").replace(/\/$/, "");

const legacyTemplateEventKeys: Record<string, string[]> = {
  booking_pending: ["booking.created"],
  booking_confirmed: ["booking.confirmed", "booking.created"],
  booking_cancelled: ["booking.cancelled"],
  booking_rescheduled: ["booking.rescheduled"],
  booking_reminder: ["booking.reminder"],
};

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

export async function sendWhatsApp(
  supabase: SupabaseClient,
  companyId: string,
  to: string,
  message: string,
): Promise<WhatsAppSendResult>  {
  const { data: reserved } = await supabase.rpc("whatsapp_reserve_message", { p_company: companyId });
  if (reserved !== true) return { via: "none", ok: false, error: "message_limit_reached" } as any;
  const result:any = await sendWhatsAppInner(supabase, companyId, to, message);
  if (!result?.ok) await supabase.rpc("whatsapp_release_message", { p_company: companyId });
  return result;
}
async function sendWhatsAppInner(
  supabase: SupabaseClient,
  companyId: string,
  to: string,
  message: string,
): Promise<WhatsAppSendResult> {
  const cleanTo = String(to || "").replace(/\D/g, "");
  if (!cleanTo || !message) return { via: "none", ok: false, error: "invalid_input" };

  const { data: limits } = await supabase.rpc("whatsapp_get_plan_limits", { p_company: companyId });
  const l = limits as { messages_allowed?: boolean } | null;
  if (l && l.messages_allowed === false) {
    return { via: "none", ok: false, error: "message_limit_reached" };
  }

  const { data: channel } = await supabase.rpc("resolve_whatsapp_channel", { p_company: companyId });
  if (!channel || channel === "none") return { via: "none", ok: false, error: "channel_disabled" };

  if (channel === "flow") {
    const { data: cb } = await supabase.from("chatbot_integration")
      .select("flow_api_key, flow_api_base_url, flow_selected_instance_name, flow_default_bot_id")
      .eq("company_id", companyId).maybeSingle();
    if (!cb?.flow_api_key) return { via: "flow", ok: false, error: "flow_not_configured" };
    if (!isValidFlowApiKey(cb.flow_api_key)) {
      return { via: "flow", ok: false, error: "flow_key_invalid_format", message: FLOW_ERROR_MESSAGES.invalid_format };
    }
    const botId = cb.flow_default_bot_id;
    const base = (cb.flow_api_base_url || "https://api-flowbuilder.zailom.com/functions/v1/flow-api").replace(/\/$/, "");
    let res: Response;
    try {
      res = await fetch(`${base}/v1/messages/send`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${cb.flow_api_key}`,
          "x-flow-api-key": cb.flow_api_key,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          instance: cb.flow_selected_instance_name,
          bot_id: botId,
          to: cleanTo, text: message,
        }),
      });
    } catch {
      return { via: "flow", ok: false, error: "flow_unreachable" };
    }
    const respBody = await res.text().then((t) => { try { return JSON.parse(t); } catch { return t; }});
    if (!res.ok) console.warn("[whatsapp] flow send failed", res.status, sanitizeProviderError(respBody));
    const flowCode = res.ok ? null : flowErrorCode(respBody);
    return { via: "flow", ok: res.ok, status: res.status, response: respBody, bot_id: botId,
      ...(res.ok ? {} : { error: flowCode ? `flow_${flowCode}` : "flow_send_failed",
        message: flowErrorMessage(respBody, res.status),
        provider_error: sanitizeProviderError(respBody) }) };
  }

  const { data: integRow } = await supabase.from("whatsapp_integration")
    .select("wa_api_key").eq("company_id", companyId).maybeSingle();
  const apiKey = (integRow as { wa_api_key?: string | null } | null)?.wa_api_key;
  if (!apiKey) return { via: "direct", ok: false, error: "wa_service_not_provisioned" };

  // Todas as conectadas, ordem alinhada no banco e ranking final em JS
  // (is_default desc, não-espelhada, created_at asc): empate nunca escolhe
  // espelhada nova por acaso.
  const { data: rows } = await supabase.from("whatsapp_instances")
    .select("wa_instance_id, channel_preference, is_default, created_at, metadata, connected_number")
    .eq("company_id", companyId).eq("status", "connected")
    .order("is_default", { ascending: false })
    .order("created_at", { ascending: true });
  const candidates = rankDirectInstances(rows ?? []);
  if (candidates.length === 0) {
    return { via: "direct", ok: false,
      error: (rows ?? []).length > 0 ? "instance_channel_disabled" : "no_connected_instance" };
  }

  const destCanon = canonicalBrPhone(cleanTo);
  let selfSend = false;
  let last: any = null;
  // No máximo 2 tentativas: a escolhida + um fallback em 5xx/desconectado/
  // autoenvio recusado. Autoenvio não bloqueia antes: se o provedor aceita,
  // envia; se recusa, tenta outra conectada e a mensagem explica.
  for (let attempt = 0; attempt < Math.min(2, candidates.length); attempt++) {
    const inst = candidates[attempt];
    const instSelf = !!destCanon && canonicalBrPhone(inst.connected_number) === destCanon;
    selfSend = selfSend || instSelf;
    let res: Response;
    try {
      res = await fetch(`${WA_BASE}/v1/instances/${inst.wa_instance_id}/message/sendText`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ number: cleanTo, text: message }),
      });
    } catch {
      last = { via: "direct", ok: false, status: 0, error: "wa_service_unreachable",
        self_send: selfSend, attempts: attempt + 1 };
      if (attempt + 1 < Math.min(2, candidates.length)) continue;
      break;
    }
    const respBody = await res.text().then((t) => { try { return JSON.parse(t); } catch { return t; }});
    if (res.ok) {
      return { via: "direct", ok: true, status: res.status, response: respBody,
        self_send: selfSend, attempts: attempt + 1 };
    }
    last = { via: "direct", ok: false, status: res.status, response: respBody,
      provider_error: sanitizeProviderError(respBody),
      self_send: selfSend, attempts: attempt + 1 };
    console.warn("[whatsapp] direct send failed", res.status, last.provider_error,
      instSelf ? "(autoenvio)" : "", attempt === 0 ? "" : "(fallback)");
    if (attempt + 1 < Math.min(2, candidates.length) &&
        shouldFallbackDirect(res.status, respBody, instSelf)) continue;
    break;
  }
  return last;
}

export function renderTemplate(template: string, vars: Record<string, string | number | null | undefined>): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, key) => {
    const v = vars[key];
    return v === undefined || v === null ? "" : String(v);
  });
}

export async function loadWhatsAppTemplate(
  supabase: SupabaseClient,
  companyId: string,
  eventKey: string,
): Promise<string | null> {
  const keys = [eventKey, ...(legacyTemplateEventKeys[eventKey] ?? [])];
  const { data } = await supabase.from("whatsapp_templates")
    .select("event_key, template, enabled")
    .eq("company_id", companyId).in("event_key", keys);
  const rows = (data ?? []) as Array<{ event_key: string; template: string; enabled: boolean }>;
  const exact = rows.find((row) => row.event_key === eventKey);
  if (exact) return exact.enabled === false ? null : exact.template;
  const fallback = rows.find((row) => row.enabled !== false);
  return fallback?.template ?? null;
}
