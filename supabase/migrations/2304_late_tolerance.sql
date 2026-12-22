-- =====================================================================
-- 2304 — Tolerância de atraso separada da tolerância de hora extra
--
-- Até aqui havia uma tolerância só (overtime_tolerance_minutes), e
-- ela era aplicada a atraso e saída antecipada no resumo do ponto —
-- a hora extra em si não tinha tolerância nenhuma. A tela chamava o
-- campo de "tolerância de hora extra", o que confundia.
--
-- Agora são duas, configuráveis na jornada da empresa:
--   late_tolerance_minutes: atraso na entrada, retorno de intervalo
--     e saída antecipada só contam além dela (excedente).
--   overtime_tolerance_minutes: tempo além da jornada só vira hora
--     extra além dela (excedente).
-- Padrão 5 min nas duas. Linhas existentes nascem com a tolerância
-- de atraso igual à que já valia para atraso, sem mudar resumo
-- fechado: resumo antigo não recalcula sozinho, a regra nova vale
-- para batida nova e recálculo explícito.
-- =====================================================================

ALTER TABLE public.company_work_journey_settings
  ADD COLUMN IF NOT EXISTS late_tolerance_minutes INTEGER;

-- Preserva o comportamento vigente de cada empresa na estreia:
-- quem tinha tolerância X para atraso continua com X. Só preenche
-- onde ainda está vazio, então reaplicar não sobrescreve ajuste.
UPDATE public.company_work_journey_settings
   SET late_tolerance_minutes = overtime_tolerance_minutes
 WHERE late_tolerance_minutes IS NULL;

ALTER TABLE public.company_work_journey_settings
  ALTER COLUMN late_tolerance_minutes SET DEFAULT 5,
  ALTER COLUMN late_tolerance_minutes SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'company_work_journey_settings_late_tolerance_check'
  ) THEN
    ALTER TABLE public.company_work_journey_settings
      ADD CONSTRAINT company_work_journey_settings_late_tolerance_check
      CHECK (late_tolerance_minutes BETWEEN 0 AND 60);
  END IF;
END $$;

COMMENT ON COLUMN public.company_work_journey_settings.late_tolerance_minutes IS
  'Tolerância (min) de atraso: entrada, retorno de intervalo e saída antecipada só contam além dela (excedente). Padrão 5.';
COMMENT ON COLUMN public.company_work_journey_settings.overtime_tolerance_minutes IS
  'Tolerância (min) antes de contar hora extra: tempo além da jornada só vira hora extra além dela (excedente). Padrão 5.';

CREATE OR REPLACE FUNCTION public.hr_time_clock_refresh_summary_day(p_employee_id UUID, p_work_date DATE)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company_id UUID;
  v_exp RECORD;
  v_has_expected BOOLEAN := false;
  v_offset INTEGER := 0;          -- [2292] end_day_offset do turno
  v_late_tolerance INTEGER := 5;     -- [2304] tolerância de atraso/saída antecipada
  v_overtime_tolerance INTEGER := 5; -- [2304] tolerância antes de contar hora extra
  v_shift_end_at TIMESTAMPTZ;     -- [2292] fim absoluto do turno
  v_in TIMESTAMPTZ; v_bs TIMESTAMPTZ; v_be TIMESTAMPTZ; v_out TIMESTAMPTZ;
  v_expected_minutes INTEGER;
  v_expected_break_minutes INTEGER := 0;  -- [2292]
  v_worked INTEGER; v_break INTEGER;
  v_late INTEGER := 0; v_early INTEGER := 0; v_overtime INTEGER := 0;
  v_pay_mode TEXT;
  v_status TEXT;
  v_complete BOOLEAN := false;
  v_absent BOOLEAN := false;
  r RECORD;
BEGIN
  SELECT company_id INTO v_company_id FROM public.employees WHERE id = p_employee_id;
  IF v_company_id IS NULL THEN RETURN; END IF;

  SELECT * INTO v_exp FROM public.hr_time_clock_expected(p_employee_id, p_work_date);
  v_has_expected := FOUND AND v_exp.entry_type = 'T'
    AND v_exp.start_time IS NOT NULL AND v_exp.end_time IS NOT NULL;
  -- [2292]
  IF v_has_expected THEN
    v_offset := COALESCE(v_exp.end_day_offset, 0);
    v_shift_end_at := (((p_work_date + v_offset) + v_exp.end_time)
                       AT TIME ZONE 'America/Sao_Paulo');
  END IF;
  SELECT COALESCE(j.late_tolerance_minutes, 5),
         COALESCE(j.overtime_tolerance_minutes, 5)
    INTO v_late_tolerance, v_overtime_tolerance
    FROM public.company_work_journey_settings j
   WHERE j.company_id = v_company_id;
  v_late_tolerance := COALESCE(v_late_tolerance, 5);
  v_overtime_tolerance := COALESCE(v_overtime_tolerance, 5);

  FOR r IN
    SELECT p.punch_type,
           COALESCE(adj.corrected_punched_at, p.punched_at) AS eff_at,
           COALESCE(adj.adjustment_type, '') = 'void_punch' AS voided
    FROM public.hr_time_clock_punches p
    LEFT JOIN LATERAL (
      SELECT a.adjustment_type, a.corrected_punched_at
      FROM public.hr_time_clock_adjustments a
      WHERE a.punch_id = p.id
        AND a.adjustment_type IN ('void_punch', 'correct_time')
      ORDER BY a.created_at DESC
      LIMIT 1
    ) adj ON true
    WHERE p.employee_id = p_employee_id AND p.work_date = p_work_date
  LOOP
    IF r.voided THEN CONTINUE; END IF;
    IF r.punch_type = 'clock_in' THEN v_in := r.eff_at;
    ELSIF r.punch_type = 'break_start' THEN v_bs := r.eff_at;
    ELSIF r.punch_type = 'break_end' THEN v_be := r.eff_at;
    ELSIF r.punch_type = 'clock_out' THEN v_out := r.eff_at;
    END IF;
  END LOOP;

  IF v_has_expected THEN
    -- [2292] Intervalo em minutos absolutos: no plantão que vira o
    -- dia, horário de intervalo menor que o início do turno é do dia
    -- seguinte (01:00-02:00 num turno 19:00-07:00 = 60 min; intervalo
    -- 23:30-00:30 também = 60). No diurno (offset 0) é a conta da
    -- 2270, sem nenhum acréscimo.
    IF v_exp.break_start IS NOT NULL AND v_exp.break_end IS NOT NULL THEN
      v_expected_break_minutes :=
        (EXTRACT(HOUR FROM v_exp.break_end)::int * 60
         + EXTRACT(MINUTE FROM v_exp.break_end)::int
         + CASE WHEN v_offset = 1 AND v_exp.break_end < v_exp.start_time
                THEN 1440 ELSE 0 END)
        - (EXTRACT(HOUR FROM v_exp.break_start)::int * 60
           + EXTRACT(MINUTE FROM v_exp.break_start)::int
           + CASE WHEN v_offset = 1 AND v_exp.break_start < v_exp.start_time
                  THEN 1440 ELSE 0 END);
    END IF;
    v_expected_minutes := GREATEST(0,
      (EXTRACT(EPOCH FROM (v_exp.end_time - v_exp.start_time)) / 60)::int
      + v_offset * 1440
      - v_expected_break_minutes);
  END IF;

  v_complete := v_in IS NOT NULL AND v_out IS NOT NULL
    AND (v_bs IS NULL OR v_be IS NOT NULL);

  IF v_complete THEN
    v_break := CASE WHEN v_bs IS NOT NULL AND v_be IS NOT NULL
                    THEN GREATEST(0, (EXTRACT(EPOCH FROM (v_be - v_bs)) / 60)::int)
                    ELSE 0 END;
    v_worked := GREATEST(0,
      (EXTRACT(EPOCH FROM (v_out - v_in)) / 60)::int - v_break);
    IF v_has_expected THEN
      -- [2304] Atraso conta só o excedente além da tolerância de
      -- atraso (regra que já existia): atraso de 12 com tolerância 5
      -- registra 7. Vale para entrada e retorno de intervalo.
      v_late := GREATEST(0,
        (EXTRACT(EPOCH FROM (
          v_in - ((p_work_date + v_exp.start_time) AT TIME ZONE 'America/Sao_Paulo')
        )) / 60)::int - v_late_tolerance);
      IF v_be IS NOT NULL AND v_exp.break_end IS NOT NULL THEN
        v_late := v_late + GREATEST(0,
          (EXTRACT(EPOCH FROM (
            v_be - (((p_work_date
              + CASE WHEN v_offset = 1 AND v_exp.break_end < v_exp.start_time
                     THEN 1 ELSE 0 END)
              + v_exp.break_end) AT TIME ZONE 'America/Sao_Paulo')
          )) / 60)::int - v_late_tolerance);
      END IF;
      -- [2292] Fim no dia seguinte quando o plantão vira a meia-noite.
      -- [2304] Saída antecipada usa a tolerância de atraso.
      v_early := GREATEST(0,
        (EXTRACT(EPOCH FROM (v_shift_end_at - v_out)) / 60)::int - v_late_tolerance);
      -- [2304] Hora extra só além da jornada, descontada a tolerância
      -- de hora extra (excedente, mesma regra do atraso).
      v_overtime := GREATEST(0, v_worked - v_expected_minutes - v_overtime_tolerance);
      IF v_overtime > 0 THEN
        SELECT COALESCE(otr.pay_mode, 'money') INTO v_pay_mode
        FROM public.employees e
        LEFT JOIN public.company_groups g ON g.id = e.org_group_id
        LEFT JOIN public.company_overtime_rules otr
          ON otr.company_id = e.company_id AND otr.sector_id = g.sector_id
        WHERE e.id = p_employee_id;
        v_pay_mode := COALESCE(v_pay_mode, 'money');
      END IF;
    END IF;
  END IF;

  IF v_in IS NULL AND v_out IS NULL AND v_bs IS NULL AND v_be IS NULL THEN
    IF NOT v_has_expected THEN
      v_status := 'day_off';
    -- [2292] Falta só com o turno já encerrado (ver cabeçalho da seção).
    ELSIF v_shift_end_at < now() THEN
      v_status := 'absent';
      v_absent := true;
    ELSE
      v_status := 'awaiting';
    END IF;
  ELSIF v_complete THEN
    v_status := CASE WHEN v_has_expected THEN 'complete' ELSE 'no_schedule' END;
  ELSE
    v_status := 'incomplete';
  END IF;

  INSERT INTO public.hr_time_clock_daily_summaries (
    company_id, employee_id, work_date, status,
    clock_in_at, break_start_at, break_end_at, clock_out_at,
    worked_minutes, break_minutes, expected_minutes,
    late_minutes, early_leave_minutes, overtime_minutes, overtime_pay_mode,
    is_complete, is_absent, refreshed_at
  ) VALUES (
    v_company_id, p_employee_id, p_work_date, v_status,
    v_in, v_bs, v_be, v_out,
    CASE WHEN v_complete THEN v_worked END,
    CASE WHEN v_complete THEN v_break END,
    v_expected_minutes,
    v_late, v_early, v_overtime, v_pay_mode,
    v_complete, v_absent, now()
  )
  ON CONFLICT (employee_id, work_date) DO UPDATE SET
    status = EXCLUDED.status,
    clock_in_at = EXCLUDED.clock_in_at,
    break_start_at = EXCLUDED.break_start_at,
    break_end_at = EXCLUDED.break_end_at,
    clock_out_at = EXCLUDED.clock_out_at,
    worked_minutes = EXCLUDED.worked_minutes,
    break_minutes = EXCLUDED.break_minutes,
    expected_minutes = EXCLUDED.expected_minutes,
    late_minutes = EXCLUDED.late_minutes,
    early_leave_minutes = EXCLUDED.early_leave_minutes,
    overtime_minutes = EXCLUDED.overtime_minutes,
    overtime_pay_mode = EXCLUDED.overtime_pay_mode,
    is_complete = EXCLUDED.is_complete,
    is_absent = EXCLUDED.is_absent,
    refreshed_at = now();
END;
$$;

REVOKE EXECUTE ON FUNCTION public.hr_time_clock_refresh_summary_day(UUID, DATE)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_refresh_summary_day(UUID, DATE)
  TO service_role;
