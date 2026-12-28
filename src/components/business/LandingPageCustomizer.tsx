import { useState, useEffect, useMemo, useRef } from "react";
import type { User } from "@supabase/supabase-js";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Save, Lock, Palette, X, Eye } from "lucide-react";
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
import { InstagramSettings } from "./personalization/InstagramSettings";
import { sanitizeInstagramFeed } from "@/lib/instagramFeed";
import { sanitizeIntegrations, validIntegrationId } from "@/lib/marketingIntegrations";
import { StepsSettings } from "./personalization/StepsSettings";
import { ClientAreaSettings } from "./personalization/ClientAreaSettings";
import { defaultClientAreaTheme, sanitizeClientAreaTheme, validClientLogoUrl } from "@/lib/clientAreaTheme";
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
  const [authUser, setAuthUser] = useState<User | null>(null);
  const previewWrapRef = useRef<HTMLDivElement>(null);
  const previewFrameRef = useRef<HTMLIFrameElement>(null);
  const [activeTab, setActiveTab] = useState("body");
  const [previewOpen, setPreviewOpen] = useState(true);
  const [companyName, setCompanyName] = useState("");
  const [fallbackLogoUrl, setFallbackLogoUrl] = useState<string | null>(null);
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
    extra: { integrations: {}, lead_form: { enabled: false, show_email: true, show_message: true }, instagram_feed: { enabled: false, username: "", title: "", refresh_hours: 12, position: "after_about" } },
    client_area: defaultClientAreaTheme,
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
      const [{ data, error }, { data: companyRow }] = await Promise.all([
        supabase.from('company_customizations').select('theme,logo_type,logo_url,logo_upload_path').eq('company_id', companyId).maybeSingle(),
        supabase.from('companies').select('name,logo_url').eq('id', companyId).maybeSingle(),
      ]);
      setCompanyName(companyRow?.name || "");
      setFallbackLogoUrl(
        (data as any)?.logo_type === 'url' && (data as any)?.logo_url ? (data as any).logo_url
        : (data as any)?.logo_type === 'upload' && (data as any)?.logo_upload_path
          ? supabase.storage.from('company-logos').getPublicUrl((data as any).logo_upload_path).data.publicUrl
          : companyRow?.logo_url || null);

      if (error && error.code !== 'PGRST116') throw error;

      if (data && data.theme) {
        const theme:any=data.theme; setCustomization({ ...defaultData, ...theme, client_area: sanitizeClientAreaTheme(theme.client_area), extra:{integrations:sanitizeIntegrations(theme.extra?.integrations),lead_form:theme.extra?.lead_form||defaultData.extra.lead_form,instagram_feed:sanitizeInstagramFeed(theme.extra?.instagram_feed)} });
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
    if (customization.extra.instagram_feed?.enabled && !sanitizeInstagramFeed(customization.extra.instagram_feed).username) { toast({title:"Perfil do Instagram inválido",description:"Na aba Instagram, informe o @ ou o link do perfil público, ou desative o feed.",variant:"destructive"}); setActiveTab("instagram"); setPreviewOpen(true); return; }
    if (customization.client_area?.logo_url && !validClientLogoUrl(customization.client_area.logo_url)) { toast({title:"Logo inválida",description:"Na aba Área do cliente, o endereço da logo precisa começar com https:// (ou deixe vazio).",variant:"destructive"}); setActiveTab("client_area"); return; }
    setSaving(true);
    try {
      const { error } = await supabase
        .from('company_customizations')
        .upsert(
          {
            company_id: companyId,
            theme: {...customization,client_area:sanitizeClientAreaTheme(customization.client_area),extra:{integrations:sanitizeIntegrations(customization.extra.integrations),lead_form:customization.extra.lead_form,instagram_feed:sanitizeInstagramFeed(customization.extra.instagram_feed)}},
            updated_at: new Date().toISOString()
          },
          { onConflict: 'company_id' }
        );

      if (error) throw error;
      toast({ title: "Sucesso", description: "Personalização salva e aplicada (landing e área do cliente)!" });
    } catch (error) {
      console.error('Error saving customization:', error);
      toast({ title: "Erro", description: "Erro ao salvar", variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  // Âncora do preview: última seção/step aberta explicitamente (aba, bloco
  // ou bloco de step) + deslocamento manual dentro dela. Editar um campo regenera o
  // srcDoc e recarrega o iframe; ao recarregar, o preview volta pra âncora
  // (nunca pro topo da landing) sem rolar de novo por conta da edição.
  const previewAnchorRef = useRef("body");
  const previewOffsetRef = useRef(0);
  const previewRestoringRef = useRef(false);
  const previewAlignGenRef = useRef(0);
  const previewAnchorTop = (tab: string) => {
    const frame = previewFrameRef.current; const win = frame?.contentWindow; const doc = frame?.contentDocument;
    const el = doc?.getElementById(`preview-${tab}`) as HTMLElement | null;
    if (!win || !doc || !el) return null;
    const headerEl = doc.getElementById("preview-header") as HTMLElement | null;
    const headerSticky = headerEl && ["sticky","fixed"].includes(win.getComputedStyle(headerEl).position);
    const headerH = tab === "header" || tab === "body" || !headerSticky ? 0 : headerEl.getBoundingClientRect().height;
    // Topo exato da seção: nada da seção anterior aparecendo acima dela.
    return Math.max(0, el.getBoundingClientRect().top + win.scrollY - headerH);
  };
  const scrollPreviewToTab = (tab: string, behavior: ScrollBehavior = "smooth", offset = 0) => {
    const win = previewFrameRef.current?.contentWindow;
    const top = previewAnchorTop(tab);
    if (!win || top === null) return false;
    win.scrollTo({ top: Math.max(0, top + offset), left: 0, behavior });
    return true;
  };
  // Alinha o topo exato da seção/step no topo do preview e RECONFERE:
  // reaplica em vários tempos (fonte/layout assentando depois do clique
  // empurrava a seção pra baixo e ela começava no fim do preview) até o
  // topo da seção bater no topo visível. Toque/rolagem manual cancela.
  const alignPreview = (tab: string, offset: number) => {
    const gen = ++previewAlignGenRef.current;
    previewRestoringRef.current = true;
    const apply = () => { if (previewAlignGenRef.current === gen) scrollPreviewToTab(tab, "auto", offset); };
    apply();
    requestAnimationFrame(apply);
    [60, 150, 350, 700].forEach((ms) => window.setTimeout(apply, ms));
    const doc = previewFrameRef.current?.contentDocument;
    doc?.fonts?.ready.then(apply).catch(() => {});
    window.setTimeout(() => {
      if (previewAlignGenRef.current === gen) { apply(); previewRestoringRef.current = false; }
    }, 900);
  };
  const restorePreviewPosition = () => {
    // Recarga do srcDoc (edição) ou remontagem (reabrir): volta pra âncora
    // com o deslocamento manual, reaplicando após o layout assentar — no
    // iOS, restaurar só no onLoad cai no topo.
    alignPreview(previewAnchorRef.current, previewOffsetRef.current);
  };
  const goPreviewTab = (tab: string) => {
    previewAnchorRef.current = tab;
    previewOffsetRef.current = 0;
    setPreviewOpen(true);
    // Rolagem programática não pode virar "deslocamento manual": sem a
    // trava, o listener de scroll gravava offset negativo durante a
    // animação e a próxima edição restaurava o preview no vão escuro
    // entre os steps (tela preta). Instantânea + reaplicada após o layout.
    alignPreview(tab, 0);
  };
  const handlePreviewLoad = () => {
    const frame = previewFrameRef.current; const win = frame?.contentWindow; const doc = frame?.contentDocument;
    if (!win || !doc) return;
    win.addEventListener("scroll", () => {
      if (previewRestoringRef.current) return;
      const top = previewAnchorTop(previewAnchorRef.current);
      if (top !== null) previewOffsetRef.current = win.scrollY - top;
    }, { passive: true });
    // Rolagem manual manda: cancela reaplicações pendentes do alinhamento.
    const cancelAlign = () => { previewAlignGenRef.current++; previewRestoringRef.current = false; };
    win.addEventListener("touchstart", cancelAlign, { passive: true });
    win.addEventListener("wheel", cancelAlign, { passive: true });
    restorePreviewPosition();
  };
  useEffect(() => { if (previewOpen && activeTab !== "client_area") goPreviewTab(activeTab); }, [activeTab]);
  const previewHtml = useMemo(() => {
    if (!customization) return "";
    const c: any = customization;
    const esc = (v: any) => String(v ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/"/g,"&quot;");
    const num = (v:any,d:number)=>Number.isFinite(Number(v))?Number(v):d;
    const grad=(g:any)=>g?.type==="radial"?`radial-gradient(circle,${(g.colors||[]).map(esc).join(",")})`:`linear-gradient(${num(g?.angle,135)}deg,${(g?.colors||[]).map(esc).join(",")})`;
    const bg=(o:any,d="#fff")=>o?.background_type==="gradient"&&o?.background_gradient?grad(o.background_gradient):esc(o?.background_color||d);
    const typo=(t:any,d:any={})=>{t={...d,...(t||{})};const base=`font-family:'${esc(t.family||c.body?.default_font_family||c.body?.font_family||"Inter")}',sans-serif;font-size:${num(t.size,16)}px;font-weight:${esc(t.weight||"400")};text-align:${esc(t.alignment||"left")};line-height:${num(t.lineHeight,1.2)};letter-spacing:${num(t.letterSpacing,0)}px;`;
      return t.colorType==="gradient"&&t.gradient?base+`background:${grad(t.gradient)};-webkit-background-clip:text;background-clip:text;color:transparent;`:base+`color:${esc(t.color||c.body?.default_text_color||"#111827")};`;};
    const btn=(b:any,d="#3b82f6")=>b?`display:inline-block;background:${bg(b,d)};border-radius:${num(b.border_radius,8)}px;padding:${num(b.padding_v,10)}px ${num(b.padding_h,24)}px;${typo(b.typography,{color:"#fff",weight:"600",alignment:"center"})}`:"";
    const card=(k:any)=>k?`background:${bg(k,"#fff")};border-radius:${num(k.border_radius,12)}px;${k.has_border===false?"border:none;":`border:${num(k.border_width,1)}px solid ${esc(k.border_color||"#e2e8f0")};`}${k.has_shadow?`box-shadow:${num(k.shadow_offset_x,0)}px ${num(k.shadow_offset_y,4)}px ${num(k.shadow_blur,12)}px ${num(k.shadow_spread,0)}px ${esc(k.shadow_color||"rgba(0,0,0,.15)")};`:""}`:"background:#fff;border:1px solid #e2e8f0;border-radius:12px";
    const badge=(b:any,label:string)=>b?`<span style="${btn(b,"#1e293b")}">${label}</span>`:"";
    const section=(id:string,o:any,fallback:string,inner:string)=>o?.show===false?`<section id="preview-${id}" style="background:${bg(o,"#f8fafc")}"><p class="hidden-note">Seção oculta na landing</p></section>`:`<section id="preview-${id}" style="background:${bg(o,"#f8fafc")}"><h2 style="${typo(o?.title_typography,{size:32,weight:"700",alignment:"center"})}">${esc(o?.title_typography?.text||fallback)}</h2>${inner}</section>`;
    const serviceCards=[1,2,3].map(i=>`<div class="card" style="${card(c.services?.cards)}"><h3 style="${typo(c.services?.cards?.title_typography,{size:18,weight:"600",alignment:"center"})}">Serviço ${i}</h3><p style="${typo(c.services?.cards?.description_typography,{size:14,alignment:"center"})}">Descrição do serviço</p><p style="${typo(c.services?.cards?.price_typography,{size:16,weight:"700",alignment:"center"})}">R$ 50,00</p>${i===1?badge(c.services?.badge_combos,"Combo"):""}</div>`).join("");
    const proCards=[1,2,3].map(i=>`<div class="card" style="${card(c.professionals?.cards)}"><h3 style="${typo(c.professionals?.cards?.title_typography,{size:18,weight:"600",alignment:"center"})}">Profissional ${i}</h3><p style="${typo(c.professionals?.cards?.description_typography,{size:14,alignment:"center"})}">Especialista</p>${c.professionals?.badge?.enabled?badge(c.professionals.badge,"Destaque"):""}</div>`).join("");
    const aboutInner=`${c.about?.show_description===false?"":`<p style="${typo(c.about?.description_typography,{size:16,alignment:"center"})}">Conheça nossa empresa e nossa história.</p>`}<div class="grid">${c.about?.show_business_hours?`<div class="card" style="${card(c.about?.cards)}"><p style="${typo(c.about?.cards?.description_typography,{size:14,alignment:"center"})}">Seg–Sex · 9h às 18h</p></div>`:""}${c.about?.show_map?`<div class="card" style="${card(c.about?.cards)}"><p style="${typo(c.about?.cards?.description_typography,{size:14,alignment:"center"})}">Mapa da empresa</p></div>`:""}</div>`;
    const stepKeys=["services","professional","calendar","slots","login","payment","confirmation"];
    const stepNames:any={services:"Serviços",professional:"Profissional",calendar:"Data",slots:"Horários",login:"Confirmação dos Dados",payment:"Pagamento",confirmation:"Agendamento Confirmado"};
    const stepBox=(k:string,inner:string)=>{const st=c.steps?.[k]||{};const isPay=k==="payment";
      const bgc=isPay?(st.modal_background_type==="gradient"&&st.modal_background_gradient?grad(st.modal_background_gradient):esc(st.modal_background_color||"#fff")):(st.container_background_type==="gradient"&&st.container_background_gradient?grad(st.container_background_gradient):esc(st.container_background_color||"#fff"));
      const bc=isPay?st.modal_border_color:st.container_border_color; const bw=isPay?1:(st.container_border_width??1);
      const rad=isPay?(st.modal_border_radius??12):(st.container_border_radius??12);
      const title=isPay?st.modal_title_typography:st.title_typography; const desc=st.description_typography;
      return `<div id="preview-step-${k}" style="max-width:560px;margin:0 auto 16px;padding:24px;background:${bgc};border-radius:${num(rad,12)}px;border:${num(bw,1)}px solid ${esc(bc||"#e2e8f0")}"><h2 style="${typo(title,{size:24,weight:"700"})};margin:0 0 4px">${esc(title?.text||stepNames[k])}</h2>${isPay?"":`<p style="${typo(desc,{size:14,color:"#64748b"})};margin:0 0 16px">${esc(desc?.text||"Passo de agendamento")}</p>`}${inner}</div>`;};
    const itemCard=(st:any,label:string,sub:string,sel:boolean)=>{const ic=st.item_card;const base=ic?card(ic):"background:#0f172a;color:#fff;border-radius:8px";
      const selStyle=sel?`background:${esc(st.item_selected_background_color||"#eff6ff")};border:2px solid ${esc(st.item_selected_border_color||"#22c55e")};color:${esc(st.item_selected_text_color||"#0f172a")};`:"";
      return `<div style="${base};${selStyle}padding:16px;margin-bottom:12px;text-align:left"><strong style="${typo(ic?.title_typography,{size:17,weight:"600"})};${sel&&st.item_selected_text_color?`color:${esc(st.item_selected_text_color)};`:""}">${label}</strong>${sel?` <span style="float:right;color:${esc(st.check_color||"#3b82f6")};font-size:20px">✓</span>`:""}<div style="${typo(ic?.description_typography,{size:13,color:"#94a3b8"})};${sel&&st.item_selected_text_color?`color:${esc(st.item_selected_text_color)};`:""}">${sub}</div></div>`;};
    const stepBtns=(st:any)=>`<div style="display:flex;gap:8px;margin-top:16px"><span style="${btn(st.back_button,"#e2e8f0")};flex:1;text-align:center">Voltar</span><span style="${btn(st.continue_button)};flex:1;text-align:center">Continuar</span></div>`;
    const summaryHtml=(st:any)=>`<div style="background:${esc(st.summary_background_color||"#f1f5f9")};border:${num(st.summary_border_width,0)}px solid ${esc(st.summary_border_color||"#e2e8f0")};border-radius:${num(st.summary_border_radius,8)}px;padding:16px">${[["Serviço:","Corte"],["Profissional:","Profissional 1"],["Data:","29/12/2026"],["Horário:","09:00"],["Valor:","R$ 45,00"]].map(([a,b])=>`<div style="display:flex;justify-content:space-between;padding:3px 0"><span style="${typo(st.summary_label_typography,{size:14,color:"#64748b"})};text-align:left">${a}</span><span style="${typo(st.summary_value_typography,{size:14,weight:"500"})};text-align:right">${b}</span></div>`).join("")}<div style="display:flex;justify-content:space-between;color:${esc(st.discount_color||"#059669")}"><span>Cupom:</span><span>− R$ 5,00</span></div></div>`;
    const inputHtml=(st:any,label:string,ph:string)=>`<div style="margin-top:14px;text-align:left"><div style="${typo(st.input_label_typography,{size:14,weight:"500"})};margin-bottom:6px">${label}</div><div style="background:${esc(st.input_background_color||"#fff")};color:${esc(st.input_placeholder_color||"#94a3b8")};border:1px solid ${esc(st.input_border_color||"#e2e8f0")};border-radius:${num(st.input_border_radius,8)}px;padding:10px 12px">${ph}</div></div>`;
    const calHtml=(st:any)=>{const days=[27,28,29,30,31,1,2];const cell=(d:number,kind:string)=>{const map:any={sel:[st.selected_date_color||"#22c55e",st.selected_date_text_color||"#fff"],today:["transparent",st.current_date_text_color||st.current_date_color||"#8b5cf6"],av:[(st.available_date_color||"#3b82f6")+"33",st.available_date_text_color||"#1e293b"],un:[st.unavailable_date_color||"#cbd5e1",st.unavailable_date_text_color||"#94a3b8"]};const [b,col]=map[kind];return `<span style="display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;border-radius:8px;background:${esc(b)};color:${esc(col)};${kind==="today"?`box-shadow:inset 0 0 0 2px ${esc(st.current_date_color||"#8b5cf6")};font-weight:700;`:""}">${d}</span>`;};
      return `<p style="${typo(st.section_label_typography,{size:16,weight:"500"})};margin:0 0 8px">Datas disponíveis</p><div style="background:${esc(st.calendar_frame_background_color||"#f8fafc")};border:${num(st.calendar_frame_border_width,2)}px solid ${esc(st.calendar_frame_border_color||"#bbf7d0")};border-radius:${num(st.calendar_frame_border_radius,12)}px;padding:16px"><div style="display:flex;justify-content:space-between;color:${esc(st.calendar_nav_button_color||"#3b82f6")}"><span>‹</span><strong style="color:${esc(st.calendar_header_color||"#1e293b")}">dezembro 2026</strong><span>›</span></div><div style="display:flex;justify-content:space-around;color:${esc(st.weekday_color||"#64748b")};font-size:12px;margin:10px 0 6px">${["dom","seg","ter","qua","qui","sex","sab"].map(d=>`<span>${d}</span>`).join("")}</div><div style="display:flex;justify-content:space-around">${cell(27,"sel")}${cell(28,"un")}${cell(29,"av")}${cell(30,"un")}${cell(31,"today")}${cell(1,"un")}${cell(2,"un")}</div></div>`;};
    const slotsHtml=(st:any)=>`<p style="${typo(st.section_label_typography,{size:16,weight:"500"})};margin:0 0 8px">Horários disponíveis</p><div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px">${["06:00","06:30","07:00","07:30","08:00","08:30","09:00","09:30"].map((h,i)=>`<span style="${typo(st.slot_typography,{size:14,weight:"500",alignment:"center"})};padding:10px 0;border-radius:${num(st.slot_border_radius,8)}px;border:${num(st.slot_border_width,1)}px solid ${esc(i===6?(st.slot_selected_color||"#3b82f6"):(st.slot_border_color||"#e2e8f0"))};background:${esc(i===6?(st.slot_selected_color||"#3b82f6"):(st.slot_background_color||"#fff"))};color:${esc(i===6?(st.slot_selected_text_color||"#fff"):(st.slot_text_color||"#0f172a"))}">${h}</span>`).join("")}</div>`;
    const payHtml=(st:any)=>`<p style="text-align:center;color:${esc(st.modal_muted_color||"#64748b")};margin:0">Valor: <strong style="color:${esc(st.modal_text_color||"#0f172a")}">R$ 45,00</strong><br><span style="color:${esc(st.countdown_color||"#d97706")};font-weight:600">Horário reservado para você por 9:07</span></p>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:16px 0">${[["PIX",true],["Cartão de Crédito",false]].map(([m,sel]:any)=>`<span style="padding:12px;border-radius:${num(st.method_border_radius,8)}px;border:1px solid ${esc(sel?(st.method_selected_border_color||"#22c55e"):(st.method_border_color||"#e2e8f0"))};background:${esc(sel?(st.method_selected_background_color||"#f0fdf4"):(st.method_background_color||"#fff"))};color:${esc(sel?(st.method_selected_text_color||"#0f172a"):(st.method_text_color||"#0f172a"))}">${m}</span>`).join("")}</div>
      <p style="font-size:12px;color:${esc(st.hint_color||st.modal_muted_color||"#64748b")};text-align:left">Débito só no local, na maquininha.</p>
      ${inputHtml(st,"CPF/CNPJ do pagador","Apenas números")}
      <div style="margin-top:14px"><span style="${btn(st.primary_button,"#22c55e")};display:block;text-align:center">Gerar pagamento</span></div>
      <div style="text-align:center;margin-top:18px"><div style="display:inline-block;padding:14px;background:${esc(st.qr_frame_background_color||"#fff")};border:1px solid ${esc(st.qr_frame_border_color||"#e2e8f0")};border-radius:${num(st.qr_frame_border_radius,12)}px;font-size:64px;line-height:1">▦</div>
      <p style="font-size:11px;word-break:break-all;background:${esc(st.payload_background_color||"#f8fafc")};color:${esc(st.payload_text_color||"#64748b")};border:1px solid ${esc(st.qr_frame_border_color||"#e2e8f0")};border-radius:8px;padding:8px">00020126…codigo-pix-copia-e-cola…6304</p>
      <span style="${btn(st.copy_button,"#f1f5f9")}">Copiar código PIX</span>
      <p style="color:${esc(st.waiting_color||"#64748b")};font-size:12px"><span style="color:${esc(st.spinner_color||"#3b82f6")}">◌</span> Aguardando confirmação...</p></div>
      <div style="margin-top:14px"><span style="${btn(st.pay_later_button,"#f1f5f9")};display:block;text-align:center">Pagar no local</span></div>
      <div style="text-align:center;margin-top:10px"><span style="${btn(st.back_button,"#e2e8f0")}">Fechar</span></div>`;
    const successHtml=(st:any)=>`<div style="text-align:center"><div style="width:64px;height:64px;margin:0 auto 12px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:${esc(st.success_icon_background_color||"#dcfce7")};color:${esc(st.success_icon_color||"#22c55e")};font-size:34px;${st.success_animation==="pulse"?"animation:igIn 1s ease-in-out infinite alternate;":st.success_animation==="none"?"":"animation:igIn .45s ease both;"}">✓</div></div>
      ${summaryHtml(st)}
      <div style="margin-top:16px;text-align:center;background:${esc(st.password_card_background_color||"#f0fdf4")};border:1px solid ${esc(st.password_card_border_color||"#bbf7d0")};border-radius:${num(st.password_card_border_radius,8)}px;padding:16px">
      <p style="color:${esc(st.password_label_color||"#64748b")};margin:0">Sua senha de atendimento</p>
      <p style="color:${esc(st.password_text_color||"#0f172a")};font-size:36px;font-weight:700;letter-spacing:8px;margin:6px 0">123456</p>
      <p style="color:${esc(st.password_hint_color||"#64748b")};font-size:13px;margin:0">Informe esta senha na chegada e na saída.</p></div>
      <p style="text-align:center"><span style="background:${esc(st.badge_background_color||"#22c55e")};color:${esc(st.badge_text_color||"#fff")};padding:4px 12px;border-radius:999px;font-size:13px;font-weight:600">Pago</span></p>
      <span style="${btn(st.pay_now_button||st.continue_button)};display:block;text-align:center;margin-bottom:8px">Pagar agora</span>
      <span style="${btn(st.home_button||st.continue_button)};display:block;text-align:center">Voltar ao Início</span>`;
    const stepInner=(k:string)=>{const st=c.steps?.[k]||{};
      if(k==="services")return itemCard(st,"Serviço 1","60 min · R$ 45,00",true)+itemCard(st,"Serviço 2","30 min · R$ 25,00",false)+stepBtns(st);
      if(k==="professional")return itemCard(st,"Profissional 1","",true)+itemCard(st,"Profissional 2","",false)+stepBtns(st);
      if(k==="calendar")return calHtml(st)+stepBtns(st);
      if(k==="slots")return slotsHtml(st)+stepBtns(st);
      if(k==="login")return summaryHtml(st)+inputHtml(st,"Cupom promocional (pagamento online)","Digite seu cupom")+`<div style="margin-top:8px"><span style="${btn(st.coupon_button||st.back_button,"#e2e8f0")}">Aplicar</span></div><p style="font-size:12px;color:${esc(st.hint_color||"#64748b")}">O desconto é aplicado somente ao pagamento online.</p>`+inputHtml(st,"Observações (opcional)","Alguma observação especial?")+stepBtns(st);
      if(k==="payment")return payHtml(st);
      return successHtml(st);};
    const steps=`<section id="preview-steps" style="background:${bg(c.body,"#fff")};padding:24px 16px">${stepKeys.map(k=>stepBox(k,stepInner(k))).join("")}</section>`;
    const igRaw=c.extra?.instagram_feed; const igSan=sanitizeInstagramFeed(igRaw); const ig=igRaw?{...igRaw,username:igSan.username}:igRaw; const igPos=igSan.position;
    const igBorder=igSan.photo_border_enabled?`border:${num(igSan.photo_border_width,1)}px solid ${esc(igSan.photo_border_color||"#e2e8f0")};`:"";
    const igAnim=igSan.animation_effect&&igSan.animation_effect!=="none"?`animation:igIn ${num(igSan.animation_duration_ms,600)}ms ease both;`:"";
    const igTiles=[1,2,3,4,5,6,7,8,9].map(i=>`<div style="${igAnim}animation-delay:${(i-1)*num(igSan.animation_stagger_ms,80)}ms;aspect-ratio:1;border-radius:${num(igSan.photo_border_radius,12)}px;${igBorder}background:linear-gradient(135deg,${["#feda75","#fa7e1e","#d62976","#962fbf","#4f5bd5"][i%5]},${["#fa7e1e","#d62976","#962fbf","#4f5bd5","#feda75"][i%5]});display:flex;align-items:center;justify-content:center;color:#fff;font-size:22px">◎</div>`).join("");
    const igBg=igSan.background_type||igSan.background_color?bg(igSan,"#f8fafc"):bg(c.about,"#f8fafc");
    const igTitle=igSan.title_typography||c.about?.title_typography;
    const igAlign=igSan.title_typography?.alignment||"center";
    const instagram=ig?.enabled?`<section id="preview-instagram" style="background:${igBg}"><h2 style="${typo(igTitle,{size:32,weight:"700",alignment:"center"})}">${esc((ig.title||"").trim()||"Siga a gente no Instagram")}</h2><p style="text-align:${esc(igAlign)};opacity:.75">@${esc(ig.username||"suaempresa")}</p><div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;max-width:760px;margin:24px auto">${igTiles}</div></section>`:`<section id="preview-instagram"><p class="hidden-note">Feed do Instagram desativado</p></section>`;
    const lead=c.extra?.lead_form;
    const extra=lead?.enabled?`<section id="preview-extra"><h2 style="${typo(null,{size:28,weight:"700",alignment:"center"})};color:#111827">${esc(lead.title||"Fale com a gente")}</h2><p style="text-align:center">${esc(lead.description||"")}</p><div class="card" style="max-width:420px;margin:auto">Nome<br><br>Telefone${lead.show_email?"<br><br>E-mail":""}${lead.show_message?"<br><br>Mensagem":""}<br><br><span style="${btn({background_color:"#3b82f6",typography:{color:"#fff",weight:"600"}})}">${esc(lead.button_text||"Quero contato")}</span></div></section>`:`<section id="preview-extra"><p class="hidden-note">Formulário de contato desativado</p></section>`;
    const families=[...new Set(JSON.stringify(c).match(/"family":"([^"]+)"/g)?.map(x=>x.slice(10,-1))||[])].filter(f=>/^[A-Za-z ]+$/.test(f));
    const fontLink=families.length?`<link href="https://fonts.googleapis.com/css2?${families.map(f=>"family="+encodeURIComponent(f).replace(/%20/g,"+")).join("&")}&display=swap" rel="stylesheet">`:"";
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${fontLink}<style>
      *{box-sizing:border-box;max-width:100%}html{overflow-y:auto;overflow-x:hidden!important}body{overflow-x:hidden!important;width:100%;touch-action:pan-y;overscroll-behavior:contain}body{margin:0;overflow-wrap:anywhere;font-family:'${esc(c.body?.default_font_family||c.body?.font_family||"Inter")}',sans-serif;font-size:${num(c.body?.default_font_size,16)}px;color:${esc(c.body?.default_text_color||"#111827")};background:${bg(c.body,"#fff")}}
      .wrap{width:100%;overflow-x:clip;max-width:${num(c.body?.max_width,1200)}px;margin:auto}header{position:${c.header?.position==="fixed"?"sticky":"relative"};top:0;z-index:2;padding:16px 24px;background:${bg(c.header,"#3b82f6")};display:flex;justify-content:space-between;align-items:center;gap:12px}
      .hero{padding:64px 24px;text-align:center;background:${bg(c.hero,"#3b82f6")}}section{padding:48px 24px;overflow-x:clip}.grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;max-width:1000px;margin:24px auto}
      .card{padding:20px;text-align:center}@keyframes igIn{from{opacity:0;transform:translateY(28px)}to{opacity:1;transform:none}}@media (prefers-reduced-motion: reduce){*{animation:none!important;transition:none!important}}footer{padding:24px;text-align:center}.hidden-note{text-align:center;opacity:.55}.slot{padding:8px 10px}
      @media(max-width:700px){.grid{grid-template-columns:1fr}header{flex-wrap:wrap}}
    </style></head><body><div class="wrap" id="preview-body">
      <header id="preview-header"><strong style="${typo(c.header?.menu_typography,{color:"#fff",weight:"700"})}">Sua Empresa</strong><span style="${typo(c.header?.menu_typography,{color:"#fff"})}">Início&nbsp;&nbsp;Serviços&nbsp;&nbsp;Profissionais</span><span style="${btn(c.header?.cta_button||c.header?.buttons,"#fff")}">Agendar</span></header>
      ${c.hero?.show===false?`<div class="hero" id="preview-hero"><p class="hidden-note">Hero oculto na landing</p></div>`:`<div class="hero" id="preview-hero"><h1 style="${typo(c.hero?.title_typography,{size:48,weight:"700",color:"#fff",alignment:"center"})};margin:0 0 12px">${esc(c.hero?.title_typography?.text||"Agendamentos Inteligentes")}</h1><p style="${typo(c.hero?.description_typography,{size:18,color:"#e2e8f0",alignment:"center"})};margin:0">${esc(c.hero?.description_typography?.text||"")}</p><span style="${btn(c.hero?.cta_button||c.hero?.buttons,"#fff")};margin-top:16px">${esc((c.hero?.cta_button||c.hero?.buttons)?.typography?.text||"Agendar Agora")}</span></div>`}
      ${igPos==="after_hero"?instagram:""}
      ${section("services",c.services,"Nossos Serviços",`<div class="grid">${serviceCards}</div>`)}
      ${igPos==="after_services"?instagram:""}
      ${section("professionals",c.professionals,"Profissionais",`<div class="grid">${proCards}</div>`)}
      ${igPos==="after_professionals"?instagram:""}
      ${section("about",c.about,"Sobre a Empresa",aboutInner)}
      ${steps}${igPos==="after_about"?instagram:""}${extra}${igPos==="before_footer"?instagram:""}
      <footer id="preview-footer" style="background:${bg(c.footer,"#1e293b")}"><h3 style="${typo(c.footer?.title_typography||c.footer?.typography,{color:"#fff",weight:"700",alignment:"center"})}">Sua Empresa</h3><p style="${typo(c.footer?.text_typography||c.footer?.typography,{color:"#fff",alignment:"center"})}">Todos os direitos reservados</p></footer>
    </div></body></html>`;
  }, [customization]);

  if (permissionsLoading) return <div className="p-8 text-center">Carregando permissões...</div>;
  if (!hasPermission('settings.view_landing_page')) return null;
  if (loading) return <div className="p-8 text-center">Carregando...</div>;
  if (!customization) return null;

  return (
    <Card className={`w-full max-w-full min-w-0 ${className ?? ""}`}>
      <CardHeader className="flex flex-col items-stretch gap-3 px-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <div className="flex min-w-0 items-center gap-2">
          <Palette className="h-5 w-5 shrink-0" />
          <CardTitle className="min-w-0 break-words text-xl leading-tight sm:text-2xl">Personalização da Landing e da Área do Cliente</CardTitle>
          {isLocked && <Badge variant="secondary"><Lock className="w-3 h-3 mr-1" /> Bloqueado</Badge>}
        </div>
      </CardHeader>
      <CardContent className="min-w-0 px-4 sm:px-6">
        {activeTab !== "client_area" && (previewOpen ? (
        <div className="sticky top-2 z-30 mb-4 max-w-full overflow-x-clip lg:static">
          <div ref={previewWrapRef} className="relative h-[36dvh] min-h-[220px] w-full max-w-full min-w-0 overflow-hidden overflow-x-clip rounded-lg border bg-muted/40 shadow-lg lg:h-[560px] lg:shadow-none">
            <span className="pointer-events-none absolute left-2 top-2 z-10 rounded-full border bg-background/90 px-2.5 py-1 text-[11px] font-medium text-foreground shadow-sm">Pré-visualização</span>
            <button type="button" onClick={() => setPreviewOpen(false)} aria-label="Fechar pré-visualização" title="Fechar pré-visualização"
              className="absolute right-2 top-2 z-10 flex h-9 w-9 items-center justify-center rounded-full border bg-background/90 text-foreground shadow-sm transition-colors hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <X className="h-4 w-4" />
            </button>
            <iframe ref={previewFrameRef} title="Pré-visualização da landing page" sandbox="allow-same-origin" srcDoc={previewHtml} scrolling="yes" onLoad={handlePreviewLoad}
              className="block h-full w-full max-w-full touch-pan-y overscroll-contain border-0 bg-white" />
          </div>
        </div>) : (
        <div className="sticky top-2 z-30 mb-4 lg:static">
          <button type="button" onClick={() => setPreviewOpen(true)}
            className="flex w-full items-center justify-center gap-2 rounded-lg border bg-background/95 px-3 py-2.5 text-sm font-medium text-foreground shadow-sm transition-colors hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <Eye className="h-4 w-4" /> Mostrar pré-visualização
          </button>
        </div>))}
        <Tabs value={activeTab} onValueChange={(tab) => { setActiveTab(tab); setPreviewOpen(true); }} className="min-w-0 max-lg:[&_input]:scroll-mt-[calc(36dvh_+_3rem)] max-lg:[&_textarea]:scroll-mt-[calc(36dvh_+_3rem)] max-lg:[&_select]:scroll-mt-[calc(36dvh_+_3rem)] max-lg:[&_button]:scroll-mt-[calc(36dvh_+_3rem)]">
          <TabsList className="grid h-auto w-full grid-cols-3 gap-1 sm:grid-cols-5 lg:grid-cols-11">
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="body" onClick={() => goPreviewTab("body")}>Corpo</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="header" onClick={() => goPreviewTab("header")}>Header</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="hero" onClick={() => goPreviewTab("hero")}>Hero</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="services" onClick={() => goPreviewTab("services")}>Serviços</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="professionals" onClick={() => goPreviewTab("professionals")}>Profissionais</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="about" onClick={() => goPreviewTab("about")}>Sobre</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="footer" onClick={() => goPreviewTab("footer")}>Rodapé</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="steps" onClick={() => goPreviewTab("steps")}>Steps</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="extra" onClick={() => goPreviewTab("extra")}>Integrações</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="instagram" onClick={() => goPreviewTab("instagram")}>Instagram</TabsTrigger>
            <TabsTrigger className="min-w-0 px-1 text-xs sm:px-3 sm:text-sm" value="client_area" onClick={() => setPreviewOpen(true)}>Área do cliente</TabsTrigger>
          </TabsList>

          <TabsContent value="body" className="pt-4"><BodySettings config={customization.body as any} onChange={(val) => setCustomization((prev) => prev ? { ...prev, body: val as any } : prev)} disabled={isLocked} /></TabsContent>
          <TabsContent value="header" className="pt-4"><HeaderSettings config={customization.header as any} onChange={(val) => setCustomization((prev) => prev ? { ...prev, header: val as any } : prev)} disabled={isLocked} /></TabsContent>
          <TabsContent value="hero" className="pt-4"><HeroSettings config={customization.hero as any} onChange={(val) => setCustomization((prev) => prev ? { ...prev, hero: val as any } : prev)} disabled={isLocked} /></TabsContent>
          <TabsContent value="services" className="pt-4"><ServicesSettings config={customization.services} onChange={(val) => setCustomization((prev) => prev ? { ...prev, services: val } : prev)} disabled={isLocked} /></TabsContent>
          <TabsContent value="professionals" className="pt-4"><ProfessionalsSettings config={customization.professionals} onChange={(val) => setCustomization((prev) => prev ? { ...prev, professionals: val } : prev)} disabled={isLocked} /></TabsContent>
          <TabsContent value="about" className="pt-4"><AboutSettings config={customization.about} onChange={(val) => setCustomization((prev) => prev ? { ...prev, about: val } : prev)} disabled={isLocked} /></TabsContent>
          <TabsContent value="footer" className="pt-4"><FooterSettings config={customization.footer as any} onChange={(val) => setCustomization((prev) => prev ? { ...prev, footer: val as any } : prev)} disabled={isLocked} /></TabsContent>
          <TabsContent value="steps" className="pt-4"><StepsSettings config={customization.steps || defaultStepsConfig} onChange={(val) => setCustomization((prev) => prev ? { ...prev, steps: val } : prev)} disabled={isLocked} onStepFocus={(k) => goPreviewTab(`step-${k}`)} /></TabsContent>
          <TabsContent value="extra" className="pt-4"><IntegrationsSettings config={customization.extra} onChange={(val:any) => setCustomization((prev) => prev ? { ...prev, extra: val } : prev)} disabled={isLocked} /></TabsContent>
          <TabsContent value="instagram" className="pt-4"><InstagramSettings config={customization.extra.instagram_feed || { enabled: false, username: "", title: "", refresh_hours: 12 }} onChange={(val) => setCustomization((prev) => prev ? { ...prev, extra: { ...prev.extra, instagram_feed: val } } : prev)} disabled={isLocked} companyId={companyId} /></TabsContent>
          <TabsContent value="client_area" className="pt-4"><ClientAreaSettings config={customization.client_area || defaultClientAreaTheme} onChange={(val) => setCustomization((prev) => prev ? { ...prev, client_area: val } : prev)} disabled={isLocked} companyId={companyId} companyName={companyName} fallbackLogoUrl={fallbackLogoUrl} /></TabsContent>
        </Tabs>
        <Button className="mt-4 w-full sm:w-auto" onClick={saveCustomization} disabled={saving || isLocked}><Save className="w-4 h-4 mr-2" />{saving ? "Salvando..." : "Salvar"}</Button>
      </CardContent>
    </Card>
  );
}
