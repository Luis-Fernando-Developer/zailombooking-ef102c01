-- 2350: dados do recebedor travados apos envio + KYC real.
-- Pedido de Luis (26/12/2026): depois que o cadastro e enviado ao
-- Zailom Pay (pendente/em analise/aprovado), nome/documento/e-mail/
-- telefone/chave PIX nao mudam pela tela nem direto no banco: so pelo
-- suporte (service_role). Antes de enviar (e se recusado), editavel.
-- Novas colunas: zailom_pay_kyc_simulated (aprovacao simulada/manual
-- nunca vale como aprovada) e zailom_pay_environment (sandbox x
-- production: aprovacao de um ambiente nao libera o outro).
-- Idempotente; objetos reais: company_payment_settings,
-- company_partners, employee_payment_settings.
BEGIN;

ALTER TABLE public.company_payment_settings
  ADD COLUMN IF NOT EXISTS zailom_pay_kyc_simulated BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS zailom_pay_environment TEXT;
ALTER TABLE public.company_partners
  ADD COLUMN IF NOT EXISTS zailom_pay_kyc_simulated BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS zailom_pay_environment TEXT;
ALTER TABLE public.employee_payment_settings
  ADD COLUMN IF NOT EXISTS zailom_pay_kyc_simulated BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS zailom_pay_environment TEXT;

-- 2) Socio -----------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_partner_recipient_link()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_claim text := COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), auth.role());
BEGIN
  IF v_claim IN ('service_role', 'postgres') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.zailom_pay_participant_id IS NOT NULL
       OR NEW.zailom_pay_recipient_id IS NOT NULL
       OR COALESCE(NEW.zailom_pay_kyc_status, 'not_registered') <> 'not_registered'
       OR NEW.zailom_pay_kyc_updated_at IS NOT NULL
       OR COALESCE(NEW.zailom_pay_kyc_simulated, false)
       OR NEW.zailom_pay_environment IS NOT NULL THEN
      RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed'
        USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.zailom_pay_participant_id IS DISTINCT FROM OLD.zailom_pay_participant_id
     OR NEW.zailom_pay_recipient_id IS DISTINCT FROM OLD.zailom_pay_recipient_id
     OR NEW.zailom_pay_kyc_status IS DISTINCT FROM OLD.zailom_pay_kyc_status
     OR NEW.zailom_pay_kyc_updated_at IS DISTINCT FROM OLD.zailom_pay_kyc_updated_at
     OR NEW.zailom_pay_kyc_simulated IS DISTINCT FROM OLD.zailom_pay_kyc_simulated
     OR NEW.zailom_pay_environment IS DISTINCT FROM OLD.zailom_pay_environment THEN
    RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed'
      USING ERRCODE = '42501';
  ELSIF OLD.zailom_pay_participant_id IS NOT NULL
     AND COALESCE(OLD.zailom_pay_kyc_status, 'not_registered')
         IN ('pending','under_review','action_required','approved','suspended')
     AND (NEW.recipient_name IS DISTINCT FROM OLD.recipient_name
       OR NEW.recipient_document IS DISTINCT FROM OLD.recipient_document
       OR NEW.recipient_email IS DISTINCT FROM OLD.recipient_email
       OR NEW.recipient_phone IS DISTINCT FROM OLD.recipient_phone
       OR NEW.recipient_type IS DISTINCT FROM OLD.recipient_type
       OR NEW.pix_key IS DISTINCT FROM OLD.pix_key
       OR NEW.pix_key_type IS DISTINCT FROM OLD.pix_key_type) THEN
    RAISE EXCEPTION 'Dados do recebedor ja enviados ao Zailom Pay estao travados: alteracao so pelo suporte'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_guard_partner_recipient_link ON public.company_partners;
CREATE TRIGGER trg_guard_partner_recipient_link
  BEFORE INSERT OR UPDATE ON public.company_partners
  FOR EACH ROW EXECUTE FUNCTION public.guard_partner_recipient_link();

-- 3) Autonomo --------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_employee_recipient_link()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role text := COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), auth.role());
BEGIN
  IF v_role IN ('service_role', 'postgres') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.zailom_pay_participant_id IS NOT NULL
       OR NEW.zailom_pay_recipient_id IS NOT NULL
       OR COALESCE(NEW.zailom_pay_kyc_status, 'not_registered') <> 'not_registered'
       OR NEW.zailom_pay_kyc_updated_at IS NOT NULL
       OR COALESCE(NEW.zailom_pay_kyc_simulated, false)
       OR NEW.zailom_pay_environment IS NOT NULL THEN
      RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed'
        USING ERRCODE = '42501';
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.zailom_pay_participant_id IS DISTINCT FROM OLD.zailom_pay_participant_id
       OR NEW.zailom_pay_recipient_id IS DISTINCT FROM OLD.zailom_pay_recipient_id
       OR NEW.zailom_pay_kyc_status IS DISTINCT FROM OLD.zailom_pay_kyc_status
       OR NEW.zailom_pay_kyc_updated_at IS DISTINCT FROM OLD.zailom_pay_kyc_updated_at
       OR NEW.zailom_pay_kyc_simulated IS DISTINCT FROM OLD.zailom_pay_kyc_simulated
       OR NEW.zailom_pay_environment IS DISTINCT FROM OLD.zailom_pay_environment THEN
      RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed'
        USING ERRCODE = '42501';
    END IF;
    IF OLD.zailom_pay_participant_id IS NOT NULL
       AND COALESCE(OLD.zailom_pay_kyc_status, 'not_registered')
           IN ('pending','under_review','action_required','approved','suspended')
       AND (NEW.recipient_name IS DISTINCT FROM OLD.recipient_name
         OR NEW.recipient_document IS DISTINCT FROM OLD.recipient_document
         OR NEW.recipient_email IS DISTINCT FROM OLD.recipient_email
         OR NEW.recipient_phone IS DISTINCT FROM OLD.recipient_phone
         OR NEW.recipient_type IS DISTINCT FROM OLD.recipient_type
         OR NEW.pix_key IS DISTINCT FROM OLD.pix_key
         OR NEW.pix_key_type IS DISTINCT FROM OLD.pix_key_type) THEN
      RAISE EXCEPTION 'Dados do recebedor ja enviados ao Zailom Pay estao travados: alteracao so pelo suporte'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_employee_recipient_link ON public.employee_payment_settings;
CREATE TRIGGER trg_guard_employee_recipient_link
  BEFORE INSERT OR UPDATE ON public.employee_payment_settings
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_recipient_link();

-- 4) Empresa: mesmo reparo dentro do guard_settings_write -----------
-- Corpo identico ao da 2314, so com errcode 42501 no vinculo e
-- kyc_updated_at tambem barrado no insert.
CREATE OR REPLACE FUNCTION public.guard_settings_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company_id uuid := COALESCE(NEW.company_id, OLD.company_id);
  v_role text := COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), auth.role());
BEGIN
  IF v_role IN ('service_role', 'postgres') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF v_role <> 'authenticated' OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  IF NOT public.user_has_company_permission(v_company_id, 'settings.manage') THEN
    RAISE EXCEPTION 'Permission denied: settings.manage';
  END IF;

  IF TG_TABLE_NAME = 'companies' THEN
    IF TG_OP = 'INSERT' THEN
      RAISE EXCEPTION 'Permission denied';
    END IF;

    IF NEW.name IS DISTINCT FROM OLD.name
       OR NEW.address IS DISTINCT FROM OLD.address
       OR NEW.description IS DISTINCT FROM OLD.description THEN
      IF NOT public.user_has_company_permission(v_company_id, 'settings.view_company_info') THEN
        RAISE EXCEPTION 'Permission denied: settings.view_company_info';
      END IF;
    END IF;

    IF NEW.booking_settings IS DISTINCT FROM OLD.booking_settings THEN
      IF NOT public.user_has_company_permission(v_company_id, 'settings.view_booking') THEN
        RAISE EXCEPTION 'Permission denied: settings.view_booking';
      END IF;
    END IF;

    IF NEW.plan_id IS DISTINCT FROM OLD.plan_id
       OR NEW.billing_period IS DISTINCT FROM OLD.billing_period
       OR NEW.status IS DISTINCT FROM OLD.status THEN
      IF NOT public.user_has_company_permission(v_company_id, 'subscription.manage') THEN
        RAISE EXCEPTION 'Permission denied: subscription.manage';
      END IF;
    END IF;

  ELSIF TG_TABLE_NAME = 'company_payment_settings' THEN
    IF TG_OP = 'INSERT' THEN
      IF NOT (
        public.user_has_company_permission(v_company_id, 'settings.view_payments')
        OR public.user_has_company_permission(v_company_id, 'settings.view_payout_flow')
        OR public.user_has_company_permission(v_company_id, 'settings.view_payment_methods')
      ) THEN
        RAISE EXCEPTION 'Permission denied: payment settings section';
      END IF;
      IF NEW.zailom_pay_participant_id IS NOT NULL
         OR NEW.zailom_pay_recipient_id IS NOT NULL
         OR COALESCE(NEW.zailom_pay_kyc_status, 'not_registered') <> 'not_registered'
         OR NEW.zailom_pay_kyc_updated_at IS NOT NULL
         OR COALESCE(NEW.zailom_pay_kyc_simulated, false)
         OR NEW.zailom_pay_environment IS NOT NULL THEN
        RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed'
          USING ERRCODE = '42501';
      END IF;
    ELSE
      IF NEW.zailom_pay_participant_id IS DISTINCT FROM OLD.zailom_pay_participant_id
         OR NEW.zailom_pay_recipient_id IS DISTINCT FROM OLD.zailom_pay_recipient_id
         OR NEW.zailom_pay_kyc_status IS DISTINCT FROM OLD.zailom_pay_kyc_status
         OR NEW.zailom_pay_kyc_updated_at IS DISTINCT FROM OLD.zailom_pay_kyc_updated_at
         OR NEW.zailom_pay_kyc_simulated IS DISTINCT FROM OLD.zailom_pay_kyc_simulated
         OR NEW.zailom_pay_environment IS DISTINCT FROM OLD.zailom_pay_environment THEN
        RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed'
          USING ERRCODE = '42501';
      END IF;

      IF OLD.zailom_pay_participant_id IS NOT NULL
         AND COALESCE(OLD.zailom_pay_kyc_status, 'not_registered')
             IN ('pending','under_review','action_required','approved','suspended')
         AND (NEW.zailom_pay_pix_key IS DISTINCT FROM OLD.zailom_pay_pix_key
           OR NEW.zailom_pay_pix_key_type IS DISTINCT FROM OLD.zailom_pay_pix_key_type
           OR NEW.recipient_name IS DISTINCT FROM OLD.recipient_name
           OR NEW.recipient_document IS DISTINCT FROM OLD.recipient_document
           OR NEW.recipient_email IS DISTINCT FROM OLD.recipient_email
           OR NEW.recipient_phone IS DISTINCT FROM OLD.recipient_phone
           OR NEW.recipient_type IS DISTINCT FROM OLD.recipient_type) THEN
        RAISE EXCEPTION 'Dados do recebedor ja enviados ao Zailom Pay estao travados: alteracao so pelo suporte'
          USING ERRCODE = '42501';
      END IF;

      IF NEW.payment_mode IS DISTINCT FROM OLD.payment_mode
         OR NEW.zailom_pay_account_id IS DISTINCT FROM OLD.zailom_pay_account_id
         OR NEW.zailom_pay_pix_key IS DISTINCT FROM OLD.zailom_pay_pix_key
         OR NEW.zailom_pay_pix_key_type IS DISTINCT FROM OLD.zailom_pay_pix_key_type
         OR NEW.recipient_name IS DISTINCT FROM OLD.recipient_name
         OR NEW.recipient_document IS DISTINCT FROM OLD.recipient_document
         OR NEW.recipient_email IS DISTINCT FROM OLD.recipient_email
         OR NEW.recipient_phone IS DISTINCT FROM OLD.recipient_phone
         OR NEW.recipient_type IS DISTINCT FROM OLD.recipient_type THEN
        IF NOT public.user_has_company_permission(v_company_id, 'settings.view_payments') THEN
          RAISE EXCEPTION 'Permission denied: settings.view_payments';
        END IF;
      END IF;

      IF NEW.accepted_methods IS DISTINCT FROM OLD.accepted_methods THEN
        IF NOT public.user_has_company_permission(v_company_id, 'settings.view_payment_methods') THEN
          RAISE EXCEPTION 'Permission denied: settings.view_payment_methods';
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

DO $$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(proname, ', ') INTO v_bad
  FROM pg_proc
  WHERE pronamespace = 'public'::regnamespace
    AND proname IN ('guard_partner_recipient_link',
                    'guard_employee_recipient_link',
                    'guard_settings_write')
    AND pg_get_functiondef(oid) NOT LIKE '%auth.role()%';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '2350 abortada, guard sem auth.role: %', v_bad;
  END IF;
END $$;

COMMIT;
NOTIFY pgrst, 'reload schema';
