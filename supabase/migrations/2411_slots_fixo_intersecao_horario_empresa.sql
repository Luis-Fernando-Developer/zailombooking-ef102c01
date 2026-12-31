-- 2411 — Slot do fixo é a interseção escala × horário da empresa.
-- Regra (Luis, 31/12/2026): slot é atendimento ao cliente; quem manda
-- é o horário de funcionamento. Funcionário escalado fora dele
-- (trabalho interno) só gera slot dentro da janela da empresa,
-- parcial conforme o passo configurado (ex.: entra 17h, empresa
-- fecha 18h, passo 30min => 17:00 e 17:30, se o serviço couber).
-- O autônomo já era recortado assim desde a 2320; o fixo só tinha
-- a trava de dia fechado e vazava slot antes da abertura/depois do
-- fechamento. Plantão noturno continua sem slot (2292).
-- Idempotente: se o marcador [2411] já estiver na função, não mexe.
-- Aborta se a âncora não casar com a definição viva.

BEGIN;

DO $$
DECLARE
  v_def TEXT;
  v_anchor TEXT := '  v_start := v_entry.start_time;' || chr(10) ||
                   '  v_end   := v_entry.end_time;' || chr(10) ||
                   '  v_brk_s := v_entry.break_start;' || chr(10) ||
                   '  v_brk_e := v_entry.break_end;' || chr(10) ||
                   '  END IF;  -- [2320] fim do ramo fixo';
  v_new TEXT := '  v_start := v_entry.start_time;' || chr(10) ||
                '  v_end   := v_entry.end_time;' || chr(10) ||
                '  v_brk_s := v_entry.break_start;' || chr(10) ||
                '  v_brk_e := v_entry.break_end;' || chr(10) ||
                '  -- [2411] Empresa aberta manda: escala do fixo recortada' || chr(10) ||
                '  -- à janela de funcionamento do dia (interseção).' || chr(10) ||
                '  SELECT bh.open_time, bh.close_time INTO v_cur, v_slot_end' || chr(10) ||
                '    FROM public.business_hours bh' || chr(10) ||
                '   WHERE bh.company_id = p_company' || chr(10) ||
                '     AND bh.day_of_week = v_dow' || chr(10) ||
                '     AND coalesce(bh.is_open, TRUE) = TRUE' || chr(10) ||
                '   LIMIT 1;' || chr(10) ||
                '  IF FOUND AND v_cur IS NOT NULL AND v_slot_end IS NOT NULL' || chr(10) ||
                '     AND v_slot_end > v_cur THEN' || chr(10) ||
                '    IF v_start < v_cur THEN v_start := v_cur; END IF;' || chr(10) ||
                '    IF v_end > v_slot_end THEN v_end := v_slot_end; END IF;' || chr(10) ||
                '  END IF;' || chr(10) ||
                '  IF v_end <= v_start THEN' || chr(10) ||
                '    RETURN QUERY SELECT NULL::TIME, ''outside_business_hours''::TEXT; RETURN;' || chr(10) ||
                '  END IF;' || chr(10) ||
                '  END IF;  -- [2320] fim do ramo fixo';
BEGIN
  v_def := pg_get_functiondef(
    'public.get_available_slots(uuid,uuid,uuid,date,boolean)'::regprocedure);
  IF position('[2411]' IN v_def) > 0 THEN
    RAISE NOTICE '2411: get_available_slots ja corrigida, nada a fazer';
  ELSIF position(v_anchor IN v_def) = 0 THEN
    RAISE EXCEPTION '2411: ancora do ramo fixo nao encontrada em get_available_slots, parar';
  ELSE
    EXECUTE replace(v_def, v_anchor, v_new);
  END IF;
END $$;

-- Irmã: is_slot_available no caminho de remarcar/realocar
-- (p_ignore_booking) não pode liberar horário fora do
-- funcionamento para fixo; autônomo já tinha a trava na 2320.
DO $$
DECLARE
  v_def TEXT;
  v_anchor TEXT := '  v_end := (p_start::INTERVAL + (v_duration || '' min'')::INTERVAL)::TIME;' || chr(10);
  v_new TEXT := '  v_end := (p_start::INTERVAL + (v_duration || '' min'')::INTERVAL)::TIME;' || chr(10) ||
                chr(10) ||
                '  -- [2411] Fora do horário de funcionamento não é slot,' || chr(10) ||
                '  -- nem remarcando/realocando.' || chr(10) ||
                '  IF EXISTS (' || chr(10) ||
                '    SELECT 1 FROM public.business_hours bh' || chr(10) ||
                '     WHERE bh.company_id = p_company' || chr(10) ||
                '       AND bh.day_of_week = EXTRACT(DOW FROM p_date)::INT' || chr(10) ||
                '       AND coalesce(bh.is_open, TRUE) = TRUE' || chr(10) ||
                '       AND bh.open_time IS NOT NULL AND bh.close_time IS NOT NULL' || chr(10) ||
                '       AND bh.close_time > bh.open_time' || chr(10) ||
                '       AND (p_start < bh.open_time OR v_end > bh.close_time)' || chr(10) ||
                '  ) THEN' || chr(10) ||
                '    RETURN FALSE;' || chr(10) ||
                '  END IF;' || chr(10);
BEGIN
  v_def := pg_get_functiondef(
    'public.is_slot_available(uuid,uuid,uuid,date,time,uuid)'::regprocedure);
  IF position('[2411]' IN v_def) > 0 THEN
    RAISE NOTICE '2411: is_slot_available ja corrigida, nada a fazer';
  ELSIF position(v_anchor IN v_def) = 0 THEN
    RAISE EXCEPTION '2411: ancora nao encontrada em is_slot_available, parar';
  ELSE
    EXECUTE replace(v_def, v_anchor, v_new);
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
