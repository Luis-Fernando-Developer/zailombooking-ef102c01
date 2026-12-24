-- 2338: substitui a 2337 (nao aplicar a antiga). Qualquer pessoa
-- autorizada (profissional do agendamento, recepcao com
-- bookings.edit, dono/gestor) pode chamar o proximo, mas so
-- depois que o cliente atual daquele profissional registrar a
-- saida na recepcao: um chamado por vez por profissional.
-- Busca da recepcao devolve a senha atual para imprimir a mesma.
-- Idempotente. Nomes reais: bookings.checked_in_at/checked_out_at/
-- attendance_code, service_calls, employees.user_id (2294/2297/2336).
BEGIN;
DO $$
BEGIN
  IF to_regclass('public.bookings') IS NULL
     OR to_regclass('public.service_calls') IS NULL
     OR to_regclass('public.employees') IS NULL
     OR to_regprocedure('public.service_point_can_manage(uuid)') IS NULL
     OR to_regprocedure('public.user_has_company_permission(uuid,text)') IS NULL
     OR to_regprocedure('public.current_employee_id(uuid)') IS NULL
     OR to_regprocedure('public.service_point_today()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema='public' AND table_name='bookings'
                       AND column_name IN ('checked_in_at','checked_out_at','attendance_code')
                     HAVING count(*) = 3) THEN
    RAISE EXCEPTION '2338: objetos reais ausentes, parar';
  END IF;
END $$;

-- Quem pode chamar: o profissional do agendamento ou pessoa
-- autorizada da empresa (recepcao/dono/gestor). A trava nao e
-- quem chama, e o cliente atual sem saida (abaixo).
CREATE OR REPLACE FUNCTION public.call_panel_assert_caller(
  p_company UUID, p_employee UUID)
RETURNS UUID
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_self UUID;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Faca login para continuar.';
  END IF;
  IF p_employee IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.employees e
     WHERE e.id = p_employee AND e.company_id = p_company
  ) THEN
    RAISE EXCEPTION 'Profissional nao encontrado nesta empresa.';
  END IF;
  SELECT e.id INTO v_self
    FROM public.employees e
   WHERE e.company_id = p_company
     AND e.user_id = auth.uid()
     AND coalesce(e.is_active, true);
  IF v_self = p_employee
     OR public.service_point_can_manage(p_company)
     OR public.user_has_company_permission(p_company, 'bookings.edit') THEN
    RETURN p_employee;
  END IF;
  RAISE EXCEPTION 'Sem permissao para chamar clientes deste profissional.';
END;
$$;
REVOKE ALL ON FUNCTION public.call_panel_assert_caller(UUID, UUID) FROM PUBLIC;
-- Se a 2337 antiga chegou a ser aplicada, a trava dela sai aqui.
DROP FUNCTION IF EXISTS public.call_panel_assert_self(UUID, UUID);

-- Cliente atual do profissional: ja chamado hoje, compareceu e
-- ainda nao registrou saida na recepcao. Finalizar o procedimento
-- (completed) sem saida continua ocupando: proximo nao libera.
CREATE OR REPLACE FUNCTION public.call_panel_current_booking(
  p_company UUID, p_employee UUID, p_except UUID DEFAULT NULL)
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
     AND lower(coalesce(b.booking_status::text, ''))
         IN ('pending', 'confirmed', 'completed')
     AND (p_except IS NULL OR b.id <> p_except)
     AND EXISTS (
       SELECT 1 FROM public.service_calls cc
        WHERE cc.booking_id = b.id
          AND cc.work_date = public.service_point_today()
     )
   ORDER BY b.booking_time NULLS LAST, b.checked_in_at, b.created_at
   LIMIT 1;
$$;
REVOKE ALL ON FUNCTION public.call_panel_current_booking(UUID, UUID, UUID) FROM PUBLIC;

-- Proximo da fila: null enquanto houver cliente atual sem saida.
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
     AND public.call_panel_current_booking(p_company, p_employee) IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.service_calls cc
        WHERE cc.booking_id = b.id
          AND cc.work_date = public.service_point_today()
     )
   ORDER BY b.booking_time NULLS LAST, b.checked_in_at, b.created_at
   LIMIT 1;
$$;
REVOKE ALL ON FUNCTION public.call_panel_next_booking(UUID, UUID) FROM PUBLIC;

-- Grava a chamada com trava por profissional: dois chamados ao
-- mesmo tempo nao passam, nem em clique simultaneo. Rechamar o
-- mesmo cliente atual continua permitido.
CREATE OR REPLACE FUNCTION public.call_panel_do_call_booking(
  p_booking_id UUID, p_origin TEXT, p_called_by UUID DEFAULT NULL)
RETURNS public.service_calls
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_assignment public.service_point_employees%ROWTYPE;
  v_client_name TEXT;
  v_result public.service_calls%ROWTYPE;
BEGIN
  SELECT * INTO v_booking FROM public.bookings WHERE id = p_booking_id;
  IF NOT FOUND OR v_booking.employee_id IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended(v_booking.company_id::text || ':' || v_booking.employee_id::text, 0));
  IF public.call_panel_current_booking(
       v_booking.company_id, v_booking.employee_id, p_booking_id) IS NOT NULL THEN
    RAISE EXCEPTION 'O proximo cliente so libera depois que o cliente atual registrar a saida na recepcao.';
  END IF;
  SELECT * INTO v_assignment
    FROM public.service_point_employees
   WHERE employee_id = v_booking.employee_id
     AND work_date = public.service_point_today()
     AND status = 'active';
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT c.name INTO v_client_name
    FROM public.clients c WHERE c.id = v_booking.client_id;
  UPDATE public.service_calls
     SET status = 'superseded'
   WHERE company_id = v_booking.company_id
     AND employee_id = v_booking.employee_id
     AND status = 'called';
  INSERT INTO public.service_calls
    (company_id, booking_id, employee_id, service_point_id,
     service_point_name, client_name, attendance_code,
     work_date, origin, called_by)
  VALUES
    (v_booking.company_id, v_booking.id, v_booking.employee_id,
     v_assignment.service_point_id, v_assignment.service_point_name,
     v_client_name, nullif(trim(coalesce(v_booking.attendance_code, '')), ''),
     public.service_point_today(), p_origin, p_called_by)
  RETURNING * INTO v_result;
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.call_panel_do_call_booking(UUID, TEXT, UUID) FROM PUBLIC;

-- "Chamar proximo" daquele profissional: pessoa autorizada
-- chama, e so sem cliente atual aguardando saida.
CREATE OR REPLACE FUNCTION public.call_panel_call_next(
  p_company_id UUID, p_employee_id UUID DEFAULT NULL)
RETURNS public.service_calls
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_employee UUID;
  v_next UUID;
  v_result public.service_calls%ROWTYPE;
BEGIN
  v_employee := public.call_panel_assert_caller(p_company_id, coalesce(p_employee_id, public.current_employee_id(p_company_id)));
  IF NOT EXISTS (
    SELECT 1 FROM public.service_point_employees a
     WHERE a.employee_id = v_employee
       AND a.work_date = public.service_point_today()
       AND a.status = 'active'
  ) THEN
    RAISE EXCEPTION 'O profissional ainda nao escolheu um ponto de atendimento hoje.';
  END IF;
  IF public.call_panel_current_booking(p_company_id, v_employee) IS NOT NULL THEN
    RAISE EXCEPTION 'O proximo cliente so libera depois que o cliente atual registrar a saida na recepcao.';
  END IF;
  v_next := public.call_panel_next_booking(p_company_id, v_employee);
  IF v_next IS NULL THEN
    RAISE EXCEPTION 'Nenhum cliente aguardando na fila (com chegada registrada).';
  END IF;
  v_result := public.call_panel_do_call_booking(v_next, 'manual', auth.uid());
  RETURN v_result;
END;
$$;
GRANT EXECUTE ON FUNCTION public.call_panel_call_next(UUID, UUID) TO authenticated;

-- "Chamar este cliente"/rechamar: pessoa autorizada; rechamar
-- o atual pode, chamar outro com atual sem saida nao.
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
  PERFORM public.call_panel_assert_caller(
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
    RAISE EXCEPTION 'O profissional ainda nao escolheu um ponto de atendimento hoje.';
  END IF;
  RETURN v_result;
END;
$$;
GRANT EXECUTE ON FUNCTION public.call_panel_call_booking(UUID) TO authenticated;

-- Saida registrada na recepcao libera o proximo (automatica so
-- com painel ligado/fora de pausa, como ja era). Finalizar sem
-- saida nao chama mais ninguem: a trava do atual segura.
CREATE OR REPLACE FUNCTION public.call_panel_on_booking_checkout()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF OLD.checked_out_at IS NULL AND NEW.checked_out_at IS NOT NULL
     AND NEW.employee_id IS NOT NULL
     AND NEW.booking_date = public.service_point_today() THEN
    BEGIN
      PERFORM public.call_panel_maybe_call_next(NEW.company_id, NEW.employee_id);
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_call_panel_on_checkout ON public.bookings;
CREATE TRIGGER trg_call_panel_on_checkout
  AFTER UPDATE OF checked_out_at ON public.bookings
  FOR EACH ROW EXECUTE FUNCTION public.call_panel_on_booking_checkout();

-- Busca da recepcao (nome/CPF/senha) devolve tambem a senha atual
-- para conferir e imprimir a MESMA no papel, sem gerar outra.
DROP FUNCTION IF EXISTS public.booking_attendance_search(UUID, TEXT);
CREATE OR REPLACE FUNCTION public.booking_attendance_search(
  p_company UUID, p_query TEXT)
RETURNS TABLE(
  booking_id UUID, client_name TEXT, client_cpf TEXT,
  service_name TEXT, employee_name TEXT, booking_date DATE,
  booking_time TEXT, booking_status TEXT, payment_status TEXT,
  payment_method TEXT, price NUMERIC, checked_in_at TIMESTAMPTZ,
  checked_out_at TIMESTAMPTZ, confirmation_status TEXT,
  has_attendance_code BOOLEAN, attendance_code TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_query TEXT := trim(coalesce(p_query, ''));
  v_digits TEXT := regexp_replace(v_query, '\D', '', 'g');
  v_is_code BOOLEAN := length(v_digits) = 6 AND v_query ~ '^[0-9 .-]+$';
  v_all BOOLEAN;
  v_own_employee UUID;
  v_guard public.attendance_code_search_guard%ROWTYPE;
  v_found INT;
BEGIN
  IF length(v_query) < 2 THEN
    RAISE EXCEPTION 'Digite a senha, o CPF ou o nome do cliente.';
  END IF;
  v_all := coalesce(public.user_has_company_permission(p_company, 'bookings.manage_all')
        OR public.user_has_company_permission(p_company, 'bookings.edit')
        OR public.hr_can_manage_payroll(p_company)
        OR EXISTS (
          SELECT 1 FROM public.companies c
           WHERE c.id = p_company
             AND lower(coalesce(c.owner_email, '')) =
                 lower(coalesce(auth.jwt() ->> 'email', ''))
             AND coalesce(c.owner_email, '') <> ''), false);
  IF public.user_has_company_permission(p_company, 'bookings.manage_own') THEN
    v_own_employee := public.current_employee_id(p_company);
  END IF;
  IF auth.uid() IS NULL OR (NOT v_all AND v_own_employee IS NULL) THEN
    RAISE EXCEPTION 'Sem permissão para buscar agendamentos desta empresa.';
  END IF;

  IF v_is_code THEN
    SELECT * INTO v_guard FROM public.attendance_code_search_guard
     WHERE user_id = auth.uid() FOR UPDATE;
    IF FOUND AND v_guard.window_start > now() - interval '1 hour'
       AND v_guard.failures >= 20 THEN
      RAISE EXCEPTION 'Muitas buscas por senha sem resultado. Aguarde e busque pelo nome ou CPF.';
    END IF;
  END IF;

  RETURN QUERY
  SELECT b.id, cl.name, cl.cpf,
         coalesce(s.name, cb.name, 'Serviço'), e.name, b.booking_date,
         b.booking_time::TEXT, b.booking_status::TEXT,
         b.payment_status::TEXT, b.payment_method::TEXT, b.price,
         b.checked_in_at, b.checked_out_at, conf.status,
         EXISTS (SELECT 1 FROM public.booking_attendance_codes a
                  WHERE a.booking_id = b.id),
         b.attendance_code
    FROM public.bookings b
    LEFT JOIN public.clients cl ON cl.id = b.client_id
    LEFT JOIN public.services s ON s.id = b.service_id
    LEFT JOIN public.service_combos cb ON cb.id = b.combo_id
    LEFT JOIN public.employees e ON e.id = b.employee_id
    LEFT JOIN public.booking_completion_confirmations conf
      ON conf.booking_id = b.id
   WHERE b.company_id = p_company
     AND lower(coalesce(b.booking_status::text, ''))
         IN ('pending', 'confirmed', 'completed')
     AND (v_all OR b.employee_id = v_own_employee)
     AND (
       (v_is_code AND EXISTS (
          SELECT 1 FROM public.booking_attendance_codes a
           WHERE a.booking_id = b.id AND a.company_id = p_company
             AND a.code_hash = public.attendance_code_hash(p_company, v_digits)))
       OR (length(v_digits) >= 3 AND cl.cpf IS NOT NULL
           AND regexp_replace(cl.cpf, '\D', '', 'g') LIKE '%' || v_digits || '%')
       OR (v_query ~ '[[:alpha:]]' AND cl.name ILIKE
           '%' || replace(replace(replace(v_query, '\', '\\'), '%', '\%'), '_', '\_') || '%')
     )
   ORDER BY (b.booking_date >= CURRENT_DATE) DESC,
            b.booking_date, b.booking_time
   LIMIT 20;
  GET DIAGNOSTICS v_found = ROW_COUNT;

  IF v_is_code THEN
    IF v_found = 0 THEN
      INSERT INTO public.attendance_code_search_guard (user_id, window_start, failures)
      VALUES (auth.uid(), now(), 1)
      ON CONFLICT (user_id) DO UPDATE
         SET window_start = CASE
               WHEN public.attendance_code_search_guard.window_start
                    <= now() - interval '1 hour' THEN now()
               ELSE public.attendance_code_search_guard.window_start END,
             failures = CASE
               WHEN public.attendance_code_search_guard.window_start
                    <= now() - interval '1 hour' THEN 1
               ELSE public.attendance_code_search_guard.failures + 1 END;
    ELSE
      DELETE FROM public.attendance_code_search_guard WHERE user_id = auth.uid();
    END IF;
  END IF;
END;
$$;
GRANT EXECUTE ON FUNCTION public.booking_attendance_search(UUID, TEXT) TO authenticated;

DO $$
BEGIN
  IF position('call_panel_assert_caller' IN pg_get_functiondef(
       'public.call_panel_call_next(uuid,uuid)'::regprocedure)) = 0
     OR position('call_panel_assert_caller' IN pg_get_functiondef(
       'public.call_panel_call_booking(uuid)'::regprocedure)) = 0
     OR position('call_panel_assert_self' IN pg_get_functiondef(
       'public.call_panel_call_next(uuid,uuid)'::regprocedure)) > 0
     OR position('call_panel_assert_self' IN pg_get_functiondef(
       'public.call_panel_call_booking(uuid)'::regprocedure)) > 0
     OR position('call_panel_current_booking' IN pg_get_functiondef(
       'public.call_panel_next_booking(uuid,uuid)'::regprocedure)) = 0
     OR position('attendance_code' IN pg_get_functiondef(
       'public.booking_attendance_search(uuid,text)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION '2338: prova falhou, trava fora da definicao';
  END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
