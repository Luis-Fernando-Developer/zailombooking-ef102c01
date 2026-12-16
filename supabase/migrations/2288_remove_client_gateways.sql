-- =====================================================================
-- 2288 - Limpeza do motor antigo de gateways de clientes
-- Decisão de Luis em 2026-12-16: sem empresas reais no sistema, os
-- gateways de pagamento de clientes (Asaas/Mercado Pago/Stripe/
-- Pagar.me) e o motor de repasse que dependia deles são removidos.
-- O Zailom Pay é o único caminho de recebimento dos clientes, com
-- repasse para a chave PIX cadastrada (2287). A assinatura das
-- empresas continua no Asaas e NÃO é tocada aqui.
--
-- Reversível no sentido de estrutura: as colunas apagadas podem ser
-- recriadas vazias; os valores de teste guardados nelas (chaves de
-- gateway de teste, cartões salvos de teste, repasses de teste fora
-- do Zailom Pay) são descartados de propósito. Nenhuma tabela com
-- histórico financeiro real é apagada: booking_payments,
-- autonomous_payouts e a carteira/ledger continuam.
--
-- Ordem interna: primeiro as funções que liam as colunas antigas são
-- recriadas sem elas, só depois as colunas caem.
-- Idempotente o bastante; sem NULLS NOT DISTINCT / security_invoker.
-- =====================================================================

-- 1) Carteira: recebedor sempre a empresa, repasse sempre
--    empresa -> autônomo (executado pelo Zailom Pay, só registrado).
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
  SELECT autonomous_share_pct
    INTO v_share_pct
  FROM public.company_payment_settings
  WHERE company_id = p_company_id;
  v_share_pct := COALESCE(v_share_pct, 95);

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
    -- Quem recebe: sempre a empresa (o Zailom Pay divide e repassa a
    -- parte do autônomo; o movimento do repasse entra abaixo).
    v_receiver_wallet := v_company_wallet;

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
           status, created_at, paid_at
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

    v_sender_wallet := v_company_wallet;
    v_amount := r.amount_to_employee; -- empresa -> autônomo (via Zailom Pay)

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

-- 2) Trava de escrita sem as colunas de gateway/fluxo antigo.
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
         OR NEW.zailom_pay_account_id IS DISTINCT FROM OLD.zailom_pay_account_id
         OR NEW.zailom_pay_pix_key IS DISTINCT FROM OLD.zailom_pay_pix_key THEN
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

-- 3) Pagamento online ligado passa a se chamar 'zailom_pay'.
UPDATE public.company_payment_settings
SET payment_mode = 'zailom_pay'
WHERE payment_mode = 'own_gateway';

-- 4) Repasses de teste do motor antigo saem; o modo fica só Zailom Pay.
DELETE FROM public.autonomous_payouts WHERE mode <> 'zailom_pay';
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
  CHECK (mode IN ('zailom_pay'));

-- 5) Cartões salvos de gateway de cliente: tabela de teste, removida.
DROP TABLE IF EXISTS public.client_saved_payment_methods;

-- 6) Colunas do motor antigo.
ALTER TABLE public.company_payment_settings
  DROP COLUMN IF EXISTS own_gateway_provider,
  DROP COLUMN IF EXISTS own_gateway_api_key_encrypted,
  DROP COLUMN IF EXISTS payout_flow,
  DROP COLUMN IF EXISTS payout_rule,
  DROP COLUMN IF EXISTS payout_interval_days;

ALTER TABLE public.employee_payment_settings
  DROP COLUMN IF EXISTS provider,
  DROP COLUMN IF EXISTS api_key_encrypted,
  DROP COLUMN IF EXISTS account_name,
  DROP COLUMN IF EXISTS payout_rule,
  DROP COLUMN IF EXISTS payout_interval_days;

ALTER TABLE public.employees
  DROP COLUMN IF EXISTS payout_flow_override;

ALTER TABLE public.autonomous_payouts
  DROP COLUMN IF EXISTS payout_flow;

NOTIFY pgrst, 'reload schema';
