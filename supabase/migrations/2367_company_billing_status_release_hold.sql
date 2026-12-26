-- 2367: função ausente no vivo + liberação de hold após erro.
BEGIN;
CREATE OR REPLACE FUNCTION public.company_billing_status(_company_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  RETURN public.enforce_subscription_status(_company_id);
END $$;
REVOKE ALL ON FUNCTION public.company_billing_status(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.company_billing_status(uuid) TO anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.release_booking_slot_hold(p_hold_id uuid)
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
NOTIFY pgrst,'reload schema';
COMMIT;
