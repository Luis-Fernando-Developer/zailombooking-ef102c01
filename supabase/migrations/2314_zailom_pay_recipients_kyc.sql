-- =====================================================================
-- 2314 - Recebedores KYC do Zailom Pay (modelo confirmado por Luis em
-- 2026-12-23): o cliente paga a cobrança na conta da plataforma no
-- Z2PAY via Zailom Pay; a divisão cai no saldo de cada recebedor com
-- KYC aprovado (empresa/autônomo) e o saldo sai por saque PIX para
-- chave do mesmo titular. Sem KYC aprovado não entra na divisão nem
-- saca. A chave PIX cadastrada é o destino do saque.
--
-- Colunas novas nas duas tabelas de recebimento que já existem
-- (company_payment_settings 2287, employee_payment_settings 2009):
-- dados do titular coletados na tela, vínculo com o recebedor no Pay
-- (participant_id/recipient_id) e status do KYC. O link de KYC é
-- efêmero e NÃO é persistido. Segredos continuam só nos secrets das
-- Edge Functions (ZAILOM_PAY_API_URL/ZAILOM_PAY_API_KEY).
--
-- Trava antifraude: vínculo e status KYC só são escritos pela Edge
-- Function zailom-pay-recipient (service_role), a partir da resposta
-- do Pay. Usuário autenticado não consegue se declarar "aprovado"
-- editando a tabela direto — nem a empresa (guard_settings_write,
-- recriada a partir da versão vigente da 2288) nem o autônomo
-- (trigger própria em employee_payment_settings, cuja RLS é do dono).
--
-- Idempotente; só objetos conferidos nas migrations aplicadas
-- (2009/2195/2287/2288). Sem NULLS NOT DISTINCT / security_invoker.
-- =====================================================================

-- 1) Empresa ----------------------------------------------------------
ALTER TABLE public.company_payment_settings
  ADD COLUMN IF NOT EXISTS zailom_pay_participant_id TEXT,
  ADD COLUMN IF NOT EXISTS zailom_pay_recipient_id TEXT,
  ADD COLUMN IF NOT EXISTS zailom_pay_kyc_status TEXT NOT NULL DEFAULT 'not_registered',
  ADD COLUMN IF NOT EXISTS zailom_pay_kyc_updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS recipient_name TEXT,
  ADD COLUMN IF NOT EXISTS recipient_document TEXT,
  ADD COLUMN IF NOT EXISTS recipient_email TEXT,
  ADD COLUMN IF NOT EXISTS recipient_phone TEXT,
  ADD COLUMN IF NOT EXISTS recipient_type TEXT,
  ADD COLUMN IF NOT EXISTS zailom_pay_pix_key_type TEXT;

-- 2) Autônomo ---------------------------------------------------------
ALTER TABLE public.employee_payment_settings
  ADD COLUMN IF NOT EXISTS zailom_pay_participant_id TEXT,
  ADD COLUMN IF NOT EXISTS zailom_pay_recipient_id TEXT,
  ADD COLUMN IF NOT EXISTS zailom_pay_kyc_status TEXT NOT NULL DEFAULT 'not_registered',
  ADD COLUMN IF NOT EXISTS zailom_pay_kyc_updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS recipient_name TEXT,
  ADD COLUMN IF NOT EXISTS recipient_document TEXT,
  ADD COLUMN IF NOT EXISTS recipient_email TEXT,
  ADD COLUMN IF NOT EXISTS recipient_phone TEXT,
  ADD COLUMN IF NOT EXISTS recipient_type TEXT,
  ADD COLUMN IF NOT EXISTS pix_key_type TEXT;

-- 3) Domínios (constraints nomeadas, reaplicáveis) --------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'company_payment_settings_kyc_status_check') THEN
    ALTER TABLE public.company_payment_settings
      ADD CONSTRAINT company_payment_settings_kyc_status_check
      CHECK (zailom_pay_kyc_status IN ('not_registered','pending','under_review','action_required','approved','rejected','suspended'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'employee_payment_settings_kyc_status_check') THEN
    ALTER TABLE public.employee_payment_settings
      ADD CONSTRAINT employee_payment_settings_kyc_status_check
      CHECK (zailom_pay_kyc_status IN ('not_registered','pending','under_review','action_required','approved','rejected','suspended'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'company_payment_settings_recipient_type_check') THEN
    ALTER TABLE public.company_payment_settings
      ADD CONSTRAINT company_payment_settings_recipient_type_check
      CHECK (recipient_type IS NULL OR recipient_type IN ('individual','company'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'employee_payment_settings_recipient_type_check') THEN
    ALTER TABLE public.employee_payment_settings
      ADD CONSTRAINT employee_payment_settings_recipient_type_check
      CHECK (recipient_type IS NULL OR recipient_type IN ('individual','company'));
  END IF;
END $$;

COMMENT ON COLUMN public.company_payment_settings.zailom_pay_participant_id IS
  'ParticipantId do recebedor da empresa no Zailom Pay (2314). Escrito só pela Edge Function a partir da resposta do Pay.';
COMMENT ON COLUMN public.company_payment_settings.zailom_pay_kyc_status IS
  'Status do KYC do recebedor da empresa (2314): sem approved, a parte da empresa não entra na divisão nem saca.';
COMMENT ON COLUMN public.employee_payment_settings.zailom_pay_participant_id IS
  'ParticipantId do recebedor autônomo no Zailom Pay (2314). Escrito só pela Edge Function a partir da resposta do Pay.';
COMMENT ON COLUMN public.employee_payment_settings.zailom_pay_kyc_status IS
  'Status do KYC do recebedor autônomo (2314): sem approved, a parte dele não entra na divisão nem saca.';

-- 4) Empresa: guard vigente (2288) + colunas do recebedor -------------
-- Mesma função, com duas mudanças: (a) trocar dados do recebedor exige
-- settings.view_payments, igual à chave PIX; (b) vínculo/status KYC
-- são somente leitura para authenticated (só service_role escreve).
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
      -- Linha nasce sem vínculo/aprovação: quem preenche é o Pay.
      IF NEW.zailom_pay_participant_id IS NOT NULL
         OR NEW.zailom_pay_recipient_id IS NOT NULL
         OR COALESCE(NEW.zailom_pay_kyc_status, 'not_registered') <> 'not_registered' THEN
        RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed';
      END IF;
    ELSE
      IF NEW.zailom_pay_participant_id IS DISTINCT FROM OLD.zailom_pay_participant_id
         OR NEW.zailom_pay_recipient_id IS DISTINCT FROM OLD.zailom_pay_recipient_id
         OR NEW.zailom_pay_kyc_status IS DISTINCT FROM OLD.zailom_pay_kyc_status
         OR NEW.zailom_pay_kyc_updated_at IS DISTINCT FROM OLD.zailom_pay_kyc_updated_at THEN
        RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed';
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

-- 5) Autônomo: vínculo/status KYC somente leitura para o dono ---------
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
       OR COALESCE(NEW.zailom_pay_kyc_status, 'not_registered') <> 'not_registered' THEN
      RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed';
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.zailom_pay_participant_id IS DISTINCT FROM OLD.zailom_pay_participant_id
       OR NEW.zailom_pay_recipient_id IS DISTINCT FROM OLD.zailom_pay_recipient_id
       OR NEW.zailom_pay_kyc_status IS DISTINCT FROM OLD.zailom_pay_kyc_status
       OR NEW.zailom_pay_kyc_updated_at IS DISTINCT FROM OLD.zailom_pay_kyc_updated_at THEN
      RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed';
    END IF;
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_employee_recipient_link ON public.employee_payment_settings;
CREATE TRIGGER trg_guard_employee_recipient_link
  BEFORE INSERT OR UPDATE ON public.employee_payment_settings
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_recipient_link();

NOTIFY pgrst, 'reload schema';
