// Edge Function: notify-booking-change
// Notifica o cliente (e a equipe) quando um agendamento é realocado/reagendado,
// e também o aviso de atraso por conflito intervalo x atendimento
// (change_type "delay_notice", 2296): a mensagem já vem renderizada
// pelo front a partir do template configurável da empresa, e o
// retorno traz o resultado por canal para o alerta registrar
// quando/canal sem reenviar.
// verify_jwt = false (validamos manualmente; aceita chamadas autenticadas do app)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";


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
  booking_pending: ["booking.created"],
  booking_confirmed: ["booking.confirmed", "booking.created"],
  booking_cancelled: ["booking.cancelled"],
  booking_rescheduled: ["booking.rescheduled"],
  booking_reminder: ["booking.reminder"],
};

function renderTemplate(template: string, vars: Record<string, string | number | null | undefined>): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, key) => {
    const v = vars[key];
    return v === undefined || v === null ? "" : String(v);
  });
}

async function loadWhatsAppTemplate(admin: any, companyId: string, eventKey: string): Promise<string | null> {
  const keys = [eventKey, ...(legacyTemplateEventKeys[eventKey] ?? [])];
  const { data } = await admin.from("whatsapp_templates")
    .select("event_key, template, enabled")
    .eq("company_id", companyId).in("event_key", keys);
  const rows = (data ?? []) as Array<{ event_key: string; template: string; enabled: boolean }>;
  const exact = rows.find((row) => row.event_key === eventKey);
  if (exact) return exact.enabled === false ? null : exact.template;
  const fallback = rows.find((row) => row.enabled !== false);
  return fallback?.template ?? null;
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

async function sendWhatsApp(admin: any, companyId: string, to: string, message: string) {
  const { data: reserved } = await admin.rpc("whatsapp_reserve_message", { p_company: companyId });
  if (reserved !== true) return { via: "none", ok: false, error: "message_limit_reached" } as any;
  const result:any = await sendWhatsAppInner(admin, companyId, to, message);
  if (!result?.ok) await admin.rpc("whatsapp_release_message", { p_company: companyId });
  return result;
}
async function sendWhatsAppInner(admin: any, companyId: string, to: string, message: string) {
  const cleanTo = String(to || "").replace(/\D/g, "");
  if (!cleanTo || !message) return { via: "none", ok: false, error: "invalid_input" };

  const { data: limits } = await admin.rpc("whatsapp_get_plan_limits", { p_company: companyId });
  if (limits && limits.messages_allowed === false) {
    return { via: "none", ok: false, error: "message_limit_reached" };
  }

  const { data: channel } = await admin.rpc("resolve_whatsapp_channel", { p_company: companyId });
  if (!channel || channel === "none") return { via: "none", ok: false, error: "channel_disabled" };

  if (channel === "flow") {
    const { data: cb } = await admin.from("chatbot_integration")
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

  const { data: integRow } = await admin.from("whatsapp_integration")
    .select("wa_api_key").eq("company_id", companyId).maybeSingle();
  const apiKey = integRow?.wa_api_key;
  if (!apiKey) return { via: "direct", ok: false, error: "wa_service_not_provisioned" };

  // Todas as conectadas, ordem alinhada no banco e ranking final em JS
  // (is_default desc, não-espelhada, created_at asc): empate nunca escolhe
  // espelhada nova por acaso.
  const { data: rows } = await admin.from("whatsapp_instances")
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

interface Payload {
  booking_id: string;
  change_type: "reallocation" | "reschedule" | "cancellation" | "delay_notice";
  reason?: string;
  previous?: Record<string, unknown>;
  current?: Record<string, unknown>;
  // delay_notice: mensagem pronta (template da empresa já com os
  // campos preenchidos) e canais desejados. Sem channels, mantém o
  // comportamento antigo (só WhatsApp).
  message?: string;
  channels?: Array<"whatsapp" | "email">;
}

const whatsappEventByChangeType: Record<Payload["change_type"], string> = {
  reallocation: "booking_reallocated",
  reschedule: "booking_rescheduled",
  cancellation: "booking_cancelled",
  delay_notice: "booking_delay_notice",
};

function toDateBR(value: unknown): string {
  const raw = String(value ?? "");
  if (!raw) return "—";
  const datePart = raw.includes("T") ? raw.split("T")[0] : raw;
  const [year, month, day] = datePart.split("-");
  return year && month && day ? `${day}/${month}/${year}` : raw;
}

function toHHMM(value: unknown): string {
  const raw = String(value ?? "");
  if (!raw) return "—";
  const iso = raw.match(/T(\d{2}):(\d{2})/);
  if (iso) return `${iso[1]}:${iso[2]}`;
  const time = raw.match(/^(\d{2}):(\d{2})/);
  if (time) return `${time[1]}:${time[2]}`;
  return raw.slice(0, 5);
}

async function nameById(admin: ReturnType<typeof createClient>, table: string, id: unknown): Promise<string | null> {
  if (!id) return null;
  const { data } = await admin.from(table).select("name").eq("id", id).maybeSingle();
  return (data?.name as string | null) ?? null;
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
    const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE);

    const body = (await req.json()) as Payload;
    if (!body?.booking_id || !body?.change_type) {
      return json({ error: "missing_fields" }, 400);
    }

    const { data: bk, error: bkErr } = await admin
      .from("bookings")
      .select(`
        id, company_id, client_id, employee_id, service_id,
        booking_date, start_time,
        client:clients(id, name, phone, email, user_id),
        employee:employees(id, name),
        service:services(id, name),
        company:companies(id, name, slug)
      `)
      .eq("id", body.booking_id)
      .maybeSingle();

    if (bkErr || !bk) return json({ error: "booking_not_found" }, 404);

    const c: any = bk;
    let previous = body.previous ?? null;
    let current = body.current ?? null;

    if (body.change_type !== "delay_notice" && (!previous || !current)) {
      const historyType = body.change_type === "reschedule"
        ? "reschedule"
        : body.change_type === "cancellation"
          ? "cancel"
          : "reallocation";
      const { data: hist } = await admin
        .from("booking_history")
        .select("old_data,new_data,change_type,created_at")
        .eq("booking_id", body.booking_id)
        .eq("change_type", historyType)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      previous = previous ?? (hist?.old_data as Record<string, unknown> | null) ?? null;
      current = current ?? (hist?.new_data as Record<string, unknown> | null) ?? null;
    }

    const previousBooking = previous ?? c;
    const currentBooking = current ?? c;

    const serviceName =
      (currentBooking as any)?.service?.name ??
      (previousBooking as any)?.service?.name ??
      c.service?.name ??
      (await nameById(admin, "services", (currentBooking as any)?.service_id ?? c.service_id)) ??
      "Serviço";
    const previousEmployeeName =
      (previousBooking as any)?.employee?.name ??
      (await nameById(admin, "employees", (previousBooking as any)?.employee_id)) ??
      c.employee?.name ??
      "Profissional anterior";
    const currentEmployeeName =
      (currentBooking as any)?.employee?.name ??
      c.employee?.name ??
      (await nameById(admin, "employees", (currentBooking as any)?.employee_id ?? c.employee_id)) ??
      "Novo profissional";

    const previousDate = toDateBR((previousBooking as any)?.booking_date ?? c.booking_date);
    const previousTime = toHHMM((previousBooking as any)?.start_time ?? c.start_time);
    const currentDate = toDateBR((currentBooking as any)?.booking_date ?? c.booking_date);
    const currentTime = toHHMM((currentBooking as any)?.start_time ?? c.start_time);

    const titleByType: Record<string, string> = {
      reallocation: "Um agendamento foi realocado",
      reschedule:   "Um agendamento foi reagendado pelo cliente",
      cancellation: "Um agendamento foi cancelado",
      delay_notice: "Aviso de atraso no seu horário",
    };
    const title = titleByType[body.change_type] ?? "Atualização no seu agendamento";
    const clientName = c.client?.name ?? "Cliente";
    const previousServiceName =
      (previousBooking as any)?.service?.name ??
      (await nameById(admin, "services", (previousBooking as any)?.service_id)) ??
      serviceName;
    const message = body.change_type === "delay_notice"
      ? (body.message?.trim() ||
        `Olá, ${clientName}! O atendimento anterior de ${currentEmployeeName} atrasou e ele(a) ainda estará em intervalo no seu horário das ${currentTime} em ${c.company?.name ?? "nossa empresa"}. Fale com a recepção para esperar, remarcar ou passar para outro profissional livre.`)
      : body.change_type === "cancellation"
      ? `Agendamento cancelado: ${serviceName} — ${currentEmployeeName} — ${currentDate} às ${currentTime}.` +
        (body.reason ? ` Motivo: ${body.reason}` : "")
      : body.change_type === "reschedule"
        ? `Usuário ${clientName} reagendou serviço "${previousServiceName}", ${previousDate} ${previousTime} com profissional ${previousEmployeeName} ` +
          `para "${serviceName}", ${currentDate} ${currentTime} com profissional ${currentEmployeeName}.` +
          (body.reason ? ` Motivo: ${body.reason}` : "")
        : `Atual: ${serviceName} — ${previousEmployeeName} — ${previousDate} às ${previousTime}.\n` +
          `Realocado para: ${serviceName} — ${currentEmployeeName} — ${currentDate} às ${currentTime}.` +
          (body.reason ? ` Motivo: ${body.reason}` : "");

    // 1) Notificação in-app (sino do cliente / sino da empresa usam company_notifications)
    const { error: notifErr } = await admin.from("company_notifications").insert({
      company_id: c.company_id,
      type: `booking_${body.change_type}`,
      title,
      message,
      link: `/admin/agendamentos?bookingId=${c.id}`,
      metadata: {
        booking_id: c.id,
        client_user_id: c.client?.user_id ?? null,
        client_name: c.client?.name ?? null,
        employee_id: c.employee_id,
        change_type: body.change_type,
        reason: body.reason ?? null,
        previous: previousBooking,
        current: currentBooking,
      },
    });
    if (notifErr) {
      console.error("notif insert error:", notifErr);
      return json({ ok: false, error: notifErr.message, details: notifErr }, 500);
    }

    // 2) Mensagem direta no chat (caso o cliente esteja logado)
    if (c.client?.user_id) {
      await admin.from("chat_messages").insert({
        company_id: c.company_id,
        channel_type: "direct",
        sender_user_id: null,
        recipient_user_id: c.client.user_id,
        content: `🔔 ${title.replace("Um agendamento", "Seu agendamento")}\n${message}`,
        metadata: { booking_id: c.id, system: true, change_type: body.change_type },
      }).then(({ error }) => error && console.error("chat insert error:", error));
    }

    // 3) Notificação WhatsApp (Flow ou Evolution direta) — best-effort
    const channels = body.channels?.length ? body.channels : ["whatsapp"];
    let whatsappResult: unknown = { via: "none", ok: false, error: "channel_not_requested" };
    try {
      const clientPhone: string | null = c.client?.phone ?? null;
      if (!channels.includes("whatsapp")) {
        // canal não pedido nesta chamada
      } else if (!clientPhone) {
        whatsappResult = { via: "none", ok: false, error: "no_client_phone" };
      } else {
        const eventKey = whatsappEventByChangeType[body.change_type];
        const tpl = await loadWhatsAppTemplate(admin, c.company_id, eventKey);
        const vars = {
          client_name: c.client?.name ?? "",
          company_name: c.company?.name ?? "",
          service_name: serviceName,
          employee_name: currentEmployeeName,
          previous_employee_name: previousEmployeeName,
          previous_date: previousDate,
          previous_time: previousTime,
          date: currentDate,
          time: currentTime,
          reason: body.reason ?? "",
        };
        // delay_notice: a mensagem configurável da empresa (2296)
        // manda; template de WhatsApp é só fallback sem message.
        const text = body.message?.trim()
          ? body.message
          : tpl ? renderTemplate(tpl, vars) : `${title}\n${message}`;
        const wa = await sendWhatsApp(admin, c.company_id, clientPhone, text);
        whatsappResult = wa;
        console.log("[notify-booking-change] whatsapp:", wa);
      }
    } catch (waErr) {
      console.error("[notify-booking-change] whatsapp error (ignored):", waErr);
    }

    // 4) E-mail (Resend, mesmo remetente do send-client-confirmation)
    // — best-effort, só quando pedido em channels (delay_notice).
    let emailResult: unknown = { via: "none", ok: false, error: "channel_not_requested" };
    if (channels.includes("email")) {
      const clientEmail: string | null = c.client?.email ?? null;
      const resendKey = (Deno.env.get("RESEND_API_KEY") ?? "").trim();
      if (!clientEmail) {
        emailResult = { via: "email", ok: false, error: "no_client_email" };
      } else if (!resendKey) {
        emailResult = { via: "email", ok: false, error: "resend_not_configured" };
      } else if (!(await reserveTransactionalEmail(admin, c.company_id, clientEmail)).allowed) {
        emailResult = { via: "email", ok: false, error: "email_optin_or_addon_required" };
      } else {
        try {
          const emailRes = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${resendKey}` },
            body: JSON.stringify({
              from: "Zailom Booking <atendimento@suport-mail.booking.zailom.com>",
              to: [clientEmail],
              subject: `${title} — ${c.company?.name ?? "Zailom Booking"}`,
              text: message,
            }),
          });
          emailResult = { via: "email", ok: emailRes.ok, status: emailRes.status };
        } catch (emailErr: any) {
          console.error("[notify-booking-change] email error (ignored):", emailErr);
          emailResult = { via: "email", ok: false, error: emailErr?.message || "email_failed" };
        }
      }
    }

    // Aviso ao(s) profissional(is): realocacao avisa quem perdeu e
    // quem ganhou; reagendamento/cancelamento avisa o profissional.
    let employeeWhatsapp: unknown = { ok: false, skipped: "event_not_mapped" };
    try {
      const employeeEvent = body.change_type === "cancellation"
        ? "employee_booking_cancelled"
        : (body.change_type === "reschedule" || body.change_type === "reallocation")
          ? "employee_booking_rescheduled" : null;
      if (employeeEvent && channels.includes("whatsapp")) {
        const prevId = (previousBooking as any)?.employee_id ?? null;
        const currId = (currentBooking as any)?.employee_id ?? c.employee_id;
        const recipients = [...new Set([prevId, currId].filter(Boolean))];
        const results = [];
        for (const employeeId of recipients) {
          const isPrevious = employeeId === prevId && employeeId !== currId;
          results.push(await notifyEmployeeWhatsApp(admin, {
            companyId: c.company_id, bookingId: String(c.id),
            employeeId, eventKey: employeeEvent,
            date: String((isPrevious ? previousBooking : currentBooking)?.booking_date ?? c.booking_date ?? ""),
            time: isPrevious ? previousTime : currentTime,
            vars: {
              client_name: clientName, company_name: c.company?.name ?? "",
              service_name: serviceName,
              employee_name: isPrevious ? previousEmployeeName : currentEmployeeName,
              date: isPrevious ? previousDate : currentDate,
              time: isPrevious ? previousTime : currentTime,
              agenda_url: `https://booking.zailom.com/${encodeURIComponent(String(c.company?.slug ?? ""))}/admin/agendamentos`,
            },
          }));
        }
        employeeWhatsapp = results;
      }
    } catch (e) { console.warn("[notify-booking-change] employee whatsapp ignored:", e); }

    return json({ ok: true, whatsapp: whatsappResult, email: emailResult, employee_whatsapp: employeeWhatsapp });

  } catch (e: any) {
    console.error("notify-booking-change failed:", e);
    return json({ error: e?.message || "internal_error" }, 500);
  }
});

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
