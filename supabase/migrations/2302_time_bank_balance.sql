-- 2302 — Banco de horas com saldo e extrato auditável.
-- Crédito nasce do resumo diário do ponto (setor com regra 'bank'),
-- sincronizado de forma idempotente por funcionário+data+origem.
-- Compensação é lançamento do RH. Saldo positivo na rescisão é pago
-- pela folha (front); aqui fica o extrato e as travas.

ALTER TABLE public.company_payroll_settings
  ADD COLUMN IF NOT EXISTS time_bank_compensation_months INTEGER NOT NULL DEFAULT 6,
  ADD COLUMN IF NOT EXISTS time_bank_allow_negative BOOLEAN NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'company_payroll_settings_time_bank_months_check') THEN
    ALTER TABLE public.company_payroll_settings
      ADD CONSTRAINT company_payroll_settings_time_bank_months_check
      CHECK (time_bank_compensation_months BETWEEN 1 AND 12);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.hr_time_bank_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  entry_date DATE NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('credit', 'compensation', 'payout', 'adjustment')),
  minutes INTEGER NOT NULL CHECK (minutes <> 0),
  source TEXT NOT NULL DEFAULT 'manual',
  source_ref TEXT,
  reason TEXT,
  expires_at DATE,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Idempotência: um crédito por funcionário+dia do ponto.
CREATE UNIQUE INDEX IF NOT EXISTS idx_hr_time_bank_source_unique
  ON public.hr_time_bank_entries (employee_id, source, source_ref)
  WHERE source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_hr_time_bank_company_employee
  ON public.hr_time_bank_entries (company_id, employee_id, entry_date);

ALTER TABLE public.hr_time_bank_entries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS hr_time_bank_select ON public.hr_time_bank_entries;
CREATE POLICY hr_time_bank_select ON public.hr_time_bank_entries
  FOR SELECT TO authenticated
  USING (
    public.hr_can_manage_payroll(company_id)
    OR EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.id = employee_id AND e.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS hr_time_bank_manage ON public.hr_time_bank_entries;
CREATE POLICY hr_time_bank_manage ON public.hr_time_bank_entries
  FOR ALL TO authenticated
  USING (public.hr_can_manage_payroll(company_id))
  WITH CHECK (public.hr_can_manage_payroll(company_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.hr_time_bank_entries TO authenticated;
GRANT ALL ON public.hr_time_bank_entries TO service_role;

-- Sincroniza créditos do ponto no período: cria/atualiza o crédito de
-- cada dia com hora extra em banco e remove crédito cujo resumo mudou
-- (deixou de ser banco ou zerou). Recalcular não duplica.
CREATE OR REPLACE FUNCTION public.hr_time_bank_sync(
  p_company_id UUID,
  p_from DATE,
  p_to DATE
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_months INTEGER;
  v_count INTEGER;
BEGIN
  IF NOT public.hr_can_manage_payroll(p_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para gerenciar o banco de horas desta empresa';
  END IF;
  SELECT COALESCE(time_bank_compensation_months, 6) INTO v_months
  FROM public.company_payroll_settings WHERE company_id = p_company_id;
  v_months := COALESCE(v_months, 6);

  DELETE FROM public.hr_time_bank_entries b
  WHERE b.company_id = p_company_id
    AND b.source = 'time_clock'
    AND b.entry_date BETWEEN p_from AND p_to
    AND NOT EXISTS (
      SELECT 1 FROM public.hr_time_clock_daily_summaries s
      WHERE s.company_id = b.company_id
        AND s.employee_id = b.employee_id
        AND s.work_date = b.entry_date
        AND s.overtime_pay_mode = 'bank'
        AND s.overtime_minutes > 0
    );

  INSERT INTO public.hr_time_bank_entries (
    company_id, employee_id, entry_date, kind, minutes, source, source_ref, reason, expires_at
  )
  SELECT
    s.company_id, s.employee_id, s.work_date, 'credit', s.overtime_minutes,
    'time_clock', s.work_date::text, 'Hora extra do ponto (setor em banco de horas)',
    (s.work_date + (v_months || ' months')::interval)::date
  FROM public.hr_time_clock_daily_summaries s
  WHERE s.company_id = p_company_id
    AND s.work_date BETWEEN p_from AND p_to
    AND s.overtime_pay_mode = 'bank'
    AND s.overtime_minutes > 0
  ON CONFLICT (employee_id, source, source_ref) WHERE source_ref IS NOT NULL
  DO UPDATE SET
    minutes = EXCLUDED.minutes,
    expires_at = EXCLUDED.expires_at,
    updated_at = now();

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

GRANT EXECUTE ON FUNCTION public.hr_time_bank_sync(UUID, DATE, DATE) TO authenticated;

-- Compensação registrada pelo RH, com trava de saldo negativo.
CREATE OR REPLACE FUNCTION public.hr_time_bank_compensate(
  p_company_id UUID,
  p_employee_id UUID,
  p_entry_date DATE,
  p_minutes INTEGER,
  p_reason TEXT
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_balance INTEGER;
  v_allow_negative BOOLEAN;
  v_id UUID;
BEGIN
  IF NOT public.hr_can_manage_payroll(p_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para gerenciar o banco de horas desta empresa';
  END IF;
  IF p_minutes IS NULL OR p_minutes <= 0 THEN
    RAISE EXCEPTION 'Informe quantos minutos serão compensados';
  END IF;
  IF p_reason IS NULL OR length(trim(p_reason)) = 0 THEN
    RAISE EXCEPTION 'Informe o motivo da compensação';
  END IF;
  SELECT COALESCE(SUM(minutes), 0) INTO v_balance
  FROM public.hr_time_bank_entries
  WHERE company_id = p_company_id AND employee_id = p_employee_id;
  SELECT COALESCE(time_bank_allow_negative, false) INTO v_allow_negative
  FROM public.company_payroll_settings WHERE company_id = p_company_id;
  IF NOT COALESCE(v_allow_negative, false) AND p_minutes > v_balance THEN
    RAISE EXCEPTION 'Compensação maior que o saldo do banco de horas (% minutos)', v_balance;
  END IF;
  INSERT INTO public.hr_time_bank_entries (
    company_id, employee_id, entry_date, kind, minutes, source, source_ref, reason, created_by
  ) VALUES (
    p_company_id, p_employee_id, p_entry_date, 'compensation', -p_minutes,
    'manual', gen_random_uuid()::text, trim(p_reason), auth.uid()
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.hr_time_bank_compensate(UUID, UUID, DATE, INTEGER, TEXT) TO authenticated;

COMMENT ON TABLE public.hr_time_bank_entries IS
  'Extrato do banco de horas: crédito do ponto, compensação do RH, pagamento do saldo. Saldo = soma de minutes.';
