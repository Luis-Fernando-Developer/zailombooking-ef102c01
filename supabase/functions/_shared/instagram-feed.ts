// Busca dos 9 posts mais recentes de um perfil público do Instagram,
// sem app Meta: usa as respostas públicas que o próprio site do
// Instagram entrega para visitante sem login. Se o Instagram limitar
// (429/401/login), quem chama mantém o cache anterior — nunca apaga.

export interface InstagramPost {
  shortcode: string;
  image_url: string;
  post_url: string;
  caption: string;
  is_video: boolean;
  taken_at: string | null;
}

export function parseInstagramUsername(input: string): string {
  let value = (input || "").trim();
  value = value.replace(/^https?:\/\//i, "").replace(/^www\./i, "");
  if (/^instagram\.com\//i.test(value)) value = value.replace(/^instagram\.com\//i, "");
  return value.split(/[/?#]/)[0].replace(/^@+/, "").trim().toLowerCase();
}

export function validInstagramUsername(username: string): boolean {
  return /^[a-z0-9](?:[a-z0-9._]{0,28}[a-z0-9_])?$/.test(username) && !username.includes("..");
}

const cleanCaption = (v: unknown) =>
  String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 220);

function postFromNode(node: any): InstagramPost | null {
  const shortcode = String(node?.shortcode ?? node?.code ?? "").trim();
  const image =
    node?.display_url ??
    node?.thumbnail_src ??
    node?.image_versions2?.candidates?.[0]?.url ??
    node?.display_resources?.[node.display_resources.length - 1]?.src ??
    "";
  if (!shortcode || !/^https:\/\//.test(String(image))) return null;
  const caption =
    node?.edge_media_to_caption?.edges?.[0]?.node?.text ?? node?.caption?.text ?? "";
  const taken = Number(node?.taken_at_timestamp ?? node?.taken_at ?? 0);
  return {
    shortcode,
    image_url: String(image),
    post_url: `https://www.instagram.com/p/${shortcode}/`,
    caption: cleanCaption(caption),
    is_video: node?.is_video === true || node?.media_type === 2,
    taken_at: taken > 0 ? new Date(taken * 1000).toISOString() : null,
  };
}

export function postsFromWebProfileInfo(payload: any): InstagramPost[] {
  const user = payload?.data?.user ?? payload?.graphql?.user ?? payload?.user;
  const edges =
    user?.edge_owner_to_timeline_media?.edges ??
    user?.edge_felix_video_timeline?.edges ??
    [];
  const posts: InstagramPost[] = [];
  for (const edge of edges) {
    const post = postFromNode(edge?.node ?? edge);
    if (post && !posts.some((p) => p.shortcode === post.shortcode)) posts.push(post);
    if (posts.length >= 9) break;
  }
  return posts;
}

/** Fallback: JSON embutido na página pública de embed do perfil
 * (traz os posts mais recentes mesmo quando a API pública limita). */
export function postsFromProfileHtml(html: string): InstagramPost[] {
  const text = html.replace(/\\\\"/g, '"').replace(/\\\\\//g, "/").replace(/\\"/g, '"').replace(/\\\//g, "/");
  const posts: InstagramPost[] = [];
  const seen = new Set<string>();
  const re = /"shortcode"\s*:\s*"([A-Za-z0-9_-]+)"[\s\S]{0,300}?"display_url"\s*:\s*"(https:[^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) && posts.length < 9) {
    const shortcode = m[1];
    if (seen.has(shortcode)) continue;
    seen.add(shortcode);
    let image = m[2];
    try { image = JSON.parse(`"${image}"`); } catch { /* mantém cru */ }
    const around = text.slice(Math.max(0, m.index - 120), m.index + 4000);
    const caption = around.match(/"edge_media_to_caption"\s*:\s*\{"edges"\s*:\s*\[\{"node"\s*:\s*\{"text"\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1] ?? "";
    const taken = Number(around.match(/"taken_at_timestamp"\s*:\s*(\d+)/)?.[1] ?? 0);
    posts.push({
      shortcode,
      image_url: image,
      post_url: `https://www.instagram.com/p/${shortcode}/`,
      caption: cleanCaption(safeJsonString(caption)),
      is_video: /"is_video"\s*:\s*true/.test(around.slice(0, 300)),
      taken_at: taken > 0 ? new Date(taken * 1000).toISOString() : null,
    });
  }
  return posts;
}

function safeJsonString(v: string): string {
  try { return JSON.parse(`"${v}"`); } catch { return v; }
}

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  "Accept-Language": "pt-BR,pt;q=0.9",
};

export class InstagramFetchError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

export async function fetchInstagramPosts(username: string): Promise<InstagramPost[]> {
  if (!validInstagramUsername(username)) {
    throw new InstagramFetchError("Perfil do Instagram inválido.");
  }
  const attempts: Array<() => Promise<InstagramPost[]>> = [
    async () => {
      const res = await fetch(
        `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`,
        { headers: { ...BROWSER_HEADERS, "x-ig-app-id": "936619743392459", Accept: "application/json" } },
      );
      if (!res.ok) throw new InstagramFetchError(`Instagram respondeu ${res.status}.`, res.status);
      return postsFromWebProfileInfo(await res.json());
    },
    async () => {
      const res = await fetch(`https://www.instagram.com/${encodeURIComponent(username)}/embed/`, {
        headers: { ...BROWSER_HEADERS, Accept: "text/html" },
      });
      if (!res.ok) throw new InstagramFetchError(`Instagram respondeu ${res.status}.`, res.status);
      return postsFromProfileHtml(await res.text());
    },
  ];
  let lastError: Error | null = null;
  for (const attempt of attempts) {
    try {
      const posts = await attempt();
      if (posts.length) return posts.slice(0, 9);
      lastError = new InstagramFetchError("Nenhum post público encontrado nesse perfil.");
    } catch (e) {
      lastError = e as Error;
      // Limite na rota principal ainda tenta a página pública de embed
      // uma vez; se ela também limitar, para e mantém o cache.
    }
  }
  throw lastError ?? new InstagramFetchError("Não foi possível buscar o perfil agora.");
}
