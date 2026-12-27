-- Senha de atendimento ÚNICA por agendamento: nasce uma vez e é
-- sempre a mesma no painel do cliente, no reenvio (e-mail/WhatsApp)
-- e na impressão. p_regenerate é ignorado (compatibilidade): nunca
-- gera outra senha para um booking que já tem uma.
BEGIN;

-- Reconcilia legado: se o espelho em texto (o que o cliente viu)
-- diverge do hash, o espelho manda e o hash passa a conferir com ele.
UPDATE public.booking_attendance_codes a
   SET code_hash = public.attendance_code_hash(a.company_id, b.attendance_code),
       updated_at = now()
  FROM public.bookings b
 WHERE b.id = a.booking_id
   AND nullif(trim(coalesce(b.attendance_code, '')), '') IS NOT NULL
   AND a.code_hash <> public.attendance_code_hash(a.company_id, b.attendance_code);

CREATE OR REPLACE FUNCTION public.booking_attendance_code_issue(
  p_booking_id UUID, p_regenerate BOOLEAN DEFAULT false)
RETURNS TABLE(code TEXT, already_issued BOOLEAN, issued_at TIMESTAMPTZ)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_existing public.booking_attendance_codes%ROWTYPE;
  v_code TEXT;
BEGIN
  -- p_regenerate ignorado de propósito: senha nunca é trocada.
  SELECT * INTO v_booking FROM public.bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agendamento não encontrado.'; END IF;
  IF NOT (
    public.completion_can_manage(v_booking.company_id, v_booking.employee_id)
    OR EXISTS (
      SELECT 1 FROM public.clients cl
       WHERE cl.id = v_booking.client_id AND cl.user_id = auth.uid()
         AND cl.company_id = v_booking.company_id)
  ) THEN
    RAISE EXCEPTION 'Sem permissão para ver a senha deste agendamento.';
  END IF;
  IF lower(coalesce(v_booking.booking_status::text, '')) IN ('cancelled', 'no_show') THEN
    RAISE EXCEPTION 'Agendamento cancelado não recebe senha de atendimento.';
  END IF;

  SELECT * INTO v_existing FROM public.booking_attendance_codes
   WHERE booking_id = p_booking_id;
  IF FOUND THEN
    v_code := nullif(trim(coalesce(v_booking.attendance_code, '')), '');
    IF v_code IS NOT NULL THEN
      -- Mesma senha de sempre (painel/reenvio/impressão).
      RETURN QUERY SELECT v_code, true, v_existing.issued_at;
      RETURN;
    END IF;
    -- Legado sem espelho em texto: irrecuperável (só hash). Gera
    -- uma única vez, grava o espelho e daí em diante é estável.
    v_code := public.attendance_generate_code(v_booking.company_id);
    UPDATE public.booking_attendance_codes
       SET code_hash = public.attendance_code_hash(v_booking.company_id, v_code),
           code_attempts = 0, updated_at = now()
     WHERE booking_id = p_booking_id;
    UPDATE public.bookings SET attendance_code = v_code WHERE id = p_booking_id;
    RETURN QUERY SELECT v_code, true, v_existing.issued_at;
    RETURN;
  END IF;

  v_code := public.attendance_generate_code(v_booking.company_id);
  INSERT INTO public.booking_attendance_codes
    (booking_id, company_id, code_hash, code_attempts, issued_at, updated_at)
  VALUES
    (p_booking_id, v_booking.company_id,
     public.attendance_code_hash(v_booking.company_id, v_code), 0, now(), now())
  ON CONFLICT (booking_id) DO NOTHING;
  IF NOT FOUND THEN
    SELECT attendance_code INTO v_code FROM public.bookings WHERE id = p_booking_id;
    RETURN QUERY SELECT v_code, true, now();
    RETURN;
  END IF;
  UPDATE public.bookings SET attendance_code = v_code WHERE id = p_booking_id;
  RETURN QUERY SELECT v_code, false, now();
END;
$$;

-- Reenvio (e-mail/WhatsApp): devolve sempre a MESMA senha já
-- emitida; só gera se o agendamento ainda não tiver nenhuma.
CREATE OR REPLACE FUNCTION public.booking_attendance_code_issue_for_service(
  p_booking_id UUID, p_code TEXT DEFAULT NULL)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_existing public.booking_attendance_codes%ROWTYPE;
  v_code TEXT;
BEGIN
  SELECT * INTO v_booking FROM public.bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF lower(coalesce(v_booking.booking_status::text, '')) IN ('cancelled', 'no_show') THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_existing FROM public.booking_attendance_codes
   WHERE booking_id = p_booking_id;
  IF FOUND THEN
    v_code := nullif(trim(coalesce(v_booking.attendance_code, '')), '');
    IF v_code IS NOT NULL THEN RETURN v_code; END IF;
    v_code := public.attendance_generate_code(v_booking.company_id);
    UPDATE public.booking_attendance_codes
       SET code_hash = public.attendance_code_hash(v_booking.company_id, v_code),
           code_attempts = 0, updated_at = now()
     WHERE booking_id = p_booking_id;
    UPDATE public.bookings SET attendance_code = v_code WHERE id = p_booking_id;
    RETURN v_code;
  END IF;

  v_code := public.attendance_generate_code(v_booking.company_id);
  INSERT INTO public.booking_attendance_codes
    (booking_id, company_id, code_hash, code_attempts, issued_at, updated_at)
  VALUES
    (p_booking_id, v_booking.company_id,
     public.attendance_code_hash(v_booking.company_id, v_code), 0, now(), now())
  ON CONFLICT (booking_id) DO NOTHING;
  IF NOT FOUND THEN
    SELECT attendance_code INTO v_code FROM public.bookings WHERE id = p_booking_id;
    RETURN v_code;
  END IF;
  UPDATE public.bookings SET attendance_code = v_code WHERE id = p_booking_id;
  RETURN v_code;
END;
$$;

REVOKE ALL ON FUNCTION public.booking_attendance_code_issue_for_service(UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_attendance_code_issue_for_service(UUID, TEXT)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.booking_attendance_code_issue(UUID, BOOLEAN)
  TO authenticated;

COMMIT;
