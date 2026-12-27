import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  addZailomPayCustomerCard,
  containsSensitiveCardData,
  deleteZailomPayCustomerCard,
  getZailomPayTokenizerConfig,
  listZailomPayCustomerCards,
  sanitizeCardPayer,
  zailomPayConfigFromEnv,
  ZailomPayError,
} from "../_shared/zailom-pay.ts";

// Carteira de cartões do cliente via Zailom Pay/Z2PAY.
// PAN/CVV nunca chegam aqui: o navegador tokeniza direto na Z2PAY com o
// Tokenizer e esta função só repassa token/card_id ao Pay, com
// externalId = id do usuário autenticado (derivado da sessão, nunca do corpo).
// verify_jwt: ligado (padrão) + conferência da sessão e do perfil de cliente.

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Método não permitido." }, 405);

  try {
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (!jwt) return json({ error: "Faça login para gerenciar seus cartões." }, 401);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") || "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
      { auth: { autoRefreshToken: false, persistSession: false } },
    );
    const { data: auth, error: authError } = await supabase.auth.getUser(jwt);
    if (authError || !auth.user) return json({ error: "Sessão inválida ou expirada." }, 401);
    const externalCustomerId = auth.user.id;

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return json({ error: "Pedido inválido." }, 400);
    if (containsSensitiveCardData(body)) {
      // Formato antigo (Asaas) ou PAN/CVV cru: recusado sem registrar o corpo.
      return json({ error: "Os dados do cartão não devem ser enviados ao sistema. Atualize a página e tente novamente." }, 400);
    }
    const action = String(body.action || "");
    const companyId = String(body.company_id || "");
    if (!companyId) return json({ error: "Empresa não informada." }, 400);

    const { data: client, error: clientError } = await supabase
      .from("clients").select("id,name,email,phone,cpf")
      .eq("company_id", companyId).eq("user_id", externalCustomerId).maybeSingle();
    if (clientError || !client) return json({ error: "Perfil de cliente não encontrado nesta empresa." }, 403);

    const payConfig = zailomPayConfigFromEnv((name) => Deno.env.get(name));
    if (!payConfig) {
      return json({ error: "O pagamento online ainda não está configurado no servidor. Tente novamente em instantes." }, 503);
    }

    if (action === "tokenizer-config") {
      const config = await getZailomPayTokenizerConfig(payConfig);
      return json({ config });
    }

    if (action === "list-cards") {
      const cards = await listZailomPayCustomerCards(payConfig, externalCustomerId);
      return json({ cards });
    }

    if (action === "save-card") {
      const token = typeof body.token === "string" ? body.token.trim() : "";
      if (token.length < 8 || token.length > 512 || /\s/.test(token)) {
        return json({ error: "Não foi possível validar o cartão informado. Confira os dados e tente novamente." }, 400);
      }
      const payer = sanitizeCardPayer(body.payer) ?? sanitizeCardPayer({
        name: client.name, email: client.email, phone: client.phone, document: client.cpf,
      });
      if (!payer) return json({ error: "Preencha nome e CPF/CNPJ do titular do cartão." }, 400);
      const { card, validation } = await addZailomPayCustomerCard(
        payConfig, externalCustomerId, { token, card_type: body.card_type, payer });
      return json({ card, validation });
    }

    if (action === "delete-card") {
      const cardId = typeof body.card_id === "string" ? body.card_id.trim() : "";
      if (!/^[A-Za-z0-9_-]{3,128}$/.test(cardId)) return json({ error: "Cartão não informado." }, 400);
      await deleteZailomPayCustomerCard(payConfig, externalCustomerId, cardId);
      return json({ success: true });
    }

    return json({ error: "Ação inválida." }, 400);
  } catch (error: any) {
    // Nunca registrar request body nem token.
    console.error("[client-payment-methods]", error?.code || error?.message || "unknown_error");
    const known = error instanceof ZailomPayError;
    return json(
      { error: known ? error.message : "Não foi possível gerenciar os cartões agora. Tente novamente." },
      known && typeof error.status === "number" ? error.status : 500,
    );
  }
});
