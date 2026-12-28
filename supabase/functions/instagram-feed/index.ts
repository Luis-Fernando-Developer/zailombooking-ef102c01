// instagram-feed — grade própria do Instagram na landing (9 posts).
// Sem app Meta/Orbit: busca o perfil público no servidor, no intervalo
// que a empresa configurou (6/12/24h, padrão 12h), e guarda cache em
// company_instagram_feed. Se o Instagram limitar a busca, mantém os
// últimos posts salvos e tenta de novo com espera crescente — a landing
// nunca fica sem grade por causa de uma falha de busca.
// verify_jwt=false: leitura pública só devolve posts já públicos;
// "atualizar agora" exige login com permissão da empresa e o cron
// exige x-cron-secret (INSTAGRAM_CRON_SECRET).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  decodeInstagramCaption,
  fetchInstagramPosts,
  parseInstagramUsername,
  validInstagramUsername,
} from "../_shared/instagram-feed.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });

interface FeedConfig { enabled: boolean; username: string; title: string; refreshHours: number }

function readConfig(theme: any): FeedConfig {
  const raw = theme?.extra?.instagram_feed ?? {};
  const username = parseInstagramUsername(String(raw.username ?? raw.profile_url ?? ""));
  const hours = [6, 12, 24].includes(Number(raw.refresh_hours)) ? Number(raw.refresh_hours) : 12;
  return {
    enabled: raw.enabled === true && validInstagramUsername(username),
    username: validInstagramUsername(username) ? username : "",
    title: String(raw.title ?? "").slice(0, 80),
    refreshHours: hours,
  };
}

const HOUR = 3600_000;

async function refreshCompany(admin: any, companyId: string, cfg: FeedConfig, force: boolean) {
  const now = new Date();
  const { data: cache } = await admin
    .from("company_instagram_feed").select("*").eq("company_id", companyId).maybeSingle();
  const usernameChanged = cache && cache.username !== cfg.username;
  const due = !cache || usernameChanged || !cache.next_refresh_at ||
    new Date(cache.next_refresh_at).getTime() <= now.getTime();
  // "Atualizar agora" respeita respiro de 15 min entre buscas manuais.
  const manualCooldown = cache?.last_attempt_at &&
    now.getTime() - new Date(cache.last_attempt_at).getTime() < 15 * 60_000;
  if (!due && !(force && !manualCooldown)) return { cache, refreshed: false, error: null as string | null };

  // Claim: empurra a próxima busca antes de chamar o Instagram, para
  // visitas simultâneas não dispararem buscas duplicadas.
  const claimUntil = new Date(now.getTime() + cfg.refreshHours * HOUR).toISOString();
  if (cache) {
    const { data: claimed } = await admin.from("company_instagram_feed")
      .update({ last_attempt_at: now.toISOString(), next_refresh_at: claimUntil, username: cfg.username })
      .eq("company_id", companyId)
      .or(`next_refresh_at.is.null,next_refresh_at.lte.${now.toISOString()}${force && !manualCooldown ? ",id.not.is.null" : ""}`)
      .select("*").maybeSingle();
    if (!claimed) return { cache, refreshed: false, error: null };
  } else {
    const { error } = await admin.from("company_instagram_feed").insert({
      company_id: companyId, username: cfg.username, posts: [],
      last_attempt_at: now.toISOString(), next_refresh_at: claimUntil,
    });
    if (error) return { cache: null, refreshed: false, error: null };
  }

  try {
    const posts = await fetchInstagramPosts(cfg.username);
    const { data: saved } = await admin.from("company_instagram_feed").update({
      username: cfg.username, posts, fetched_at: new Date().toISOString(),
      last_error: null, consecutive_failures: 0,
      next_refresh_at: new Date(Date.now() + cfg.refreshHours * HOUR).toISOString(),
      updated_at: new Date().toISOString(),
    }).eq("company_id", companyId).select("*").maybeSingle();
    return { cache: saved, refreshed: true, error: null };
  } catch (e: any) {
    const failures = (cache?.consecutive_failures ?? 0) + 1;
    // Espera crescente até o intervalo configurado: limitar a busca é
    // justamente o que evita bloqueio; cache antigo continua no ar.
    const waitHours = Math.min(cfg.refreshHours, Math.pow(2, failures - 1));
    const message = String(e?.message ?? "Falha ao buscar o Instagram.").slice(0, 300);
    const { data: saved } = await admin.from("company_instagram_feed").update({
      last_error: message, consecutive_failures: failures,
      next_refresh_at: new Date(Date.now() + waitHours * HOUR).toISOString(),
      updated_at: new Date().toISOString(),
    }).eq("company_id", companyId).select("*").maybeSingle();
    console.error("[INSTAGRAM_FEED]", companyId, message);
    return { cache: saved ?? cache, refreshed: false, error: message };
  }
}

function publicPayload(cfg: FeedConfig, cache: any) {
  const posts = cache && cache.username === cfg.username && Array.isArray(cache.posts)
    ? cache.posts.slice(0, 9).map((post: any) => ({ ...post, caption: decodeInstagramCaption(post?.caption) }))
    : [];
  return {
    enabled: cfg.enabled,
    username: cfg.username,
    title: cfg.title,
    posts,
    fetched_at: cache?.fetched_at ?? null,
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = Deno.env.get("SUPABASE_URL") ?? "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!url || !serviceKey) return json({ error: "Serviço indisponível agora." }, 500);
    const admin = createClient(url, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
    const reqUrl = new URL(req.url);
    let body: any = {};
    if (req.method === "POST") body = await req.json().catch(() => ({}));

    // Cron: atualiza quem venceu, lote pequeno e sequencial.
    if (body?.refresh_due === true) {
      const secret = (Deno.env.get("INSTAGRAM_CRON_SECRET") ?? "").trim();
      if (!secret || (req.headers.get("x-cron-secret") ?? "") !== secret) {
        return json({ error: "Não autorizado." }, 401);
      }
      const { data: rows } = await admin.from("company_customizations")
        .select("company_id, theme").not("theme->extra->instagram_feed", "is", null).limit(200);
      let checked = 0, refreshed = 0, failed = 0;
      for (const row of rows ?? []) {
        const cfg = readConfig(row.theme);
        if (!cfg.enabled) continue;
        checked++;
        const result = await refreshCompany(admin, row.company_id, cfg, false);
        if (result.refreshed) refreshed++;
        else if (result.error) failed++;
        if (checked >= 10) break;
      }
      return json({ ok: true, checked, refreshed, failed });
    }

    const companyId = String(body?.company_id ?? reqUrl.searchParams.get("company_id") ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(companyId)) return json({ error: "Empresa não informada." }, 400);
    const { data: row } = await admin.from("company_customizations")
      .select("theme").eq("company_id", companyId).maybeSingle();
    const cfg = readConfig(row?.theme);
    if (!cfg.enabled) return json({ enabled: false, username: cfg.username, title: cfg.title, posts: [] });

    let force = false;
    if (body?.force === true) {
      const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      const { data: auth } = token ? await admin.auth.getUser(token) : { data: { user: null } };
      if (!auth?.user) return json({ error: "Entre na sua conta para atualizar agora." }, 401);
      // Cliente com o JWT do usuário: a RPC avalia auth.uid() e o
      // proprietário tem permissão total (2240).
      const asUser = createClient(url, Deno.env.get("SUPABASE_ANON_KEY") ?? serviceKey, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${token}` } },
      });
      const { data: allowed } = await asUser.rpc("user_has_company_permission", {
        _company_id: companyId, _permission_code: "settings.manage",
      });
      const ok = allowed === true;
      if (!ok) return json({ error: "Você não tem permissão para atualizar o feed desta empresa." }, 403);
      force = true;
    }

    const { cache, refreshed, error } = await refreshCompany(admin, companyId, cfg, force);
    return json({ ...publicPayload(cfg, cache), refreshed, ...(force && error ? { error } : {}) });
  } catch (e: any) {
    console.error("[INSTAGRAM_FEED]", e?.message);
    return json({ error: "Não foi possível carregar o feed agora." }, 500);
  }
});
