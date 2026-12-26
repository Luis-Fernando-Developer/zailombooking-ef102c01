import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.38.4";
// Mantido dentro desta função para que o deploy pelo editor do Supabase
// não dependa de arquivos externos que não são incluídos no bundle.
type PermissionGuardResult = {
  allowed: boolean;
  userId: string;
  companyId: string;
  employeeId: string | null;
  role: string | null;
  reason?: "missing_employee" | "permission_denied";
};

async function checkEmployeePermission(
  supabase: any,
  userId: string,
  companyId: string,
  permissionCode: string,
): Promise<PermissionGuardResult> {
  const { data: employee, error: employeeError } = await supabase
    .from("employees")
    .select("id, role")
    .eq("company_id", companyId)
    .eq("user_id", userId)
    .maybeSingle();

  if (employeeError) {
    console.error("[PERMISSIONS] employee lookup failed:", employeeError);
    return { allowed: false, userId, companyId, employeeId: null, role: null, reason: "missing_employee" };
  }

  if (!employee) {
    const { data: company } = await supabase
      .from("companies")
      .select("owner_email")
      .eq("id", companyId)
      .maybeSingle();
    const { data: authUser } = await supabase.auth.admin.getUserById(userId);
    const isOwner = !!company?.owner_email && !!authUser.user?.email &&
      company.owner_email.trim().toLowerCase() === authUser.user.email.trim().toLowerCase();

    return isOwner
      ? { allowed: true, userId, companyId, employeeId: null, role: "owner" }
      : { allowed: false, userId, companyId, employeeId: null, role: null, reason: "missing_employee" };
  }

  if (employee.role === "owner") {
    return { allowed: true, userId, companyId, employeeId: employee.id, role: employee.role };
  }

  if (employee.role === "admin") {
    const { data: permission, error: permissionError } = await supabase
      .from("permissions")
      .select("code")
      .eq("code", permissionCode)
      .eq("is_active", true)
      .maybeSingle();
    if (permissionError) {
      console.error("[PERMISSIONS] catalog lookup failed:", permissionError);
      return { allowed: false, userId, companyId, employeeId: employee.id, role: employee.role, reason: "permission_denied" };
    }
    return {
      allowed: !!permission,
      userId,
      companyId,
      employeeId: employee.id,
      role: employee.role,
      ...(!permission ? { reason: "permission_denied" as const } : {}),
    };
  }

  const { data: assignment, error: assignmentError } = await supabase
    .from("employee_permissions")
    .select("permission_id, permissions!inner(code, is_active)")
    .eq("employee_id", employee.id)
    .eq("permissions.code", permissionCode)
    .eq("permissions.is_active", true)
    .maybeSingle();

  if (assignmentError) {
    console.error("[PERMISSIONS] assignment lookup failed:", assignmentError);
    return { allowed: false, userId, companyId, employeeId: employee.id, role: employee.role, reason: "permission_denied" };
  }

  return {
    allowed: !!assignment,
    userId,
    companyId,
    employeeId: employee.id,
    role: employee.role,
    ...(!assignment ? { reason: "permission_denied" as const } : {}),
  };
}

function permissionDeniedResponse(
  result: PermissionGuardResult,
  headers: Record<string, string>,
) {
  const detail = result.reason === "missing_employee"
    ? "Usuário não está vinculado a um funcionário desta empresa."
    : "Funcionário não possui a permissão necessária.";
  return new Response(JSON.stringify({
    success: false,
    error: "forbidden",
    code: "forbidden",
    permission_denied: true,
    message: detail,
    detail,
  }), {
    status: 403,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const DEFAULT_FLOW_BASE_URL = "https://api-flowbuilder.zailom.com/functions/v1/flow-api";
const REQUIRED_SCOPES = ["workspace:read", "instances:read", "bots:read"];

function toBase64Url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signJwt(payload: any, secret: string): Promise<string> {
  const header = { alg: "HS256", typ: "JWT" };
  const enc = new TextEncoder();
  const headerB64 = toBase64Url(enc.encode(JSON.stringify(header)).buffer);
  const payloadB64 = toBase64Url(enc.encode(JSON.stringify(payload)).buffer);
  const signingInput = `${headerB64}.${payloadB64}`;
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(signingInput));
  return `${signingInput}.${toBase64Url(sig)}`;
}

async function flowFetch(baseUrl: string, apiKey: string, path: string, init?: { method?: string; body?: unknown }) {
  const url = `${baseUrl.replace(/\/$/, "")}${path}`;
  try {
    const res = await fetch(url, {
      method: init?.method ?? "GET",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "x-flow-api-key": apiKey,
        "Content-Type": "application/json",
      },
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
    return { status: res.status, ok: res.ok, body: json };
  } catch (e) {
    console.error("[Flow] fetch falhou:", e);
    return { status: 0, ok: false, body: { code: "flow_unreachable" } };
  }
}

function json(body: any, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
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
  flow_unreachable: "O Zailom Flow não respondeu agora (fora do ar ou sem conexão). Tente de novo em instantes.",
  flow_members_endpoint_missing: "O Flow ainda não aceita a sincronização de membros nesta versão. As permissões ficaram salvas no Booking e serão enviadas quando o Flow atualizar.",
  not_connected: "Integração do Flow não conectada. Reprovisione a integração ou conecte uma chave nova em Integração.",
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
    return "O Flow recusou a chave da API salva (revogada, expirada ou sem permissão). Reprovisione a integração do Flow para gerar uma chave nova.";
  }
  if (!status || status >= 500) return FLOW_ERROR_MESSAGES.flow_unreachable;
  return "Não foi possível falar com a API do Flow. Tente sincronizar de novo em instantes.";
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


// ─── Membros do Flow (Booking = fonte única) ─────────────────────────────
// Contrato: docs/flow-members-contract.md. Papel derivado das permissões;
// proprietário só quem está definido como owner no Booking (quem cadastrou
// a empresa não vira membro). Sem e-mail/login -> pending_access.
const FLOW_VIEW = ["chatbot.view"];
const FLOW_EDIT = ["chatbot.edit", "chatbot.manage"];
const FLOW_ADMIN = ["chatbot.manage_instances", "whatsapp.manage", "whatsapp.connect_instance"];
function deriveFlowRole(codes: string[]): string | null {
  if (FLOW_ADMIN.some((c) => codes.includes(c))) return "admin";
  if (FLOW_EDIT.some((c) => codes.includes(c))) return "editor";
  if (FLOW_VIEW.some((c) => codes.includes(c))) return "viewer";
  return null;
}
async function buildFlowMembers(supabase: any, companyId: string) {
  const [{ data: company }, { data: employees }] = await Promise.all([
    supabase.from("companies").select("id, name, slug, customizations").eq("id", companyId).maybeSingle(),
    supabase.from("employees")
      .select("id, name, email, user_id, role, is_active, termination_effective_date")
      .eq("company_id", companyId),
  ]);
  const empIds = (employees ?? []).map((e: any) => e.id);
  const codesByEmployee = new Map<string, string[]>();
  if (empIds.length) {
    const { data: grants } = await supabase.from("employee_permissions")
      .select("employee_id, permissions!inner(code, is_active)")
      .in("employee_id", empIds).eq("permissions.is_active", true);
    for (const g of grants ?? []) {
      const code = g.permissions?.code;
      if (!code) continue;
      codesByEmployee.set(g.employee_id, [...(codesByEmployee.get(g.employee_id) ?? []), code]);
    }
  }
  const today = new Date().toISOString().slice(0, 10);
  const members: any[] = [];
  for (const e of employees ?? []) {
    const isOwner = e.role === "owner";
    const role = isOwner ? "owner" : deriveFlowRole(codesByEmployee.get(e.id) ?? []);
    if (!role) continue;
    const email = typeof e.email === "string" && e.email.includes("@") ? e.email.trim().toLowerCase() : null;
    const terminated = !!e.termination_effective_date && String(e.termination_effective_date).slice(0, 10) <= today;
    const employed = e.is_active !== false && !terminated;
    const hasLogin = !!email && !!e.user_id;
    members.push({
      employee_id: e.id,
      email,
      name: e.name ?? null,
      role,
      active: employed && hasLogin,
      access_status: !employed ? "revoked" : hasLogin ? "active" : "pending_access",
    });
  }
  const custom = (company?.customizations && typeof company.customizations === "object") ? company.customizations : {};
  const workspace = {
    name: company?.name ?? null,
    slug: company?.slug ?? null,
    logo_url: custom.logo_url || null,
    timezone: "America/Sao_Paulo",
    locale: "pt-BR",
  };
  return { workspace, members };
}
async function recordMembersState(supabase: any, companyId: string, members: any[], status: string, error: string | null) {
  // Best-effort: se a 2366 ainda não foi aplicada, o sync não quebra.
  try {
    if (members.length) {
      await supabase.from("flow_member_sync_state").upsert(members.map((m) => ({
        company_id: companyId, employee_id: m.employee_id, email: m.email,
        flow_role: m.role, active: m.active,
        status: status === "synced"
          ? (m.access_status === "pending_access" ? "pending_access" : m.active ? "synced" : "revoked")
          : (m.access_status === "pending_access" ? "pending_access" : "error"),
        last_error: error,
        last_synced_at: status === "synced" ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      })), { onConflict: "company_id,employee_id" });
    }
    await supabase.from("chatbot_integration").update({
      flow_members_sync_status: status,
      flow_members_sync_error: error,
      ...(status === "synced" ? { flow_members_synced_at: new Date().toISOString() } : {}),
    }).eq("company_id", companyId);
  } catch (e) { console.error("[Flow members] estado não gravado:", e); }
}
async function syncFlowMembers(supabase: any, companyId: string, integ: any) {
  const { workspace, members } = await buildFlowMembers(supabase, companyId);
  const pending = members.filter((m) => m.access_status === "pending_access");
  const result = await flowFetch(integ.baseUrl, integ.apiKey, "/v1/workspace/members/sync", {
    method: "POST",
    body: { company_id: companyId, workspace, members },
  });
  if (!result.ok) {
    const code = (result.status === 404 || result.status === 405)
      ? "flow_members_endpoint_missing" : (flowErrorCode(result.body) ?? "flow_unreachable");
    const message = FLOW_ERROR_MESSAGES[code] ?? flowErrorMessage(result.body, result.status);
    await recordMembersState(supabase, companyId, members, "error", message);
    return { ok: false, code, message, status: result.status, pending, members_count: members.length };
  }
  await recordMembersState(supabase, companyId, members, "synced", null);
  return {
    ok: true, code: null, pending, members_count: members.length,
    message: pending.length
      ? `Membros sincronizados. ${pending.length} pessoa(s) com permissão do Flow estão pendentes de acesso (sem e-mail de login no Booking).`
      : "Membros do Flow sincronizados a partir das permissões do Booking.",
  };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const embedSharedSecret = Deno.env.get("EMBED_SHARED_SECRET") ?? "";
    const supabaseClient = createClient(supabaseUrl, supabaseServiceRoleKey);

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ success: false, error: "unauthorized", code: "unauthorized", message: "Sua sessão expirou. Entre de novo e tente outra vez." }, 401);

    const { data: { user }, error: authError } = await supabaseClient.auth.getUser(authHeader.replace("Bearer ", ""));
    if (authError || !user) return json({ success: false, error: "unauthorized", code: "unauthorized", message: "Sua sessão expirou. Entre de novo e tente outra vez." }, 401);

    const body = await req.json();
    const { action } = body;

    async function requireSettingsPermission(companyId: string) {
      if (!companyId) return json({ success: false, error: "missing_company", code: "missing_company", message: "Empresa não informada." }, 400);
      const permission = await checkEmployeePermission(
        supabaseClient,
        user.id,
        companyId,
        "settings.manage",
      );
      if (!permission.allowed) return permissionDeniedResponse(permission, corsHeaders);
      return null;
    }

    if (["save", "disconnect", "flow-fetch", "sync", "sync-members", "save-config", "sign-embed-token", "sync-plan", "binding-get", "binding-set", "binding-delete"].includes(action)) {
      const permissionResponse = await requireSettingsPermission(body.company_id);
      if (permissionResponse) return permissionResponse;
    }

    // ─── SAVE: valida chave, verifica scopes, cacheia workspace ───────────
    if (action === "save") {
      const { company_id, api_key, base_url } = body;
      if (!company_id || !api_key) return json({ error: "Missing fields" }, 400);

      if (!isValidFlowApiKey(api_key)) {
        return json({
          error: "flow_key_invalid_format",
          code: "invalid_format",
          message: FLOW_ERROR_MESSAGES.invalid_format,
        }, 400);
      }
      const flowBase = (base_url && typeof base_url === "string" && base_url.trim()) || DEFAULT_FLOW_BASE_URL;
      const health = await flowFetch(flowBase, api_key, "/v1/health");
      if (!health.ok) {
        const code = flowErrorCode(health.body);
        return json({
          error: code ? `flow_${code}` : "flow_health_failed",
          code,
          message: code ? FLOW_ERROR_MESSAGES[code]
            : "Não foi possível validar a chave no Zailom Flow. " + flowErrorMessage(health.body, health.status),
          status: health.status,
          flow_response: health.body,
        }, 400);
      }

      const scopes: string[] = Array.isArray(health.body?.scopes) ? health.body.scopes : [];
      const missing = REQUIRED_SCOPES.filter((s) => !scopes.includes(s));
      if (missing.length > 0) {
        return json({
          error: "missing_scopes",
          message: `A chave precisa dos seguintes scopes: ${missing.join(", ")}. Gere uma nova chave no Flow com as permissões corretas.`,
          missing_scopes: missing,
          received_scopes: scopes,
        }, 403);
      }

      const ws = await flowFetch(flowBase, api_key, "/v1/workspace");
      if (!ws.ok) {
        return json({
          error: "flow_workspace_failed",
          message: "Chave válida, mas não foi possível ler o workspace.",
          status: ws.status,
          flow_response: ws.body,
        }, 400);
      }
      const workspace = ws.body?.data ?? null;

      const { error: dbError } = await supabaseClient
        .from("chatbot_integration")
        .upsert({
          company_id,
          api_key_prefix: api_key.substring(0, 12),
          flow_api_key: api_key,
          flow_api_base_url: flowBase,
          flow_workspace_data: workspace,
          flow_workspace_id: workspace?.id ?? null,
          flow_scopes: scopes,
          flow_last_synced_at: new Date().toISOString(),
          is_active: true,
          connected_at: new Date().toISOString(),
        }, { onConflict: "company_id" });

      if (dbError) throw dbError;
      return json({ success: true, workspace, scopes });
    }

    // ─── DISCONNECT ───────────────────────────────────────────────────────
    if (action === "disconnect") {
      const { company_id } = body;
      if (!company_id) return json({ error: "Missing company_id" }, 400);
      const { error: dbError } = await supabaseClient
        .from("chatbot_integration")
        .update({
          is_active: false,
          flow_api_key: null,
          api_key_prefix: null,
          flow_workspace_data: null,
          flow_workspace_id: null,
          flow_scopes: [],
          flow_selected_instance_id: null,
          flow_selected_instance_name: null,
          flow_default_bot_id: null,
          flow_default_bot_name: null,
        })
        .eq("company_id", company_id);
      if (dbError) throw dbError;
      return json({ success: true });
    }

    async function loadIntegration(company_id: string) {
      const { data, error } = await supabaseClient
        .from("chatbot_integration")
        .select("flow_api_key, flow_api_base_url, is_active")
        .eq("company_id", company_id)
        .maybeSingle();
      if (error) throw error;
      if (!data || !data.is_active || !data.flow_api_key) return null;
      if (!isValidFlowApiKey(data.flow_api_key)) {
        return { apiKey: data.flow_api_key as string, baseUrl: DEFAULT_FLOW_BASE_URL, invalidFormat: true };
      }
      return {
        apiKey: data.flow_api_key as string,
        baseUrl: (data.flow_api_base_url as string) || DEFAULT_FLOW_BASE_URL,
      };
    }

    // ─── FLOW-FETCH: proxy read-only para endpoints do Flow ───────────────
    if (action === "flow-fetch") {
      const { company_id, path } = body;
      if (!company_id || !path || typeof path !== "string" || !path.startsWith("/")) {
        return json({ error: "Missing/invalid company_id or path" }, 400);
      }
      const allowed = /^\/v1\/(health|workspace|instances(\/[a-f0-9-]+)?|bots(\/[a-f0-9-]+)?(\?.*)?)$/i;
      if (!allowed.test(path)) return json({ error: "Path not allowed" }, 400);

      const integ = await loadIntegration(company_id);
      if (!integ) return json({ success: false, error: "not_connected", code: "not_connected", message: FLOW_ERROR_MESSAGES.not_connected }, 400);
      if ((integ as any).invalidFormat) {
        return json({ error: "flow_key_invalid_format", code: "invalid_format",
          message: FLOW_ERROR_MESSAGES.invalid_format }, 400);
      }

      const result = await flowFetch(integ.baseUrl, integ.apiKey, path);
      return json(
        result.ok ? { success: true, data: result.body } : {
          error: flowErrorCode(result.body) ? `flow_${flowErrorCode(result.body)}` : "flow_error",
          code: flowErrorCode(result.body),
          message: flowErrorMessage(result.body, result.status),
          status: result.status,
          flow_response: result.body,
        },
        result.ok ? 200 : result.status,
      );
    }

    // ─── SYNC: re-consulta workspace e atualiza cache ─────────────────────
    if (action === "sync") {
      const { company_id } = body;
      if (!company_id) return json({ error: "Missing company_id" }, 400);
      const integ = await loadIntegration(company_id);
      if (!integ) return json({ success: false, error: "not_connected", code: "not_connected", message: FLOW_ERROR_MESSAGES.not_connected }, 400);
      if ((integ as any).invalidFormat) {
        return json({ error: "flow_key_invalid_format", code: "invalid_format",
          message: FLOW_ERROR_MESSAGES.invalid_format }, 400);
      }

      const [health, ws] = await Promise.all([
        flowFetch(integ.baseUrl, integ.apiKey, "/v1/health"),
        flowFetch(integ.baseUrl, integ.apiKey, "/v1/workspace"),
      ]);

      if (!health.ok) {
        const code = flowErrorCode(health.body);
        return json({ error: code ? `flow_${code}` : "flow_health_failed", code,
          message: flowErrorMessage(health.body, health.status),
          flow_response: health.body }, health.status);
      }
      const scopes: string[] = Array.isArray(health.body?.scopes) ? health.body.scopes : [];
      const workspace = ws.ok ? ws.body?.data ?? null : null;

      await supabaseClient
        .from("chatbot_integration")
        .update({
          flow_workspace_data: workspace,
          flow_workspace_id: workspace?.id ?? null,
          flow_scopes: scopes,
          flow_last_synced_at: new Date().toISOString(),
        })
        .eq("company_id", company_id);

      const membersSync = await syncFlowMembers(supabaseClient, company_id, integ);
      return json({
        success: true, workspace, scopes,
        members_sync: membersSync,
        ...(membersSync.ok ? {} : { warning: membersSync.message }),
      });
    }

    // ─── SYNC-MEMBERS: lista completa derivada das permissões ────────────
    if (action === "sync-members") {
      const { company_id } = body;
      if (!company_id) return json({ success: false, error: "missing_company", code: "missing_company", message: "Empresa não informada." }, 400);
      const integ = await loadIntegration(company_id);
      if (!integ) return json({ success: false, error: "not_connected", code: "not_connected", message: FLOW_ERROR_MESSAGES.not_connected }, 400);
      if ((integ as any).invalidFormat) {
        return json({ success: false, error: "flow_key_invalid_format", code: "invalid_format",
          message: FLOW_ERROR_MESSAGES.invalid_format }, 400);
      }
      const membersSync = await syncFlowMembers(supabaseClient, company_id, integ);
      return json(
        { success: membersSync.ok, ...membersSync, ...(membersSync.ok ? {} : { error: membersSync.code }) },
        membersSync.ok ? 200 : (membersSync.status && membersSync.status >= 400 ? membersSync.status : 502),
      );
    }

    // ─── SAVE-CONFIG: persiste instância + bot padrão selecionados ────────
    if (action === "save-config") {
      const {
        company_id,
        instance_id, instance_name,
        default_bot_id, default_bot_name,
        event_bots,
      } = body;
      if (!company_id) return json({ error: "Missing company_id" }, 400);

      const patch: Record<string, unknown> = {};
      if (instance_id !== undefined)      patch.flow_selected_instance_id   = instance_id;
      if (instance_name !== undefined)    patch.flow_selected_instance_name = instance_name;
      if (default_bot_id !== undefined)   patch.flow_default_bot_id   = default_bot_id;
      if (default_bot_name !== undefined) patch.flow_default_bot_name = default_bot_name;
      if (event_bots !== undefined && event_bots && typeof event_bots === "object") {
        patch.flow_event_bots = event_bots;
      }

      if (Object.keys(patch).length === 0) return json({ error: "no fields to update" }, 400);

      const { error: dbError } = await supabaseClient
        .from("chatbot_integration")
        .update(patch)
        .eq("company_id", company_id);
      if (dbError) throw dbError;
      return json({ success: true });
    }

    // ─── SIGN EMBED TOKEN (legado / provisionamento) ──────────────────────
    if (action === "sign-embed-token") {
      const { company_id, user_id, email, plan, limits } = body;
      if (!company_id || !user_id) return json({ error: "Missing fields" }, 400);
      if (!embedSharedSecret) return json({ error: "EMBED_SHARED_SECRET not configured" }, 500);

      const { data: company } = await supabaseClient
        .from("companies").select("slug, name").eq("id", company_id).maybeSingle();
      const slug = company?.slug || company_id;

      let tier = "starter";
      if (plan === "professional" || plan === "pro") tier = "pro";
      else if (plan === "enterprise" || plan === "business") tier = "business";

      const currentLimits = {
        max_chatbots: limits?.chatbots ?? (tier === "business" ? 100 : tier === "pro" ? 3 : 1),
        max_messages: limits?.messages ?? (tier === "business" ? 1000000 : tier === "pro" ? 5000 : 700),
        max_integrations: limits?.integrations ?? (tier === "business" ? 100 : tier === "pro" ? 3 : 1),
      };
      const now = Math.floor(Date.now() / 1000);
      const token = await signJwt({
        iss: "zailom-booking", aud: "zailom-flow-api", sub: email, user_email: email,
        company_id, workspace_slug: slug, exp: now + 3600 * 24,
        plan_tier: tier, metadata: currentLimits, iat: now,
      }, embedSharedSecret);
      return json({ token, builder_base_url: "https://flow-builder.zailom.com", sync_required: false });
    }

    // ─── SYNC PLAN (legado) ───────────────────────────────────────────────
    if (action === "sync-plan") {
      const { company_id, plan, limits } = body;
      if (!company_id) return json({ error: "Missing company_id" }, 400);
      if (!embedSharedSecret) return json({ error: "EMBED_SHARED_SECRET not configured" }, 500);
      let tier = "starter";
      const p = (plan || "").toLowerCase();
      if (p.includes("professional") || p.includes("pro")) tier = "pro";
      else if (p.includes("enterprise") || p.includes("business")) tier = "business";
      const syncLimits = {
        max_chatbots: limits?.chatbots ?? (tier === "business" ? 100 : tier === "pro" ? 3 : 1),
        max_messages: limits?.messages ?? (tier === "business" ? 1000000 : tier === "pro" ? 5000 : 700),
        max_integrations: limits?.integrations ?? (tier === "business" ? 100 : tier === "pro" ? 3 : 1),
      };
      const now = Math.floor(Date.now() / 1000);
      const token = await signJwt({ iss: "zailom-booking", iat: now, exp: now + 3600 }, embedSharedSecret);
      const targetUrl = "https://fwoescubnnagdvwasbjl.supabase.co/functions/v1/sync-embed-plan";
      const flowResponse = await fetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ company_id, source: "booking", tier, limits: syncLimits }),
      });
      const result = await flowResponse.json();
      return json({ success: flowResponse.ok, result }, flowResponse.status);
    }

    // ─── SHARED WHATSAPP BOT BINDING (Booking ↔ Flow) ────────────────────
    if (["binding-get", "binding-set", "binding-delete"].includes(action)) {
      const { company_id, instance_name, bot_public_id } = body;
      if (!company_id || !instance_name || typeof instance_name !== "string") {
        return json({ error: "Missing company_id or instance_name" }, 400);
      }
      if (instance_name.length > 200) return json({ error: "Invalid instance_name" }, 400);
      const { data: ownedInstance, error: instanceLookupError } = await supabaseClient
        .from("whatsapp_instances")
        .select("id")
        .eq("company_id", company_id)
        .eq("instance_name", instance_name)
        .maybeSingle();
      if (instanceLookupError) return json({ error: "instance_lookup_failed" }, 500);
      if (!ownedInstance) return json({ error: "instance_not_owned_by_company" }, 403);
      if (action === "binding-set" && (!bot_public_id || typeof bot_public_id !== "string")) {
        return json({ error: "Missing bot_public_id" }, 400);
      }
      if (!embedSharedSecret) return json({ error: "EMBED_SHARED_SECRET not configured" }, 500);

      const now = Math.floor(Date.now() / 1000);
      const token = await signJwt({
        iss: "zailom-booking",
        aud: "zailom-flow-api",
        sub: user.email ?? user.id,
        company_id,
        exp: now + 300,
        iat: now,
      }, embedSharedSecret);

      const flowResponse = await fetch("https://fwoescubnnagdvwasbjl.supabase.co/functions/v1/booking-whatsapp-binding", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          action: action === "binding-get" ? "get" : action === "binding-set" ? "set" : "delete",
          company_id,
          instance_name,
          ...(action === "binding-set" ? { bot_public_id } : {}),
        }),
      });
      const raw = await flowResponse.text();
      let result: any = null;
      try { result = raw ? JSON.parse(raw) : null; } catch { result = { raw }; }
      if (!flowResponse.ok) return json({ error: result?.error || "flow_binding_error", details: result }, flowResponse.status);
      return json({ success: true, ...(result ?? {}) });
    }

    return json({ success: false, error: "invalid_action", code: "invalid_action", message: "Ação inválida para a integração do Flow." }, 400);
  } catch (error) {
    console.error("Error:", error);
    return json({ success: false, error: "flow_internal_error", code: "flow_internal_error",
      message: "Não foi possível concluir a operação com o Flow agora. Tente de novo em instantes." }, 500);
  }
});