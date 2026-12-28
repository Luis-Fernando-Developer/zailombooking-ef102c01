-- Personalização da seção Instagram igual às outras seções: fundo
-- sólido/gradiente, tipografia do título (fonte/tamanho/cor/alinhamento),
-- borda das fotos (cor/espessura/raio) e animação ao rolar item por item.
-- O sanitizador preserva tudo validado; valor fora do padrão é descartado
-- ou volta ao padrão, nunca entra cru no tema.
begin;

create or replace function public.sanitize_instagram_feed_theme()
returns trigger language plpgsql as $$
declare
  ig jsonb; uname text; hours int; pos text;
  color_re text := '^(#[0-9a-fA-F]{3,8}|rgba?\([0-9.,%\s]+\)|hsla?\([0-9.,%\s]+\)|transparent)$';
  bg_type text; bg_color text; bg_grad jsonb;
  tt jsonb; title_typo jsonb; grad jsonb; colors jsonb;
  effect text;
  num_v numeric;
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

    -- Fundo da seção
    bg_type := case when ig->>'background_type' in ('solid','gradient')
                    then ig->>'background_type' end;
    bg_color := case when coalesce(ig->>'background_color','') ~ color_re
                     then ig->>'background_color' end;
    bg_grad := null;
    if jsonb_typeof(ig->'background_gradient') = 'object' then
      select jsonb_agg(c) into colors
        from (select c from jsonb_array_elements_text(
                coalesce(ig->'background_gradient'->'colors','[]'::jsonb)) c
              where c ~ color_re limit 5) s;
      if colors is not null and jsonb_array_length(colors) >= 2 then
        num_v := case when coalesce(ig->'background_gradient'->>'angle','') ~ '^-?[0-9.]+$'
                      then (ig->'background_gradient'->>'angle')::numeric else 135 end;
        bg_grad := jsonb_build_object(
          'type', case when ig->'background_gradient'->>'type' = 'radial' then 'radial' else 'linear' end,
          'angle', least(360, greatest(0, num_v)),
          'colors', colors);
      end if;
    end if;

    -- Tipografia do título
    title_typo := null;
    tt := ig->'title_typography';
    if jsonb_typeof(tt) = 'object' then
      grad := null;
      if jsonb_typeof(tt->'gradient') = 'object' then
        select jsonb_agg(c) into colors
          from (select c from jsonb_array_elements_text(
                  coalesce(tt->'gradient'->'colors','[]'::jsonb)) c
                where c ~ color_re limit 5) s;
        if colors is not null and jsonb_array_length(colors) >= 2 then
          num_v := case when coalesce(tt->'gradient'->>'angle','') ~ '^-?[0-9.]+$'
                        then (tt->'gradient'->>'angle')::numeric else 135 end;
          grad := jsonb_build_object(
            'type', case when tt->'gradient'->>'type' = 'radial' then 'radial' else 'linear' end,
            'angle', least(360, greatest(0, num_v)),
            'colors', colors);
        end if;
      end if;
      title_typo := jsonb_build_object(
        'family', coalesce(nullif(left(regexp_replace(coalesce(tt->>'family','Inter'),'[^A-Za-z ]','','g'),40),''),'Inter'),
        'size', least(120, greatest(8, case when coalesce(tt->>'size','') ~ '^-?[0-9.]+$' then (tt->>'size')::numeric else 32 end)),
        'weight', case when tt->>'weight' in ('300','400','500','600','700','800','900') then tt->>'weight' else '700' end,
        'colorType', case when tt->>'colorType' = 'gradient' then 'gradient' else 'solid' end,
        'color', case when coalesce(tt->>'color','') ~ color_re then tt->>'color' else '#111827' end,
        'gradient', grad,
        'alignment', case when tt->>'alignment' in ('left','center','right') then tt->>'alignment' else 'center' end,
        'lineHeight', least(3, greatest(0.8, case when coalesce(tt->>'lineHeight','') ~ '^-?[0-9.]+$' then (tt->>'lineHeight')::numeric else 1.2 end)),
        'letterSpacing', least(20, greatest(-5, case when coalesce(tt->>'letterSpacing','') ~ '^-?[0-9.]+$' then (tt->>'letterSpacing')::numeric else 0 end))
      );
    end if;

    effect := coalesce(ig->>'animation_effect','fade_up');
    if effect not in ('none','fade','fade_up','zoom','slide_left','slide_right') then
      effect := 'fade_up';
    end if;

    new.theme := jsonb_set(new.theme, '{extra,instagram_feed}', jsonb_build_object(
      'enabled', coalesce(ig->>'enabled','false') = 'true' and uname <> '',
      'username', uname,
      'title', left(regexp_replace(coalesce(ig->>'title',''), '[<>{}]', '', 'g'), 80),
      'refresh_hours', hours,
      'position', pos,
      'background_type', bg_type,
      'background_color', bg_color,
      'background_gradient', bg_grad,
      'title_typography', title_typo,
      'photo_border_enabled', coalesce(ig->>'photo_border_enabled','false') = 'true',
      'photo_border_color', case when coalesce(ig->>'photo_border_color','') ~ color_re
                                 then ig->>'photo_border_color' else '#e2e8f0' end,
      'photo_border_width', least(12, greatest(0, case when coalesce(ig->>'photo_border_width','') ~ '^-?[0-9.]+$' then (ig->>'photo_border_width')::numeric else 1 end)),
      'photo_border_radius', least(48, greatest(0, case when coalesce(ig->>'photo_border_radius','') ~ '^-?[0-9.]+$' then (ig->>'photo_border_radius')::numeric else 12 end)),
      'animation_effect', effect,
      'animation_duration_ms', least(2000, greatest(100, case when coalesce(ig->>'animation_duration_ms','') ~ '^-?[0-9.]+$' then (ig->>'animation_duration_ms')::numeric else 600 end)),
      'animation_stagger_ms', least(400, greatest(0, case when coalesce(ig->>'animation_stagger_ms','') ~ '^-?[0-9.]+$' then (ig->>'animation_stagger_ms')::numeric else 80 end)),
      'animation_repeat', coalesce(ig->>'animation_repeat','true') <> 'false'
    ), true);
  end if;
  return new;
end $$;

commit;
notify pgrst, 'reload schema';
