-- Feed do Instagram na landing (grade própria, 9 posts do perfil público).
-- Sem app Meta/Orbit e sem código livre: a empresa só informa o perfil e
-- o intervalo de atualização (6/12/24h, padrão 12h) em
-- theme.extra.instagram_feed, sanitizado no servidor. A busca roda na
-- Edge Function instagram-feed e o resultado fica em cache aqui; se o
-- Instagram limitar a busca, os últimos posts salvos continuam no ar.
begin;

create table if not exists public.company_instagram_feed (
  company_id uuid primary key references public.companies(id) on delete cascade,
  username text not null default '',
  posts jsonb not null default '[]'::jsonb,
  fetched_at timestamptz,
  last_attempt_at timestamptz,
  next_refresh_at timestamptz,
  last_error text,
  consecutive_failures integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.company_instagram_feed enable row level security;

-- Posts já são públicos no perfil; leitura liberada para a landing e
-- para a tela de personalização mostrar a última atualização.
-- Escrita só pelo servidor (service role ignora RLS).
drop policy if exists company_instagram_feed_public_read on public.company_instagram_feed;
create policy company_instagram_feed_public_read
  on public.company_instagram_feed for select
  to anon, authenticated
  using (true);

-- Sanitização da configuração (trigger separado, roda depois do
-- trg_sanitize_company_customization_theme pelo nome): só campos
-- conhecidos, usuário válido e intervalo dentro das opções.
create or replace function public.sanitize_instagram_feed_theme()
returns trigger language plpgsql as $$
declare
  ig jsonb;
  uname text;
  hours int;
begin
  if new.theme is not null and new.theme #> '{extra,instagram_feed}' is not null then
    ig := coalesce(new.theme #> '{extra,instagram_feed}', '{}'::jsonb);
    if jsonb_typeof(ig) <> 'object' then ig := '{}'::jsonb; end if;
    uname := lower(regexp_replace(
      regexp_replace(
        regexp_replace(coalesce(ig->>'username', ig->>'profile_url', ''),
          '^https?://(www\.)?instagram\.com/', '', 'i'),
        '^@+', ''),
      '[/?#].*$', ''));
    if uname !~ '^[a-z0-9]([a-z0-9._]{0,28}[a-z0-9_])?$' or uname like '%..%' then
      uname := '';
    end if;
    hours := case when coalesce(ig->>'refresh_hours','') ~ '^[0-9]+$'
                  then (ig->>'refresh_hours')::int else 12 end;
    if hours not in (6, 12, 24) then hours := 12; end if;
    new.theme := jsonb_set(new.theme, '{extra,instagram_feed}', jsonb_build_object(
      'enabled', coalesce(ig->>'enabled','false') = 'true' and uname <> '',
      'username', uname,
      'title', left(regexp_replace(coalesce(ig->>'title',''), '[<>{}]', '', 'g'), 80),
      'refresh_hours', hours
    ), true);
  end if;
  return new;
end $$;

drop trigger if exists trg_zz_sanitize_instagram_feed_theme on public.company_customizations;
create trigger trg_zz_sanitize_instagram_feed_theme
  before insert or update on public.company_customizations
  for each row execute function public.sanitize_instagram_feed_theme();

-- Atualização automática: cron horário acorda a função, que só busca
-- quem venceu o intervalo configurado (lote pequeno, sequencial).
-- Exige o segredo no Vault (instagram_cron_secret) com o mesmo valor
-- da secret INSTAGRAM_CRON_SECRET da Edge Function; sem ele, o cron
-- não é criado e a atualização acontece na visita à landing.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and exists (select 1 from pg_extension where extname = 'pg_net')
     and exists (select 1 from vault.secrets where name = 'instagram_cron_secret') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'instagram-feed-hourly';
    perform cron.schedule(
      'instagram-feed-hourly',
      '17 * * * *',
      $cron$
      select net.http_post(
        url := 'https://pmczddukpylhdeaemmyv.supabase.co/functions/v1/instagram-feed',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets
                            where name = 'instagram_cron_secret')
        ),
        body := jsonb_build_object('refresh_due', true)
      );
      $cron$
    );
  end if;
end $$;

commit;
notify pgrst, 'reload schema';
