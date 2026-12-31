import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { checkEmployeePermission, permissionDeniedResponse } from '../_shared/employee-permissions.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// ============================================================================
// WhatsApp helpers (inlined from _shared/notify-whatsapp.ts porque o deploy
// via Supabase Dashboard não empacota pastas irmãs).
// ============================================================================
const WA_BASE = (Deno.env.get("WA_SERVICE_BASE_URL") ?? "https://wa.zailom.com").replace(/\/$/, "");

const legacyTemplateEventKeys: Record<string, string[]> = {
  booking_pending: ['booking.created'],
  booking_confirmed: ['booking.confirmed', 'booking.created'],
  booking_cancelled: ['booking.cancelled'],
  booking_rescheduled: ['booking.rescheduled'],
  booking_reminder: ['booking.reminder'],
};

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
  const fallback = rows.find((row) => row.enabled !== false);
  return fallback?.template ?? null;
}

function eventKeyForCreatedBooking(status: string): string {
  if (status === 'pending') return 'booking_pending';
  if (status === 'cancelled' || status === 'canceled') return 'booking_cancelled';
  if (status === 'completed') return 'booking_completed';
  if (status === 'no_show') return 'booking_no_show';
  return 'booking_confirmed';
}

function defaultBookingMessage(eventKey: string, vars: Record<string, string>): string {
  const line = `📋 Serviço: ${vars.service_name}\n👤 Profissional: ${vars.employee_name}\n📅 Data: ${vars.date}\n⏰ Horário: ${vars.time}`;
  if (eventKey === 'booking_pending') {
    return `⏳ Olá ${vars.client_name}! Recebemos sua solicitação em *${vars.company_name}*. O agendamento está *pendente* de confirmação.\n\n${line}`;
  }
  if (eventKey === 'booking_cancelled') {
    return `❌ Olá ${vars.client_name}, seu agendamento em *${vars.company_name}* foi *cancelado*.\n\n${line}`;
  }
  if (eventKey === 'booking_completed') {
    return `🎉 Olá ${vars.client_name}! Seu atendimento em *${vars.company_name}* foi concluído. Obrigado pela preferência!\n\n${line}`;
  }
  if (eventKey === 'booking_no_show') {
    return `⚠️ Olá ${vars.client_name}, registramos que você não compareceu ao agendamento em *${vars.company_name}*.\n\n${line}`;
  }
  return `✅ Olá ${vars.client_name}! Seu agendamento em *${vars.company_name}* foi *confirmado*.\n\n${line}`;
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

async function sendWhatsApp(supabase: any, companyId: string, to: string, message: string) {
  const { data: reserved } = await supabase.rpc("whatsapp_reserve_message", { p_company: companyId });
  if (reserved !== true) return { via: "none", ok: false, error: "message_limit_reached" } as any;
  const result:any = await sendWhatsAppInner(supabase, companyId, to, message);
  if (!result?.ok) await supabase.rpc("whatsapp_release_message", { p_company: companyId });
  return result;
}
async function sendWhatsAppInner(supabase: any, companyId: string, to: string, message: string) {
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

const normalizeTime = (value: string | null | undefined): string | null => {
  if (!value) return null
  const rawValue = String(value).trim()
  const loosePlainTimeMatch = rawValue.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/)
  if (loosePlainTimeMatch?.[1] && loosePlainTimeMatch?.[2]) {
    const hour = Number(loosePlainTimeMatch[1])
    const minute = Number(loosePlainTimeMatch[2])
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return `${String(hour).padStart(2, '0')}:${loosePlainTimeMatch[2]}`
    }
  }
  const isoTimeMatch = rawValue.match(/T(\d{2}:\d{2})(?::\d{2})?/)
  if (isoTimeMatch?.[1]) return isoTimeMatch[1]
  const zonedIsoTimeMatch = rawValue.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/)
  if (zonedIsoTimeMatch) {
    const parsedDate = new Date(rawValue)
    if (!Number.isNaN(parsedDate.getTime())) {
      return new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZone: 'America/Sao_Paulo',
      }).format(parsedDate)
    }
  }
  const plainTimeMatch = rawValue.match(/^(\d{2}:\d{2})(?::\d{2})?/)
  return plainTimeMatch?.[1] ?? null
}

const normalizeDate = (value: string | null | undefined): string | null => {
  if (!value) return null
  const rawValue = String(value).trim()
  const isoWithTimeMatch = rawValue.match(/^(\d{4})-(\d{2})-(\d{2})T/)
  const isoDateMatch = rawValue.match(/^(\d{4})[-/](\d{2})[-/](\d{2})$/)
  const brDateMatch = rawValue.match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/)
  const dateMatch = isoWithTimeMatch ?? isoDateMatch

  const normalized = brDateMatch
    ? { year: brDateMatch[3], month: brDateMatch[2], day: brDateMatch[1] }
    : dateMatch
      ? { year: dateMatch[1], month: dateMatch[2], day: dateMatch[3] }
      : null
  if (!normalized) return null

  const parsedDate = new Date(Date.UTC(Number(normalized.year), Number(normalized.month) - 1, Number(normalized.day)))
  if (
    parsedDate.getUTCFullYear() !== Number(normalized.year) ||
    parsedDate.getUTCMonth() !== Number(normalized.month) - 1 ||
    parsedDate.getUTCDate() !== Number(normalized.day)
  ) {
    return null
  }

  return `${normalized.year}-${normalized.month}-${normalized.day}`
}

const slotsContainTime = (
  rows: Array<{ slot: string | null; reason: string | null }> | null | undefined,
  time: string,
) => {
  const slots = (rows ?? [])
    .filter((row) => row.slot)
    .map((row) => String(row.slot).substring(0, 5))

  return {
    available: slots.includes(time),
    slots,
    reason: slots.length === 0 ? rows?.[0]?.reason ?? 'no_slots' : null,
  }
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const supabaseClient = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    )

    const authHeader = req.headers.get('Authorization') ?? ''
    const jwt = authHeader.replace('Bearer ', '')
    if (!jwt) {
      return new Response(JSON.stringify({ error: 'missing_authorization' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 401,
      })
    }

    const { data: { user }, error: authError } = await supabaseClient.auth.getUser(jwt)
    if (authError || !user) {
      return new Response(JSON.stringify({ error: 'invalid_token' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 401,
      })
    }

    const body = await req.json()
    console.log('[ADMIN_CREATE_BOOKING] Request body:', body)

    const {
      company_id,
      service_id,
      combo_id,
      combo_items,
      employee_id,
      booking_date,
      booking_time,
      duration_minutes,
      price,
      client_name,
      client_email,
      client_phone,
      client_id: client_id_input,
      client_password,
      is_new_client,
      payment_status: payment_status_input,
      booking_status: booking_status_input,
      cancellation_policy_accepted,
    } = body

    if (!company_id) {
      return new Response(JSON.stringify({ error: 'company_id obrigatório' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 400,
      })
    }

    const permission = await checkEmployeePermission(
      supabaseClient,
      user.id,
      company_id,
      'bookings.create',
    )
    if (!permission.allowed) return permissionDeniedResponse(permission, corsHeaders)

    const allowedPaymentStatuses = ['pending', 'confirmed', 'paid', 'refunded', 'failed']
    // Enum booking_status não tem 'canceled' (1 L): aceita na entrada, grava 'cancelled'.
    const allowedBookingStatuses = ['pending', 'confirmed', 'cancelled', 'completed', 'no_show']
    const paymentStatus = allowedPaymentStatuses.includes(String(payment_status_input))
      ? String(payment_status_input)
      : 'pending'
    const bookingStatusInput = String(booking_status_input) === 'canceled' ? 'cancelled' : String(booking_status_input)
    const bookingStatus = allowedBookingStatuses.includes(bookingStatusInput)
      ? bookingStatusInput
      : 'confirmed'

    let clientId = client_id_input || null

    // Se já recebeu client_id direto (fluxo BookingPaymentDialog), usa sem buscar
    if (clientId) {
      // Nada a fazer — clientId já está definido
    } else if (is_new_client) {
      const { data: authData, error: authError } = await supabaseClient.auth.admin.createUser({
        email: client_email,
        password: client_password || '123456',
        email_confirm: true,
        user_metadata: { name: client_name }
      })

      if (authError) throw authError

      const { error: clientError } = await supabaseClient
        .from('clients')
        .insert({
          id: authData.user.id,
          company_id,
          name: client_name,
          email: client_email,
          phone: client_phone
        })

      if (clientError) throw clientError
      clientId = authData.user.id
    } else {
      const { data: clientData, error: clientError } = await supabaseClient
        .from('clients')
        .select('id')
        .eq('company_id', company_id)
        .eq('email', client_email)
        .maybeSingle()

      if (clientError || !clientData) throw new Error('Cliente não encontrado')
      clientId = clientData.id
    }

    const normalizedBookingDate = normalizeDate(booking_date)
    if (!normalizedBookingDate) throw new Error('Data do agendamento inválida')

    const normalizedBookingTime = normalizeTime(booking_time)
    if (!normalizedBookingTime) throw new Error('Horário do agendamento inválido')

    // Preço/duração são derivados do banco, nunca do payload: combo
    // soma as durações atuais dos itens e usa o preço do combo; serviço
    // usa preço/duração cadastrados. Combo grava service_id null (padrão
    // da landing) e a disponibilidade usa o primeiro item.
    let effectiveServiceId: string | null = service_id ?? null
    let availabilityServiceId: string | null = service_id ?? null
    let effectiveDuration = Number(duration_minutes) || 0
    let effectivePrice = Number(price) || 0
    let offeringName = ''
    if (combo_id) {
      const { data: combo, error: comboErr } = await supabaseClient
        .from('service_combos')
        .select('id, name, price, total_duration_minutes, items:service_combo_items(service_id)')
        .eq('id', combo_id).eq('company_id', company_id).eq('is_active', true)
        .maybeSingle()
      if (comboErr) throw comboErr
      const itemIds = ((combo as any)?.items ?? []).map((i: any) => i.service_id).filter(Boolean)
      if (!combo || itemIds.length === 0) throw new Error('Combo não encontrado ou sem serviços.')
      const { data: itemServices, error: itemErr } = await supabaseClient
        .from('services').select('id, duration_minutes').in('id', itemIds)
      if (itemErr) throw itemErr
      const sum = (itemServices ?? []).reduce((acc: number, sv: any) => acc + (Number(sv.duration_minutes) || 0), 0)
      effectiveDuration = sum > 0 ? sum : (Number((combo as any).total_duration_minutes) || 0)
      if (effectiveDuration <= 0) throw new Error('Combo sem duração válida.')
      effectivePrice = Number((combo as any).price) || 0
      offeringName = (combo as any).name ?? ''
      effectiveServiceId = null
      availabilityServiceId = itemIds[0]
    } else if (service_id) {
      const { data: service, error: serviceErr } = await supabaseClient
        .from('services').select('id, name, price, duration_minutes')
        .eq('id', service_id).eq('company_id', company_id).eq('is_active', true)
        .maybeSingle()
      if (serviceErr) throw serviceErr
      if (!service) throw new Error('Serviço não encontrado.')
      effectiveDuration = Number((service as any).duration_minutes) || effectiveDuration
      effectivePrice = Number((service as any).price) || 0
      offeringName = (service as any).name ?? ''
    } else {
      throw new Error('Selecione um serviço ou combo.')
    }

    // Gate único de disponibilidade: mesma fonte usada pelo GET de slots.
    const { data: availabilityRows, error: gateErr } = await supabaseClient.rpc('get_available_slots', {
      p_company: company_id,
      p_employee: employee_id,
      p_service: availabilityServiceId,
      p_date: normalizedBookingDate,
      p_ignore_min_advance: true,
    })
    if (gateErr) throw gateErr
    const availability = slotsContainTime(
      availabilityRows as Array<{ slot: string | null; reason: string | null }> | null,
      normalizedBookingTime,
    )
    if (!availability.available) {
      throw new Error(`Horário indisponível (${availability.reason ?? 'slot_not_returned_by_get_available_slots'}). Slots disponíveis: ${availability.slots.join(', ') || 'nenhum'}`)
    }

    // Combo dura mais que o primeiro serviço: confere sobreposição da
    // duração inteira contra agendamentos ativos do profissional.
    {
      const startMs = new Date(`${normalizedBookingDate}T${normalizedBookingTime}:00-03:00`).getTime()
      const endMs = startMs + effectiveDuration * 60000
      const { data: overlapping, error: overlapErr } = await supabaseClient
        .from('bookings')
        .select('id, start_time, end_time, booking_status')
        .eq('company_id', company_id).eq('employee_id', employee_id)
        .lt('start_time', new Date(endMs).toISOString())
        .gt('end_time', new Date(startMs).toISOString())
        .not('booking_status', 'in', '(cancelled,no_show)')
        .limit(1)
      if (overlapErr) throw overlapErr
      if ((overlapping ?? []).length > 0) {
        throw new Error('Horário indisponível para a duração completa deste serviço/combo. Escolha outro horário.')
      }
    }


    // bookings.start_time / end_time são timestamptz — precisam ser construídos
    // a partir de booking_date + HH:MM no fuso America/Sao_Paulo (-03:00).
    const startIso = `${normalizedBookingDate}T${normalizedBookingTime}:00-03:00`
    const endIso = new Date(
      new Date(startIso).getTime() + effectiveDuration * 60000
    ).toISOString()

    const { data: bookingData, error: bookingError } = await supabaseClient
      .from('bookings')
      .insert({
        company_id,
        client_id: clientId,
        service_id: effectiveServiceId,
        combo_id: combo_id ?? null,
        employee_id,
        booking_date: normalizedBookingDate,
        booking_time: `${normalizedBookingTime}:00`,
        start_time: startIso,
        end_time: endIso,
        duration_minutes: effectiveDuration,
        price: effectivePrice,
        total_price: effectivePrice,
        booking_status: bookingStatus,
        payment_status: paymentStatus,
        created_source: 'business_panel'
      })
      .select()
      .single()

    if (bookingError) throw bookingError
    if (cancellation_policy_accepted === true && bookingData?.id) {
      await supabaseClient.rpc('record_booking_policy_acceptance', {
        p_booking_id: bookingData.id, p_source: 'manual', p_email: client_email ?? null,
      }).then(({ error }: any) => { if (error) console.warn('[policy] aceite manual:', error.message) })
    }

    // WhatsApp notification (best-effort) --------------------------------
    let waDebug: any = { attempted: false }
    try {
      const [{ data: clientRow }, { data: companyRow }, { data: serviceRow }, { data: employeeRow }] = await Promise.all([
        supabaseClient.from('clients').select('name, phone').eq('id', clientId).maybeSingle(),
        supabaseClient.from('companies').select('name').eq('id', company_id).maybeSingle(),
        supabaseClient.from('services').select('name').eq('id', service_id).maybeSingle(),
        supabaseClient.from('employees').select('name').eq('id', employee_id).maybeSingle(),
      ])
      // Fallback: se o cliente já existia mas não tinha telefone salvo, usa o do payload
      let phone = ((clientRow as any)?.phone as string | undefined) || (client_phone as string | undefined)
      if (phone && !((clientRow as any)?.phone) && clientId) {
        // persiste pra próximas notificações
        await supabaseClient.from('clients').update({ phone }).eq('id', clientId)
      }
      waDebug = { attempted: true, phone_found: !!phone, phone_source: (clientRow as any)?.phone ? 'clients_table' : (phone ? 'payload' : 'none') }
      if (phone) {
        const [y, m, d] = normalizedBookingDate.split('-')
        const dateBR = `${d}/${m}/${y}`
        const vars = {
          client_name: (clientRow as any)?.name ?? client_name ?? '',
          company_name: (companyRow as any)?.name ?? '',
          service_name: offeringName || ((serviceRow as any)?.name ?? ''),
          employee_name: (employeeRow as any)?.name ?? '',
          date: dateBR,
          time: normalizedBookingTime,
        }
        const eventKey = eventKeyForCreatedBooking(bookingStatus)
        const tpl = await loadWhatsAppTemplate(supabaseClient as any, company_id, eventKey)
        const defaultMsg = defaultBookingMessage(eventKey, vars)
        const text = tpl ? renderTemplate(tpl, vars) : defaultMsg
        const wa = await sendWhatsApp(supabaseClient as any, company_id, phone, text)
        console.log('[admin-create-booking] whatsapp:', JSON.stringify(wa))
        waDebug = { ...waDebug, event_key: eventKey, template_used: !!tpl, result: wa }
      } else {
        console.warn('[admin-create-booking] cliente sem telefone; whatsapp não enviado. clientId=', clientId)
      }
    } catch (waErr: any) {
      console.error('[admin-create-booking] whatsapp error (ignored):', waErr?.message ?? waErr)
      waDebug = { ...waDebug, error: waErr?.message ?? String(waErr) }
    }


    return new Response(JSON.stringify({ success: true, booking: bookingData, whatsapp: waDebug }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 200,
    })
  } catch (error: any) {
    console.error('[ADMIN_CREATE_BOOKING] Error:', error.message)
    return new Response(JSON.stringify({ error: error.message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 400,
    })
  }
})