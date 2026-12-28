-- Posição da grade do Instagram na landing: a empresa escolhe entre as
-- seções (depois da abertura, Serviços, Profissionais, Sobre — padrão
-- atual — ou antes do rodapé). O sanitizador passa a preservar
-- `position` validado; valor fora da lista volta para depois do Sobre.
begin;

create or replace function public.sanitize_instagram_feed_theme()
returns trigger language plpgsql as $$
declare
  ig jsonb;
  uname text;
  hours int;
  pos text;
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
    pos := coalesce(ig->>'position', 'after_about');
    if pos not in ('after_hero', 'after_services', 'after_professionals',
                   'after_about', 'before_footer') then
      pos := 'after_about';
    end if;
    new.theme := jsonb_set(new.theme, '{extra,instagram_feed}', jsonb_build_object(
      'enabled', coalesce(ig->>'enabled','false') = 'true' and uname <> '',
      'username', uname,
      'title', left(regexp_replace(coalesce(ig->>'title',''), '[<>{}]', '', 'g'), 80),
      'refresh_hours', hours,
      'position', pos
    ), true);
  end if;
  return new;
end $$;

commit;
notify pgrst, 'reload schema';
