-- ============================================================================
-- 2386 — Protocolo de estorno + retry automático (Booking).
-- Cliente sem botão de retry: antes de 24h do pedido só vê "Estorno em
-- processamento — pode levar até 24h"; após 24h sem sucesso recebe o
-- protocolo estável (EST-...) e é orientado a contatar a empresa.
-- Empresa vê o protocolo desde o início e busca por ele. Sucesso
-- invalida o protocolo (não é mais exposto). O protocolo mora SÓ em
-- booking_payments (nunca em bookings, que o cliente lê com select *):
-- quem entrega é RPC com regra de audiência/tempo no servidor.
-- Retry automático: refund_next_attempt_at (backoff 1m..6h com jitter
-- no código), claim/lease para a Edge Function booking-refund-retry.
-- Idempotente; sem NULLS NOT DISTINCT / security_invoker.
-- ============================================================================
BEGIN;

ALTER TABLE public.booking_payments
  ADD COLUMN IF NOT EXISTS refund_protocol TEXT,
  ADD COLUMN IF NOT EXISTS refund_next_attempt_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS refund_auto_attempts INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS refund_last_attempt_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS refund_claimed_until TIMESTAMPTZ;

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS refund_requested_at TIMESTAMPTZ;

-- Gerador de protocolo curto e único: EST-XXXXXXXX (sem 0/O/1/I/L).
CREATE OR REPLACE FUNCTION public.gen_refund_protocol()
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_alphabet CONSTANT text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  v_code text;
  i int;
BEGIN
  LOOP
    v_code := 'EST-';
    FOR i IN 1..8 LOOP
      v_code := v_code || substr(v_alphabet, 1 + floor(random() * length(v_alphabet))::int, 1);
    END LOOP;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.booking_payments WHERE refund_protocol = v_code);
  END LOOP;
  RETURN v_code;
END $$;
REVOKE ALL ON FUNCTION public.gen_refund_protocol() FROM PUBLIC, anon, authenticated;

-- Backfill: pendentes/falhos/processando ganham protocolo estável,
-- pedido (do que já existe) e próxima tentativa escalonada (sem rajada
-- no primeiro cron: espalha em até 5 minutos pelo hash do id).
UPDATE public.booking_payments p
   SET refund_protocol = COALESCE(p.refund_protocol, public.gen_refund_protocol()),
       refund_requested_at = COALESCE(p.refund_requested_at, now()),
       refund_next_attempt_at = COALESCE(p.refund_next_attempt_at,
         now() + make_interval(secs => (abs(hashtext(p.id::text)) % 300)))
 WHERE p.provider = 'zailom_pay'
   AND p.refund_status IN ('requested','processing','failed');

CREATE UNIQUE INDEX IF NOT EXISTS booking_payments_refund_protocol_idx
  ON public.booking_payments (refund_protocol)
  WHERE refund_protocol IS NOT NULL;

CREATE INDEX IF NOT EXISTS booking_payments_refund_due_idx
  ON public.booking_payments (refund_next_attempt_at)
  WHERE refund_status IN ('requested','processing','failed');

-- Espelho do pedido no agendamento (só a data; protocolo nunca aqui).
UPDATE public.bookings b
   SET refund_requested_at = sub.asked
  FROM (SELECT booking_id, min(refund_requested_at) AS asked
          FROM public.booking_payments
         WHERE booking_id IS NOT NULL AND refund_requested_at IS NOT NULL
         GROUP BY booking_id) sub
 WHERE b.id = sub.booking_id AND b.refund_requested_at IS NULL;

-- Todo caminho que marca estorno pendente ganha protocolo/pedido na
-- hora (cancelamento, webhook, API), sem depender do chamador.
CREATE OR REPLACE FUNCTION public.booking_payment_refund_protocol_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.provider = 'zailom_pay'
     AND NEW.refund_status IN ('requested','processing','failed') THEN
    IF NEW.refund_protocol IS NULL THEN
      NEW.refund_protocol := public.gen_refund_protocol();
    END IF;
    NEW.refund_requested_at := COALESCE(NEW.refund_requested_at, now());
    NEW.refund_next_attempt_at := COALESCE(NEW.refund_next_attempt_at, now() + interval '1 minute');
  END IF;
  IF NEW.refund_status IN ('refunded','manual_returned') THEN
    NEW.refund_next_attempt_at := NULL;
    NEW.refund_claimed_until := NULL;
  END IF;
  -- Protocolo é estável: nunca troca depois de gerado.
  IF TG_OP = 'UPDATE' AND OLD.refund_protocol IS NOT NULL
     AND NEW.refund_protocol IS DISTINCT FROM OLD.refund_protocol THEN
    NEW.refund_protocol := OLD.refund_protocol;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_booking_payment_refund_protocol ON public.booking_payments;
CREATE TRIGGER trg_booking_payment_refund_protocol
  BEFORE INSERT OR UPDATE OF refund_status, refund_protocol ON public.booking_payments
  FOR EACH ROW EXECUTE FUNCTION public.booking_payment_refund_protocol_guard();

-- refund_requested_at do agendamento só o servidor escreve, e a trava
-- de imutabilidade aceita o espelho (v_refund_only ganha a coluna).
CREATE OR REPLACE FUNCTION public.booking_cancel_refund_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NOT NULL
     AND lower(coalesce(OLD.booking_status::text,'')) NOT IN ('cancelled','canceled')
     AND lower(coalesce(NEW.booking_status::text,'')) IN ('cancelled','canceled')
     AND EXISTS (
       SELECT 1 FROM public.booking_payments p
        WHERE p.booking_id = OLD.id AND p.provider = 'zailom_pay'
          AND lower(coalesce(p.status::text,'')) IN ('confirmed','paid','received')
          AND coalesce(p.refund_status,'') <> 'refunded'
     ) THEN
    RAISE EXCEPTION 'Este agendamento foi pago online: cancele pela tela de cancelamento para o estorno ser solicitado automaticamente.';
  END IF;
  IF auth.uid() IS NOT NULL
     AND (NEW.refund_status IS DISTINCT FROM OLD.refund_status
          OR NEW.refund_error IS DISTINCT FROM OLD.refund_error
          OR NEW.refund_requested_at IS DISTINCT FROM OLD.refund_requested_at) THEN
    RAISE EXCEPTION 'O estado do estorno é atualizado pelo sistema.';
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE
  v_def TEXT := pg_get_functiondef('public.prevent_locked_booking_update()'::regprocedure);
BEGIN
  IF position('refund_requested_at' IN v_def) = 0 THEN
    IF position('''refund_updated_at'',''payment_status''' IN v_def) = 0 THEN
      RAISE EXCEPTION '2386: prevent_locked_booking_update anchor diverged, stop';
    END IF;
    v_def := replace(v_def,
      '''refund_updated_at'',''payment_status''',
      '''refund_updated_at'',''refund_requested_at'',''payment_status''');
    EXECUTE v_def;
  END IF;
END $$;

-- Cliente dono: protocolo SÓ após 24h sem sucesso, vindo do servidor.
CREATE OR REPLACE FUNCTION public.refund_protocols_for_client()
RETURNS TABLE (booking_id uuid, refund_status text,
               refund_requested_at timestamptz, refund_protocol text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.booking_id, p.refund_status, p.refund_requested_at,
         CASE WHEN p.refund_requested_at <= now() - interval '24 hours'
              THEN p.refund_protocol ELSE NULL END
    FROM public.booking_payments p
    JOIN public.bookings b ON b.id = p.booking_id
    JOIN public.clients c ON c.id = b.client_id
   WHERE auth.uid() IS NOT NULL
     AND c.user_id = auth.uid()
     AND p.provider = 'zailom_pay'
     AND p.refund_status IN ('requested','processing','failed')
$$;
REVOKE ALL ON FUNCTION public.refund_protocols_for_client() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.refund_protocols_for_client() TO authenticated, service_role;

-- Empresa do tenant: protocolo desde o início + busca por protocolo,
-- sempre escopado à empresa e à permissão de ver/gerenciar agendamentos.
CREATE OR REPLACE FUNCTION public.refund_protocols_for_company(
  p_company_id uuid, p_search text DEFAULT NULL)
RETURNS TABLE (booking_id uuid, refund_status text,
               refund_requested_at timestamptz, refund_protocol text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_search text := upper(trim(coalesce(p_search, '')));
BEGIN
  IF auth.uid() IS NULL OR p_company_id IS NULL THEN RETURN; END IF;
  IF NOT (public.user_has_company_permission(p_company_id, 'bookings.view')
       OR public.user_has_company_permission(p_company_id, 'bookings.refund')
       OR public.user_has_company_permission(p_company_id, 'bookings.cancel')
       OR public.user_has_company_permission(p_company_id, 'bookings.manage_all')
       OR public.user_has_company_permission(p_company_id, 'finance.manage')) THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT p.booking_id, p.refund_status, p.refund_requested_at, p.refund_protocol
    FROM public.booking_payments p
    JOIN public.bookings b ON b.id = p.booking_id
   WHERE b.company_id = p_company_id
     AND p.provider = 'zailom_pay'
     AND p.refund_status IN ('requested','processing','failed')
     AND (v_search = '' OR p.refund_protocol LIKE
          '%' || replace(replace(replace(v_search, '\', '\\'), '%', '\%'), '_', '\_') || '%'
          ESCAPE '\');
END $$;
REVOKE ALL ON FUNCTION public.refund_protocols_for_company(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.refund_protocols_for_company(uuid, text)
  TO authenticated, service_role;

-- Claim do retry automático: lote pequeno, SKIP LOCKED, lease de
-- 10 minutos. Só service_role (Edge Function booking-refund-retry).
CREATE OR REPLACE FUNCTION public.claim_due_refund_retries(p_limit int DEFAULT 5)
RETURNS TABLE (payment_id uuid, booking_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT p.id
      FROM public.booking_payments p
      JOIN public.bookings b ON b.id = p.booking_id
     WHERE p.provider = 'zailom_pay'
       AND p.refund_status IN ('requested','processing','failed')
       AND lower(coalesce(p.status::text,'')) IN ('confirmed','paid','received')
       AND lower(coalesce(b.booking_status::text,'')) IN ('cancelled','canceled')
       AND coalesce(p.refund_next_attempt_at,
             coalesce(p.refund_last_attempt_at, p.refund_requested_at, now())
               + interval '1 minute') <= now()
       AND (p.refund_claimed_until IS NULL OR p.refund_claimed_until <= now())
     ORDER BY p.refund_next_attempt_at NULLS FIRST, p.refund_requested_at
     LIMIT LEAST(GREATEST(coalesce(p_limit, 5), 1), 10)
     FOR UPDATE OF p SKIP LOCKED
  )
  UPDATE public.booking_payments p
     SET refund_claimed_until = now() + interval '10 minutes',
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
