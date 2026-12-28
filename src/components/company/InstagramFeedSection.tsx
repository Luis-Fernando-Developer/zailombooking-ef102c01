import { useEffect, useRef, useState } from "react";
import { Instagram, Play } from "lucide-react";
import { supabaseClient } from "@/lib/supabaseClient";
import { decodeInstagramCaption, sanitizeInstagramFeed, type InstagramFeedConfig, type InstagramPost } from "@/lib/instagramFeed";

interface Props {
  companyId: string;
  config?: InstagramFeedConfig;
  titleStyle?: React.CSSProperties;
  sectionStyle?: React.CSSProperties;
}

/**
 * Grade própria com os 9 posts mais recentes do perfil público.
 * Os posts vêm do cache do servidor (função instagram-feed); se a busca
 * estiver limitada, o cache anterior continua sendo mostrado. Sem posts
 * ainda, a seção simplesmente não aparece para o cliente.
 */
export function InstagramFeedSection({ companyId, config, titleStyle, sectionStyle }: Props) {
  const cfg = sanitizeInstagramFeed(config);
  const [posts, setPosts] = useState<InstagramPost[]>([]);
  const gridRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(mq.matches);
    const on = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    mq.addEventListener?.("change", on);
    return () => mq.removeEventListener?.("change", on);
  }, []);
  useEffect(() => {
    const el = gridRef.current;
    if (!el || posts.length === 0) return;
    const io = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setVisible(true);
      else if (cfg.animation_repeat) setVisible(false); // saída ao rolar para fora
    }, { threshold: 0.15 });
    io.observe(el);
    return () => io.disconnect();
  }, [posts.length, cfg.animation_repeat]);
  const effect = reducedMotion ? "none" : (cfg.animation_effect ?? "fade_up");
  const hiddenTransform = { none: "none", fade: "none", fade_up: "translateY(28px)",
    zoom: "scale(0.85)", slide_left: "translateX(-36px)", slide_right: "translateX(36px)" }[effect];
  const itemAnim = (i: number): React.CSSProperties => effect === "none" ? {} : {
    opacity: visible ? 1 : 0,
    transform: visible ? "none" : hiddenTransform,
    transition: `opacity ${cfg.animation_duration_ms ?? 600}ms ease ${i * (cfg.animation_stagger_ms ?? 80)}ms, transform ${cfg.animation_duration_ms ?? 600}ms ease ${i * (cfg.animation_stagger_ms ?? 80)}ms`,
    willChange: "opacity, transform",
  };

  useEffect(() => {
    if (!cfg.enabled || !cfg.username || !companyId) return;
    let cancelled = false;
    supabaseClient.functions
      .invoke("instagram-feed", { body: { company_id: companyId } })
      .then(({ data }) => {
        if (!cancelled && Array.isArray((data as any)?.posts)) {
          setPosts((data as any).posts.slice(0, 9).map((post: InstagramPost) => ({ ...post, caption: decodeInstagramCaption(post.caption) })));
        }
      })
      .catch(() => { /* sem grade é melhor que grade quebrada */ });
    return () => { cancelled = true; };
  }, [companyId, cfg.enabled, cfg.username]);

  if (!cfg.enabled || !cfg.username || posts.length === 0) return null;

  const profileUrl = `https://www.instagram.com/${cfg.username}/`;
  // Aparência própria quando configurada; sem configuração, herda o
  // Sobre (sectionStyle/titleStyle), como antes desta personalização.
  const ownBg: React.CSSProperties | undefined =
    cfg.background_type === "gradient" && cfg.background_gradient
      ? { background: cfg.background_gradient.type === "radial"
          ? `radial-gradient(circle, ${cfg.background_gradient.colors.join(", ")})`
          : `linear-gradient(${cfg.background_gradient.angle}deg, ${cfg.background_gradient.colors.join(", ")})` }
      : cfg.background_color ? { backgroundColor: cfg.background_color } : undefined;
  const t = cfg.title_typography;
  const ownTitle: React.CSSProperties | undefined = t ? {
    fontFamily: `'${t.family}', sans-serif`, fontSize: `${t.size}px`, fontWeight: t.weight,
    textAlign: t.alignment, lineHeight: t.lineHeight, letterSpacing: `${t.letterSpacing ?? 0}px`,
    ...(t.colorType === "gradient" && t.gradient
      ? { backgroundImage: `linear-gradient(${t.gradient.angle}deg, ${t.gradient.colors.join(", ")})`,
          WebkitBackgroundClip: "text", backgroundClip: "text", WebkitTextFillColor: "transparent", color: "transparent" }
      : { color: t.color }),
  } : undefined;
  const align = t?.alignment ?? "center";
  const photoStyle: React.CSSProperties = {
    borderRadius: `${cfg.photo_border_radius ?? 12}px`,
    ...(cfg.photo_border_enabled
      ? { border: `${cfg.photo_border_width ?? 1}px solid ${cfg.photo_border_color || "#e2e8f0"}` }
      : {}),
  };

  return (
    <section style={ownBg ?? sectionStyle} className="px-4 py-16">
      <div className="mx-auto max-w-5xl">
        <div className="mb-10" style={{ textAlign: align }}>
          <h2 style={ownTitle ?? titleStyle} className="mb-3 text-3xl font-bold">
            {cfg.title?.trim() || "Siga a gente no Instagram"}
          </h2>
          <a
            href={profileUrl}
            target="_blank"
            rel="noopener noreferrer"
            style={(ownTitle ?? titleStyle)?.color && (ownTitle ?? titleStyle)?.color !== "transparent" ? { color: (ownTitle ?? titleStyle)!.color } : undefined}
            className="inline-flex items-center gap-2 font-medium opacity-80 transition hover:opacity-100"
          >
            <Instagram className="h-5 w-5" /> @{cfg.username}
          </a>
        </div>

        <div ref={gridRef} className="grid grid-cols-3 gap-2 sm:gap-3">
          {posts.map((post, i) => (
            <a
              key={post.shortcode}
              href={post.post_url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={post.caption || `Post de @${cfg.username} no Instagram`}
              style={{ ...photoStyle, ...itemAnim(i) }}
              className="group relative block aspect-square overflow-hidden bg-muted outline-none transition-transform duration-300 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-primary"
            >
              <img
                src={post.image_url}
                alt={post.caption || `Post de @${cfg.username}`}
                loading="lazy"
                referrerPolicy="no-referrer"
                className="h-full w-full object-cover transition-transform duration-500 ease-out group-hover:scale-110 group-active:scale-105"
                onError={(e) => { (e.currentTarget.closest("a") as HTMLElement)?.style.setProperty("display", "none"); }}
              />
              <span className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/55 p-3 text-center text-white opacity-0 transition-opacity duration-300 group-hover:opacity-100 group-focus-visible:opacity-100">
                <Instagram className="h-7 w-7 scale-75 transition-transform duration-300 group-hover:scale-100" />
                {post.caption && (
                  <span className="line-clamp-3 text-xs leading-snug sm:text-sm">{post.caption}</span>
                )}
              </span>
              {post.is_video && (
                <span className="absolute right-2 top-2 rounded-full bg-black/55 p-1.5 text-white">
                  <Play className="h-3.5 w-3.5 fill-current" />
                </span>
              )}
            </a>
          ))}
        </div>
      </div>
    </section>
  );
}
