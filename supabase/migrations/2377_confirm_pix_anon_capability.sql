-- 2377: confirmação Pix do cliente sem login (27/12 09:19, R$45 sem QR).
-- Causa exata: 2376 revogou anon; cliente na landing sem sessão é anon e
-- o RPC retornava 42501 permission denied. Pagamento confirmed, booking
-- nunca nascia e a tela mostrava sucesso com 'Aguardando pagamento'.
-- Correção: anon pode confirmar com posse de hold_id+payment_id (UUIDs),
-- pagamento confirmado e correspondência hold/pagamento/cliente/empresa;
-- sessão logada continua conferindo dono. Hold vencido mas pago antes do
-- vencimento conclui se o horário seguir livre (repara pagos encalhados).
-- Vivo: pagamento confirmed sem QR, booking_id nulo, hold expirado pelo erro;
-- metadata booking_status='pending'. Redefine confirmações com cast explícito
-- 'confirmed'::booking_status (nunca ''), idempotente.
BEGIN;
DROP FUNCTION IF EXISTS public.release_booking_slot_hold(uuid);
CREATE FUNCTION public.release_booking_slot_hold(p_hold_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_count integer;
BEGIN
  UPDATE public.booking_slot_holds
     SET status='expired', expires_at=least(expires_at,now()), updated_at=now()
   WHERE id=p_hold_id AND status NOT IN ('converted','confirmed','completed');
  GET DIAGNOSTICS v_count=ROW_COUNT;
  RETURN v_count>0;
END $$;
REVOKE ALL ON FUNCTION public.release_booking_slot_hold(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.release_booking_slot_hold(uuid) TO anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.confirm_online_booking_payment(p_hold_id uuid, p_payment_id text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE
  v_hold public.booking_slot_holds%ROWTYPE;
  v_payment public.booking_payments%ROWTYPE;
  v_booking_id uuid;
  v_is_service_role boolean := COALESCE(auth.role(),'')='service_role';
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
  -- Pago dentro do prazo mas confirmação encalhou: só conclui se livre.
  IF EXISTS (SELECT 1 FROM public.bookings b
              WHERE b.company_id=v_hold.company_id AND b.employee_id=v_hold.employee_id
                AND b.booking_status NOT IN ('cancelled','no_show')
                AND b.start_time < v_hold.end_time AND b.end_time > v_hold.start_time) THEN
    RAISE EXCEPTION 'Pagamento recebido, mas este horário já foi ocupado. Fale com a empresa para remarcar sem pagar de novo.';
  END IF;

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
  RETURN v_booking_id;
END $$;
REVOKE ALL ON FUNCTION public.confirm_online_booking_payment(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.confirm_online_booking_payment(uuid,text) TO anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.confirm_existing_booking_payment(p_booking_id uuid, p_payment_id text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_booking public.bookings%ROWTYPE; v_payment public.booking_payments%ROWTYPE;
  v_is_service_role boolean := COALESCE(auth.role(),'')='service_role';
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
  UPDATE public.booking_payments SET status='confirmed',updated_at=now() WHERE id=v_payment.id;
  UPDATE public.bookings SET payment_status='confirmed',payment_method='online',
    booking_status=CASE WHEN lower(COALESCE(booking_status::text,'')) IN ('cancelled','canceled','rejected','no_show')
      THEN booking_status ELSE 'confirmed'::public.booking_status END,
    updated_at=now() WHERE id=p_booking_id;
  RETURN p_booking_id;
END $$;
REVOKE ALL ON FUNCTION public.confirm_existing_booking_payment(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.confirm_existing_booking_payment(uuid,text) TO anon,authenticated,service_role;

NOTIFY pgrst,'reload schema';
COMMIT;
