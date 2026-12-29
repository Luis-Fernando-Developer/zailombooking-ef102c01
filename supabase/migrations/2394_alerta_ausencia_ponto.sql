-- 2394: alerta de ausência (sem ponto de entrada) + agendamentos em risco.
-- Gestor avisado nos marcos configurados (padrão 0/15/30 min); cliente só
-- no último marco, para agendamento próximo. NADA cancela automaticamente:
-- realocar/remarcar/cancelar continua decisão do gestor (ReallocateDialog).
begin;

alter table public.company_work_journey_settings
  add column if not exists absence_alert_enabled boolean not null default true,
  add column if not exists absence_alert_offsets integer[] not null default array[0,15,30],
  add column if not exists absence_client_notice boolean not null default true;

create table if not exists public.hr_absence_alerts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  employee_id uuid not null references public.employees(id) on delete cascade,
  booking_id uuid references public.bookings(id) on delete cascade,
  work_date date not null,
  offset_minutes integer not null,
  kind text not null check (kind in ('manager','client')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index if not exists uq_absence_manager
  on public.hr_absence_alerts(company_id,employee_id,work_date,offset_minutes)
  where kind='manager';
create unique index if not exists uq_absence_client
  on public.hr_absence_alerts(booking_id)
  where kind='client';
alter table public.hr_absence_alerts enable row level security;
drop policy if exists "absence alerts read" on public.hr_absence_alerts;
create policy "absence alerts read" on public.hr_absence_alerts for select
  to authenticated using (public.user_belongs_to_company(auth.uid(), company_id));
grant select on public.hr_absence_alerts to authenticated;
grant all on public.hr_absence_alerts to service_role;

-- Riscos de hoje (America/Sao_Paulo): fixo escalado (escala aprovada),
-- entrada vencida e nenhum clock_in efetivo.
create or replace function public.hr_absence_risks(p_company uuid default null)
returns table(company_id uuid, company_slug text, employee_id uuid, employee_name text,
  work_date date, shift_start time, minutes_late integer, bookings jsonb)
language sql stable security definer set search_path = public as $$
  with now_sp as (select (now() at time zone 'America/Sao_Paulo') as ts),
  today as (select ts::date as d, ts::time as t from now_sp)
  select s.tenant_id, c.slug, e.id, e.name, se.entry_date, se.start_time,
    floor(extract(epoch from ((select ts from now_sp) - (se.entry_date + se.start_time))) / 60)::int,
    coalesce((select jsonb_agg(jsonb_build_object(
        'id', b.id, 'booking_time', b.booking_time, 'booking_status', b.booking_status,
        'client_name', cl.name, 'service_name', sv.name) order by b.booking_time)
      from public.bookings b
      left join public.clients cl on cl.id = b.client_id
      left join public.services sv on sv.id = b.service_id
      where b.company_id = s.tenant_id and b.employee_id = e.id
        and b.booking_date = se.entry_date
        and lower(coalesce(b.booking_status::text,'')) in ('pending','confirmed')
        and coalesce(b.booking_time::text,'') >= to_char((select t from today),'HH24:MI')
      ), '[]'::jsonb)
  from public.schedule_entries se
  join public.schedules s on s.id = se.schedule_id
  join public.companies c on c.id = s.tenant_id
  join public.employees e on e.id = se.employee_id
  where (p_company is null or s.tenant_id = p_company)
    and se.entry_date = (select d from today)
    and se.entry_type = 'T' and se.start_time is not null
    and s.status in ('approved','partially_approved')
    and e.employee_type = 'fixo' and coalesce(e.is_active,true)
    and (select t from today) >= se.start_time
    and not exists (select 1 from public.hr_time_clock_effective_punches p
      where p.company_id = s.tenant_id and p.employee_id = e.id
        and p.work_date = se.entry_date and p.punch_type = 'clock_in'
        and p.effective_punched_at is not null)
$$;
revoke all on function public.hr_absence_risks(uuid) from public, anon;
grant execute on function public.hr_absence_risks(uuid) to authenticated, service_role;

-- Tick (cron via send-booking-reminders): cria alertas do gestor no sino e
-- devolve os agendamentos cujo cliente deve ser avisado agora.
create or replace function public.hr_absence_alert_tick()
returns table(booking_id uuid, company_id uuid)
language plpgsql security definer set search_path = public as $$
declare r record; off int; max_off int; b jsonb; new_id uuid;
begin
  -- Resolve alertas de quem já bateu o ponto.
  update public.hr_absence_alerts a set resolved_at = now()
   where a.resolved_at is null and exists (
     select 1 from public.hr_time_clock_effective_punches p
      where p.company_id=a.company_id and p.employee_id=a.employee_id
        and p.work_date=a.work_date and p.punch_type='clock_in'
        and p.effective_punched_at is not null);

  for r in
    select risk.*, coalesce(j.absence_alert_enabled,true) as enabled,
      coalesce(j.absence_alert_offsets, array[0,15,30]) as offsets,
      coalesce(j.absence_client_notice,true) as client_notice
    from public.hr_absence_risks(null) risk
    left join public.company_work_journey_settings j on j.company_id = risk.company_id
  loop
    continue when not r.enabled or r.minutes_late > 240;
    select max(x) into max_off from unnest(r.offsets) x;
    foreach off in array r.offsets loop
      continue when r.minutes_late < off;
      insert into public.hr_absence_alerts(company_id,employee_id,work_date,offset_minutes,kind)
      values (r.company_id,r.employee_id,r.work_date,off,'manager')
      on conflict do nothing returning id into new_id;
      if new_id is not null then
        insert into public.company_notifications(company_id,type,title,message,link,metadata)
        values (r.company_id,'hr_absence',
          'Profissional sem ponto de entrada',
          r.employee_name || ' deveria entrar às ' || to_char(r.shift_start,'HH24:MI') ||
          ' e ainda não registrou entrada (' || r.minutes_late || ' min). ' ||
          jsonb_array_length(r.bookings) || ' agendamento(s) de hoje em risco — realoque, remarque ou cancele se necessário. Nada foi cancelado automaticamente.',
          '/' || r.company_slug || '/admin/agendamentos',
          jsonb_build_object('employee_id',r.employee_id,'offset_minutes',off,'work_date',r.work_date));
      end if;
      new_id := null;
    end loop;
    -- Cliente: só no último marco, agendamento nas próximas 2 horas.
    if r.client_notice and max_off is not null and r.minutes_late >= max_off then
      for b in select * from jsonb_array_elements(r.bookings) loop
        continue when (b->>'booking_time')::time >
          ((now() at time zone 'America/Sao_Paulo')::time + interval '2 hours');
        insert into public.hr_absence_alerts(company_id,employee_id,booking_id,work_date,offset_minutes,kind)
        values (r.company_id,r.employee_id,(b->>'id')::uuid,r.work_date,max_off,'client')
        on conflict do nothing returning id into new_id;
        if new_id is not null then
          booking_id := (b->>'id')::uuid; company_id := r.company_id; return next;
        end if;
        new_id := null;
      end loop;
    end if;
  end loop;
end $$;
revoke all on function public.hr_absence_alert_tick() from public, anon, authenticated;
grant execute on function public.hr_absence_alert_tick() to service_role;

-- Salvar configuração (gestor/owner).
create or replace function public.hr_absence_alert_settings_save(
  p_company uuid, p_enabled boolean, p_offsets integer[], p_client_notice boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.user_belongs_to_company(auth.uid(), p_company) then
    raise exception 'Sem acesso a esta empresa.';
  end if;
  insert into public.company_work_journey_settings(company_id,absence_alert_enabled,absence_alert_offsets,absence_client_notice)
  values (p_company,p_enabled,
    (select coalesce(array_agg(distinct x order by x), array[0,15,30])
       from unnest(coalesce(p_offsets,array[0,15,30])) x where x in (0,15,30)),
    p_client_notice)
  on conflict (company_id) do update set
    absence_alert_enabled=excluded.absence_alert_enabled,
    absence_alert_offsets=excluded.absence_alert_offsets,
    absence_client_notice=excluded.absence_client_notice, updated_at=now();
end $$;
revoke all on function public.hr_absence_alert_settings_save(uuid,boolean,integer[],boolean) from public, anon;
grant execute on function public.hr_absence_alert_settings_save(uuid,boolean,integer[],boolean) to authenticated;

notify pgrst, 'reload schema';
commit;
