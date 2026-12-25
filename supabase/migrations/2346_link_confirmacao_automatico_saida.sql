-- 2346: confirmation link sent automatically after checkout.
-- After staff registers checkout without the client code, the
-- confirmation stays awaiting and the client receives a link by
-- WhatsApp and e-mail (notify-booking-event), plus the same
-- confirmation in the client area. The link token is derived in
-- the Edge Function with HMAC over the attendance code hash, so
-- the 6-digit code itself never appears in the path and cannot
-- be guessed from the link. Only the token hash is stored here
-- (same token_hash the token RPCs already verify).
-- Claim columns make the automatic send idempotent: double
-- clicks and retries do not duplicate messages; a manual resend
-- by staff (force) reuses the same link.
-- ASCII only. Real objects: bookings.booking_status,
-- bookings.checked_out_at, booking_completion_confirmations.
-- If the editor shows other names, the transfer corrupted it:
-- stop and retransmit in smaller parts. Do not adapt.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.bookings') IS NULL
     OR to_regclass('public.booking_completion_confirmations') IS NULL
     OR to_regprocedure('public.completion_get_by_token(text)') IS NULL
     OR to_regprocedure('public.completion_act_by_token(text,text,text)') IS NULL THEN
    RAISE EXCEPTION '2346: base objects missing (wrong project?)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'bookings'
       AND column_name = 'checked_out_at'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'bookings'
       AND column_name = 'booking_status'
  ) THEN
    RAISE EXCEPTION '2346: bookings columns missing (wrong project?)';
  END IF;
END $$;

ALTER TABLE public.booking_completion_confirmations
  ADD COLUMN IF NOT EXISTS notice_claimed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS notice_sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS notice_whatsapp_status TEXT,
  ADD COLUMN IF NOT EXISTS notice_email_status TEXT;

-- Claim the automatic send for one booking. Service role only
-- (the Edge Function derives the token and passes only its hash).
-- Returns claimed=false with a reason when there is nothing to
-- send or the notice already went out.
CREATE OR REPLACE FUNCTION public.completion_notice_claim(
  p_booking_id UUID, p_token_hash TEXT, p_force BOOLEAN DEFAULT false)
RETURNS TABLE(claimed BOOLEAN, reason TEXT, deadline_at TIMESTAMPTZ)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_conf public.booking_completion_confirmations%ROWTYPE;
BEGIN
  IF coalesce(trim(p_token_hash), '') = '' THEN
    RETURN QUERY SELECT false, 'no_token'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  SELECT * INTO v_booking FROM public.bookings
   WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'booking_not_found'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;
  IF lower(coalesce(v_booking.booking_status::text, '')) <> 'completed'
     OR v_booking.checked_out_at IS NULL THEN
    RETURN QUERY SELECT false, 'checkout_not_registered'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  SELECT * INTO v_conf FROM public.booking_completion_confirmations
   WHERE booking_id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'no_confirmation'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;
  IF v_conf.status NOT IN ('awaiting', 'expired_no_presence') THEN
    RETURN QUERY SELECT false, ('already_' || v_conf.status)::TEXT, v_conf.deadline_at;
    RETURN;
  END IF;

  -- Idempotent automatic send: already delivered, or claimed in
  -- the last 10 minutes by a send still in flight, does not send
  -- again. A failed claim older than that may retry. Manual
  -- resend (force, staff only in the Edge Function) always sends.
  IF NOT coalesce(p_force, false)
     AND v_conf.notice_claimed_at IS NOT NULL
     AND (v_conf.notice_sent_at IS NOT NULL
          OR v_conf.notice_claimed_at > now() - interval '10 minutes') THEN
    RETURN QUERY SELECT false, 'already_sent'::TEXT, v_conf.deadline_at;
    RETURN;
  END IF;

  UPDATE public.booking_completion_confirmations
     SET token_hash = trim(p_token_hash),
         notice_claimed_at = now(),
         notice_whatsapp_status = NULL,
         notice_email_status = NULL,
         updated_at = now()
   WHERE id = v_conf.id;

  RETURN QUERY SELECT true, 'claimed'::TEXT, v_conf.deadline_at;
END;
$$;

-- Record the per-channel outcome of the claimed send.
CREATE OR REPLACE FUNCTION public.completion_notice_finish(
  p_booking_id UUID, p_whatsapp_status TEXT, p_email_status TEXT)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE public.booking_completion_confirmations
     SET notice_whatsapp_status = p_whatsapp_status,
         notice_email_status = p_email_status,
         notice_sent_at = CASE
           WHEN p_whatsapp_status = 'sent' OR p_email_status = 'sent'
           THEN now() ELSE notice_sent_at END,
         updated_at = now()
   WHERE booking_id = p_booking_id;
END;
$$;

REVOKE ALL ON FUNCTION public.completion_notice_claim(UUID, TEXT, BOOLEAN)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.completion_notice_finish(UUID, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.completion_notice_claim(UUID, TEXT, BOOLEAN)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.completion_notice_finish(UUID, TEXT, TEXT)
  TO service_role;

DO $$
BEGIN
  IF to_regprocedure('public.completion_notice_claim(uuid,text,boolean)') IS NULL
     OR to_regprocedure('public.completion_notice_finish(uuid,text,text)') IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'booking_completion_confirmations'
          AND column_name = 'notice_claimed_at') THEN
    RAISE EXCEPTION '2346: proof failed';
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
