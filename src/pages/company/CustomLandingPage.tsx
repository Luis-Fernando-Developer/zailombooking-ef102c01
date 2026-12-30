import { useState, useEffect, useMemo } from "react";
import { comboDurationMinutes } from "@/lib/comboDuration";
import { useParams, useNavigate } from "react-router-dom";
import { MapPin, Phone, Mail, Menu, LogInIcon, UserPlus2, ChevronDown, DoorClosedIcon, X, ChevronRight, TimerIcon, User, Clock } from "lucide-react";
import { supabaseClient } from "@/lib/supabaseClient";
import { BookingLogo } from "@/components/BookingLogo";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Divide as Hamburger } from 'hamburger-react';
import { CampaignTopBar, CampaignPopup, CampaignHeroBanner } from "@/components/marketing/CampaignSlots";
import { useActiveCampaigns, type CampaignWithMaterials } from "@/hooks/use-active-campaigns";
import { trackCampaignClick, type PlacementCTA } from "@/lib/api/marketing";
import { getTypographyStyles, getBackgroundStyles, getButtonStyles, getCardStyles, getBadgeStyles } from "@/components/business/personalization/utils";

const ComboServiceChip = ({ children, badgeStyles }: { children: React.ReactNode; badgeStyles: React.CSSProperties }) => (
  <span
    className="inline-flex items-center px-3 py-1 rounded-md text-xs font-semibold shadow-sm"
    style={badgeStyles}
  >
    {children}
  </span>
);
import { type CustomizationData, fontOptions } from "@/components/business/personalization/types";
import { LeadCaptureForm } from "@/components/marketing/LeadCaptureForm";
import { InstagramFeedSection } from "@/components/company/InstagramFeedSection";
import { sanitizeInstagramFeed } from "@/lib/instagramFeed";
import { trackMarketing } from "@/lib/marketingIntegrations";
import { checkPublicBookingGate, BOOKING_UNAVAILABLE_MESSAGE } from "@/lib/api/availability";

interface Combo {
  id: string;
  name: string;
  description?: string;
  price?: number;
  combo_price?: number;
  original_total_price?: number;
  total_duration_minutes?: number;
  is_active?: boolean;
  image_url?: string;
  items?: { service_id: string; service?: { id?: string; name?: string; price?: number; image_url?: string; duration_minutes?: number } }[];
}

interface CompanyData {
  id: string;
  name: string;
  slug: string;
  address?: string;
  neighborhood?: string;
  city?: string;
  state?: string;
  zip_code?: string;
  phone?: string;
  email?: string;
  description?: string;
}

export default function CustomLandingPage() {
  const { slug } = useParams();
  const navigate = useNavigate();
  const [company, setCompany] = useState<CompanyData | null>(null);
  const [services, setServices] = useState<any[]>([]);
  const [employees, setEmployees] = useState<any[]>([]);
  const [employeeServices, setEmployeeServices] = useState<any[]>([]);
  const [customization, setCustomization] = useState<CustomizationData | any>(null);
  const [combos, setCombos] = useState<Combo[]>([]);
  const [loading, setLoading] = useState(true);
  const [businessHours, setBusinessHours] = useState<any[]>([]);
  const [bannerIndex, setBannerIndex] = useState(0);
  const [optionHeader, setOptionHeader] = useState(false);
  const [visibleServices, setVisibleServices] = useState(4);
  const [visibleEmployees, setVisibleEmployees] = useState(4);
  const [loggedClient, setLoggedClient] = useState<{ id: string; name: string; avatar_url?: string | null } | null>(null);
  const [ownerData, setOwnerData] = useState<{ phone?: string; email?: string } | null>(null);
  
  // Hover states individuais por botão (header e serviços)
  const [headerLoginHover, setHeaderLoginHover] = useState(false);
  const [headerCadastrarHover, setHeaderCadastrarHover] = useState(false);
  const [servicesVerMaisHover, setServicesVerMaisHover] = useState(false);
  const [servicesAgendarHover, setServicesAgendarHover] = useState(false);
  const [bookingUnavailable, setBookingUnavailable] = useState(false);
  const [checkingBooking, setCheckingBooking] = useState(false);

  useEffect(()=>{ if(customization?.extra?.integrations) trackMarketing(customization.extra.integrations,"pageview"); },[customization?.extra?.integrations]);
  const { campaigns: heroCarouselCampaigns } = useActiveCampaigns(company?.id, "hero_carousel");
  type HeroBannerItem = { url: string; campaign?: CampaignWithMaterials; cfg?: PlacementCTA };
  const campaignHeroItems: HeroBannerItem[] = heroCarouselCampaigns.flatMap((c) => {
    const cfg = (c.placement_config?.["hero_carousel"] ?? {}) as PlacementCTA;
    return c.materials
      .filter((m) => !!m.file_url)
      .map((m) => ({ url: m.file_url as string, campaign: c, cfg }));
  });
  const customBannerItems: HeroBannerItem[] = ((customization?.hero?.banner_urls as string[] | undefined) ?? []).map((url) => ({ url }));
  const heroBannerItems: HeroBannerItem[] = [...customBannerItems, ...campaignHeroItems];
  const heroBannerUrls = heroBannerItems.map((i) => i.url);

  const handleHeroBannerClick = (item: HeroBannerItem) => {
    if (!item.campaign || !item.cfg) return;
    const cfg = item.cfg;
    if (cfg.buttonPosition !== "full") return;
    const href = cfg.url;
    if (!href) return;
    trackCampaignClick({ campaignId: item.campaign.id, companyId: item.campaign.company_id, placement: "hero_carousel", url: href });
    if (href.startsWith("/")) window.location.href = href;
    else window.open(href, "_blank", "noopener,noreferrer");
  };

  const handleHeroCtaClick = (item: HeroBannerItem) => {
    if (!item.campaign || !item.cfg?.url) return;
    const href = item.cfg.url;
    trackCampaignClick({ campaignId: item.campaign.id, companyId: item.campaign.company_id, placement: "hero_carousel", url: href });
    if (href.startsWith("/")) window.location.href = href;
    else window.open(href, "_blank", "noopener,noreferrer");
  };

  useEffect(() => {
    if (slug) fetchData();
  }, [slug]);

  useEffect(() => {
    let active = true;
    const loadClient = async (companyId?: string) => {
      const { data: userData } = await supabaseClient.auth.getUser();
      if (!userData?.user || !companyId) { if (active) setLoggedClient(null); return; }
      const { data: c } = await supabaseClient
        .from('clients')
        .select('id, name, avatar_url')
        .eq('user_id', userData.user.id)
        .eq('company_id', companyId)
        .maybeSingle();
      if (active) setLoggedClient(c || null);
    };
    if (company?.id) loadClient(company.id);
    const { data: sub } = supabaseClient.auth.onAuthStateChange(() => {
      if (company?.id) loadClient(company.id);
    });
    return () => { active = false; sub?.subscription?.unsubscribe(); };
  }, [company?.id]);

  const handleClientLogout = async () => {
    await supabaseClient.auth.signOut();
    setLoggedClient(null);
  };

  const fetchData = async () => {
    try {
      const { data: companyData, error: companyError } = await supabaseClient
        .from('companies')
        .select('*')
        .eq('slug', slug)
        // Empresa suspensa/vencida continua abrindo a landing; só o
        // agendamento online é barrado (checkPublicBookingGate).
        .single();

      if (companyError || !companyData) {
        setLoading(false);
        return;
      }
      setCompany(companyData);

      const { data: servicesData } = await supabaseClient
        .from('services')
        .select('*')
        .eq('company_id', companyData.id)
        .eq('is_active', true);
      setServices(servicesData || []);

      const { data: combosData } = await supabaseClient
        .from('service_combos')
        .select('*, items:service_combo_items(*)')
        .eq('company_id', companyData.id)
        .eq('is_active', true)
        .order('name');
      
      if (combosData) {
        const serviceIds = Array.from(new Set(combosData.flatMap((c: any) => (c.items || []).map((it: any) => it.service_id)).filter(Boolean)));
        let servicesMap: Record<string, any> = {};
        if (serviceIds.length > 0) {
          const { data: servicesList } = await supabaseClient.from('services').select('id, name, price, image_url, duration_minutes').in('id', serviceIds);
          servicesMap = (servicesList || []).reduce((acc: any, s: any) => ({ ...acc, [s.id]: s }), {});
        }
        setCombos(combosData.map((c: any) => ({ ...c, items: (c.items || []).map((it: any) => ({ ...it, service: servicesMap[it.service_id] || null })) })));
      }

      const { data: employeesData } = await supabaseClient.from('employees').select('*').eq('company_id', companyData.id).eq('is_active', true);
      setEmployees(employeesData || []);

      const { data: ownerEmployeeData } = await supabaseClient
        .from('employees')
        .select('phone, email')
        .eq('company_id', companyData.id)
        .eq('role', 'owner')
        .maybeSingle();
      
      if (ownerEmployeeData) {
        setOwnerData({
          phone: ownerEmployeeData.phone,
          email: ownerEmployeeData.email
        });
      }

      if (employeesData && employeesData.length > 0) {
        const { data: employeeServicesData } = await supabaseClient.from('employee_services').select('employee_id, service_id, services(id, name)').in('employee_id', employeesData.map(emp => emp.id));
        setEmployeeServices(employeeServicesData || []);
      }

      const { data: customizationData } = await supabaseClient.from('company_customizations').select('*').eq('company_id', companyData.id).maybeSingle();
      if (customizationData) {
        setCustomization({ ...customizationData, ...(customizationData.theme || {}) });
      }

      const { data: hoursData } = await supabaseClient.from('business_hours').select('*').eq('company_id', companyData.id).order('day_of_week');
      console.log('Business Hours Fetched:', hoursData);
      setBusinessHours(hoursData || []);
    } catch (error) {
      console.error('Error fetching data:', error);
    } finally {
      setLoading(false);
    }
  };

  const nextBanner = () => { if (heroBannerUrls.length > 1) setBannerIndex((prev) => (prev + 1) % heroBannerUrls.length); };
  const prevBanner = () => { if (heroBannerUrls.length > 1) setBannerIndex((prev) => (prev - 1 + heroBannerUrls.length) % heroBannerUrls.length); };

  const getLogoUrl = () => {
    if (!customization) return null;
    if (customization.logo_type === 'upload' && customization.logo_upload_path) {
      return supabaseClient.storage.from('company-logos').getPublicUrl(customization.logo_upload_path).data.publicUrl;
    }
    return customization.logo_url || null;
  };

  const getEmployeeServices = (employeeId: string) => employeeServices.filter(es => es.employee_id === employeeId).map(es => es.services?.name).filter(Boolean);

  // Constrói estilo inline com hover para botões (header e serviços)
  const getButtonStyle = (buttonConfig: any, isHovering: boolean): React.CSSProperties => {
    if (!buttonConfig) return {};

    const hoverDuration = buttonConfig.hover_duration ?? 0.3;
    const isGradient = buttonConfig.background_type === 'gradient' && buttonConfig.background_gradient;

    // Background
    let bgColor: string | undefined;
    let bgImage: string | undefined;

    if (isGradient) {
      bgImage = `linear-gradient(${buttonConfig.background_gradient.angle || 0}deg, ${buttonConfig.background_gradient.colors?.join(', ') || ''})`;
    } else {
      bgColor = buttonConfig.background_color;
    }

    // Hover: se hover_background_color definido, usa cor sólida; senão mantém gradiente original
    const hoverBg = buttonConfig.hover_background_color;

    // Cor do texto
    const baseColor = buttonConfig.typography?.color;
    const hoverColor = buttonConfig.hover_text_color || buttonConfig.typography?.color;

    return {
      transition: `background-color ${hoverDuration}s ease, color ${hoverDuration}s ease, box-shadow ${hoverDuration}s ease`,
      borderRadius: buttonConfig.border_radius !== undefined ? `${buttonConfig.border_radius}px` : '6px',
      paddingTop: buttonConfig.padding_v !== undefined ? `${buttonConfig.padding_v}px` : '8px',
      paddingBottom: buttonConfig.padding_v !== undefined ? `${buttonConfig.padding_v}px` : '8px',
      paddingLeft: buttonConfig.padding_h !== undefined ? `${buttonConfig.padding_h}px` : '16px',
      paddingRight: buttonConfig.padding_h !== undefined ? `${buttonConfig.padding_h}px` : '16px',
      backgroundColor: isHovering ? (hoverBg || bgColor) : bgColor,
      backgroundImage: isHovering && hoverBg ? 'none' : (isGradient ? bgImage : undefined),
      color: isHovering ? hoverColor : baseColor,
      fontFamily: buttonConfig.typography?.family ? `'${buttonConfig.typography.family}', sans-serif` : undefined,
      fontSize: buttonConfig.typography?.size ? `${buttonConfig.typography.size}px` : '14px',
      fontWeight: buttonConfig.typography?.weight || '600',
      textAlign: buttonConfig.typography?.alignment || 'center',
      border: 'none',
      cursor: 'pointer',
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      outline: 'none',
    };
  };

  if (loading) return <div className="min-h-screen bg-black flex items-center justify-center text-white">Carregando...</div>;
  if (!company) return <div className="min-h-screen bg-black flex items-center justify-center text-white"><h1>Empresa não encontrada</h1></div>;

  const bodyStyles = getBackgroundStyles(customization?.body);
  const headerStyles = { ...getBackgroundStyles(customization?.header), ...getTypographyStyles(customization?.header?.menu_typography) };
  const heroStyles = getBackgroundStyles(customization?.hero);
  const servicesStyles = getBackgroundStyles(customization?.services);
  const professionalsStyles = getBackgroundStyles(customization?.professionals);
  const aboutStyles = getBackgroundStyles(customization?.about);
  const footerStyles = { ...getBackgroundStyles(customization?.footer), ...getTypographyStyles(customization?.footer?.typography) };

  const contactPhone = ownerData?.phone || company.phone;
  const contactEmail = ownerData?.email || company.email;

  // Botões de serviços com hover individual
  const servicesVerMaisStyle = getButtonStyle(customization?.services?.buttons, servicesVerMaisHover);
  const servicesAgendarStyle = getButtonStyle(customization?.services?.buttons, servicesAgendarHover);

  // Botões do header com hover individual
  const headerLoginStyle = getButtonStyle(customization?.header?.cta_button, headerLoginHover);
  const headerCadastrarStyle = getButtonStyle(customization?.header?.cta_button, headerCadastrarHover);

  const instagramPosition = sanitizeInstagramFeed(customization?.extra?.instagram_feed).position;
  const instagramSection = (
    <InstagramFeedSection companyId={company.id} config={customization?.extra?.instagram_feed} sectionStyle={aboutStyles} titleStyle={getTypographyStyles(customization?.about?.title_typography)} />
  );

  return (
    <div className="min-h-screen" style={{ ...bodyStyles }}>
      <style>
        {`
          @import url('https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800;900&family=Roboto:wght@300;400;500;600;700;800;900&family=Open+Sans:wght@300;400;500;600;700;800&family=Poppins:wght@300;400;500;600;700;800;900&family=Playfair+Display:wght@400;500;600;700;800;900&family=Montserrat:wght@300;400;500;600;700;800;900&family=Berkshire+Swash&family=Bebas+Neue&family=Rubik+Puddles&family=Henny+Penny&family=Londrina+Shadow&family=Lavishly+Yours&family=Fleur+De+Leah&family=Tangerine:wght@400;700&family=Ballet&family=Mea+Culpa&family=Imperial+Script&family=Manufacturing+Consent&display=swap');

          :root {
            --font-main: ${customization?.body?.font_family || 'Inter'};
          }

          body {
            font-family: var(--font-main), sans-serif !important;
          }
        `}
      </style>
      {customization?.header?.position !== 'fixed' && <CampaignTopBar companyId={company?.id} />}
      <CampaignPopup companyId={company?.id} />

      {/* Header */}
      <header style={headerStyles} className={`${customization?.header?.position === 'fixed' ? 'sticky top-0 z-50' : 'relative'} backdrop-blur-sm p-4`}>
        <div className="max-w-7xl mx-auto">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-4 cursor-pointer" onClick={() => navigate(`/${slug}`)}>
              {getLogoUrl() ? <img src={getLogoUrl()!} alt={company.name} className="w-8 h-8 object-contain" /> : <BookingLogo showText={false} />}
              <h1 className="text-xl font-bold">{company.name}</h1>
            </div>

            {/* Menu Hamburger em todas as telas */}
            <div className="flex items-center">
              <Hamburger
                size={22}
                toggled={optionHeader}
                toggle={setOptionHeader}
              />
            </div>
          </div>

          {/* Menu Expandido */}
          {optionHeader && (
            <div className="mt-4 flex flex-col md:flex-row w-full justify-center items-stretch py-6 gap-4 animate-in fade-in duration-200">
              {loggedClient ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      navigate(`/${slug}/client/dashboard`);
                      setOptionHeader(false);
                    }}
                    style={headerLoginStyle}
                    onMouseEnter={() => setHeaderLoginHover(true)}
                    onMouseLeave={() => setHeaderLoginHover(false)}
                    className="w-full grow flex-1 text-center"
                  >
                    Painel
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      handleClientLogout();
                      setOptionHeader(false);
                    }}
                    style={headerCadastrarStyle}
                    onMouseEnter={() => setHeaderCadastrarHover(true)}
                    onMouseLeave={() => setHeaderCadastrarHover(false)}
                    className="w-full grow flex-1 text-center"
                  >
                    Sair
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      navigate(`/${slug}/entrar`);
                      setOptionHeader(false);
                    }}
                    style={headerLoginStyle}
                    onMouseEnter={() => setHeaderLoginHover(true)}
                    onMouseLeave={() => setHeaderLoginHover(false)}
                    className="w-full grow flex-1 text-center"
                  >
                    Entrar
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      navigate(`/${slug}/cadastro`);
                      setOptionHeader(false);
                    }}
                    style={headerCadastrarStyle}
                    onMouseEnter={() => setHeaderCadastrarHover(true)}
                    onMouseLeave={() => setHeaderCadastrarHover(false)}
                    className="w-full grow flex-1 text-center"
                  >
                    Cadastrar
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </header> 

      {/* Main Content */}
      <main>
        <CampaignHeroBanner companyId={company?.id} />
        
        {/* Hero */}
        {customization?.hero?.show !== false && (
          <section style={heroStyles} className="relative py-20 px-4 text-center">
            <div className="max-w-3xl mx-auto">
              <h1 style={getTypographyStyles(customization?.hero?.title_typography)} className="text-4xl md:text-6xl font-bold mb-6">
                {customization?.hero?.title_typography?.text || 'Seja Bem-vindo'}
              </h1>
              <p style={getTypographyStyles(customization?.hero?.description_typography)} className="text-lg md:text-xl mb-8">
                {customization?.hero?.description_typography?.text || 'Encontre os melhores serviços aqui.'}
              </p>
            </div>
          </section>
        )}

        {instagramPosition === "after_hero" && instagramSection}

        {/* Serviços */}
        {customization?.services?.show !== false && (
          <section style={servicesStyles} className="py-20 px-4">
          <div className="max-w-7xl mx-auto text-center">
            <h2 style={getTypographyStyles(customization?.services?.title_typography)} className="text-3xl font-bold mb-12">
              {customization?.services?.title_typography?.text || 'Serviços'}
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-8">
              {/* Combos (também são serviços) */}
              {combos.map(combo => {
                const comboPrice = Number(combo.combo_price ?? combo.price ?? 0);
                const comboImage = combo.image_url || undefined;
                const comboServiceNames = (combo.items || [])
                  .map((it) => it.service?.name)
                  .filter(Boolean) as string[];
                // Badge Combos usa configuração separada de badge_combos
                const badgeComboStyle = getBadgeStyles(customization?.services?.badge_combos);
                return (
                  <div key={`combo-${combo.id}`} style={getCardStyles(customization?.services?.cards)} className="p-6 bg-card rounded-xl">
                    {comboImage && <img src={comboImage} alt={combo.name} className="w-full h-48 object-cover rounded-lg mb-4" />}
                    <div className="flex items-center gap-2 mb-2">
                      <Badge variant="secondary">Combo</Badge>
                      {comboDurationMinutes(combo) ? (
                        <span className="text-xs opacity-70 flex items-center gap-1"><TimerIcon className="w-3 h-3" />{comboDurationMinutes(combo)} min</span>
                      ) : null}
                    </div>
                    <h3 style={getTypographyStyles(customization?.services?.cards?.title_typography)} className="text-xl font-bold mb-2">{combo.name}</h3>
                                            {comboServiceNames.length > 0 && (
                          <div className="flex flex-wrap items-center gap-2 mb-3">
                            {comboServiceNames.map((name, idx) => (
                              <span key={idx} className="flex items-center gap-2">
                                <ComboServiceChip badgeStyles={badgeComboStyle}>{name}</ComboServiceChip>
                                {idx < comboServiceNames.length - 1 && <span className="text-sm font-bold opacity-70">+</span>}
                              </span>
                            ))}
                          </div>
                        )}
                    <p style={getTypographyStyles(customization?.services?.cards?.description_typography)} className="text-muted-foreground mb-4">{combo.description}</p>
                    <div className="flex justify-between items-center mt-4">
                      <div className="flex flex-col items-start">
                        {combo.original_total_price && Number(combo.original_total_price) > comboPrice && (
                          <span className="text-xs line-through opacity-60">R$ {Number(combo.original_total_price).toFixed(2)}</span>
                        )}
                        <span style={getTypographyStyles(customization?.services?.cards?.price_typography)} className="text-xl font-bold">R$ {comboPrice.toFixed(2)}</span>
                      </div>
                    </div>
                  </div>
                );
              })}

              {services.slice(0, visibleServices).map(service => (
                <div key={service.id} style={getCardStyles(customization?.services?.cards)} className="p-6 bg-card rounded-xl">
                  {service.image_url && <img src={service.image_url} alt={service.name} className="w-full h-48 object-cover rounded-lg mb-4" />}
                  <h3 style={getTypographyStyles(customization?.services?.cards?.title_typography)} className="text-xl font-bold mb-2">{service.name}</h3>
                  <p style={getTypographyStyles(customization?.services?.cards?.description_typography)} className="text-muted-foreground mb-4">{service.description}</p>
                  <div className="flex justify-between items-center mt-4">
                    <span style={getTypographyStyles(customization?.services?.cards?.price_typography)} className="text-xl font-bold">R$ {Number(service.price).toFixed(2)}</span>
                  </div>
                </div>
              ))}
            </div>
            {visibleServices < services.length && (
              <button
                type="button"
                onClick={() => setVisibleServices(v => v + 3)}
                style={servicesVerMaisStyle}
                onMouseEnter={() => setServicesVerMaisHover(true)}
                onMouseLeave={() => setServicesVerMaisHover(false)}
                className="mt-8 px-6 py-3 text-base font-semibold cursor-pointer"
              >
                Ver mais
              </button>
            )}
            
            <div className="mt-16 text-center">
              <button
                type="button"
                disabled={checkingBooking}
                onClick={async () => {
                  if (!company?.id || checkingBooking) return;
                  setCheckingBooking(true);
                  const allowed = await checkPublicBookingGate(company.id);
                  setCheckingBooking(false);
                  if (!allowed) { setBookingUnavailable(true); return; }
                  navigate(`/${slug}/agendar`);
                }}
                style={servicesAgendarStyle}
                onMouseEnter={() => setServicesAgendarHover(true)}
                onMouseLeave={() => setServicesAgendarHover(false)}
                className="px-8 py-6 text-lg font-semibold cursor-pointer"
              >
                {checkingBooking ? 'Verificando...' : (customization?.services?.buttons?.typography?.text || 'Agendar Agora')}
              </button>
              {bookingUnavailable && (
                <p role="alert" className="mt-4 text-base font-medium">{BOOKING_UNAVAILABLE_MESSAGE}</p>
              )}
            </div>
            </div>
          </section>
        )}

        {instagramPosition === "after_services" && instagramSection}

        {/* Profissionais */}
        {customization?.professionals?.show !== false && (
          <section style={professionalsStyles} className="py-20 px-4">
            <div className="max-w-7xl mx-auto text-center">
              <h2 style={getTypographyStyles(customization?.professionals?.title_typography)} className="text-3xl font-bold mb-12">
                {customization?.professionals?.title_typography?.text || 'Nossa Equipe'}
              </h2>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-8">
                {employees.slice(0, visibleEmployees).map(emp => {
                  const empServices = getEmployeeServices(emp.id);
                  const badgeEmpStyle = getBadgeStyles(customization?.professionals?.badge_combos);
                  return (
                    <div key={emp.id} style={getCardStyles(customization?.professionals?.cards)} className="p-6 bg-card rounded-xl text-center">
                      <div className="w-24 h-24 mx-auto rounded-full bg-muted mb-4 overflow-hidden">
                        {emp.avatar_url ? <img src={emp.avatar_url} alt={emp.name} className="w-full h-full object-cover" /> : <User className="w-full h-full p-6 text-muted-foreground" />}
                      </div>
                      <h3 style={getTypographyStyles(customization?.professionals?.cards?.title_typography)} className="text-xl font-bold mb-2">{emp.name}</h3>
                      {empServices.length > 0 && (
                        <div className="flex flex-wrap gap-2 justify-center">
                          {empServices.map((s, i) => (
                            <ComboServiceChip key={i} badgeStyles={badgeEmpStyle}>{s}</ComboServiceChip>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        )}

        {instagramPosition === "after_professionals" && instagramSection}

        {/* Sobre */}
        {customization?.about?.show !== false && (
          <section style={aboutStyles} className="py-6 px-4">
            <div className="max-w-7xl mx-auto">
              <div className="text-center mb-12">
                <h2 style={getTypographyStyles(customization?.about?.title_typography)} className="text-3xl font-bold mb-6">
                  {customization?.about?.title_typography?.text || 'Sobre Nós'}
                </h2>
                {customization?.about?.show_description !== false && (
                  <p style={getTypographyStyles(customization?.about?.description_typography)} className="text-lg max-w-3xl mx-auto">
                    {customization?.about?.description_typography?.text || 'Uma empresa dedicada à excelência.'}
                  </p>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-8 mb-12">
                {/* Horários de Funcionamento */}
                {customization?.about?.show_business_hours !== false && (
                  <div style={getCardStyles(customization?.about?.cards)} className="p-6 bg-card rounded-xl shadow-sm border">
                    <div className="flex items-center gap-2 mb-4 border-b pb-2">
                      <Clock className="w-5 h-5 text-primary" />
                      <h3 style={getTypographyStyles(customization?.about?.cards?.title_typography)} className="font-bold">Horário de Funcionamento</h3>
                    </div>
                    <div className="space-y-2">
                      {businessHours && businessHours.length > 0 ? (
                        businessHours.map((h, i) => (
                          <div key={i} className="flex justify-between text-sm py-1 border-b border-white/5 last:border-0">
                            <span className="font-medium">
                              {['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'][h.day_of_week]}
                            </span>
                            <span style={getTypographyStyles(customization?.about?.cards?.description_typography)}>
                              {!h.is_open ? 'Fechado'  : `${h.open_time?.substring(0, 5)} - ${h.close_time?.substring(0, 5)}`}
                            </span>
                          </div>
                        ))
                      ) : (
                        <p className="text-sm opacity-60">Horários não informados</p>
                      )}
                    </div>
                  </div>
                )}

                {/* Localização */}
                <div style={getCardStyles(customization?.about?.cards)} className="p-6 bg-card rounded-xl shadow-sm border">
                  <div className="flex items-center gap-2 mb-4 border-b pb-2">
                    <MapPin className="w-5 h-5 text-primary" />
                    <h3 style={getTypographyStyles(customization?.about?.cards?.title_typography)} className="font-bold">Localização</h3>
                  </div>
                  <div className="space-y-4">
                    <p style={getTypographyStyles(customization?.about?.cards?.description_typography)} className="text-sm">
                      {company.address || 'Endereço não informado'}
                      {company.neighborhood && `, ${company.neighborhood}`}
                      {company.city && ` - ${company.city}`}
                      {company.state && ` / ${company.state}`}
                    </p>
                    {company.zip_code && (
                      <p className="text-sm opacity-70">CEP: {company.zip_code}</p>
                    )}
                    {company.address && (
                      <div className="w-full h-[400px] rounded-2xl overflow-hidden shadow-lg border">
                        <iframe
                          width="100%"
                          height="100%"
                          frameBorder="0"
                          style={{ border: 0 }}
                          src={`https://maps.google.com/maps?q=${encodeURIComponent(
                            `${company.address}${company.neighborhood ? `, ${company.neighborhood}` : ''}${company.city ? `, ${company.city}` : ''}${company.state ? ` - ${company.state}` : ''}${company.zip_code ? `, ${company.zip_code}` : ''}`
                          )}&t=&z=15&ie=UTF8&iwloc=&output=embed`}
                          allowFullScreen
                          loading="lazy"
                          referrerPolicy="no-referrer-when-downgrade"
                        />
                      </div>
                    )}
                  </div>
                </div>

                {/* Contato Rápido */}
                <div style={getCardStyles(customization?.about?.cards)} className="p-6 bg-card rounded-xl shadow-sm border">
                  <div className="flex items-center gap-2 mb-4 border-b pb-2">
                    <Phone className="w-5 h-5 text-primary" />
                    <h3 style={getTypographyStyles(customization?.about?.cards?.title_typography)} className="font-bold">Contato</h3>
                  </div>
                  <div className="space-y-4">
                    {contactPhone && (
                      <div className="flex items-center gap-3">
                        <div className="p-2 bg-primary/10 rounded-full">
                          <Phone className="w-4 h-4 text-primary" />
                        </div>
                        <span style={getTypographyStyles(customization?.about?.cards?.description_typography)} className="text-sm">{contactPhone}</span>
                      </div>
                    )}
                    {contactEmail && (
                      <div className="flex items-center gap-3">
                        <div className="p-2 bg-primary/10 rounded-full">
                          <Mail className="w-4 h-4 text-primary" />
                        </div>
                        <span style={getTypographyStyles(customization?.about?.cards?.description_typography)} className="text-sm">{contactEmail}</span>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              
            </div>
          </section>
        )}

        {instagramPosition === "after_about" && instagramSection}
        <LeadCaptureForm companyId={company.id} config={customization?.extra?.lead_form} integrations={customization?.extra?.integrations} />
        {instagramPosition === "before_footer" && instagramSection}
      </main>

      {/* Footer - Versão Simplificada */}
      <footer style={footerStyles} className="px-4 py-6">
        <div className="max-w-7xl mx-auto text-center text-xl">
          © {new Date().getFullYear()} {company.name}. Todos os direitos reservados.
        </div>
      </footer>
    </div>
  );
}
