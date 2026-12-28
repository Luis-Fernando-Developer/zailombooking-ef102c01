import { useState } from "react";
import { Calendar, Eye, Gift, LayoutDashboard, LogOut, Upload, User, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import {
  clientAreaFonts, clientAreaThemeStyle, sanitizeClientAreaTheme,
  type ClientAreaTheme,
} from "@/lib/clientAreaTheme";

interface Props {
  config: ClientAreaTheme;
  onChange: (val: ClientAreaTheme) => void;
  disabled?: boolean;
  companyId: string;
  companyName?: string;
  fallbackLogoUrl?: string | null;
}

const COLOR_FIELDS: { key: keyof ClientAreaTheme; label: string }[] = [
  { key: "primary_color", label: "Cor principal (botões e destaques)" },
  { key: "primary_foreground_color", label: "Texto sobre a cor principal" },
  { key: "background_color", label: "Fundo da área do cliente" },
  { key: "foreground_color", label: "Texto principal" },
  { key: "muted_foreground_color", label: "Texto secundário" },
  { key: "header_background_color", label: "Fundo do topo" },
  { key: "sidebar_background_color", label: "Fundo da sidebar" },
  { key: "sidebar_foreground_color", label: "Texto da sidebar/menu" },
  { key: "sidebar_active_background_color", label: "Fundo do item ativo do menu" },
  { key: "sidebar_active_foreground_color", label: "Texto do item ativo do menu" },
  { key: "card_background_color", label: "Fundo dos cards" },
  { key: "card_foreground_color", label: "Texto dos cards" },
  { key: "card_border_color", label: "Borda dos cards" },
];

const TEXT_FIELDS: { key: keyof ClientAreaTheme["texts"]; label: string; max: number }[] = [
  { key: "panel_title", label: "Título do painel", max: 80 },
  { key: "panel_subtitle", label: "Subtítulo do painel", max: 120 },
  { key: "welcome_subtitle", label: "Texto de boas-vindas", max: 200 },
  { key: "bookings_title", label: "Título de agendamentos", max: 80 },
  { key: "rewards_title", label: "Título de prêmios", max: 80 },
  { key: "rewards_subtitle", label: "Subtítulo de prêmios", max: 120 },
  { key: "profile_title", label: "Título do perfil", max: 80 },
  { key: "profile_subtitle", label: "Subtítulo do perfil", max: 120 },
  { key: "menu_dashboard", label: "Menu: painel", max: 40 },
  { key: "menu_bookings", label: "Menu: agendamentos", max: 40 },
  { key: "menu_rewards", label: "Menu: prêmios", max: 40 },
  { key: "menu_profile", label: "Menu: perfil", max: 40 },
  { key: "logout_label", label: "Menu: sair", max: 40 },
  { key: "new_booking_label", label: "Botão de novo agendamento", max: 40 },
];

export function ClientAreaSettings({ config, onChange, disabled, companyId, companyName, fallbackLogoUrl }: Props) {
  const { toast } = useToast();
  const [uploading, setUploading] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(true);
  // t = versão válida p/ pré-visualização; os campos editam o rascunho cru
  // (senão apagar um texto ou digitar um hex pela metade voltaria sozinho).
  const t = sanitizeClientAreaTheme(config);
  const raw = config;
  const set = (patch: Partial<ClientAreaTheme>) => onChange({ ...raw, ...patch });
  const setText = (key: keyof ClientAreaTheme["texts"], value: string) =>
    onChange({ ...raw, texts: { ...raw.texts, [key]: value } });

  // Upload só prepara a logo na pré-visualização; ela só vale para o cliente
  // depois de clicar em Salvar (remover aqui também não apaga nada salvo).
  const uploadLogo = async (file: File) => {
    if (!file.type.startsWith("image/") || file.size > 5 * 1024 * 1024) {
      toast({ title: "Logo inválida", description: "Envie uma imagem de até 5MB.", variant: "destructive" });
      return;
    }
    setUploading(true);
    try {
      const ext = (file.name.split(".").pop() || "png").toLowerCase().replace(/[^a-z0-9]/g, "") || "png";
      const path = `logos/client-area-${companyId}-${Date.now()}.${ext}`;
      const { error } = await supabase.storage.from("company-logos").upload(path, file);
      if (error) throw error;
      const { data } = supabase.storage.from("company-logos").getPublicUrl(path);
      set({ logo_url: data.publicUrl });
      toast({ title: "Logo na pré-visualização", description: "Clique em Salvar para aplicar na área do cliente." });
    } catch {
      toast({ title: "Erro", description: "Não foi possível enviar a logo.", variant: "destructive" });
    } finally {
      setUploading(false);
    }
  };

  const menu = [
    { icon: LayoutDashboard, label: t.texts.menu_dashboard, active: true },
    { icon: Calendar, label: t.texts.menu_bookings, active: false },
    { icon: Gift, label: t.texts.menu_rewards, active: false },
    { icon: User, label: t.texts.menu_profile, active: false },
  ];
  const logoSrc = t.logo_url || fallbackLogoUrl || "";

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">
        Personalização só do painel do cliente (dashboard, agendamentos, prêmios e perfil),
        separada da landing page. A pré-visualização muda na hora, mas nada é aplicado
        para o cliente até você clicar em <strong>Salvar</strong>.
      </p>

      {/* Pré-visualização em tempo real, sem salvar: grudada no topo no mobile */}
      {previewOpen ? (
      <div className="sticky top-2 z-30 relative max-w-full overflow-hidden overflow-x-clip rounded-lg border shadow-lg lg:static lg:shadow-none" style={clientAreaThemeStyle(t)}>
        <span className="pointer-events-none absolute left-2 top-2 z-10 rounded-full border bg-background/90 px-2.5 py-1 text-[11px] font-medium text-foreground shadow-sm">Pré-visualização</span>
        <button type="button" onClick={() => setPreviewOpen(false)} aria-label="Fechar pré-visualização" title="Fechar pré-visualização"
          className="absolute right-2 top-2 z-10 flex h-9 w-9 items-center justify-center rounded-full border bg-background/90 text-foreground shadow-sm hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <X className="h-4 w-4" />
        </button>
        <div className="flex h-[36dvh] min-h-[240px] max-w-full touch-pan-y overflow-x-hidden overflow-y-auto overscroll-contain lg:h-auto lg:max-h-[560px] lg:min-h-[340px]">
          <aside className="flex w-32 min-w-0 shrink-0 flex-col sm:w-44 lg:w-56" style={{ backgroundColor: t.sidebar_background_color, color: t.sidebar_foreground_color }}>
            <div className="flex flex-col items-center gap-2 px-3 py-4">
              {logoSrc
                ? <img src={logoSrc} alt="" style={{ height: t.logo_height }} className="max-w-full object-contain" />
                : <div className="flex items-center justify-center rounded-xl font-black text-white" style={{ height: t.logo_height, width: t.logo_height, backgroundColor: t.primary_color }}>{(companyName || "?").charAt(0).toUpperCase()}</div>}
              {t.show_company_name && <span className="truncate text-sm font-black uppercase">{companyName || "Sua Empresa"}</span>}
            </div>
            {t.show_menu_label && <p className="px-5 pb-2 text-[10px] font-black uppercase tracking-[0.2em] opacity-50">{t.menu_label}</p>}
            <nav className="flex flex-col gap-2 px-3">
              {menu.map((item) => (
                <span key={item.label} className="flex items-center gap-3 px-4 py-3 text-sm font-bold"
                  style={{
                    borderRadius: t.menu_radius,
                    backgroundColor: item.active ? t.sidebar_active_background_color : "transparent",
                    color: item.active ? t.sidebar_active_foreground_color : t.sidebar_foreground_color,
                  }}>
                  <item.icon className="h-5 w-5 shrink-0" /><span className="min-w-0 truncate">{item.label}</span>
                </span>
              ))}
            </nav>
            <span className="mt-auto flex items-center gap-3 px-7 py-4 text-sm font-bold"><LogOut className="h-5 w-5" />{t.texts.logout_label}</span>
          </aside>
          <div className="flex min-w-0 flex-1 flex-col" style={{ backgroundColor: t.background_color, color: t.foreground_color }}>
            <header className="flex h-16 items-center px-5" style={{ backgroundColor: t.header_background_color }}>
              <div className="min-w-0">
                <p className="truncate text-lg font-bold">{t.texts.panel_title}</p>
                <p className="truncate text-xs" style={{ color: t.muted_foreground_color }}>{t.texts.panel_subtitle}</p>
              </div>
            </header>
            <div className="space-y-4 p-5">
              <div className="p-5" style={{ backgroundColor: t.card_background_color, color: t.card_foreground_color, border: `1px solid ${t.card_border_color}`, borderRadius: t.card_radius, boxShadow: t.card_shadow ? "0 8px 24px rgba(0,0,0,.18)" : "none" }}>
                <p className="text-xl font-extrabold">Olá, Cliente!</p>
                <p className="mt-1 text-sm" style={{ color: t.muted_foreground_color }}>{t.texts.welcome_subtitle}</p>
                <span className="mt-4 inline-flex items-center gap-2 px-5 py-2.5 text-sm font-bold"
                  style={{ backgroundColor: t.primary_color, color: t.primary_foreground_color, borderRadius: t.menu_radius }}>
                  <Calendar className="h-4 w-4" />{t.texts.new_booking_label}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-4 [&>*]:min-w-0">
                {[t.texts.bookings_title, t.texts.rewards_title].map((title) => (
                  <div key={title} className="p-4" style={{ backgroundColor: t.card_background_color, color: t.card_foreground_color, border: `1px solid ${t.card_border_color}`, borderRadius: t.card_radius, boxShadow: t.card_shadow ? "0 8px 24px rgba(0,0,0,.18)" : "none" }}>
                    <p className="truncate text-sm font-bold">{title}</p>
                    <p className="mt-2 text-2xl font-extrabold" style={{ color: t.primary_color }}>3</p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>) : (
      <div className="sticky top-2 z-30 max-w-full lg:static">
        <button type="button" onClick={() => setPreviewOpen(true)}
          className="flex w-full items-center justify-center gap-2 rounded-lg border bg-background/95 px-3 py-2.5 text-sm font-medium text-foreground shadow-sm hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <Eye className="h-4 w-4" /> Mostrar pré-visualização
        </button>
      </div>)}

      <fieldset disabled={disabled} className="space-y-6" onPointerDownCapture={() => setPreviewOpen(true)} onFocusCapture={() => setPreviewOpen(true)}>
        <section className="space-y-3">
          <h3 className="font-semibold">Logo</h3>
          <div className="flex flex-wrap items-center gap-3">
            {logoSrc && <img src={logoSrc} alt="Logo da área do cliente" style={{ height: t.logo_height }} className="max-w-[180px] object-contain" />}
            <label className={`inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm ${disabled || uploading ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:bg-accent"}`}>
              <Upload className="h-4 w-4" />{uploading ? "Enviando..." : "Enviar logo"}
              <input type="file" accept="image/*" className="hidden" disabled={disabled || uploading}
                onChange={(e) => { const f = e.target.files?.[0]; if (f) void uploadLogo(f); e.target.value = ""; }} />
            </label>
            {t.logo_url && (
              <Button type="button" variant="outline" size="sm" onClick={() => set({ logo_url: "" })}>
                <X className="mr-1 h-4 w-4" />Usar logo da empresa
              </Button>
            )}
          </div>
          <div className="space-y-1">
            <Label>Ou endereço da logo (https)</Label>
            <Input value={raw.logo_url} placeholder="Vazio = usa a logo já cadastrada da empresa"
              onChange={(e) => onChange({ ...raw, logo_url: e.target.value })} />
            {raw.logo_url && !/^https:\/\//.test(raw.logo_url) && (
              <p className="text-xs text-destructive">O endereço precisa começar com https:// para poder salvar.</p>
            )}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>Altura da logo: {t.logo_height}px</Label>
              <input type="range" min={24} max={96} value={t.logo_height} className="w-full"
                onChange={(e) => set({ logo_height: Number(e.target.value) })} />
            </div>
            <div className="flex items-center justify-between gap-3">
              <Label>Mostrar nome da empresa</Label>
              <Switch checked={t.show_company_name} onCheckedChange={(v) => set({ show_company_name: v })} />
            </div>
          </div>
        </section>

        <section className="space-y-3">
          <h3 className="font-semibold">Cores</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            {COLOR_FIELDS.map(({ key, label }) => (
              <div key={key} className="flex items-center gap-3">
                <input type="color" aria-label={label} value={String(t[key])} className="h-10 w-12 shrink-0 cursor-pointer rounded border bg-transparent"
                  onChange={(e) => set({ [key]: e.target.value } as Partial<ClientAreaTheme>)} />
                <div className="min-w-0 flex-1 space-y-1">
                  <Label className="block truncate">{label}</Label>
                  <Input value={String(raw[key])} className="h-8 font-mono text-xs"
                    onChange={(e) => onChange({ ...raw, [key]: e.target.value })} />
                </div>
              </div>
            ))}
          </div>
          <div className="space-y-1">
            <Label>Fonte</Label>
            <select value={t.font_family} onChange={(e) => set({ font_family: e.target.value })}
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm">
              {clientAreaFonts.map((f) => <option key={f} value={f}>{f}</option>)}
            </select>
          </div>
        </section>

        <section className="space-y-3">
          <h3 className="font-semibold">Sidebar e menu</h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>Largura da sidebar: {t.sidebar_width}px</Label>
              <input type="range" min={200} max={340} step={4} value={t.sidebar_width} className="w-full"
                onChange={(e) => set({ sidebar_width: Number(e.target.value) })} />
            </div>
            <div className="space-y-1">
              <Label>Arredondamento do menu: {t.menu_radius}px</Label>
              <input type="range" min={0} max={24} value={t.menu_radius} className="w-full"
                onChange={(e) => set({ menu_radius: Number(e.target.value) })} />
            </div>
            <div className="flex items-center justify-between gap-3">
              <Label>Mostrar título do menu</Label>
              <Switch checked={t.show_menu_label} onCheckedChange={(v) => set({ show_menu_label: v })} />
            </div>
            <div className="space-y-1">
              <Label>Título do menu</Label>
              <Input value={raw.menu_label} maxLength={40} onChange={(e) => onChange({ ...raw, menu_label: e.target.value })} />
            </div>
          </div>
        </section>

        <section className="space-y-3">
          <h3 className="font-semibold">Cards</h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>Arredondamento dos cards: {t.card_radius}px</Label>
              <input type="range" min={0} max={32} value={t.card_radius} className="w-full"
                onChange={(e) => set({ card_radius: Number(e.target.value) })} />
            </div>
            <div className="flex items-center justify-between gap-3">
              <Label>Sombra nos cards</Label>
              <Switch checked={t.card_shadow} onCheckedChange={(v) => set({ card_shadow: v })} />
            </div>
          </div>
        </section>

        <section className="space-y-3">
          <h3 className="font-semibold">Textos principais</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            {TEXT_FIELDS.map(({ key, label, max }) => (
              <div key={key} className="space-y-1">
                <Label>{label}</Label>
                <Input value={raw.texts[key]} maxLength={max} onChange={(e) => setText(key, e.target.value)} />
              </div>
            ))}
          </div>
        </section>
      </fieldset>
    </div>
  );
}
