-- =====================================================================
-- 2287 - Pagamentos dos clientes via Zailom Pay (decisão de Luis em
-- 2026-12-16). A assinatura das empresas continua no Asaas, sem
-- mudança nenhuma nesta migration.
--
-- O que muda: o Zailom Pay é o ÚNICO caminho de recebimento dos
-- clientes (payment_mode = 'zailom_pay' liga o pagamento online).
-- Empresa e autônomo só cadastram a chave PIX de recebimento, sem
-- conta em gateway nenhum. A limpeza das colunas/funções do motor
-- antigo está na migration 2288.
--
-- Segredos (URL/chave do Pay e segredo do webhook) NÃO moram aqui:
-- vivem só nos secrets das Edge Functions (ZAILOM_PAY_API_URL,
-- ZAILOM_PAY_API_KEY, ZAILOM_PAY_WEBHOOK_SECRET). Nas tabelas ficam
-- só os identificadores de conta no Pay, que não são segredo.
--
-- Contrato completo: docs/zailom-pay-contrato.md.
-- Idempotente o bastante; sem NULLS NOT DISTINCT / security_invoker.
-- =====================================================================

-- 1) Escolha do provedor de recebimento dos clientes, por empresa ----
ALTER TABLE public.company_payment_settings
  ADD COLUMN IF NOT EXISTS zailom_pay_account_id TEXT,
  ADD COLUMN IF NOT EXISTS zailom_pay_pix_key TEXT;

COMMENT ON COLUMN public.company_payment_settings.zailom_pay_pix_key IS
  'Chave PIX de recebimento da empresa no Zailom Pay (2287): é só isso que a empresa cadastra para receber a parte dela; sem conta em gateway.';
COMMENT ON COLUMN public.company_payment_settings.zailom_pay_account_id IS
  'Identificador da conta da empresa no Zailom Pay (2287). Não é segredo; a chave da API vive só nos secrets das Edge Functions.';

-- Conta do autônomo no Zailom Pay (destino da parte dele no split).
ALTER TABLE public.employee_payment_settings
  ADD COLUMN IF NOT EXISTS zailom_pay_account_id TEXT;

COMMENT ON COLUMN public.employee_payment_settings.zailom_pay_account_id IS
  'Identificador da conta do autônomo no Zailom Pay (2287), destino da parte dele quando a empresa recebe pelo Pay. Não é segredo.';

-- 2) Repasse executado pelo Zailom Pay --------------------------------
-- autonomous_payouts.mode ganha 'zailom_pay': o Pay já dividiu e
-- repassou na confirmação; a linha é o registro (status paid), e o
-- motor de repasse do Booking NÃO transfere de novo para esse
-- agendamento (a trava única por booking_id da 2267 continua valendo).
DO $$
DECLARE
  v_constraint TEXT;
BEGIN
  SELECT conname INTO v_constraint
  FROM pg_constraint
  WHERE conrelid = 'public.autonomous_payouts'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%mode%';
  IF v_constraint IS NOT NULL THEN
    EXECUTE format(
      'ALTER TABLE public.autonomous_payouts DROP CONSTRAINT %I', v_constraint);
  END IF;
END $$;
ALTER TABLE public.autonomous_payouts
  ADD CONSTRAINT autonomous_payouts_mode_check
  CHECK (mode IN ('native_split', 'cross_gateway', 'pending', 'zailom_pay'));

-- 3) Eventos de webhook do Zailom Pay (idempotência + auditoria) -----
-- O receptor (Edge Function zailom-pay-webhook) grava cada evento uma
-- única vez pelo event_id do Pay; reenvio do mesmo evento não reaplica
-- confirmação/estorno. Só service_role acessa: o navegador nunca lê.
CREATE TABLE IF NOT EXISTS public.zailom_pay_webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  charge_id TEXT,
  booking_payment_id UUID REFERENCES public.booking_payments(id) ON DELETE SET NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  processed_at TIMESTAMPTZ,
  result TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_zailom_pay_webhook_charge
  ON public.zailom_pay_webhook_events (charge_id)
  WHERE charge_id IS NOT NULL;

COMMENT ON TABLE public.zailom_pay_webhook_events IS
  'Eventos recebidos do webhook do Zailom Pay (2287). event_id único garante idempotência; só service_role acessa.';

ALTER TABLE public.zailom_pay_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.zailom_pay_webhook_events FROM PUBLIC;
REVOKE ALL ON public.zailom_pay_webhook_events FROM anon;
REVOKE ALL ON public.zailom_pay_webhook_events FROM authenticated;
GRANT ALL ON public.zailom_pay_webhook_events TO service_role;

-- 4) Trava de escrita da configuração -------------------------------
-- Mesma regra das outras colunas de recebimento: trocar quem recebe
-- dos clientes exige settings.view_payments (guard_settings_write,
-- 2195). Recriada aqui com as colunas novas incluídas.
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
    ELSE
      IF NEW.payment_mode IS DISTINCT FROM OLD.payment_mode
         OR NEW.own_gateway_provider IS DISTINCT FROM OLD.own_gateway_provider
         OR NEW.own_gateway_api_key_encrypted IS DISTINCT FROM OLD.own_gateway_api_key_encrypted
         OR NEW.zailom_pay_account_id IS DISTINCT FROM OLD.zailom_pay_account_id
         OR NEW.zailom_pay_pix_key IS DISTINCT FROM OLD.zailom_pay_pix_key THEN
        IF NOT public.user_has_company_permission(v_company_id, 'settings.view_payments') THEN
          RAISE EXCEPTION 'Permission denied: settings.view_payments';
        END IF;
      END IF;

      IF NEW.payout_flow IS DISTINCT FROM OLD.payout_flow THEN
        IF NOT public.user_has_company_permission(v_company_id, 'settings.view_payout_flow') THEN
          RAISE EXCEPTION 'Permission denied: settings.view_payout_flow';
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

NOTIFY pgrst, 'reload schema';
