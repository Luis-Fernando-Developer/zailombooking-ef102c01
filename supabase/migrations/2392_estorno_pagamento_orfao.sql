-- 2392 — Pagamento online pago sem agendamento (hold expirado e
-- conversão não concluída) não é saldo da empresa: após 24h sem
-- vínculo, entra no mesmo retry automático de estorno. O registro
-- nunca é apagado; só sai do estado órfão com prova de estorno.
BEGIN;

CREATE OR REPLACE FUNCTION public.claim_due_refund_retries(p_limit int DEFAULT 5)
RETURNS TABLE (payment_id uuid, booking_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT p.id
      FROM public.booking_payments p
      LEFT JOIN public.bookings b ON b.id = p.booking_id
     WHERE p.provider = 'zailom_pay'
       AND lower(coalesce(p.status::text,'')) IN ('confirmed','paid','received')
       AND (p.refund_claimed_until IS NULL OR p.refund_claimed_until <= now())
       AND (
         -- Cancelado pago: regra existente.
         (p.booking_id IS NOT NULL
          AND p.refund_status IN ('requested','processing','failed')
          AND lower(coalesce(b.booking_status::text,'')) IN ('cancelled','canceled')
          AND coalesce(p.refund_next_attempt_at,
                coalesce(p.refund_last_attempt_at, p.refund_requested_at, now())
                  + interval '1 minute') <= now())
         OR
         -- Órfão: pago há mais de 24h, sem agendamento e hold
         -- expirado/liberado/cancelado (ou hold já inexistente).
         (p.booking_id IS NULL
          AND coalesce(p.paid_at, p.created_at) <= now() - interval '24 hours'
          AND (p.refund_status IS NULL
               OR p.refund_status IN ('requested','processing','failed'))
          AND coalesce(p.refund_next_attempt_at, now()) <= now()
          AND NOT EXISTS (
            SELECT 1 FROM public.booking_slot_holds h
             WHERE h.id::text = p.metadata->>'hold_id'
               AND lower(coalesce(h.status::text,'')) NOT IN
                   ('expired','released','cancelled','canceled')
          ))
       )
     ORDER BY coalesce(p.refund_next_attempt_at, p.refund_requested_at, p.paid_at, p.created_at)
     LIMIT LEAST(GREATEST(coalesce(p_limit, 5), 1), 10)
     FOR UPDATE OF p SKIP LOCKED
  )
  UPDATE public.booking_payments p
     SET refund_status = CASE WHEN p.booking_id IS NULL
                              AND p.refund_status IS NULL
                              THEN 'requested' ELSE p.refund_status END,
         refund_claimed_until = now() + interval '10 minutes',
         refund_last_attempt_at = now(),
         refund_auto_attempts = p.refund_auto_attempts + 1
    FROM due
   WHERE p.id = due.id
  RETURNING p.id, p.booking_id;
END $$;
REVOKE ALL ON FUNCTION public.claim_due_refund_retries(int)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_due_refund_retries(int) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
