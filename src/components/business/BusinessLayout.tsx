import { ReactNode, useState } from "react";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { BusinessSidebar } from "@/components/business/BusinessSidebar";
import { Button } from "../ui/button";
import { Copy, Check } from "lucide-react";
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
}

export function BusinessLayout({ 
  children, 
  companySlug, 
  companyName, 
  companyId, 
  userRole, 
  currentUser,
  hideHeader = false 
}: BusinessLayoutProps) {
  const { toast } = useToast();

  useEffect(() => {
    applyTheme(getInitialTheme("admin"));
  }, []);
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

  // Sem header (embed do Flow), o botão mobile fica FIXO no canto inferior
  // da viewport: no topo ele cobria o botão de menu do Flow dentro do
  // iframe, e absoluto dentro do container h-screen ele podia cair fora da
  // área visível do celular ao fechar a sidebar (hambúrguer sumia e não
  // dava para reabrir). Fixo, ele nunca desaparece.
  return (
    <SidebarProvider defaultOpen={!hideHeader} className="min-h-screen flex w-full">
      <PlatformNotificationModal companyId={companyId} />
      <BusinessSidebar
        companySlug={companySlug}
        companyName={companyName}
        companyId={companyId}
        userRole={userRole}
        currentUser={currentUser}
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
          <div className="fixed left-4 z-50 md:hidden" style={{ bottom: "calc(env(safe-area-inset-bottom, 0px) + 1rem)" }}>
            <SidebarTrigger aria-label="Abrir menu" className="text-foreground hover:bg-primary/10 bg-card/90 backdrop-blur-md border border-primary/20 rounded-md p-2 shadow-lg" />
          </div>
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