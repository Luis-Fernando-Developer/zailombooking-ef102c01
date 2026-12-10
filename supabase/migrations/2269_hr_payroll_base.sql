-- =====================================================================
-- 2269: RH — base salarial da cadeia, horas extras, pagamento e
-- deduções/benefícios (configuração base da empresa + cadastro de
-- colaboradores). Deploy manual via Supabase SQL editor (NÃO aplicar
-- pelo app). Não usar NULLS NOT DISTINCT nem security_invoker em views
-- (o SQL Editor do Supabase rejeita ambos com erro 42601).
--
-- MAPEAMENTO — reaproveita a estrutura organizacional que já existe
-- (migration 2261), sem duplicar nada:
--   setor     = company_sectors        (já existe)
--   categoria = company_groups         (já existe; "grupo" na tela de
--                                        estrutura organizacional)
--   cargo     = company_group_positions (já existe)
--   função    = company_group_position_functions (NOVA — 4º nível)
--
-- REGRA DO SALÁRIO BASE (cadeia setor → categoria → cargo → função):
--   Cada nível pode ter base_salary (piso daquele nível) e
--   salary_additional (adicional fixo daquele nível).
--   base efetiva = base_salary do nível mais específico que tiver
--   valor (função > cargo > categoria) + soma dos salary_additional
--   dos 3 níveis. Ex.: categoria 1621 + cargo +200 + função +127 = 1948.
--   base_salary_override no funcionário substitui a cadeia inteira
--   (valor próprio dele, registrado como override).
--
-- HORA EXTRA:
--   valor/hora = base efetiva / monthly_hours × (1 + rate_pct/100).
--   A regra é por setor (company_overtime_rules): permite ou não,
--   paga em dinheiro ('money') ou vai para banco de horas ('bank').
--
-- O QUE ESTA MIGRATION CRIA
--   company_group_position_functions - função específica dentro do cargo
--   company_overtime_rules           - regra de hora extra por setor
--   company_payroll_settings         - dias de pagamento (único ou com
--                                        adiantamento) e jornada mensal
--   company_payroll_item_types       - tipos de dedução/benefício da
--                                        empresa (INSS, VT, VA, outros)
--   colunas novas em employees       - org_function_id,
--                                        base_salary_override,
--                                        overtime_hour_value_override
--   hr_sync_salary_reserves()        - sincroniza as reservas de salário
--                                        na carteira (wallet_reserves,
--                                        kind='salary', migration 2268)
--
-- O QUE ESTA MIGRATION NÃO FAZ
--   - Não cria segunda tabela de repasse nem segundo saldo.
--   - Não implementa holerite nem folha processada (só deixa os dados
--     prontos: base, hora extra, deduções/benefícios e reservas).
--   - Não calcula INSS automaticamente na folha (os tipos configurados
--     aqui são a base para a folha futura).
--   - Não altera booking_payments, autonomous_payouts, wallets nem
--     company_payment_settings.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Salário base por nível da cadeia (colunas novas nas tabelas 2261)
-- ---------------------------------------------------------------------
ALTER TABLE public.company_groups
  ADD COLUMN IF NOT EXISTS base_salary NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS salary_additional NUMERIC(12,2) NOT NULL DEFAULT 0;

ALTER TABLE public.company_group_positions
  ADD COLUMN IF NOT EXISTS base_salary NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS salary_additional NUMERIC(12,2) NOT NULL DEFAULT 0;

-- ---------------------------------------------------------------------
-- 2) Funções — 4º nível da cadeia, dentro do cargo
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_group_position_functions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  position_id UUID NOT NULL REFERENCES public.company_group_positions(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  description TEXT,
  base_salary NUMERIC(12,2),
  salary_additional NUMERIC(12,2) NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (position_id, name)
);
CREATE INDEX IF NOT EXISTS idx_hr_functions_position
  ON public.company_group_position_functions(company_id, position_id, position, name);

-- ---------------------------------------------------------------------
-- 3) Regras de horas extras por setor
--    pay_mode 'money' = paga em dinheiro; 'bank' = vai para banco de horas
--    rate_pct = adicional sobre a hora normal (ex.: 50 = hora extra a 150%)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_overtime_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  sector_id UUID NOT NULL REFERENCES public.company_sectors(id) ON DELETE CASCADE,
  allows_overtime BOOLEAN NOT NULL DEFAULT true,
  pay_mode TEXT NOT NULL DEFAULT 'money' CHECK (pay_mode IN ('money', 'bank')),
  rate_pct NUMERIC(5,2) NOT NULL DEFAULT 50 CHECK (rate_pct >= 0 AND rate_pct <= 300),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, sector_id)
);
CREATE INDEX IF NOT EXISTS idx_hr_overtime_company
  ON public.company_overtime_rules(company_id, sector_id);

-- ---------------------------------------------------------------------
-- 4) Configuração de pagamento da empresa (uma linha por empresa)
--    pay_mode 'single'  = pagamento único no mês (pay_day)
--    pay_mode 'advance' = adiantamento (advance_day, advance_pct % do
--                         salário) + pagamento principal (pay_day)
--    monthly_hours      = horas da jornada mensal p/ cálculo da hora
--                         extra (padrão CLT: 220)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_payroll_settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL UNIQUE REFERENCES public.companies(id) ON DELETE CASCADE,
  pay_mode TEXT NOT NULL DEFAULT 'single' CHECK (pay_mode IN ('single', 'advance')),
  advance_day INTEGER CHECK (advance_day IS NULL OR (advance_day BETWEEN 1 AND 28)),
  advance_pct NUMERIC(5,2) NOT NULL DEFAULT 40 CHECK (advance_pct >= 0 AND advance_pct <= 100),
  pay_day INTEGER NOT NULL DEFAULT 5 CHECK (pay_day BETWEEN 1 AND 28),
  monthly_hours INTEGER NOT NULL DEFAULT 220 CHECK (monthly_hours BETWEEN 1 AND 744),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- 5) Tipos de dedução/benefício configuráveis pela empresa
--    kind 'deduction' = desconto (INSS, vale transporte...);
--    kind 'benefit'   = benefício (vale alimentação, auxílio...)
--    calc 'percent'   = % sobre applies_to; 'fixed' = valor fixo em R$
--    applies_to 'base' = sobre o salário base; 'gross' = sobre o bruto
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_payroll_item_types (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  kind TEXT NOT NULL CHECK (kind IN ('deduction', 'benefit')),
  calc TEXT NOT NULL CHECK (calc IN ('percent', 'fixed')),
  value NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (value >= 0),
  applies_to TEXT NOT NULL DEFAULT 'base' CHECK (applies_to IN ('base', 'gross')),
  active BOOLEAN NOT NULL DEFAULT true,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, name, kind)
);
CREATE INDEX IF NOT EXISTS idx_hr_payroll_items_company
  ON public.company_payroll_item_types(company_id, kind, position, name);

-- ---------------------------------------------------------------------
-- 6) Colunas novas no colaborador (employees)
--    org_function_id            = função dele na cadeia
--    base_salary_override       = salário base próprio (substitui a cadeia)
--    overtime_hour_value_override = valor da hora extra próprio
-- ---------------------------------------------------------------------
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS org_function_id UUID,
  ADD COLUMN IF NOT EXISTS base_salary_override NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS overtime_hour_value_override NUMERIC(12,2);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'employees_org_function_fk') THEN
    ALTER TABLE public.employees
      ADD CONSTRAINT employees_org_function_fk
      FOREIGN KEY (org_function_id) REFERENCES public.company_group_position_functions(id) ON DELETE SET NULL;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_employees_org_function
  ON public.employees(company_id, org_function_id);

-- ---------------------------------------------------------------------
-- 7) RLS — mesmo esquema do RH/financeiro: leitura para quem pertence
--    à empresa; escrita só para quem administra RH (hr.manage_employees)
--    ou é dono/admin da empresa (user_has_company_permission já inclui
--    o dono). As colunas de salário de company_groups / positions
--    ganham política de UPDATE no mesmo critério.
-- ---------------------------------------------------------------------
ALTER TABLE public.company_group_position_functions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_overtime_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_payroll_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_payroll_item_types ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS hr_functions_company_access ON public.company_group_position_functions;
CREATE POLICY hr_functions_company_access ON public.company_group_position_functions
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));
DROP POLICY IF EXISTS hr_functions_company_manage ON public.company_group_position_functions;
CREATE POLICY hr_functions_company_manage ON public.company_group_position_functions
  FOR ALL TO authenticated
  USING (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  )
  WITH CHECK (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  );

DROP POLICY IF EXISTS hr_overtime_company_access ON public.company_overtime_rules;
CREATE POLICY hr_overtime_company_access ON public.company_overtime_rules
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));
DROP POLICY IF EXISTS hr_overtime_company_manage ON public.company_overtime_rules;
CREATE POLICY hr_overtime_company_manage ON public.company_overtime_rules
  FOR ALL TO authenticated
  USING (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  )
  WITH CHECK (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  );

DROP POLICY IF EXISTS hr_payroll_settings_company_access ON public.company_payroll_settings;
CREATE POLICY hr_payroll_settings_company_access ON public.company_payroll_settings
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));
DROP POLICY IF EXISTS hr_payroll_settings_company_manage ON public.company_payroll_settings;
CREATE POLICY hr_payroll_settings_company_manage ON public.company_payroll_settings
  FOR ALL TO authenticated
  USING (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  )
  WITH CHECK (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  );

DROP POLICY IF EXISTS hr_payroll_items_company_access ON public.company_payroll_item_types;
CREATE POLICY hr_payroll_items_company_access ON public.company_payroll_item_types
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));
DROP POLICY IF EXISTS hr_payroll_items_company_manage ON public.company_payroll_item_types;
CREATE POLICY hr_payroll_items_company_manage ON public.company_payroll_item_types
  FOR ALL TO authenticated
  USING (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  )
  WITH CHECK (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  );

-- Salário por nível: UPDATE nas tabelas 2261 no mesmo critério de gestão.
DROP POLICY IF EXISTS hr_groups_salary_manage ON public.company_groups;
CREATE POLICY hr_groups_salary_manage ON public.company_groups
  FOR UPDATE TO authenticated
  USING (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  )
  WITH CHECK (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  );
DROP POLICY IF EXISTS hr_positions_salary_manage ON public.company_group_positions;
CREATE POLICY hr_positions_salary_manage ON public.company_group_positions
  FOR UPDATE TO authenticated
  USING (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  )
  WITH CHECK (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  );

GRANT SELECT ON public.company_group_position_functions, public.company_overtime_rules,
  public.company_payroll_settings, public.company_payroll_item_types TO authenticated;
GRANT ALL ON public.company_group_position_functions, public.company_overtime_rules,
  public.company_payroll_settings, public.company_payroll_item_types TO service_role;

-- ---------------------------------------------------------------------
-- 8) hr_sync_salary_reserves(p_company_id)
--    Sincroniza as reservas de salário na carteira (wallet_reserves,
--    kind='salary', migration 2268) a partir dos fixos ativos da empresa.
--    Idempotente: apaga as reservas de salário atuais e recria a partir
--    dos salários efetivos — rodar 2x não duplica. A reserva alimenta a
--    categoria 'reserved' da carteira da empresa e o "disponível para
--    saque" já trava esse valor. Autônomos não entram (recebem por
--    repasse, não por salário).
-- ---------------------------------------------------------------------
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
  v_effective NUMERIC(12,2);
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
           f.base_salary AS f_base, f.salary_additional AS f_add,
           p.base_salary AS p_base, p.salary_additional AS p_add,
           g.base_salary AS g_base, g.salary_additional AS g_add
    FROM public.employees e
    LEFT JOIN public.company_group_position_functions f ON f.id = e.org_function_id
    LEFT JOIN public.company_group_positions p ON p.id = e.org_position_id
    LEFT JOIN public.company_groups g ON g.id = e.org_group_id
    WHERE e.company_id = p_company_id
      AND e.employee_type = 'fixo'
      AND e.is_active IS NOT FALSE
      AND (e.termination_effective_date IS NULL OR e.termination_effective_date >= CURRENT_DATE)
  LOOP
    v_effective := COALESCE(
      r.base_salary_override,
      COALESCE(r.f_base, r.p_base, r.g_base)
        + COALESCE(r.f_add, 0) + COALESCE(r.p_add, 0) + COALESCE(r.g_add, 0)
    );
    IF v_effective IS NULL OR v_effective <= 0 THEN
      CONTINUE; -- sem salário configurado na cadeia: sem reserva.
    END IF;
    INSERT INTO public.wallet_reserves
      (wallet_id, company_id, kind, amount, note, active, created_by)
    VALUES
      (v_company_wallet, p_company_id, 'salary', v_effective,
       'Salário mensal — ' || r.name, true, auth.uid());
    v_count := v_count + 1;
    v_total := v_total + v_effective;
  END LOOP;

  RETURN jsonb_build_object(
    'company_id', p_company_id,
    'employees_synced', v_count,
    'total_reserved', v_total
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.hr_sync_salary_reserves(UUID) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
