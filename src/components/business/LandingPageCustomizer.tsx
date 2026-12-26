import { useState, useEffect, useMemo, useRef } from "react";
import type { User } from "@supabase/supabase-js";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Save, Lock, Monitor, Smartphone, Tablet, Palette } from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { usePermissions } from "@/hooks/use-permissions";
import { BodySettings } from "./personalization/BodySettings";
import { HeaderSettings } from "./personalization/HeaderSettings";
import { HeroSettings } from "./personalization/HeroSettings";
import { ServicesSettings } from "./personalization/ServicesSettings";
import { ProfessionalsSettings } from "./personalization/ProfessionalsSettings";
import { AboutSettings } from "./personalization/AboutSettings";
import { FooterSettings } from "./personalization/FooterSettings";
import { IntegrationsSettings } from "./personalization/IntegrationsSettings";
import { sanitizeIntegrations, validIntegrationId } from "@/lib/marketingIntegrations";
import { StepsSettings } from "./personalization/StepsSettings";
import { type CustomizationData, defaultTypography, defaultStepsConfig } from "./personalization/types";

interface LandingPageCustomizerProps {
  companyId: string;
  companyPlan: string;
  canEdit: boolean;
  className?: string;
}

export function LandingPageCustomizer({ companyId, companyPlan, canEdit, className }: LandingPageCustomizerProps) {
  const [customization, setCustomization] = useState<CustomizationData | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [previewDevice, setPreviewDevice] = useState<"desktop" | "tablet" | "mobile">("desktop");
  const [authUser, setAuthUser] = useState<User | null>(null);
  const previewWrapRef = useRef<HTMLDivElement>(null);
  const [previewWrapWidth, setPreviewWrapWidth] = useState(0);
  useEffect(() => {
    const el = previewWrapRef.current; if (!el) return;
    const ro = new ResizeObserver(() => setPreviewWrapWidth(el.clientWidth));
    ro.observe(el); setPreviewWrapWidth(el.clientWidth);
    return () => ro.disconnect();
  }, [customization]);
  const { toast } = useToast();
  const { hasPermission, loading: permissionsLoading } = usePermissions(companyId, authUser);

  const isPremiumPlan = companyPlan !== "starter";
  const canManageLandingPage = canEdit || hasPermission("settings.manage");
  const isLocked = !isPremiumPlan || !canManageLandingPage;

  const defaultData: CustomizationData = {
    body: { font_family: 'Inter', background_color: '#ffffff' },
    header: {
      position: 'fixed',
      background_type: 'solid',
      background_color: '#3b82f6',
      background_gradient: null,
      menu_typography: { ...defaultTypography, color: '#ffffff' },
      buttons: { background_color: '#ffffff', typography: { ...defaultTypography, color: '#3b82f6' } }
    },
    hero: {
      background_type: 'gradient',
      background_color: '#3b82f6',
      background_gradient: { type: 'linear', angle: 135, colors: ['#3b82f6', '#8b5cf6'] },
      title_typography: { ...defaultTypography, size: 48, weight: '700', color: '#ffffff', text: 'Agendamentos Inteligentes' },
      description_typography: { ...defaultTypography, size: 18, color: '#e2e8f0', text: 'Transforme seu negócio com nossa plataforma.' },
      buttons: { background_color: '#ffffff', typography: { ...defaultTypography, color: '#3b82f6', text: 'Agendar Agora' } },
      show: true
    },
    services: {
      background_color: '#f8fafc',
      title_typography: { ...defaultTypography, size: 32, weight: '700', alignment: 'center', text: 'Nossos Serviços' }
    },
    professionals: {
      background_color: '#ffffff',
      title_typography: { ...defaultTypography, size: 32, weight: '700', alignment: 'center', text: 'Profissionais' }
    },
    about: {
      background_color: '#f8fafc',
      title_typography: { ...defaultTypography, size: 32, weight: '700', text: 'Sobre a Empresa' }
    },
    footer: {
      background_type: 'solid',
      background_color: '#1e293b',
      background_gradient: null,
      typography: { ...defaultTypography, color: '#ffffff' }
    },
    extra: { integrations: {}, lead_form: { enabled: false, show_email: true, show_message: true } },
    steps: defaultStepsConfig
  };

  useEffect(() => {
    supabase.auth.getUser().then(({ data }) => setAuthUser(data.user));
  }, []);

  useEffect(() => {
    fetchCustomization();
  }, [companyId]);

  const fetchCustomization = async () => {
    try {
      const { data, error } = await supabase
        .from('company_customizations')
        .select('theme')
        .eq('company_id', companyId)
        .maybeSingle();

      if (error && error.code !== 'PGRST116') throw error;

      if (data && data.theme) {
        const theme:any=data.theme; setCustomization({ ...defaultData, ...theme, extra:{integrations:sanitizeIntegrations(theme.extra?.integrations),lead_form:theme.extra?.lead_form||defaultData.extra.lead_form} });
      } else {
        setCustomization(defaultData);
      }
    } catch (error) {
      console.error('Error fetching customization:', error);
      toast({ title: "Erro", description: "Erro ao carregar configurações", variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  const saveCustomization = async () => {
    if (!customization) return;
    if (Object.entries(customization.extra.integrations||{}).some(([k,v])=>!validIntegrationId(k as any,v as string))) { toast({title:"ID inválido",description:"Confira os IDs em Integrações.",variant:"destructive"}); return; }
    setSaving(true);
    try {
      const { error } = await supabase
        .from('company_customizations')
        .upsert(
          {
            company_id: companyId,
            theme: {...customization,extra:{integrations:sanitizeIntegrations(customization.extra.integrations),lead_form:customization.extra.lead_form}},
            updated_at: new Date().toISOString()
          },
          { onConflict: 'company_id' }
        );

      if (error) throw error;
      toast({ title: "Sucesso", description: "Personalização salva!" });
    } catch (error) {
      console.error('Error saving customization:', error);
      toast({ title: "Erro", description: "Erro ao salvar", variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const deviceWidth = previewDevice === "desktop" ? 1280 : previewDevice === "tablet" ? 768 : 390;
  const previewScale = previewWrapWidth ? Math.min(1, previewWrapWidth / deviceWidth) : 1;
  const previewHtml = useMemo(() => {
    if (!customization) return "";
    const c: any = customization;
    const esc = (v: any) => String(v ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;");
    const heroBg = c.hero?.background_type === "gradient" && c.hero?.background_gradient
      ? `linear-gradient(${c.hero.background_gradient.angle ?? 135}deg, ${(c.hero.background_gradient.colors||[]).join(",")})`
      : (c.hero?.background_color || "#3b82f6");
    const extra = c.extra?.lead_form?.enabled ? `<section><h2>${esc(c.extra.lead_form.title||"Fale com a gente")}</h2><div class="card">Formulário de contato</div></section>` : "";
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
      *{box-sizing:border-box}body{margin:0;font-family:${esc(c.body?.font_family||"Inter")},sans-serif;background:${esc(c.body?.background_color||"#fff")}}
      header{padding:16px 24px;background:${esc(c.header?.background_color||"#3b82f6")};color:${esc(c.header?.menu_typography?.color||"#fff")};display:flex;justify-content:space-between;align-items:center}
      .hero{padding:64px 24px;text-align:center;background:${heroBg};color:${esc(c.hero?.title_typography?.color||"#fff")}}
      .hero h1{font-size:${Number(c.hero?.title_typography?.size)||48}px;margin:0 0 12px}.hero p{font-size:${Number(c.hero?.description_typography?.size)||18}px;color:${esc(c.hero?.description_typography?.color||"#e2e8f0")}}
      .btn{display:inline-block;margin-top:16px;padding:12px 24px;border-radius:8px;background:${esc(c.hero?.buttons?.background_color||"#fff")};color:${esc(c.hero?.buttons?.typography?.color||"#3b82f6")};font-weight:600}
      section{padding:48px 24px}section h2{text-align:center}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;max-width:1000px;margin:24px auto}
      .card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:20px;text-align:center}
      footer{padding:24px;text-align:center;background:${esc(c.footer?.background_color||"#1e293b")};color:${esc(c.footer?.typography?.color||"#fff")}}
      @media(max-width:700px){.grid{grid-template-columns:1fr}.hero h1{font-size:32px}}
    </style></head><body>
      <header><strong>Sua Empresa</strong><span>Início&nbsp;&nbsp;Serviços&nbsp;&nbsp;Profissionais</span></header>
      ${c.hero?.show === false ? "" : `<div class="hero"><h1>${esc(c.hero?.title_typography?.text||"Agendamentos Inteligentes")}</h1><p>${esc(c.hero?.description_typography?.text||"")}</p><span class="btn">${esc(c.hero?.buttons?.typography?.text||"Agendar Agora")}</span></div>`}
      <section style="background:${esc(c.services?.background_color||"#f8fafc")}"><h2>${esc(c.services?.title_typography?.text||"Nossos Serviços")}</h2><div class="grid"><div class="card">Serviço 1</div><div class="card">Serviço 2</div><div class="card">Serviço 3</div></div></section>
      <section style="background:${esc(c.professionals?.background_color||"#fff")}"><h2>${esc(c.professionals?.title_typography?.text||"Profissionais")}</h2><div class="grid"><div class="card">Profissional 1</div><div class="card">Profissional 2</div><div class="card">Profissional 3</div></div></section>
      ${extra}
      <footer>Sua Empresa</footer></body></html>`;
  }, [customization]);

  if (permissionsLoading) return <div className="p-8 text-center">Carregando permissões...</div>;
  if (!hasPermission('settings.view_landing_page')) return null;
  if (loading) return <div className="p-8 text-center">Carregando...</div>;
  if (!customization) return null;

  return (
    <Card className={`w-full max-w-full min-w-0 overflow-hidden ${className ?? ""}`}>
      <CardHeader className="flex flex-col items-stretch gap-3 px-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <div className="flex min-w-0 items-center gap-2">
          <Palette className="h-5 w-5 shrink-0" />
          <CardTitle className="min-w-0 break-words text-xl leading-tight sm:text-2xl">Personalização da Landing Page</CardTitle>
          {isLocked && <Badge variant="secondary"><Lock className="w-3 h-3 mr-1" /> Bloqueado</Badge>}
        </div>
        <div className="flex w-full items-center gap-2 sm:w-auto">
          <div className="flex shrink-0 rounded-md bg-muted p-1">
            <Button variant={previewDevice === "desktop" ? "secondary" : "ghost"} size="icon" onClick={() => setPreviewDevice("desktop")}><Monitor className="w-4 h-4" /></Button>
            <Button variant={previewDevice === "tablet" ? "secondary" : "ghost"} size="icon" onClick={() => setPreviewDevice("tablet")}><Tablet className="w-4 h-4" /></Button>
            <Button variant={previewDevice === "mobile" ? "secondary" : "ghost"} size="icon" onClick={() => setPreviewDevice("mobile")}><Smartphone className="w-4 h-4" /></Button>
          </div>
          <span className="text-xs text-muted-foreground">{deviceWidth}px</span>
        </div>
      </CardHeader>
      <CardContent className="min-w-0 px-4 sm:px-6">
        <div ref={previewWrapRef} className="mb-4 w-full min-w-0 overflow-hidden rounded-lg border bg-muted/40">
          <div style={{ height: 560 * previewScale }} className="relative w-full overflow-hidden">
            <iframe title="Pré-visualização da landing page" sandbox="" srcDoc={previewHtml}
              style={{ width: deviceWidth, height: 560, transform: `scale(${previewScale})`, transformOrigin: "top left" }}
              className="absolute left-0 top-0 border-0 bg-white" />
          </div>
        </div>
        <Tabs defaultValue="body" className="min-w-0">
          <TabsList className="grid h-auto w-full grid-cols-3 gap-1 sm:grid-cols-5 lg:grid-cols-9">
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="body">Corpo</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="header">Header</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="hero">Hero</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="services">Serviços</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="professionals">Profissionais</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="about">Sobre</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="footer">Rodapé</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="steps">Steps</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="extra">Integrações</TabsTrigger>
          </TabsList>

          <TabsContent value="body" className="pt-4"><BodySettings config={customization.body as any} onChange={(val) => setCustomization({ ...customization, body: val as any })} disabled={isLocked} /></TabsContent>
          <TabsContent value="header" className="pt-4"><HeaderSettings config={customization.header as any} onChange={(val) => setCustomization({ ...customization, header: val as any })} disabled={isLocked} /></TabsContent>
          <TabsContent value="hero" className="pt-4"><HeroSettings config={customization.hero as any} onChange={(val) => setCustomization({ ...customization, hero: val as any })} disabled={isLocked} /></TabsContent>
          <TabsContent value="services" className="pt-4"><ServicesSettings config={customization.services} onChange={(val) => setCustomization({ ...customization, services: val })} disabled={isLocked} /></TabsContent>
          <TabsContent value="professionals" className="pt-4"><ProfessionalsSettings config={customization.professionals} onChange={(val) => setCustomization({ ...customization, professionals: val })} disabled={isLocked} /></TabsContent>
          <TabsContent value="about" className="pt-4"><AboutSettings config={customization.about} onChange={(val) => setCustomization({ ...customization, about: val })} disabled={isLocked} /></TabsContent>
          <TabsContent value="footer" className="pt-4"><FooterSettings config={customization.footer as any} onChange={(val) => setCustomization({ ...customization, footer: val as any })} disabled={isLocked} /></TabsContent>
          <TabsContent value="steps" className="pt-4"><StepsSettings config={customization.steps || defaultStepsConfig} onChange={(val) => setCustomization({ ...customization, steps: val })} disabled={isLocked} /></TabsContent>
          <TabsContent value="extra" className="pt-4"><IntegrationsSettings config={customization.extra} onChange={(val:any) => setCustomization({ ...customization, extra: val })} disabled={isLocked} /></TabsContent>
        </Tabs>
        <Button className="mt-4 w-full sm:w-auto" onClick={saveCustomization} disabled={saving || isLocked}><Save className="w-4 h-4 mr-2" />{saving ? "Salvando..." : "Salvar"}</Button>
      </CardContent>
    </Card>
  );
}
