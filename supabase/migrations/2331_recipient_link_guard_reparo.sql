-- 2331: reparo do guard do vinculo de recebedor Zailom Pay.
-- Sintoma (24/12/2026): salvar socio (insert comum, payload sem
-- nenhum campo protegido) voltava 42501 "zailom pay recipient link
-- is server-managed". O payload do front esta limpo e os defaults
-- do repo nascem not_registered/null, entao o objeto vivo divergiu
-- na aplicacao (default ou corpo do trigger). Esta migration
-- normaliza os tres irmaos -- socio (company_partners), autonomo
-- (employee_payment_settings) e empresa (company_payment_settings):
-- defaults de nascimento, funcoes de guard e triggers.
-- Regra mantida: insert comum nasce sem vinculo; so service_role
-- (Edge Function zailom-pay-recipient) escreve vinculo/status KYC;
-- update comum so e barrado se ALTERAR de verdade campo protegido.
-- Idempotente; so objetos reais conferidos (2314/2325).
BEGIN;

-- 1) Defaults de nascimento (se o vivo divergiu, volta ao repo) ----
ALTER TABLE public.company_partners
  ALTER COLUMN zailom_pay_participant_id SET DEFAULT NULL,
  ALTER COLUMN zailom_pay_recipient_id SET DEFAULT NULL,
  ALTER COLUMN zailom_pay_kyc_status SET DEFAULT 'not_registered',
  ALTER COLUMN zailom_pay_kyc_updated_at SET DEFAULT NULL;
ALTER TABLE public.employee_payment_settings
  ALTER COLUMN zailom_pay_participant_id SET DEFAULT NULL,
  ALTER COLUMN zailom_pay_recipient_id SET DEFAULT NULL,
  ALTER COLUMN zailom_pay_kyc_status SET DEFAULT 'not_registered',
  ALTER COLUMN zailom_pay_kyc_updated_at SET DEFAULT NULL;
ALTER TABLE public.company_payment_settings
  ALTER COLUMN zailom_pay_participant_id SET DEFAULT NULL,
  ALTER COLUMN zailom_pay_recipient_id SET DEFAULT NULL,
  ALTER COLUMN zailom_pay_kyc_status SET DEFAULT 'not_registered',
  ALTER COLUMN zailom_pay_kyc_updated_at SET DEFAULT NULL;

-- 2) Socio -----------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_partner_recipient_link()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_claim text := current_setting('request.jwt.claim.role', true);
BEGIN
  IF v_claim IN ('service_role', 'postgres') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.zailom_pay_participant_id IS NOT NULL
       OR NEW.zailom_pay_recipient_id IS NOT NULL
       OR COALESCE(NEW.zailom_pay_kyc_status, 'not_registered') <> 'not_registered'
       OR NEW.zailom_pay_kyc_updated_at IS NOT NULL THEN
      RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed'
        USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.zailom_pay_participant_id IS DISTINCT FROM OLD.zailom_pay_participant_id
     OR NEW.zailom_pay_recipient_id IS DISTINCT FROM OLD.zailom_pay_recipient_id
     OR NEW.zailom_pay_kyc_status IS DISTINCT FROM OLD.zailom_pay_kyc_status
     OR NEW.zailom_pay_kyc_updated_at IS DISTINCT FROM OLD.zailom_pay_kyc_updated_at THEN
    RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed'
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
  v_role text := current_setting('request.jwt.claim.role', true);
BEGIN
  IF v_role IN ('service_role', 'postgres') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.zailom_pay_participant_id IS NOT NULL
       OR NEW.zailom_pay_recipient_id IS NOT NULL
       OR COALESCE(NEW.zailom_pay_kyc_status, 'not_registered') <> 'not_registered'
       OR NEW.zailom_pay_kyc_updated_at IS NOT NULL THEN
      RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed'
        USING ERRCODE = '42501';
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.zailom_pay_participant_id IS DISTINCT FROM OLD.zailom_pay_participant_id
       OR NEW.zailom_pay_recipient_id IS DISTINCT FROM OLD.zailom_pay_recipient_id
       OR NEW.zailom_pay_kyc_status IS DISTINCT FROM OLD.zailom_pay_kyc_status
       OR NEW.zailom_pay_kyc_updated_at IS DISTINCT FROM OLD.zailom_pay_kyc_updated_at THEN
      RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed'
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
  v_role text := current_setting('request.jwt.claim.role', true);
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
         OR NEW.zailom_pay_kyc_updated_at IS NOT NULL THEN
        RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed'
          USING ERRCODE = '42501';
      END IF;
    ELSE
      IF NEW.zailom_pay_participant_id IS DISTINCT FROM OLD.zailom_pay_participant_id
         OR NEW.zailom_pay_recipient_id IS DISTINCT FROM OLD.zailom_pay_recipient_id
         OR NEW.zailom_pay_kyc_status IS DISTINCT FROM OLD.zailom_pay_kyc_status
         OR NEW.zailom_pay_kyc_updated_at IS DISTINCT FROM OLD.zailom_pay_kyc_updated_at THEN
        RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed'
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

-- 5) Prova dentro da migration: defaults de nascimento limpos ------
DO $$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(table_name || '.' || column_name || '=' || COALESCE(column_default, 'NULL'), ', ')
    INTO v_bad
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name IN ('company_partners', 'employee_payment_settings', 'company_payment_settings')
    AND (
      (column_name = 'zailom_pay_kyc_status'
        AND COALESCE(column_default, '') NOT LIKE '%not_registered%')
      OR (column_name IN ('zailom_pay_participant_id', 'zailom_pay_recipient_id', 'zailom_pay_kyc_updated_at')
        AND column_default IS NOT NULL
        AND lower(column_default) <> 'null')
    );
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '2331 abortada, defaults divergentes: %', v_bad;
  END IF;
END $$;

COMMIT;
NOTIFY pgrst, 'reload schema';
