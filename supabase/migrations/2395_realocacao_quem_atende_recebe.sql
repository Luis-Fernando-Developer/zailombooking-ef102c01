-- 2395: realocação "quem atende recebe" — caminho único no servidor
-- (Edge Function booking-reallocate, verify_jwt=true).
--
-- 1) Comissão de fixo já segue quem atende pelo trigger
--    trg_hr_sync_service_commission (2293/2294: AFTER UPDATE OF
--    employee_id/booking_date -> hr_apply_service_commission lê o
--    employee atual, reverte se não-fixo/não-confirmado). Aqui só
--    garantimos que o trigger existe; se a função sumiu, parar.
-- 2) booking_reallocation_requests: trava de concorrência + auditoria +
--    idempotência da operação (operation_id do cliente vira a
--    idempotency_key do POST /v1/charges/{id}/reallocate-split no Pay).
-- 3) autonomous_payouts.mode ganha 'local': pago no local com novo
--    autônomo gera repasse pendente (obrigação da empresa), sem fingir
--    divisão do Pay. Online continua 'zailom_pay'.
-- 4) Guard: trocar bookings.employee_id direto pelo navegador
--    (authenticated/anon) é recusado — a divisão do Pay ficaria com o
--    profissional antigo. Só service_role (Edge Function) e funções
--    SECURITY DEFINER do banco (current_user dono) trocam quem atende.
begin;

do $$
begin
  if to_regprocedure('public.hr_sync_service_commission()') is null
     or to_regprocedure('public.hr_apply_service_commission(uuid)') is null then
    raise exception '2395: funcoes de comissao ausentes (hr_sync/hr_apply_service_commission), parar';
  end if;
end $$;

drop trigger if exists trg_hr_sync_service_commission on public.bookings;
create trigger trg_hr_sync_service_commission
  after insert or update of booking_status, employee_id, price, booking_date
  on public.bookings
  for each row execute function public.hr_sync_service_commission();

create table if not exists public.booking_reallocation_requests (
  id uuid primary key default gen_random_uuid(),
  operation_id text not null unique,
  booking_id uuid not null references public.bookings(id) on delete cascade,
  company_id uuid not null references public.companies(id) on delete cascade,
  from_employee_id uuid references public.employees(id) on delete set null,
  to_employee_id uuid references public.employees(id) on delete set null,
  payment_id uuid references public.booking_payments(id) on delete set null,
  status text not null default 'processing'
    check (status in ('processing', 'done', 'failed')),
  split jsonb,
  error text,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- Uma realocação por vez por agendamento (a Edge Function marca
-- 'failed' a abandonada há mais de 5 min antes de tentar de novo).
create unique index if not exists uq_reallocation_processing_booking
  on public.booking_reallocation_requests (booking_id)
  where status = 'processing';
create index if not exists idx_reallocation_booking
  on public.booking_reallocation_requests (booking_id, created_at desc);
alter table public.booking_reallocation_requests enable row level security;
-- Sem policies: só service_role (Edge Function) lê/escreve.

do $$
declare
  v_constraint text;
begin
  select conname into v_constraint
    from pg_constraint
   where conrelid = 'public.autonomous_payouts'::regclass
     and contype = 'c'
     and pg_get_constraintdef(oid) ilike '%mode%'
     and pg_get_constraintdef(oid) not ilike '%status%';
  if v_constraint is not null then
    execute format('alter table public.autonomous_payouts drop constraint %I', v_constraint);
  end if;
end $$;
alter table public.autonomous_payouts
  add constraint autonomous_payouts_mode_check
  check (mode in ('zailom_pay', 'local'));

create or replace function public.guard_booking_employee_reallocation()
-- SEM security definer de propósito: current_user precisa ser o papel
-- de quem chamou (authenticated/anon direto, service_role na Edge
-- Function, dono do banco dentro de RPC security definer).
returns trigger language plpgsql set search_path = public as $$
begin
  if new.employee_id is distinct from old.employee_id
     and current_user in ('authenticated', 'anon') then
    raise exception 'Trocar o profissional do agendamento so pela realocacao do sistema (a divisao do pagamento precisa acompanhar quem atende).';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_guard_booking_employee_reallocation on public.bookings;
create trigger trg_guard_booking_employee_reallocation
  before update of employee_id on public.bookings
  for each row execute function public.guard_booking_employee_reallocation();

commit;
