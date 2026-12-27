-- Personalização da Área do cliente (theme.client_area), separada da landing.
-- Sem código livre: o servidor reconstrói client_area só com campos conhecidos
-- e validados (cores hex, logo https, textos limitados, números nos limites),
-- mantendo a sanitização de integrações/custom_css da 2355.
create or replace function public.sanitize_company_customization_theme() returns trigger language plpgsql as $$
declare i jsonb; ca jsonb; tx jsonb; clean jsonb;
  hexre text := '^#[0-9a-fA-F]{6}$';
begin
 if new.theme is not null then
  new.theme := jsonb_set(new.theme,'{extra}',coalesce(new.theme->'extra','{}'::jsonb)-'custom_css',true);
  i:=coalesce(new.theme#>'{extra,integrations}','{}'::jsonb);
  if i ? 'meta_pixel_id' and coalesce(i->>'meta_pixel_id','') !~ '^[0-9]{5,20}$' then i:=i-'meta_pixel_id'; end if;
  if i ? 'ga4_id' and upper(coalesce(i->>'ga4_id','')) !~ '^G-[A-Z0-9]{6,20}$' then i:=i-'ga4_id'; end if;
  if i ? 'gtm_id' and upper(coalesce(i->>'gtm_id','')) !~ '^GTM-[A-Z0-9]{4,20}$' then i:=i-'gtm_id'; end if;
  if i ? 'tiktok_pixel_id' and upper(coalesce(i->>'tiktok_pixel_id','')) !~ '^[A-Z0-9]{10,30}$' then i:=i-'tiktok_pixel_id'; end if;
  new.theme:=jsonb_set(new.theme,'{extra,integrations}',i,true);

  if new.theme ? 'client_area' then
   ca:=coalesce(new.theme->'client_area','{}'::jsonb);
   if jsonb_typeof(ca)<>'object' then ca:='{}'::jsonb; end if;
   tx:=coalesce(ca->'texts','{}'::jsonb);
   if jsonb_typeof(tx)<>'object' then tx:='{}'::jsonb; end if;
   clean:=jsonb_build_object(
    'logo_url', case when coalesce(ca->>'logo_url','') ~ '^https://[^[:space:]"''<>]+$' and char_length(ca->>'logo_url')<=500 then ca->>'logo_url' else '' end,
    'logo_height', least(96,greatest(24,coalesce(nullif(regexp_replace(coalesce(ca->>'logo_height',''),'\D','','g'),'')::int,48))),
    'show_company_name', coalesce(ca->>'show_company_name','true')<>'false',
    'font_family', case when ca->>'font_family' in ('Inter','Roboto','Open Sans','Poppins','Montserrat','Playfair Display','Bebas Neue') then ca->>'font_family' else 'Inter' end,
    'primary_color', case when coalesce(ca->>'primary_color','') ~ hexre then lower(ca->>'primary_color') else '#16a34a' end,
    'primary_foreground_color', case when coalesce(ca->>'primary_foreground_color','') ~ hexre then lower(ca->>'primary_foreground_color') else '#ffffff' end,
    'background_color', case when coalesce(ca->>'background_color','') ~ hexre then lower(ca->>'background_color') else '#000000' end,
    'foreground_color', case when coalesce(ca->>'foreground_color','') ~ hexre then lower(ca->>'foreground_color') else '#ffffff' end,
    'muted_foreground_color', case when coalesce(ca->>'muted_foreground_color','') ~ hexre then lower(ca->>'muted_foreground_color') else '#a6a6a6' end,
    'header_background_color', case when coalesce(ca->>'header_background_color','') ~ hexre then lower(ca->>'header_background_color') else '#0a0a0a' end,
    'sidebar_background_color', case when coalesce(ca->>'sidebar_background_color','') ~ hexre then lower(ca->>'sidebar_background_color') else '#050505' end,
    'sidebar_foreground_color', case when coalesce(ca->>'sidebar_foreground_color','') ~ hexre then lower(ca->>'sidebar_foreground_color') else '#f2f2f2' end,
    'sidebar_active_background_color', case when coalesce(ca->>'sidebar_active_background_color','') ~ hexre then lower(ca->>'sidebar_active_background_color') else '#052e16' end,
    'sidebar_active_foreground_color', case when coalesce(ca->>'sidebar_active_foreground_color','') ~ hexre then lower(ca->>'sidebar_active_foreground_color') else '#4ade80' end,
    'sidebar_width', least(340,greatest(200,coalesce(nullif(regexp_replace(coalesce(ca->>'sidebar_width',''),'\D','','g'),'')::int,256))),
    'menu_radius', least(24,greatest(0,coalesce(nullif(regexp_replace(coalesce(ca->>'menu_radius',''),'\D','','g'),'')::int,12))),
    'show_menu_label', coalesce(ca->>'show_menu_label','true')<>'false',
    'menu_label', left(regexp_replace(coalesce(nullif(trim(ca->>'menu_label'),''),'Menu Principal'),'[<>{}]','','g'),40),
    'card_background_color', case when coalesce(ca->>'card_background_color','') ~ hexre then lower(ca->>'card_background_color') else '#0a0a0a' end,
    'card_foreground_color', case when coalesce(ca->>'card_foreground_color','') ~ hexre then lower(ca->>'card_foreground_color') else '#fafafa' end,
    'card_border_color', case when coalesce(ca->>'card_border_color','') ~ hexre then lower(ca->>'card_border_color') else '#262626' end,
    'card_radius', least(32,greatest(0,coalesce(nullif(regexp_replace(coalesce(ca->>'card_radius',''),'\D','','g'),'')::int,12))),
    'card_shadow', coalesce(ca->>'card_shadow','true')<>'false',
    'texts', jsonb_build_object(
      'panel_title', left(regexp_replace(coalesce(nullif(trim(tx->>'panel_title'),''),'Painel do Cliente'),'[<>{}]','','g'),80),
      'panel_subtitle', left(regexp_replace(coalesce(nullif(trim(tx->>'panel_subtitle'),''),'Gerencie seus agendamentos'),'[<>{}]','','g'),120),
      'welcome_subtitle', left(regexp_replace(coalesce(nullif(trim(tx->>'welcome_subtitle'),''),'É bom ter você de volta. Que tal cuidar de você hoje e agendar um novo serviço?'),'[<>{}]','','g'),200),
      'bookings_title', left(regexp_replace(coalesce(nullif(trim(tx->>'bookings_title'),''),'Meus Agendamentos'),'[<>{}]','','g'),80),
      'rewards_title', left(regexp_replace(coalesce(nullif(trim(tx->>'rewards_title'),''),'Prêmios e Brindes'),'[<>{}]','','g'),80),
      'rewards_subtitle', left(regexp_replace(coalesce(nullif(trim(tx->>'rewards_subtitle'),''),'Seus benefícios conquistados'),'[<>{}]','','g'),120),
      'profile_title', left(regexp_replace(coalesce(nullif(trim(tx->>'profile_title'),''),'Meu Perfil'),'[<>{}]','','g'),80),
      'profile_subtitle', left(regexp_replace(coalesce(nullif(trim(tx->>'profile_subtitle'),''),'Gerencie seus dados e privacidade'),'[<>{}]','','g'),120),
      'menu_dashboard', left(regexp_replace(coalesce(nullif(trim(tx->>'menu_dashboard'),''),'Dashboard'),'[<>{}]','','g'),40),
      'menu_bookings', left(regexp_replace(coalesce(nullif(trim(tx->>'menu_bookings'),''),'Meus Agendamentos'),'[<>{}]','','g'),40),
      'menu_rewards', left(regexp_replace(coalesce(nullif(trim(tx->>'menu_rewards'),''),'Prêmios e Brindes'),'[<>{}]','','g'),40),
      'menu_profile', left(regexp_replace(coalesce(nullif(trim(tx->>'menu_profile'),''),'Meu Perfil'),'[<>{}]','','g'),40),
      'logout_label', left(regexp_replace(coalesce(nullif(trim(tx->>'logout_label'),''),'Encerrar Sessão'),'[<>{}]','','g'),40),
      'new_booking_label', left(regexp_replace(coalesce(nullif(trim(tx->>'new_booking_label'),''),'Novo Agendamento'),'[<>{}]','','g'),40)
    )
   );
   new.theme:=jsonb_set(new.theme,'{client_area}',clean,true);
  end if;
 end if; return new;
end $$;
drop trigger if exists trg_sanitize_company_customization_theme on public.company_customizations;
create trigger trg_sanitize_company_customization_theme before insert or update on public.company_customizations
 for each row execute function public.sanitize_company_customization_theme();
notify pgrst, 'reload schema';
