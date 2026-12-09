-- =====================================================================
-- 2268: CARTEIRA / LEDGER (item 5 do GPT, com a modelagem do item 1)
-- Deploy manual via Supabase SQL editor (NÃO aplicar pelo app; ver
-- ~/workspace/relatorio-carteira-booking-2026-12-09.md, seção "Como aplicar").
-- Requer Postgres 15+ (o Supabase atual é PG17).
-- OBS: o SQL Editor / API do Supabase rejeita "NULLS NOT DISTINCT" e a
-- opção "security_invoker" de view (erro 42601), então esta migration usa
-- um sentinela UUID para o employee_id NULL no índice único e embute o
-- filtro de acesso na view wallet_balances (mesma regra do RLS).
--
-- O QUE ESTA MIGRATION CRIA
--   wallets                 - uma carteira por empresa + uma por autônomo
--   wallet_ledger_entries   - lançamentos (ledger) com histórico; NUNCA só
--                             números atualizados manualmente. Fonte de
--                             verdade do recebido: booking_payments
--                             confirmados. Saldos por categoria são SEMPRE
--                             derivados (soma) destes lançamentos.
--   wallet_reserves         - reservas futuras (ex.: salários). Só a
--                             estrutura: NÃO há folha, salário, adiantamento,
--                             horas extras ou jornada neste passo.
--   wallet_zailom_fee_rules - regra da taxa da Zailom para a empresa.
--                             Sem linha (ou regra inativa) => taxa R$ 0.
--   wallet_balances (view)  - saldos por categoria por carteira.
--   refresh_wallet_ledger() - função SECURITY DEFINER que (re)deriva os
--                             lançamentos a partir de booking_payments +
--                             autonomous_payouts. Idempotente: pode rodar
--                             quantas vezes for preciso sem duplicar.
--   triggers                - mantêm o ledger atualizado quando um
--                             pagamento muda de status ou um repasse muda
--                             de status; a tela da carteira também chama
--                             refresh_wallet_ledger() ao carregar.
--
-- O QUE ESTA MIGRATION NÃO FAZ
--   - Não cria segunda tabela de repasse: repasses continuam em
--     autonomous_payouts (2009 + trava única 2267).
--   - Não cria segundo saldo: não toca em company_credits (créditos de
--     plano do super-admin) nem em assinatura/BillingManagement.
--   - Não implementa taxa por serviço nem modo de repasse manual com
--     fallback: ficam para a configuração dos acordos comerciais.
--   - Não altera booking_payments, autonomous_payouts nem
--     company_payment_settings (só lê).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Carteiras
--    owner_type 'company'    -> employee_id NULL (uma por empresa)
--    owner_type 'autonomous' -> employee_id = employees.id do autônomo
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.wallets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('company', 'autonomous')),
  employee_id UUID REFERENCES public.employees(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT wallets_owner_consistent CHECK (
    (owner_type = 'company' AND employee_id IS NULL) OR
    (owner_type = 'autonomous' AND employee_id IS NOT NULL)
  )
);

-- Uma carteira por empresa e uma por autônomo. O employee_id NULL da
-- carteira da empresa vira um UUID sentinela no índice, para o índice
-- único tratar NULL como valor comparável.
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallets_owner_unique
  ON public.wallets (company_id, owner_type, COALESCE(employee_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX IF NOT EXISTS idx_wallets_company ON public.wallets (company_id);
CREATE INDEX IF NOT EXISTS idx_wallets_employee ON public.wallets (employee_id)
  WHERE employee_id IS NOT NULL;

GRANT SELECT ON public.wallets TO authenticated;
GRANT ALL ON public.wallets TO service_role;
ALTER TABLE public.wallets ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------
-- 2) Ledger (lançamentos). Categorias de saldo:
--    pending     - a receber (pagamento ainda não confirmado)
--    available   - disponível (recebido e livre, antes das obrigações)
--    reserved    - reservado (ex.: reserva futura para salários)
--    blocked     - bloqueado (ex.: contestação/chargeback; sem origem
--                  automática neste passo)
--    in_transit  - em transferência (repasse 'processing', saiu do
--                  disponível do remetente e ainda não chegou)
-- Um lançamento é um movimento COM sinal (direction in/out) dentro DE UMA
-- categoria. Mudança de categoria = dois lançamentos (saída da antiga,
-- entrada na nova) com o mesmo source. A fonte (source_type/source_id)
-- permite regenerar o ledger sem duplicar.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.wallet_ledger_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_id UUID NOT NULL REFERENCES public.wallets(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  entry_date DATE NOT NULL DEFAULT CURRENT_DATE,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  category TEXT NOT NULL CHECK (category IN ('pending', 'available', 'reserved', 'blocked', 'in_transit')),
  amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
  source_type TEXT NOT NULL CHECK (source_type IN (
    'booking_payment', 'autonomous_payout', 'zailom_fee',
    'gateway_fee', 'salary_reserve', 'manual_adjustment'
  )),
  source_id UUID,
  booking_id UUID REFERENCES public.bookings(id) ON DELETE SET NULL,
  description TEXT NOT NULL DEFAULT '',
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ledger_wallet_date
  ON public.wallet_ledger_entries (wallet_id, entry_date DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_company_source
  ON public.wallet_ledger_entries (company_id, source_type, source_id);
CREATE INDEX IF NOT EXISTS idx_ledger_booking
  ON public.wallet_ledger_entries (booking_id)
  WHERE booking_id IS NOT NULL;

GRANT SELECT ON public.wallet_ledger_entries TO authenticated;
GRANT ALL ON public.wallet_ledger_entries TO service_role;
ALTER TABLE public.wallet_ledger_entries ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------
-- 3) Reservas futuras (estrutura para salários; sem folha neste passo)
--    Uma reserva ativa soma na categoria 'reserved' da carteira.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.wallet_reserves (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_id UUID NOT NULL REFERENCES public.wallets(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'salary' CHECK (kind IN ('salary', 'other')),
  amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
  note TEXT,
  active BOOLEAN NOT NULL DEFAULT true,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_reserves_wallet
  ON public.wallet_reserves (wallet_id, active);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.wallet_reserves TO authenticated;
GRANT ALL ON public.wallet_reserves TO service_role;
ALTER TABLE public.wallet_reserves ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------
-- 4) Regra da taxa da Zailom para a empresa (base: regra do Zailom Pay)
--    Sem linha para a empresa, ou regra inativa => taxa R$ 0.
--    base 'gross'          -> % sobre o bruto recebido pela empresa
--    base 'company_share'  -> % sobre a parte que fica com a empresa
--    (bruto - parte do autônomo, pelo autonomous_share_pct do acordo)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.wallet_zailom_fee_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL UNIQUE REFERENCES public.companies(id) ON DELETE CASCADE,
  fee_pct NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (fee_pct >= 0 AND fee_pct <= 100),
  fee_fixed NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (fee_fixed >= 0),
  base TEXT NOT NULL DEFAULT 'gross' CHECK (base IN ('gross', 'company_share')),
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.wallet_zailom_fee_rules TO authenticated;
GRANT ALL ON public.wallet_zailom_fee_rules TO service_role;
ALTER TABLE public.wallet_zailom_fee_rules ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------
-- 5) View de saldos por categoria (derivada do ledger, nunca escrita).
--    O filtro de acesso está embutido na view (mesma regra do RLS):
--    quem tem finance.view/finance.manage na empresa, ou o próprio
--    autônomo dono da carteira. Assim a view é segura mesmo sem a opção
--    security_invoker, que o SQL Editor não aceita.
-- ---------------------------------------------------------------------
CREATE OR REPLACE VIEW public.wallet_balances AS
SELECT
  w.id AS wallet_id,
  w.company_id,
  w.owner_type,
  w.employee_id,
  COALESCE(SUM(CASE WHEN e.category = 'pending'    THEN CASE WHEN e.direction = 'in' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS pending,
  COALESCE(SUM(CASE WHEN e.category = 'available'  THEN CASE WHEN e.direction = 'in' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS available,
  COALESCE(SUM(CASE WHEN e.category = 'reserved'   THEN CASE WHEN e.direction = 'in' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS reserved,
  COALESCE(SUM(CASE WHEN e.category = 'blocked'    THEN CASE WHEN e.direction = 'in' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS blocked,
  COALESCE(SUM(CASE WHEN e.category = 'in_transit' THEN CASE WHEN e.direction = 'in' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS in_transit
FROM public.wallets w
LEFT JOIN public.wallet_ledger_entries e ON e.wallet_id = w.id
WHERE public.user_has_company_permission(w.company_id, 'finance.view')
   OR public.user_has_company_permission(w.company_id, 'finance.manage')
   OR EXISTS (SELECT 1 FROM public.employees emp
              WHERE emp.id = w.employee_id AND emp.user_id = auth.uid())
GROUP BY w.id, w.company_id, w.owner_type, w.employee_id;

GRANT SELECT ON public.wallet_balances TO authenticated;

-- ---------------------------------------------------------------------
-- 6) RLS — mesmo esquema financeiro (2187): finance.view / finance.manage
--    + o próprio autônomo lê a SUA carteira (employee_id = seu employees.id)
-- ---------------------------------------------------------------------
DROP POLICY IF EXISTS "wallets_finance_select" ON public.wallets;
CREATE POLICY "wallets_finance_select" ON public.wallets FOR SELECT TO authenticated
USING (
  public.user_has_company_permission(company_id, 'finance.view')
  OR public.user_has_company_permission(company_id, 'finance.manage')
  OR EXISTS (SELECT 1 FROM public.employees e
             WHERE e.id = wallets.employee_id AND e.user_id = auth.uid())
);

DROP POLICY IF EXISTS "ledger_finance_select" ON public.wallet_ledger_entries;
CREATE POLICY "ledger_finance_select" ON public.wallet_ledger_entries FOR SELECT TO authenticated
USING (
  EXISTS (SELECT 1 FROM public.wallets w
          WHERE w.id = wallet_ledger_entries.wallet_id
            AND (public.user_has_company_permission(w.company_id, 'finance.view')
                 OR public.user_has_company_permission(w.company_id, 'finance.manage')
                 OR EXISTS (SELECT 1 FROM public.employees e
                            WHERE e.id = w.employee_id AND e.user_id = auth.uid())))
);

DROP POLICY IF EXISTS "reserves_finance_select" ON public.wallet_reserves;
CREATE POLICY "reserves_finance_select" ON public.wallet_reserves FOR SELECT TO authenticated
USING (
  EXISTS (SELECT 1 FROM public.wallets w
          WHERE w.id = wallet_reserves.wallet_id
            AND (public.user_has_company_permission(w.company_id, 'finance.view')
                 OR public.user_has_company_permission(w.company_id, 'finance.manage')
                 OR EXISTS (SELECT 1 FROM public.employees e
                            WHERE e.id = w.employee_id AND e.user_id = auth.uid())))
);
DROP POLICY IF EXISTS "reserves_finance_manage" ON public.wallet_reserves;
CREATE POLICY "reserves_finance_manage" ON public.wallet_reserves FOR ALL TO authenticated
USING (public.user_has_company_permission(company_id, 'finance.manage'))
WITH CHECK (public.user_has_company_permission(company_id, 'finance.manage'));

DROP POLICY IF EXISTS "zailom_fee_finance_select" ON public.wallet_zailom_fee_rules;
CREATE POLICY "zailom_fee_finance_select" ON public.wallet_zailom_fee_rules FOR SELECT TO authenticated
USING (
  public.user_has_company_permission(company_id, 'finance.view')
  OR public.user_has_company_permission(company_id, 'finance.manage')
);
DROP POLICY IF EXISTS "zailom_fee_finance_manage" ON public.wallet_zailom_fee_rules;
CREATE POLICY "zailom_fee_finance_manage" ON public.wallet_zailom_fee_rules FOR ALL TO authenticated
USING (public.user_has_company_permission(company_id, 'finance.manage'))
WITH CHECK (public.user_has_company_permission(company_id, 'finance.manage'));

-- ---------------------------------------------------------------------
-- 7) refresh_wallet_ledger(p_company_id)
--    (Re)deriva os lançamentos da empresa a partir das fontes de verdade.
--    Idempotente: apaga e recria SOMENTE os lançamentos de cada fonte
--    (por source_type/source_id), então rodar 2x não duplica nada.
--    Chamado pela tela da carteira ao carregar e pelos triggers abaixo.
--
--    Regras de derivação (espelham o motor de repasse e o fluxo 2029):
--    a) booking_payments 'pending'   -> crédito 'pending' na carteira de
--       quem vai receber (empresa em via_company; autônomo em
--       direct_to_autonomous e employee_type='autonomo').
--    b) booking_payments 'confirmed'/'paid'/'free' -> crédito 'available'
--       na carteira de quem recebeu. Valor: booking_payments.amount
--       (fonte de verdade do recebido; NÃO services.price).
--    c) booking_payments cancelado/falhou/estornado -> sem lançamento.
--    d) autonomous_payouts 'paid':
--         via_company          -> empresa: saída de amount_to_employee do
--           'available'; autônomo: entrada de amount_to_employee no
--           'available'.
--         direct_to_autonomous -> autônomo: saída de amount_to_company do
--           'available'; empresa: entrada de amount_to_company no
--           'available'.
--    e) autonomous_payouts 'processing' -> mesmo que (d), mas o valor fica
--       em 'in_transit' no remetente (saiu do disponível, ainda não
--       chegou) e ainda não entra no destinatário.
--    f) autonomous_payouts 'pending'/'failed'/'refunded'/'reversed' ->
--       sem lançamento (repasse pendente é OBRIGAÇÃO, mostrada na tela
--       como "repasse a realizar" e deduzida do líquido; não é dinheiro
--       que já se moveu).
--    g) wallet_reserves ativas -> crédito 'reserved' na carteira.
--    h) Taxa Zailom e taxa por serviço NÃO geram lançamento aqui: são
--       obrigações calculadas na tela (a Zailom só quando houver regra
--       ativa em wallet_zailom_fee_rules; taxa por serviço ainda não
--       existe e fica para os acordos comerciais).
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.refresh_wallet_ledger(p_company_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company_wallet UUID;
  v_share_pct NUMERIC(5,2);
  v_flow TEXT;
  v_payments INT := 0;
  v_payouts INT := 0;
  v_reserves INT := 0;
  r RECORD;
  v_receiver_wallet UUID;
  v_receiver_is_autonomous BOOLEAN;
  v_emp_id UUID;
  v_emp_type TEXT;
  v_emp_flow TEXT;
  v_sender_wallet UUID;
  v_dest_wallet UUID;
  v_amount NUMERIC(12,2);
BEGIN
  IF p_company_id IS NULL THEN
    RAISE EXCEPTION 'p_company_id é obrigatório';
  END IF;

  -- Config do acordo (mesma fonte do motor de repasse e do Dashboard).
  SELECT autonomous_share_pct, payout_flow
    INTO v_share_pct, v_flow
  FROM public.company_payment_settings
  WHERE company_id = p_company_id;
  v_share_pct := COALESCE(v_share_pct, 95);
  v_flow := COALESCE(v_flow, 'via_company');

  -- Carteira da empresa (cria se não existir).
  INSERT INTO public.wallets (company_id, owner_type, employee_id)
  VALUES (p_company_id, 'company', NULL)
  ON CONFLICT (company_id, owner_type, COALESCE(employee_id, '00000000-0000-0000-0000-000000000000'::uuid)) DO NOTHING
  RETURNING id INTO v_company_wallet;
  IF v_company_wallet IS NULL THEN
    SELECT id INTO v_company_wallet FROM public.wallets
    WHERE company_id = p_company_id AND owner_type = 'company' AND employee_id IS NULL;
  END IF;

  -- Carteira de cada autônomo da empresa (cria se não existir).
  FOR r IN
    SELECT id FROM public.employees
    WHERE company_id = p_company_id AND employee_type = 'autonomo'
  LOOP
    INSERT INTO public.wallets (company_id, owner_type, employee_id)
    VALUES (p_company_id, 'autonomous', r.id)
    ON CONFLICT (company_id, owner_type, COALESCE(employee_id, '00000000-0000-0000-0000-000000000000'::uuid)) DO NOTHING;
  END LOOP;

  -- (a/b/c) Pagamentos de agendamentos.
  FOR r IN
    SELECT p.id, p.booking_id, p.status, p.amount, p.created_at, p.paid_at,
           b.employee_id AS booking_employee_id
    FROM public.booking_payments p
    LEFT JOIN public.bookings b ON b.id = p.booking_id
    WHERE p.company_id = p_company_id
  LOOP
    -- Quem recebe este pagamento?
    v_emp_id := r.booking_employee_id;
    v_emp_type := NULL;
    v_emp_flow := NULL;
    IF v_emp_id IS NOT NULL THEN
      SELECT employee_type, payout_flow_override INTO v_emp_type, v_emp_flow
      FROM public.employees WHERE id = v_emp_id;
    END IF;
    v_receiver_is_autonomous :=
      v_emp_type = 'autonomo'
      AND COALESCE(v_emp_flow, v_flow) = 'direct_to_autonomous';

    IF v_receiver_is_autonomous THEN
      SELECT id INTO v_receiver_wallet FROM public.wallets
      WHERE company_id = p_company_id AND owner_type = 'autonomous' AND employee_id = v_emp_id;
      IF v_receiver_wallet IS NULL THEN
        INSERT INTO public.wallets (company_id, owner_type, employee_id)
        VALUES (p_company_id, 'autonomous', v_emp_id)
        RETURNING id INTO v_receiver_wallet;
      END IF;
    ELSE
      v_receiver_wallet := v_company_wallet;
    END IF;

    DELETE FROM public.wallet_ledger_entries
    WHERE company_id = p_company_id
      AND source_type = 'booking_payment'
      AND source_id = r.id;

    IF r.status IN ('pending') THEN
      INSERT INTO public.wallet_ledger_entries
        (wallet_id, company_id, entry_date, direction, category, amount,
         source_type, source_id, booking_id, description, occurred_at)
      VALUES
        (v_receiver_wallet, p_company_id, (r.created_at)::date, 'in', 'pending',
         r.amount, 'booking_payment', r.id, r.booking_id,
         'Pagamento a receber (agendamento)', r.created_at);
      v_payments := v_payments + 1;
    ELSIF r.status IN ('confirmed', 'paid', 'free') THEN
      INSERT INTO public.wallet_ledger_entries
        (wallet_id, company_id, entry_date, direction, category, amount,
         source_type, source_id, booking_id, description, occurred_at)
      VALUES
        (v_receiver_wallet, p_company_id,
         COALESCE((r.paid_at)::date, (r.created_at)::date), 'in', 'available',
         r.amount, 'booking_payment', r.id, r.booking_id,
         'Recebimento confirmado (agendamento)', COALESCE(r.paid_at, r.created_at));
      v_payments := v_payments + 1;
    END IF;
    -- cancelled/failed/refunded: sem lançamento (não é dinheiro).
  END LOOP;

  -- (d/e/f) Repasses.
  FOR r IN
    SELECT id, booking_id, employee_id, amount_to_employee, amount_to_company,
           status, payout_flow, created_at, paid_at
    FROM public.autonomous_payouts
    WHERE company_id = p_company_id
  LOOP
    DELETE FROM public.wallet_ledger_entries
    WHERE company_id = p_company_id
      AND source_type = 'autonomous_payout'
      AND source_id = r.id;

    IF r.status NOT IN ('paid', 'processing') THEN
      CONTINUE; -- pending/failed/refunded/reversed: obrigação, não movimento.
    END IF;

    SELECT id INTO v_dest_wallet FROM public.wallets
    WHERE company_id = p_company_id AND owner_type = 'autonomous' AND employee_id = r.employee_id;
    IF v_dest_wallet IS NULL THEN
      INSERT INTO public.wallets (company_id, owner_type, employee_id)
      VALUES (p_company_id, 'autonomous', r.employee_id)
      RETURNING id INTO v_dest_wallet;
    END IF;

    IF r.payout_flow = 'via_company' THEN
      v_sender_wallet := v_company_wallet;
      v_amount := r.amount_to_employee; -- empresa -> autônomo
    ELSE
      v_sender_wallet := v_dest_wallet; -- autônomo -> empresa
      v_dest_wallet := v_company_wallet;
      v_amount := r.amount_to_company;
    END IF;

    IF r.status = 'paid' THEN
      INSERT INTO public.wallet_ledger_entries
        (wallet_id, company_id, entry_date, direction, category, amount,
         source_type, source_id, booking_id, description, occurred_at)
      VALUES
        (v_sender_wallet, p_company_id, COALESCE((r.paid_at)::date, (r.created_at)::date),
         'out', 'available', v_amount, 'autonomous_payout', r.id, r.booking_id,
         'Repasse enviado', COALESCE(r.paid_at, r.created_at)),
        (v_dest_wallet, p_company_id, COALESCE((r.paid_at)::date, (r.created_at)::date),
         'in', 'available', v_amount, 'autonomous_payout', r.id, r.booking_id,
         'Repasse recebido', COALESCE(r.paid_at, r.created_at));
    ELSE -- processing: sai do disponível do remetente, fica em trânsito.
      INSERT INTO public.wallet_ledger_entries
        (wallet_id, company_id, entry_date, direction, category, amount,
         source_type, source_id, booking_id, description, occurred_at)
      VALUES
        (v_sender_wallet, p_company_id, (r.created_at)::date,
         'out', 'available', v_amount, 'autonomous_payout', r.id, r.booking_id,
         'Repasse em transferência (saída)', r.created_at),
        (v_sender_wallet, p_company_id, (r.created_at)::date,
         'in', 'in_transit', v_amount, 'autonomous_payout', r.id, r.booking_id,
         'Repasse em transferência', r.created_at);
    END IF;
    v_payouts := v_payouts + 1;
  END LOOP;

  -- (g) Reservas ativas.
  FOR r IN
    SELECT id, wallet_id, amount, kind, note
    FROM public.wallet_reserves
    WHERE company_id = p_company_id AND active = true
  LOOP
    DELETE FROM public.wallet_ledger_entries
    WHERE company_id = p_company_id
      AND source_type = 'salary_reserve'
      AND source_id = r.id;
    INSERT INTO public.wallet_ledger_entries
      (wallet_id, company_id, entry_date, direction, category, amount,
       source_type, source_id, description, occurred_at)
    VALUES
      (r.wallet_id, p_company_id, CURRENT_DATE, 'in', 'reserved', r.amount,
       'salary_reserve', r.id,
       'Reserva: ' || COALESCE(r.kind, 'salary') || COALESCE(' — ' || r.note, ''), now());
    v_reserves := v_reserves + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'company_id', p_company_id,
    'payments_synced', v_payments,
    'payouts_synced', v_payouts,
    'reserves_synced', v_reserves
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.refresh_wallet_ledger(UUID) TO authenticated, service_role;

-- ---------------------------------------------------------------------
-- 8) Triggers: mantêm o ledger sincronizado sem depender da tela aberta.
--    São best-effort no mesmo sentido do gatilho de repasse: se o refresh
--    falhar, o pagamento/repasse em si já foi persistido; a tela da
--    carteira chama refresh_wallet_ledger() ao carregar e regulariza.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_wallet_ledger_trigger()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.refresh_wallet_ledger(OLD.company_id);
    RETURN OLD;
  END IF;
  PERFORM public.refresh_wallet_ledger(NEW.company_id);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_booking_payments_wallet_sync ON public.booking_payments;
CREATE TRIGGER trg_booking_payments_wallet_sync
AFTER UPDATE OF status ON public.booking_payments
FOR EACH ROW
WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION public.sync_wallet_ledger_trigger();

DROP TRIGGER IF EXISTS trg_autonomous_payouts_wallet_sync ON public.autonomous_payouts;
CREATE TRIGGER trg_autonomous_payouts_wallet_sync
AFTER INSERT OR UPDATE OF status ON public.autonomous_payouts
FOR EACH ROW
EXECUTE FUNCTION public.sync_wallet_ledger_trigger();

DROP TRIGGER IF EXISTS trg_wallet_reserves_sync ON public.wallet_reserves;
CREATE TRIGGER trg_wallet_reserves_sync
AFTER INSERT OR UPDATE OR DELETE ON public.wallet_reserves
FOR EACH ROW
EXECUTE FUNCTION public.sync_wallet_ledger_trigger();

NOTIFY pgrst, 'reload schema';
