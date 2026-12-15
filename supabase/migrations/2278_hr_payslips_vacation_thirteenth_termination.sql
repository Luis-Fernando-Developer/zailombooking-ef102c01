-- =====================================================================
-- 2278: RH — holerite completo (folha, adiantamento, férias, 13º e
-- rescisão), desenho aprovado por Luis em 15/12/2026
-- (desenho-holerite-booking.md). Deploy manual via Supabase SQL editor.
-- Não usar NULLS NOT DISTINCT nem security_invoker (o SQL Editor
-- rejeita ambos com erro 42601).
--
-- O QUE MUDA
--   - employees: admission_date, dependents_count,
--     uses_transport_voucher e saldo de FGTS informado pelo RH
--     (fgts_balance_reported) para a multa rescisória informativa.
--   - company_payroll_settings: regra de pagamento (N-ésimo dia útil
--     ou dia fixo), período de apuração (mês fechado ou corte),
--     adiantamento sobre a base, VA no líquido ou informativo e
--     datas do 13º dentro da lei.
--   - company_holidays: feriados municipais cadastrados pela empresa
--     (os nacionais são calculados no sistema).
--   - hr_irrf_brackets + hr_irrf_settings: tabela do IRRF por ano,
--     global, com dedução por dependente, desconto simplificado e
--     redutor da Lei 15.270/2025. Seed oficial 2026.
--   - payroll_runs / payslips / payslip_items: folha do mês com
--     ciclo aberta→calculada→disponibilizada→paga (reaberta com
--     motivo gera nova versão), holerite congelado ao disponibilizar
--     e ciência eletrônica do funcionário.
--   - payroll_variable_items: verbas variáveis lançadas pelo RH.
--   - employee_vacations: férias registradas pelo RH, refletidas em
--     employee_absences (vacation) para escala/ponto enxergarem.
--   - employee_terminations: desligamento com tipo, aviso prévio,
--     prazo legal de 10 dias e cálculo rescisório congelado no
--     holerite de rescisão.
--   - Permissão hr.manage_payslips no catálogo (preset rh).
--
-- O QUE ESTA MIGRATION NÃO FAZ
--   - Não paga ninguém (dinheiro continua fora do sistema).
--   - Não implementa eSocial nem assinatura jurídica.
--   - Não altera repasses, carteiras (reserva continua pelo bruto),
--     ponto nem escalas.
--   Rodar de novo não duplica seeds.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Cadastro do funcionário
-- ---------------------------------------------------------------------
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS admission_date DATE,
  ADD COLUMN IF NOT EXISTS dependents_count INTEGER NOT NULL DEFAULT 0
    CHECK (dependents_count >= 0 AND dependents_count <= 30),
  ADD COLUMN IF NOT EXISTS uses_transport_voucher BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS fgts_balance_reported NUMERIC(12,2)
    CHECK (fgts_balance_reported IS NULL OR fgts_balance_reported >= 0);

COMMENT ON COLUMN public.employees.admission_date IS
  'Data de admissão (2278): proporcional do 1º mês, férias e 13º. Obrigatória para folha.';
COMMENT ON COLUMN public.employees.fgts_balance_reported IS
  'Saldo de FGTS informado pelo RH (2278) para multa rescisória informativa; o sistema não tem o histórico de depósitos.';

-- ---------------------------------------------------------------------
-- 2) Configuração da folha da empresa
-- ---------------------------------------------------------------------
ALTER TABLE public.company_payroll_settings
  ADD COLUMN IF NOT EXISTS pay_rule TEXT NOT NULL DEFAULT 'business_day'
    CHECK (pay_rule IN ('business_day', 'fixed_day')),
  ADD COLUMN IF NOT EXISTS pay_business_day INTEGER NOT NULL DEFAULT 5
    CHECK (pay_business_day BETWEEN 1 AND 10),
  ADD COLUMN IF NOT EXISTS apuration_cut_day INTEGER
    CHECK (apuration_cut_day IS NULL OR apuration_cut_day BETWEEN 1 AND 28),
  ADD COLUMN IF NOT EXISTS advance_base TEXT NOT NULL DEFAULT 'base'
    CHECK (advance_base IN ('base', 'gross')),
  ADD COLUMN IF NOT EXISTS meal_voucher_in_net BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS thirteenth_first_month INTEGER NOT NULL DEFAULT 11
    CHECK (thirteenth_first_month BETWEEN 1 AND 11),
  ADD COLUMN IF NOT EXISTS thirteenth_first_day INTEGER NOT NULL DEFAULT 30
    CHECK (thirteenth_first_day BETWEEN 1 AND 30),
  ADD COLUMN IF NOT EXISTS thirteenth_second_month INTEGER NOT NULL DEFAULT 12
    CHECK (thirteenth_second_month BETWEEN 1 AND 12),
  ADD COLUMN IF NOT EXISTS thirteenth_second_day INTEGER NOT NULL DEFAULT 20
    CHECK (thirteenth_second_day BETWEEN 1 AND 28);

COMMENT ON COLUMN public.company_payroll_settings.apuration_cut_day IS
  'NULL = apuração do ponto no mês fechado; dia X = corte de X+1 do mês anterior a X da competência.';

-- Feriados municipais da empresa (nacionais são calculados no sistema).
CREATE TABLE IF NOT EXISTS public.company_holidays (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  holiday_date DATE NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, holiday_date)
);
ALTER TABLE public.company_holidays ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS company_holidays_read ON public.company_holidays;
CREATE POLICY company_holidays_read ON public.company_holidays
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));
DROP POLICY IF EXISTS company_holidays_manage ON public.company_holidays;
CREATE POLICY company_holidays_manage ON public.company_holidays
  FOR ALL TO authenticated
  USING (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  )
  WITH CHECK (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  );
GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_holidays TO authenticated;
GRANT ALL ON public.company_holidays TO service_role;

-- ---------------------------------------------------------------------
-- 3) IRRF progressivo por ano (global, mesmo desenho do INSS)
--    Seed 2026 oficial (Receita Federal, tabelas de 2026; Lei
--    15.191/2025 para as faixas e Lei 15.270/2025 para o redutor):
--      até 2.428,80 isento; 7,5% ded. 182,16; 15% ded. 394,16;
--      22,5% ded. 675,49; 27,5% ded. 908,73.
--      Dependente R$ 189,59; desconto simplificado R$ 607,20.
--      Redutor: rendimento tributável até 5.000 → imposto zero;
--      5.000,01 a 7.350 → 978,62 − 0,133145 × rendimento,
--      limitado ao imposto calculado.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.hr_irrf_brackets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  competence_year INTEGER NOT NULL CHECK (competence_year BETWEEN 2000 AND 2100),
  bracket_order INTEGER NOT NULL CHECK (bracket_order >= 1),
  salary_from NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (salary_from >= 0),
  salary_to NUMERIC(12,2) CHECK (salary_to IS NULL OR salary_to > 0),
  rate NUMERIC(5,2) NOT NULL CHECK (rate >= 0 AND rate <= 100),
  deduction NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (deduction >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (competence_year, bracket_order)
);
CREATE TABLE IF NOT EXISTS public.hr_irrf_settings (
  competence_year INTEGER PRIMARY KEY CHECK (competence_year BETWEEN 2000 AND 2100),
  dependent_deduction NUMERIC(12,2) NOT NULL DEFAULT 189.59,
  simplified_deduction NUMERIC(12,2) NOT NULL DEFAULT 607.20,
  reducer_exempt_up_to NUMERIC(12,2) NOT NULL DEFAULT 5000,
  reducer_up_to NUMERIC(12,2) NOT NULL DEFAULT 7350,
  reducer_base NUMERIC(12,2) NOT NULL DEFAULT 978.62,
  reducer_factor NUMERIC(10,6) NOT NULL DEFAULT 0.133145,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.hr_irrf_brackets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hr_irrf_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS hr_irrf_brackets_read ON public.hr_irrf_brackets;
CREATE POLICY hr_irrf_brackets_read ON public.hr_irrf_brackets
  FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS hr_irrf_brackets_manage ON public.hr_irrf_brackets;
CREATE POLICY hr_irrf_brackets_manage ON public.hr_irrf_brackets
  FOR ALL TO authenticated
  USING (public.hr_can_manage_inss_table())
  WITH CHECK (public.hr_can_manage_inss_table());
DROP POLICY IF EXISTS hr_irrf_settings_read ON public.hr_irrf_settings;
CREATE POLICY hr_irrf_settings_read ON public.hr_irrf_settings
  FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS hr_irrf_settings_manage ON public.hr_irrf_settings;
CREATE POLICY hr_irrf_settings_manage ON public.hr_irrf_settings
  FOR ALL TO authenticated
  USING (public.hr_can_manage_inss_table())
  WITH CHECK (public.hr_can_manage_inss_table());
GRANT SELECT, INSERT, UPDATE, DELETE ON public.hr_irrf_brackets TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.hr_irrf_settings TO authenticated;
GRANT ALL ON public.hr_irrf_brackets TO service_role;
GRANT ALL ON public.hr_irrf_settings TO service_role;

INSERT INTO public.hr_irrf_brackets
  (competence_year, bracket_order, salary_from, salary_to, rate, deduction)
VALUES
  (2026, 1,    0.00, 2428.80,  0.0,   0.00),
  (2026, 2, 2428.81, 2826.65,  7.5, 182.16),
  (2026, 3, 2826.66, 3751.05, 15.0, 394.16),
  (2026, 4, 3751.06, 4664.68, 22.5, 675.49),
  (2026, 5, 4664.69,    NULL, 27.5, 908.73)
ON CONFLICT (competence_year, bracket_order) DO NOTHING;
INSERT INTO public.hr_irrf_settings (competence_year)
VALUES (2026)
ON CONFLICT (competence_year) DO NOTHING;

-- ---------------------------------------------------------------------
-- 4) Permissão de folha/holerite no catálogo
-- ---------------------------------------------------------------------
INSERT INTO public.permissions (code, name, description, module, is_active, sort_order)
VALUES ('hr.manage_payslips', 'Gerenciar folha e holerites',
        'Calcular, disponibilizar e reabrir folhas e holerites', 'rh', true, 9)
ON CONFLICT (code) DO NOTHING;
-- Preset rh recebe a permissão nova, se o preset existir.
INSERT INTO public.permission_preset_items (preset_id, permission_id)
SELECT pp.id, p.id
FROM public.permission_presets pp
JOIN public.permissions p ON p.code = 'hr.manage_payslips'
WHERE pp.code = 'rh'
ON CONFLICT DO NOTHING;

-- Helper: quem gerencia folha nesta empresa.
CREATE OR REPLACE FUNCTION public.hr_can_manage_payroll(p_company_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT public.user_can_admin_company_org(auth.uid(), p_company_id)
      OR public.user_has_company_permission(p_company_id, 'hr.manage_payslips')
      OR public.user_has_company_permission(p_company_id, 'hr.manage_employees');
$$;
GRANT EXECUTE ON FUNCTION public.hr_can_manage_payroll(uuid) TO authenticated;

-- ---------------------------------------------------------------------
-- 5) Folha do mês, holerites congelados e verbas variáveis
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payroll_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN
    ('monthly','advance','vacation','thirteenth_first','thirteenth_second','termination')),
  competence_year INTEGER NOT NULL CHECK (competence_year BETWEEN 2000 AND 2100),
  competence_month INTEGER NOT NULL CHECK (competence_month BETWEEN 1 AND 12),
  apuration_start DATE,
  apuration_end DATE,
  payment_date DATE,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN
    ('open','calculated','published','paid','reopened')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  vacation_id UUID,
  termination_id UUID,
  employee_id UUID REFERENCES public.employees(id) ON DELETE SET NULL,
  reopen_reason TEXT,
  published_by UUID,
  published_at TIMESTAMPTZ,
  paid_at TIMESTAMPTZ,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payroll_runs_company_competence
  ON public.payroll_runs(company_id, competence_year, competence_month, kind);
-- Uma folha mensal e uma de adiantamento por competência/empresa.
CREATE UNIQUE INDEX IF NOT EXISTS idx_payroll_runs_monthly_unique
  ON public.payroll_runs(company_id, competence_year, competence_month)
  WHERE kind = 'monthly';
CREATE UNIQUE INDEX IF NOT EXISTS idx_payroll_runs_advance_unique
  ON public.payroll_runs(company_id, competence_year, competence_month)
  WHERE kind = 'advance';
CREATE UNIQUE INDEX IF NOT EXISTS idx_payroll_runs_thirteenth_unique
  ON public.payroll_runs(company_id, competence_year, kind)
  WHERE kind IN ('thirteenth_first','thirteenth_second');

CREATE TABLE IF NOT EXISTS public.payslips (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES public.payroll_runs(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','superseded')),
  employee_name TEXT NOT NULL,
  registration_number INTEGER,
  chain_label TEXT,
  gross_total NUMERIC(12,2) NOT NULL DEFAULT 0,
  deductions_total NUMERIC(12,2) NOT NULL DEFAULT 0,
  net_total NUMERIC(12,2) NOT NULL DEFAULT 0,
  inss_base NUMERIC(12,2) NOT NULL DEFAULT 0,
  fgts_base NUMERIC(12,2) NOT NULL DEFAULT 0,
  fgts_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  irrf_base NUMERIC(12,2) NOT NULL DEFAULT 0,
  published_at TIMESTAMPTZ,
  acknowledged_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_id, employee_id, version)
);
CREATE INDEX IF NOT EXISTS idx_payslips_employee
  ON public.payslips(employee_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.payslip_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payslip_id UUID NOT NULL REFERENCES public.payslips(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('earning','deduction','benefit','info')),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  reference TEXT,
  amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payslip_items_payslip
  ON public.payslip_items(payslip_id, position);

CREATE TABLE IF NOT EXISTS public.payroll_variable_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES public.payroll_runs(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('earning','deduction')),
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
  taxable BOOLEAN NOT NULL DEFAULT true,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payroll_variable_items_run
  ON public.payroll_variable_items(run_id, employee_id);

ALTER TABLE public.payroll_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payslips ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payslip_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_variable_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS payroll_runs_manage ON public.payroll_runs;
CREATE POLICY payroll_runs_manage ON public.payroll_runs
  FOR ALL TO authenticated
  USING (public.hr_can_manage_payroll(company_id))
  WITH CHECK (public.hr_can_manage_payroll(company_id));
DROP POLICY IF EXISTS payroll_runs_own_read ON public.payroll_runs;
CREATE POLICY payroll_runs_own_read ON public.payroll_runs
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.payslips p
    JOIN public.employees e ON e.id = p.employee_id
    WHERE p.run_id = payroll_runs.id AND p.status = 'published'
      AND e.user_id = auth.uid()
  ));

DROP POLICY IF EXISTS payslips_manage ON public.payslips;
CREATE POLICY payslips_manage ON public.payslips
  FOR ALL TO authenticated
  USING (public.hr_can_manage_payroll(company_id))
  WITH CHECK (public.hr_can_manage_payroll(company_id));
DROP POLICY IF EXISTS payslips_own_read ON public.payslips;
CREATE POLICY payslips_own_read ON public.payslips
  FOR SELECT TO authenticated
  USING (status = 'published' AND EXISTS (
    SELECT 1 FROM public.employees e
    WHERE e.id = payslips.employee_id AND e.user_id = auth.uid()
  ));
-- Ciência eletrônica: o próprio funcionário marca a ciência do
-- holerite publicado dele (só esse update, via RPC abaixo).
CREATE OR REPLACE FUNCTION public.payslip_acknowledge(p_payslip_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  UPDATE public.payslips p
  SET acknowledged_at = COALESCE(p.acknowledged_at, now()), updated_at = now()
  FROM public.employees e
  WHERE p.id = p_payslip_id AND p.status = 'published'
    AND e.id = p.employee_id AND e.user_id = auth.uid();
  RETURN FOUND;
END;
$$;
GRANT EXECUTE ON FUNCTION public.payslip_acknowledge(uuid) TO authenticated;

DROP POLICY IF EXISTS payslip_items_manage ON public.payslip_items;
CREATE POLICY payslip_items_manage ON public.payslip_items
  FOR ALL TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.payslips p
    WHERE p.id = payslip_items.payslip_id
      AND public.hr_can_manage_payroll(p.company_id)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.payslips p
    WHERE p.id = payslip_items.payslip_id
      AND public.hr_can_manage_payroll(p.company_id)
  ));
DROP POLICY IF EXISTS payslip_items_own_read ON public.payslip_items;
CREATE POLICY payslip_items_own_read ON public.payslip_items
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.payslips p
    JOIN public.employees e ON e.id = p.employee_id
    WHERE p.id = payslip_items.payslip_id AND p.status = 'published'
      AND e.user_id = auth.uid()
  ));

DROP POLICY IF EXISTS payroll_variable_items_manage ON public.payroll_variable_items;
CREATE POLICY payroll_variable_items_manage ON public.payroll_variable_items
  FOR ALL TO authenticated
  USING (public.hr_can_manage_payroll(company_id))
  WITH CHECK (public.hr_can_manage_payroll(company_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.payroll_runs TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.payslips TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.payslip_items TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.payroll_variable_items TO authenticated;
GRANT ALL ON public.payroll_runs TO service_role;
GRANT ALL ON public.payslips TO service_role;
GRANT ALL ON public.payslip_items TO service_role;
GRANT ALL ON public.payroll_variable_items TO service_role;

-- ---------------------------------------------------------------------
-- 6) Férias
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.employee_vacations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  acquisition_start DATE NOT NULL,
  acquisition_end DATE NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  days INTEGER NOT NULL CHECK (days BETWEEN 1 AND 30),
  sold_days INTEGER NOT NULL DEFAULT 0 CHECK (sold_days BETWEEN 0 AND 10),
  advance_thirteenth BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN
    ('scheduled','paid','taken','cancelled')),
  absence_id UUID,
  notes TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date)
);
CREATE INDEX IF NOT EXISTS idx_employee_vacations_employee
  ON public.employee_vacations(employee_id, start_date);
ALTER TABLE public.employee_vacations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS employee_vacations_manage ON public.employee_vacations;
CREATE POLICY employee_vacations_manage ON public.employee_vacations
  FOR ALL TO authenticated
  USING (public.hr_can_manage_payroll(company_id)
         OR public.user_has_company_permission(company_id, 'hr.manage_vacations'))
  WITH CHECK (public.hr_can_manage_payroll(company_id)
         OR public.user_has_company_permission(company_id, 'hr.manage_vacations'));
DROP POLICY IF EXISTS employee_vacations_own_read ON public.employee_vacations;
CREATE POLICY employee_vacations_own_read ON public.employee_vacations
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.employees e
    WHERE e.id = employee_vacations.employee_id AND e.user_id = auth.uid()
  ));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.employee_vacations TO authenticated;
GRANT ALL ON public.employee_vacations TO service_role;

-- ---------------------------------------------------------------------
-- 7) Desligamento / rescisão
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.employee_terminations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  termination_type TEXT NOT NULL CHECK (termination_type IN
    ('resignation','dismissal_without_cause','dismissal_with_cause',
     'mutual_agreement','contract_end')),
  last_work_date DATE NOT NULL,
  notice_type TEXT NOT NULL DEFAULT 'worked' CHECK (notice_type IN
    ('worked','indemnified','waived','none')),
  notice_days INTEGER NOT NULL DEFAULT 30 CHECK (notice_days BETWEEN 0 AND 90),
  fgts_balance NUMERIC(12,2) CHECK (fgts_balance IS NULL OR fgts_balance >= 0),
  payment_deadline DATE,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','cancelled')),
  reason TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_employee_terminations_employee
  ON public.employee_terminations(employee_id, last_work_date DESC);
ALTER TABLE public.employee_terminations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS employee_terminations_manage ON public.employee_terminations;
CREATE POLICY employee_terminations_manage ON public.employee_terminations
  FOR ALL TO authenticated
  USING (public.hr_can_manage_payroll(company_id))
  WITH CHECK (public.hr_can_manage_payroll(company_id));
DROP POLICY IF EXISTS employee_terminations_own_read ON public.employee_terminations;
CREATE POLICY employee_terminations_own_read ON public.employee_terminations
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.employees e
    WHERE e.id = employee_terminations.employee_id AND e.user_id = auth.uid()
  ));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.employee_terminations TO authenticated;
GRANT ALL ON public.employee_terminations TO service_role;

NOTIFY pgrst, 'reload schema';
