-- Remove código livre da landing; leads nativos + IDs validados no servidor.
create table if not exists public.company_leads(
 id uuid primary key default gen_random_uuid(), company_id uuid not null references public.companies(id) on delete cascade,
 name text not null check(char_length(name) between 2 and 120), phone text not null check(char_length(phone) between 8 and 25),
 email text check(email is null or char_length(email)<=160), message text check(message is null or char_length(message)<=1000),
 consent_at timestamptz not null, source text,
 status text not null default 'new' check(status in('new','contacted','qualified','converted','lost')),
 created_at timestamptz not null default now());
create index if not exists company_leads_company_created_idx on public.company_leads(company_id,created_at desc);
alter table public.company_leads enable row level security;
drop policy if exists company_leads_select on public.company_leads;
create policy company_leads_select on public.company_leads for select to authenticated
 using(public.is_company_owner(company_id) or public.user_has_company_permission(company_id,'marketing.view'));
revoke all on public.company_leads from anon,authenticated; grant select on public.company_leads to authenticated;

create or replace function public.submit_company_lead(p_company_id uuid,p_name text,p_phone text,p_email text,p_message text,p_consent boolean,p_honeypot text,p_elapsed_ms int,p_source text)
returns uuid language plpgsql security definer set search_path=public as $$
declare v_id uuid; v_theme jsonb;
begin
 if coalesce(p_honeypot,'')<>'' or coalesce(p_elapsed_ms,0)<2500 then raise exception 'Envio bloqueado. Tente novamente.'; end if;
 if not coalesce(p_consent,false) then raise exception 'Autorize o contato para enviar.'; end if;
 if char_length(trim(coalesce(p_name,'')))<2 or char_length(regexp_replace(coalesce(p_phone,''),'\D','','g'))<8 then raise exception 'Informe nome e telefone válidos.'; end if;
 if p_email is not null and p_email<>'' and p_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'E-mail inválido.'; end if;
 select theme into v_theme from public.company_customizations where company_id=p_company_id;
 if coalesce((v_theme#>>'{extra,lead_form,enabled}')::boolean,false)=false then raise exception 'Formulário indisponível.'; end if;
 if (select count(*) from public.company_leads where company_id=p_company_id and phone=trim(p_phone) and created_at>now()-interval '1 hour')>=3 then raise exception 'Muitos envios. Tente mais tarde.'; end if;
 insert into public.company_leads(company_id,name,phone,email,message,consent_at,source)
 values(p_company_id,left(trim(p_name),120),left(trim(p_phone),25),nullif(left(trim(coalesce(p_email,'')),160),''),nullif(left(trim(coalesce(p_message,'')),1000),''),now(),left(coalesce(p_source,''),200)) returning id into v_id;
 return v_id;
end $$;
revoke all on function public.submit_company_lead(uuid,text,text,text,text,boolean,text,int,text) from public;
grant execute on function public.submit_company_lead(uuid,text,text,text,text,boolean,text,int,text) to anon,authenticated;

create or replace function public.sanitize_company_customization_theme() returns trigger language plpgsql as $$
declare i jsonb;
begin
 if new.theme is not null then
  new.theme := jsonb_set(new.theme,'{extra}',coalesce(new.theme->'extra','{}'::jsonb)-'custom_css',true);
  i:=coalesce(new.theme#>'{extra,integrations}','{}'::jsonb);
  if i ? 'meta_pixel_id' and coalesce(i->>'meta_pixel_id','') !~ '^[0-9]{5,20}$' then i:=i-'meta_pixel_id'; end if;
  if i ? 'ga4_id' and upper(coalesce(i->>'ga4_id','')) !~ '^G-[A-Z0-9]{6,20}$' then i:=i-'ga4_id'; end if;
  if i ? 'gtm_id' and upper(coalesce(i->>'gtm_id','')) !~ '^GTM-[A-Z0-9]{4,20}$' then i:=i-'gtm_id'; end if;
  if i ? 'tiktok_pixel_id' and upper(coalesce(i->>'tiktok_pixel_id','')) !~ '^[A-Z0-9]{10,30}$' then i:=i-'tiktok_pixel_id'; end if;
  new.theme:=jsonb_set(new.theme,'{extra,integrations}',i,true);
 end if; return new;
end $$;
drop trigger if exists trg_sanitize_company_customization_theme on public.company_customizations;
create trigger trg_sanitize_company_customization_theme before insert or update on public.company_customizations
 for each row execute function public.sanitize_company_customization_theme();
update public.company_customizations set theme=jsonb_set(theme,'{extra}',coalesce(theme->'extra','{}'::jsonb)-'custom_css',true)
 where theme#>'{extra,custom_css}' is not null;
