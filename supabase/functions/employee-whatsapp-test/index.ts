// employee-whatsapp-test: envia mensagem de teste para o WhatsApp de
// avisos do profissional, validando numero e canal da empresa.
// verify_jwt LIGADO: so usuario logado da empresa.
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const WA_BASE = (Deno.env.get("WA_SERVICE_BASE_URL") ?? "https://wa.zailom.com").replace(/\/$/, "");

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

async function sendWhatsApp(supabase: any, companyId: string, to: string, message: string, eventKey?: string) {
  const { data: reserved } = await supabase.rpc("whatsapp_reserve_message", { p_company: companyId });
  if (reserved !== true) return { via: "none", ok: false, error: "message_limit_reached" } as any;
  const result:any = await sendWhatsAppInner(supabase, companyId, to, message, eventKey);
  if (!result?.ok) await supabase.rpc("whatsapp_release_message", { p_company: companyId });
  return result;
}
async function sendWhatsAppInner(supabase: any, companyId: string, to: string, message: string, eventKey?: string) {
  const cleanTo = String(to || "").replace(/\D/g, "");
  if (!cleanTo || !message) return { via: "none", ok: false, error: "invalid_input" };

  const { data: limits } = await supabase.rpc("whatsapp_get_plan_limits", { p_company: companyId });
  if (limits && limits.messages_allowed === false) {
    return { via: "none", ok: false, error: "message_limit_reached" };
  }

  const { data: channel } = await supabase.rpc("resolve_whatsapp_channel", { p_company: companyId });
  if (!channel || channel === "none") return { via: "none", ok: false, error: "channel_disabled" };

  if (channel === "flow") {
    const { data: cb } = await supabase.from("chatbot_integration")
      .select("flow_api_key, flow_api_base_url, flow_selected_instance_name, flow_default_bot_id, flow_event_bots")
      .eq("company_id", companyId).maybeSingle();
    if (!cb?.flow_api_key) return { via: "flow", ok: false, error: "flow_not_configured" };
    if (!isValidFlowApiKey(cb.flow_api_key)) {
      return { via: "flow", ok: false, error: "flow_key_invalid_format", message: FLOW_ERROR_MESSAGES.invalid_format };
    }
    // Sem nenhum número da empresa conectado, o envio pelo Flow só pode
    // falhar: dizer isso em vez de tentar e devolver erro genérico.
    const { data: connectedInst } = await supabase.from("whatsapp_instances")
      .select("id").eq("company_id", companyId).eq("status", "connected").limit(1).maybeSingle();
    if (!connectedInst) return { via: "flow", ok: false, error: "no_connected_instance" };
    if (!cb.flow_selected_instance_name && !cb.flow_default_bot_id) {
      return { via: "flow", ok: false, error: "flow_instance_not_selected" };
    }
    const eventBots = (cb.flow_event_bots ?? {}) as Record<string, string>;
    const botId = (eventKey && eventBots[eventKey]) || cb.flow_default_bot_id;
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
  const apiKey = integRow?.wa_api_key;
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


function normalizeWhatsappPhone(raw: unknown): string | null {
  let d = String(raw ?? "").replace(/\D/g, "");
  if (d.startsWith("0")) d = d.slice(1);
  if (d.length === 10 || d.length === 11) d = "55" + d;
  if (d.length !== 12 && d.length !== 13) return null;
  if (!d.startsWith("55")) return null;
  const local = d.slice(4);
  if (local.length === 9 && !local.startsWith("9")) return null;
  return d;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b),
    { status: s, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    const userClient = createClient(Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_ANON_KEY") ?? "",
      { global: { headers: { Authorization: authHeader } } });
    const { data: userData } = await userClient.auth.getUser();
    if (!userData?.user) return json({ ok: false, message: "Sessão expirada. Entre de novo e tente outra vez." }, 401);

    const { employee_id, phone } = await req.json().catch(() => ({}));
    if (!employee_id) return json({ ok: false, error: "missing_employee", message: "Colaborador não informado para o teste." }, 400);
    const admin = createClient(Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "");
    const { data: emp } = await admin.from("employees")
      .select("id, name, company_id, whatsapp_notice_phone")
      .eq("id", employee_id).maybeSingle();
    if (!emp) return json({ ok: false, message: "Colaborador não encontrado." }, 404);
    const { data: can } = await userClient.rpc("user_has_company_permission",
      { _company_id: emp.company_id, _permission_code: "employees.edit" });
    const { data: isSelf } = await admin.from("employees")
      .select("id").eq("id", emp.id).eq("user_id", userData.user.id).maybeSingle();
    if (!can && !isSelf) return json({ ok: false, message: "Sem permissão para testar este número." }, 403);

    const normalized = normalizeWhatsappPhone(phone ?? emp.whatsapp_notice_phone);
    if (!normalized) {
      return json({ ok: false, message: "Número inválido: informe DDD + número, ex.: (11) 99999-9999." });
    }
    const { data: company } = await admin.from("companies")
      .select("name").eq("id", emp.company_id).maybeSingle();
    const text = `✅ Teste de avisos da *${company?.name ?? "sua empresa"}*, ${emp.name ?? ""}!\n\n` +
      "É neste WhatsApp que você vai receber os avisos dos seus agendamentos: novo, cancelado, alterado e cliente que chegou.";
    const wa = await sendWhatsApp(admin, emp.company_id, normalized, text, "employee_booking_created");
    if (wa.ok) return json({ ok: true, via: wa.via, message: (wa as any).self_send
      ? "Mensagem de teste enviada para o próprio número da empresa (autoenvio). Para validar o aviso do profissional, teste com o WhatsApp pessoal dele."
      : "Mensagem de teste enviada. Confira o WhatsApp do profissional." });
    const providerText = JSON.stringify((wa as any).response ?? "").toLowerCase();
    const disconnected = /disconnect|offline|not.?connected|desconectad|instance.*(close|closed)|connection.*close/.test(providerText);
    const reasons: Record<string, string> = {
      message_limit_reached: "Limite de mensagens do plano atingido neste mês.",
      channel_disabled: "O WhatsApp da empresa está desligado nas configurações de Integração WhatsApp.",
      flow_not_configured: "O canal Flow da empresa ainda não foi configurado.",
      flow_key_invalid_format: FLOW_ERROR_MESSAGES.invalid_format,
      flow_instance_not_selected: "Nenhum número/bot do Flow foi selecionado para os avisos. Selecione em Integração WhatsApp e tente de novo.",
      flow_unreachable: "Não foi possível falar com o Flow agora. Tente de novo em instantes.",
      wa_service_not_provisioned: "O WhatsApp da empresa ainda não foi ativado.",
      wa_service_unreachable: "Não foi possível falar com o serviço de WhatsApp agora. Tente de novo em instantes.",
      no_connected_instance: "O WhatsApp da empresa está desconectado: nenhum número conectado no momento. Reconecte em Integração WhatsApp (ler o QR Code de novo) e tente outra vez.",
      instance_channel_disabled: "O número da empresa está com o envio desligado.",
    };
    let message = (wa as any).message ??
      (disconnected
        ? reasons.no_connected_instance
        : reasons[wa.error ?? ""] ??
          `O envio foi recusado${(wa as any).status ? ` (erro ${(wa as any).status} do canal ${(wa as any).via === "flow" ? "Flow" : "WhatsApp"})` : ""}. Confira se o WhatsApp da empresa está conectado e se o número do profissional tem WhatsApp.`);
    // Detalhe do provedor (saneado) não se perde: vai na mensagem e no log.
    const providerError = (wa as any).provider_error ?? sanitizeProviderError((wa as any).response);
    if (providerError && !message.includes(providerError)) {
      message += ` Detalhe do provedor: ${providerError}`;
    }
    if ((wa as any).self_send) {
      message += " Atenção: o número testado é o próprio número conectado da empresa (autoenvio), e o WhatsApp costuma recusar mensagem para si mesmo; teste com outro número, o WhatsApp pessoal do profissional.";
    }
    console.warn("[employee-whatsapp-test] envio recusado", wa.via, (wa as any).status ?? "",
      wa.error ?? "", providerError ?? "", (wa as any).self_send ? "(autoenvio)" : "");
    return json({ ok: false, via: wa.via,
      error: disconnected && !(wa as any).message ? "no_connected_instance" : wa.error,
      provider_error: providerError, self_send: !!(wa as any).self_send, message });
  } catch (e: any) {
    console.error("[employee-whatsapp-test]", e?.message ?? e);
    return json({ ok: false, error: "internal_error", message: "Erro interno ao enviar o teste. O número digitado foi mantido; tente de novo e, se repetir, confira a conexão em Integração WhatsApp." }, 500);
  }
});
