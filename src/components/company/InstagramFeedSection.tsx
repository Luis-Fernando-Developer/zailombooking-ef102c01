import { useEffect, useState } from "react";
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

  return (
    <section style={sectionStyle} className="px-4 py-16">
      <div className="mx-auto max-w-5xl">
        <div className="mb-10 text-center">
          <h2 style={titleStyle} className="mb-3 text-3xl font-bold">
            {cfg.title?.trim() || "Siga a gente no Instagram"}
          </h2>
          <a
            href={profileUrl}
            target="_blank"
            rel="noopener noreferrer"
            style={titleStyle?.color ? { color: titleStyle.color } : undefined}
            className="inline-flex items-center gap-2 font-medium opacity-80 transition hover:opacity-100"
          >
            <Instagram className="h-5 w-5" /> @{cfg.username}
          </a>
        </div>

        <div className="grid grid-cols-3 gap-2 sm:gap-3">
          {posts.map((post) => (
            <a
              key={post.shortcode}
              href={post.post_url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={post.caption || `Post de @${cfg.username} no Instagram`}
              className="group relative block aspect-square overflow-hidden rounded-xl bg-muted outline-none transition-transform duration-300 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-primary"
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
