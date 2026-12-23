import { useEffect, useRef, useState } from "react";
import { useParams, useNavigate, useLocation } from "react-router-dom";
import { supabase } from "@/lib/supabaseClient";
import { useAuth } from "@/contexts/AuthContext";
import { usePlanLimits } from "@/hooks/usePlanLimits";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Loader2, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

/**
 * Embeda o builder externo (ZailomFlow) como iframe.
 * - Captura qualquer subpath após /admin/chatbot/talkmap/* e repassa pro builder
 *   como rota interna (HashRouter): https://flow-builder.zailom.com/#/<subpath>
 * - Recebe mensagens postMessage do builder do tipo { type: "zailomflow:navigate", path }
 *   e reflete na URL do Flow-Appoint (sem reload).
 * - Quando o usuário navega no Flow-Appoint (back/forward), envia
 *   { type: "zailomflow:set-path", path } pro iframe.
 * - O botão único "Menus" (BusinessLayout, embed) oferece "Expandir menus
 *   Booking" e "Expandir menus Flow"; a segunda opção chama
 *   expandFlowMenu(), que envia { type: "zailom:expand-flow-menu" } pro
 *   iframe com targetOrigin derivado da origem do src (nunca "*").
 */
export default function ChatbotZailomFlow() {
  const { slug, "*": splat } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuth();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [companyId, setCompanyId] = useState<string | null>(null);
  const [companyName, setCompanyName] = useState<string>("");
  const [iframeSrc, setIframeSrc] = useState<string | null>(null);
  const [builderBaseUrl, setBuilderBaseUrl] = useState<string>("https://flow-builder.zailom.com");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { guard } = usePlanLimits(companyId || undefined);

  // subpath atual depois de /admin/chatbot/talkmap/  (ex: "teste02/workspace/bot/123")
  const subpath = (splat ?? "").replace(/^\/+/, "");

  // Inicialização: busca empresa, gera token e monta src inicial do iframe
  useEffect(() => {
    async function init() {
      if (!slug || !user) return;
      try {
        const { data: company } = await supabase
          .from("companies")
          .select("id, name")
          .eq("slug", slug)
          .maybeSingle();
        if (!company) throw new Error("Empresa não encontrada");
        setCompanyId(company.id);
        setCompanyName(company.name);

        // Verificar limite do plano antes de prosseguir
        const isAllowed = await guard("chatbots");
        if (!isAllowed) {
          setError("Limite de chatbots do seu plano atingido.");
          setLoading(false);
          return;
        }

        const { data: { session } } = await supabase.auth.getSession();
        
        // Buscar o plano atual da empresa para passar ao builder
        // Pegamos o builder_tier ou o nome do plano para o builder saber o nível de recursos
        const { data: subscription, error: subError } = await supabase
          .from("company_subscriptions")
          .select("plan_id, status, subscription_plans(name, builder_tier)")
          .eq("company_id", company.id)
          .maybeSingle();

        if (subError) console.error("Erro ao buscar assinatura:", subError);
        console.log("Dados da assinatura recuperados:", subscription);

        let planName = (subscription?.subscription_plans as any)?.name?.toLowerCase() || "";
        let builderTier = (subscription?.subscription_plans as any)?.builder_tier?.toLowerCase() || "";
        let subscriptionStatus = subscription?.status || "active";

        // Mapeamento rigoroso
        let mappedTier = "starter";
        
        // Se a assinatura não for ativa/trialing, tratamos como starter ou bloqueamos
        if (subscriptionStatus === "active" || subscriptionStatus === "trialing" || subscriptionStatus === "past_due") {
          // Normalizamos tudo para minúsculas e comparamos
          const pName = planName.toLowerCase();
          const bTier = builderTier.toLowerCase();
          
          if (pName.includes("pro") || pName.includes("professional") || 
              bTier === "pro" || bTier === "professional") {
            mappedTier = "pro";
          } else if (pName.includes("business") || pName.includes("enterprise") ||
                     bTier === "business" || bTier === "enterprise") {
            mappedTier = "business";
          }
        }

        
        // Determinar limites específicos baseado no mapeamento
        const limits = mappedTier === "business"
          ? { chatbots: 100, messages: 1000000, integrations: 100 }
          : mappedTier === "pro" 
            ? { chatbots: 3, messages: 5000, integrations: 3 } 
            : { chatbots: 1, messages: 700, integrations: 1 };

        console.log("Invocando chatbot-integration/sign-embed-token com plano:", mappedTier);
        const { data: json, error: invokeError } = await supabase.functions.invoke('chatbot-integration', {
          method: "POST",
          body: { 
            action: 'sign-embed-token',
            company_id: company.id, 
            user_id: user.id,
            email: user.email,
            plan: mappedTier,
            plan_id: subscription?.plan_id,
            limits: limits,
            force_sync: true, // Forçar a sincronização no builder
            _t: Date.now()
          },
        });

        if (invokeError || !json) {
          throw new Error(invokeError?.message || json?.error || "Falha ao gerar token de integration");
        }

        const base = (json.builder_base_url || "https://flow-builder.zailom.com").replace(/\/+$/, "");
        setBuilderBaseUrl(base);

        // Se não veio subpath, manda o usuário pro workspace dele por padrão
        const initialPath = subpath || `${slug}/workspace`;
        
        // Builder utiliza HashRouter. Passamos o token e os parâmetros de sincronização.
        const token = encodeURIComponent(json.token);
        const finalUrl = `${base}/#/${initialPath}?embed_token=${token}&sync=true&force_sync=true&plan_tier=${mappedTier}`;
        
        setIframeSrc(finalUrl);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setLoading(false);
      }
    }
    init();
    // só roda na montagem inicial — mudanças de subpath são tratadas via postMessage abaixo
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, user]);

  // Recebe mensagens do iframe (builder) avisando que a rota interna mudou
  useEffect(() => {
    function onMessage(ev: MessageEvent) {
      try {
        const allowed = builderBaseUrl;
        if (allowed && ev.origin && !allowed.startsWith(ev.origin)) return;
        const data = ev.data;
        if (!data || typeof data !== "object") return;
        if (data.type === "zailomflow:navigate" && typeof data.path === "string") {
          const innerPath = data.path.replace(/^\/+/, "").replace(/^#\/?/, "");
          const target = `/${slug}/admin/automacoes/chatbot/zailom-flow/${innerPath}`;
          if (target !== location.pathname) {
            navigate(target, { replace: false });
          }
        }
      } catch {
        // ignore
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [builderBaseUrl, slug, location.pathname, navigate]);

  // Quando o subpath muda (ex: back/forward do navegador), avisa o iframe
  useEffect(() => {
    if (!iframeRef.current || !iframeSrc) return;
    const target = subpath || `${slug}/workspace`;
    iframeRef.current.contentWindow?.postMessage(
      { type: "zailomflow:set-path", path: `/${target}` },
      builderBaseUrl,
    );
  }, [subpath, iframeSrc, slug, builderBaseUrl]);

  // "Expandir menus Flow" do botão único "Menus": pede ao Flow (iframe)
  // para expandir o menu dele. targetOrigin sai da origem do src atual
  // do iframe — nunca "*", para não vazar a mensagem para outra origem
  // se o iframe navegar para fora do builder.
  const expandFlowMenu = () => {
    const iframe = iframeRef.current;
    if (!iframe?.contentWindow || !iframeSrc) return;
    let targetOrigin: string;
    try {
      targetOrigin = new URL(iframeSrc).origin;
    } catch {
      return;
    }
    if (!targetOrigin || targetOrigin === "null") return;
    iframe.contentWindow.postMessage(
      { type: "zailom:expand-flow-menu" },
      targetOrigin,
    );
  };

  if (loading) {
    return (
      <BusinessLayout 
        companySlug={slug!} 
        companyName={companyName} 
        companyId={companyId ?? undefined} 
        userRole="owner" 
        currentUser={user} 
        hideHeader
        onExpandFlowMenu={expandFlowMenu}
      >
        <div className="flex items-center justify-center h-full"><Loader2 className="animate-spin h-8 w-8" /></div>
      </BusinessLayout>
    );
  }

  if (error || !iframeSrc) {
    return (
      <BusinessLayout 
        companySlug={slug!} 
        companyName={companyName} 
        companyId={companyId ?? undefined} 
        userRole="owner" 
        currentUser={user}
      >
        <div className="p-6 max-w-2xl mx-auto">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-destructive">
                <AlertTriangle className="h-5 w-5" /> Integração não disponível
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-muted-foreground">{error || "É necessário conectar uma chave de API do ZailomFlow antes de usar o construtor."}</p>
              <Button onClick={() => navigate(`/${slug}/admin/integracao/chatbot`)}>Ir para Integração</Button>
            </CardContent>
          </Card>
        </div>
      </BusinessLayout>
    );
  }

  return (
    <BusinessLayout 
      companySlug={slug!} 
      companyName={companyName} 
      companyId={companyId ?? undefined} 
      userRole="owner" 
      currentUser={user}
      hideHeader
      onExpandFlowMenu={expandFlowMenu}
    >
      <iframe
        ref={iframeRef}
        src={iframeSrc ?? undefined}
        title="ZailomFlow Builder"
        className="block w-full flex-1 min-h-0 min-w-0 border-0"
        allow="clipboard-read; clipboard-write; fullscreen"
      />
    </BusinessLayout>
  );
}