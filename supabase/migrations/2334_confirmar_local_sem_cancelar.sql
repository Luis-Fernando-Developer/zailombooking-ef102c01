-- 2334 - Confirmar agendamento pendente "pagar na hora" (payment_method
-- local) sem cancelar o proprio pedido no meio do caminho.
--
-- Causa do erro ao confirmar (visto em teste em 2026-12-24): a funcao
-- confirm_local_booking (2181/2250) revalidava o horario cancelando
-- temporariamente o proprio agendamento (pending -> cancelled) para ele
-- nao conflitar consigo mesmo em get_available_slots, e depois tentava
-- voltar para confirmed. A trava prevent_locked_booking_update
-- (2043/2052/2054) trata cancelled/completed como imutavel, entao o
-- segundo UPDATE sempre era recusado e a confirmacao nunca fechava.
-- A tela ainda escondia a causa com erro generico (corrigido no front).
--
-- Correcao:
-- 1) get_available_slots ganha p_ignore_booking_id opcional (default
--    NULL): a consulta de conflitos ignora esse agendamento, sem mudar
--    o status dele. Chamadas antigas com 4/5 argumentos continuam
--    resolvendo para a mesma funcao pelo default.
-- 2) confirm_local_booking revalida com p_ignore_booking_id, nunca
--    cancela o proprio pedido, aceita o profissional do agendamento com
--    bookings.manage_own (a tela ja mostrava a acao para ele, mas a RPC
--    recusava), e confirmar de novo um ja confirmado e idempotente
--    (clique repetido/retry nao vira erro).
-- 3) Confirmacao tardia no mesmo dia (horario ja comecou, cliente no
--    local) nao depende da grade de slots futuros: continua exigindo
--    prazo de confirmacao valido e nenhum conflito com outro
--    agendamento.
--
-- Identificadores somente do schema real em ingles. Se aparecer nome de
-- tabela/coluna em portugues no editor, e transferencia corrompida:
-- parar e retransmitir a parte, sem adaptar no banco.

BEGIN;

-- 0) Pre-checagem: so objetos reais -----------------------------------
DO $$
DECLARE v_missing text;
BEGIN
  SELECT string_agg(obj_ref, ', ') INTO v_missing
  FROM unnest(ARRAY['public.bookings','public.companies','public.employees',
    'public.services','public.service_combo_items']) AS obj_ref
  WHERE to_regclass(obj_ref) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '2334 abortada, tabelas ausentes: %', v_missing;
  END IF;
  IF to_regprocedure('public.confirm_local_booking(uuid)') IS NULL THEN
    RAISE EXCEPTION '2334 abortada, confirm_local_booking ausente';
  END IF;
  IF to_regprocedure('public.user_has_company_permission(uuid,text)') IS NULL THEN
    RAISE EXCEPTION '2334 abortada, user_has_company_permission ausente';
  END IF;
  IF to_regprocedure('public.get_available_slots(uuid,uuid,uuid,date,boolean)') IS NULL
     AND to_regprocedure('public.get_available_slots(uuid,uuid,uuid,date,boolean,uuid)') IS NULL THEN
    RAISE EXCEPTION '2334 abortada, get_available_slots ausente';
  END IF;
END $$;

-- 1) get_available_slots ignorando um agendamento ---------------------
-- Remenda a definicao viva (2320) nos dois pontos exatos: assinatura e
-- consulta de conflitos de bookings. Se a ancora nao existir, aborta
-- sem aplicar nada em vez de inventar uma definicao nova.
DO $$
DECLARE
  v_def text;
  v_new text;
  v_sig text := 'public.get_available_slots(uuid,uuid,uuid,date,boolean,uuid)';
BEGIN
  IF to_regprocedure(v_sig) IS NOT NULL THEN
    SELECT pg_get_functiondef(v_sig::regprocedure) INTO v_def;
    IF position('p_ignore_booking_id' IN v_def) > 0
       AND position('bk.id <> p_ignore_booking_id' IN v_def) > 0 THEN
      RETURN; -- ja aplicada
    END IF;
    RAISE EXCEPTION '2334 abortada: get_available_slots de 6 argumentos existe sem ignorar o agendamento; conferir a definicao viva';
  END IF;

  SELECT pg_get_functiondef(
    'public.get_available_slots(uuid,uuid,uuid,date,boolean)'::regprocedure
  ) INTO v_def;

  v_new := regexp_replace(
    v_def,
    '(p_ignore_min_advance boolean DEFAULT false)',
    '\1, p_ignore_booking_id uuid DEFAULT NULL',
    'i'
  );
  IF v_new = v_def THEN
    RAISE EXCEPTION '2334 abortada: assinatura de get_available_slots divergente da esperada';
  END IF;
  v_def := v_new;

  v_new := replace(
    v_def,
    'AND bk.booking_date = p_date',
    'AND bk.booking_date = p_date' || chr(10) ||
    '      AND (p_ignore_booking_id IS NULL OR bk.id <> p_ignore_booking_id)'
  );
  IF v_new = v_def THEN
    RAISE EXCEPTION '2334 abortada: consulta de conflitos de get_available_slots divergente da esperada';
  END IF;

  EXECUTE v_new;
  DROP FUNCTION public.get_available_slots(uuid, uuid, uuid, date, boolean);
END $$;

GRANT EXECUTE ON FUNCTION public.get_available_slots(uuid, uuid, uuid, date, boolean, uuid)
  TO authenticated, anon, service_role;

-- 2) confirm_local_booking sem cancelar o proprio pedido -------------
CREATE OR REPLACE FUNCTION public.confirm_local_booking(p_booking_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_booking_time time;
  v_availability_service_id uuid;
  v_available boolean;
  v_duration integer;
  v_has_conflict boolean;
  v_today date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_now_t time := (now() AT TIME ZONE 'America/Sao_Paulo')::time;
  v_expiry_enabled boolean := true;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION USING MESSAGE = 'Não autenticado.', ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_booking
    FROM public.bookings
   WHERE id = p_booking_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING MESSAGE = 'Agendamento não encontrado.',
      DETAIL = 'booking_not_found', ERRCODE = 'P0001';
  END IF;

  -- Gestor (bookings.edit/manage_all) ou o proprio profissional do
  -- agendamento com bookings.manage_own, como a tela ja permite.
  IF NOT (
    public.user_has_company_permission(v_booking.company_id, 'bookings.edit')
    OR public.user_has_company_permission(v_booking.company_id, 'bookings.manage_all')
    OR (
      public.user_has_company_permission(v_booking.company_id, 'bookings.manage_own')
      AND v_booking.employee_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.employees e
         WHERE e.id = v_booking.employee_id
           AND e.company_id = v_booking.company_id
           AND e.is_active = true
           AND (
             e.user_id = auth.uid()
             OR lower(trim(COALESCE(e.email, ''))) = (
               SELECT lower(trim(COALESCE(u.email, '')))
                 FROM auth.users u WHERE u.id = auth.uid()
             )
           )
      )
    )
  ) THEN
    RAISE EXCEPTION USING
      MESSAGE = 'Você não tem permissão para confirmar este agendamento.',
      DETAIL = 'booking_confirm_permission_denied', ERRCODE = 'P0001';
  END IF;

  -- Idempotente: clique repetido ou retry apos sucesso nao e erro.
  IF lower(COALESCE(v_booking.booking_status::text, '')) = 'confirmed'
     AND lower(COALESCE(v_booking.payment_method::text, '')) = 'local' THEN
    RETURN true;
  END IF;

  IF lower(COALESCE(v_booking.booking_status::text, '')) <> 'pending'
     OR lower(COALESCE(v_booking.payment_method::text, '')) <> 'local' THEN
    RAISE EXCEPTION USING
      MESSAGE = 'Somente agendamentos pendentes com pagamento no local podem ser confirmados.',
      DETAIL = 'booking_not_local_pending', ERRCODE = 'P0001';
  END IF;

  IF v_booking.local_payment_expires_at IS NOT NULL
     AND v_booking.local_payment_expires_at <= now() THEN
    RAISE EXCEPTION USING
      MESSAGE = 'O prazo para confirmar este agendamento expirou.',
      DETAIL = 'local_booking_expired', ERRCODE = 'P0001';
  END IF;

  v_booking_time := COALESCE(
    v_booking.booking_time,
    (v_booking.start_time AT TIME ZONE 'America/Sao_Paulo')::time
  );
  v_duration := GREATEST(COALESCE(v_booking.duration_minutes, 30), 1);

  SELECT COALESCE((c.booking_settings->>'local_payment_expiry_enabled')::boolean, true)
    INTO v_expiry_enabled
    FROM public.companies c
   WHERE c.id = v_booking.company_id;
  v_expiry_enabled := COALESCE(v_expiry_enabled, true);

  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      concat_ws(':', v_booking.company_id::text, v_booking.employee_id::text,
                v_booking.booking_date::text, v_booking_time::text),
      0
    )
  );

  v_availability_service_id := v_booking.service_id;
  IF v_availability_service_id IS NULL AND v_booking.combo_id IS NOT NULL THEN
    SELECT sci.service_id INTO v_availability_service_id
      FROM public.service_combo_items sci
     WHERE sci.combo_id = v_booking.combo_id
     LIMIT 1;
  END IF;

  IF v_availability_service_id IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'Não foi possível validar o serviço deste agendamento.',
      DETAIL = 'booking_service_missing', ERRCODE = 'P0001';
  END IF;

  -- Revalida a grade ignorando o proprio pedido, SEM mudar o status
  -- dele. Confirmacao tardia no mesmo dia (horario ja comecou) nao
  -- aparece na grade de slots futuros; nesse caso vale a checagem de
  -- conflito abaixo, com o prazo de confirmacao ja validado acima.
  IF v_booking.booking_date = v_today AND v_booking_time <= v_now_t THEN
    v_available := true;
  ELSE
    SELECT EXISTS (
      SELECT 1
        FROM public.get_available_slots(
          v_booking.company_id,
          v_booking.employee_id,
          v_availability_service_id,
          v_booking.booking_date,
          true,
          v_booking.id
        ) gs
       WHERE gs.slot = v_booking_time
    ) INTO v_available;
  END IF;

  IF NOT v_available THEN
    RAISE EXCEPTION USING
      MESSAGE = 'Esse horário não está mais disponível.',
      DETAIL = 'slot_unavailable_on_confirmation', ERRCODE = 'P0001';
  END IF;

  -- Conflito de toda a duracao, inclusive combo mais longo que o
  -- primeiro servico.
  SELECT EXISTS (
    SELECT 1
      FROM public.bookings other
     WHERE other.id <> v_booking.id
       AND other.company_id = v_booking.company_id
       AND other.employee_id = v_booking.employee_id
       AND other.booking_date = v_booking.booking_date
       AND lower(COALESCE(other.booking_status::text, ''))
           NOT IN ('cancelled', 'canceled', 'rejected', 'no_show')
       AND NOT (
         lower(COALESCE(other.booking_status::text, '')) = 'pending'
         AND lower(COALESCE(other.payment_method::text, '')) = 'local'
         AND NOT (
           v_expiry_enabled
           AND other.local_payment_expires_at IS NOT NULL
           AND other.local_payment_expires_at > now()
         )
       )
       AND COALESCE(other.booking_time,
             (other.start_time AT TIME ZONE 'America/Sao_Paulo')::time)
             < v_booking_time + make_interval(mins => v_duration)
       AND COALESCE(
             (other.end_time AT TIME ZONE 'America/Sao_Paulo')::time,
             COALESCE(other.booking_time,
               (other.start_time AT TIME ZONE 'America/Sao_Paulo')::time)
               + make_interval(mins => GREATEST(COALESCE(other.duration_minutes, 30), 1))
           ) > v_booking_time
  ) INTO v_has_conflict;

  IF v_has_conflict THEN
    RAISE EXCEPTION USING
      MESSAGE = 'Esse horário não está mais disponível.',
      DETAIL = 'slot_unavailable_on_confirmation', ERRCODE = 'P0001';
  END IF;

  UPDATE public.bookings
     SET booking_status = 'confirmed', updated_at = now()
   WHERE id = v_booking.id;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_local_booking(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.confirm_local_booking(uuid)
  TO authenticated, service_role;

-- 3) Prova interna -----------------------------------------------------
DO $$
DECLARE v_def text;
BEGIN
  IF to_regprocedure('public.get_available_slots(uuid,uuid,uuid,date,boolean,uuid)') IS NULL THEN
    RAISE EXCEPTION '2334 prova falhou: get_available_slots sem p_ignore_booking_id';
  END IF;
  SELECT pg_get_functiondef('public.confirm_local_booking(uuid)'::regprocedure)
    INTO v_def;
  IF position('booking_status = ''cancelled''' IN v_def) > 0 THEN
    RAISE EXCEPTION '2334 prova falhou: confirm_local_booking ainda cancela o proprio pedido';
  END IF;
  IF position('p_ignore_booking_id' IN v_def) = 0
     AND position('v_booking.id' IN v_def) = 0 THEN
    RAISE EXCEPTION '2334 prova falhou: confirm_local_booking nao ignora o proprio pedido';
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
