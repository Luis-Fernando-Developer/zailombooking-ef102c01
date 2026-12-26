-- Políticas versionadas, exclusão LGPD auditável e leads só da empresa dona.
create table if not exists public.policy_acceptances(
 id uuid primary key default gen_random_uuid(), company_id uuid references public.companies(id) on delete set null,
 user_id uuid, audience text not null check(audience in('client','company')), email text not null,
 policy_version text not null, policies jsonb not null default '["termos","privacidade","cancelamento"]',
 accepted_at timestamptz not null default now());
create index if not exists policy_acceptances_company_idx on public.policy_acceptances(company_id,accepted_at desc);
alter table public.policy_acceptances enable row level security;
drop policy if exists policy_acceptances_select on public.policy_acceptances;
create policy policy_acceptances_select on public.policy_acceptances for select to authenticated
 using(company_id is not null and (public.is_company_owner(company_id) or public.user_has_company_permission(company_id,'settings.view')));
revoke all on public.policy_acceptances from anon,authenticated; grant select on public.policy_acceptances to authenticated;

create or replace function public.record_policy_acceptance(p_audience text,p_company_id uuid,p_email text,p_version text)
returns uuid language plpgsql security definer set search_path=public as $$
declare v_id uuid;
begin
 if p_audience not in('client','company') or p_version<>'2026-12-26.1' then raise exception 'Aceite as políticas vigentes para continuar.'; end if;
 if coalesce(trim(p_email),'') !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'E-mail inválido para registrar o aceite.'; end if;
 if p_company_id is not null and not exists(select 1 from public.companies where id=p_company_id) then raise exception 'Empresa não encontrada.'; end if;
 insert into public.policy_acceptances(company_id,user_id,audience,email,policy_version)
 values(p_company_id,auth.uid(),p_audience,lower(trim(p_email)),p_version) returning id into v_id; return v_id;
end $$;
revoke all on function public.record_policy_acceptance(text,uuid,text,text) from public;
grant execute on function public.record_policy_acceptance(text,uuid,text,text) to anon,authenticated;

create table if not exists public.data_deletion_requests(
 id uuid primary key default gen_random_uuid(), company_id uuid not null references public.companies(id) on delete cascade,
 client_id uuid references public.clients(id) on delete set null, requester_user_id uuid not null,
 requester_name text, reason text, status text not null default 'pending' check(status in('pending','in_review','completed','rejected')),
 due_at timestamptz not null default (now()+interval '15 days'), processed_by uuid, processed_at timestamptz,
 processing_note text, audit jsonb not null default '[]'::jsonb, created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create unique index if not exists data_deletion_open_uidx on public.data_deletion_requests(client_id) where status in('pending','in_review');
create index if not exists data_deletion_company_idx on public.data_deletion_requests(company_id,status,due_at);
alter table public.data_deletion_requests enable row level security;
drop policy if exists data_deletion_select on public.data_deletion_requests;
create policy data_deletion_select on public.data_deletion_requests for select to authenticated
 using(requester_user_id=auth.uid() or public.is_company_owner(company_id) or public.user_has_company_permission(company_id,'clients.view'));
revoke all on public.data_deletion_requests from anon,authenticated; grant select on public.data_deletion_requests to authenticated;

create or replace function public.request_client_data_deletion(p_client_id uuid,p_reason text default null)
returns public.data_deletion_requests language plpgsql security definer set search_path=public as $$
declare c public.clients%rowtype; r public.data_deletion_requests%rowtype;
begin
 select * into c from public.clients where id=p_client_id and user_id=auth.uid();
 if not found then raise exception 'Perfil de cliente não encontrado para esta conta.'; end if;
 select * into r from public.data_deletion_requests where client_id=p_client_id and status in('pending','in_review');
 if found then return r; end if;
 insert into public.data_deletion_requests(company_id,client_id,requester_user_id,requester_name,reason,audit)
 values(c.company_id,c.id,auth.uid(),c.name,left(nullif(trim(coalesce(p_reason,'')),''),500),
  jsonb_build_array(jsonb_build_object('event','requested','at',now(),'actor',auth.uid()))) returning * into r; return r;
end $$;
revoke all on function public.request_client_data_deletion(uuid,text) from public;
grant execute on function public.request_client_data_deletion(uuid,text) to authenticated;

create or replace function public.process_data_deletion(p_request_id uuid,p_action text,p_note text default null)
returns public.data_deletion_requests language plpgsql security definer set search_path=public as $$
declare r public.data_deletion_requests%rowtype; c public.clients%rowtype; col text; stmt text;
begin
 select * into r from public.data_deletion_requests where id=p_request_id for update;
 if not found then raise exception 'Solicitação não encontrada.'; end if;
 if not (public.is_company_owner(r.company_id) or public.user_has_company_permission(r.company_id,'clients.delete')) then raise exception 'Sem permissão para processar exclusões nesta empresa.'; end if;
 if r.status in('completed','rejected') then return r; end if;
 if p_action='in_review' then
   update public.data_deletion_requests set status='in_review',updated_at=now(),audit=audit||jsonb_build_array(jsonb_build_object('event','in_review','at',now(),'actor',auth.uid(),'note',p_note)) where id=r.id returning * into r; return r;
 elsif p_action='reject' then
   if char_length(trim(coalesce(p_note,'')))<10 then raise exception 'Informe o motivo da recusa (mínimo 10 caracteres).'; end if;
   update public.data_deletion_requests set status='rejected',processed_by=auth.uid(),processed_at=now(),processing_note=p_note,updated_at=now(),audit=audit||jsonb_build_array(jsonb_build_object('event','rejected','at',now(),'actor',auth.uid(),'note',p_note)) where id=r.id returning * into r; return r;
 elsif p_action<>'complete' then raise exception 'Ação inválida.'; end if;
 select * into c from public.clients where id=r.client_id;
 -- Anonimiza identificadores; preserva IDs, valores, datas e histórico financeiro/legal.
 for col in select column_name from information_schema.columns where table_schema='public' and table_name='clients'
   and column_name in('name','email','phone','cpf','avatar_url','birth_date','address','city','state','zip_code','notes','password_hash','user_id') loop
   stmt:=format('update public.clients set %I=%s where id=$1',col,case when col='name' then '''Cliente anonimizado''' else 'null' end);
   execute stmt using r.client_id;
 end loop;
 if exists(select 1 from information_schema.columns where table_schema='public' and table_name='clients' and column_name='is_active') then
   execute 'update public.clients set is_active=false where id=$1' using r.client_id; end if;
 for col in select column_name from information_schema.columns where table_schema='public' and table_name='bookings'
   and column_name in('client_name','client_email','client_phone','customer_name','customer_email','customer_phone','notes') loop
   stmt:=format('update public.bookings set %I=%s where client_id=$1 and company_id=$2',col,case when col like '%name' then '''Cliente anonimizado''' else 'null' end);
   execute stmt using r.client_id,r.company_id;
 end loop;
 if to_regclass('public.company_leads') is not null and c.id is not null then
   delete from public.company_leads where company_id=r.company_id and ((c.email is not null and lower(email)=lower(c.email)) or (c.phone is not null and phone=c.phone));
 end if;
 update public.data_deletion_requests set status='completed',requester_name='Cliente anonimizado',processed_by=auth.uid(),processed_at=now(),
  processing_note=coalesce(nullif(trim(coalesce(p_note,'')),''),'Dados pessoais anonimizados; registros legais/financeiros preservados sem identificação.'),
  updated_at=now(),audit=audit||jsonb_build_array(jsonb_build_object('event','completed','at',now(),'actor',auth.uid(),'note',p_note))
 where id=r.id returning * into r; return r;
end $$;
revoke all on function public.process_data_deletion(uuid,text,text) from public;
grant execute on function public.process_data_deletion(uuid,text,text) to authenticated;

-- Leads: status comercial + acesso somente da empresa dona (Marketing).
alter table public.company_leads add column if not exists status text not null default 'new'
 check(status in('new','contacted','qualified','converted','lost'));
drop policy if exists company_leads_select on public.company_leads;
create policy company_leads_select on public.company_leads for select to authenticated
 using(public.is_company_owner(company_id) or public.user_has_company_permission(company_id,'marketing.view') or public.user_has_company_permission(company_id,'settings.view_landing_page'));
create or replace function public.update_company_lead_status(p_lead_id uuid,p_status text)
returns void language plpgsql security definer set search_path=public as $$
declare v_company uuid;
begin
 select company_id into v_company from public.company_leads where id=p_lead_id;
 if v_company is null then raise exception 'Lead não encontrado.'; end if;
 if p_status not in('new','contacted','qualified','converted','lost') then raise exception 'Status inválido.'; end if;
 if not(public.is_company_owner(v_company) or public.user_has_company_permission(v_company,'marketing.view')) then raise exception 'Sem permissão para alterar leads desta empresa.'; end if;
 update public.company_leads set status=p_status where id=p_lead_id;
end $$;
revoke all on function public.update_company_lead_status(uuid,text) from public;
grant execute on function public.update_company_lead_status(uuid,text) to authenticated;
