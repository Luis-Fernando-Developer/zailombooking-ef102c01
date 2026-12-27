// Feed do Instagram na landing: grade própria com os 9 posts mais recentes
// de um perfil público. Sem app Meta/Orbit: o servidor busca o perfil
// público no intervalo configurado e guarda cache; se o Instagram limitar
// a busca, a landing continua mostrando os últimos posts salvos.

export interface InstagramFeedConfig {
  enabled?: boolean;
  username?: string;
  title?: string;
  refresh_hours?: 6 | 12 | 24;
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
  };
}
