-- 2336: fila de chamadas nao chama quem ja registrou saida.
-- Idempotente. Nomes reais conferidos: bookings.checked_out_at,
-- call_panel_next_booking, call_panel_call_booking (2297).
-- A fila da tela do dono/gestor passa a ser da empresa inteira no
-- front; aqui o banco ganha o irmao: checked_out_at fora da fila
-- automatica/manual, igual a tela.
BEGIN;
DO $$
BEGIN
  IF to_regclass('public.bookings') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema='public' AND table_name='bookings'
                       AND column_name='checked_out_at') THEN
    RAISE EXCEPTION '2336: bookings.checked_out_at ausente, parar';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.call_panel_next_booking(
  p_company UUID, p_employee UUID)
RETURNS UUID
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT b.id
    FROM public.bookings b
   WHERE b.company_id = p_company
     AND b.employee_id = p_employee
     AND b.booking_date = public.service_point_today()
     AND b.checked_in_at IS NOT NULL
     AND b.checked_out_at IS NULL
     AND lower(coalesce(b.booking_status::text, '')) IN ('pending', 'confirmed')
     AND NOT EXISTS (
       SELECT 1 FROM public.service_calls cc
        WHERE cc.booking_id = b.id
          AND cc.work_date = public.service_point_today()
     )
   ORDER BY b.booking_time NULLS LAST, b.checked_in_at, b.created_at
   LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.call_panel_call_booking(p_booking_id UUID)
RETURNS public.service_calls
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_result public.service_calls%ROWTYPE;
BEGIN
  SELECT * INTO v_booking FROM public.bookings WHERE id = p_booking_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Agendamento nao encontrado.';
  END IF;
  IF v_booking.employee_id IS NULL THEN
    RAISE EXCEPTION 'Agendamento sem funcionario: nao ha para qual ponto chamar.';
  END IF;
  PERFORM public.service_point_resolve_employee(
    v_booking.company_id, v_booking.employee_id);
  IF lower(coalesce(v_booking.booking_status::text, ''))
       NOT IN ('pending', 'confirmed') THEN
    RAISE EXCEPTION 'So da para chamar cliente de agendamento ainda aberto.';
  END IF;
  IF v_booking.checked_out_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cliente ja registrou a saida: nao ha quem chamar.';
  END IF;
  v_result := public.call_panel_do_call_booking(
    p_booking_id, 'manual', auth.uid());
  IF v_result.id IS NULL THEN
    RAISE EXCEPTION 'O funcionario ainda nao escolheu um ponto de atendimento hoje.';
  END IF;
  RETURN v_result;
END;
$$;

DO $$
BEGIN
  IF position('checked_out_at' IN pg_get_functiondef(
       'public.call_panel_next_booking(uuid,uuid)'::regprocedure)) = 0
     OR position('checked_out_at' IN pg_get_functiondef(
       'public.call_panel_call_booking(uuid)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION '2336: prova falhou, checked_out_at fora da definicao';
  END IF;
END $$;
COMMIT;
