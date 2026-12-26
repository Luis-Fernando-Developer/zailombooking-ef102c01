import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.38.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// ─── JWT HS256 helper (necessário para o builder-flow-api) ───────────────────
function toBase64Url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signProvisionJwt(secret: string, company_id?: string, email?: string): Promise<string> {
  const header = { alg: "HS256", typ: "JWT" };
  const now = Math.floor(Date.now() / 1000);
  const payload: any = {
    iss: "zailom-booking", 
    aud: "zailom-flow-api",
    purpose: "provision",
    iat: now,
    exp: now + 300, 
  };

  if (company_id) payload.company_id = company_id;
  if (email) payload.email = email;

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

// A Flow API só aceita chave nova zf_live_ + 64 hex. Chave legada (ex.:
// tmk_...) gravada por cima de uma válida quebrava sync/envio com 401 cru.
const FLOW_API_KEY_RX = /^zf_live_[0-9a-f]{64}$/i;
function isValidFlowApiKey(key: unknown): boolean {
  return typeof key === "string" && FLOW_API_KEY_RX.test(key.trim());
}
function flowKeyFormatLabel(key: unknown): string {
  if (typeof key !== "string" || !key.trim()) return "ausente";
  if (key.startsWith("tmk_")) return "legada (tmk_)";
  if (key.startsWith("zf_live_")) return "zf_live_ com tamanho/formato inválido";
  return "formato desconhecido";
}
function pickString(...values: unknown[]): string | null {
  for (const v of values) if (typeof v === "string" && v.trim()) return v.trim();
  return null;
}
function pickScopes(...values: unknown[]): string[] | null {
  for (const v of values) {
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v as string[];
    if (typeof v === "string" && v.trim()) return v.split(/[\s,]+/).filter(Boolean);
  }
  return null;
}

function flowProvisionErrorPt(status: number, code: string | null): string {
  if (code === "flow_owner_required" || status === 422)
    return "Defina o proprietário da empresa no Booking antes de provisionar o Flow: sem proprietário, o workspace fica sem membro humano e quem cadastrou a empresa não vira dono.";
  if (status === 401 || status === 403)
    return "O Flow recusou o provisionamento (segredo/chave recusado ou sem permissão). Confira a configuração da integração e tente de novo.";
  if (!status || status >= 500)
    return "O Zailom Flow não respondeu agora (fora do ar ou sem conexão). Tente de novo em instantes.";
  return "O Flow recusou o provisionamento. Confira os dados da empresa e tente de novo.";
}
// Booking = fonte única: proprietário só o definido como owner; membros
// derivados das permissões (contrato em docs/flow-members-contract.md).
async function buildFlowMembers(supabase: any, companyId: string) {
  const [{ data: company }, { data: employees }] = await Promise.all([
    supabase.from("companies").select("id, name, slug, customizations").eq("id", companyId).maybeSingle(),
    supabase.from("employees").select("id, name, email, user_id, role, is_active, termination_effective_date").eq("company_id", companyId),
  ]);
  const ids = (employees ?? []).map((e: any) => e.id);
  const codes = new Map<string, string[]>();
  if (ids.length) {
    const { data: grants } = await supabase.from("employee_permissions")
      .select("employee_id, permissions!inner(code, is_active)")
      .in("employee_id", ids).eq("permissions.is_active", true);
    for (const g of grants ?? []) if (g.permissions?.code)
      codes.set(g.employee_id, [...(codes.get(g.employee_id) ?? []), g.permissions.code]);
  }
  const today = new Date().toISOString().slice(0, 10);
  const members: any[] = [];
  let owner: any = null;
  for (const e of employees ?? []) {
    const c = codes.get(e.id) ?? [];
    const role = e.role === "owner" ? "owner"
      : ["chatbot.manage_instances", "whatsapp.manage", "whatsapp.connect_instance"].some((x) => c.includes(x)) ? "admin"
      : ["chatbot.edit", "chatbot.manage"].some((x) => c.includes(x)) ? "editor"
      : c.includes("chatbot.view") ? "viewer" : null;
    if (!role) continue;
    const email = typeof e.email === "string" && e.email.includes("@") ? e.email.trim().toLowerCase() : null;
    const employed = e.is_active !== false &&
      !(e.termination_effective_date && String(e.termination_effective_date).slice(0, 10) <= today);
    const hasLogin = !!email && !!e.user_id;
    const member = { employee_id: e.id, email, name: e.name ?? null, role,
      active: employed && hasLogin,
      access_status: !employed ? "revoked" : hasLogin ? "active" : "pending_access" };
    members.push(member);
    if (role === "owner" && employed) owner = member;
  }
  const custom = (company?.customizations && typeof company.customizations === "object") ? company.customizations : {};
  return {
    company,
    owner,
    members,
    workspace: { name: company?.name ?? null, slug: company?.slug ?? null,
      logo_url: custom.logo_url || null, timezone: "America/Sao_Paulo", locale: "pt-BR" },
  };
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { 
      headers: {
        ...corsHeaders,
        "Access-Control-Max-Age": "86400",
      } 
    });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const internalProvisionSecret = Deno.env.get("INTERNAL_PROVISION_SECRET") ?? "";
    const embedSharedSecret = Deno.env.get("EMBED_SHARED_SECRET") ?? "";

    console.log("[Provisioning] Iniciando processo...");
    
    // URL da API do Flow Builder (projeto fwoescubnnagdvwasbjl)
    const flowBaseUrl = "https://fwoescubnnagdvwasbjl.supabase.co";

    const supabaseClient = createClient(supabaseUrl, supabaseServiceRoleKey);

    // 1. Validar Autenticação/Origem
    const authHeader = req.headers.get("Authorization");
    let isAuthorized = false;

    if (authHeader?.startsWith("Bearer ")) {
      const token = authHeader.substring(7);

      if ((internalProvisionSecret !== "" && token === internalProvisionSecret) || 
          (embedSharedSecret !== "" && token === embedSharedSecret) ||
          (supabaseServiceRoleKey !== "" && token === supabaseServiceRoleKey)) {
        isAuthorized = true;
      } else {
        try {
          const { data: { user }, error: authError } = await supabaseClient.auth.getUser(token);
          if (!authError && user) {
            const { data: superAdmin } = await supabaseClient
              .from("super_admins")
              .select("*")
              .eq("user_id", user.id)
              .maybeSingle();

            const isActive = superAdmin?.active ?? superAdmin?.is_active;
            if (superAdmin && isActive !== false) {
              isAuthorized = true;
            } else {
              // Reprovisionar pela tela da empresa: proprietário definido ou
              // quem gerencia configurações/chatbot daquela empresa.
              const peek = await req.clone().json().catch(() => ({} as any));
              const cid = peek?.company_id;
              if (cid) {
                const { data: emp } = await supabaseClient.from("employees")
                  .select("id, role").eq("company_id", cid).eq("user_id", user.id).maybeSingle();
                if (emp?.role === "owner") isAuthorized = true;
                else if (emp) {
                  const { data: grants } = await supabaseClient.from("employee_permissions")
                    .select("permissions!inner(code, is_active)").eq("employee_id", emp.id)
                    .eq("permissions.is_active", true)
                    .in("permissions.code", ["settings.manage", "chatbot.manage", "chatbot.manage_instances"]);
                  isAuthorized = (grants ?? []).length > 0;
                }
              }
            }
          }
        } catch (e) {
          console.error("[Provisioning] Erro na validação do token:", e);
        }
      }
    }

    if (!isAuthorized) {
      return new Response(JSON.stringify({ success: false, error: "forbidden", code: "forbidden", message: "Seu acesso não permite provisionar o Flow desta empresa." }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const reqBody = await req.json();
    const { plan_id } = reqBody;
    const company_id = reqBody.company_id;
    const reprovision = reqBody.reprovision === true;
    // Dados vêm do Booking (fonte única), não do cliente: proprietário
    // definido vira owner; sem proprietário, email=null e workspace sem
    // membro humano (nunca o e-mail de quem cadastrou).
    const flowMembers = company_id ? await buildFlowMembers(supabaseClient, company_id) : null;
    const ownerMember = flowMembers?.owner ?? null;
    const email = ownerMember?.access_status === "active" ? ownerMember.email : null;
    const slug = flowMembers?.company?.slug || reqBody.slug;
    const display_name = flowMembers?.company?.name || reqBody.display_name;
    const full_name = ownerMember?.name || reqBody.full_name;

    // O Booking envia o UUID real do plano. Resolve o nome/tier no banco
    // para que Starter -> starter, Professional -> pro e Enterprise -> business.
    let embed_plan_tier = 'starter';
    if (plan_id) {
      const { data: selectedPlan } = await supabaseClient
        .from("subscription_plans")
        .select("id, name, builder_tier")
        .eq("id", plan_id)
        .maybeSingle();

      const planName = String(selectedPlan?.name ?? plan_id).toLowerCase();
      const builderTier = String(selectedPlan?.builder_tier ?? "").toLowerCase();

      if (
        builderTier === "business" ||
        builderTier === "enterprise" ||
        planName.includes("enterprise") ||
        planName.includes("business")
      ) {
        embed_plan_tier = 'business';
      } else if (
        builderTier === "pro" ||
        builderTier === "professional" ||
        planName.includes("professional") ||
        planName.includes("pro")
      ) {
        embed_plan_tier = 'pro';
      }
    }

    if (!slug || !company_id) {
      return new Response(JSON.stringify({ success: false, error: "missing_company", code: "missing_company", message: "Empresa não informada para provisionar o Flow." }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Booking é a fonte de verdade do domínio e do hash da senha empresarial.
    // O hash bcrypt é transferido entre os servidores; senha em texto puro nunca é enviada.
    const { data: companyDomain, error: domainLookupError } = await supabaseClient
      .from("companies")
      .select("booking_url_type, booking_subdomain, custom_domain, custom_domain_status, flow_custom_domain_status")
      .eq("id", company_id)
      .maybeSingle();
    if (domainLookupError) throw new Error("Falha ao consultar domínio da empresa: " + domainLookupError.message);

    const { data: ownerCredential, error: credentialLookupError } = await supabaseClient
      .from("employees")
      .select("password_hash")
      .eq("company_id", company_id)
      .eq("role", "owner")
      .eq("is_active", true)
      .maybeSingle();
    if (credentialLookupError) throw new Error("Falha ao consultar credencial do proprietário: " + credentialLookupError.message);
    const ownerPasswordHash = String(ownerCredential?.password_hash || "");
    const validPasswordHash = /^\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$/.test(ownerPasswordHash)
      ? ownerPasswordHash
      : null;

    let flowAccessHost: string | null = null;
    let flowDomainType = "platform";
    let flowDomainVerified = false;
    const bookingUrlType = String(companyDomain?.booking_url_type || "path").toLowerCase();

    if (bookingUrlType === "subdomain") {
      const subdomain = String(companyDomain?.booking_subdomain || "")
        .toLowerCase()
        .replace(/\.zailom\.com$/, "")
        .trim();
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) {
        throw new Error("A empresa está configurada com URL por subdomínio, mas booking_subdomain está ausente ou inválido.");
      }
      flowAccessHost = `flow-${subdomain}.zailom.com`;
    } else if (bookingUrlType === "custom_domain") {
      const customDomain = String(companyDomain?.custom_domain || "")
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/\/$/, "");
      if (!customDomain) {
        throw new Error("A empresa está configurada com domínio próprio, mas custom_domain está vazio.");
      }
      flowAccessHost = "flow." + customDomain;
      flowDomainType = "custom";
      flowDomainVerified = companyDomain?.flow_custom_domain_status === "verified";
    } else {
      const pathSlug = String(slug || "").trim().toLowerCase();
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(pathSlug)) {
        throw new Error("Slug interno inválido para gerar o domínio do Flow.");
      }
      flowAccessHost = `flow-${pathSlug}.zailom.com`;
    }

    let limits = {
      max_chatbots: 1,
      max_messages: 700,
      max_integrations: 1,
    };

    if (embed_plan_tier === "pro") {
      limits = {
        max_chatbots: 3,
        max_messages: 5000,
        max_integrations: 3,
      };
    } else if (embed_plan_tier === "business") {
      limits = {
        max_chatbots: 100,
        max_messages: 1000000,
        max_integrations: 100,
      };
    }

    console.log(`[Provisioning] Invocado para empresa ${company_id} (${slug}), proprietário ${ownerMember ? "definido" : "não definido"}`);
    
    if (!embedSharedSecret) {
      return new Response(JSON.stringify({ success: false, error: "Configuração incompleta: EMBED_SHARED_SECRET faltando.", message: "Configuração incompleta: EMBED_SHARED_SECRET faltando no Booking." }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const provisionToken = await signProvisionJwt(embedSharedSecret, company_id, email ?? undefined);
    const targetUrl = `${flowBaseUrl}/functions/v1/provision-account`;

    // Helper for logging integration
    const logIntegration = async (direction: string, endpoint: string, request: any, response: any, status: number) => {
      try {
        const stripSecrets = (value: any): any => {
          if (!value || typeof value !== "object") return value;
          if (Array.isArray(value)) return value.map(stripSecrets);
          return Object.fromEntries(Object.entries(value)
            .filter(([key]) => !["password", "password_hash", "api_key", "flow_api_key"].includes(key))
            .map(([key, v]) => [key, stripSecrets(v)]));
        };
        const safeRequest = stripSecrets(request);
        const safeResponse = stripSecrets(response);
        await supabaseClient.from("integration_logs").insert({
          company_id,
          direction,
          endpoint,
          request_payload: safeRequest,
          response_payload: safeResponse,
          status_code: status,
          system: "zailom-flow"
        });
      } catch (logErr) {
        console.error("Failed to log integration:", logErr);
      }
    };

    const flowPayload = {
      email,
      owner: ownerMember,
      members: flowMembers?.members ?? [],
      workspace: flowMembers?.workspace ?? null,
      rotate_api_key: true,
      reprovision,
      ...(validPasswordHash ? { password_hash: validPasswordHash } : {}),
      display_name: full_name || display_name || slug,
      // Nome do workspace no Flow = nome da empresa, nunca e-mail da pessoa.
      company_name: flowMembers?.company?.name || display_name || slug,
      workspace_name: flowMembers?.company?.name || display_name || slug,
      slug,
      company_id,
      access_host: flowAccessHost,
      domain_type: flowDomainType,
      domain_verified: flowDomainVerified,
      embed_plan_tier,
      limits: {
        max_chatbots: limits.max_chatbots,
        max_messages: limits.max_messages,
        max_integrations: limits.max_integrations,
      }
    };

    console.log(`[Provisioning] Enviando payload para ${targetUrl}`);

    const flowResponse = await fetch(targetUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${provisionToken}`,
      },
      body: JSON.stringify(flowPayload),
    });

    const responseText = await flowResponse.text();
    let result;
    try {
      result = JSON.parse(responseText);
    } catch (e) {
      await logIntegration("OUTBOUND", "/provision-account", flowPayload, { raw: responseText }, flowResponse.status);
      return new Response(JSON.stringify({ 
        success: false, 
        error: "flow_invalid_response", code: "flow_invalid_response",
        message: "O Flow respondeu em formato inválido ao provisionar. Tente de novo; se repetir, confira o serviço do Flow.",
        status: flowResponse.status,
        details: responseText.substring(0, 200) 
      }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    await logIntegration("OUTBOUND", "/provision-account", flowPayload, result, flowResponse.status);

    if (!flowResponse.ok) {
      return new Response(JSON.stringify({ 
        success: false, 
        error: result.code ?? result.error_code ?? "flow_provision_failed",
        code: result.code ?? result.error_code ?? "flow_provision_failed",
        message: flowProvisionErrorPt(flowResponse.status, result.code ?? result.error_code ?? null),
        details: { code: result.code ?? result.error_code ?? null, status: flowResponse.status },
      }), {
        status: flowResponse.status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    console.log("[Provisioning] Sucesso retornado pelo Flow Builder");

    // Salvar/Atualizar dados da integração no Booking.
    // A chave que volta do Flow é validada ANTES de gravar: formato
    // inválido/legado nunca sobrescreve uma chave válida já salva; sem
    // válida anterior, o vínculo do workspace é salvo sem chave inválida
    // e o retorno é erro específico (não "sucesso" que quebra no sync).
    const candidateKey = pickString(result.api_key, result.flow_api_key,
      result.data?.api_key, result.data?.flow_api_key);
    const candidateBase = pickString(result.flow_api_base_url, result.api_base_url,
      result.base_url, result.data?.flow_api_base_url, result.data?.api_base_url, result.data?.base_url);
    const candidateScopes = pickScopes(result.scopes, result.flow_scopes,
      result.data?.scopes, result.data?.flow_scopes);
    const workspaceId = pickString(result.workspace_id, result.data?.workspace_id);
    const flowUserId = pickString(result.user_id, result.data?.user_id);

    const { data: existingLink } = await supabaseClient
      .from("chatbot_integration")
      .select("flow_api_key, flow_api_base_url, flow_scopes")
      .eq("company_id", company_id).maybeSingle();
    const existingKey = pickString(existingLink?.flow_api_key);
    const candidateValid = isValidFlowApiKey(candidateKey);
    const existingValid = isValidFlowApiKey(existingKey);
    const effectiveKey = candidateValid ? candidateKey : (existingValid ? existingKey : null);
    const keptExistingKey = !candidateValid && existingValid;

    const linkPayload: Record<string, unknown> = {
      company_id,
      builder_workspace_slug: slug,
      builder_base_url: flowBaseUrl,
      is_active: true,
      talkmap_provisioned: true,
      talkmap_provisioned_at: new Date().toISOString(),
      external_plan_reference: embed_plan_tier,
      sync_status: effectiveKey ? 'synced' : 'error',
      last_synced_at: new Date().toISOString(),
    };
    if (workspaceId) linkPayload.flow_workspace_id = workspaceId;
    if (flowUserId) {
      linkPayload.flow_user_id = flowUserId;
      linkPayload.external_account_id = flowUserId;
    }
    if (candidateValid) {
      linkPayload.flow_api_key = candidateKey;
      linkPayload.api_key_prefix = candidateKey!.substring(0, 12);
    } else if (!existingKey) {
      // Sem chave anterior: não grava a inválida que veio do Flow.
      linkPayload.flow_api_key = null;
    }
    // candidate inválida + existente (válida ou legada): flow_api_key e
    // api_key_prefix ficam fora do upsert, ou seja, intactos.
    if (candidateBase) linkPayload.flow_api_base_url = candidateBase;
    if (candidateScopes) linkPayload.flow_scopes = candidateScopes;

    const { error: dbError } = await supabaseClient
      .from("chatbot_integration")
      .upsert(linkPayload, { onConflict: 'company_id' });

    if (dbError) {
      console.error("[Provisioning] Flow provisionado, mas falhou ao persistir chatbot_integration:", dbError);
      return new Response(JSON.stringify({
        success: false,
        error: "O Flow criou/sincronizou o workspace, mas o Booking não conseguiu salvar o vínculo em chatbot_integration.",
        message: "O Flow criou/sincronizou o workspace, mas o Booking não conseguiu salvar o vínculo. Tente provisionar de novo.",
        details: dbError.message,
        code: dbError.code,
        workspace_id: workspaceId,
        user_id: flowUserId,
      }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (!effectiveKey) {
      const message = `O Flow provisionou o workspace, mas devolveu uma chave de API em formato inválido (${flowKeyFormatLabel(candidateKey)}): a Flow API só aceita chave nova no formato zf_live_ seguido de 64 caracteres hexadecimais. A chave inválida devolvida não foi gravada; gere uma chave nova no Flow e salve em Integração, ou corrija o provisionamento do Flow e tente de novo.`;
      console.error("[Provisioning]", message);
      return new Response(JSON.stringify({
        success: false,
        error: message,
        message,
        code: candidateKey ? "flow_api_key_invalid_format" : "flow_api_key_missing",
        workspace_id: workspaceId,
        user_id: flowUserId,
      }), {
        status: 502,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({
      success: true,
      workspace_id: workspaceId,
      user_id: flowUserId,
      api_key: effectiveKey,
      ...(keptExistingKey ? {
        warning: "flow_api_key_kept_existing",
        message: `O Flow devolveu uma chave em formato inválido (${flowKeyFormatLabel(candidateKey)}); a chave válida já salva foi mantida e não foi sobrescrita.`,
      } : {}),
    }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  } catch (error) {
    console.error("Erro fatal no provisionamento:", error);
    return new Response(JSON.stringify({ success: false, error: "flow_internal_error", code: "flow_internal_error", message: "Não foi possível provisionar o Flow agora. Tente de novo em instantes." }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});