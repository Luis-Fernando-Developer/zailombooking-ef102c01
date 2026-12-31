-- ============================================================================
-- 2410 — Cancelamento com política: campos da decisão na trava do banco.
-- A 2407/2408 criou cancellation_kind/fee_*/retained/refund/decision_*
-- em bookings, mas a exceção v_refund_only de
-- prevent_locked_booking_update (2385) só liberava booking_status,
-- cancellation_reason, refund_* e payment_status. Gravar a decisão da
-- política no cancelamento (claim ou espelho) caía na trava e o
-- cancelamento morria genérico nos painéis do cliente e da empresa
-- (31/12 11:29-11:31, agendamento confirmado, refund_attempts=0).
-- Aqui a lista de chaves liberadas ganha os campos da política e o
-- status no_show entra na exceção (falta também grava a decisão).
-- Idempotente, com guarda que aborta se a âncora não casar.
-- ============================================================================
BEGIN;

DO $$
DECLARE
  v_def TEXT := pg_get_functiondef('public.prevent_locked_booking_update()'::regprocedure);
  v_before TEXT := v_def;
  v_old_keys CONSTANT TEXT := 'ARRAY[''booking_status'',''cancellation_reason'',''refund_status'',''refund_error'',''refund_updated_at'',''payment_status'',''updated_at'']';
  -- Variante viva (31/12): a lista real já tinha refund_requested_at.
  v_old_keys2 CONSTANT TEXT := 'ARRAY[''booking_status'',''cancellation_reason'',''refund_status'',''refund_error'',''refund_updated_at'',''refund_requested_at'',''payment_status'',''updated_at'']';
  v_new_keys CONSTANT TEXT := 'ARRAY[''booking_status'',''cancellation_reason'',''refund_status'',''refund_error'',''refund_updated_at'',''refund_requested_at'',''payment_status'',''updated_at'',''cancellation_kind'',''cancellation_fee_mode'',''cancellation_fee_percent'',''cancellation_fee_fixed_amount'',''cancellation_retained_amount'',''cancellation_refund_amount'',''cancellation_decision_reason'',''cancellation_decided_at'']';
BEGIN
  IF position('cancellation_kind' IN v_def) = 0 THEN
    IF position(v_old_keys2 IN v_def) > 0 THEN
      v_def := replace(v_def, v_old_keys2, v_new_keys);
    ELSIF position(v_old_keys IN v_def) > 0 THEN
      v_def := replace(v_def, v_old_keys, v_new_keys);
    ELSE
      RAISE EXCEPTION '2410: lista de chaves v_refund_only nao encontrada, parar';
    END IF;
  END IF;

  -- Falta (no_show) grava a mesma decisão: entra na exceção.
  v_def := replace(v_def,
    'IN (''cancelled'', ''canceled'')',
    'IN (''cancelled'', ''canceled'', ''no_show'')');

  IF position('cancellation_kind' IN v_def) = 0
     OR position('''no_show''' IN v_def) = 0 THEN
    RAISE EXCEPTION '2410: trava sem campos da politica, parar';
  END IF;

  IF v_def <> v_before THEN
    EXECUTE v_def;
  END IF;
END $$;

COMMIT;
