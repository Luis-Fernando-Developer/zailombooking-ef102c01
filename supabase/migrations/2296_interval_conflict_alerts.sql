-- =====================================================================
-- 2296: alerta de conflito intervalo x atendimento.
-- Desenho aprovado por Luis em 2026-12-17: se o procedimento invade
-- o intervalo programado (ex.: cliente 10:30 deveria terminar 10:55,
-- termina 11:15; intervalo de 1h até 12:15; próximo cliente 12:00),
-- o intervalo NÃO encolhe: ele desliza inteiro e o próximo cliente
-- ganha nova previsão (12:15), com aviso e opções (esperar,
-- remarcar ou passar para outro funcionário livre).
-- Rodar DEPOIS da 2295. Idempotente: IF NOT EXISTS e
-- DROP POLICY IF EXISTS antes de recriar. Sem NULLS NOT DISTINCT
-- nem security_invoker (o SQL Editor do Supabase rejeita ambos).
--
--   company_interval_conflict_settings - liga/desliga, canais e a
--     mensagem configurável da empresa (campos {nome}, {hora},
--     {nova_hora}, {funcionario}, {empresa} preenchidos pelo
--     sistema na hora do aviso).
--   booking_interval_alerts - 1 linha por booking afetado + tipo
--     (UNIQUE), com a foto do conflito, o registro do aviso enviado
--     (quando/canal/status, para não repetir a cada abertura de
--     tela) e a decisão registrada (esperar/remarcar/outro
--     funcionário, quem e quando). Sem canal, a recepcionista avisa
--     pessoalmente e registra a decisão na tela.
--
-- A detecção em si é regra pura no front (src/lib/intervalConflict.ts)
-- cruzando bookings do dia com schedule_entries.break_start/break_end
-- da escala aprovada (2292 materializa as entries). Esta migration
-- só guarda configuração, aviso e decisão; não altera booking,
-- escala nem intervalo de ninguém.
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.company_interval_conflict_settings (
  company_id UUID PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT true,
  notify_whatsapp BOOLEAN NOT NULL DEFAULT true,
  notify_email BOOLEAN NOT NULL DEFAULT true,
  message_template TEXT NOT NULL DEFAULT
    'Olá, {nome}! Aqui é da {empresa}. O atendimento anterior do(a) {funcionario} atrasou um pouco e ele(a) ainda estará em intervalo no seu horário das {hora}. A nova previsão para o seu atendimento é {nova_hora}. Você pode esperar até esse horário, remarcar ou passar para outro profissional livre — é só responder esta mensagem ou falar com a recepção. Desculpe o transtorno!',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID
);

COMMENT ON TABLE public.company_interval_conflict_settings IS
  'Configuração do alerta de conflito intervalo x atendimento (2296): liga/desliga, canais de aviso e mensagem ao cliente com campos {nome} {hora} {nova_hora} {funcionario} {empresa}. Sem linha = padrão ligado, WhatsApp+e-mail, mensagem padrão.';
COMMENT ON COLUMN public.company_interval_conflict_settings.message_template IS
  'Mensagem enviada ao cliente afetado. Campos preenchidos pelo sistema: {nome}, {hora}, {nova_hora}, {funcionario}, {empresa} (também aceita {{nome}} etc.).';

CREATE TABLE IF NOT EXISTS public.booking_interval_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  -- Booking do cliente AFETADO (o que espera). Um alerta por booking
  -- e tipo: abrir a tela de novo não duplica nem reenvia o aviso.
  booking_id UUID NOT NULL REFERENCES public.bookings(id) ON DELETE CASCADE,
  alert_type TEXT NOT NULL DEFAULT 'interval_conflict'
    CHECK (alert_type IN ('interval_conflict')),
  employee_id UUID REFERENCES public.employees(id) ON DELETE SET NULL,
  -- Booking que invadiu o intervalo (o que atrasou).
  causing_booking_id UUID REFERENCES public.bookings(id) ON DELETE SET NULL,
  break_date DATE NOT NULL,
  scheduled_break_start TIME NOT NULL,
  scheduled_break_end TIME NOT NULL,
  pushed_break_start TIME NOT NULL,
  pushed_return TIME NOT NULL,
  original_start TIME NOT NULL,
  forecast_start TIME NOT NULL,
  delay_minutes INTEGER NOT NULL DEFAULT 0 CHECK (delay_minutes >= 0),
  -- Aviso ao cliente. notify_status 'sending' é a trava de envio:
  -- quem conseguir virar pending->sending é quem envia (duas telas
  -- abertas ao mesmo tempo não mandam duas mensagens).
  notify_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (notify_status IN ('pending', 'sending', 'sent', 'failed', 'no_channel', 'skipped')),
  notify_channel TEXT
    CHECK (notify_channel IS NULL
           OR notify_channel IN ('whatsapp', 'email', 'whatsapp+email', 'in_person')),
  notified_at TIMESTAMPTZ,
  notify_error TEXT,
  message_sent TEXT,
  -- Decisão do cliente/empresa, registrada pela recepcionista
  -- quando não há canal (ou quando o cliente responde na recepção).
  decision TEXT
    CHECK (decision IS NULL
           OR decision IN ('waiting', 'rescheduled', 'reassigned')),
  decision_by UUID,
  decision_at TIMESTAMPTZ,
  decision_notes TEXT,
  new_booking_date DATE,
  new_start_time TIME,
  new_employee_id UUID REFERENCES public.employees(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (booking_id, alert_type)
);
CREATE INDEX IF NOT EXISTS idx_interval_alerts_company_date
  ON public.booking_interval_alerts(company_id, break_date);
CREATE INDEX IF NOT EXISTS idx_interval_alerts_employee_date
  ON public.booking_interval_alerts(employee_id, break_date);

COMMENT ON TABLE public.booking_interval_alerts IS
  'Alertas de conflito intervalo x atendimento (2296): foto do conflito, aviso enviado (quando/canal, UNIQUE por booking+tipo para não repetir) e decisão registrada (waiting/rescheduled/reassigned, quem/quando).';

DROP TRIGGER IF EXISTS trg_interval_conflict_settings_updated_at
  ON public.company_interval_conflict_settings;
CREATE TRIGGER trg_interval_conflict_settings_updated_at
  BEFORE UPDATE ON public.company_interval_conflict_settings
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

DROP TRIGGER IF EXISTS trg_booking_interval_alerts_updated_at
  ON public.booking_interval_alerts;
CREATE TRIGGER trg_booking_interval_alerts_updated_at
  BEFORE UPDATE ON public.booking_interval_alerts
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- RLS no padrão da casa (2292): leitura para quem pertence à
-- empresa; configuração só gestor (hr.manage_attendance, que já
-- inclui dono/admin); alerta é operacional — a recepcionista
-- registra aviso pessoal e decisão, então escrita para quem
-- pertence à empresa, igual às entries da escala (2017).
ALTER TABLE public.company_interval_conflict_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.booking_interval_alerts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS interval_conflict_settings_access
  ON public.company_interval_conflict_settings;
CREATE POLICY interval_conflict_settings_access
  ON public.company_interval_conflict_settings
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));
DROP POLICY IF EXISTS interval_conflict_settings_manage
  ON public.company_interval_conflict_settings;
CREATE POLICY interval_conflict_settings_manage
  ON public.company_interval_conflict_settings
  FOR ALL TO authenticated
  USING (public.user_has_company_permission(company_id, 'hr.manage_attendance'))
  WITH CHECK (public.user_has_company_permission(company_id, 'hr.manage_attendance'));

DROP POLICY IF EXISTS booking_interval_alerts_access
  ON public.booking_interval_alerts;
CREATE POLICY booking_interval_alerts_access
  ON public.booking_interval_alerts
  FOR ALL TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id))
  WITH CHECK (public.user_belongs_to_company(auth.uid(), company_id));

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.company_interval_conflict_settings,
     public.booking_interval_alerts
  TO authenticated;
GRANT ALL
  ON public.company_interval_conflict_settings,
     public.booking_interval_alerts
  TO service_role;

NOTIFY pgrst, 'reload schema';
