// ============================================================================
// notify-booking-event
// Envia notificação WhatsApp para o cliente conforme evento do agendamento:
//   booking_created | booking_pending | booking_confirmed |
//   booking_cancelled | booking_completed | booking_no_show |
//   booking_completion_confirmation (link automatico pos-saida)
//
// Chamado pelo frontend (cliente e painel admin). Best-effort: nunca quebra
// o fluxo principal. Nos eventos de criação/confirmação, inclui a
// SENHA DE ATENDIMENTO do cliente (chegada + saída): o texto vindo
// do navegador só é usado se conferir com o hash no banco (RPC
// booking_attendance_code_issue_for_service, service_role); se o
// agendamento ainda não tem senha, ela é gerada aqui e vai na
// mensagem. Se já existe e o texto não veio, a mensagem sai sem
// repetir a senha (ela já foi entregue na tela/e-mail). Toda a lógica de canal (Flow/Direct) é resolvida pelo
// helper sendWhatsApp (inlined, pois o deploy via Dashboard não empacota
// pastas _shared).
// ============================================================================
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// Gate e-mail transacional: aceite do cliente + adicional Zailom
// (provedor proprio sai pela company-email). WhatsApp obrigatorio
// nao passa por aqui.
async function reserveTransactionalEmail(db:any,companyId:string,email:string){
 const to=String(email??"").toLowerCase();
 const {data:cli}=await db.from("clients").select("email_transactional_opt_in").eq("company_id",companyId).ilike("email",to).maybeSingle();
 let opted=!!cli?.email_transactional_opt_in;
 if(!opted){const {data:pref}=await db.from("client_communication_preferences").select("email_transactional_opt_in").eq("company_id",companyId).eq("email",to).maybeSingle();opted=!!pref?.email_transactional_opt_in;}
 if(!opted)return{allowed:false,reason:"email_optin_required"};
 const {data:s}=await db.from("company_email_settings").select("provider_mode").eq("company_id",companyId).maybeSingle();
 if(s&&s.provider_mode!=="platform")return{allowed:false,reason:"own_provider_via_company_email"};
 const {data:quota,error}=await db.rpc("reserve_email_send",{p_company:companyId,p_kind:"transactional",p_own_provider:false});
 if(error||!quota?.allowed)return{allowed:false,reason:quota?.reason??"quota_check_failed"};
 return{allowed:true,quota};
}


const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const WA_BASE = (Deno.env.get("WA_SERVICE_BASE_URL") ?? "https://wa.zailom.com").replace(/\/$/, "");

const legacyTemplateEventKeys: Record<string, string[]> = {
  // Mantém compatibilidade com o template antigo de "agendamento registrado",
  // mas NÃO reutiliza esse template para o estado pendente.
  booking_created: ["booking.created"],
  booking_confirmed: ["booking.confirmed"],
  booking_cancelled: ["booking.cancelled"],
  booking_rescheduled: ["booking.rescheduled"],
  booking_reminder: ["booking.reminder"],
};

// -------- WhatsApp helpers (inlined) ---------------------------------------
function renderTemplate(template: string, vars: Record<string, string | number | null | undefined>): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, key) => {
    const v = vars[key];
    return v === undefined || v === null ? "" : String(v);
  });
}

async function loadWhatsAppTemplate(supabase: any, companyId: string, eventKey: string): Promise<string | null> {
  const keys = [eventKey, ...(legacyTemplateEventKeys[eventKey] ?? [])];
  const { data } = await supabase.from("whatsapp_templates")
    .select("event_key, template, enabled")
    .eq("company_id", companyId).in("event_key", keys);
  const rows = (data ?? []) as Array<{ event_key: string; template: string; enabled: boolean }>;
  const exact = rows.find((row) => row.event_key === eventKey);
  if (exact) return exact.enabled === false ? null : exact.template;
  // Nunca usar um template arbitrário de outro evento. Se não existir
  // template específico nem alias legado válido, cai no defaultMessage()
  // correspondente ao eventKey.
  return null;
}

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


// ---- Aviso WhatsApp ao profissional (2321) -------------------------------
// Um remetente (numero da empresa); destino e o WhatsApp pessoal do
// profissional. Sem numero/opt-in/tipo desligado: nao envia, nao quebra.
// Log idempotente por dedupe_key: retry nao duplica.
const EMPLOYEE_NOTICE_DEFAULTS: Record<string, string> = {
  employee_booking_created: "📅 Novo agendamento para você, {{employee_name}}!\n\n👤 Cliente: {{client_name}}\n📋 Serviço: {{service_name}}\n📅 Data: {{date}}\n⏰ Horário: {{time}}\n\nSua agenda: {{agenda_url}}",
  employee_booking_cancelled: "❌ Agendamento cancelado, {{employee_name}}.\n\n👤 Cliente: {{client_name}}\n📋 Serviço: {{service_name}}\n📅 Data: {{date}}\n⏰ Horário: {{time}}\n\nSua agenda: {{agenda_url}}",
  employee_booking_rescheduled: "🔄 Agendamento alterado, {{employee_name}}.\n\n👤 Cliente: {{client_name}}\n📋 Serviço: {{service_name}}\n📅 Data: {{date}}\n⏰ Horário: {{time}}\n\nSua agenda: {{agenda_url}}",
  employee_client_arrived: "🙋 {{client_name}} chegou, {{employee_name}}!\n\n📋 Serviço: {{service_name}}\n⏰ Horário: {{time}}\n\nSua agenda: {{agenda_url}}",
  employee_booking_reminder: "⏰ Lembrete, {{employee_name}}: {{client_name}} — {{service_name}} em {{date}} às {{time}}.\n\nSua agenda: {{agenda_url}}",
};
const EMPLOYEE_PREF_BY_EVENT: Record<string, string> = {
  employee_booking_created: "created", employee_booking_cancelled: "cancelled",
  employee_booking_rescheduled: "rescheduled", employee_client_arrived: "client_arrived",
  employee_booking_reminder: "reminder",
};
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
async function notifyEmployeeWhatsApp(
  admin: any,
  args: { companyId: string; bookingId: string; employeeId: string | null | undefined;
          eventKey: string; date: string; time: string;
          vars: Record<string, string> },
): Promise<{ ok: boolean; skipped?: string; via?: string; error?: string }> {
  try {
    if (!args.employeeId) return { ok: false, skipped: "no_employee" };
    const { data: emp } = await admin.from("employees")
      .select("id, name, whatsapp_notice_phone, whatsapp_notice_opt_in_at, whatsapp_notice_prefs")
      .eq("id", args.employeeId).eq("company_id", args.companyId).maybeSingle();
    if (!emp) return { ok: false, skipped: "employee_not_found" };
    if (!emp.whatsapp_notice_opt_in_at) return { ok: false, skipped: "no_opt_in" };
    const phone = normalizeWhatsappPhone(emp.whatsapp_notice_phone);
    if (!phone) return { ok: false, skipped: "no_phone" };
    const prefs = emp.whatsapp_notice_prefs ?? {};
    if (prefs[EMPLOYEE_PREF_BY_EVENT[args.eventKey]] === false) {
      return { ok: false, skipped: "type_disabled" };
    }
    const dedupeKey = [args.bookingId, args.eventKey, args.employeeId,
      args.date, String(args.time).slice(0, 5)].join(":");
    const { data: log, error: logErr } = await admin
      .from("employee_whatsapp_notices")
      .insert({ company_id: args.companyId, booking_id: args.bookingId,
        employee_id: args.employeeId, event_key: args.eventKey, dedupe_key: dedupeKey })
      .select("id").maybeSingle();
    if (logErr || !log) return { ok: false, skipped: "duplicate" };
    const tpl = await loadWhatsAppTemplate(admin, args.companyId, args.eventKey);
    const text = renderTemplate(tpl ?? EMPLOYEE_NOTICE_DEFAULTS[args.eventKey] ?? "", {
      ...args.vars, employee_name: emp.name ?? args.vars.employee_name ?? "",
    });
    const wa = await sendWhatsApp(admin, args.companyId, phone, text, args.eventKey);
    await admin.from("employee_whatsapp_notices").update({
      status: wa.ok ? "sent" : "failed", via: wa.via ?? null,
      error: wa.ok ? null : (wa.error ?? "send_failed"),
      sent_at: wa.ok ? new Date().toISOString() : null,
    }).eq("id", log.id);
    return { ok: !!wa.ok, via: wa.via, error: wa.error };
  } catch (e: any) {
    console.warn("[employee-whatsapp] ignored:", e?.message ?? e);
    return { ok: false, error: "internal_error" };
  }
}

// -------- Handler ----------------------------------------------------------
const ALLOWED_EVENTS = new Set([
  "booking_created",
  "booking_pending",
  "booking_confirmed",
  "booking_cancelled",
  "booking_completed",
  "booking_no_show",
  "booking_rescheduled",
  "booking_reallocated",
  "booking_reminder",
  "booking_expired",
  "payment_confirmed",
  "payment_pending",
  "booking_client_arrived",
  "booking_professional_risk",
  "booking_completion_confirmation",
]);

function defaultMessage(eventKey: string, vars: Record<string, string>): string {
  const line = `📋 Serviço: ${vars.service_name}\n👤 Profissional: ${vars.employee_name}\n📅 Data: ${vars.date}\n⏰ Horário: ${vars.time}`;
  switch (eventKey) {
    case "booking_pending":
      return `⏳ Olá ${vars.client_name}! Recebemos sua solicitação em *${vars.company_name}*. O agendamento está *pendente* de confirmação. Se desejar, você pode *pagar agora* para priorizar a confirmação.\n\n${line}`;
    case "booking_confirmed":
      return `✅ Olá ${vars.client_name}! Seu agendamento em *${vars.company_name}* foi *confirmado*.\n\n${line}`;
    case "booking_cancelled":
      return `❌ Olá ${vars.client_name}, seu agendamento em *${vars.company_name}* foi *cancelado*.\n\n${line}`;
    case "booking_completion_confirmation":
      return `✅ Olá ${vars.client_name}! Sua saída em *${vars.company_name}* foi registrada.\n\n${line}\n\nConfirme que o procedimento foi realizado tocando no link:\n${vars.confirmation_url}\n\nVocê também pode confirmar na sua área do cliente. Se houve algum problema, conteste pelo mesmo link.`;
    case "booking_completed":
      return `🎉 Olá ${vars.client_name}! Seu atendimento em *${vars.company_name}* foi concluído. Obrigado pela preferência!\n\n${line}`;
    case "booking_no_show":
      return `⚠️ Olá ${vars.client_name}, registramos que você não compareceu ao agendamento em *${vars.company_name}*.\n\n${line}`;
    case "booking_rescheduled":
      return `🔄 Olá ${vars.client_name}! Seu agendamento em *${vars.company_name}* foi *reagendado*.\n\n${line}`;
    case "booking_reallocated":
      return `🔀 Olá ${vars.client_name}! Houve uma realocação no seu agendamento em *${vars.company_name}*.\n\n${line}`;
    case "booking_professional_risk":
      return `⚠️ Olá ${vars.client_name}! Tivemos um imprevisto com o profissional do seu agendamento em *${vars.company_name}* e ele pode atrasar.\n\n${line}\n\nSeu horário *não foi cancelado*. Se preferir, responda aqui para remarcar, trocar de profissional ou cancelar — nossa equipe confirma com você.`;
    case "booking_reminder":
      return `⏰ Olá ${vars.client_name}! Lembrete do seu agendamento em *${vars.company_name}*.\n\n${line}`;
    case "booking_expired":
      return `⌛ Olá ${vars.client_name}! O prazo para confirmar seu agendamento com pagamento no local em *${vars.company_name}* expirou, e a solicitação foi cancelada.\n\n${line}\n\n*Escolha uma opção:*\n1️⃣ Pagar agora (vamos verificar se o horário ainda está disponível): ${vars.pay_now_url}\n2️⃣ Fazer novo agendamento: ${vars.new_booking_url}`;
    case "payment_confirmed":
      return `💳 Olá ${vars.client_name}! Recebemos o pagamento do seu agendamento em *${vars.company_name}*.\n\n${line}`;
    case "payment_pending":
      return `⏳ Olá ${vars.client_name}! Aguardamos o pagamento do seu agendamento em *${vars.company_name}*.\n\n${line}`;
    case "booking_created":
    default:
      return `✅ Olá ${vars.client_name}! Seu agendamento em *${vars.company_name}* foi registrado.\n\n${line}`;
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    );

    const { booking_id, event_key, attendance_code, force } = await req.json();
    if (!booking_id || !event_key || !ALLOWED_EVENTS.has(event_key)) {
      return new Response(JSON.stringify({ error: "invalid_input" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: bk, error: bkErr } = await supabase
      .from("bookings")
      .select(`
        id, company_id, booking_date, booking_time, booking_status, payment_status, payment_method, local_payment_expired_at, checked_out_at,
        client:clients(name, phone, email),
        company:companies(name, slug),
        service:services(name),
        employee_id,
        employee:employees(name)
      `)
      .eq("id", booking_id)
      .maybeSingle();

    if (bkErr || !bk) {
      return new Response(JSON.stringify({ error: "booking_not_found" }), {
        status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const c: any = bk;

    // Nunca enviar "agendamento confirmado" apenas porque alguém chamou
    // esta Edge Function com esse event_key. O estado persistido do booking
    // é a fonte de verdade.
    if (event_key === "booking_confirmed") {
      const bookingStatus = String(c.booking_status ?? "").toLowerCase();
      if (bookingStatus !== "confirmed") {
        console.warn(
          "[notify-booking-event] bloqueando booking_confirmed para booking não confirmado:",
          booking_id,
          { booking_status: c.booking_status, payment_status: c.payment_status, payment_method: c.payment_method },
        );
        return new Response(JSON.stringify({
          ok: false,
          skipped: "booking_not_confirmed",
          booking_status: c.booking_status ?? null,
          payment_status: c.payment_status ?? null,
          payment_method: c.payment_method ?? null,
        }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    if (event_key === "booking_expired") {
      if (String(c.booking_status ?? "").toLowerCase() !== "cancelled" || String(c.payment_method ?? "").toLowerCase() !== "local" || !c.local_payment_expired_at) {
        return new Response(JSON.stringify({ ok: false, skipped: "booking_not_expired_local_payment" }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    if (event_key === "booking_pending") {
      const bookingStatus = String(c.booking_status ?? "").toLowerCase();
      if (bookingStatus !== "pending") {
        return new Response(JSON.stringify({
          ok: false,
          skipped: "booking_not_pending",
          booking_status: c.booking_status ?? null,
        }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // Link de confirmacao automatico apos a saida registrada.
    // Token derivado por HMAC do hash da senha de atendimento:
    // a senha nunca aparece no link e nao da para adivinhar o
    // token a partir dela. Sem senha emitida, token aleatorio.
    // O claim no banco torna o envio idempotente; reenvio manual
    // (force) exige equipe logada que pode gerenciar o agendamento.
    let confirmationUrl: string | null = null;
    if (event_key === "booking_completion_confirmation") {
      if (String(c.booking_status ?? "").toLowerCase() !== "completed" || !c.checked_out_at) {
        return new Response(JSON.stringify({ ok: false, skipped: "checkout_not_registered" }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (force === true) {
        const authHeader = req.headers.get("Authorization") ?? "";
        const userClient = createClient(
          Deno.env.get("SUPABASE_URL") ?? "",
          Deno.env.get("SUPABASE_ANON_KEY") ?? "",
          { global: { headers: { Authorization: authHeader } } },
        );
        const { data: canManage } = await userClient.rpc("completion_can_manage", {
          p_company: c.company_id, p_employee: c.employee_id ?? null,
        });
        if (canManage !== true) {
          return new Response(JSON.stringify({ ok: false, skipped: "resend_not_allowed" }), {
            status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      }
      const { data: codeRow } = await supabase
        .from("booking_attendance_codes")
        .select("code_hash").eq("booking_id", booking_id).maybeSingle();
      const enc = new TextEncoder();
      const toHex = (buf: ArrayBuffer) =>
        [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
      let token: string;
      if (codeRow?.code_hash) {
        const key = await crypto.subtle.importKey(
          "raw", enc.encode(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""),
          { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        token = toHex(await crypto.subtle.sign(
          "HMAC", key, enc.encode(`completion:${booking_id}:${codeRow.code_hash}`)));
      } else {
        token = toHex(crypto.getRandomValues(new Uint8Array(32)).buffer);
      }
      const tokenHash = toHex(await crypto.subtle.digest("SHA-256", enc.encode(token)));
      const { data: claimRows, error: claimErr } = await supabase.rpc(
        "completion_notice_claim",
        { p_booking_id: booking_id, p_token_hash: tokenHash, p_force: force === true },
      );
      const claim = Array.isArray(claimRows) ? claimRows[0] : claimRows;
      if (claimErr || !claim?.claimed) {
        return new Response(JSON.stringify({
          ok: true, skipped: claim?.reason ?? "claim_failed", panel: true,
        }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      confirmationUrl = `https://booking.zailom.com/${encodeURIComponent(String(c.company?.slug ?? ""))}/confirmar-procedimento/${token}`;
    }

    const phone = c.client?.phone;

    const dateStr = String(c.booking_date ?? "");
    const [y, m, d] = dateStr.split("-");
    const dateBR = y && m && d ? `${d}/${m}/${y}` : dateStr;
    const timeStr = String(c.booking_time ?? "").slice(0, 5);

    const vars = {
      client_name: c.client?.name ?? "",
      company_name: c.company?.name ?? "",
      service_name: c.service?.name ?? "",
      employee_name: c.employee?.name ?? "",
      date: dateBR,
      time: timeStr,
      booking_id: String(c.id),
      company_slug: String(c.company?.slug ?? ""),
      pay_now_url: `https://booking.zailom.com/${encodeURIComponent(String(c.company?.slug ?? ""))}/agendar?expired_booking_id=${encodeURIComponent(String(c.id))}&action=pay`,
      new_booking_url: `https://booking.zailom.com/${encodeURIComponent(String(c.company?.slug ?? ""))}/agendar`,
      confirmation_url: confirmationUrl ?? "",
    };

    // Senha de atendimento nos eventos em que o cliente ainda vai
    // comparecer. Nunca confiar no texto do navegador: a RPC só
    // devolve a senha se ela conferir com o hash, ou gera uma nova
    // se o agendamento ainda não tem.
    let attendanceCode: string | null = null;
    if (["booking_created", "booking_pending", "booking_confirmed",
         "booking_reminder", "booking_rescheduled", "booking_reallocated"]
        .includes(event_key)) {
      try {
        const { data: resolved } = await supabase.rpc(
          "booking_attendance_code_issue_for_service",
          { p_booking_id: booking_id, p_code: attendance_code ?? null },
        );
        attendanceCode = typeof resolved === "string" && resolved ? resolved : null;
      } catch (e) {
        console.warn("[notify-booking-event] attendance code failed:", e);
      }
    }
    (vars as Record<string, string>).attendance_code = attendanceCode ?? "";

    const tpl = await loadWhatsAppTemplate(supabase, c.company_id, event_key);
    let text = tpl ? renderTemplate(tpl, vars) : defaultMessage(event_key, vars);
    if (attendanceCode && !text.includes(attendanceCode)) {
      text += `\n\n🎫 Sua senha de atendimento: *${attendanceCode}*\nInforme na chegada e na saída. Sem a senha, a equipe localiza você pelo nome ou CPF.`;
    }
    // A expiração sempre precisa oferecer as duas saídas, inclusive quando a
    // empresa possui um template personalizado que não contém os links.
    if (event_key === "booking_expired") {
      if (!text.includes(vars.pay_now_url)) {
        text += `\n\n1️⃣ Pagar agora (vamos verificar se o horário ainda está disponível): ${vars.pay_now_url}`;
      }
      if (!text.includes(vars.new_booking_url)) {
        text += `\n2️⃣ Fazer novo agendamento: ${vars.new_booking_url}`;
      }
    }
    if (event_key === "booking_completion_confirmation" && confirmationUrl
        && !text.includes(confirmationUrl)) {
      text += `\n\nConfirme que o procedimento foi realizado:\n${confirmationUrl}`;
    }
    const wa = phone && event_key !== "booking_client_arrived"
      ? await sendWhatsApp(supabase, c.company_id, phone, text, event_key)
      : { via: "none", ok: false, error: phone ? "employee_only" : "no_client_phone" };

    // Mesmo link por e-mail (Resend) no evento de confirmacao.
    let email: { ok: boolean; error?: string } = { ok: false, error: "not_applicable" };
    if (event_key === "booking_completion_confirmation" && confirmationUrl) {
      const clientEmail = c.client?.email;
      const resendKey = Deno.env.get("RESEND_API_KEY");
      if (!clientEmail) email = { ok: false, error: "no_client_email" };
      else if (!resendKey) email = { ok: false, error: "email_not_configured" };
      else if (!(await reserveTransactionalEmail(supabase, c.company_id, clientEmail)).allowed)
        email = { ok: false, error: "email_optin_or_addon_required" };
      else {
        const esc = (v: unknown) => String(v ?? "")
          .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;");
        try {
          const emailRes = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${resendKey}` },
            body: JSON.stringify({
              from: "Zailom Booking <atendimento@suport-mail.booking.zailom.com>",
              to: [clientEmail],
              subject: `Confirme seu atendimento em ${c.company?.name ?? "Zailom Booking"}`,
              html: `<div style="font-family: sans-serif; padding: 20px;">
                <h2>Olá ${esc(c.client?.name)}!</h2>
                <p>Sua saída em <strong>${esc(c.company?.name)}</strong> foi registrada.</p>
                <p>${esc(vars.service_name)}${vars.employee_name ? ` com ${esc(vars.employee_name)}` : ""}<br>
                ${esc(vars.date)}${vars.time ? ` às ${esc(vars.time)}` : ""}</p>
                <p>Confirme que o procedimento foi realizado:</p>
                <a href="${esc(confirmationUrl)}" style="display:inline-block;background:#16a34a;color:white;padding:12px 24px;text-decoration:none;border-radius:6px;margin:16px 0;">Sim, foi realizado</a>
                <p>Você também pode confirmar na sua área do cliente. Se houve algum problema, conteste pelo mesmo link.</p>
              </div>`,
            }),
          });
          email = { ok: emailRes.ok, ...(emailRes.ok ? {} : { error: `resend_${emailRes.status}` }) };
        } catch {
          email = { ok: false, error: "email_unreachable" };
        }
      }
      await supabase.rpc("completion_notice_finish", {
        p_booking_id: booking_id,
        p_whatsapp_status: wa.ok ? "sent" : (phone ? "failed" : "skipped_no_phone"),
        p_email_status: email.ok ? "sent"
          : email.error === "no_client_email" ? "skipped_no_email" : "failed",
      });
    }

    // Aviso ao profissional do agendamento (WhatsApp pessoal dele).
    const employeeEventByKey: Record<string, string> = {
      booking_created: "employee_booking_created",
      booking_confirmed: "employee_booking_created",
      booking_cancelled: "employee_booking_cancelled",
      booking_rescheduled: "employee_booking_rescheduled",
      booking_reallocated: "employee_booking_rescheduled",
      booking_reminder: "employee_booking_reminder",
      booking_client_arrived: "employee_client_arrived",
    };
    let employeeWhatsapp: unknown = { ok: false, skipped: "event_not_mapped" };
    const employeeEvent = employeeEventByKey[event_key];
    if (employeeEvent) {
      employeeWhatsapp = await notifyEmployeeWhatsApp(supabase, {
        companyId: c.company_id, bookingId: String(c.id),
        employeeId: c.employee_id, eventKey: employeeEvent,
        date: dateStr, time: timeStr,
        vars: { ...vars, agenda_url: `https://booking.zailom.com/${encodeURIComponent(String(c.company?.slug ?? ""))}/admin/agendamentos` },
      });
    }

    return new Response(JSON.stringify({ ok: true, event_key, whatsapp: wa, email, panel: event_key === "booking_completion_confirmation", employee_whatsapp: employeeWhatsapp }), {
      status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e: any) {
    console.error("[notify-booking-event] error:", e?.message ?? e);
    return new Response(JSON.stringify({ error: e?.message ?? "internal_error" }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
