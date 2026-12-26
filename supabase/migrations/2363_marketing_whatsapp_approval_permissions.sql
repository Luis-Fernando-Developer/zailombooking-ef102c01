-- Campanha WhatsApp com opt-in + aprovação de solicitações por permissão.
alter table public.clients
  add column if not exists marketing_whatsapp_opt_in boolean not null default false,
  add column if not exists marketing_whatsapp_opt_in_at timestamptz;

create table if not exists public.marketing_campaign_whatsapp_sends (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null,
  company_id uuid not null,
  phone text not null,
  status text not null check (status in ('sent','failed')),
  error text,
  created_at timestamptz not null default now(),
  unique (campaign_id, phone)
);
alter table public.marketing_campaign_whatsapp_sends enable row level security;
revoke all on public.marketing_campaign_whatsapp_sends from anon, authenticated;

alter table public.request_approval_rules
  add column if not exists approver_permissions text[] not null default '{}';

update public.request_approval_rules set approver_permissions = case request_type
  when 'schedule_change' then array['hr.manage_attendance']
  when 'absence_request' then array['hr.manage_absences']
  when 'overtime_request' then array['hr.manage_attendance']
  when 'marketing_campaign' then array['marketing.approve']
  else approver_permissions end
where coalesce(array_length(approver_permissions,1),0) = 0;
