-- 2320: autônomo fora da escala dos fixos, sem ficar sem agenda.
-- Substitui a 2319_autonomo_slots_pa.sql, que falhou no vivo com
-- ERROR 42P13 (cannot change return type of existing function) e
-- rollback total: nada da 2319 ficou aplicado.
-- Diagnóstico do vivo (2026-12-23): service_point_claim retorna
-- public.service_point_employees, temporary_pause_start retorna
-- public.employee_temporary_pauses, get_available_slots retorna
-- TABLE(slot time, reason text), is_slot_available retorna boolean
-- e service_point_sync_with_clock retorna void. Nenhuma retorna
-- jsonb. Os corpos abaixo são os da 2319, com esses retornos
-- reais; a diferença é que cada função é derrubada antes com
-- DROP FUNCTION IF EXISTS de assinatura exata e recriada, para
-- CREATE OR REPLACE não esbarrar em tipo de retorno divergente.
-- Dependências conferidas no repo: a única view que depende de
-- uma dessas funções é public.bookings_needing_action
-- (is_slot_available, definição da 2044); ela é derrubada antes
-- do DROP da função e recriada logo depois, com o mesmo GRANT.
-- Nenhuma policy, trigger ou outra view usa essas cinco funções;
-- corpos plpgsql que as chamam (ex.: sync com o ponto) não criam
-- dependência e voltam a resolver na recriação, na mesma
-- transação. Grants refeitos após cada recriação.
-- Chamadores conferidos: front (availability.ts, picker de PA,
-- diálogos de remarcação/realocação, alertas de intervalo) e
-- Edge Functions (get-availability, admin-create-booking,
-- public-api) usam os mesmos nomes de parâmetro e leem
-- slot/reason, boolean ou só o erro — contrato inalterado.
-- Regra: slot do autônomo nasce da disponibilidade dele
-- (employee_availability: início, fim, intervalo), limitada ao
-- horário da empresa aberta; blocked_slots, agendamentos, holds,
-- duração e antecedência continuam valendo. Sem disponibilidade
-- no dia = folga = autonomous_unavailable. Intervalo semanal de
-- fixo não se aplica ao autônomo. Remarcação respeita a
-- disponibilidade. PA: autônomo escolhe sem ponto (presença nasce
-- da escolha), pausa libera; fixo continua exigindo ponto.
-- Idempotente. Sem nomes de objetos inexistentes.

BEGIN;

-- ------------------------------------------------------------------
-- 1) get_available_slots com ramo autônomo (corpo completo)
-- ------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_available_slots(UUID, UUID, UUID, DATE, BOOLEAN);

CREATE FUNCTION public.get_available_slots(
  p_company uuid,
  p_employee uuid,
  p_service uuid,
  p_date date,
  p_ignore_min_advance boolean DEFAULT false
)
RETURNS TABLE(slot time without time zone, reason text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_duration   INT;
  v_step       INT := 30;
  v_dow        INT;
  v_emp        public.employees%ROWTYPE;
  v_entry      public.schedule_entries%ROWTYPE;
  v_has_sched  BOOLEAN;
  v_start      TIME;
  v_end        TIME;
  v_brk_s      TIME;
  v_brk_e      TIME;
  v_cur        TIME;
  v_slot_end   TIME;
  v_min_adv    INT := 0;
  v_max_adv    INT := 365;
  v_bs         JSONB;
  v_today      DATE := (NOW() AT TIME ZONE 'America/Sao_Paulo')::DATE;
  v_now_t      TIME := (NOW() AT TIME ZONE 'America/Sao_Paulo')::TIME;

  v_bk_s       TIME[] := ARRAY[]::TIME[];
  v_bk_e       TIME[] := ARRAY[]::TIME[];
  v_bl_s       TIME[] := ARRAY[]::TIME[];
  v_bl_e       TIME[] := ARRAY[]::TIME[];
  v_eb_s       TIME[] := ARRAY[]::TIME[];
  v_eb_e       TIME[] := ARRAY[]::TIME[];
  v_hold_s     TIME[] := ARRAY[]::TIME[];
  v_hold_e     TIME[] := ARRAY[]::TIME[];
  v_i          INT;
  v_conflict   BOOLEAN;
  v_guard      INT := 0;

  v_has_block_datetime BOOLEAN := FALSE;
  v_has_block_time     BOOLEAN := FALSE;
  v_block_start_type   TEXT;
  v_day_start_tstz     TIMESTAMPTZ := ((p_date::TEXT || ' 00:00:00-03')::TIMESTAMPTZ);
  v_day_end_tstz       TIMESTAMPTZ := (((p_date + 1)::TEXT || ' 00:00:00-03')::TIMESTAMPTZ);
  v_day_start_ts       TIMESTAMP := p_date::TIMESTAMP;
  v_day_end_ts         TIMESTAMP := (p_date + 1)::TIMESTAMP;
BEGIN
  SELECT COALESCE(NULLIF(duration_minutes, 0), 30) INTO v_duration
    FROM public.services
   WHERE id = p_service
     AND company_id = p_company;

  IF v_duration IS NULL THEN
    RETURN QUERY SELECT NULL::TIME, 'service_not_found'::TEXT; RETURN;
  END IF;
  IF v_duration < 1 THEN v_duration := 30; END IF;
  IF v_duration > 1440 THEN v_duration := 1440; END IF;

  SELECT booking_settings INTO v_bs FROM public.companies WHERE id = p_company;
  v_bs := COALESCE(v_bs, '{}'::jsonb);

  SELECT
    COALESCE(NULLIF(css.slot_duration_minutes, 0), NULLIF((v_bs->>'slot_duration_minutes')::INT, 0), 30),
    COALESCE(css.min_advance_hours * 60, (v_bs->>'min_advance_minutes')::INT, 0),
    COALESCE(css.max_advance_days,
             (v_bs->>'advance_booking_days')::INT,
             (v_bs->>'max_advance_days')::INT, 365)
  INTO v_step, v_min_adv, v_max_adv
  FROM (SELECT 1) x
  LEFT JOIN public.company_schedule_settings css ON css.company_id = p_company;

  v_step := COALESCE(NULLIF(v_step, 0), 30);
  IF v_step < 5 THEN v_step := 5; END IF;
  IF v_step > 240 THEN v_step := 240; END IF;
  v_min_adv := GREATEST(COALESCE(v_min_adv, 0), 0);
  v_max_adv := GREATEST(COALESCE(v_max_adv, 365), 0);

  IF p_date < v_today THEN
    RETURN QUERY SELECT NULL::TIME, 'past_date'::TEXT; RETURN;
  END IF;
  IF p_date > v_today + v_max_adv THEN
    RETURN QUERY SELECT NULL::TIME, 'beyond_max_advance'::TEXT; RETURN;
  END IF;

  SELECT * INTO v_emp FROM public.employees
    WHERE id = p_employee AND company_id = p_company;
  IF NOT FOUND THEN
    RETURN QUERY SELECT NULL::TIME, 'employee_not_found'::TEXT; RETURN;
  END IF;

  IF v_emp.is_active = FALSE
     OR (v_emp.termination_effective_date IS NOT NULL
         AND p_date >= v_emp.termination_effective_date) THEN
    RETURN QUERY SELECT NULL::TIME, 'terminated'::TEXT; RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.employee_absences a
     WHERE a.company_id = p_company
       AND a.employee_id = p_employee
       AND p_date BETWEEN a.start_date AND a.end_date
  ) THEN
    RETURN QUERY SELECT NULL::TIME, 'absence'::TEXT; RETURN;
  END IF;

  v_dow := EXTRACT(DOW FROM p_date)::INT;
  IF NOT EXISTS (
    SELECT 1 FROM public.business_hours bh
     WHERE bh.company_id = p_company
       AND bh.day_of_week = v_dow
       AND COALESCE(bh.is_open, TRUE) = TRUE
  ) THEN
    RETURN QUERY SELECT NULL::TIME, 'company_closed'::TEXT; RETURN;
  END IF;

  -- [2320] Autônomo: a agenda dele é a disponibilidade que ele
  -- mesmo cadastra (employee_availability), não a escala dos
  -- fixos. Sem disponibilidade no dia é folga: zero slots.
  IF coalesce(v_emp.employee_type, '') = 'autonomo' THEN
    SELECT ea.start_time, ea.end_time, ea.break_start, ea.break_end
      INTO v_start, v_end, v_brk_s, v_brk_e
      FROM public.employee_availability ea
     WHERE ea.company_id = p_company
       AND ea.employee_id = p_employee
       AND ea.available_date = p_date
     ORDER BY ea.created_at DESC NULLS LAST
     LIMIT 1;
    IF NOT FOUND OR v_start IS NULL OR v_end IS NULL OR v_end <= v_start THEN
      RETURN QUERY SELECT NULL::TIME, 'autonomous_unavailable'::TEXT; RETURN;
    END IF;
    IF v_brk_s IS NULL OR v_brk_e IS NULL OR v_brk_e <= v_brk_s THEN
      v_brk_s := NULL;
      v_brk_e := NULL;
    END IF;
    -- Empresa aberta manda: disponibilidade limitada à janela do dia.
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
  SELECT EXISTS (
    SELECT 1 FROM public.schedules s
     WHERE s.tenant_id = p_company
       AND s.status IN ('approved','partially_approved')
       AND p_date BETWEEN s.period_start AND s.period_end
  ) INTO v_has_sched;

  IF NOT v_has_sched THEN
    RETURN QUERY SELECT NULL::TIME, 'no_schedule_published'::TEXT; RETURN;
  END IF;

  SELECT se.* INTO v_entry
    FROM public.schedule_entries se
    JOIN public.schedules s ON s.id = se.schedule_id
   WHERE se.employee_id = p_employee
     AND se.entry_date  = p_date
     AND s.tenant_id    = p_company
     AND s.status IN ('approved','partially_approved')
   ORDER BY se.updated_at DESC
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN QUERY SELECT NULL::TIME, 'no_entry'::TEXT; RETURN;
  END IF;

  IF v_entry.entry_type IN ('F','A','FE','D','DO')
     OR v_entry.start_time IS NULL
     OR v_entry.end_time   IS NULL THEN
    RETURN QUERY SELECT NULL::TIME, ('off_'||v_entry.entry_type)::TEXT; RETURN;
  END IF;

  -- [2292] Plantão noturno (vira o dia) não gera slot de
  -- agendamento (decisão D6); 12x36 diurno gera normalmente.
  IF COALESCE(v_entry.end_day_offset, 0) = 1
     OR (v_entry.start_time IS NOT NULL AND v_entry.end_time IS NOT NULL
         AND v_entry.end_time < v_entry.start_time) THEN
    RETURN QUERY SELECT NULL::TIME, 'night_shift'::TEXT; RETURN;
  END IF;

  v_start := v_entry.start_time;
  v_end   := v_entry.end_time;
  v_brk_s := v_entry.break_start;
  v_brk_e := v_entry.break_end;
  END IF;  -- [2320] fim do ramo fixo

  SELECT
    COALESCE(ARRAY_AGG(bstart), ARRAY[]::TIME[]),
    COALESCE(ARRAY_AGG(bend),   ARRAY[]::TIME[])
  INTO v_bk_s, v_bk_e
  FROM (
    SELECT
      COALESCE(
        bk.booking_time,
        (bk.start_time AT TIME ZONE 'America/Sao_Paulo')::TIME
      ) AS bstart,
      COALESCE(
        (bk.end_time AT TIME ZONE 'America/Sao_Paulo')::TIME,
        COALESCE(
          bk.booking_time,
          (bk.start_time AT TIME ZONE 'America/Sao_Paulo')::TIME
        ) + (COALESCE(NULLIF(bk.duration_minutes, 0), 30)||' min')::INTERVAL
      ) AS bend
    FROM public.bookings bk
    WHERE bk.company_id  = p_company
      AND bk.employee_id = p_employee
      AND bk.booking_date = p_date
      AND LOWER(COALESCE(bk.booking_status::text,''))
          NOT IN ('cancelled','canceled','rejected','no_show')
      AND NOT (
        LOWER(COALESCE(bk.booking_status::text,'')) = 'pending'
        AND LOWER(COALESCE(bk.payment_method::text,'')) = 'local'
        AND NOT (
          COALESCE((
            SELECT (co.booking_settings->>'local_payment_expiry_enabled')::boolean
              FROM public.companies co
             WHERE co.id = bk.company_id
          ), true)
          AND bk.local_payment_expires_at IS NOT NULL
          AND bk.local_payment_expires_at > now()
        )
      )
  ) t;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'blocked_slots'
      AND column_name = 'start_datetime'
  ) INTO v_has_block_datetime;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'blocked_slots'
      AND column_name = 'start_time'
  ) INTO v_has_block_time;

  IF v_has_block_datetime THEN
    SELECT data_type INTO v_block_start_type
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'blocked_slots'
       AND column_name = 'start_datetime'
     LIMIT 1;

    IF v_block_start_type = 'timestamp with time zone' THEN
      EXECUTE $SQL$
        SELECT
          COALESCE(ARRAY_AGG((bs.start_datetime AT TIME ZONE 'America/Sao_Paulo')::TIME), ARRAY[]::TIME[]),
          COALESCE(ARRAY_AGG((bs.end_datetime   AT TIME ZONE 'America/Sao_Paulo')::TIME), ARRAY[]::TIME[])
        FROM public.blocked_slots bs
        WHERE bs.company_id = $1
          AND (bs.employee_id IS NULL OR bs.employee_id = $2)
          AND bs.start_datetime < $4
          AND bs.end_datetime   > $3
      $SQL$ INTO v_bl_s, v_bl_e USING p_company, p_employee, v_day_start_tstz, v_day_end_tstz;
    ELSIF v_block_start_type = 'timestamp without time zone' THEN
      EXECUTE $SQL$
        SELECT
          COALESCE(ARRAY_AGG(bs.start_datetime::TIME), ARRAY[]::TIME[]),
          COALESCE(ARRAY_AGG(bs.end_datetime::TIME),   ARRAY[]::TIME[])
        FROM public.blocked_slots bs
        WHERE bs.company_id = $1
          AND (bs.employee_id IS NULL OR bs.employee_id = $2)
          AND bs.start_datetime < $4
          AND bs.end_datetime   > $3
      $SQL$ INTO v_bl_s, v_bl_e USING p_company, p_employee, v_day_start_ts, v_day_end_ts;
    ELSE
      EXECUTE $SQL$
        SELECT
          COALESCE(ARRAY_AGG(bs.start_datetime::TIMESTAMP::TIME), ARRAY[]::TIME[]),
          COALESCE(ARRAY_AGG(bs.end_datetime::TIMESTAMP::TIME),   ARRAY[]::TIME[])
        FROM public.blocked_slots bs
        WHERE bs.company_id = $1
          AND (bs.employee_id IS NULL OR bs.employee_id = $2)
          AND bs.start_datetime::TIMESTAMP < $4
          AND bs.end_datetime::TIMESTAMP   > $3
      $SQL$ INTO v_bl_s, v_bl_e USING p_company, p_employee, v_day_start_ts, v_day_end_ts;
    END IF;
  ELSIF v_has_block_time THEN
    EXECUTE $SQL$
      SELECT
        COALESCE(ARRAY_AGG(bs.start_time::TIME), ARRAY[]::TIME[]),
        COALESCE(ARRAY_AGG(bs.end_time::TIME),   ARRAY[]::TIME[])
      FROM public.blocked_slots bs
      WHERE bs.company_id = $1
        AND (bs.employee_id IS NULL OR bs.employee_id = $2)
    $SQL$ INTO v_bl_s, v_bl_e USING p_company, p_employee;
  END IF;

  SELECT
    COALESCE(ARRAY_AGG(bstart), ARRAY[]::TIME[]),
    COALESCE(ARRAY_AGG(bend),   ARRAY[]::TIME[])
  INTO v_eb_s, v_eb_e
  FROM (
    SELECT
      COALESCE(b.start_time, b.window_start) AS bstart,
      COALESCE(b.end_time,   b.window_end)   AS bend
    FROM public.employee_breaks b
    WHERE b.company_id  = p_company
      AND b.employee_id = p_employee
      AND b.weekdays @> ARRAY[v_dow]
      AND coalesce(v_emp.employee_type, '') <> 'autonomo'  -- [2320]
  ) t;

  SELECT
    COALESCE(ARRAY_AGG((h.start_time AT TIME ZONE 'America/Sao_Paulo')::TIME), ARRAY[]::TIME[]),
    COALESCE(ARRAY_AGG((h.end_time   AT TIME ZONE 'America/Sao_Paulo')::TIME), ARRAY[]::TIME[])
  INTO v_hold_s, v_hold_e
  FROM public.booking_slot_holds h
  WHERE h.company_id = p_company
    AND h.employee_id = p_employee
    AND h.booking_date = p_date
    AND h.status = 'active'
    AND h.expires_at > now();

  v_cur := v_start;
  WHILE v_cur + (v_duration||' min')::INTERVAL <= v_end::INTERVAL LOOP
    v_guard := v_guard + 1;
    IF v_guard > 288 THEN
      EXIT;
    END IF;

    v_slot_end := (v_cur::INTERVAL + (v_duration||' min')::INTERVAL)::TIME;

    IF p_date = v_today AND v_cur < v_now_t THEN
      v_cur := (v_cur::INTERVAL + (v_step||' min')::INTERVAL)::TIME;
      CONTINUE;
    END IF;

    IF p_date = v_today
       AND NOT COALESCE(p_ignore_min_advance, FALSE)
       AND (v_cur - v_now_t) < (v_min_adv||' min')::INTERVAL THEN
      v_cur := (v_cur::INTERVAL + (v_step||' min')::INTERVAL)::TIME;
      CONTINUE;
    END IF;

    IF v_brk_s IS NOT NULL AND v_brk_e IS NOT NULL
       AND v_cur < v_brk_e AND v_slot_end > v_brk_s THEN
      v_cur := (v_cur::INTERVAL + (v_step||' min')::INTERVAL)::TIME;
      CONTINUE;
    END IF;

    v_conflict := FALSE;
    IF array_length(v_eb_s, 1) IS NOT NULL THEN
      FOR v_i IN 1 .. array_length(v_eb_s, 1) LOOP
        IF v_cur < v_eb_e[v_i] AND v_slot_end > v_eb_s[v_i] THEN
          v_conflict := TRUE; EXIT;
        END IF;
      END LOOP;
    END IF;
    IF v_conflict THEN
      v_cur := (v_cur::INTERVAL + (v_step||' min')::INTERVAL)::TIME;
      CONTINUE;
    END IF;

    v_conflict := FALSE;
    IF array_length(v_bl_s, 1) IS NOT NULL THEN
      FOR v_i IN 1 .. array_length(v_bl_s, 1) LOOP
        IF v_cur < v_bl_e[v_i] AND v_slot_end > v_bl_s[v_i] THEN
          v_conflict := TRUE; EXIT;
        END IF;
      END LOOP;
    END IF;
    IF v_conflict THEN
      v_cur := (v_cur::INTERVAL + (v_step||' min')::INTERVAL)::TIME;
      CONTINUE;
    END IF;

    v_conflict := FALSE;
    IF array_length(v_bk_s, 1) IS NOT NULL THEN
      FOR v_i IN 1 .. array_length(v_bk_s, 1) LOOP
        IF v_cur < v_bk_e[v_i] AND v_slot_end > v_bk_s[v_i] THEN
          v_conflict := TRUE; EXIT;
        END IF;
      END LOOP;
    END IF;
    IF v_conflict THEN
      v_cur := (v_cur::INTERVAL + (v_step||' min')::INTERVAL)::TIME;
      CONTINUE;
    END IF;

    v_conflict := FALSE;
    IF array_length(v_hold_s, 1) IS NOT NULL THEN
      FOR v_i IN 1 .. array_length(v_hold_s, 1) LOOP
        IF v_cur < v_hold_e[v_i] AND v_slot_end > v_hold_s[v_i] THEN
          v_conflict := TRUE; EXIT;
        END IF;
      END LOOP;
    END IF;
    IF v_conflict THEN
      v_cur := (v_cur::INTERVAL + (v_step||' min')::INTERVAL)::TIME;
      CONTINUE;
    END IF;

    slot := v_cur;
    reason := NULL;
    RETURN NEXT;
    v_cur := (v_cur::INTERVAL + (v_step||' min')::INTERVAL)::TIME;
  END LOOP;

  RETURN;
END $function$;

GRANT EXECUTE ON FUNCTION public.get_available_slots(UUID, UUID, UUID, DATE, BOOLEAN)
  TO authenticated, anon, service_role;

-- ------------------------------------------------------------------
-- 2) is_slot_available: mesma definição da 2292, com o autônomo
--    respeitando a disponibilidade também no caminho de
--    remarcação/realocação (p_ignore_booking), que antes só
--    checava conflito com outro agendamento.
-- ------------------------------------------------------------------
DROP VIEW IF EXISTS public.bookings_needing_action;
DROP FUNCTION IF EXISTS public.is_slot_available(UUID, UUID, UUID, DATE, TIME, UUID);

CREATE FUNCTION public.is_slot_available(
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

  -- [2320] Remarcar/realocar autônomo: o horário precisa caber na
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

-- View dependente de is_slot_available (definição da 2044),
-- derrubada acima para o DROP da função e recriada idêntica.
CREATE VIEW public.bookings_needing_action AS
SELECT bk.*,
       NOT public.is_slot_available(
         bk.company_id, bk.employee_id, bk.service_id,
         bk.booking_date,
         ((bk.start_time AT TIME ZONE 'America/Sao_Paulo'))::TIME,
         bk.id
       ) AS is_inconsistent
  FROM public.bookings bk
 WHERE bk.booking_date >= CURRENT_DATE
   AND LOWER(COALESCE(bk.booking_status::text,'')) NOT IN
       ('cancelled','canceled','rejected','no_show','completed');

GRANT SELECT ON public.bookings_needing_action TO authenticated, service_role;

-- ------------------------------------------------------------------
-- 3) PA do autônomo: presença nasce da escolha, sem ponto.
--    service_point_claim recriada a partir da 2297 (corrigindo a
--    referência p_id/p_company do arquivo, que não existem na
--    assinatura) com o desvio do autônomo antes da trava de ponto.
-- ------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.service_point_claim(UUID, UUID);

CREATE FUNCTION public.service_point_claim(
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

  -- [2320] Autônomo não bate ponto: escolher o PA ao chegar é a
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
DROP FUNCTION IF EXISTS public.service_point_sync_with_clock(UUID, UUID, DATE);

CREATE FUNCTION public.service_point_sync_with_clock(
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
DROP FUNCTION IF EXISTS public.temporary_pause_start(UUID, UUID, TEXT);

CREATE FUNCTION public.temporary_pause_start(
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

COMMIT;
