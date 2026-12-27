-- DO NOT APPLY: falhou no guard (rollback) em 27/12; substituida pela 2379.
-- 2378: Pix pago sem booking por enum booking_status vazio (27/12 09:31).
-- Reprodução anon exata no vivo: confirm_online_booking_payment retornou
-- 22P02 invalid input value for enum booking_status: "". O insert da 2377
-- já usa 'confirmed'::booking_status; o '' vem de função/trigger/política
-- viva divergente (ex.: coalesce(booking_status,'') sem ::text).
-- Corrige todos os irmãos no schema public e, se ainda falhar, devolve
-- contexto exato no DETAIL sem mostrar erro cru ao cliente.
BEGIN;

DO $patch$
DECLARE
  r record;
  v_def text;
  v_new text;
  v_q text := chr(39);
  v_empty text := chr(39) || chr(39);
BEGIN
  FOR r IN
    SELECT p.oid, p.proname, pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.prokind IN ('f', 'p')
       AND p.prosrc ~* 'booking_status'
       AND position(v_empty IN p.prosrc) > 0
  LOOP
    v_def := pg_get_functiondef(r.oid);
    v_new := v_def;
    v_new := regexp_replace(v_new,
      'coalesce\(\s*(([A-Za-z_][A-Za-z0-9_]*\.)?booking_status)\s*,\s*' || v_empty || '\)',
      'coalesce(\1::text,' || v_empty || ')', 'gi');
    v_new := regexp_replace(v_new,
      'nullif\(\s*(([A-Za-z_][A-Za-z0-9_]*\.)?booking_status)\s*,\s*' || v_empty || '\)',
      'nullif(\1::text,' || v_empty || ')', 'gi');
    v_new := regexp_replace(v_new,
      '(^|[^A-Za-z0-9_.])(([A-Za-z_][A-Za-z0-9_]*\.)?booking_status)\s*(=|<>|!=)\s*' || v_empty,
      '\1\2::text \4 ' || v_empty, 'gi');
    v_new := regexp_replace(v_new,
      v_empty || '\s*(=|<>|!=)\s*(([A-Za-z_][A-Za-z0-9_]*\.)?booking_status)\M',
      v_empty || ' \1 \2::text', 'gi');
    v_new := regexp_replace(v_new,
      '(^|[^A-Za-z0-9_.])(([A-Za-z_][A-Za-z0-9_]*\.)?booking_status)\s+IN\s*\(\s*' || v_empty,
      '\1\2::text IN (' || v_empty, 'gi');
    v_new := regexp_replace(v_new,
      'CASE\s+(([A-Za-z_][A-Za-z0-9_]*\.)?booking_status)\s+WHEN\s+' || v_empty,
      'CASE \1::text WHEN ' || v_empty, 'gi');
    IF v_new IS DISTINCT FROM v_def THEN
      BEGIN
        EXECUTE v_new;
      EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION '2378: falha ao corrigir %(%) : %', r.proname, r.args, SQLERRM;
      END;
    END IF;
  END LOOP;

  FOR r IN
    SELECT schemaname, tablename, policyname, qual, with_check
      FROM pg_policies
     WHERE schemaname = 'public'
       AND (coalesce(qual, '') ~* 'booking_status' OR coalesce(with_check, '') ~* 'booking_status')
       AND position(v_empty IN coalesce(qual, '') || coalesce(with_check, '')) > 0
  LOOP
    v_new := regexp_replace(coalesce(r.qual, ''),
      'coalesce\(\s*(([A-Za-z_][A-Za-z0-9_]*\.)?booking_status)\s*,\s*' || v_empty || '\)',
      'coalesce(\1::text,' || v_empty || ')', 'gi');
    v_def := regexp_replace(coalesce(r.with_check, ''),
      'coalesce\(\s*(([A-Za-z_][A-Za-z0-9_]*\.)?booking_status)\s*,\s*' || v_empty || '\)',
      'coalesce(\1::text,' || v_empty || ')', 'gi');
    IF v_new IS DISTINCT FROM coalesce(r.qual, '') THEN
      EXECUTE format('ALTER POLICY %I ON %I.%I USING (%s)', r.policyname, r.schemaname, r.tablename, v_new);
    END IF;
    IF v_def IS DISTINCT FROM coalesce(r.with_check, '') THEN
      EXECUTE format('ALTER POLICY %I ON %I.%I WITH CHECK (%s)', r.policyname, r.schemaname, r.tablename, v_def);
    END IF;
  END LOOP;
END
$patch$;

-- Se a fonte for constraint/default/WHEN de trigger, aborta nomeando o
-- objeto em vez de fingir correção.
DO $guard$
DECLARE v_bad text;
BEGIN
  SELECT string_agg(obj, '; ') INTO v_bad FROM (
    SELECT 'constraint ' || c.conname || ' em ' || rel.relname AS obj
      FROM pg_constraint c
      JOIN pg_class rel ON rel.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = rel.relnamespace
     WHERE n.nspname = 'public'
       AND pg_get_constraintdef(c.oid) ~* 'booking_status\s*,\s*''''|booking_status\s*(=|<>|!=)\s*'''''
    UNION ALL
    SELECT 'default ' || rel.relname || '.' || att.attname
      FROM pg_attrdef d
      JOIN pg_class rel ON rel.oid = d.adrelid
      JOIN pg_namespace n ON n.oid = rel.relnamespace
      JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = d.adnum
     WHERE n.nspname = 'public'
       AND pg_get_expr(d.adbin, d.adrelid) ~* 'booking_status\s*,\s*''''|booking_status\s*(=|<>|!=)\s*'''''
    UNION ALL
    SELECT 'trigger WHEN ' || t.tgname || ' em ' || rel.relname
      FROM pg_trigger t
      JOIN pg_class rel ON rel.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = rel.relnamespace
     WHERE n.nspname = 'public' AND NOT t.tgisinternal AND t.tgqual IS NOT NULL
       AND pg_get_expr(t.tgqual, t.tgrelid) ~* 'booking_status\s*,\s*''''|booking_status\s*(=|<>|!=)\s*'''''
  ) s;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '2378: enum vazio fora de função/política: %', v_bad;
  END IF;

  SELECT string_agg(proname, ', ') INTO v_bad
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
     AND p.prosrc ~* 'coalesce\(\s*([A-Za-z_][A-Za-z0-9_]*\.)?booking_status\s*,\s*''''\)';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '2378: ainda há coalesce(booking_status,'''') em: %', v_bad;
  END IF;
END
$guard$;

CREATE OR REPLACE FUNCTION public.confirm_online_booking_payment(p_hold_id uuid, p_payment_id text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE
  v_hold public.booking_slot_holds%ROWTYPE;
  v_payment public.booking_payments%ROWTYPE;
  v_booking_id uuid;
  v_is_service_role boolean := COALESCE(auth.role(),'')='service_role';
  v_ctx text; v_detail text; v_state text; v_msg text;
BEGIN
  SELECT * INTO v_payment FROM public.booking_payments
   WHERE provider_payment_id=p_payment_id
      OR asaas_id::text=p_payment_id
      OR id::text=p_payment_id
   ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pagamento não encontrado para este agendamento.'; END IF;
  IF v_payment.booking_id IS NOT NULL THEN RETURN v_payment.booking_id; END IF;

  SELECT * INTO v_hold FROM public.booking_slot_holds WHERE id=p_hold_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Reserva do horário não encontrada. Escolha o horário novamente.'; END IF;
  IF auth.uid() IS NOT NULL AND NOT v_is_service_role AND NOT EXISTS (
    SELECT 1 FROM public.clients WHERE id=v_hold.client_id AND user_id=auth.uid()
  ) THEN RAISE EXCEPTION 'Esta reserva não pertence à sua sessão.'; END IF;
  IF v_hold.status='converted' THEN
    SELECT booking_id INTO v_booking_id FROM public.booking_payments WHERE id=v_payment.id;
    IF v_booking_id IS NOT NULL THEN RETURN v_booking_id; END IF;
  END IF;
  IF v_payment.company_id<>v_hold.company_id
     OR COALESCE(v_payment.metadata->>'client_id','')<>v_hold.client_id::text THEN
    RAISE EXCEPTION 'Pagamento não corresponde a esta reserva.';
  END IF;
  IF lower(COALESCE(v_payment.status::text,'')) NOT IN ('paid','confirmed','received','settled') THEN
    RAISE EXCEPTION 'Pagamento ainda não confirmado pelo provedor.';
  END IF;
  IF v_hold.status NOT IN ('active','expired') THEN
    RAISE EXCEPTION USING MESSAGE='O tempo para concluir a reserva acabou. O horário foi liberado.',
      DETAIL='hold_expired', ERRCODE='P0001';
  END IF;
  IF v_hold.expires_at<=now()
     AND COALESCE(v_payment.paid_at, v_payment.created_at) > v_hold.expires_at THEN
    UPDATE public.booking_slot_holds SET status='expired',updated_at=now() WHERE id=v_hold.id AND status='active';
    RAISE EXCEPTION USING MESSAGE='O tempo para concluir a reserva acabou. O horário foi liberado.',
      DETAIL='hold_expired', ERRCODE='P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM public.bookings b
              WHERE b.company_id=v_hold.company_id AND b.employee_id=v_hold.employee_id
                AND b.booking_status NOT IN ('cancelled','no_show')
                AND b.start_time < v_hold.end_time AND b.end_time > v_hold.start_time) THEN
    RAISE EXCEPTION 'Pagamento recebido, mas este horário já foi ocupado. Fale com a empresa para remarcar sem pagar de novo.';
  END IF;

  BEGIN
    INSERT INTO public.bookings (
      company_id,employee_id,service_id,combo_id,client_id,booking_time,
      start_time,end_time,booking_date,duration_minutes,price,total_price,notes,
      created_source,booking_status,payment_status,payment_method)
    VALUES (
      v_hold.company_id,v_hold.employee_id,
      COALESCE(NULLIF(v_payment.metadata->'booking_data'->>'service_id','')::uuid, v_hold.service_id),
      NULLIF(COALESCE(v_payment.metadata->>'combo_id',v_payment.metadata->'booking_data'->>'combo_id'),'')::uuid,
      v_hold.client_id,v_hold.booking_time,v_hold.start_time,v_hold.end_time,v_hold.booking_date,
      GREATEST(1,ROUND(EXTRACT(EPOCH FROM (v_hold.end_time-v_hold.start_time))/60)::int),
      v_payment.amount,v_payment.amount,
      COALESCE(v_payment.metadata->'booking_data'->>'notes',''),
      'landingpage','confirmed'::public.booking_status,'confirmed','online')
    RETURNING id INTO v_booking_id;

    UPDATE public.booking_payments SET booking_id=v_booking_id,status='confirmed',updated_at=now() WHERE id=v_payment.id;
    UPDATE public.booking_slot_holds SET status='converted',updated_at=now() WHERE id=v_hold.id;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_ctx = PG_EXCEPTION_CONTEXT, v_detail = PG_EXCEPTION_DETAIL;
    v_state := SQLSTATE; v_msg := SQLERRM;
    RAISE EXCEPTION USING
      MESSAGE='Pagamento recebido, mas não foi possível concluir o agendamento agora. Não pague de novo: tente concluir novamente em instantes ou fale com a empresa.',
      DETAIL=coalesce(v_detail,'') || ' | ' || v_msg || ' | ' || coalesce(v_ctx,''),
      ERRCODE=v_state;
  END;
  RETURN v_booking_id;
END $$;
REVOKE ALL ON FUNCTION public.confirm_online_booking_payment(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.confirm_online_booking_payment(uuid,text) TO anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.confirm_existing_booking_payment(p_booking_id uuid, p_payment_id text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_booking public.bookings%ROWTYPE; v_payment public.booking_payments%ROWTYPE;
  v_is_service_role boolean := COALESCE(auth.role(),'')='service_role';
  v_ctx text; v_detail text; v_state text; v_msg text;
BEGIN
  SELECT * INTO v_booking FROM public.bookings WHERE id=p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agendamento não encontrado.'; END IF;
  IF auth.uid() IS NOT NULL AND NOT v_is_service_role AND NOT EXISTS (SELECT 1 FROM public.clients c WHERE c.id=v_booking.client_id AND c.company_id=v_booking.company_id AND c.user_id=auth.uid())
    THEN RAISE EXCEPTION 'Este agendamento não pertence à sua sessão.'; END IF;
  SELECT * INTO v_payment FROM public.booking_payments
   WHERE booking_id=p_booking_id AND (id::text=p_payment_id OR provider_payment_id=p_payment_id OR asaas_id::text=p_payment_id)
   ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pagamento não encontrado para este agendamento.'; END IF;
  IF lower(COALESCE(v_payment.status::text,'')) NOT IN ('paid','confirmed','received','settled')
    THEN RAISE EXCEPTION 'Pagamento ainda não confirmado pelo provedor.'; END IF;
  BEGIN
    UPDATE public.booking_payments SET status='confirmed',updated_at=now() WHERE id=v_payment.id;
    UPDATE public.bookings SET payment_status='confirmed',payment_method='online',
      booking_status=CASE WHEN lower(COALESCE(booking_status::text,'')) IN ('cancelled','canceled','rejected','no_show')
        THEN booking_status ELSE 'confirmed'::public.booking_status END,
      updated_at=now() WHERE id=p_booking_id;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_ctx = PG_EXCEPTION_CONTEXT, v_detail = PG_EXCEPTION_DETAIL;
    v_state := SQLSTATE; v_msg := SQLERRM;
    RAISE EXCEPTION USING
      MESSAGE='Pagamento recebido, mas não foi possível concluir o agendamento agora. Não pague de novo: tente concluir novamente em instantes ou fale com a empresa.',
      DETAIL=coalesce(v_detail,'') || ' | ' || v_msg || ' | ' || coalesce(v_ctx,''),
      ERRCODE=v_state;
  END;
  RETURN p_booking_id;
END $$;
REVOKE ALL ON FUNCTION public.confirm_existing_booking_payment(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.confirm_existing_booking_payment(uuid,text) TO anon,authenticated,service_role;

NOTIFY pgrst,'reload schema';
COMMIT;
