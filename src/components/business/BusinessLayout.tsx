import { ReactNode, useRef, useState } from "react";
import { SidebarProvider, SidebarTrigger, useSidebar } from "@/components/ui/sidebar";
import { BusinessSidebar } from "@/components/business/BusinessSidebar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "../ui/button";
import { Copy, Check, Menu } from "lucide-react";
import { User as SupabaseUser } from '@supabase/supabase-js';
import { PlanOverageBanner } from "@/components/business/PlanOverageBanner";
import { SubscriptionSuspendedBanner } from "@/components/business/SubscriptionSuspendedBanner";
import { TrialStatusBanner } from "@/components/business/TrialStatusBanner";
import { PlatformNotificationModal } from "@/components/business/PlatformNotificationModal";
import { NotificationsBell } from "@/components/business/NotificationsBell";
import { ThemeToggle, applyTheme, getInitialTheme } from "@/components/ThemeToggle";
import { useEffect } from "react";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/lib/supabaseClient";


interface BusinessLayoutProps {
  children: ReactNode;
  companySlug: string;
  companyName: string;
  companyId?: string;
  userRole: string;
  currentUser?: SupabaseUser | null;
  hideHeader?: boolean;
  // Só no embed do Flow (hideHeader): a página dona do iframe passa o
  // handler que pede ao Flow para expandir o menu dele via postMessage.
  onExpandFlowMenu?: () => void;
}

/**
 * Botão único "Menus" do embed do Flow.
 *
 * No embed não aparecem dois trilhos colapsados sobrepostos (Booking +
 * Flow): a sidebar do Booking nasce escondida e fica só este botão fixo
 * no canto inferior esquerdo, acima da safe-area e acima do iframe (e da
 * Sheet mobile, z-50). Ele nunca some ao abrir/fechar qualquer sidebar:
 * ao fechar, volta a ser só ele. O clique abre um popover acima do botão
 * com exatamente duas opções — expandir os menus do Booking (sidebar
 * expandida; no celular, Sheet expandido) ou os do Flow (postMessage
 * enviado pela página dona do iframe). Toque fora ou Esc fecha o popover
 * (comportamento do Popover do Radix).
 */
function EmbedMenusButton({ onExpandFlowMenu }: { onExpandFlowMenu?: () => void }) {
  const { isMobile, setOpen, setOpenMobile, open, openMobile } = useSidebar();
  const [popoverOpen, setPopoverOpen] = useState(false);
  // Drawer do Flow aberto: o popover "Expandir menus" fecha e fica travado
  // (botão desabilitado) para nunca ficar aberto sobre o drawer. O Flow
  // avisa abertura/fechamento via postMessage de origem https *.zailom.com;
  // a abertura também é marcada otimisticamente no clique, com fallback se
  // o aviso de abertura não chegar (Flow antigo), para o botão não travar.
  const [flowMenuOpen, setFlowMenuOpen] = useState(false);
  const flowMenuAckRef = useRef(false);
  const flowMenuFallbackRef = useRef<number | null>(null);
  const bookingMenuOpen = isMobile ? openMobile : open;
  const menusLocked = flowMenuOpen || bookingMenuOpen;

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      try {
        const url = new URL(event.origin);
        if (url.protocol !== "https:" || !(url.hostname === "zailom.com" || url.hostname.endsWith(".zailom.com"))) return;
      } catch {
        return;
      }
      const data = event.data;
      if (!data || typeof data !== "object") return;
      if (data.type === "zailom:flow-menu-opened") {
        flowMenuAckRef.current = true;
        if (flowMenuFallbackRef.current) window.clearTimeout(flowMenuFallbackRef.current);
        setPopoverOpen(false);
        setFlowMenuOpen(true);
      } else if (data.type === "zailom:flow-menu-closed") {
        flowMenuAckRef.current = false;
        if (flowMenuFallbackRef.current) window.clearTimeout(flowMenuFallbackRef.current);
        setPopoverOpen(false);
        setFlowMenuOpen(false);
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    if (menusLocked) setPopoverOpen(false);
  }, [menusLocked]);

  const expandBookingMenu = () => {
    setPopoverOpen(false);
    if (isMobile) {
      setOpenMobile(true);
    } else {
      setOpen(true);
    }
  };

  const expandFlowMenu = () => {
    setPopoverOpen(false);
    flowMenuAckRef.current = false;
    setFlowMenuOpen(true);
    onExpandFlowMenu?.();
    if (flowMenuFallbackRef.current) window.clearTimeout(flowMenuFallbackRef.current);
    flowMenuFallbackRef.current = window.setTimeout(() => {
      if (!flowMenuAckRef.current) setFlowMenuOpen(false);
    }, 4000);
  };

  return (
    <div
      className="fixed left-4 z-[70] pointer-events-auto"
      style={{ bottom: "calc(env(safe-area-inset-bottom, 0px) + 1rem)" }}
    >
      <Popover open={popoverOpen && !menusLocked} onOpenChange={(next) => setPopoverOpen(next && !menusLocked)}>
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={menusLocked}
            aria-label="Abrir opções de menus"
            aria-expanded={popoverOpen && !menusLocked}
            className="flex min-h-11 touch-manipulation items-center gap-2 rounded-full border border-primary/30 bg-card/95 px-4 py-2.5 text-sm font-semibold text-foreground shadow-lg backdrop-blur-md transition hover:bg-primary/10 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
          >
            <Menu className="h-5 w-5 shrink-0" aria-hidden="true" />
            Menus
          </button>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          sideOffset={8}
          aria-label="Opções de menus"
          className="z-[80] w-64 max-w-[calc(100vw-2rem)] p-1.5 pointer-events-auto"
        >
          <button
            type="button"
            aria-label="Expandir menus Booking"
            onClick={expandBookingMenu}
            className="flex min-h-11 w-full touch-manipulation items-center rounded-md px-3 py-2.5 text-left text-sm font-medium text-foreground transition hover:bg-primary/10 active:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
          >
            Expandir menus Booking
          </button>
          <button
            type="button"
            aria-label="Expandir menus Flow"
            onClick={expandFlowMenu}
            className="flex min-h-11 w-full touch-manipulation items-center rounded-md px-3 py-2.5 text-left text-sm font-medium text-foreground transition hover:bg-primary/10 active:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
          >
            Expandir menus Flow
          </button>
        </PopoverContent>
      </Popover>
    </div>
  );
}

export function BusinessLayout({ 
  children, 
  companySlug, 
  companyName, 
  companyId, 
  userRole, 
  currentUser,
  hideHeader = false,
  onExpandFlowMenu
}: BusinessLayoutProps) {
  const { toast } = useToast();

  useEffect(() => {
    applyTheme(getInitialTheme("admin"));
  }, []);

  // Ao entrar no painel, pede ao servidor para emitir os alertas de
  // cota do plano (80%/100%) uma única vez por empresa montada.
  // Silencioso em erro: alerta nunca pode travar o painel.
  const quotaAlertsEmittedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!companyId || quotaAlertsEmittedRef.current === companyId) return;
    quotaAlertsEmittedRef.current = companyId;
    supabase
      .rpc("emit_plan_quota_alerts", { _company_id: companyId })
      .then(
        () => {},
        () => {}
      );
  }, [companyId]);
  const [copied, setCopied] = useState(false);
  const [publicUrl, setPublicUrl] = useState(`https://booking.zailom.com/${companySlug}`);

  useEffect(() => {
    let active = true;
    if (!companyId) {
      setPublicUrl(`https://booking.zailom.com/${companySlug}`);
      return;
    }
    supabase.from("companies")
      .select("slug, booking_url_type, booking_subdomain, custom_domain, custom_domain_status")
      .eq("id", companyId)
      .maybeSingle()
      .then(({ data, error }) => {
        if (!active || error || !data) return;
        let url = `https://booking.zailom.com/${data.slug || companySlug}`;
        if (data.booking_url_type === "subdomain" && data.booking_subdomain) {
          url = `https://${data.booking_subdomain}.zailom.com`;
        } else if (data.booking_url_type === "custom_domain" && data.custom_domain && data.custom_domain_status === "verified") {
          url = `https://${data.custom_domain}`;
        }
        setPublicUrl(url);
      });
    return () => { active = false; };
  }, [companyId, companySlug]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(publicUrl);
      setCopied(true);
      toast({ title: "Link copiado!", description: publicUrl });
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast({ title: "Não foi possível copiar", variant: "destructive" });
    }
  };

  // Sem header (embed do Flow), a sidebar/trilho colapsado do Booking fica
  // escondido e aparece UM botão fixo "Menus" (EmbedMenusButton): no topo
  // ele cobria o botão de menu do Flow dentro do iframe, e absoluto dentro
  // do container h-screen ele podia cair fora da área visível do celular
  // ao fechar a sidebar (hambúrguer sumia e não dava para reabrir). Fixo
  // no canto inferior, ele nunca desaparece. Fora do embed, nada muda.
  return (
    <SidebarProvider defaultOpen={!hideHeader} className="min-h-screen flex w-full">
      <PlatformNotificationModal companyId={companyId} />
      <BusinessSidebar
        companySlug={companySlug}
        companyName={companyName}
        companyId={companyId}
        userRole={userRole}
        currentUser={currentUser}
        hideCollapsedRail={hideHeader}
      />

      <div className="flex min-w-0 min-h-0 flex-col flex-1 h-screen transition-[margin,width] duration-700 ease-[cubic-bezier(0.4,0,0.2,1)] relative overflow-hidden">
        {!hideHeader ? (
          <header className="min-h-[70px] shrink-0 w-full flex items-center border-b border-primary/20 bg-card/80 backdrop-blur-2xl px-3 sm:px-4 z-40 gap-2">
            {/* No desktop o botão de colapsar fica dentro da própria barra
                lateral; aqui ele só aparece no celular, para abrir o menu. */}
            <SidebarTrigger className="md:hidden text-foreground hover:bg-primary/10 shrink-0" />
            <div className="ml-1 sm:ml-4 flex flex-col py-2 sm:py-3 min-w-0 flex-1">
              <h1 className="text-sm sm:text-lg font-semibold text-gradient truncate leading-tight">{companyName}</h1>
              <span className="text-[10px] sm:text-xs uppercase tracking-wider text-muted-foreground/80 leading-tight">Painel Admin</span>
              <div className="mt-0.5 flex items-center gap-1 text-[11px] sm:text-sm text-muted-foreground min-w-0">
                <span className="truncate underline-offset-2 decoration-dashed decoration-primary/50">{publicUrl}</span>
                <button
                  type="button"
                  onClick={handleCopy}
                  aria-label="Copiar link público"
                  className="shrink-0 rounded p-1 hover:bg-primary/10 text-primary"
                >
                  {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>
            <div className="ml-auto flex items-center gap-1 shrink-0">
              <ThemeToggle />
              <NotificationsBell companyId={companyId} companySlug={companySlug} />
            </div>
          </header>
        ) : (
          <EmbedMenusButton onExpandFlowMenu={onExpandFlowMenu} />
        )}

        <main className={`flex-1 ${hideHeader ? 'overflow-hidden h-screen' : 'overflow-y-auto'} bg-gradient-hero scrollbar-thin scrollbar-thumb-primary/20 scrollbar-track-transparent`}>
          <div className={`w-full ${hideHeader ? 'h-full flex flex-col' : ''}`}>
            {!hideHeader && (
              <div className="px-4 pt-4">
                <TrialStatusBanner companyId={companyId} companySlug={companySlug} />
                <SubscriptionSuspendedBanner companyId={companyId} />
                <PlanOverageBanner companyId={companyId} />
              </div>
            )}
            <div className={hideHeader ? "flex-1 min-h-0 min-w-0 overflow-hidden flex flex-col" : ""}>
              {children}
            </div>
          </div>
        </main>
      </div>
    </SidebarProvider>
  );
}