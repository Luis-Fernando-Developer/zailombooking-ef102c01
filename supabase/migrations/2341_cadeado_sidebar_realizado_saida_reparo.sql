-- 2341: reaplicacao corrigida da 2339 (falhou na transferencia).
-- SCHEMA VIVO EXATO: public.bookings.booking_status existe;
-- public.bookings NAO tem coluna status nem ends_at. Se o editor
-- mostrar bookings.status ou ends_at, a transferencia corrompeu:
-- parar, nao executar, retransmitir em partes menores.
-- Autossuficiente e idempotente; aplicar so esta, nao a 2339.
-- 2341: cadeado da sidebar e realizado apos saida (pedidos Luis 24/12).
-- Sidebar: menu sem permissao aparece travado; quem decide e o
-- servidor (get_my_company_permissions + RLS), nao o DOM/F12.
-- Realizado: saida na recepcao vira realizado; profissional pode
-- marcar realizado se o cliente foi sem registrar saida, mas isso
-- NAO comprova comissao. Comissao so com senha do cliente,
-- confirmacao dele, gestor, ou prazo automatico com chegada
-- registrada (pagamento sozinho nao e presenca).
-- Idempotente. Nomes reais conferidos na 2294/2338.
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
    RAISE EXCEPTION '2341: coluna real de bookings ausente, parar';
  END IF;
  IF to_regclass('public.bookings') IS NULL
     OR to_regclass('public.booking_completion_confirmations') IS NULL
     OR to_regprocedure('public.completion_can_manage(uuid,uuid)') IS NULL
     OR to_regprocedure('public.completion_do_confirm(uuid,text,text,uuid,text)') IS NULL
     OR to_regprocedure('public.hr_apply_service_commission(uuid)') IS NULL
     OR to_regprocedure('public.attendance_verify_code(uuid,text)') IS NULL
     OR to_regprocedure('public.user_has_company_permission(uuid,text)') IS NULL THEN
    RAISE EXCEPTION '2341: objetos reais ausentes, parar';
  END IF;
END $$;

-- Presenca e chegada/saida registradas, nunca pagamento sozinho:
-- marcar realizado num agendamento pago sem cliente presente nao
-- pode virar comissao automatica pelo prazo.
CREATE OR REPLACE FUNCTION public.completion_presence_signal(p_booking_id UUID)
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $fn$
  SELECT CASE
    WHEN b.checked_in_at IS NOT NULL OR b.checked_out_at IS NOT NULL
      THEN 'check_in' ELSE NULL END
  FROM public.bookings b WHERE b.id = p_booking_id;
$fn$;
UPDATE public.booking_completion_confirmations conf_row
   SET presence_signal = NULL, presence_at = NULL, updated_at = now()
  FROM public.bookings b
 WHERE b.id = conf_row.booking_id AND conf_row.status = 'awaiting'
   AND conf_row.presence_signal = 'payment'
   AND b.checked_in_at IS NULL AND b.checked_out_at IS NULL;

-- Marcar realizado (cliente foi embora sem passar na recepcao):
-- so profissional do agendamento/gestor/recepcao autorizada, nao
-- registra saida, nao confirma comprovacao, nao gera comissao.
CREATE OR REPLACE FUNCTION public.booking_mark_completed(p_booking_id UUID)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_booking_state TEXT;
  v_conf_row TEXT;
BEGIN
  SELECT * INTO v_booking FROM public.bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agendamento nao encontrado.'; END IF;
  IF NOT public.completion_can_manage(v_booking.company_id, v_booking.employee_id) THEN
    RAISE EXCEPTION 'Sem permissao para marcar este agendamento como realizado.';
  END IF;
  v_booking_state := lower(coalesce(v_booking.booking_status::text, ''));
  IF v_booking_state IN ('cancelled', 'no_show') THEN
    RAISE EXCEPTION 'Agendamento cancelado ou com falta nao pode ser marcado como realizado.';
  END IF;
  IF v_booking_state <> 'completed' THEN
    PERFORM set_config('zailom.booking_completion_rpc', '1', true);
    UPDATE public.bookings SET booking_status = 'completed' WHERE id = p_booking_id;
  END IF;
  SELECT status INTO v_conf_row FROM public.booking_completion_confirmations
   WHERE booking_id = p_booking_id;
  RETURN coalesce(v_conf_row, 'awaiting');
END;
$fn$;
REVOKE ALL ON FUNCTION public.booking_mark_completed(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.booking_mark_completed(UUID) TO authenticated;

-- Saida/check-in: mesmas funcoes da 2294, agora assinando a
-- transacao para a trava abaixo saber que veio da RPC legitima.
CREATE OR REPLACE FUNCTION public.booking_confirm_checkout(
  p_booking_id UUID, p_code TEXT DEFAULT NULL)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_conf_row public.booking_completion_confirmations%ROWTYPE;
  v_verify TEXT;
  v_booking_state TEXT;
BEGIN
  SELECT * INTO v_booking FROM public.bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agendamento não encontrado.'; END IF;
  IF NOT public.completion_can_manage(v_booking.company_id, v_booking.employee_id) THEN
    RAISE EXCEPTION 'Sem permissão para confirmar a saída neste agendamento.';
  END IF;
  v_booking_state := lower(coalesce(v_booking.booking_status::text, ''));
  IF v_booking_state IN ('cancelled', 'no_show') THEN
    RAISE EXCEPTION 'Agendamento cancelado ou com falta não tem saída para confirmar.';
  END IF;

  SELECT * INTO v_conf_row FROM public.booking_completion_confirmations
   WHERE booking_id = p_booking_id;
  IF FOUND AND v_conf_row.status = 'contested' THEN RETURN 'contested'; END IF;
  IF FOUND AND v_conf_row.status IN ('rejected', 'no_show', 'cancelled') THEN
    RAISE EXCEPTION 'Esta comprovação já foi encerrada (%).', v_conf_row.status;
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
    RAISE EXCEPTION 'Registre a chegada do cliente antes da saída, ou confirme a saída com a senha dele.';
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
CREATE OR REPLACE FUNCTION public.booking_register_checkin(
  p_booking_id UUID, p_code TEXT DEFAULT NULL)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_verify TEXT;
BEGIN
  SELECT * INTO v_booking FROM public.bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agendamento não encontrado.'; END IF;
  IF NOT public.completion_can_manage(v_booking.company_id, v_booking.employee_id) THEN
    RAISE EXCEPTION 'Sem permissão para registrar a chegada neste agendamento.';
  END IF;
  IF lower(coalesce(v_booking.booking_status::text, '')) IN ('cancelled', 'completed', 'no_show') THEN
    RAISE EXCEPTION 'Chegada só pode ser registrada antes da conclusão.';
  END IF;
  IF coalesce(trim(p_code), '') <> '' THEN
    v_verify := public.attendance_verify_code(p_booking_id, p_code);
    IF v_verify <> 'ok' THEN RETURN v_verify; END IF;
  END IF;
  IF v_booking.checked_in_at IS NOT NULL THEN
    RETURN 'checked_in';
  END IF;
  PERFORM set_config('zailom.booking_completion_rpc', '1', true);
  UPDATE public.bookings
     SET checked_in_at = now(), checked_in_by = auth.uid(),
         checked_in_via = CASE WHEN coalesce(trim(p_code), '') <> ''
                               THEN 'attendance_code' ELSE 'manual' END
   WHERE id = p_booking_id;
  RETURN 'checked_in';
END;
$$;

-- Trava no banco: update direto (F12/REST) nao forja realizado,
-- chegada nem saida. So as RPCs acima (que conferem permissao e,
-- na saida com senha, a senha do cliente) e o servidor
-- (service_role/sem auth.uid) mexem nesses campos. Permissao
-- parcial tipo bookings.cancel/bookings.edit nao vira atalho.
CREATE OR REPLACE FUNCTION public.booking_completion_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
BEGIN
  IF auth.uid() IS NULL
     OR coalesce(current_setting('zailom.booking_completion_rpc', true), '') = '1' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.checked_in_at IS NOT NULL OR NEW.checked_out_at IS NOT NULL
       OR lower(coalesce(NEW.booking_status::text, '')) = 'completed' THEN
      RAISE EXCEPTION 'Agendamento novo nao nasce realizado nem com chegada/saida registrada.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.checked_in_at IS DISTINCT FROM OLD.checked_in_at
     OR NEW.checked_in_by IS DISTINCT FROM OLD.checked_in_by
     OR NEW.checked_in_via IS DISTINCT FROM OLD.checked_in_via
     OR NEW.checked_out_at IS DISTINCT FROM OLD.checked_out_at
     OR NEW.checked_out_by IS DISTINCT FROM OLD.checked_out_by
     OR NEW.checked_out_via IS DISTINCT FROM OLD.checked_out_via THEN
    RAISE EXCEPTION 'Chegada e saida so podem ser registradas pela recepcao, com a senha do cliente ou busca por nome/CPF.';
  END IF;
  IF lower(coalesce(NEW.booking_status::text, '')) = 'completed'
     AND lower(coalesce(OLD.booking_status::text, '')) <> 'completed' THEN
    RAISE EXCEPTION 'Use Marcar como realizado: realizado nao comprova comissao sozinho.';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_booking_completion_guard ON public.bookings;
CREATE TRIGGER trg_booking_completion_guard
  BEFORE INSERT OR UPDATE ON public.bookings
  FOR EACH ROW EXECUTE FUNCTION public.booking_completion_guard();

-- Quem ja registrou saida e ficou pendente/confirmado vira
-- realizado. Saida com senha do cliente ja era comprovacao:
-- confirma e aplica a comissao uma vez. Saida manual continua
-- aguardando comprovacao, sem comissao por enquanto.
UPDATE public.bookings
   SET booking_status = 'completed'
 WHERE checked_out_at IS NOT NULL
   AND lower(coalesce(booking_status::text, '')) IN ('pending', 'confirmed');
DO $do$
DECLARE v_row RECORD;
BEGIN
  FOR v_row IN
    SELECT b.id FROM public.bookings b
      JOIN public.booking_completion_confirmations conf_row ON conf_row.booking_id = b.id
     WHERE b.checked_out_via = 'attendance_code'
       AND conf_row.status = 'awaiting'
  LOOP
    PERFORM public.completion_do_confirm(v_row.id, 'client', 'attendance_code', NULL);
  END LOOP;
END $do$;

DO $$
BEGIN
  IF to_regprocedure('public.booking_mark_completed(uuid)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_trigger
                     WHERE tgname = 'trg_booking_completion_guard'
                       AND tgrelid = 'public.bookings'::regclass)
     OR position('payment' IN pg_get_functiondef(
          'public.completion_presence_signal(uuid)'::regprocedure)) > 0
     OR EXISTS (SELECT 1 FROM public.bookings
                 WHERE checked_out_at IS NOT NULL
                   AND lower(coalesce(booking_status::text, '')) IN ('pending', 'confirmed')) THEN
    RAISE EXCEPTION '2341: prova interna falhou, nada aplicado';
  END IF;
END $$;
COMMIT;
NOTIFY pgrst, 'reload schema';
