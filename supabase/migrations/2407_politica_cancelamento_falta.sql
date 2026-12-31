-- 2407 — Política de cancelamento/falta da empresa + políticas editáveis
-- (privacidade/LGPD e cancelamento) com variáveis dinâmicas, versões e
-- aceites registrados.
--
-- Configuração mora em companies.booking_settings->'cancellation'
-- (enabled, short_window_minutes, free_cancel_minutes, late_fee_percent,
-- no_show_fee_percent, cancellation_template, privacy_template, version).
-- Cada agendamento guarda SNAPSHOT da política vigente na criação +
-- aceite; mudar a configuração depois NÃO muda agendamento já feito.
-- Sem aceite registrado, retenção nunca é aplicada (devolução integral).
--
-- Estorno parcial: refund_status='partially_refunded' (NUNCA 'refunded',
-- que pela 2393 força status='refunded' e zera o valor na carteira).
-- refund_amount = devolvido, retained_amount = retido pela política.
-- refunded_at continua NULL no parcial pelo mesmo motivo (trigger 2393).

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS cancellation_policy_snapshot JSONB,
  ADD COLUMN IF NOT EXISTS policy_accepted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS policy_acceptance_source TEXT,
  ADD COLUMN IF NOT EXISTS cancellation_kind TEXT,
  ADD COLUMN IF NOT EXISTS cancellation_fee_percent NUMERIC(5,2),
  ADD COLUMN IF NOT EXISTS cancellation_retained_amount NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS cancellation_refund_amount NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS cancellation_decision_reason TEXT,
  ADD COLUMN IF NOT EXISTS cancellation_decided_at TIMESTAMPTZ;

ALTER TABLE public.booking_payments
  ADD COLUMN IF NOT EXISTS retained_amount NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS partial_refunded_at TIMESTAMPTZ;

ALTER TABLE public.policy_acceptances
  ADD COLUMN IF NOT EXISTS booking_id UUID REFERENCES public.bookings(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS context TEXT,
  ADD COLUMN IF NOT EXISTS company_policy_version TEXT,
  ADD COLUMN IF NOT EXISTS content_hash TEXT,
  ADD COLUMN IF NOT EXISTS source TEXT;
CREATE INDEX IF NOT EXISTS policy_acceptances_booking_idx
  ON public.policy_acceptances(booking_id) WHERE booking_id IS NOT NULL;

-- Versões das políticas da empresa (histórico do que valia em cada época).
CREATE TABLE IF NOT EXISTS public.company_policy_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  cancellation_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  cancellation_text TEXT,
  privacy_text TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, version, cancellation_text, privacy_text)
);
ALTER TABLE public.company_policy_versions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS company_policy_versions_select ON public.company_policy_versions;
CREATE POLICY company_policy_versions_select ON public.company_policy_versions
  FOR SELECT TO authenticated
  USING (public.is_company_owner(company_id)
         OR public.user_has_company_permission(company_id, 'settings.view'));
REVOKE ALL ON public.company_policy_versions FROM anon, authenticated;
GRANT SELECT ON public.company_policy_versions TO authenticated;

-- Render das variáveis dinâmicas (mesma regra da tela/servidor).
CREATE OR REPLACE FUNCTION public.render_company_policy(p_company_id UUID, p_kind TEXT)
RETURNS TEXT LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_name TEXT; v_email TEXT; v_cfg JSONB; v_template TEXT; v_out TEXT;
  v_free INT; v_short INT;
BEGIN
  SELECT name, owner_email, coalesce(booking_settings->'cancellation', '{}'::jsonb)
    INTO v_name, v_email, v_cfg FROM public.companies WHERE id = p_company_id;
  IF v_name IS NULL THEN RETURN NULL; END IF;
  v_free := coalesce((v_cfg->>'free_cancel_minutes')::int, 120);
  v_short := coalesce((v_cfg->>'short_window_minutes')::int, 60);
  IF p_kind = 'privacidade' THEN
    v_template := nullif(trim(coalesce(v_cfg->>'privacy_template','')), '');
    IF v_template IS NULL THEN
      v_template := 'Política de Privacidade e LGPD — {{empresa}}' || chr(10) || chr(10)
        || 'A {{empresa}} trata os dados necessários para cadastro, agendamento, pagamento, comunicação e segurança do atendimento. Campanhas só são enviadas com a sua autorização. Você pode solicitar acesso, correção, revogação de consentimento e exclusão/anonimização dos seus dados pelo canal de atendimento da {{empresa}}; registros exigidos por lei ou obrigação fiscal/financeira podem ser mantidos pelo prazo legal, sem uso para marketing.';
    END IF;
  ELSE
    v_template := nullif(trim(coalesce(v_cfg->>'cancellation_template','')), '');
    IF v_template IS NULL THEN
      v_template := 'Prezado cliente, você pode escolher horários livres para agendar e cancelar serviços na {{empresa}}: cancele com pelo menos {{prazo_cancelamento_gratis}} de antecedência para devolução integral; agendando faltando até {{janela_curta}} para o procedimento, cancele sem taxa até o horário; cancelamento em cima da hora retém {{taxa_cancelamento_tardio}} do valor pago; falta retém {{taxa_falta}}; se a {{empresa}} cancelar ou não puder realizar, a devolução é integral.';
    END IF;
  END IF;
  v_out := replace(v_template, '{{empresa}}', v_name);
  v_out := replace(v_out, '{{email_empresa}}', coalesce(v_email,''));
  v_out := replace(v_out, '{{prazo_cancelamento_gratis}}',
    CASE WHEN v_free < 60 THEN v_free || ' minutos'
         WHEN v_free % 1440 = 0 THEN (v_free/1440) || ' dia(s)'
         WHEN v_free % 60 = 0 THEN (v_free/60) || ' hora(s)'
         ELSE (v_free/60) || 'h' || lpad((v_free%60)::text,2,'0') END);
  v_out := replace(v_out, '{{janela_curta}}',
    CASE WHEN v_short < 60 THEN v_short || ' minutos'
         WHEN v_short % 60 = 0 THEN (v_short/60) || ' hora(s)'
         ELSE (v_short/60) || 'h' || lpad((v_short%60)::text,2,'0') END);
  v_out := replace(v_out, '{{taxa_cancelamento_tardio}}',
    coalesce(v_cfg->>'late_fee_percent','50') || '%');
  v_out := replace(v_out, '{{taxa_falta}}',
    coalesce(v_cfg->>'no_show_fee_percent','100') || '%');
  RETURN v_out;
END $$;
REVOKE ALL ON FUNCTION public.render_company_policy(UUID, TEXT) FROM public;
GRANT EXECUTE ON FUNCTION public.render_company_policy(UUID, TEXT) TO anon, authenticated, service_role;

-- Políticas públicas da empresa (página/modal do cliente, sem login).
CREATE OR REPLACE FUNCTION public.get_company_policies(p_slug TEXT)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id UUID; v_name TEXT; v_cfg JSONB;
BEGIN
  SELECT id, name, coalesce(booking_settings->'cancellation','{}'::jsonb)
    INTO v_id, v_name, v_cfg FROM public.companies WHERE slug = p_slug;
  IF v_id IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object(
    'company_id', v_id, 'company_name', v_name,
    'version', coalesce(v_cfg->>'version','1'),
    'enabled', coalesce((v_cfg->>'enabled')::boolean, true),
    'config', v_cfg - 'cancellation_template' - 'privacy_template',
    'cancellation_text', public.render_company_policy(v_id,'cancelamento'),
    'privacy_text', public.render_company_policy(v_id,'privacidade'));
END $$;
REVOKE ALL ON FUNCTION public.get_company_policies(TEXT) FROM public;
GRANT EXECUTE ON FUNCTION public.get_company_policies(TEXT) TO anon, authenticated, service_role;

-- Snapshot da política no nascimento do agendamento (landing/API/manual/
-- direto): congela a regra que o cliente aceitou. Aceite NÃO nasce aqui —
-- quem cria registra via record_booking_policy_acceptance; sem aceite,
-- sem retenção.
CREATE OR REPLACE FUNCTION public.snapshot_cancellation_policy()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_cfg JSONB;
BEGIN
  IF NEW.cancellation_policy_snapshot IS NULL AND NEW.company_id IS NOT NULL THEN
    SELECT coalesce(booking_settings->'cancellation','{}'::jsonb) INTO v_cfg
      FROM public.companies WHERE id = NEW.company_id;
    NEW.cancellation_policy_snapshot := jsonb_build_object(
      'enabled', coalesce((v_cfg->>'enabled')::boolean, true),
      'short_window_minutes', coalesce((v_cfg->>'short_window_minutes')::int, 60),
      'free_cancel_minutes', coalesce((v_cfg->>'free_cancel_minutes')::int, 120),
      'late_fee_percent', coalesce((v_cfg->>'late_fee_percent')::numeric, 50),
      'no_show_fee_percent', coalesce((v_cfg->>'no_show_fee_percent')::numeric, 100),
      'version', coalesce(v_cfg->>'version','1'),
      'cancellation_text', public.render_company_policy(NEW.company_id,'cancelamento'),
      'privacy_text', public.render_company_policy(NEW.company_id,'privacidade'));
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_snapshot_cancellation_policy ON public.bookings;
CREATE TRIGGER trg_snapshot_cancellation_policy
  BEFORE INSERT ON public.bookings
  FOR EACH ROW EXECUTE FUNCTION public.snapshot_cancellation_policy();

-- Registra aceite no agendamento (landing/manual/API) + linha auditável em
-- policy_acceptances com versão e hash do texto aceito.
CREATE OR REPLACE FUNCTION public.record_booking_policy_acceptance(
  p_booking_id UUID, p_source TEXT DEFAULT 'landing', p_email TEXT DEFAULT NULL)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b public.bookings%ROWTYPE; v_id UUID; v_email TEXT;
BEGIN
  SELECT * INTO b FROM public.bookings WHERE id = p_booking_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agendamento não encontrado.'; END IF;
  IF b.policy_accepted_at IS NOT NULL THEN
    SELECT id INTO v_id FROM public.policy_acceptances
     WHERE booking_id = p_booking_id ORDER BY accepted_at DESC LIMIT 1;
    RETURN v_id;
  END IF;
  UPDATE public.bookings
     SET policy_accepted_at = now(),
         policy_acceptance_source = left(coalesce(p_source,'landing'), 40)
   WHERE id = p_booking_id;
  v_email := coalesce(nullif(trim(p_email),''),
    (SELECT email FROM public.clients WHERE id = b.client_id), 'sem-email@local');
  INSERT INTO public.policy_acceptances
    (company_id, user_id, audience, email, policy_version, policies,
     booking_id, context, company_policy_version, content_hash, source)
  VALUES (b.company_id, auth.uid(), 'client', lower(v_email), '2026-12-26.1',
     '["privacidade","cancelamento"]'::jsonb, p_booking_id, 'booking',
     coalesce(b.cancellation_policy_snapshot->>'version','1'),
     md5(coalesce(b.cancellation_policy_snapshot->>'cancellation_text','')
         || '|' || coalesce(b.cancellation_policy_snapshot->>'privacy_text','')),
     left(coalesce(p_source,'landing'), 40))
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.record_booking_policy_acceptance(UUID, TEXT, TEXT) FROM public;
GRANT EXECUTE ON FUNCTION public.record_booking_policy_acceptance(UUID, TEXT, TEXT)
  TO anon, authenticated, service_role;

-- Aceite no cadastro do cliente também grava versão/hash da empresa.
CREATE OR REPLACE FUNCTION public.record_company_policy_acceptance(
  p_company_id UUID, p_email TEXT, p_context TEXT DEFAULT 'signup',
  p_source TEXT DEFAULT 'landing')
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id UUID; v_cfg JSONB;
BEGIN
  SELECT coalesce(booking_settings->'cancellation','{}'::jsonb) INTO v_cfg
    FROM public.companies WHERE id = p_company_id;
  IF v_cfg IS NULL THEN RAISE EXCEPTION 'Empresa não encontrada.'; END IF;
  INSERT INTO public.policy_acceptances
    (company_id, user_id, audience, email, policy_version, policies,
     context, company_policy_version, content_hash, source)
  VALUES (p_company_id, auth.uid(), 'client', lower(trim(p_email)), '2026-12-26.1',
     '["termos","privacidade","cancelamento"]'::jsonb,
     left(coalesce(p_context,'signup'),40), coalesce(v_cfg->>'version','1'),
     md5(coalesce(public.render_company_policy(p_company_id,'cancelamento'),'')
         || '|' || coalesce(public.render_company_policy(p_company_id,'privacidade'),'')),
     left(coalesce(p_source,'landing'),40))
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.record_company_policy_acceptance(UUID, TEXT, TEXT, TEXT) FROM public;
GRANT EXECUTE ON FUNCTION public.record_company_policy_acceptance(UUID, TEXT, TEXT, TEXT)
  TO anon, authenticated, service_role;

-- Histórico de versões: toda mudança de política/config grava a versão.
CREATE OR REPLACE FUNCTION public.record_company_policy_version()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_old JSONB; v_new JSONB;
BEGIN
  v_old := coalesce(OLD.booking_settings->'cancellation','{}'::jsonb);
  v_new := coalesce(NEW.booking_settings->'cancellation','{}'::jsonb);
  IF v_old IS DISTINCT FROM v_new THEN
    INSERT INTO public.company_policy_versions
      (company_id, version, cancellation_config, cancellation_text, privacy_text)
    VALUES (NEW.id, coalesce(v_new->>'version','1'), v_new,
      public.render_company_policy(NEW.id,'cancelamento'),
      public.render_company_policy(NEW.id,'privacidade'))
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_record_company_policy_version ON public.companies;
CREATE TRIGGER trg_record_company_policy_version
  AFTER UPDATE OF booking_settings ON public.companies
  FOR EACH ROW EXECUTE FUNCTION public.record_company_policy_version();

-- Carteira: estorno parcial sai do disponível (ajuste negativo idempotente;
-- refresh_wallet_ledger só apaga source_type='booking_payment').
CREATE OR REPLACE FUNCTION public.partial_refund_wallet_adjustment()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_wallet UUID;
BEGIN
  IF lower(coalesce(NEW.refund_status,'')) = 'partially_refunded'
     AND coalesce(NEW.refund_amount,0) > 0
     AND NEW.company_id IS NOT NULL
     AND coalesce(NEW.provider,'') <> 'local' THEN
    SELECT id INTO v_wallet FROM public.wallets
     WHERE company_id = NEW.company_id AND owner_type = 'company' AND employee_id IS NULL;
    IF v_wallet IS NOT NULL THEN
      DELETE FROM public.wallet_ledger_entries
       WHERE company_id = NEW.company_id
         AND source_type = 'booking_payment_partial_refund'
         AND source_id = NEW.id;
      INSERT INTO public.wallet_ledger_entries
        (wallet_id, company_id, entry_date, direction, category, amount,
         source_type, source_id, booking_id, description, occurred_at)
      VALUES (v_wallet, NEW.company_id, CURRENT_DATE, 'out', 'available',
        NEW.refund_amount, 'booking_payment_partial_refund', NEW.id, NEW.booking_id,
        'Estorno parcial (política de cancelamento/falta)', now());
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_partial_refund_wallet ON public.booking_payments;
CREATE TRIGGER trg_partial_refund_wallet
  AFTER UPDATE OF refund_status, refund_amount ON public.booking_payments
  FOR EACH ROW EXECUTE FUNCTION public.partial_refund_wallet_adjustment();

NOTIFY pgrst, 'reload schema';
