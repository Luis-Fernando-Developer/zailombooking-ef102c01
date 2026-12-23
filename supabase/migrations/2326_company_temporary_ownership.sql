-- 2326: posse temporaria da empresa (Luis, 2026-12-23).
-- Empresa nova nasce com proprietario temporario: confirmar a criacao
-- abre 24h para vincular o proprietario real (so menu Colaboradores);
-- outro e-mail tem mais 24h para ativar pelo link e criar a senha
-- (hash em employees.password_hash, como ja e hoje; Auth so perfil).
-- 48h sem fechar: cadastro encerrado e reembolso registrado, sem
-- apagar historico financeiro. Empresas existentes nao entram:
-- so quem o cadastro novo inserir aqui. Idempotente, ASCII.
BEGIN;

DO $$
DECLARE v_missing text;
BEGIN
  SELECT string_agg(name, ', ') INTO v_missing
  FROM unnest(ARRAY['public.companies','public.employees','public.company_partners','public.company_invoices']) AS name
  WHERE to_regclass(name) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '2326 abortada, objetos reais ausentes: %', v_missing;
  END IF;
END $$;

ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS slogan text,
  ADD COLUMN IF NOT EXISTS company_email text;

CREATE TABLE IF NOT EXISTS public.company_ownership_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL UNIQUE REFERENCES public.companies(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'awaiting_company_confirmation'
    CHECK (status IN ('awaiting_company_confirmation','temporary','awaiting_real_owner','permanent','closed_refunded','closed')),
  possession_email text NOT NULL,
  possession_user_id uuid,
  possession_employee_id uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  company_confirmed_at timestamptz,
  link_deadline_at timestamptz,
  real_owner_name text,
  real_owner_email text,
  real_owner_document text,
  real_owner_user_id uuid,
  real_owner_employee_id uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  real_owner_partner_id uuid REFERENCES public.company_partners(id) ON DELETE SET NULL,
  activation_token uuid,
  activation_sent_at timestamptz,
  activation_deadline_at timestamptz,
  linked_at timestamptz,
  permanent_at timestamptz,
  confirm_reminders_sent int[] NOT NULL DEFAULT '{}',
  link_reminders_sent int[] NOT NULL DEFAULT '{}',
  closed_at timestamptz,
  close_reason text,
  refund_status text,
  refund_invoice_id uuid REFERENCES public.company_invoices(id) ON DELETE SET NULL,
  refund_amount numeric,
  refunded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ownership_claims_status
  ON public.company_ownership_claims (status, link_deadline_at, activation_deadline_at);

ALTER TABLE public.company_ownership_claims ENABLE ROW LEVEL SECURITY;
-- Leitura: so quem esta na posse temporaria ou e o proprietario real
-- vinculado, pelo login. Escrita: so service_role (Edge Function).
DROP POLICY IF EXISTS ownership_claims_self_select ON public.company_ownership_claims;
CREATE POLICY ownership_claims_self_select ON public.company_ownership_claims
  FOR SELECT TO authenticated
  USING (
    possession_user_id = auth.uid()
    OR real_owner_user_id = auth.uid()
    OR lower(possession_email) = lower(COALESCE(auth.jwt() ->> 'email', ''))
    OR (real_owner_email IS NOT NULL
        AND lower(real_owner_email) = lower(COALESCE(auth.jwt() ->> 'email', '')))
  );

COMMIT;
NOTIFY pgrst, 'reload schema';
