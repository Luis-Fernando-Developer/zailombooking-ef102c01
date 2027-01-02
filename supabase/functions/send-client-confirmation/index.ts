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

// Envio direct determinístico (mesmo ranking/fallback dos avisos):
// is_default desc, não-espelhada, created_at asc; um fallback em
// 5xx/desconectado/autoenvio recusado. Retorna true se enviou.
async function sendDirectWhatsApp(supabaseClient: any, companyId: string, phone: string, msg: string): Promise<boolean> {
  const { data: reserved } = await supabaseClient.rpc("whatsapp_reserve_message", { p_company: companyId });
  if (reserved !== true) return false;
  const ok = await sendDirectWhatsAppInner(supabaseClient, companyId, phone, msg);
  if (!ok) await supabaseClient.rpc("whatsapp_release_message", { p_company: companyId });
  return ok;
}
async function sendDirectWhatsAppInner(supabaseClient: any, companyId: string, phone: string, msg: string): Promise<boolean> {
  const { data: integRow } = await supabaseClient.from("whatsapp_integration")
    .select("wa_api_key").eq("company_id", companyId).maybeSingle();
  if (!integRow?.wa_api_key || !phone) return false;
  const { data: rows } = await supabaseClient.from("whatsapp_instances")
    .select("wa_instance_id, channel_preference, is_default, created_at, metadata, connected_number")
    .eq("company_id", companyId).eq("status", "connected")
    .order("is_default", { ascending: false })
    .order("created_at", { ascending: true });
  const candidates = rankDirectInstances(rows ?? []);
  const WA_BASE = (Deno.env.get("WA_SERVICE_BASE_URL") ?? "https://wa.zailom.com").replace(/\/$/, "");
  const cleanTo = String(phone).replace(/\D/g, "");
  const destCanon = canonicalBrPhone(cleanTo);
  for (let attempt = 0; attempt < Math.min(2, candidates.length); attempt++) {
    const inst = candidates[attempt];
    const instSelf = !!destCanon && canonicalBrPhone(inst.connected_number) === destCanon;
    let waRes: Response;
    try {
      waRes = await fetch(`${WA_BASE}/v1/instances/${inst.wa_instance_id}/message/sendText`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${integRow.wa_api_key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ number: cleanTo, text: msg }),
      });
    } catch (e) {
      console.warn("[send-client-confirmation] whatsapp unreachable", attempt);
      if (attempt + 1 < Math.min(2, candidates.length)) continue;
      return false;
    }
    if (waRes.ok) return true;
    const respBody = await waRes.text().then((t) => { try { return JSON.parse(t); } catch { return t; }});
    console.warn("[send-client-confirmation] whatsapp recusado", waRes.status,
      sanitizeProviderError(respBody), instSelf ? "(autoenvio)" : "");
    if (!(attempt + 1 < Math.min(2, candidates.length) &&
          shouldFallbackDirect(waRes.status, respBody, instSelf))) return false;
  }
  return false;
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const supabaseClient = createClient(supabaseUrl, supabaseServiceKey);

    const body = await req.json();

    // ─────────────────────────────────────────────
    // MODO SENHA DE ATENDIMENTO: e-mail com a senha do
    // agendamento (chegada + saída), chamado pela tela de sucesso
    // do cliente. Best-effort. A senha vinda do navegador só é
    // enviada se conferir com o hash no banco; se o agendamento
    // ainda não tem senha, ela é gerada aqui. Se já existe e o
    // texto não veio, não envia e-mail sem a senha.
    // ─────────────────────────────────────────────
    if (body?.booking_attendance_code === true) {
      const bookingId = body.booking_id;
      if (!bookingId || typeof bookingId !== "string") {
        return new Response(JSON.stringify({ ok: false, skipped: "booking_id_missing" }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const { data: bk } = await supabaseClient
        .from("bookings")
        .select(`
          id, company_id, booking_date, booking_time, booking_status,
          payment_status, payment_method,
          client:clients(name, email),
          company:companies(name),
          service:services(name),
          employee:employees(name)
        `)
        .eq("id", bookingId)
        .maybeSingle();
      const booking: any = bk;
      const clientEmail = booking?.client?.email;
      if (!booking || !clientEmail) {
        return new Response(JSON.stringify({ ok: false, skipped: "no_client_email" }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const { data: resolved } = await supabaseClient.rpc(
        "booking_attendance_code_issue_for_service",
        { p_booking_id: bookingId, p_code: body.attendance_code ?? null },
      );
      const attendanceCode = typeof resolved === "string" && resolved ? resolved : null;
      if (!attendanceCode) {
        return new Response(JSON.stringify({ ok: false, skipped: "code_unavailable" }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const gate = await reserveTransactionalEmail(supabaseClient, booking.company_id, clientEmail);
      if (!gate.allowed) {
        return new Response(JSON.stringify({ ok: false, skipped: gate.reason }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const resendKey = Deno.env.get("RESEND_API_KEY");
      if (!resendKey) {
        return new Response(JSON.stringify({ ok: false, skipped: "email_not_configured" }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const esc = (v: unknown) => String(v ?? "")
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
      const [y, m, d] = String(booking.booking_date ?? "").split("-");
      const dateBR = y && m && d ? `${d}/${m}/${y}` : String(booking.booking_date ?? "");
      const timeStr = String(booking.booking_time ?? "").slice(0, 5);
      const paymentLine = String(booking.payment_status ?? "").toLowerCase() === "confirmed"
        ? "Pagamento confirmado."
        : String(booking.payment_method ?? "").toLowerCase() === "online"
          ? "Pagamento online pendente."
          : "Pagamento no local, na hora do atendimento.";
      const emailRes = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${resendKey}` },
        body: JSON.stringify({
          from: "Zailom Booking <atendimento@suport-mail.booking.zailom.com>",
          to: [clientEmail],
          subject: `Sua senha de atendimento em ${booking.company?.name ?? "Zailom Booking"}: ${attendanceCode}`,
          html: `<div style="font-family: sans-serif; padding: 20px;">
            <h2>Olá ${esc(booking.client?.name)}!</h2>
            <p>Seu agendamento em <strong>${esc(booking.company?.name)}</strong> foi registrado.</p>
            <p>${esc(booking.service?.name)}${booking.employee?.name ? ` com ${esc(booking.employee.name)}` : ""}<br>
            ${esc(dateBR)}${timeStr ? ` às ${esc(timeStr)}` : ""}<br>${esc(paymentLine)}</p>
            <p style="font-size: 16px;">Sua senha de atendimento:</p>
            <p style="font-size: 36px; font-weight: bold; letter-spacing: 6px; margin: 8px 0;">${esc(attendanceCode)}</p>
            <p>Informe esta senha <strong>na chegada</strong> e <strong>na saída</strong>.
            Sem a senha, a equipe localiza você pelo nome ou CPF.</p>
          </div>`,
        }),
      });
      return new Response(JSON.stringify({ ok: emailRes.ok, email_sent: emailRes.ok }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { user_id, company_id, name, email, phone, cpf, password, signup_flow, redirectTo, returnTo } = body;
    const normalizedEmail = String(email ?? "").trim().toLowerCase();

    // Validação mínima — string 'undefined' passa em !value, então checamos explicitamente
    if (!company_id || typeof company_id !== 'string' || company_id.trim() === '' || company_id === 'undefined' || company_id === 'null') {
      return new Response(JSON.stringify({ error: "Parâmetro company_id ausente ou inválido" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (!email || typeof email !== 'string' || email.trim() === '' || email === 'undefined') {
      return new Response(JSON.stringify({ error: "Parâmetro email ausente ou inválido" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Normaliza signup_flow: aceita boolean ou string 'true'/'false'
    const isSignupFlow = signup_flow === true || signup_flow === 'true';
    const isLinkFlow = signup_flow === false || signup_flow === 'false';

    // Se não conseguiu determinar o fluxo, retorna 400 claro
    if (!isSignupFlow && !isLinkFlow) {
      return new Response(JSON.stringify({ error: "signup_flow inválido: envie true (novo cadastro) ou false (vincular existente)" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Valida redirectTo no fluxo de signup
    if (isSignupFlow) {
      if (!redirectTo || typeof redirectTo !== 'string' || redirectTo.trim() === '' || redirectTo === 'undefined') {
        return new Response(JSON.stringify({ error: "Parâmetro redirectTo ausente ou inválido para novo cadastro" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      try {
        new URL(redirectTo);
      } catch {
        return new Response(JSON.stringify({ error: "redirectTo não é uma URL válida" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // ─────────────────────────────────────────────
    // FLUXO 1: Primeiro cadastro (usuário novo)
    // Cria usuário no Auth via Admin API + envia link nosso
    // ─────────────────────────────────────────────
    if (isSignupFlow) {
      // 1a. Reutilizar a identidade Auth se o e-mail já existir.
      // A senha contextual continua sendo definida separadamente para cada empresa.
      let existingAuthUser: { id: string } | null = null;
      for (let page = 1; ; page++) {
        const { data: usersPage, error: listUsersError } = await supabaseClient.auth.admin.listUsers({
          page,
          perPage: 1000,
        });

        if (listUsersError) {
          throw new Error(`Não foi possível verificar a identidade existente: ${listUsersError.message}`);
        }

        const match = usersPage.users.find(
          (user) => (user.email ?? "").trim().toLowerCase() === normalizedEmail
        );

        if (match) {
          existingAuthUser = { id: match.id };
          break;
        }

        if (usersPage.users.length < 1000) break;
      }

      let newUserId: string;
      if (existingAuthUser) {
        newUserId = existingAuthUser.id;
      } else {
        const { data: authUser, error: createUserError } = await supabaseClient.auth.admin.createUser({
          email: normalizedEmail,
          email_confirm: true,
          user_metadata: {
            name,
            phone,
            role: "client",
          },
        });

        if (createUserError || !authUser?.user) {
          console.error("Erro ao criar usuário no Auth:", createUserError);
          return new Response(JSON.stringify({ error: createUserError?.message || "Erro ao criar usuário" }), {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        newUserId = authUser.user.id;
      }

      // 1b. Criar ou atualizar apenas o vínculo desta empresa.
      const { error: clientError } = await supabaseClient
        .from("clients")
        .upsert({
          user_id: newUserId,
          company_id,
          name,
          email: normalizedEmail,
          phone,
          cpf: cpf || null,
        }, { onConflict: "company_id,email" });

      if (clientError) {
        console.error("Erro ao criar perfil do cliente:", clientError);
      }

      // 1c. Buscar empresa para o link
      const { data: company } = await supabaseClient
        .from("companies")
        .select("name, slug")
        .eq("id", company_id)
        .single();

      // 1d. Criar registro de confirmação com token
      const confirmationLinkBase = (() => {
        try {
          const url = new URL(redirectTo);
          return url.origin;
        } catch {
          throw new Error("redirectTo inválido");
        }
      })();

      const { data: existing } = await supabaseClient
        .from("client_confirmations")
        .select("id, confirmation_token")
        .eq("user_id", newUserId)
        .eq("company_id", company_id)
        .maybeSingle();

      let confirmationToken: string | null = existing?.confirmation_token ?? null;

      if (existing) {
        await supabaseClient
          .from("client_confirmations")
          .update({
            email: normalizedEmail, name, phone, cpf,
            password_hash: null,
            confirmed_at: null,
          })
          .eq("id", existing.id);
      } else {
        const { data: inserted, error: insertErr } = await supabaseClient
          .from("client_confirmations")
          .insert({
            user_id: newUserId,
            company_id,
            email: normalizedEmail,
            name,
            phone,
            cpf,
            password_hash: null,
            confirmed_at: null,
          })
          .select("confirmation_token")
          .single();
        if (insertErr) {
          console.error("Erro ao criar confirmação:", insertErr);
        } else {
          confirmationToken = inserted?.confirmation_token ?? null;
        }
      }

      if (!confirmationToken) {
        throw new Error("Não foi possível gerar o token de confirmação do cliente.");
      }

      const confirmationLink = `${confirmationLinkBase}/confirmar-vincular?token=${encodeURIComponent(confirmationToken)}&slug=${encodeURIComponent(company?.slug ?? "")}&type=signup${returnTo ? `&returnTo=${encodeURIComponent(returnTo)}` : ""}`;

      // 1e. Enviar link via WhatsApp ou e-mail
      let whatsapp_sent = false;
      let email_sent = false;

      const sendMessage = async (msg: string) => {
        if (channel && channel !== "none") {
          try {
            whatsapp_sent = await sendDirectWhatsApp(supabaseClient, company_id, phone, msg);
          } catch (e) {
            console.error("Erro WhatsApp:", e);
          }
        }

        const resendKey = Deno.env.get("RESEND_API_KEY");
        if (resendKey) {
          try {
            const emailRes = await fetch("https://api.resend.com/emails", {
              method: "POST",
              headers: { "Content-Type": "application/json", "Authorization": `Bearer ${resendKey}` },
              body: JSON.stringify({
                from: "Zailom Booking <atendimento@suport-mail.booking.zailom.com>",
                to: [email],
                subject: `Confirme seu cadastro em ${company?.name}`,
                html: `<div style="font-family: sans-serif; padding: 20px;"><h2>Olá ${name}!</h2><p>Você criou uma conta na empresa <strong>${company?.name}</strong>.</p><p>Clique no botão abaixo para confirmar e criar sua senha:</p><a href="${confirmationLink}" style="display:inline-block;background:#8B5CF6;color:white;padding:12px 24px;text-decoration:none;border-radius:6px;margin:20px 0;">Confirmar Cadastro</a></div>`,
              }),
            });
            email_sent = emailRes.ok;
          } catch (e) {
            console.error("Erro e-mail:", e);
          }
        }
      };

      const channel = await supabaseClient.rpc("resolve_whatsapp_channel", { p_company: company_id });
      const message = `🎉 Olá ${name}!

Seu cadastro na empresa *${company?.name}* foi iniciado.

Clique no link abaixo para confirmar e criar sua senha:

🔗 ${confirmationLink}

Se não foi você, ignore esta mensagem.`;
      await sendMessage(message);

      console.log(`[SIGNUP_FLOW] Novo usuário: ${email}, Link: ${confirmationLink}`);

      return new Response(JSON.stringify({
        success: true,
        message: whatsapp_sent || email_sent ? "Link de confirmação enviado." : "Link de confirmação gerado.",
        whatsapp_sent,
        email_sent,
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      });
    }

    // ─────────────────────────────────────────────
    // FLUXO 2: Vínculo de usuário existente a empresa
    // (fluxo original)
    // ─────────────────────────────────────────────
    if (isLinkFlow && (!user_id || !company_id)) {
      return new Response(JSON.stringify({ error: "Parâmetros user_id e company_id obrigatórios para vínculo" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: confData, error: confError } = await supabaseClient
      .from("client_confirmations")
      .upsert({
        user_id,
        company_id,
        email,
        name,
        phone,
        cpf,
        password_hash: password,
        confirmed_at: null,
      }, {
        onConflict: 'user_id,company_id'
      })
      .select("confirmation_token")
      .single();

    // 2. Buscar dados da empresa para o e-mail
    const { data: company, error: companyError } = await supabaseClient
      .from("companies")
      .select("name, slug")
      .eq("id", company_id)
      .single();
    
    if (companyError || !company) {
        throw new Error("Empresa não encontrada");
    }

    const confirmationLink = `${new URL(redirectTo).origin}/confirmar-vincular?token=${confData.confirmation_token}&slug=${company.slug}${returnTo ? `&returnTo=${returnTo}` : ''}`;

    // 2. Lógica de envio: WhatsApp e/ou E-mail
    const { data: channel } = await supabaseClient.rpc("resolve_whatsapp_channel", { p_company: company_id });
    
    let whatsapp_sent = false;
    let email_sent = false;

    // Tentativa via WhatsApp
    if (channel && channel !== "none") {
      try {
        const message = `🔔 Olá ${name}!\n\nVocê solicitou acesso à empresa *${company.name}*.\n\nPara confirmar seu vínculo e ativar sua conta com sua senha exclusiva, clique no link abaixo:\n\n🔗 ${confirmationLink}\n\nSe não foi você, ignore esta mensagem.`;
        
        whatsapp_sent = await sendDirectWhatsApp(supabaseClient, company_id, phone, message);
      } catch (e) {
        console.error("Erro ao enviar WhatsApp de confirmação:", e);
      }
    }

    // Tentativa via E-mail (Resend)
    const resendKey = Deno.env.get("RESEND_API_KEY");
    if (resendKey) {
      try {
        const emailRes = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${resendKey}`,
          },
          body: JSON.stringify({
            from: "Zailom Booking <atendimento@suport-mail.booking.zailom.com>",
            to: [email],
            subject: `Confirme seu vínculo com ${company.name}`,
            html: `
              <div style="font-family: sans-serif; padding: 20px;">
                <h2>Olá ${name}!</h2>
                <p>Você solicitou acesso à empresa <strong>${company.name}</strong> no Zailom Booking.</p>
                <p><strong>Atenção:</strong> Você pode usar qualquer senha para este cadastro. Ela será sua senha exclusiva para esta empresa.</p>
                <p>Para confirmar seu vínculo e ativar seu acesso, clique no botão abaixo:</p>
                <a href="${confirmationLink}" style="display: inline-block; background: #8B5CF6; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; margin: 20px 0;">Confirmar Vínculo</a>

                <p>Se você não solicitou este acesso, pode ignorar este e-mail.</p>
              </div>
            `,
          }),
        });
        email_sent = emailRes.ok;
      } catch (e) {
        console.error("Erro ao enviar e-mail via Resend:", e);
      }
    }

    console.log(`[CONFIRMATION] Para: ${email}, Link: ${confirmationLink}`);
    
    return new Response(JSON.stringify({ 
        success: true, 
        message: whatsapp_sent || email_sent 
          ? "Link de confirmação enviado." 
          : "Link de confirmação gerado (canais externos indisponíveis).",
        whatsapp_sent,
        email_sent,
        debug_link: confirmationLink
    }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 200,
    });
  } catch (error) {
    console.error("Erro na Edge Function:", error);
    return new Response(JSON.stringify({ error: error.message }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 500,
    });
  }
});