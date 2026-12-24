-- 2332 — Contas da empresa (fluxo de caixa por vencimento)
-- Pedido de Luis em 24/12/2026: gastos da empresa (aluguel, luz, água,
-- produtos, impostos) com vencimento próprio, porque nem tudo paga no
-- mesmo dia da folha/pró-labore. Conta: pendente -> reservada (separa
-- o dinheiro na carteira via wallet_reserves kind 'bill') -> paga.
-- Recorrência mensal gera a próxima ocorrência ao pagar.
-- Pró-labore ganha dia de pagamento próprio por sócio.
-- Idempotente; só objetos confirmados no schema vivo/repo.

CREATE TABLE IF NOT EXISTS public.company_bills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  category TEXT NOT NULL DEFAULT 'other'
    CHECK (category IN ('rent','utilities','internet','supplies','taxes','equipment','marketing','other')),
  description TEXT NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 160),
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  due_date DATE NOT NULL,
  recurrence TEXT NOT NULL DEFAULT 'none' CHECK (recurrence IN ('none','monthly')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','reserved','paid','cancelled')),
  paid_at TIMESTAMPTZ,
  wallet_reserve_id UUID REFERENCES public.wallet_reserves(id) ON DELETE SET NULL,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_company_bills_company_due
  ON public.company_bills (company_id, due_date);
CREATE INDEX IF NOT EXISTS idx_company_bills_company_status
  ON public.company_bills (company_id, status);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_bills TO authenticated;
GRANT ALL ON public.company_bills TO service_role;
ALTER TABLE public.company_bills ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "company_bills_finance_select" ON public.company_bills;
CREATE POLICY "company_bills_finance_select" ON public.company_bills
  FOR SELECT TO authenticated
  USING (public.user_has_company_permission(company_id, 'finance.view'));

DROP POLICY IF EXISTS "company_bills_finance_manage" ON public.company_bills;
CREATE POLICY "company_bills_finance_manage" ON public.company_bills
  FOR ALL TO authenticated
  USING (public.user_has_company_permission(company_id, 'finance.manage'))
  WITH CHECK (public.user_has_company_permission(company_id, 'finance.manage'));

-- Reserva de conta na carteira: kind 'bill' + vínculo com a conta.
ALTER TABLE public.wallet_reserves
  ADD COLUMN IF NOT EXISTS company_bill_id UUID
    REFERENCES public.company_bills(id) ON DELETE SET NULL;

DO $$
DECLARE v_con TEXT;
BEGIN
  SELECT conname INTO v_con FROM pg_constraint
   WHERE conrelid = 'public.wallet_reserves'::regclass
     AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%kind%';
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.wallet_reserves DROP CONSTRAINT %I', v_con);
  END IF;
  ALTER TABLE public.wallet_reserves
    ADD CONSTRAINT wallet_reserves_kind_check
    CHECK (kind IN ('salary','partner','bill','other'));
END $$;

-- Dia de pagamento do pró-labore, próprio de cada sócio (1–28).
ALTER TABLE public.company_partners
  ADD COLUMN IF NOT EXISTS pro_labore_pay_day INTEGER NOT NULL DEFAULT 5
    CHECK (pro_labore_pay_day BETWEEN 1 AND 28);

NOTIFY pgrst, 'reload schema';
