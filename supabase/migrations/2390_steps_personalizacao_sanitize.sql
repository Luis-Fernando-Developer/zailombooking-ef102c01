-- Personalização completa dos steps de agendamento (theme.steps):
-- serviços, profissional, calendário, horários, confirmação de dados,
-- modal de pagamento e sucesso. O servidor reconstrói steps só com
-- campos conhecidos e validados (cores, números limitados, tipografia,
-- botões e cards), sem código livre. Mantém a sanitização da 2371
-- (integrações/custom_css/client_area). O trigger do Instagram é outro
-- (trg_zz_sanitize_instagram_feed_theme) e não é tocado.
begin;

create or replace function public.sanitize_step_color(v text, fallback text)
returns text language sql immutable as $$
  select case when coalesce(v,'') ~ '^(#[0-9a-fA-F]{3,8}|rgba?\([0-9.,%\s]+\)|hsla?\([0-9.,%\s]+\)|transparent)$'
              then v else fallback end
$$;

create or replace function public.sanitize_step_num(v text, fallback numeric, lo numeric, hi numeric)
returns numeric language sql immutable as $$
  select least(hi, greatest(lo, case when coalesce(v,'') ~ '^-?[0-9.]+$' then v::numeric else fallback end))
$$;

create or replace function public.sanitize_step_gradient(g jsonb)
returns jsonb language plpgsql immutable as $$
declare colors jsonb;
begin
  if jsonb_typeof(g) <> 'object' then return null; end if;
  select jsonb_agg(c) into colors
    from (select c from jsonb_array_elements_text(coalesce(g->'colors','[]'::jsonb)) c
          where c ~ '^(#[0-9a-fA-F]{3,8}|rgba?\([0-9.,%\s]+\)|hsla?\([0-9.,%\s]+\)|transparent)$' limit 5) s;
  if colors is null or jsonb_array_length(colors) < 2 then return null; end if;
  return jsonb_build_object(
    'type', case when g->>'type' = 'radial' then 'radial' else 'linear' end,
    'angle', public.sanitize_step_num(g->>'angle', 135, 0, 360),
    'colors', colors);
end $$;

create or replace function public.sanitize_step_typo(t jsonb)
returns jsonb language sql immutable as $$
  select case when jsonb_typeof(t) <> 'object' then null else jsonb_build_object(
    'text', left(regexp_replace(coalesce(t->>'text',''), '[<>{}]', '', 'g'), 120),
    'family', coalesce(nullif(left(regexp_replace(coalesce(t->>'family','Inter'),'[^A-Za-z ]','','g'),40),''),'Inter'),
    'size', public.sanitize_step_num(t->>'size', 16, 8, 120),
    'weight', case when t->>'weight' in ('300','400','500','600','700','800','900') then t->>'weight' else '400' end,
    'colorType', case when t->>'colorType' = 'gradient' then 'gradient' else 'solid' end,
    'color', public.sanitize_step_color(t->>'color', '#111827'),
    'gradient', public.sanitize_step_gradient(t->'gradient'),
    'alignment', case when t->>'alignment' in ('left','center','right') then t->>'alignment' else 'left' end,
    'lineHeight', public.sanitize_step_num(t->>'lineHeight', 1.2, 0.8, 3),
    'letterSpacing', public.sanitize_step_num(t->>'letterSpacing', 0, -5, 20)
  ) end
$$;

create or replace function public.sanitize_step_button(b jsonb)
returns jsonb language sql immutable as $$
  select case when jsonb_typeof(b) <> 'object' then null else jsonb_build_object(
    'background_type', case when b->>'background_type' in ('solid','gradient') then b->>'background_type' end,
    'background_color', public.sanitize_step_color(b->>'background_color', null),
    'background_gradient', public.sanitize_step_gradient(b->'background_gradient'),
    'typography', public.sanitize_step_typo(b->'typography'),
    'border_radius', public.sanitize_step_num(b->>'border_radius', 8, 0, 64),
    'padding_v', public.sanitize_step_num(b->>'padding_v', 10, 0, 64),
    'padding_h', public.sanitize_step_num(b->>'padding_h', 24, 0, 96),
    'hover_background_color', public.sanitize_step_color(b->>'hover_background_color', null),
    'hover_text_color', public.sanitize_step_color(b->>'hover_text_color', null)
  ) end
$$;

create or replace function public.sanitize_step_card(k jsonb)
returns jsonb language sql immutable as $$
  select case when jsonb_typeof(k) <> 'object' then null else jsonb_build_object(
    'background_type', case when k->>'background_type' in ('solid','gradient') then k->>'background_type' end,
    'background_color', public.sanitize_step_color(k->>'background_color', null),
    'background_gradient', public.sanitize_step_gradient(k->'background_gradient'),
    'title_typography', public.sanitize_step_typo(k->'title_typography'),
    'description_typography', public.sanitize_step_typo(k->'description_typography'),
    'price_typography', public.sanitize_step_typo(k->'price_typography'),
    'border_radius', public.sanitize_step_num(k->>'border_radius', 12, 0, 64),
    'has_border', coalesce(k->>'has_border','true') <> 'false',
    'border_width', public.sanitize_step_num(k->>'border_width', 1, 0, 12),
    'border_color', public.sanitize_step_color(k->>'border_color', '#e2e8f0'),
    'has_shadow', coalesce(k->>'has_shadow','false') = 'true',
    'shadow_offset_x', public.sanitize_step_num(k->>'shadow_offset_x', 0, -64, 64),
    'shadow_offset_y', public.sanitize_step_num(k->>'shadow_offset_y', 4, -64, 64),
    'shadow_blur', public.sanitize_step_num(k->>'shadow_blur', 12, 0, 128),
    'shadow_spread', public.sanitize_step_num(k->>'shadow_spread', 0, -64, 64),
    'shadow_color', public.sanitize_step_color(k->>'shadow_color', 'rgba(0,0,0,0.15)')
  ) end
$$;

create or replace function public.sanitize_step_config_part1(st jsonb)
returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'container_background_type', case when st->>'container_background_type' in ('solid','gradient') then st->>'container_background_type' end,
    'container_background_color', public.sanitize_step_color(st->>'container_background_color', null),
    'container_background_gradient', public.sanitize_step_gradient(st->'container_background_gradient'),
    'container_border_radius', public.sanitize_step_num(st->>'container_border_radius', 12, 0, 64),
    'container_border_color', public.sanitize_step_color(st->>'container_border_color', null),
    'container_border_width', public.sanitize_step_num(st->>'container_border_width', 1, 0, 12),
    'title_typography', public.sanitize_step_typo(st->'title_typography'),
    'description_typography', public.sanitize_step_typo(st->'description_typography'),
    'section_label_typography', public.sanitize_step_typo(st->'section_label_typography'),
    'item_card', public.sanitize_step_card(st->'item_card'),
    'item_selected_background_color', public.sanitize_step_color(st->>'item_selected_background_color', null),
    'item_selected_border_color', public.sanitize_step_color(st->>'item_selected_border_color', null),
    'item_selected_text_color', public.sanitize_step_color(st->>'item_selected_text_color', null),
    'avatar_background_color', public.sanitize_step_color(st->>'avatar_background_color', null),
    'avatar_icon_color', public.sanitize_step_color(st->>'avatar_icon_color', null),
    'check_color', public.sanitize_step_color(st->>'check_color', null),
    'continue_button', public.sanitize_step_button(st->'continue_button'),
    'back_button', public.sanitize_step_button(st->'back_button'),
    'secondary_button', public.sanitize_step_button(st->'secondary_button'),
    'login_button', public.sanitize_step_button(st->'login_button'),
    'calendar_frame_background_color', public.sanitize_step_color(st->>'calendar_frame_background_color', null),
    'calendar_frame_border_color', public.sanitize_step_color(st->>'calendar_frame_border_color', null),
    'calendar_frame_border_width', public.sanitize_step_num(st->>'calendar_frame_border_width', 2, 0, 12),
    'calendar_frame_border_radius', public.sanitize_step_num(st->>'calendar_frame_border_radius', 12, 0, 64),
    'available_date_color', public.sanitize_step_color(st->>'available_date_color', null)
  )
$$;
create or replace function public.sanitize_step_config_part2(st jsonb)
returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'available_date_text_color', public.sanitize_step_color(st->>'available_date_text_color', null),
    'current_date_color', public.sanitize_step_color(st->>'current_date_color', null),
    'current_date_text_color', public.sanitize_step_color(st->>'current_date_text_color', null),
    'selected_date_color', public.sanitize_step_color(st->>'selected_date_color', null),
    'selected_date_text_color', public.sanitize_step_color(st->>'selected_date_text_color', null),
    'unavailable_date_color', public.sanitize_step_color(st->>'unavailable_date_color', null),
    'unavailable_date_text_color', public.sanitize_step_color(st->>'unavailable_date_text_color', null),
    'calendar_header_color', public.sanitize_step_color(st->>'calendar_header_color', null),
    'weekday_color', public.sanitize_step_color(st->>'weekday_color', null),
    'calendar_nav_button_color', public.sanitize_step_color(st->>'calendar_nav_button_color', null),
    'slot_background_color', public.sanitize_step_color(st->>'slot_background_color', null),
    'slot_text_color', public.sanitize_step_color(st->>'slot_text_color', null),
    'slot_border_color', public.sanitize_step_color(st->>'slot_border_color', null),
    'slot_border_width', public.sanitize_step_num(st->>'slot_border_width', 1, 0, 12),
    'slot_selected_color', public.sanitize_step_color(st->>'slot_selected_color', null),
    'slot_selected_text_color', public.sanitize_step_color(st->>'slot_selected_text_color', null),
    'slot_border_radius', public.sanitize_step_num(st->>'slot_border_radius', 8, 0, 64),
    'slot_typography', public.sanitize_step_typo(st->'slot_typography'),
    'summary_background_color', public.sanitize_step_color(st->>'summary_background_color', null),
    'summary_border_color', public.sanitize_step_color(st->>'summary_border_color', null),
    'summary_border_width', public.sanitize_step_num(st->>'summary_border_width', 0, 0, 12),
    'summary_border_radius', public.sanitize_step_num(st->>'summary_border_radius', 8, 0, 64),
    'summary_label_typography', public.sanitize_step_typo(st->'summary_label_typography'),
    'summary_value_typography', public.sanitize_step_typo(st->'summary_value_typography'),
    'discount_color', public.sanitize_step_color(st->>'discount_color', null)
  )
$$;
create or replace function public.sanitize_step_config_part3(st jsonb)
returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'input_background_color', public.sanitize_step_color(st->>'input_background_color', null),
    'input_text_color', public.sanitize_step_color(st->>'input_text_color', null),
    'input_placeholder_color', public.sanitize_step_color(st->>'input_placeholder_color', null),
    'input_border_color', public.sanitize_step_color(st->>'input_border_color', null),
    'input_border_radius', public.sanitize_step_num(st->>'input_border_radius', 8, 0, 64),
    'input_label_typography', public.sanitize_step_typo(st->'input_label_typography'),
    'hint_color', public.sanitize_step_color(st->>'hint_color', null),
    'coupon_button', public.sanitize_step_button(st->'coupon_button'),
    'modal_background_type', case when st->>'modal_background_type' in ('solid','gradient') then st->>'modal_background_type' end,
    'modal_background_color', public.sanitize_step_color(st->>'modal_background_color', null),
    'modal_background_gradient', public.sanitize_step_gradient(st->'modal_background_gradient'),
    'modal_border_color', public.sanitize_step_color(st->>'modal_border_color', null),
    'modal_border_radius', public.sanitize_step_num(st->>'modal_border_radius', 12, 0, 64),
    'modal_title_typography', public.sanitize_step_typo(st->'modal_title_typography'),
    'modal_text_color', public.sanitize_step_color(st->>'modal_text_color', null),
    'modal_muted_color', public.sanitize_step_color(st->>'modal_muted_color', null),
    'countdown_color', public.sanitize_step_color(st->>'countdown_color', null),
    'method_background_color', public.sanitize_step_color(st->>'method_background_color', null),
    'method_text_color', public.sanitize_step_color(st->>'method_text_color', null),
    'method_border_color', public.sanitize_step_color(st->>'method_border_color', null),
    'method_border_radius', public.sanitize_step_num(st->>'method_border_radius', 8, 0, 64),
    'method_selected_background_color', public.sanitize_step_color(st->>'method_selected_background_color', null),
    'method_selected_border_color', public.sanitize_step_color(st->>'method_selected_border_color', null),
    'method_selected_text_color', public.sanitize_step_color(st->>'method_selected_text_color', null),
    'primary_button', public.sanitize_step_button(st->'primary_button')
  )
$$;
create or replace function public.sanitize_step_config_part4(st jsonb)
returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'pay_later_button', public.sanitize_step_button(st->'pay_later_button'),
    'copy_button', public.sanitize_step_button(st->'copy_button'),
    'qr_frame_background_color', public.sanitize_step_color(st->>'qr_frame_background_color', null),
    'qr_frame_border_color', public.sanitize_step_color(st->>'qr_frame_border_color', null),
    'qr_frame_border_radius', public.sanitize_step_num(st->>'qr_frame_border_radius', 12, 0, 64),
    'payload_background_color', public.sanitize_step_color(st->>'payload_background_color', null),
    'payload_text_color', public.sanitize_step_color(st->>'payload_text_color', null),
    'waiting_color', public.sanitize_step_color(st->>'waiting_color', null),
    'spinner_color', public.sanitize_step_color(st->>'spinner_color', null),
    'success_icon_color', public.sanitize_step_color(st->>'success_icon_color', null),
    'success_icon_background_color', public.sanitize_step_color(st->>'success_icon_background_color', null),
    'success_animation', case when st->>'success_animation' in ('none','pop','pulse','draw') then st->>'success_animation' else 'pop' end,
    'loading_animation', case when st->>'loading_animation' in ('spin','pulse','none') then st->>'loading_animation' else 'spin' end,
    'password_card_background_color', public.sanitize_step_color(st->>'password_card_background_color', null),
    'password_card_border_color', public.sanitize_step_color(st->>'password_card_border_color', null),
    'password_card_border_radius', public.sanitize_step_num(st->>'password_card_border_radius', 8, 0, 64),
    'password_label_color', public.sanitize_step_color(st->>'password_label_color', null),
    'password_text_color', public.sanitize_step_color(st->>'password_text_color', null),
    'password_hint_color', public.sanitize_step_color(st->>'password_hint_color', null),
    'badge_background_color', public.sanitize_step_color(st->>'badge_background_color', null),
    'badge_text_color', public.sanitize_step_color(st->>'badge_text_color', null),
    'pay_now_button', public.sanitize_step_button(st->'pay_now_button'),
    'home_button', public.sanitize_step_button(st->'home_button')
  )
$$;
create or replace function public.sanitize_step_config(st jsonb)
returns jsonb language sql immutable as $$
  select case when jsonb_typeof(st) <> 'object' then '{}'::jsonb else
    public.sanitize_step_config_part1(st) ||
    public.sanitize_step_config_part2(st) ||
    public.sanitize_step_config_part3(st) ||
    public.sanitize_step_config_part4(st)
  end
$$;

create or replace function public.sanitize_steps_theme(steps jsonb)
returns jsonb language sql immutable as $$
  select case when jsonb_typeof(steps) <> 'object' then '{}'::jsonb else jsonb_build_object(
    'services', public.sanitize_step_config(steps->'services'),
    'professional', public.sanitize_step_config(steps->'professional'),
    'calendar', public.sanitize_step_config(steps->'calendar'),
    'slots', public.sanitize_step_config(steps->'slots'),
    'login', public.sanitize_step_config(steps->'login'),
    'payment', public.sanitize_step_config(steps->'payment'),
    'confirmation', public.sanitize_step_config(steps->'confirmation')
  ) end
$$;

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
  if new.theme ? 'steps' then
   new.theme:=jsonb_set(new.theme,'{steps}',public.sanitize_steps_theme(new.theme->'steps'),true);
  end if;
 end if; return new;
end $$;
drop trigger if exists trg_sanitize_company_customization_theme on public.company_customizations;
create trigger trg_sanitize_company_customization_theme before insert or update on public.company_customizations
 for each row execute function public.sanitize_company_customization_theme();
notify pgrst, 'reload schema';

commit;
