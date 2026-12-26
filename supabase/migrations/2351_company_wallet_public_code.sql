-- 2351: código público da carteira da empresa (não é segredo).
-- Gerado na Carteira da empresa, colado em Configurações > Pagamentos
-- online; divergente bloqueia cobrança (booking-create-payment).
BEGIN;
ALTER TABLE public.company_payment_settings
  ADD COLUMN IF NOT EXISTS wallet_public_code text,
  ADD COLUMN IF NOT EXISTS online_wallet_code text;
CREATE UNIQUE INDEX IF NOT EXISTS company_payment_settings_wallet_code_uidx
  ON public.company_payment_settings (wallet_public_code) WHERE wallet_public_code IS NOT NULL;
CREATE OR REPLACE FUNCTION public.ensure_company_wallet_public_code()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.wallet_public_code IS NULL AND NEW.zailom_pay_participant_id IS NOT NULL THEN
    NEW.wallet_public_code := 'ZWL-' || upper(substr(md5(NEW.company_id::text || ':' || NEW.zailom_pay_participant_id::text), 1, 12));
  END IF;
  IF NEW.online_wallet_code IS NOT NULL THEN
    NEW.online_wallet_code := upper(btrim(NEW.online_wallet_code));
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_company_wallet_public_code ON public.company_payment_settings;
CREATE TRIGGER trg_company_wallet_public_code
  BEFORE INSERT OR UPDATE ON public.company_payment_settings
  FOR EACH ROW EXECUTE FUNCTION public.ensure_company_wallet_public_code();
UPDATE public.company_payment_settings
SET wallet_public_code = 'ZWL-' || upper(substr(md5(company_id::text || ':' || zailom_pay_participant_id::text), 1, 12))
WHERE wallet_public_code IS NULL AND zailom_pay_participant_id IS NOT NULL;
COMMIT;
