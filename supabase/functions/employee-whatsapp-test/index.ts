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

async function sendWhatsApp(supabase: any, companyId: string, to: string, message: string, eventKey?: string) {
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
    if (res.ok) await supabase.rpc("whatsapp_bump_usage", { p_company: companyId });
    return { via: "flow", ok: res.ok, status: res.status, response: respBody, bot_id: botId };
  }

  const { data: integRow } = await supabase.from("whatsapp_integration")
    .select("wa_api_key").eq("company_id", companyId).maybeSingle();
  const apiKey = integRow?.wa_api_key;
  if (!apiKey) return { via: "direct", ok: false, error: "wa_service_not_provisioned" };

  const { data: inst } = await supabase.from("whatsapp_instances")
    .select("wa_instance_id, channel_preference")
    .eq("company_id", companyId).eq("status", "connected")
    .order("is_default", { ascending: false }).limit(1).maybeSingle();
  if (!inst?.wa_instance_id) return { via: "direct", ok: false, error: "no_connected_instance" };

  const instPref = inst.channel_preference ?? "auto";
  if (instPref === "disabled" || instPref === "flow_only") {
    return { via: "direct", ok: false, error: "instance_channel_disabled" };
  }

  let res: Response;
  try {
    res = await fetch(`${WA_BASE}/v1/instances/${inst.wa_instance_id}/message/sendText`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ number: cleanTo, text: message }),
    });
  } catch {
    return { via: "direct", ok: false, error: "wa_service_unreachable" };
  }
  const respBody = await res.text().then((t) => { try { return JSON.parse(t); } catch { return t; }});
  if (res.ok) await supabase.rpc("whatsapp_bump_usage", { p_company: companyId });
  return { via: "direct", ok: res.ok, status: res.status, response: respBody };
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

    const { employee_id, phone } = await req.json();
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
    if (wa.ok) return json({ ok: true, via: wa.via, message: "Mensagem de teste enviada. Confira o WhatsApp do profissional." });
    const providerText = JSON.stringify((wa as any).response ?? "").toLowerCase();
    const disconnected = /disconnect|offline|not.?connected|desconectad|instance.*(close|closed)|connection.*close/.test(providerText);
    const reasons: Record<string, string> = {
      message_limit_reached: "Limite de mensagens do plano atingido neste mês.",
      channel_disabled: "O WhatsApp da empresa está desligado nas configurações de Integração WhatsApp.",
      flow_not_configured: "O canal Flow da empresa ainda não foi configurado.",
      flow_instance_not_selected: "Nenhum número/bot do Flow foi selecionado para os avisos. Selecione em Integração WhatsApp e tente de novo.",
      flow_unreachable: "Não foi possível falar com o Flow agora. Tente de novo em instantes.",
      wa_service_not_provisioned: "O WhatsApp da empresa ainda não foi ativado.",
      wa_service_unreachable: "Não foi possível falar com o serviço de WhatsApp agora. Tente de novo em instantes.",
      no_connected_instance: "O WhatsApp da empresa está desconectado: nenhum número conectado no momento. Reconecte em Integração WhatsApp (ler o QR Code de novo) e tente outra vez.",
      instance_channel_disabled: "O número da empresa está com o envio desligado.",
    };
    const message = disconnected
      ? reasons.no_connected_instance
      : reasons[wa.error ?? ""] ??
        `O envio foi recusado${(wa as any).status ? ` (erro ${(wa as any).status} do canal ${(wa as any).via === "flow" ? "Flow" : "WhatsApp"})` : ""}. Confira se o WhatsApp da empresa está conectado e se o número do profissional tem WhatsApp.`;
    return json({ ok: false, via: wa.via, error: disconnected ? "no_connected_instance" : wa.error, message });
  } catch (e: any) {
    console.error("[employee-whatsapp-test]", e?.message ?? e);
    return json({ ok: false, message: "Erro interno ao enviar o teste. O número digitado foi mantido; tente de novo e, se repetir, confira a conexão em Integração WhatsApp." }, 500);
  }
});
