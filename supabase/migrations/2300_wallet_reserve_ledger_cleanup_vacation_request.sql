-- 2300: correções do teste de Luis em 21/12/2026.
-- 1) Extrato da carteira: cada sincronização de reservas de salário
--    apagava e recriava as reservas com ids novos, mas os lançamentos
--    antigos do extrato (ligados aos ids velhos) nunca eram apagados.
--    Resultado: vários "salários" por funcionário com valores de
--    sincronizações diferentes e saldo reservado inflado. Agora o
--    refresh apaga todos os lançamentos de reserva da empresa antes
--    de recriar só os das reservas ativas (valor atual por
--    funcionário), e esta migration limpa os órfãos já acumulados.
-- 2) Férias: colaborador não pede pelo sistema (pede pessoalmente ao
--    responsável, que repassa ao setor responsável). Revoga as
--    policies de pedido/cancelamento pelo próprio funcionário; a
--    pré-programação continua só pelo RH (policy de gestão intacta).
-- Idempotente.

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

  -- (g) Reservas ativas. Apaga TODOS os lançamentos de reserva da
  -- empresa antes de recriar: a sincronização de salários apaga e
  -- recria as reservas com ids novos, e apagar só pelos ids atuais
  -- deixava os lançamentos antigos acumulando no extrato (vários
  -- "salários" por funcionário, inflando o saldo reservado).
  DELETE FROM public.wallet_ledger_entries
  WHERE company_id = p_company_id AND source_type = 'salary_reserve';
  FOR r IN
    SELECT id, wallet_id, amount, kind, note
    FROM public.wallet_reserves
    WHERE company_id = p_company_id AND active = true
  LOOP
    INSERT INTO public.wallet_ledger_entries
      (wallet_id, company_id, entry_date, direction, category, amount,
       source_type, source_id, description, occurred_at)
    VALUES
      (r.wallet_id, p_company_id, CURRENT_DATE, 'in', 'reserved', r.amount,
       'salary_reserve', r.id,
       'Reserva de salário (valor atual)' || COALESCE(' — ' || r.note, ''), now());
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

CREATE OR REPLACE FUNCTION public.hr_sync_salary_reserves(p_company_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company_wallet UUID;
  v_count INT := 0;
  v_total NUMERIC(12,2) := 0;
  r RECORD;
  v_base NUMERIC(12,2);
  v_additionals NUMERIC(12,2);
  v_gross NUMERIC(12,2);
BEGIN
  IF p_company_id IS NULL THEN
    RAISE EXCEPTION 'p_company_id é obrigatório';
  END IF;
  IF NOT (
    public.user_can_admin_company_org(auth.uid(), p_company_id)
    OR public.user_has_company_permission(p_company_id, 'hr.manage_employees')
    OR public.user_has_company_permission(p_company_id, 'finance.manage')
  ) THEN
    RAISE EXCEPTION 'Sem permissão para sincronizar reservas de salário.';
  END IF;

  -- Garante que a carteira da empresa existe (cria se preciso).
  PERFORM public.refresh_wallet_ledger(p_company_id);
  SELECT id INTO v_company_wallet FROM public.wallets
  WHERE company_id = p_company_id AND owner_type = 'company' AND employee_id IS NULL;
  IF v_company_wallet IS NULL THEN
    RAISE EXCEPTION 'Carteira da empresa não encontrada.';
  END IF;

  DELETE FROM public.wallet_reserves
  WHERE company_id = p_company_id AND kind = 'salary' AND active = true;

  FOR r IN
    SELECT e.id, e.name, e.base_salary_override,
           e.org_group_id, e.org_position_id, e.org_function_id,
           g.base_salary AS group_base
    FROM public.employees e
    LEFT JOIN public.company_groups g ON g.id = e.org_group_id
    WHERE e.company_id = p_company_id
      AND e.employee_type = 'fixo'
      AND e.is_active IS NOT FALSE
      AND (e.termination_effective_date IS NULL OR e.termination_effective_date >= CURRENT_DATE)
  LOOP
    -- Override substitui só a base da categoria; adicionais somam.
    v_base := COALESCE(r.base_salary_override, r.group_base);
    IF v_base IS NULL THEN
      CONTINUE; -- sem base configurada: sem salário, sem reserva.
    END IF;
    SELECT COALESCE(SUM(a.value), 0) INTO v_additionals
    FROM public.hr_salary_additionals a
    WHERE a.company_id = p_company_id
      AND a.active = true
      AND (
        (a.scope = 'group'    AND a.scope_id = r.org_group_id)
        OR (a.scope = 'position' AND a.scope_id = r.org_position_id)
        OR (a.scope = 'function' AND a.scope_id = r.org_function_id)
        OR (a.scope = 'employee' AND a.scope_id = r.id)
      );
    v_gross := v_base + v_additionals;
    IF v_gross <= 0 THEN
      CONTINUE;
    END IF;
    INSERT INTO public.wallet_reserves
      (wallet_id, company_id, kind, amount, note, active, created_by)
    VALUES
      (v_company_wallet, p_company_id, 'salary', v_gross,
       'Salário mensal — ' || r.name, true, auth.uid());
    v_count := v_count + 1;
    v_total := v_total + v_gross;
  END LOOP;

  -- Extrato reflete na hora só o valor atual de cada funcionário.
  PERFORM public.refresh_wallet_ledger(p_company_id);

  RETURN jsonb_build_object(
    'company_id', p_company_id,
    'employees_synced', v_count,
    'total_reserved', v_total
  );
END;
$$;


GRANT EXECUTE ON FUNCTION public.hr_sync_salary_reserves(UUID) TO authenticated, service_role;

-- Limpeza única dos lançamentos de reserva órfãos já acumulados
-- (ids de reservas que a sincronização já apagou/recriou).
DELETE FROM public.wallet_ledger_entries e
WHERE e.source_type = 'salary_reserve'
  AND NOT EXISTS (
    SELECT 1 FROM public.wallet_reserves r
    WHERE r.id = e.source_id AND r.active = true
  );

-- Férias só pelo responsável/RH: sem pedido nem cancelamento pelo
-- próprio funcionário no sistema.
DROP POLICY IF EXISTS employee_vacations_own_request ON public.employee_vacations;
DROP POLICY IF EXISTS employee_vacations_own_cancel ON public.employee_vacations;

NOTIFY pgrst, 'reload schema';
