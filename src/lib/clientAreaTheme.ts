import { useEffect, useState, type CSSProperties } from "react";
import { supabase } from "@/lib/supabaseClient";

// Personalização da Área do cliente (painel do cliente final), separada da
// landing page. Guardada em company_customizations.theme.client_area —
// somente campos conhecidos e validados, sem código livre (HTML/CSS/JS).
export interface ClientAreaTheme {
  logo_url: string; // "" = usa a logo já cadastrada da empresa
  logo_height: number;
  show_company_name: boolean;
  font_family: string;
  primary_color: string;
  primary_foreground_color: string;
  background_color: string;
  foreground_color: string;
  muted_foreground_color: string;
  header_background_color: string;
  sidebar_background_color: string;
  sidebar_foreground_color: string;
  sidebar_active_background_color: string;
  sidebar_active_foreground_color: string;
  sidebar_width: number;
  menu_radius: number;
  show_menu_label: boolean;
  menu_label: string;
  card_background_color: string;
  card_foreground_color: string;
  card_border_color: string;
  card_radius: number;
  card_shadow: boolean;
  texts: {
    panel_title: string;
    panel_subtitle: string;
    welcome_subtitle: string;
    bookings_title: string;
    rewards_title: string;
    rewards_subtitle: string;
    profile_title: string;
    profile_subtitle: string;
    menu_dashboard: string;
    menu_bookings: string;
    menu_rewards: string;
    menu_profile: string;
    logout_label: string;
    new_booking_label: string;
  };
}

export const clientAreaFonts = ["Inter", "Roboto", "Open Sans", "Poppins", "Montserrat", "Playfair Display", "Bebas Neue"];

export const defaultClientAreaTheme: ClientAreaTheme = {
  logo_url: "",
  logo_height: 48,
  show_company_name: true,
  font_family: "Inter",
  primary_color: "#16a34a",
  primary_foreground_color: "#ffffff",
  background_color: "#000000",
  foreground_color: "#ffffff",
  muted_foreground_color: "#a6a6a6",
  header_background_color: "#0a0a0a",
  sidebar_background_color: "#050505",
  sidebar_foreground_color: "#f2f2f2",
  sidebar_active_background_color: "#052e16",
  sidebar_active_foreground_color: "#4ade80",
  sidebar_width: 256,
  menu_radius: 12,
  show_menu_label: true,
  menu_label: "Menu Principal",
  card_background_color: "#0a0a0a",
  card_foreground_color: "#fafafa",
  card_border_color: "#262626",
  card_radius: 12,
  card_shadow: true,
  texts: {
    panel_title: "Painel do Cliente",
    panel_subtitle: "Gerencie seus agendamentos",
    welcome_subtitle: "É bom ter você de volta. Que tal cuidar de você hoje e agendar um novo serviço?",
    bookings_title: "Meus Agendamentos",
    rewards_title: "Prêmios e Brindes",
    rewards_subtitle: "Seus benefícios conquistados",
    profile_title: "Meu Perfil",
    profile_subtitle: "Gerencie seus dados e privacidade",
    menu_dashboard: "Dashboard",
    menu_bookings: "Meus Agendamentos",
    menu_rewards: "Prêmios e Brindes",
    menu_profile: "Meu Perfil",
    logout_label: "Encerrar Sessão",
    new_booking_label: "Novo Agendamento",
  },
};

const HEX = /^#[0-9a-fA-F]{6}$/;
const color = (v: any, fallback: string) => (typeof v === "string" && HEX.test(v.trim()) ? v.trim().toLowerCase() : fallback);
const text = (v: any, fallback: string, max = 80) =>
  typeof v === "string" && v.trim() ? v.replace(/[<>{}]/g, "").trim().slice(0, max) : fallback;
const num = (v: any, fallback: number, min: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
};
export const validClientLogoUrl = (v: any) =>
  typeof v === "string" && v.length <= 500 && /^https:\/\/[^\s"'<>]+$/.test(v.trim());

export function sanitizeClientAreaTheme(raw: any): ClientAreaTheme {
  const d = defaultClientAreaTheme;
  const t = raw && typeof raw === "object" ? raw : {};
  const tx = t.texts && typeof t.texts === "object" ? t.texts : {};
  return {
    logo_url: validClientLogoUrl(t.logo_url) ? t.logo_url.trim() : "",
    logo_height: num(t.logo_height, d.logo_height, 24, 96),
    show_company_name: t.show_company_name !== false,
    font_family: clientAreaFonts.includes(t.font_family) ? t.font_family : d.font_family,
    primary_color: color(t.primary_color, d.primary_color),
    primary_foreground_color: color(t.primary_foreground_color, d.primary_foreground_color),
    background_color: color(t.background_color, d.background_color),
    foreground_color: color(t.foreground_color, d.foreground_color),
    muted_foreground_color: color(t.muted_foreground_color, d.muted_foreground_color),
    header_background_color: color(t.header_background_color, d.header_background_color),
    sidebar_background_color: color(t.sidebar_background_color, d.sidebar_background_color),
    sidebar_foreground_color: color(t.sidebar_foreground_color, d.sidebar_foreground_color),
    sidebar_active_background_color: color(t.sidebar_active_background_color, d.sidebar_active_background_color),
    sidebar_active_foreground_color: color(t.sidebar_active_foreground_color, d.sidebar_active_foreground_color),
    sidebar_width: num(t.sidebar_width, d.sidebar_width, 200, 340),
    menu_radius: num(t.menu_radius, d.menu_radius, 0, 24),
    show_menu_label: t.show_menu_label !== false,
    menu_label: text(t.menu_label, d.menu_label, 40),
    card_background_color: color(t.card_background_color, d.card_background_color),
    card_foreground_color: color(t.card_foreground_color, d.card_foreground_color),
    card_border_color: color(t.card_border_color, d.card_border_color),
    card_radius: num(t.card_radius, d.card_radius, 0, 32),
    card_shadow: t.card_shadow !== false,
    texts: {
      panel_title: text(tx.panel_title, d.texts.panel_title),
      panel_subtitle: text(tx.panel_subtitle, d.texts.panel_subtitle, 120),
      welcome_subtitle: text(tx.welcome_subtitle, d.texts.welcome_subtitle, 200),
      bookings_title: text(tx.bookings_title, d.texts.bookings_title),
      rewards_title: text(tx.rewards_title, d.texts.rewards_title),
      rewards_subtitle: text(tx.rewards_subtitle, d.texts.rewards_subtitle, 120),
      profile_title: text(tx.profile_title, d.texts.profile_title),
      profile_subtitle: text(tx.profile_subtitle, d.texts.profile_subtitle, 120),
      menu_dashboard: text(tx.menu_dashboard, d.texts.menu_dashboard, 40),
      menu_bookings: text(tx.menu_bookings, d.texts.menu_bookings, 40),
      menu_rewards: text(tx.menu_rewards, d.texts.menu_rewards, 40),
      menu_profile: text(tx.menu_profile, d.texts.menu_profile, 40),
      logout_label: text(tx.logout_label, d.texts.logout_label, 40),
      new_booking_label: text(tx.new_booking_label, d.texts.new_booking_label, 40),
    },
  };
}

function hexToHslTriplet(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return `0 0% ${Math.round(l * 100)}%`;
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (max === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  return `${Math.round(h)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%`;
}

// Variáveis do design system (HSL) + valores diretos usados pela sidebar/cards.
export function clientAreaThemeStyle(theme: ClientAreaTheme): CSSProperties {
  const t = sanitizeClientAreaTheme(theme);
  const vars: Record<string, string> = {
    "--background": hexToHslTriplet(t.background_color),
    "--foreground": hexToHslTriplet(t.foreground_color),
    "--card": hexToHslTriplet(t.card_background_color),
    "--card-foreground": hexToHslTriplet(t.card_foreground_color),
    "--popover": hexToHslTriplet(t.card_background_color),
    "--popover-foreground": hexToHslTriplet(t.card_foreground_color),
    "--primary": hexToHslTriplet(t.primary_color),
    "--primary-foreground": hexToHslTriplet(t.primary_foreground_color),
    "--primary-glow": hexToHslTriplet(t.sidebar_active_foreground_color),
    "--accent": hexToHslTriplet(t.primary_color),
    "--accent-foreground": hexToHslTriplet(t.primary_foreground_color),
    "--muted": hexToHslTriplet(t.card_background_color),
    "--muted-foreground": hexToHslTriplet(t.muted_foreground_color),
    "--border": hexToHslTriplet(t.card_border_color),
    "--input": hexToHslTriplet(t.card_border_color),
    "--ring": hexToHslTriplet(t.primary_color),
    "--radius": `${t.card_radius}px`,
    "--sidebar-background": hexToHslTriplet(t.sidebar_background_color),
    "--sidebar-foreground": hexToHslTriplet(t.sidebar_foreground_color),
    "--sidebar-primary": hexToHslTriplet(t.primary_color),
    "--sidebar-primary-foreground": hexToHslTriplet(t.primary_foreground_color),
    "--sidebar-accent": hexToHslTriplet(t.sidebar_active_background_color),
    "--sidebar-accent-foreground": hexToHslTriplet(t.sidebar_active_foreground_color),
    "--sidebar-border": hexToHslTriplet(t.card_border_color),
    "--sidebar-ring": hexToHslTriplet(t.primary_color),
    "--sidebar-width": `${t.sidebar_width}px`,
    "--gradient-primary": `linear-gradient(135deg, ${t.primary_color} 0%, ${t.sidebar_active_foreground_color} 100%)`,
    "--gradient-hero": `radial-gradient(circle at 50% 50%, ${t.primary_color}14 0%, transparent 70%), ${t.background_color}`,
    "--shadow-card": t.card_shadow ? "0 8px 24px rgba(0,0,0,.18)" : "none",
    "--client-header-bg": t.header_background_color,
    "--client-menu-radius": `${t.menu_radius}px`,
  };
  return {
    ...vars,
    backgroundColor: t.background_color,
    color: t.foreground_color,
    fontFamily: `'${t.font_family}', sans-serif`,
  } as CSSProperties;
}

export interface ClientAreaThemeState {
  theme: ClientAreaTheme;
  style: CSSProperties;
  logoUrl: string | null;
  companyName: string;
}

const cache = new Map<string, ClientAreaThemeState>();

function loadFont(family: string) {
  if (!clientAreaFonts.includes(family) || family === "Inter") return;
  const id = `client-area-font-${family.replace(/\s+/g, "-")}`;
  if (document.getElementById(id)) return;
  const link = document.createElement("link");
  link.id = id;
  link.rel = "stylesheet";
  link.href = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family).replace(/%20/g, "+")}:wght@400;600;700;800&display=swap`;
  document.head.appendChild(link);
}

// Tema salvo da empresa pelo slug; atualiza ao vivo quando a empresa salva
// (realtime em company_customizations), valendo para todas as rotas do cliente.
export function useClientAreaTheme(slug?: string | null): ClientAreaThemeState {
  const [state, setState] = useState<ClientAreaThemeState>(() =>
    (slug && cache.get(slug)) || {
      theme: defaultClientAreaTheme,
      style: clientAreaThemeStyle(defaultClientAreaTheme),
      logoUrl: null,
      companyName: "",
    },
  );

  useEffect(() => {
    if (!slug) return;
    let cancelled = false;
    let channel: ReturnType<typeof supabase.channel> | null = null;

    const load = async () => {
      const { data: company } = await supabase
        .from("companies").select("id,name,slug,logo_url").eq("slug", slug).maybeSingle();
      if (!company || cancelled) return;
      const { data: cust } = await supabase
        .from("company_customizations")
        .select("theme,logo_type,logo_url,logo_upload_path")
        .eq("company_id", company.id).maybeSingle();
      if (cancelled) return;
      const theme = sanitizeClientAreaTheme((cust as any)?.theme?.client_area);
      let logoUrl: string | null = theme.logo_url || null;
      if (!logoUrl && cust?.logo_type === "url" && cust.logo_url) logoUrl = cust.logo_url;
      if (!logoUrl && cust?.logo_type === "upload" && cust.logo_upload_path) {
        logoUrl = supabase.storage.from("company-logos").getPublicUrl(cust.logo_upload_path).data.publicUrl;
      }
      if (!logoUrl) logoUrl = (company as any).logo_url || null;
      const next: ClientAreaThemeState = {
        theme, style: clientAreaThemeStyle(theme), logoUrl, companyName: company.name || "",
      };
      cache.set(slug, next);
      loadFont(theme.font_family);
      setState(next);
      if (!channel) {
        channel = supabase
          .channel(`client-area-theme-${company.id}`)
          .on("postgres_changes",
            { event: "*", schema: "public", table: "company_customizations", filter: `company_id=eq.${company.id}` },
            () => { void load(); })
          .subscribe();
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (channel) void supabase.removeChannel(channel);
    };
  }, [slug]);

  return state;
}
