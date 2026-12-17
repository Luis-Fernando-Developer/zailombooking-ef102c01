-- 2293: comissão por serviço prestado para funcionário FIXO.
-- Pedido de Luis (2026-12-17): repasse é só do autônomo; o fixo que
-- atende o público fica preso aos slots e a hora extra dele é curta,
-- enquanto quem não atende pode ficar 2h a mais e ganhar banco de
-- horas. A comissão por setor equilibra: ex. barbeiro fixo R$ 1.800
-- + R$ 2/cliente x 20/dia = R$ 600 no mês.
--
--   company_sector_commission_rules - regra por setor (liga/desliga,
--     modo fixed | pct_service | pct_category_base, valor)
--   hr_service_commissions          - ledger: 1 linha por booking
--     concluído (UNIQUE booking_id), snapshot da regra aplicada.
--     Cancelar/desconcluir reverte (status='reversed'); concluir de
--     novo reativa a MESMA linha. Nunca duplica.
-- Autônomo fica fora: o trigger só grava employee_type='fixo'.

CREATE TABLE IF NOT EXISTS public.company_sector_commission_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  sector_id UUID NOT NULL REFERENCES public.company_sectors(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT false,
  mode TEXT NOT NULL DEFAULT 'fixed'
    CHECK (mode IN ('fixed', 'pct_service', 'pct_category_base')),
  value NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (value >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, sector_id)
);
CREATE INDEX IF NOT EXISTS idx_sector_commission_company
  ON public.company_sector_commission_rules(company_id, sector_id);

CREATE TABLE IF NOT EXISTS public.hr_service_commissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  booking_id UUID NOT NULL UNIQUE REFERENCES public.bookings(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  sector_id UUID REFERENCES public.company_sectors(id) ON DELETE SET NULL,
  service_date DATE NOT NULL,
  service_price NUMERIC(12,2) NOT NULL DEFAULT 0,
  mode TEXT NOT NULL CHECK (mode IN ('fixed', 'pct_service', 'pct_category_base')),
  rule_value NUMERIC(12,2) NOT NULL DEFAULT 0,
  amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reversed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_service_commissions_emp_date
  ON public.hr_service_commissions(company_id, employee_id, service_date)
  WHERE status = 'active';

-- Trigger: booking concluído de fixo com regra ligada no setor dele
-- (funcionário -> categoria -> setor) gera/atualiza a comissão.
CREATE OR REPLACE FUNCTION public.hr_sync_service_commission()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_employee public.employees%ROWTYPE;
  v_sector_id UUID;
  v_category_base NUMERIC;
  v_rule public.company_sector_commission_rules%ROWTYPE;
  v_amount NUMERIC;
BEGIN
  IF NEW.employee_id IS NULL THEN
    UPDATE public.hr_service_commissions
       SET status = 'reversed', updated_at = now()
     WHERE booking_id = NEW.id AND status = 'active';
    RETURN NEW;
  END IF;

  IF lower(coalesce(NEW.booking_status::text, '')) <> 'completed' THEN
    UPDATE public.hr_service_commissions
       SET status = 'reversed', updated_at = now()
     WHERE booking_id = NEW.id AND status = 'active';
    RETURN NEW;
  END IF;

  SELECT * INTO v_employee FROM public.employees WHERE id = NEW.employee_id;
  IF NOT FOUND OR coalesce(v_employee.employee_type, '') <> 'fixo' THEN
    UPDATE public.hr_service_commissions
       SET status = 'reversed', updated_at = now()
     WHERE booking_id = NEW.id AND status = 'active';
    RETURN NEW;
  END IF;

  SELECT g.sector_id, g.base_salary INTO v_sector_id, v_category_base
    FROM public.company_groups g
   WHERE g.id = v_employee.org_group_id;
  IF v_sector_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_rule
    FROM public.company_sector_commission_rules
   WHERE company_id = NEW.company_id AND sector_id = v_sector_id;
  IF NOT FOUND OR NOT v_rule.enabled OR v_rule.value <= 0 THEN
    UPDATE public.hr_service_commissions
       SET status = 'reversed', updated_at = now()
     WHERE booking_id = NEW.id AND status = 'active';
    RETURN NEW;
  END IF;

  v_amount := CASE v_rule.mode
    WHEN 'fixed' THEN round(v_rule.value, 2)
    WHEN 'pct_service' THEN round(coalesce(NEW.price, 0) * v_rule.value / 100, 2)
    ELSE round(coalesce(v_category_base, 0) * v_rule.value / 100, 2)
  END;

  INSERT INTO public.hr_service_commissions
    (company_id, booking_id, employee_id, sector_id, service_date,
     service_price, mode, rule_value, amount, status)
  VALUES
    (NEW.company_id, NEW.id, NEW.employee_id, v_sector_id,
     coalesce(NEW.booking_date, CURRENT_DATE),
     coalesce(NEW.price, 0), v_rule.mode, v_rule.value, v_amount, 'active')
  ON CONFLICT (booking_id) DO UPDATE
     SET employee_id = EXCLUDED.employee_id,
         sector_id = EXCLUDED.sector_id,
         service_date = EXCLUDED.service_date,
         service_price = EXCLUDED.service_price,
         mode = EXCLUDED.mode,
         rule_value = EXCLUDED.rule_value,
         amount = EXCLUDED.amount,
         status = 'active',
         updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_hr_sync_service_commission ON public.bookings;
CREATE TRIGGER trg_hr_sync_service_commission
  AFTER INSERT OR UPDATE OF booking_status, employee_id, price, booking_date
  ON public.bookings
  FOR EACH ROW EXECUTE FUNCTION public.hr_sync_service_commission();

-- RLS: regra segue o padrão das regras de hora extra; ledger o
-- funcionário lê o próprio, RH lê o da empresa. Escrita do ledger é
-- só do trigger (security definer) e do service_role.
ALTER TABLE public.company_sector_commission_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hr_service_commissions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS hr_commission_rules_access ON public.company_sector_commission_rules;
CREATE POLICY hr_commission_rules_access ON public.company_sector_commission_rules
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));
DROP POLICY IF EXISTS hr_commission_rules_manage ON public.company_sector_commission_rules;
CREATE POLICY hr_commission_rules_manage ON public.company_sector_commission_rules
  FOR ALL TO authenticated
  USING (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  )
  WITH CHECK (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  );

DROP POLICY IF EXISTS hr_service_commissions_read ON public.hr_service_commissions;
CREATE POLICY hr_service_commissions_read ON public.hr_service_commissions
  FOR SELECT TO authenticated
  USING (
    public.hr_can_manage_payroll(company_id)
    OR EXISTS (
      SELECT 1 FROM public.employees e
       WHERE e.id = hr_service_commissions.employee_id
         AND e.user_id = auth.uid()
    )
  );

GRANT SELECT ON public.company_sector_commission_rules,
  public.hr_service_commissions TO authenticated;
GRANT ALL ON public.company_sector_commission_rules,
  public.hr_service_commissions TO service_role;

NOTIFY pgrst, 'reload schema';
