-- ============================================================================
-- 2384 — Cancelamento com estorno automático do pagamento online.
-- Cliente/empresa/API cancelam pelo caminho central (Edge Function
-- booking-cancel / public-api), que pede o estorno ao Zailom Pay de forma
-- idempotente. Aqui: estado do estorno visível, backfill dos já cancelados
-- pagos (para retry) e trava contra update direto que cancela pago online
-- sem passar pelo estorno. Pagamento no local NÃO ganha estorno online:
-- fica 'manual' até a empresa confirmar a devolução.
-- Idempotente; sem NULLS NOT DISTINCT / security_invoker.
-- ============================================================================

ALTER TABLE public.booking_payments
  ADD COLUMN IF NOT EXISTS refund_status TEXT,
  ADD COLUMN IF NOT EXISTS refund_id TEXT,
  ADD COLUMN IF NOT EXISTS refund_amount NUMERIC,
  ADD COLUMN IF NOT EXISTS refund_idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS refund_attempts INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS refund_requested_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS refund_error TEXT;

ALTER TABLE public.booking_payments
  DROP CONSTRAINT IF EXISTS booking_payments_refund_status_check;
ALTER TABLE public.booking_payments
  ADD CONSTRAINT booking_payments_refund_status_check
  CHECK (refund_status IS NULL OR refund_status IN
    ('requested','processing','refunded','failed','manual','manual_returned'));

CREATE UNIQUE INDEX IF NOT EXISTS booking_payments_refund_key_idx
  ON public.booking_payments (refund_idempotency_key)
  WHERE refund_idempotency_key IS NOT NULL;

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS refund_status TEXT,
  ADD COLUMN IF NOT EXISTS refund_error TEXT,
  ADD COLUMN IF NOT EXISTS refund_updated_at TIMESTAMPTZ;

ALTER TABLE public.bookings
  DROP CONSTRAINT IF EXISTS bookings_refund_status_check;
ALTER TABLE public.bookings
  ADD CONSTRAINT bookings_refund_status_check
  CHECK (refund_status IS NULL OR refund_status IN
    ('requested','processing','refunded','failed','manual','manual_returned'));

-- Backfill: já cancelado e pago online sem estorno = pendente de retry.
UPDATE public.booking_payments p
   SET refund_status = 'requested',
       refund_amount = COALESCE(p.refund_amount, p.amount),
       refund_idempotency_key = COALESCE(p.refund_idempotency_key,
         'booking-refund:' || p.booking_id::text || ':' || p.id::text),
       refund_error = 'Cancelado antes do estorno automático. Use o botão de estorno para tentar agora.'
  FROM public.bookings b
 WHERE b.id = p.booking_id
   AND lower(coalesce(b.booking_status::text,'')) IN ('cancelled','canceled')
   AND p.provider = 'zailom_pay'
   AND lower(coalesce(p.status::text,'')) IN ('confirmed','paid','received')
   AND p.refund_status IS NULL;

UPDATE public.booking_payments p
   SET refund_status = 'manual',
       refund_amount = COALESCE(p.refund_amount, p.amount)
  FROM public.bookings b
 WHERE b.id = p.booking_id
   AND lower(coalesce(b.booking_status::text,'')) IN ('cancelled','canceled')
   AND p.provider = 'local'
   AND lower(coalesce(p.status::text,'')) IN ('confirmed','paid','received')
   AND p.refund_status IS NULL;

UPDATE public.bookings b
   SET refund_status = sub.status, refund_updated_at = now()
  FROM (
    SELECT booking_id,
      CASE WHEN bool_or(refund_status='failed') THEN 'failed'
           WHEN bool_or(refund_status='processing') THEN 'processing'
           WHEN bool_or(refund_status='requested') THEN 'requested'
           WHEN bool_or(refund_status='manual') THEN 'manual'
           WHEN bool_or(refund_status='refunded') THEN 'refunded'
           ELSE 'manual_returned' END AS status
      FROM public.booking_payments
     WHERE refund_status IS NOT NULL AND booking_id IS NOT NULL
     GROUP BY booking_id
  ) sub
 WHERE b.id = sub.booking_id AND b.refund_status IS NULL;

-- Trava: usuário autenticado não cancela direto (update na tabela) um
-- agendamento pago online sem estorno concluído — esse caminho pulava o
-- Pay e o saldo ficava na carteira. O caminho certo é a Edge Function
-- booking-cancel (service_role). Cancelar não-pago/local continua livre
-- pelas telas antigas, e service_role/cron não são afetados.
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
  -- Estado do estorno só o servidor escreve (não dá para se declarar estornado).
  IF auth.uid() IS NOT NULL
     AND (NEW.refund_status IS DISTINCT FROM OLD.refund_status
          OR NEW.refund_error IS DISTINCT FROM OLD.refund_error) THEN
    RAISE EXCEPTION 'O estado do estorno é atualizado pelo sistema.';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_booking_cancel_refund_guard ON public.bookings;
CREATE TRIGGER trg_booking_cancel_refund_guard
  BEFORE UPDATE ON public.bookings
  FOR EACH ROW EXECUTE FUNCTION public.booking_cancel_refund_guard();

-- A trava de imutabilidade (2342+2348) barraria gravar o estado do
-- estorno no agendamento cancelado. Exceção estreita, mesmo padrão das
-- anteriores: só servidor (sem auth.uid), só campos de
-- cancelamento/estorno/pagamento mudam, destino é cancelado.
DO $$
DECLARE
  v_def TEXT := pg_get_functiondef('public.prevent_locked_booking_update()'::regprocedure);
  v_before TEXT;
BEGIN
  IF position('v_refund_only' IN v_def) = 0 THEN
    v_before := v_def;
    v_def := replace(v_def,
      'v_rpc_checkout BOOLEAN; v_rpc_local_payment BOOLEAN;',
      'v_rpc_checkout BOOLEAN; v_rpc_local_payment BOOLEAN; v_refund_only BOOLEAN;');
    v_def := replace(v_def, '  v_rpc_checkout :=',
      '  v_refund_only :=' || chr(10)
      || '    auth.uid() IS NULL' || chr(10)
      || '    AND lower(coalesce(NEW.booking_status::text, '''')) IN (''cancelled'', ''canceled'')' || chr(10)
      || '    AND (to_jsonb(NEW) - ARRAY[''booking_status'',''cancellation_reason'',''refund_status'',''refund_error'',''refund_updated_at'',''payment_status'',''updated_at''])' || chr(10)
      || '        IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY[''booking_status'',''cancellation_reason'',''refund_status'',''refund_error'',''refund_updated_at'',''payment_status'',''updated_at'']);' || chr(10)
      || '  v_rpc_checkout :=');
    v_def := replace(v_def,
      'AND NOT v_rpc_checkout' || chr(10) || '     AND (to_jsonb(NEW) - v_allowed_finalize_keys)',
      'AND NOT v_rpc_checkout AND NOT v_refund_only' || chr(10) || '     AND (to_jsonb(NEW) - v_allowed_finalize_keys)');
    v_def := replace(v_def,
      'AND NOT v_rpc_checkout AND NOT v_rpc_local_payment',
      'AND NOT v_rpc_checkout AND NOT v_rpc_local_payment AND NOT v_refund_only');
    IF v_def = v_before OR position('v_refund_only :=' IN v_def) = 0
       OR position('NOT v_refund_only' IN v_def) = 0 THEN
      RAISE EXCEPTION '2384: prevent_locked_booking_update anchor diverged, stop';
    END IF;
    EXECUTE v_def;
  END IF;
END $$;
