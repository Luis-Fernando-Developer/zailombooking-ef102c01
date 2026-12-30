-- 2405: reserva de ferias na carteira da empresa, por funcionario.
-- Antes: so existia reserva do salario mensal (kind='salary'); ferias
-- (dias + 1/3 + FGTS) nao entravam nas obrigacoes, entao o livre/saque
-- ignorava o que a empresa ja deve de ferias acumuladas.
-- Agora: hr_sync_vacation_reserves cria 1 reserva kind='vacation' por
-- funcionario fixo (sem dono/socio, mesma elegibilidade do salario):
--   dias devidos = periodos aquisitivos completos x 30
--                + meses do periodo em curso x 2,5 (proporcional)
--                - dias ja pagos/gozados (descanso + vendidos)
--   valor = dias devidos x (bruto/30) x 4/3 (ferias + 1/3) x 1,08 (FGTS)
-- INSS/IRRF do funcionario sao desconto dentro do bruto, nao custo extra.
-- INSS patronal nao entra: nao ha aliquota configurada no sistema.
-- Ferias programadas e ainda nao pagas continuam devidas (reserva fica);
-- ao marcar a folha de ferias como paga (status paid/taken), a proxima
-- sincronizacao baixa os dias e a reserva cai sozinha. O pagamento da
-- folha de ferias ja nasce 2 dias antes do inicio (HrPayrollRuns).

BEGIN;

-- kind='vacation' na check de wallet_reserves (nome pode variar no vivo).
DO $$
DECLARE c RECORD;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.wallet_reserves'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%kind%'
  LOOP
    EXECUTE format('ALTER TABLE public.wallet_reserves DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE public.wallet_reserves
  ADD CONSTRAINT wallet_reserves_kind_check
  CHECK (kind IN ('salary','vacation','bill','partner','other'));

CREATE OR REPLACE FUNCTION public.hr_sync_vacation_reserves(p_company_id UUID)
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
  v_admission DATE;
  v_months INT;
  v_days_owed NUMERIC(10,2);
  v_amount NUMERIC(12,2);
BEGIN
  IF p_company_id IS NULL THEN
    RAISE EXCEPTION 'p_company_id e obrigatorio';
  END IF;
  IF NOT (
    public.user_can_admin_company_org(auth.uid(), p_company_id)
    OR public.user_has_company_permission(p_company_id, 'hr.manage_employees')
    OR public.user_has_company_permission(p_company_id, 'finance.manage')
    OR public.user_has_company_permission(p_company_id, 'finance.view')
  ) THEN
    RAISE EXCEPTION 'Sem permissao para sincronizar reservas de ferias.';
  END IF;

  PERFORM public.refresh_wallet_ledger(p_company_id);
  SELECT id INTO v_company_wallet FROM public.wallets
  WHERE company_id = p_company_id AND owner_type = 'company' AND employee_id IS NULL;
  IF v_company_wallet IS NULL THEN
    RAISE EXCEPTION 'Carteira da empresa nao encontrada.';
  END IF;

  DELETE FROM public.wallet_reserves
  WHERE company_id = p_company_id AND kind = 'vacation' AND active = true;

  FOR r IN
    SELECT e.id, e.name, e.base_salary_override,
           e.org_group_id, e.org_position_id, e.org_function_id,
           e.admission_date, e.created_at,
           g.base_salary AS group_base
    FROM public.employees e
    LEFT JOIN public.company_groups g ON g.id = e.org_group_id
    WHERE e.company_id = p_company_id
      AND e.employee_type = 'fixo'
      AND COALESCE(e.role::text, '') <> 'owner'
      AND e.is_active IS NOT FALSE
      AND (e.termination_effective_date IS NULL OR e.termination_effective_date >= CURRENT_DATE)
      AND NOT EXISTS (
        SELECT 1 FROM public.company_partners p
        WHERE p.company_id = p_company_id
          AND p.active IS NOT FALSE
          AND (
            p.employee_id = e.id
            OR (p.user_id IS NOT NULL AND e.user_id IS NOT NULL AND p.user_id = e.user_id)
            OR (NULLIF(btrim(lower(COALESCE(p.email, ''))), '') IS NOT NULL
                AND lower(btrim(COALESCE(p.email, ''))) = lower(btrim(COALESCE(e.email, ''))))
          )
      )
  LOOP
    v_base := COALESCE(r.base_salary_override, r.group_base);
    IF v_base IS NULL THEN CONTINUE; END IF;
    SELECT COALESCE(SUM(a.value), 0) INTO v_additionals
    FROM public.hr_salary_additionals a
    WHERE a.company_id = p_company_id AND a.active = true
      AND (
        (a.scope = 'group'    AND a.scope_id = r.org_group_id)
        OR (a.scope = 'position' AND a.scope_id = r.org_position_id)
        OR (a.scope = 'function' AND a.scope_id = r.org_function_id)
        OR (a.scope = 'employee' AND a.scope_id = r.id)
      );
    v_gross := v_base + v_additionals;
    IF v_gross <= 0 THEN CONTINUE; END IF;

    v_admission := COALESCE(r.admission_date, r.created_at::date);
    IF v_admission IS NULL OR v_admission > CURRENT_DATE THEN CONTINUE; END IF;
    v_months := (EXTRACT(YEAR FROM age(CURRENT_DATE, v_admission))::int * 12)
              + EXTRACT(MONTH FROM age(CURRENT_DATE, v_admission))::int;
    v_days_owed := (v_months / 12) * 30 + (v_months % 12) * 2.5;
    SELECT v_days_owed - COALESCE(SUM(v.days + COALESCE(v.sold_days, 0)), 0)
      INTO v_days_owed
    FROM public.employee_vacations v
    WHERE v.company_id = p_company_id AND v.employee_id = r.id
      AND v.status IN ('paid', 'taken');
    IF v_days_owed <= 0 THEN CONTINUE; END IF;

    v_amount := round((v_days_owed * (v_gross / 30) * 4 / 3) * 1.08, 2);
    IF v_amount <= 0 THEN CONTINUE; END IF;
    INSERT INTO public.wallet_reserves
      (wallet_id, company_id, kind, amount, note, active, created_by)
    VALUES
      (v_company_wallet, p_company_id, 'vacation', v_amount,
       'Ferias acumuladas (' || trim(to_char(v_days_owed, 'FM999990.0')) || ' dias + 1/3 + FGTS) - ' || r.name,
       true, auth.uid());
    v_count := v_count + 1;
    v_total := v_total + v_amount;
  END LOOP;

  PERFORM public.refresh_wallet_ledger(p_company_id);
  RETURN jsonb_build_object(
    'company_id', p_company_id,
    'employees_synced', v_count,
    'total_reserved', v_total
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.hr_sync_vacation_reserves(UUID) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
