-- 2322: aviso WhatsApp por profissional (autonomo/fixo) -- substitui a 2321.
-- A 2321 falhou no vivo citando uma tabela inexistente e nada foi aplicado;
-- a tabela real do profissional e public.employees, usada em todo este
-- arquivo e no codigo da frente (front e Edge Functions). Nenhum nome de
-- tabela inexistente aparece aqui. Um remetente so (numero da empresa);
-- destino e o WhatsApp pessoal do profissional do agendamento.
BEGIN;

-- Pre-checagem: so objetos reais do vivo; aborta claro se faltar algo.
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(name, ', ') INTO v_missing
  FROM unnest(ARRAY[
    'public.employees', 'public.companies', 'public.bookings',
    'public.whatsapp_templates'
  ]) AS name
  WHERE to_regclass(name) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '2322 abortada, objetos reais ausentes no vivo: %', v_missing;
  END IF;
END $$;


ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS whatsapp_notice_phone text,
  ADD COLUMN IF NOT EXISTS whatsapp_notice_opt_in_at timestamptz,
  ADD COLUMN IF NOT EXISTS whatsapp_notice_prefs jsonb NOT NULL
    DEFAULT '{"created":true,"cancelled":true,"rescheduled":true,"client_arrived":true,"reminder":true}'::jsonb;

CREATE TABLE IF NOT EXISTS public.employee_whatsapp_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  booking_id uuid REFERENCES public.bookings(id) ON DELETE SET NULL,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  event_key text NOT NULL,
  dedupe_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending',
  via text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_employee_whatsapp_notices_booking
  ON public.employee_whatsapp_notices(booking_id, created_at DESC);
ALTER TABLE public.employee_whatsapp_notices ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS employee_whatsapp_notices_select ON public.employee_whatsapp_notices;
CREATE POLICY employee_whatsapp_notices_select
  ON public.employee_whatsapp_notices FOR SELECT TO authenticated
  USING (public.user_has_company_permission(company_id, 'bookings.view'));
GRANT SELECT ON public.employee_whatsapp_notices TO authenticated;

-- Templates do profissional: libera event_keys novos e semeia padrao
-- em portugues para todas as empresas (editaveis depois).
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.whatsapp_templates'::regclass
      AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%event_key%'
  LOOP
    EXECUTE format('ALTER TABLE public.whatsapp_templates DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

INSERT INTO public.whatsapp_templates (company_id, event_key, enabled, template)
SELECT co.id, t.event_key, true, t.template
FROM public.companies co
CROSS JOIN (VALUES
  ('employee_booking_created',
   E'📅 Novo agendamento para você, {{employee_name}}!\n\n👤 Cliente: {{client_name}}\n📋 Serviço: {{service_name}}\n📅 Data: {{date}}\n⏰ Horário: {{time}}\n\nSua agenda: {{agenda_url}}'),
  ('employee_booking_cancelled',
   E'❌ Agendamento cancelado, {{employee_name}}.\n\n👤 Cliente: {{client_name}}\n📋 Serviço: {{service_name}}\n📅 Data: {{date}}\n⏰ Horário: {{time}}\n\nSua agenda: {{agenda_url}}'),
  ('employee_booking_rescheduled',
   E'🔄 Agendamento alterado, {{employee_name}}.\n\n👤 Cliente: {{client_name}}\n📋 Serviço: {{service_name}}\n📅 Data: {{date}}\n⏰ Horário: {{time}}\n\nSua agenda: {{agenda_url}}'),
  ('employee_client_arrived',
   E'🙋 {{client_name}} chegou, {{employee_name}}!\n\n📋 Serviço: {{service_name}}\n⏰ Horário: {{time}}\n\nSua agenda: {{agenda_url}}'),
  ('employee_booking_reminder',
   E'⏰ Lembrete, {{employee_name}}: {{client_name}} — {{service_name}} em {{date}} às {{time}}.\n\nSua agenda: {{agenda_url}}')
) AS t(event_key, template)
ON CONFLICT (company_id, event_key) DO NOTHING;

COMMIT;
NOTIFY pgrst, 'reload schema';
