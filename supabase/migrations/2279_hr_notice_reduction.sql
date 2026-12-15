-- =====================================================================
-- 2279 - Redução de jornada do aviso prévio trabalhado (CLT art. 488)
-- Pedido de Luis em 15/12/2026: manual e automática se não definida.
--
-- Escolha do RH (notice_reduction_choice):
--   'auto'            nada definido manualmente -> padrão automático
--   'two_hours'       manual: reduzir 2 horas por dia
--   'last_seven_days' manual: faltar os últimos 7 dias corridos
--   'none'            manual confirmado: sem redução
-- Aplicada (notice_reduction_applied): o que vale de fato no período.
--   auto resolve para 'two_hours' (padrão legal mais comum, mantém o
--   funcionário na escala, saindo 2h mais cedo). Fora do aviso
--   trabalhado, applied fica NULL.
-- Auditoria: choice x applied diz depois se foi manual ou automática.
--
-- Reflexo sem segunda fonte de jornada:
--   - two_hours: hr_time_clock_expected devolve o fim da jornada da
--     escala 2h mais cedo nos dias do período do aviso, então o
--     resumo do ponto não marca saída antecipada nem desconta na
--     folha, e hora extra só conta além da jornada reduzida.
--   - last_seven_days: ausência justificada 'notice_reduction' em
--     employee_absences (como férias); hr_time_clock_expected trata
--     esses dias como folga (sem falta) e a folha não desconta.
--   Salário do período sem desconto pela redução nos dois casos.
-- Idempotente; sem NULLS NOT DISTINCT / security_invoker.
-- =====================================================================

-- 1) Escolha manual x aplicada no desligamento -------------------------
ALTER TABLE public.employee_terminations
  ADD COLUMN IF NOT EXISTS notice_reduction_choice TEXT NOT NULL DEFAULT 'auto'
    CHECK (notice_reduction_choice IN ('auto','two_hours','last_seven_days','none')),
  ADD COLUMN IF NOT EXISTS notice_reduction_applied TEXT
    CHECK (notice_reduction_applied IS NULL
           OR notice_reduction_applied IN ('two_hours','last_seven_days','none')),
  ADD COLUMN IF NOT EXISTS notice_start_date DATE,
  ADD COLUMN IF NOT EXISTS notice_reduction_absence_id UUID
    REFERENCES public.employee_absences(id) ON DELETE SET NULL;

COMMENT ON COLUMN public.employee_terminations.notice_reduction_choice IS
  'Redução do aviso trabalhado escolhida pelo RH (2279): auto = nada definido manualmente, vale o padrão automático de 2h/dia.';
COMMENT ON COLUMN public.employee_terminations.notice_reduction_applied IS
  'Redução que vale de fato no período do aviso (2279); NULL fora do aviso trabalhado.';

-- Desligamentos já registrados sem definição manual: padrão automático.
UPDATE public.employee_terminations
SET notice_start_date = last_work_date - (GREATEST(notice_days, 1) - 1),
    notice_reduction_applied = CASE
      WHEN notice_type = 'worked' THEN 'two_hours' ELSE NULL END
WHERE notice_start_date IS NULL;

-- 2) Ausência justificada dos últimos 7 dias ---------------------------
DO $$
DECLARE
  v_constraint TEXT;
BEGIN
  SELECT conname INTO v_constraint
  FROM pg_constraint
  WHERE conrelid = 'public.employee_absences'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%absence_type%';
  IF v_constraint IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.employee_absences DROP CONSTRAINT %I', v_constraint);
  END IF;
END $$;
ALTER TABLE public.employee_absences
  ADD CONSTRAINT employee_absences_absence_type_check
  CHECK (absence_type IN
    ('vacation','sick_leave','absence','leave','dayoff','notice_reduction'));

-- 3) Jornada esperada do ponto enxerga a redução -----------------------
-- Mesma função da 2270, com dois acréscimos:
--   a) dia coberto por ausência 'notice_reduction' -> folga (FO),
--      sem falta e sem horas esperadas;
--   b) dia do período de aviso trabalhado com redução de 2h/dia ->
--      fim da jornada 2h mais cedo (intervalo que cairia depois do
--      novo fim é descartado, para a sequência do quiosque pular o
--      intervalo nesses dias).
CREATE OR REPLACE FUNCTION public.hr_time_clock_expected(p_employee_id UUID, p_date DATE)
RETURNS TABLE (
  entry_type TEXT,
  start_time TIME,
  end_time TIME,
  break_start TIME,
  break_end TIME
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_entry_type TEXT;
  v_start TIME;
  v_end TIME;
  v_break_start TIME;
  v_break_end TIME;
  v_reduced_end TIME;
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.employee_absences a
    WHERE a.employee_id = p_employee_id
      AND a.absence_type = 'notice_reduction'
      AND p_date BETWEEN a.start_date AND a.end_date
  ) THEN
    RETURN QUERY SELECT 'FO'::text, NULL::time, NULL::time, NULL::time, NULL::time;
    RETURN;
  END IF;

  SELECT se.entry_type::text, se.start_time, se.end_time, se.break_start, se.break_end
    INTO v_entry_type, v_start, v_end, v_break_start, v_break_end
  FROM public.schedule_entries se
  JOIN public.schedules s ON s.id = se.schedule_id
  WHERE se.employee_id = p_employee_id
    AND se.entry_date = p_date
  ORDER BY (s.status IN ('approved', 'partially_approved')) DESC, s.created_at DESC
  LIMIT 1;

  IF v_entry_type = 'T' AND v_start IS NOT NULL AND v_end IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.employee_terminations t
    WHERE t.employee_id = p_employee_id
      AND t.notice_type = 'worked'
      AND t.notice_reduction_applied = 'two_hours'
      AND t.status <> 'cancelled'
      AND p_date BETWEEN COALESCE(t.notice_start_date,
                                  t.last_work_date - (GREATEST(t.notice_days, 1) - 1))
                     AND t.last_work_date
  ) THEN
    v_reduced_end := (v_end - INTERVAL '2 hours')::time;
    -- Só reduz se sobrar jornada depois do início (turno curto demais
    -- mantém o horário da escala; o RH ajusta manualmente).
    IF v_reduced_end > v_start THEN
      v_end := v_reduced_end;
      IF v_break_start IS NOT NULL AND v_break_start >= v_end THEN
        v_break_start := NULL;
        v_break_end := NULL;
      END IF;
    END IF;
  END IF;

  RETURN QUERY SELECT v_entry_type, v_start, v_end, v_break_start, v_break_end;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.hr_time_clock_expected(UUID, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_expected(UUID, DATE) TO service_role;

NOTIFY pgrst, 'reload schema';
