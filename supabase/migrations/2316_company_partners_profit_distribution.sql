-- =====================================================================
-- 2316 - Sócios: pró-labore + distribuição de lucro (aprovado por Luis
-- em 2026-12-23). Dono não é funcionário fixo: quem trabalha na
-- operação recebe pró-labore (valor fixo mensal configurável, pode ser
-- zero); quem é só investidor recebe só a parte do lucro pela cota.
-- Tudo fora da folha de fixos, da comissão e do repasse de autônomo.
--
-- Fechamento mensal: o responsável informa o lucro APURADO (a tela
-- sugere a partir da carteira, mas nunca divide faturamento como se
-- fosse lucro), o sistema divide pelas cotas fechando no centavo e
-- gera um item por sócio (lucro e/ou pró-labore). Pagamento sai da
-- carteira da empresa via PIX: o registro fica aqui e a saída entra
-- como reserva ativa em wallet_reserves (kind 'partner'), para o
-- disponível não reservado da carteira cair de verdade. A execução
-- pelo Zailom Pay entra quando estiver ligada — nenhum endpoint do
-- gateway é inventado aqui.
--
-- Travas no banco: um fechamento ativo por empresa/mês (índice único
-- parcial), um item por sócio/tipo no fechamento, uma reserva por
-- item pago. Cancelar/reabrir fica auditado em
-- partner_closing_events. Dono já cadastrado como fixo não muda:
-- employee_id é só vínculo opcional, não cria salário.
--
-- Idempotente; objetos conferidos: companies, employees,
-- wallet_reserves (2268), user_has_company_permission (finance.view /
-- finance.manage, mesmo padrão da carteira). Sem NULLS NOT DISTINCT
-- / security_invoker.
-- =====================================================================

-- 1) Sócios ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_partners (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  document TEXT,
  email TEXT,
  pix_key TEXT,
  pix_key_type TEXT,
  quota_pct NUMERIC(7,4) NOT NULL DEFAULT 0 CHECK (quota_pct > 0 AND quota_pct <= 100),
  works_in_operation BOOLEAN NOT NULL DEFAULT false,
  pro_labore_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (pro_labore_amount >= 0),
  employee_id UUID REFERENCES public.employees(id) ON DELETE SET NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_company_partners_company
  ON public.company_partners (company_id, active);
CREATE UNIQUE INDEX IF NOT EXISTS idx_company_partners_document_unique
  ON public.company_partners (company_id, document)
  WHERE document IS NOT NULL AND document <> '';

GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_partners TO authenticated;
GRANT ALL ON public.company_partners TO service_role;
ALTER TABLE public.company_partners ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "partners_finance_select" ON public.company_partners;
CREATE POLICY "partners_finance_select" ON public.company_partners FOR SELECT TO authenticated
USING (
  public.user_has_company_permission(company_id, 'finance.view')
  OR public.user_has_company_permission(company_id, 'finance.manage')
);
DROP POLICY IF EXISTS "partners_finance_manage" ON public.company_partners;
CREATE POLICY "partners_finance_manage" ON public.company_partners FOR ALL TO authenticated
USING (public.user_has_company_permission(company_id, 'finance.manage'))
WITH CHECK (public.user_has_company_permission(company_id, 'finance.manage'));

COMMENT ON TABLE public.company_partners IS
  'Sócios da empresa (2316): cota %, pró-labore de quem trabalha na operação e chave PIX de pagamento. Fora da folha de fixos.';
COMMENT ON COLUMN public.company_partners.employee_id IS
  'Vínculo opcional com um colaborador já cadastrado (2316). Não transforma o sócio em funcionário fixo nem cria salário.';

-- 2) Fechamentos mensais ----------------------------------------------
CREATE TABLE IF NOT EXISTS public.partner_profit_closings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  competence DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'confirmed'
    CHECK (status IN ('confirmed', 'cancelled')),
  informed_profit NUMERIC(14,2) NOT NULL DEFAULT 0,
  suggested_profit NUMERIC(14,2),
  notes TEXT,
  confirmed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  cancelled_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  cancelled_at TIMESTAMPTZ,
  cancel_reason TEXT,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Um fechamento ativo por mês: refazer só depois de cancelar.
CREATE UNIQUE INDEX IF NOT EXISTS idx_partner_closings_active_competence
  ON public.partner_profit_closings (company_id, competence)
  WHERE status <> 'cancelled';
CREATE INDEX IF NOT EXISTS idx_partner_closings_company
  ON public.partner_profit_closings (company_id, competence DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.partner_profit_closings TO authenticated;
GRANT ALL ON public.partner_profit_closings TO service_role;
ALTER TABLE public.partner_profit_closings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "partner_closings_finance_select" ON public.partner_profit_closings;
CREATE POLICY "partner_closings_finance_select" ON public.partner_profit_closings FOR SELECT TO authenticated
USING (
  public.user_has_company_permission(company_id, 'finance.view')
  OR public.user_has_company_permission(company_id, 'finance.manage')
);
DROP POLICY IF EXISTS "partner_closings_finance_manage" ON public.partner_profit_closings;
CREATE POLICY "partner_closings_finance_manage" ON public.partner_profit_closings FOR ALL TO authenticated
USING (public.user_has_company_permission(company_id, 'finance.manage'))
WITH CHECK (public.user_has_company_permission(company_id, 'finance.manage'));

COMMENT ON TABLE public.partner_profit_closings IS
  'Fechamento mensal de sócios (2316): lucro apurado informado pelo responsável, dividido pelas cotas. Um ativo por mês.';

-- 3) Itens do fechamento (lucro e/ou pró-labore por sócio) -------------
CREATE TABLE IF NOT EXISTS public.partner_closing_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  closing_id UUID NOT NULL REFERENCES public.partner_profit_closings(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  partner_id UUID NOT NULL REFERENCES public.company_partners(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('profit', 'pro_labore')),
  quota_pct NUMERIC(7,4),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  payment_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (payment_status IN ('pending', 'paid', 'cancelled')),
  payment_method TEXT NOT NULL DEFAULT 'pix',
  paid_at TIMESTAMPTZ,
  paid_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  external_reference TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT partner_closing_items_unique UNIQUE (closing_id, partner_id, kind)
);

CREATE INDEX IF NOT EXISTS idx_partner_items_company_status
  ON public.partner_closing_items (company_id, payment_status);
CREATE INDEX IF NOT EXISTS idx_partner_items_closing
  ON public.partner_closing_items (closing_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.partner_closing_items TO authenticated;
GRANT ALL ON public.partner_closing_items TO service_role;
ALTER TABLE public.partner_closing_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "partner_items_finance_select" ON public.partner_closing_items;
CREATE POLICY "partner_items_finance_select" ON public.partner_closing_items FOR SELECT TO authenticated
USING (
  public.user_has_company_permission(company_id, 'finance.view')
  OR public.user_has_company_permission(company_id, 'finance.manage')
);
DROP POLICY IF EXISTS "partner_items_finance_manage" ON public.partner_closing_items;
CREATE POLICY "partner_items_finance_manage" ON public.partner_closing_items FOR ALL TO authenticated
USING (public.user_has_company_permission(company_id, 'finance.manage'))
WITH CHECK (public.user_has_company_permission(company_id, 'finance.manage'));

COMMENT ON TABLE public.partner_closing_items IS
  'Item a pagar a um sócio no fechamento (2316): lucro pela cota ou pró-labore. Pagamento via PIX da carteira da empresa.';

-- 4) Auditoria do fechamento -------------------------------------------
CREATE TABLE IF NOT EXISTS public.partner_closing_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  closing_id UUID NOT NULL REFERENCES public.partner_profit_closings(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('confirmed', 'cancelled', 'reopened', 'item_paid')),
  actor_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_partner_events_closing
  ON public.partner_closing_events (closing_id, created_at);

GRANT SELECT, INSERT ON public.partner_closing_events TO authenticated;
GRANT ALL ON public.partner_closing_events TO service_role;
ALTER TABLE public.partner_closing_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "partner_events_finance_select" ON public.partner_closing_events;
CREATE POLICY "partner_events_finance_select" ON public.partner_closing_events FOR SELECT TO authenticated
USING (
  public.user_has_company_permission(company_id, 'finance.view')
  OR public.user_has_company_permission(company_id, 'finance.manage')
);
DROP POLICY IF EXISTS "partner_events_finance_insert" ON public.partner_closing_events;
CREATE POLICY "partner_events_finance_insert" ON public.partner_closing_events FOR INSERT TO authenticated
WITH CHECK (public.user_has_company_permission(company_id, 'finance.manage'));

-- 5) Saída da carteira: reserva ativa por item pago --------------------
-- wallet_reserves (2268) aceita kind 'salary'/'other'; amplia para
-- 'partner' e liga a reserva ao item, uma por item, para o disponível
-- não reservado cair quando o sócio é pago (e nunca duplicar).
ALTER TABLE public.wallet_reserves
  ADD COLUMN IF NOT EXISTS partner_closing_item_id UUID
    REFERENCES public.partner_closing_items(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'wallet_reserves_kind_check'
      AND conrelid = 'public.wallet_reserves'::regclass
  ) THEN
    ALTER TABLE public.wallet_reserves DROP CONSTRAINT wallet_reserves_kind_check;
  END IF;
  ALTER TABLE public.wallet_reserves
    ADD CONSTRAINT wallet_reserves_kind_check
    CHECK (kind IN ('salary', 'other', 'partner'));
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_reserves_partner_item
  ON public.wallet_reserves (partner_closing_item_id)
  WHERE partner_closing_item_id IS NOT NULL;

COMMENT ON COLUMN public.wallet_reserves.partner_closing_item_id IS
  'Item de sócio pago que gerou esta reserva/saída da carteira da empresa (2316).';

NOTIFY pgrst, 'reload schema';
