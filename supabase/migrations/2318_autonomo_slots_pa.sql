-- 2318: autônomo fora da escala dos fixos, sem ficar sem agenda.
-- Auditoria 2026-12-23: a tela de disponibilidade do autônomo
-- (employee_availability) existia, mas ninguém lia — slots exigiam
-- escala aprovada de fixo e o PA exigia ponto que autônomo não bate.
--
--   1) get_available_slots ganha ramo autônomo (patch cirúrgico
--      sobre a definição viva 2204 + 2250 + 2292, mesmo padrão da
--      2292): lê employee_availability do dia (início, fim,
--      intervalo), sem escala aprovada nem schedule_entries.
--      Mantém empresa aberta (business_hours, com a janela
--      open_time/close_time limitando a disponibilidade),
--      blocked_slots, agendamentos, holds, duração e antecedência.
--      Sem disponibilidade no dia = folga = zero slots
--      (reason 'autonomous_unavailable'). Fixo: exatamente como está.
--      Vale para cliente, manual, remarcação e realocação, que já
--      passam por esta RPC / is_slot_available.
--   2) Intervalo do autônomo bloqueia slot (v_brk_s/v_brk_e) e o
--      alerta de conflito lê a disponibilidade (front); o intervalo
--      não encolhe (regra 2296).
--   3) PA do autônomo sem ponto: escolher o PA é a presença dele;
--      pausa libera, fim do dia libera (service_point_release).
--      Fixo continua exigindo ponto antes do PA. Um PA por pessoa
--      e uma pessoa por PA: índices únicos da 2297, sem mudança.
--   4) Nada de regra de fixo no autônomo: sem escala, ponto, banco
--      de horas, tolerância ou comissão nesta migration.
-- Idempotente. Sem NULLS NOT DISTINCT nem security_invoker.

-- ------------------------------------------------------------------
-- 1) get_available_slots: ramo autônomo por patch na definição viva
-- ------------------------------------------------------------------
DO $$
DECLARE
  v_def TEXT;
  v_marker_sched TEXT := '  SELECT EXISTS (' || chr(10)
                      || '    SELECT 1 FROM public.schedules s';
  v_marker_brk TEXT := '  v_brk_e := v_entry.break_end;';
  v_marker_eb TEXT := 'AND b.weekdays @> ARRAY[v_dow]';
  v_branch TEXT := $branch$  -- [2318] Autônomo: a agenda dele é a disponibilidade que ele
  -- mesmo cadastra (employee_availability), não a escala dos
  -- fixos. Sem disponibilidade no dia é folga: zero slots.
  IF coalesce(v_emp.employee_type, '') = 'autonomo' THEN
    SELECT ea.start_time, ea.end_time, ea.break_start, ea.break_end
      INTO v_start, v_end, v_brk_s, v_brk_e
      FROM public.employee_availability ea
     WHERE ea.company_id = p_company
       AND ea.employee_id = p_employee
       AND ea.available_date = p_date
     LIMIT 1;
    IF NOT FOUND OR v_start IS NULL OR v_end IS NULL OR v_end <= v_start THEN
      RETURN QUERY SELECT NULL::TIME, 'autonomous_unavailable'::TEXT; RETURN;
    END IF;
    -- Intervalo só vale inteiro e dentro do dia; metade de
    -- intervalo não bloqueia nem encolhe nada.
    IF v_brk_s IS NULL OR v_brk_e IS NULL OR v_brk_e <= v_brk_s THEN
      v_brk_s := NULL;
      v_brk_e := NULL;
    END IF;
    -- Empresa aberta manda: a disponibilidade é limitada à janela
    -- de funcionamento do dia (a trava de dia fechado já rodou).
    SELECT bh.open_time, bh.close_time INTO v_cur, v_slot_end
      FROM public.business_hours bh
     WHERE bh.company_id = p_company
       AND bh.day_of_week = v_dow
       AND coalesce(bh.is_open, TRUE) = TRUE
     LIMIT 1;
    IF FOUND AND v_cur IS NOT NULL AND v_slot_end IS NOT NULL
       AND v_slot_end > v_cur THEN
      IF v_start < v_cur THEN v_start := v_cur; END IF;
      IF v_end > v_slot_end THEN v_end := v_slot_end; END IF;
    END IF;
    IF v_end <= v_start THEN
      RETURN QUERY SELECT NULL::TIME, 'autonomous_unavailable'::TEXT; RETURN;
    END IF;
  ELSE
$branch$;
BEGIN
  SELECT pg_get_functiondef(
    'public.get_available_slots(uuid,uuid,uuid,date,boolean)'::regprocedure
  ) INTO v_def;

  IF position('[2318]' IN v_def) > 0 THEN
    RETURN;  -- já aplicada (rodar de novo não duplica o ramo)
  END IF;

  IF position(v_marker_sched IN v_def) = 0
     OR position(v_marker_sched IN substring(
          v_def FROM position(v_marker_sched IN v_def)
                      + length(v_marker_sched))) > 0
     OR position(v_marker_brk IN v_def) = 0
     OR position(v_marker_brk IN substring(
          v_def FROM position(v_marker_brk IN v_def)
                      + length(v_marker_brk))) > 0
     OR position(v_marker_eb IN v_def) = 0 THEN
    RAISE EXCEPTION 'Não foi possível localizar os trechos de escala/intervalo em get_available_slots; nenhuma alteração de slots foi aplicada. Conferir a definição viva e inserir o ramo autônomo (employee_availability) antes da checagem de escala publicada.';
  END IF;

  -- Ramo autônomo antes da checagem de escala; o ELSE abraça todo
  -- o bloco do fixo até a leitura do intervalo da entry.
  v_def := replace(v_def, v_marker_sched, v_branch || v_marker_sched);
  v_def := replace(v_def, v_marker_brk,
    v_marker_brk || chr(10) || '  END IF;  -- [2318] fim do ramo fixo');
  -- Intervalo semanal de fixo (employee_breaks) não se aplica ao
  -- autônomo: o intervalo dele é o da disponibilidade do dia.
  v_def := replace(v_def, v_marker_eb,
    v_marker_eb || chr(10)
    || '      AND coalesce(v_emp.employee_type, '''') <> ''autonomo''  -- [2318]');

  EXECUTE v_def;
END $$;

-- ------------------------------------------------------------------
-- 2) is_slot_available: mesma definição da 2292, com o autônomo
--    respeitando a disponibilidade também no caminho de
--    remarcação/realocação (p_ignore_booking), que antes só
--    checava conflito com outro agendamento.
-- ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_slot_available(
  p_company         UUID,
  p_employee        UUID,
  p_service         UUID,
  p_date            DATE,
  p_start           TIME,
  p_ignore_booking  UUID DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_duration INT;
  v_end TIME;
  v_type TEXT;
BEGIN
  SELECT employee_type INTO v_type
    FROM public.employees
   WHERE id = p_employee AND company_id = p_company;

  -- [2292] Plantão noturno de fixo não é horário de atendimento.
  -- Autônomo não tem entry: a trava não se aplica a ele.
  IF coalesce(v_type, '') <> 'autonomo' AND EXISTS (
    SELECT 1
      FROM (
        SELECT se.end_day_offset, se.start_time, se.end_time
          FROM public.schedule_entries se
          JOIN public.schedules s ON s.id = se.schedule_id
         WHERE se.employee_id = p_employee
           AND se.entry_date  = p_date
           AND s.tenant_id    = p_company
           AND s.status IN ('approved', 'partially_approved')
         ORDER BY se.updated_at DESC
         LIMIT 1
      ) e
     WHERE coalesce(e.end_day_offset, 0) = 1
        OR (e.start_time IS NOT NULL AND e.end_time IS NOT NULL
            AND e.end_time < e.start_time)
  ) THEN
    RETURN FALSE;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.get_available_slots(p_company, p_employee, p_service, p_date) gs
     WHERE gs.slot = p_start
  ) THEN
    RETURN TRUE;
  END IF;

  IF p_ignore_booking IS NULL THEN
    RETURN FALSE;
  END IF;

  SELECT coalesce(duration_minutes, 30)
    INTO v_duration
    FROM public.services
   WHERE id = p_service
     AND company_id = p_company;

  IF v_duration IS NULL THEN
    RETURN FALSE;
  END IF;

  v_end := (p_start::INTERVAL + (v_duration || ' min')::INTERVAL)::TIME;

  -- [2318] Remarcar/realocar autônomo: o horário precisa caber na
  -- disponibilidade do dia, fora do intervalo dele e com a empresa
  -- aberta — ignorar o agendamento antigo não libera o resto.
  IF coalesce(v_type, '') = 'autonomo' AND NOT EXISTS (
    SELECT 1
      FROM public.employee_availability ea
      JOIN public.business_hours bh
        ON bh.company_id = p_company
       AND bh.day_of_week = EXTRACT(DOW FROM p_date)::INT
       AND coalesce(bh.is_open, TRUE) = TRUE
     WHERE ea.company_id = p_company
       AND ea.employee_id = p_employee
       AND ea.available_date = p_date
       AND p_start >= ea.start_time
       AND v_end <= ea.end_time
       AND (bh.open_time IS NULL OR bh.close_time IS NULL
            OR bh.close_time <= bh.open_time
            OR (p_start >= bh.open_time AND v_end <= bh.close_time))
       AND (ea.break_start IS NULL OR ea.break_end IS NULL
            OR ea.break_end <= ea.break_start
            OR NOT (p_start < ea.break_end AND v_end > ea.break_start))
  ) THEN
    RETURN FALSE;
  END IF;

  RETURN NOT EXISTS (
    SELECT 1
      FROM public.bookings bk
     WHERE bk.company_id = p_company
       AND bk.employee_id = p_employee
       AND bk.booking_date = p_date
       AND bk.id <> p_ignore_booking
       AND lower(coalesce(bk.booking_status::TEXT, '')) NOT IN ('cancelled','canceled','rejected','no_show')
       AND (p_start, v_end) OVERLAPS (
             ((bk.start_time AT TIME ZONE 'America/Sao_Paulo'))::TIME,
             coalesce(
               ((bk.end_time AT TIME ZONE 'America/Sao_Paulo'))::TIME,
               (((bk.start_time AT TIME ZONE 'America/Sao_Paulo'))::TIME
                  + (coalesce(bk.duration_minutes, 30) || ' min')::INTERVAL)
             )
           )
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.is_slot_available(UUID, UUID, UUID, DATE, TIME, UUID)
  TO authenticated, anon, service_role;

-- ------------------------------------------------------------------
-- 3) PA do autônomo: presença nasce da escolha, sem ponto.
--    service_point_claim recriada a partir da 2297 (corrigindo a
--    referência p_id/p_company do arquivo, que não existem na
--    assinatura) com o desvio do autônomo antes da trava de ponto.
-- ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.service_point_claim(
  p_service_point_id UUID, p_employee_id UUID DEFAULT NULL)
RETURNS public.service_point_employees
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_point public.service_points%ROWTYPE;
  v_employee UUID;
  v_today DATE := public.service_point_today();
  v_state TEXT;
  v_type TEXT;
  v_current public.service_point_employees%ROWTYPE;
  v_result public.service_point_employees%ROWTYPE;
BEGIN
  SELECT * INTO v_point FROM public.service_points
   WHERE id = p_service_point_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ponto de atendimento não encontrado.';
  END IF;
  IF NOT v_point.is_active THEN
    RAISE EXCEPTION 'Este ponto de atendimento está desativado.';
  END IF;

  v_employee := public.service_point_resolve_employee(
    v_point.company_id, p_employee_id);

  SELECT employee_type INTO v_type
    FROM public.employees WHERE id = v_employee;

  -- [2318] Autônomo não bate ponto: escolher o PA ao chegar é a
  -- presença dele. Fixo continua só depois da entrada, fora de
  -- intervalo/saída.
  IF coalesce(v_type, '') <> 'autonomo' THEN
    v_state := public.service_point_clock_state(v_employee, v_today);
    IF v_state = 'not_arrived' THEN
      RAISE EXCEPTION 'Bata o ponto de entrada antes de escolher o ponto de atendimento.';
    ELSIF v_state = 'on_break' THEN
      RAISE EXCEPTION 'Você está em intervalo. Ao voltar, escolha um ponto de atendimento livre.';
    ELSIF v_state = 'left' THEN
      RAISE EXCEPTION 'Você já bateu a saída de hoje.';
    END IF;
  END IF;

  SELECT * INTO v_current
    FROM public.service_point_employees
   WHERE employee_id = v_employee AND work_date = v_today AND status = 'active';
  IF FOUND AND v_current.service_point_id = v_point.id THEN
    RETURN v_current;
  END IF;
  IF FOUND THEN
    PERFORM public.service_point_do_release(v_employee, v_today, 'replaced');
  END IF;

  BEGIN
    INSERT INTO public.service_point_employees
      (company_id, employee_id, service_point_id, service_point_name, work_date)
    VALUES
      (v_point.company_id, v_employee, v_point.id, v_point.name, v_today)
    RETURNING * INTO v_result;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'Este ponto de atendimento acabou de ser ocupado. Escolha outro.';
  END;
  RETURN v_result;
END;
$$;

GRANT EXECUTE ON FUNCTION public.service_point_claim(UUID, UUID) TO authenticated;

-- Sync com o ponto não derruba PA de autônomo: ele não tem ponto
-- para sincronizar; quem libera é a pausa, o fim do dia ou o gestor.
CREATE OR REPLACE FUNCTION public.service_point_sync_with_clock(
  p_company UUID, p_employee UUID, p_work_date DATE)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_state TEXT;
  v_reason TEXT;
  v_type TEXT;
BEGIN
  IF p_work_date <> public.service_point_today() THEN RETURN; END IF;
  SELECT employee_type INTO v_type
    FROM public.employees WHERE id = p_employee;
  IF coalesce(v_type, '') = 'autonomo' THEN RETURN; END IF;
  v_state := public.service_point_clock_state(p_employee, p_work_date);
  IF v_state = 'working' THEN RETURN; END IF;
  v_reason := CASE v_state
    WHEN 'on_break' THEN 'break_start'
    WHEN 'left' THEN 'clock_out'
    ELSE 'clock_in_voided'
  END;
  PERFORM public.service_point_do_release(p_employee, p_work_date, v_reason);
  UPDATE public.employee_temporary_pauses
     SET ended_at = now(), updated_at = now()
   WHERE employee_id = p_employee
     AND work_date = p_work_date
     AND ended_at IS NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.service_point_sync_with_clock(UUID, UUID, DATE) FROM PUBLIC;

-- Pausa do autônomo libera o PA (ele sai do lugar; ao voltar,
-- escolhe um livre). A do fixo continua sem liberar nem chamar.
CREATE OR REPLACE FUNCTION public.temporary_pause_start(
  p_company_id UUID,
  p_employee_id UUID DEFAULT NULL,
  p_reason TEXT DEFAULT NULL)
RETURNS public.employee_temporary_pauses
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_employee UUID;
  v_today DATE := public.service_point_today();
  v_state TEXT;
  v_type TEXT;
  v_result public.employee_temporary_pauses%ROWTYPE;
BEGIN
  v_employee := public.service_point_resolve_employee(p_company_id, p_employee_id);
  SELECT employee_type INTO v_type
    FROM public.employees WHERE id = v_employee;
  IF coalesce(v_type, '') <> 'autonomo' THEN
    v_state := public.service_point_clock_state(v_employee, v_today);
    IF v_state <> 'working' THEN
      RAISE EXCEPTION 'Pausa temporária só depois de bater a entrada e fora do intervalo.';
    END IF;
  END IF;

  SELECT * INTO v_result FROM public.employee_temporary_pauses
   WHERE employee_id = v_employee AND work_date = v_today AND ended_at IS NULL;
  IF FOUND THEN RETURN v_result; END IF;

  BEGIN
    INSERT INTO public.employee_temporary_pauses
      (company_id, employee_id, work_date, reason, created_by)
    VALUES
      (p_company_id, v_employee, v_today,
       nullif(trim(coalesce(p_reason, '')), ''), auth.uid())
    RETURNING * INTO v_result;
  EXCEPTION WHEN unique_violation THEN
    SELECT * INTO v_result FROM public.employee_temporary_pauses
     WHERE employee_id = v_employee AND work_date = v_today AND ended_at IS NULL;
  END;

  IF coalesce(v_type, '') = 'autonomo' THEN
    PERFORM public.service_point_do_release(v_employee, v_today, 'manual');
  END IF;
  RETURN v_result;
END;
$$;

GRANT EXECUTE ON FUNCTION public.temporary_pause_start(UUID, UUID, TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';
