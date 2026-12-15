-- =====================================================================
-- 2272: PONTO — trava contra ajuste duplicado por clique repetido.
-- Teste do Luis em 14/12/2026: o botão de ajuste não dava retorno
-- visual, ele clicou várias vezes e a mesma anulação foi gravada
-- 14 vezes em menos de um segundo, sujando a trilha de auditoria.
-- A tela agora trava o botão enquanto envia; esta migration é a
-- segunda trava, no servidor: ajuste idêntico (mesmo colaborador,
-- data, tipo, registro, horário corrigido e motivo) repetido em
-- até 15 segundos retorna o ajuste já gravado, sem duplicar.
-- Deploy manual via Supabase SQL editor (NÃO aplicar pelo app).
-- =====================================================================

CREATE OR REPLACE FUNCTION public.hr_time_clock_adjust_punch(
  p_company_id UUID,
  p_employee_id UUID,
  p_work_date DATE,
  p_adjustment_type TEXT,
  p_punch_type TEXT,
  p_corrected_punched_at TIMESTAMPTZ,
  p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_punch public.hr_time_clock_punches%ROWTYPE;
  v_adjustment_id UUID;
  v_existing_id UUID;
  v_existing_punch_id UUID;
BEGIN
  IF NOT public.hr_time_clock_can_manage(p_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para ajustar ponto.';
  END IF;
  IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN
    RAISE EXCEPTION 'Informe o motivo do ajuste.';
  END IF;
  IF public.hr_time_clock_is_period_closed(p_company_id, p_work_date) THEN
    RAISE EXCEPTION 'Período fechado: reabra o período para ajustar.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.employees
    WHERE id = p_employee_id AND company_id = p_company_id
  ) THEN
    RAISE EXCEPTION 'Colaborador não encontrado nesta empresa.';
  END IF;

  -- Trava de clique repetido: mesmo ajuste em até 15 segundos
  -- retorna o já gravado em vez de duplicar a auditoria.
  SELECT a.id, a.punch_id INTO v_existing_id, v_existing_punch_id
  FROM public.hr_time_clock_adjustments a
  WHERE a.company_id = p_company_id
    AND a.employee_id = p_employee_id
    AND a.work_date = p_work_date
    AND a.adjustment_type = p_adjustment_type
    AND a.punch_type = p_punch_type
    AND a.reason = trim(p_reason)
    AND (
      a.corrected_punched_at =
        CASE WHEN p_adjustment_type = 'void_punch' THEN NULL
             ELSE p_corrected_punched_at END
      OR (
        a.corrected_punched_at IS NULL
        AND CASE WHEN p_adjustment_type = 'void_punch' THEN NULL
                 ELSE p_corrected_punched_at END IS NULL
      )
    )
    AND a.created_at > now() - interval '15 seconds'
  ORDER BY a.created_at DESC
  LIMIT 1;
  IF v_existing_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'ok', true, 'adjustment_id', v_existing_id,
      'punch_id', v_existing_punch_id, 'duplicate', true
    );
  END IF;

  SELECT * INTO v_punch FROM public.hr_time_clock_punches
  WHERE employee_id = p_employee_id AND work_date = p_work_date AND punch_type = p_punch_type;

  IF p_adjustment_type = 'add_punch' THEN
    IF FOUND THEN
      RAISE EXCEPTION 'Já existe registro deste tipo no dia; corrija o horário ou anule.';
    END IF;
    IF p_corrected_punched_at IS NULL THEN
      RAISE EXCEPTION 'Informe o horário do registro adicionado.';
    END IF;
    INSERT INTO public.hr_time_clock_punches (
      company_id, employee_id, device_id, punch_type, punched_at, work_date,
      selfie_path, source, created_by
    ) VALUES (
      p_company_id, p_employee_id, NULL, p_punch_type, p_corrected_punched_at,
      p_work_date, NULL, 'manual', auth.uid()
    )
    RETURNING * INTO v_punch;
    INSERT INTO public.hr_time_clock_adjustments (
      company_id, employee_id, work_date, punch_id, adjustment_type, punch_type,
      original_punched_at, corrected_punched_at, reason, created_by
    ) VALUES (
      p_company_id, p_employee_id, p_work_date, v_punch.id, 'add_punch', p_punch_type,
      NULL, p_corrected_punched_at, trim(p_reason), auth.uid()
    )
    RETURNING id INTO v_adjustment_id;
  ELSIF p_adjustment_type IN ('correct_time', 'void_punch') THEN
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Registro não encontrado para ajustar.';
    END IF;
    IF p_adjustment_type = 'correct_time' AND p_corrected_punched_at IS NULL THEN
      RAISE EXCEPTION 'Informe o horário corrigido.';
    END IF;
    INSERT INTO public.hr_time_clock_adjustments (
      company_id, employee_id, work_date, punch_id, adjustment_type, punch_type,
      original_punched_at, corrected_punched_at, reason, created_by
    ) VALUES (
      p_company_id, p_employee_id, p_work_date, v_punch.id, p_adjustment_type, p_punch_type,
      v_punch.punched_at,
      CASE WHEN p_adjustment_type = 'correct_time' THEN p_corrected_punched_at END,
      trim(p_reason), auth.uid()
    )
    RETURNING id INTO v_adjustment_id;
  ELSE
    RAISE EXCEPTION 'Tipo de ajuste inválido.';
  END IF;

  PERFORM public.hr_time_clock_refresh_summary_day(p_employee_id, p_work_date);
  RETURN jsonb_build_object('ok', true, 'adjustment_id', v_adjustment_id, 'punch_id', v_punch.id);
END;
$$;

NOTIFY pgrst, 'reload schema';
