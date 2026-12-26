-- 2357: e-mail transacional/marketing com cota por plano, provedor proprio
-- (segredo cifrado, nunca exposto), excedente autorizado e campanhas opt-in.
alter table public.plan_limits
 add column if not exists email_transactional_month int not null default 500,
 add column if not exists email_marketing_month int not null default 100,
 add column if not exists email_package_size int not null default 1000,
 add column if not exists email_package_price_cents int not null default 1990,
 add column if not exists email_overage_cents_per_email int not null default 3;
update public.plan_limits set email_transactional_month=500,email_marketing_month=100 where lower(coalesce(plan_name,'')) like '%starter%';
update public.plan_limits set email_transactional_month=2000,email_marketing_month=1000 where lower(coalesce(plan_name,'')) like '%professional%' or lower(coalesce(plan_name,'')) like '%pro%';
update public.plan_limits set email_transactional_month=10000,email_marketing_month=5000 where lower(coalesce(plan_name,'')) like '%enterprise%' or lower(coalesce(plan_name,'')) like '%business%';

create table if not exists public.company_email_settings(
 company_id uuid primary key references public.companies(id) on delete cascade,
 provider_mode text not null default 'platform' check(provider_mode in('platform','own_api','own_smtp')),
 provider_name text, from_name text, from_email text,
 smtp_host text, smtp_port int, smtp_user text, smtp_secure boolean not null default true,
 secret_ciphertext text, secret_hint text,
 overage_authorized boolean not null default false,
 email_credits int not null default 0 check(email_credits>=0),
 verified_at timestamptz, updated_at timestamptz not null default now());
create table if not exists public.email_usage_monthly(
 company_id uuid not null references public.companies(id) on delete cascade,
 month date not null, kind text not null check(kind in('transactional','marketing')),
 sent int not null default 0, overage int not null default 0,
 primary key(company_id,month,kind));
create table if not exists public.email_send_log(
 id uuid primary key default gen_random_uuid(),
 company_id uuid not null references public.companies(id) on delete cascade,
 kind text not null, recipient text not null, subject text,
 status text not null, dedupe_key text unique, provider text,
 overage_cents int not null default 0, error text,
 created_at timestamptz not null default now());
create table if not exists public.email_overage_charges(
 id uuid primary key default gen_random_uuid(),
 company_id uuid not null references public.companies(id) on delete cascade,
 month date not null, emails int not null default 0, amount_cents int not null default 0,
 status text not null default 'pending_wallet' check(status in('pending_wallet','reserved','paid','waived')),
 unique(company_id,month));
create table if not exists public.email_triggers(
 company_id uuid not null references public.companies(id) on delete cascade,
 trigger_key text not null check(trigger_key in('confirmation','reminder','birthday','return','post_service')),
 enabled boolean not null default true, hours_before int not null default 24,
 days_after int not null default 30, subject text, body text,
 primary key(company_id,trigger_key));
create table if not exists public.email_campaigns(
 id uuid primary key default gen_random_uuid(),
 company_id uuid not null references public.companies(id) on delete cascade,
 name text not null, subject text not null, body text not null,
 status text not null default 'draft' check(status in('draft','sending','sent','failed')),
 sent_count int not null default 0, created_at timestamptz not null default now(), sent_at timestamptz);
create table if not exists public.email_optins(
 company_id uuid not null references public.companies(id) on delete cascade,
 email text not null, name text, opted_in boolean not null default true,
 source text, updated_at timestamptz not null default now(),
 primary key(company_id,email));

alter table public.company_email_settings enable row level security;
alter table public.email_usage_monthly enable row level security;
alter table public.email_send_log enable row level security;
alter table public.email_overage_charges enable row level security;
alter table public.email_triggers enable row level security;
alter table public.email_campaigns enable row level security;
alter table public.email_optins enable row level security;
-- segredo nunca vai pra tela: grant por coluna sem secret_ciphertext
revoke all on public.company_email_settings from anon,authenticated;
grant select(company_id,provider_mode,provider_name,from_name,from_email,smtp_host,smtp_port,smtp_user,smtp_secure,secret_hint,overage_authorized,email_credits,verified_at,updated_at)
 on public.company_email_settings to authenticated;
grant select on public.email_usage_monthly,public.email_send_log,public.email_overage_charges,public.email_optins to authenticated;
grant select,insert,update,delete on public.email_triggers,public.email_campaigns to authenticated;
grant all on public.company_email_settings,public.email_usage_monthly,public.email_send_log,
 public.email_overage_charges,public.email_triggers,public.email_campaigns,public.email_optins to service_role;

do $$ declare t text; begin
 foreach t in array array['company_email_settings','email_usage_monthly','email_send_log','email_overage_charges','email_triggers','email_campaigns','email_optins'] loop
  execute format('drop policy if exists %I on public.%I',t||'_company',t);
  execute format('create policy %I on public.%I for all to authenticated using(public.is_company_owner(company_id) or public.user_has_company_permission(company_id,''marketing.view'')) with check(public.is_company_owner(company_id) or public.user_has_company_permission(company_id,''marketing.view''))',t||'_company',t);
 end loop; end $$;

-- reserva atomica de cota: provedor proprio nao consome cota nem taxa.
create or replace function public.reserve_email_send(p_company uuid,p_kind text,p_own_provider boolean)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v_limit int; v_sent int; v_month date:=date_trunc('month',now())::date;
 v_over boolean; v_credits int; v_price int;
begin
 if p_own_provider then return jsonb_build_object('allowed',true,'own_provider',true); end if;
 select case when p_kind='marketing' then pl.email_marketing_month else pl.email_transactional_month end,
        pl.email_overage_cents_per_email into v_limit,v_price
 from public.company_subscriptions cs join public.plan_limits pl on pl.plan_id=cs.plan_id
 where cs.company_id=p_company limit 1;
 if v_limit is null then v_limit:=case when p_kind='marketing' then 100 else 500 end; v_price:=3; end if;
 insert into public.email_usage_monthly(company_id,month,kind) values(p_company,v_month,p_kind)
  on conflict(company_id,month,kind) do nothing;
 select sent into v_sent from public.email_usage_monthly
  where company_id=p_company and month=v_month and kind=p_kind for update;
 select coalesce(overage_authorized,false),coalesce(email_credits,0) into v_over,v_credits
  from public.company_email_settings where company_id=p_company;
 v_over:=coalesce(v_over,false); v_credits:=coalesce(v_credits,0);
 if v_sent < v_limit then
  update public.email_usage_monthly set sent=sent+1 where company_id=p_company and month=v_month and kind=p_kind;
  return jsonb_build_object('allowed',true,'used',v_sent+1,'limit',v_limit,'alert80',(v_sent+1)>=v_limit*0.8);
 end if;
 if v_credits>0 then
  update public.company_email_settings set email_credits=email_credits-1 where company_id=p_company;
  update public.email_usage_monthly set sent=sent+1 where company_id=p_company and month=v_month and kind=p_kind;
  return jsonb_build_object('allowed',true,'used',v_sent+1,'limit',v_limit,'credit',true,'alert80',true);
 end if;
 if v_over then
  update public.email_usage_monthly set sent=sent+1,overage=overage+1 where company_id=p_company and month=v_month and kind=p_kind;
  insert into public.email_overage_charges(company_id,month,emails,amount_cents) values(p_company,v_month,1,v_price)
   on conflict(company_id,month) do update set emails=email_overage_charges.emails+1,
    amount_cents=email_overage_charges.amount_cents+excluded.amount_cents;
  -- reserva na carteira da empresa (obrigacao nao sacavel)
  insert into public.wallet_reserves(wallet_id,company_id,kind,amount,note,active)
   select w.id,p_company,'other',(v_price::numeric/100),'Excedente de e-mail '||to_char(v_month,'MM/YYYY'),true
   from public.wallets w where w.company_id=p_company and w.owner_type='company' limit 1;
  return jsonb_build_object('allowed',true,'used',v_sent+1,'limit',v_limit,'overage_cents',v_price,'alert80',true);
 end if;
 return jsonb_build_object('allowed',false,'used',v_sent,'limit',v_limit,'reason','quota_exceeded');
end $$;
revoke all on function public.reserve_email_send(uuid,text,boolean) from public,anon,authenticated;
grant execute on function public.reserve_email_send(uuid,text,boolean) to service_role;
