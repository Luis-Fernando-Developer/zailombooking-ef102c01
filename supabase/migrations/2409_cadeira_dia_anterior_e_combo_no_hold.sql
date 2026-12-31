-- 2409 — cadeira livre recusada + combo no hold da landing.
-- Causa 1 (31/12): ocupação 'active' de dia anterior (24/12) nunca foi
-- encerrada; a tela filtra o dia de hoje e mostra "Livre", mas a trava
-- única do vivo barrava a nova ocupação com "acabou de ser ocupado".
-- Causa 2 (31/12): hold da landing nascia sem combo_id (só a API
-- gravava); cobrança/conversão podiam tratar só o 1º serviço.
BEGIN;

-- Motivo de liberação por virada de dia.
DO $$
DECLARE v_con TEXT;
BEGIN
  SELECT conname INTO v_con FROM pg_constraint
   WHERE conrelid = 'public.service_point_employees'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) ILIKE '%release_reason%';
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.service_point_employees DROP CONSTRAINT %I', v_con);
  END IF;
END $$;
ALTER TABLE public.service_point_employees
  ADD CONSTRAINT service_point_employees_release_reason_check
  CHECK (release_reason IS NULL OR release_reason IN
    ('break_start','clock_out','clock_in_voided','manual','manager','replaced','day_end'));

-- Encerra ocupação esquecida de dias anteriores (histórico fica).
UPDATE public.service_point_employees
   SET status = 'released', released_at = now(),
       release_reason = 'day_end', updated_at = now()
 WHERE status = 'active'
   AND work_date < public.service_point_today();

-- Travas únicas são POR DIA: recria garantindo work_date no índice
-- (índice vivo divergente sem a data travava a cadeira para sempre).
DROP INDEX IF EXISTS public.uq_assignment_active_point_day;
DROP INDEX IF EXISTS public.uq_assignment_active_employee_day;
CREATE UNIQUE INDEX uq_assignment_active_point_day
  ON public.service_point_employees(work_date, service_point_id)
  WHERE status = 'active' AND service_point_id IS NOT NULL;
CREATE UNIQUE INDEX uq_assignment_active_employee_day
  ON public.service_point_employees(work_date, employee_id)
  WHERE status = 'active';

-- Escolher PA encerra antes qualquer ocupação esquecida daquele
-- ponto/funcionário em dia anterior; erro distingue ponto x funcionário.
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
  v_constraint TEXT;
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

  -- Ocupação de dia anterior não ocupa a cadeira de hoje.
  UPDATE public.service_point_employees
     SET status = 'released', released_at = now(),
         release_reason = 'day_end', updated_at = now()
   WHERE status = 'active' AND work_date < v_today
     AND (service_point_id = v_point.id OR employee_id = v_employee);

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
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint LIKE '%employee%' THEN
      RAISE EXCEPTION 'Você já escolheu um ponto de atendimento hoje. Libere o atual antes de escolher outro.';
    END IF;
    RAISE EXCEPTION 'Este ponto de atendimento acabou de ser ocupado. Escolha outro.';
  END;
  RETURN v_result;
END;
$$;
GRANT EXECUTE ON FUNCTION public.service_point_claim(UUID, UUID) TO authenticated;

-- Hold guarda o combo desde o nascimento (landing e API). Assinatura
-- nova com p_combo_id opcional; a antiga continua para clientes velhos.
CREATE OR REPLACE FUNCTION public.create_online_booking_hold(
  p_company_id UUID,
  p_employee_id UUID,
  p_service_id UUID,
  p_client_id UUID,
  p_booking_date DATE,
  p_booking_time TIME,
  p_start_time TIMESTAMPTZ,
  p_end_time TIMESTAMPTZ,
  p_hold_minutes INTEGER DEFAULT 10,
  p_combo_id UUID DEFAULT NULL
)
RETURNS TABLE(hold_id UUID, expires_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hold public.booking_slot_holds%ROWTYPE;
  v_expires TIMESTAMPTZ;
  v_available BOOLEAN;
  v_is_service_role BOOLEAN := COALESCE(auth.role(), '') = 'service_role';
BEGIN
  IF auth.uid() IS NULL AND NOT v_is_service_role THEN
    RAISE EXCEPTION 'Sessão não autenticada.';
  END IF;
  IF NOT v_is_service_role AND NOT EXISTS (
    SELECT 1 FROM public.clients c
     WHERE c.id = p_client_id AND c.company_id = p_company_id
       AND c.user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Cliente inválido para esta sessão.';
  END IF;
  IF p_hold_minutes < 1 OR p_hold_minutes > 30 THEN
    RAISE EXCEPTION 'Tempo de hold inválido.';
  END IF;
  IF p_combo_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.service_combos sc
     WHERE sc.id = p_combo_id AND sc.company_id = p_company_id
  ) THEN
    RAISE EXCEPTION 'Combo não encontrado para esta empresa.';
  END IF;

  v_expires := now() + make_interval(mins => p_hold_minutes);
  PERFORM pg_advisory_xact_lock(hashtextextended(
    concat_ws(':', p_company_id::TEXT, p_employee_id::TEXT, p_booking_date::TEXT), 0));

  UPDATE public.booking_slot_holds AS h
     SET status = 'expired', updated_at = now()
   WHERE h.company_id = p_company_id AND h.employee_id = p_employee_id
     AND h.status = 'active' AND h.expires_at <= now();

  SELECT * INTO v_hold
    FROM public.booking_slot_holds AS h
   WHERE h.company_id = p_company_id AND h.employee_id = p_employee_id
     AND h.booking_date = p_booking_date AND h.booking_time = p_booking_time
     AND h.client_id = p_client_id AND h.status = 'active'
     AND h.expires_at > now()
   ORDER BY h.created_at DESC LIMIT 1 FOR UPDATE;
  IF FOUND THEN
    IF p_combo_id IS NOT NULL AND v_hold.combo_id IS DISTINCT FROM p_combo_id THEN
      UPDATE public.booking_slot_holds SET combo_id = p_combo_id, updated_at = now()
       WHERE id = v_hold.id;
    END IF;
    RETURN QUERY SELECT v_hold.id, v_hold.expires_at;
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.get_available_slots(
      p_company_id, p_employee_id, p_service_id, p_booking_date, FALSE) AS s
     WHERE s.slot = p_booking_time
  ) INTO v_available;
  IF NOT v_available THEN
    RAISE EXCEPTION USING
      MESSAGE = 'Esse horário acabou de ser reservado por outra pessoa.',
      DETAIL = 'slot_already_held', ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.booking_slot_holds (
    company_id, employee_id, service_id, combo_id, client_id,
    booking_date, booking_time, start_time, end_time, status, expires_at)
  VALUES (
    p_company_id, p_employee_id, p_service_id, p_combo_id, p_client_id,
    p_booking_date, p_booking_time, p_start_time, p_end_time, 'active', v_expires)
  RETURNING * INTO v_hold;
  RETURN QUERY SELECT v_hold.id, v_hold.expires_at;
END;
$$;
REVOKE ALL ON FUNCTION public.create_online_booking_hold(
  UUID, UUID, UUID, UUID, DATE, TIME, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_online_booking_hold(
  UUID, UUID, UUID, UUID, DATE, TIME, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER, UUID)
  TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
