-- Aniversariantes: histórico de envios para vários disparos no mês.
-- Antes havia uma linha por campanha+telefone (upsert), então o segundo
-- envio sobrescrevia o primeiro e não existia contador por cliente.
alter table public.marketing_campaign_whatsapp_sends
  add column if not exists client_id uuid,
  add column if not exists audience text;

alter table public.marketing_campaign_whatsapp_sends
  drop constraint if exists marketing_campaign_whatsapp_sends_campaign_id_phone_key;

create index if not exists marketing_campaign_whatsapp_sends_company_client_idx
  on public.marketing_campaign_whatsapp_sends (company_id, client_id, created_at desc);
create index if not exists marketing_campaign_whatsapp_sends_company_audience_idx
  on public.marketing_campaign_whatsapp_sends (company_id, audience, status, created_at desc);

-- Backfill do cliente pelo telefone quando houver correspondência única
-- na mesma empresa (linhas antigas não tinham client_id).
update public.marketing_campaign_whatsapp_sends s
set client_id = c.id
from public.clients c
where s.client_id is null
  and c.company_id = s.company_id
  and regexp_replace(coalesce(c.phone, ''), '\D', '', 'g') = regexp_replace(s.phone, '\D', '', 'g');

alter table public.marketing_campaign_whatsapp_sends enable row level security;
grant select on public.marketing_campaign_whatsapp_sends to authenticated;
drop policy if exists marketing_campaign_whatsapp_sends_select_member
  on public.marketing_campaign_whatsapp_sends;
create policy marketing_campaign_whatsapp_sends_select_member
  on public.marketing_campaign_whatsapp_sends
  for select to authenticated
  using (public.user_is_company_member(company_id));
