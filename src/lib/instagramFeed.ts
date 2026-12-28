// Feed do Instagram na landing: grade própria com os 9 posts mais recentes
// de um perfil público. Sem app Meta/Orbit: o servidor busca o perfil
// público no intervalo configurado e guarda cache; se o Instagram limitar
// a busca, a landing continua mostrando os últimos posts salvos.

export type InstagramFeedPosition =
  | "after_hero"
  | "after_services"
  | "after_professionals"
  | "after_about"
  | "before_footer";

export const INSTAGRAM_POSITION_OPTIONS: Array<{ value: InstagramFeedPosition; label: string }> = [
  { value: "after_hero", label: "Depois da abertura (Hero)" },
  { value: "after_services", label: "Depois dos Serviços" },
  { value: "after_professionals", label: "Depois dos Profissionais" },
  { value: "after_about", label: "Depois do Sobre (atual)" },
  { value: "before_footer", label: "Antes do rodapé" },
];

export const DEFAULT_INSTAGRAM_POSITION: InstagramFeedPosition = "after_about";

export interface InstagramGradient { type: "linear" | "radial"; angle: number; colors: string[] }
export interface InstagramTitleTypography {
  family: string; size: number; weight: string;
  colorType: "solid" | "gradient"; color: string; gradient?: InstagramGradient;
  alignment: "left" | "center" | "right"; lineHeight?: number; letterSpacing?: number;
}
export interface InstagramFeedConfig {
  enabled?: boolean;
  username?: string;
  title?: string;
  refresh_hours?: 6 | 12 | 24;
  position?: InstagramFeedPosition;
  // Aparência igual às outras seções (Serviços/Profissionais/Sobre).
  // Ausente = herda o estilo do Sobre (comportamento anterior).
  background_type?: "solid" | "gradient";
  background_color?: string;
  background_gradient?: InstagramGradient;
  title_typography?: InstagramTitleTypography;
  photo_border_enabled?: boolean;
  photo_border_color?: string;
  photo_border_width?: number;
  photo_border_radius?: number;
  // Animação ao rolar: cada foto entra/sai com atraso em cascata.
  animation_effect?: "none" | "fade" | "fade_up" | "zoom" | "slide_left" | "slide_right";
  animation_duration_ms?: number;
  animation_stagger_ms?: number;
  animation_repeat?: boolean;
}

const COLOR_RE = /^(#[0-9a-fA-F]{3,8}|rgba?\([0-9.,%\s]+\)|hsla?\([0-9.,%\s]+\)|transparent)$/;
export function sanitizeInstagramColor(raw: unknown, fallback = ""): string {
  const v = String(raw ?? "").trim();
  return COLOR_RE.test(v) ? v : fallback;
}
function sanitizeGradient(raw: any): InstagramGradient | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const colors = (Array.isArray(raw.colors) ? raw.colors : [])
    .map((c: any) => sanitizeInstagramColor(c)).filter(Boolean).slice(0, 5);
  if (colors.length < 2) return undefined;
  const angle = Number(raw.angle);
  return { type: raw.type === "radial" ? "radial" : "linear",
    angle: Number.isFinite(angle) ? Math.min(360, Math.max(0, angle)) : 135, colors };
}
function clampNum(raw: any, min: number, max: number, fallback: number): number {
  const n = Number(raw); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}
function sanitizeTitleTypography(raw: any): InstagramTitleTypography | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const family = String(raw.family ?? "Inter").replace(/[^A-Za-z ]/g, "").trim().slice(0, 40) || "Inter";
  return {
    family,
    size: clampNum(raw.size, 8, 120, 32),
    weight: ["300","400","500","600","700","800","900"].includes(String(raw.weight)) ? String(raw.weight) : "700",
    colorType: raw.colorType === "gradient" ? "gradient" : "solid",
    color: sanitizeInstagramColor(raw.color, "#111827"),
    gradient: sanitizeGradient(raw.gradient),
    alignment: ["left","center","right"].includes(raw.alignment) ? raw.alignment : "center",
    lineHeight: clampNum(raw.lineHeight, 0.8, 3, 1.2),
    letterSpacing: clampNum(raw.letterSpacing, -5, 20, 0),
  };
}

/**
 * Legenda pode vir com emoji escapado como texto cru (\ud83e\udd29)
 * do JSON embutido/cache antigo. Decodifica os escapes unicode (pares
 * surrogate viram o emoji) e remove escape solto que não decodifica.
 */
export function decodeInstagramCaption(raw: unknown): string {
  let text = String(raw ?? "");
  // Par surrogate escapado: \ud83e\udd29 -> emoji
  text = text.replace(/\\+u([dD][89aAbB][0-9a-fA-F]{2})\\+u([dD][c-fC-F][0-9a-fA-F]{2})/g,
    (_m, hi, lo) => String.fromCharCode(parseInt(hi, 16), parseInt(lo, 16)));
  // Escape unicode simples: \u26a0\ufe0f -> ⚠️
  text = text.replace(/\\+u([0-9a-fA-F]{4})/g, (_m, hex) => {
    const code = parseInt(hex, 16);
    return code >= 0xd800 && code <= 0xdfff ? "" : String.fromCharCode(code);
  });
  return text.replace(/\s+/g, " ").trim();
}

export interface InstagramPost {
  shortcode: string;
  image_url: string;
  post_url: string;
  caption?: string;
  is_video?: boolean;
  taken_at?: string | null;
}

export const INSTAGRAM_REFRESH_OPTIONS = [6, 12, 24] as const;
export const DEFAULT_INSTAGRAM_REFRESH_HOURS = 12;

/** Aceita "@perfil", "perfil", "instagram.com/perfil" ou o link completo. */
export function parseInstagramUsername(input: string): string {
  let value = (input || "").trim();
  if (!value) return "";
  value = value.replace(/^https?:\/\//i, "").replace(/^www\./i, "");
  if (/^instagram\.com\//i.test(value)) {
    value = value.replace(/^instagram\.com\//i, "");
  }
  value = value.split(/[/?#]/)[0].replace(/^@+/, "").trim().toLowerCase();
  return value;
}

export function validInstagramUsername(username: string): boolean {
  return /^[a-z0-9](?:[a-z0-9._]{0,28}[a-z0-9_])?$/.test(username) && !username.includes("..");
}

export function sanitizeInstagramFeed(raw: any): InstagramFeedConfig {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const username = parseInstagramUsername(String(cfg.username ?? cfg.profile_url ?? ""));
  const refresh = Number(cfg.refresh_hours);
  return {
    // enabled é a intenção da empresa (rascunho): pode ligar antes de
    // informar o perfil. Quem exige username válido é salvar (toast),
    // a seção pública e o servidor — nunca o toggle.
    enabled: cfg.enabled === true,
    username: validInstagramUsername(username) ? username : "",
    title: String(cfg.title ?? "").replace(/[<>{}]/g, "").slice(0, 80),
    refresh_hours: (INSTAGRAM_REFRESH_OPTIONS as readonly number[]).includes(refresh)
      ? (refresh as 6 | 12 | 24)
      : DEFAULT_INSTAGRAM_REFRESH_HOURS,
    position: INSTAGRAM_POSITION_OPTIONS.some((o) => o.value === cfg.position)
      ? (cfg.position as InstagramFeedPosition)
      : DEFAULT_INSTAGRAM_POSITION,
    background_type: cfg.background_type === "gradient" ? "gradient" : cfg.background_type === "solid" ? "solid" : undefined,
    background_color: sanitizeInstagramColor(cfg.background_color) || undefined,
    background_gradient: sanitizeGradient(cfg.background_gradient),
    title_typography: sanitizeTitleTypography(cfg.title_typography),
    photo_border_enabled: cfg.photo_border_enabled === true,
    photo_border_color: sanitizeInstagramColor(cfg.photo_border_color, "#e2e8f0"),
    photo_border_width: clampNum(cfg.photo_border_width, 0, 12, 1),
    photo_border_radius: clampNum(cfg.photo_border_radius, 0, 48, 12),
    animation_effect: ["none","fade","fade_up","zoom","slide_left","slide_right"].includes(cfg.animation_effect) ? cfg.animation_effect : "fade_up",
    animation_duration_ms: clampNum(cfg.animation_duration_ms, 100, 2000, 600),
    animation_stagger_ms: clampNum(cfg.animation_stagger_ms, 0, 400, 80),
    animation_repeat: cfg.animation_repeat !== false,
  };
}
