-- Campanha WhatsApp: registrar destinatarios pulados (ja enviados) no upsert.
alter table public.marketing_campaign_whatsapp_sends
  drop constraint if exists marketing_campaign_whatsapp_sends_status_check;
alter table public.marketing_campaign_whatsapp_sends
  add constraint marketing_campaign_whatsapp_sends_status_check
  check (status in ('sent', 'failed', 'skipped'));
