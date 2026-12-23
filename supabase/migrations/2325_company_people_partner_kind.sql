-- 2325: separacao empresa/pessoas -- substitui a 2324.
-- A 2324 falhou no vivo citando uma tabela inexistente e nada foi
-- aplicado; o arquivo no repo nao cita essa tabela, foi corrupcao
-- na transferencia. Este arquivo cita so objetos reais do vivo.
-- Se nome de tabela fora da pre-checagem aparecer no editor, e
-- corrupcao: parar e retransmitir a parte.
-- Comportamento igual ao da 2324: tipo explicito do socio
-- (dono/socio/investidor), carteira do socio pelo mesmo caminho do
-- autonomo e leitura do proprio socio nos fechamentos/itens dele.
-- Idempotente.
BEGIN;

-- Pre-checagem: so objetos reais do vivo; aborta claro se faltar algo.
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(name, ', ') INTO v_missing
  FROM unnest(ARRAY[
    'public.company_partners',
    'public.partner_profit_closings',
    'public.partner_closing_items'
  ]) AS name
  WHERE to_regclass(name) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '2325 abortada, objetos reais ausentes no vivo: %', v_missing;
  END IF;
END $$;

-- 1) Papel explicito + carteira do socio
ALTER TABLE public.company_partners
  ADD COLUMN IF NOT EXISTS partner_kind text NOT NULL DEFAULT 'partner',
  ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS available_for_service boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS zailom_pay_participant_id text,
  ADD COLUMN IF NOT EXISTS zailom_pay_recipient_id text,
  ADD COLUMN IF NOT EXISTS zailom_pay_kyc_status text NOT NULL DEFAULT 'not_registered',
  ADD COLUMN IF NOT EXISTS zailom_pay_kyc_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS recipient_name text,
  ADD COLUMN IF NOT EXISTS recipient_document text,
  ADD COLUMN IF NOT EXISTS recipient_email text,
  ADD COLUMN IF NOT EXISTS recipient_phone text,
  ADD COLUMN IF NOT EXISTS recipient_type text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'company_partners_kind_check') THEN
    ALTER TABLE public.company_partners
      ADD CONSTRAINT company_partners_kind_check
      CHECK (partner_kind IN ('owner', 'partner', 'investor'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'company_partners_kyc_status_check') THEN
    ALTER TABLE public.company_partners
      ADD CONSTRAINT company_partners_kyc_status_check
      CHECK (zailom_pay_kyc_status IN ('not_registered','pending','under_review','action_required','approved','rejected','suspended'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'company_partners_recipient_type_check') THEN
    ALTER TABLE public.company_partners
      ADD CONSTRAINT company_partners_recipient_type_check
      CHECK (recipient_type IS NULL OR recipient_type IN ('individual','company'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_company_partners_user
  ON public.company_partners (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_company_partners_email
  ON public.company_partners (company_id, lower(email)) WHERE email IS NOT NULL;

-- 2) Vinculo/status KYC so a Edge Function escreve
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
       OR COALESCE(NEW.zailom_pay_kyc_status, 'not_registered') <> 'not_registered' THEN
      RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed';
    END IF;
  ELSIF NEW.zailom_pay_participant_id IS DISTINCT FROM OLD.zailom_pay_participant_id
     OR NEW.zailom_pay_recipient_id IS DISTINCT FROM OLD.zailom_pay_recipient_id
     OR NEW.zailom_pay_kyc_status IS DISTINCT FROM OLD.zailom_pay_kyc_status
     OR NEW.zailom_pay_kyc_updated_at IS DISTINCT FROM OLD.zailom_pay_kyc_updated_at THEN
    RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_guard_partner_recipient_link ON public.company_partners;
CREATE TRIGGER trg_guard_partner_recipient_link
  BEFORE INSERT OR UPDATE ON public.company_partners
  FOR EACH ROW EXECUTE FUNCTION public.guard_partner_recipient_link();

-- 3) Painel do proprio socio/investidor (leitura do que e dele).
-- Identidade: user_id vinculado ou e-mail do login igual ao cadastrado.
DROP POLICY IF EXISTS partners_self_select ON public.company_partners;
CREATE POLICY partners_self_select ON public.company_partners
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR (email IS NOT NULL AND lower(email) = lower(COALESCE(auth.jwt() ->> 'email', '')))
  );

DROP POLICY IF EXISTS partner_items_self_select ON public.partner_closing_items;
CREATE POLICY partner_items_self_select ON public.partner_closing_items
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.company_partners p
      WHERE p.id = partner_closing_items.partner_id
        AND (p.user_id = auth.uid()
             OR (p.email IS NOT NULL AND lower(p.email) = lower(COALESCE(auth.jwt() ->> 'email', ''))))
    )
  );

DROP POLICY IF EXISTS partner_closings_self_select ON public.partner_profit_closings;
CREATE POLICY partner_closings_self_select ON public.partner_profit_closings
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.partner_closing_items i
      JOIN public.company_partners p ON p.id = i.partner_id
      WHERE i.closing_id = partner_profit_closings.id
        AND (p.user_id = auth.uid()
             OR (p.email IS NOT NULL AND lower(p.email) = lower(COALESCE(auth.jwt() ->> 'email', ''))))
    )
  );

COMMIT;
NOTIFY pgrst, 'reload schema';
