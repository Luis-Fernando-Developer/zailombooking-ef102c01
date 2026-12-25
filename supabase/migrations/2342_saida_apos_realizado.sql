-- 2342: saida depois de marcar realizado (defeito foto 25/12).
-- Sintoma: realizado + aguardando confirmacao + chegada registrada;
-- "Registrar saida sem senha" dava "Agendamento cancelado ou
-- concluido e imutavel". Causa: booking_confirm_checkout (2341)
-- assina a transacao para a trava de conclusao, mas a trava antiga
-- prevent_locked_booking_update (2054) barrava qualquer UPDATE em
-- completed -- e tambem a saida que conclui (pending/confirmed ->
-- completed mudando checked_out_* junto do status).
-- Correcao estreita: a trava antiga abre excecao SOMENTE para a
-- saida legitima da RPC (assinatura da transacao), mudando apenas
-- chegada/saida (+status ao concluir). Editar qualquer outro campo
-- de agendamento concluido continua imutavel, direto ou nao.
-- Sem forjar comissao: saida manual continua aguardando (comissao
-- so com cliente/gestor/prazo com presenca); saida com a senha do
-- cliente confirma pela completion_do_confirm, como ja era.
-- Idempotente. Nomes reais: bookings.booking_status (nao existe
-- coluna status nem ends_at; se o editor mostrar isso, a
-- transferencia corrompeu: parar e retransmitir em partes menores).
BEGIN;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (VALUES
      ('id'),('company_id'),('employee_id'),('booking_status'),
      ('checked_in_at'),('checked_in_by'),('checked_in_via'),
      ('checked_out_at'),('checked_out_by'),('checked_out_via')
    ) AS required(col_ref)
    WHERE NOT EXISTS (
      SELECT 1 FROM information_schema.columns live_col
       WHERE live_col.table_schema='public'
         AND live_col.table_name='bookings'
         AND live_col.column_name=required.col_ref)) THEN
    RAISE EXCEPTION '2342: coluna real de bookings ausente, parar';
  END IF;
  IF to_regclass('public.bookings') IS NULL
     OR to_regclass('public.booking_completion_confirmations') IS NULL
     OR to_regprocedure('public.prevent_locked_booking_update()') IS NULL
     OR to_regprocedure('public.booking_confirm_checkout(uuid,text)') IS NULL
     OR to_regprocedure('public.completion_can_manage(uuid,uuid)') IS NULL
     OR to_regprocedure('public.completion_do_confirm(uuid,text,text,uuid,text)') IS NULL
     OR to_regprocedure('public.attendance_verify_code(uuid,text)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_trigger
                     WHERE tgname = 'trg_prevent_locked_booking_update'
                       AND tgrelid = 'public.bookings'::regclass
                       AND NOT tgisinternal) THEN
    RAISE EXCEPTION '2342: objetos reais ausentes, parar';
  END IF;
END $$;

-- Trava antiga (2054) + excecao estreita da saida via RPC.
CREATE OR REPLACE FUNCTION public.prevent_locked_booking_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_allowed_no_show_keys TEXT[] := ARRAY[
    'booking_date', 'booking_time', 'start_time', 'end_time', 'employee_id',
    'service_id', 'booking_status', 'updated_at'
  ];
  v_allowed_finalize_keys TEXT[] := ARRAY[
    'booking_status', 'cancellation_reason', 'updated_at'
  ];
  v_allowed_checkout_keys TEXT[] := ARRAY[
    'booking_status', 'checked_in_at', 'checked_in_by', 'checked_in_via',
    'checked_out_at', 'checked_out_by', 'checked_out_via', 'updated_at'
  ];
  v_old_state TEXT := LOWER(COALESCE(OLD.booking_status::TEXT, ''));
  v_new_state TEXT := LOWER(COALESCE(NEW.booking_status::TEXT, ''));
  v_rpc_checkout BOOLEAN;
BEGIN
  -- Saida legitima: RPC assinou a transacao, agendamento aberto ou
  -- ja realizado aguardando/confirmado, termina realizado, so os
  -- campos de chegada/saida mudam, chegada ja registrada nao e
  -- reescrita, e saida manual so "sobe" para saida com senha do
  -- cliente mantendo o horario original da saida.
  v_rpc_checkout :=
    COALESCE(current_setting('zailom.booking_completion_rpc', true), '') = '1'
    AND v_old_state IN ('pending', 'confirmed', 'completed')
    AND v_new_state = 'completed'
    AND NEW.checked_out_at IS NOT NULL
    AND NEW.checked_out_via IN ('manual', 'attendance_code')
    AND (OLD.checked_out_at IS NULL
         OR (OLD.checked_out_via = 'manual'
             AND NEW.checked_out_via = 'attendance_code'
             AND NEW.checked_out_at IS NOT DISTINCT FROM OLD.checked_out_at))
    AND (OLD.checked_in_at IS NULL
         OR (NEW.checked_in_at IS NOT DISTINCT FROM OLD.checked_in_at
             AND NEW.checked_in_by IS NOT DISTINCT FROM OLD.checked_in_by
             AND NEW.checked_in_via IS NOT DISTINCT FROM OLD.checked_in_via))
    AND (to_jsonb(NEW) - v_allowed_checkout_keys)
        IS NOT DISTINCT FROM (to_jsonb(OLD) - v_allowed_checkout_keys)
    AND (v_old_state <> 'completed'
         OR EXISTS (SELECT 1
                      FROM public.booking_completion_confirmations conf_row
                     WHERE conf_row.booking_id = OLD.id
                       AND conf_row.status IN
                           ('awaiting', 'expired_no_presence', 'confirmed')));

  IF v_old_state NOT IN ('cancelled', 'canceled', 'completed', 'no_show')
     AND v_new_state IN ('cancelled', 'canceled', 'completed', 'no_show')
     AND NOT v_rpc_checkout
     AND (to_jsonb(NEW) - v_allowed_finalize_keys)
         IS DISTINCT FROM (to_jsonb(OLD) - v_allowed_finalize_keys) THEN
    RAISE EXCEPTION USING
      MESSAGE = 'Ao cancelar, concluir ou marcar nao compareceu, apenas o status pode ser alterado.',
      DETAIL  = 'booking_finalize_status_only',
      ERRCODE = 'P0001';
  END IF;

  IF v_old_state IN ('cancelled', 'canceled', 'completed')
     AND NOT v_rpc_checkout
     AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
    RAISE EXCEPTION USING
      MESSAGE = 'Agendamento cancelado ou concluido e imutavel.',
      DETAIL  = 'booking_locked_final_status',
      ERRCODE = 'P0001';
  END IF;

  IF v_old_state = 'no_show' THEN
    IF (to_jsonb(NEW) - v_allowed_no_show_keys)
       IS DISTINCT FROM (to_jsonb(OLD) - v_allowed_no_show_keys) THEN
      RAISE EXCEPTION USING
        MESSAGE = 'Agendamento marcado como nao compareceu so pode ser reagendado.',
        DETAIL  = 'booking_no_show_allows_only_reschedule',
        ERRCODE = 'P0001';
    END IF;

    IF v_new_state NOT IN ('no_show', 'confirmed', 'pending') THEN
      RAISE EXCEPTION USING
        MESSAGE = 'Nao compareceu so pode permanecer como esta ou voltar para confirmado/pendente ao reagendar.',
        DETAIL  = 'booking_no_show_invalid_next_status',
        ERRCODE = 'P0001';
    END IF;

    IF NEW.booking_date IS NOT DISTINCT FROM OLD.booking_date
       AND COALESCE(NEW.booking_time,
                    (NEW.start_time AT TIME ZONE 'America/Sao_Paulo')::TIME)
           IS NOT DISTINCT FROM COALESCE(
                    OLD.booking_time,
                    (OLD.start_time AT TIME ZONE 'America/Sao_Paulo')::TIME)
       AND NEW.employee_id IS NOT DISTINCT FROM OLD.employee_id THEN
      RAISE EXCEPTION USING
        MESSAGE = 'Para alterar um nao comparecimento, escolha uma nova data, horario ou profissional.',
        DETAIL  = 'booking_no_show_requires_new_slot',
        ERRCODE = 'P0001';
    END IF;

    IF NOT public.is_slot_available(
      OLD.company_id,
      COALESCE(NEW.employee_id, OLD.employee_id),
      COALESCE(NEW.service_id, OLD.service_id),
      NEW.booking_date,
      COALESCE(NEW.booking_time,
               (NEW.start_time AT TIME ZONE 'America/Sao_Paulo')::TIME),
      OLD.id
    ) THEN
      RAISE EXCEPTION USING
        MESSAGE = 'O novo horario nao esta disponivel na escala atual.',
        DETAIL  = 'booking_no_show_slot_unavailable',
        ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- Saida (mesma RPC da 2341) + repeticao idempotente: saida ja
-- registrada nao bate na trava de novo; repetir sem senha devolve
-- o estado atual, e senha depois de saida manual confirma sem
-- mudar o horario original da saida.
CREATE OR REPLACE FUNCTION public.booking_confirm_checkout(
  p_booking_id UUID, p_code TEXT DEFAULT NULL)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_conf_row public.booking_completion_confirmations%ROWTYPE;
  v_verify TEXT;
  v_booking_state TEXT;
BEGIN
  SELECT * INTO v_booking FROM public.bookings
   WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agendamento nao encontrado.'; END IF;
  IF NOT public.completion_can_manage(v_booking.company_id, v_booking.employee_id) THEN
    RAISE EXCEPTION 'Sem permissao para confirmar a saida neste agendamento.';
  END IF;
  v_booking_state := lower(coalesce(v_booking.booking_status::text, ''));
  IF v_booking_state IN ('cancelled', 'no_show') THEN
    RAISE EXCEPTION 'Agendamento cancelado ou com falta nao tem saida para confirmar.';
  END IF;

  SELECT * INTO v_conf_row FROM public.booking_completion_confirmations
   WHERE booking_id = p_booking_id;
  IF FOUND AND v_conf_row.status = 'contested' THEN RETURN 'contested'; END IF;
  IF FOUND AND v_conf_row.status IN ('rejected', 'no_show', 'cancelled') THEN
    RAISE EXCEPTION 'Esta comprovacao ja foi encerrada (%).', v_conf_row.status;
  END IF;

  -- Saida ja registrada: repetir nao reescreve nada. Sem senha, ou
  -- ja confirmado, devolve o estado; com a senha do cliente depois
  -- de saida manual, segue para confirmar a comprovacao abaixo.
  IF v_booking.checked_out_at IS NOT NULL
     AND (coalesce(trim(p_code), '') = ''
          OR (FOUND AND v_conf_row.status = 'confirmed')) THEN
    IF FOUND AND v_conf_row.status = 'confirmed' THEN RETURN 'confirmed'; END IF;
    RETURN 'awaiting';
  END IF;

  PERFORM set_config('zailom.booking_completion_rpc', '1', true);
  IF coalesce(trim(p_code), '') <> '' THEN
    v_verify := public.attendance_verify_code(p_booking_id, p_code);
    IF v_verify <> 'ok' THEN RETURN v_verify; END IF;
    UPDATE public.bookings
       SET checked_in_at = coalesce(checked_in_at, now()),
           checked_in_by = coalesce(checked_in_by, auth.uid()),
           checked_in_via = coalesce(checked_in_via, 'attendance_code'),
           checked_out_at = coalesce(checked_out_at, now()),
           checked_out_by = auth.uid(),
           checked_out_via = 'attendance_code',
           booking_status = CASE WHEN v_booking_state IN ('pending', 'confirmed')
                                 THEN 'completed' ELSE booking_status END
     WHERE id = p_booking_id;
    RETURN public.completion_do_confirm(
      p_booking_id, 'client', 'attendance_code', NULL);
  END IF;

  IF v_booking.checked_in_at IS NULL THEN
    RAISE EXCEPTION 'Registre a chegada do cliente antes da saida, ou confirme a saida com a senha dele.';
  END IF;
  UPDATE public.bookings
     SET checked_out_at = coalesce(checked_out_at, now()),
         checked_out_by = auth.uid(),
         checked_out_via = coalesce(checked_out_via, 'manual'),
         booking_status = CASE WHEN v_booking_state IN ('pending', 'confirmed')
                               THEN 'completed' ELSE booking_status END
   WHERE id = p_booking_id;
  SELECT * INTO v_conf_row FROM public.booking_completion_confirmations
   WHERE booking_id = p_booking_id;
  IF FOUND AND v_conf_row.status = 'confirmed' THEN RETURN 'confirmed'; END IF;
  RETURN 'awaiting';
END;
$$;
REVOKE ALL ON FUNCTION public.booking_confirm_checkout(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.booking_confirm_checkout(UUID, TEXT)
  TO authenticated;

DO $$
BEGIN
  IF position('zailom.booking_completion_rpc' IN pg_get_functiondef(
       'public.prevent_locked_booking_update()'::regprocedure)) = 0
     OR position('booking_locked_final_status' IN pg_get_functiondef(
       'public.prevent_locked_booking_update()'::regprocedure)) = 0
     OR position('v_rpc_checkout' IN pg_get_functiondef(
       'public.prevent_locked_booking_update()'::regprocedure)) = 0
     OR NOT EXISTS (SELECT 1 FROM pg_trigger
                     WHERE tgname = 'trg_prevent_locked_booking_update'
                       AND tgrelid = 'public.bookings'::regclass
                       AND NOT tgisinternal) THEN
    RAISE EXCEPTION '2342: prova interna falhou, nada aplicado';
  END IF;
END $$;
COMMIT;
NOTIFY pgrst, 'reload schema';
