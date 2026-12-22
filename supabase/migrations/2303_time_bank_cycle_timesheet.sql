-- 2303 — Ciclo de compensação/pagamento do banco de horas e folha
-- de ponto por funcionário.
--
-- O saldo usa o MESMO corte de apuração da folha
-- (company_payroll_settings.apuration_cut_day; NULL = mês fechado) e
-- ganha uma defasagem em meses: saldo apurado na competência C fica
-- disponível para compensar/pagar na folha de C + defasagem.
-- Exemplo (corte dia 15, defasagem 1): 01/12–15/12 apura em 12/2026
-- e entra na folha de 01/2027; 16/12–31/12 apura em 01/2027 e entra
-- na folha de 02/2027. Ciclo dia 5 a dia 4 = corte dia 4.
--
-- Cada crédito guarda competência de apuração e folha-alvo gravadas
-- na sincronização: mudar a configuração depois NÃO move crédito já
-- apurado, e saldo de uma folha não entra de novo na seguinte.
-- A folha de ponto em si não precisa de tabela nova: lê os resumos
-- diários do ponto e este extrato (RLS já existente dos dois).

-- A coluna de corte já existe desde a 2278 com este nome
-- (apuration_cut_day, conferido no banco vivo); o IF NOT EXISTS
-- abaixo só garante a presença antes de qualquer uso nesta
-- migration, sem criar coluna duplicada.
ALTER TABLE public.company_payroll_settings
  ADD COLUMN IF NOT EXISTS apuration_cut_day INTEGER
    CHECK (apuration_cut_day IS NULL OR apuration_cut_day BETWEEN 1 AND 28),
  ADD COLUMN IF NOT EXISTS time_bank_lag_months INTEGER NOT NULL DEFAULT 1;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'company_payroll_settings_time_bank_lag_check') THEN
    ALTER TABLE public.company_payroll_settings
      ADD CONSTRAINT company_payroll_settings_time_bank_lag_check
      CHECK (time_bank_lag_months BETWEEN 0 AND 2);
  END IF;
  -- Corte de apuração em qualquer dia 1–28 (antes a tela oferecia
  -- 15/20/25; 28 é o teto para fevereiro nunca estourar a janela).
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'company_payroll_settings_apuration_cut_check') THEN
    ALTER TABLE public.company_payroll_settings
      ADD CONSTRAINT company_payroll_settings_apuration_cut_check
      CHECK (apuration_cut_day IS NULL OR apuration_cut_day BETWEEN 1 AND 28);
  END IF;
END $$;

ALTER TABLE public.hr_time_bank_entries
  ADD COLUMN IF NOT EXISTS apuration_year INTEGER,
  ADD COLUMN IF NOT EXISTS apuration_month INTEGER,
  ADD COLUMN IF NOT EXISTS target_year INTEGER,
  ADD COLUMN IF NOT EXISTS target_month INTEGER;

CREATE INDEX IF NOT EXISTS idx_hr_time_bank_target
  ON public.hr_time_bank_entries (company_id, employee_id, target_year, target_month);

-- Competência de apuração de uma data pelo corte da empresa.
CREATE OR REPLACE FUNCTION public.hr_time_bank_apuration_competence(
  p_date DATE,
  p_cut_day INTEGER
)
RETURNS DATE
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_cut_day IS NULL OR EXTRACT(DAY FROM p_date) <= p_cut_day
      THEN date_trunc('month', p_date)::date
    ELSE (date_trunc('month', p_date) + INTERVAL '1 month')::date
  END;
$$;

-- Backfill: crédito antigo sem folha-alvo recebe a da regra vigente
-- na aplicação desta migration. Crédito já carimbado nunca muda.
WITH backfill AS (
  SELECT
    b.id,
    public.hr_time_bank_apuration_competence(b.entry_date, ps.apuration_cut_day) AS comp,
    COALESCE(ps.time_bank_lag_months, 1) AS lag_months
  FROM public.hr_time_bank_entries b
  JOIN public.company_payroll_settings ps
    ON ps.company_id = b.company_id
  WHERE b.kind = 'credit'
    AND b.target_year IS NULL
)
UPDATE public.hr_time_bank_entries b
SET apuration_year = EXTRACT(YEAR FROM backfill.comp)::int,
    apuration_month = EXTRACT(MONTH FROM backfill.comp)::int,
    target_year = EXTRACT(YEAR FROM backfill.comp + (backfill.lag_months || ' months')::interval)::int,
    target_month = EXTRACT(MONTH FROM backfill.comp + (backfill.lag_months || ' months')::interval)::int
FROM backfill
WHERE b.id = backfill.id;

-- Sincronização atualizada: carimba competência e folha-alvo do
-- crédito novo; crédito existente atualiza minutos/vencimento, mas
-- mantém a folha-alvo original (configuração nova não move o já
-- apurado). Idempotente por funcionário+dia, como na 2302.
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
  v_cut_day INTEGER;
  v_lag INTEGER;
  v_count INTEGER;
BEGIN
  IF NOT public.hr_can_manage_payroll(p_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para gerenciar o banco de horas desta empresa';
  END IF;
  SELECT COALESCE(time_bank_compensation_months, 6),
         apuration_cut_day,
         COALESCE(time_bank_lag_months, 1)
    INTO v_months, v_cut_day, v_lag
  FROM public.company_payroll_settings WHERE company_id = p_company_id;
  v_months := COALESCE(v_months, 6);
  v_lag := LEAST(2, GREATEST(0, COALESCE(v_lag, 1)));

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
    company_id, employee_id, entry_date, kind, minutes, source, source_ref,
    reason, expires_at, apuration_year, apuration_month, target_year, target_month
  )
  SELECT
    s.company_id, s.employee_id, s.work_date, 'credit', s.overtime_minutes,
    'time_clock', s.work_date::text, 'Hora extra do ponto (setor em banco de horas)',
    (s.work_date + (v_months || ' months')::interval)::date,
    EXTRACT(YEAR FROM c.comp)::int,
    EXTRACT(MONTH FROM c.comp)::int,
    EXTRACT(YEAR FROM c.comp + (v_lag || ' months')::interval)::int,
    EXTRACT(MONTH FROM c.comp + (v_lag || ' months')::interval)::int
  FROM public.hr_time_clock_daily_summaries s,
       LATERAL (SELECT public.hr_time_bank_apuration_competence(s.work_date, v_cut_day) AS comp) c
  WHERE s.company_id = p_company_id
    AND s.work_date BETWEEN p_from AND p_to
    AND s.overtime_pay_mode = 'bank'
    AND s.overtime_minutes > 0
  ON CONFLICT (employee_id, source, source_ref) WHERE source_ref IS NOT NULL
  DO UPDATE SET
    minutes = EXCLUDED.minutes,
    expires_at = EXCLUDED.expires_at,
    apuration_year = COALESCE(public.hr_time_bank_entries.apuration_year, EXCLUDED.apuration_year),
    apuration_month = COALESCE(public.hr_time_bank_entries.apuration_month, EXCLUDED.apuration_month),
    target_year = COALESCE(public.hr_time_bank_entries.target_year, EXCLUDED.target_year),
    target_month = COALESCE(public.hr_time_bank_entries.target_month, EXCLUDED.target_month),
    updated_at = now();

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

GRANT EXECUTE ON FUNCTION public.hr_time_bank_sync(UUID, DATE, DATE) TO authenticated;

COMMENT ON COLUMN public.company_payroll_settings.time_bank_lag_months IS
  'Defasagem em meses entre a competência de apuração do saldo do banco de horas e a folha-alvo em que ele fica disponível para compensar/pagar (0 a 2).';
COMMENT ON COLUMN public.hr_time_bank_entries.target_year IS
  'Ano da folha-alvo do crédito (apuração + defasagem vigente no fechamento; não muda com configuração nova).';
