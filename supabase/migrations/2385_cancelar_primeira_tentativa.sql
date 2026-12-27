-- ============================================================================
-- 2385 — Cancelar pago na primeira tentativa.
-- A 2384 foi aplicada adaptada ao vivo (âncoras divergiam) e o claim do
-- cancelamento gravava booking_status + refund_* no mesmo UPDATE,
-- dependendo da exceção v_refund_only nas DUAS ramificações de
-- prevent_locked_booking_update. Em 2026-12-27 o cancelamento pago das
-- 08:00 falhou genérico nos painéis da empresa e do cliente sem gravar
-- nada (booking confirmado, refund_attempts=0).
-- Correção em duas frentes: o código agora cancela só com
-- status+motivo e espelha refund_* em UPDATE separado; aqui a exceção
-- v_refund_only é reafirmada nas duas ramificações, idempotente, com
-- guarda que aborta se alguma ficar sem ela.
-- ============================================================================
BEGIN;

DO $$
DECLARE
  v_def TEXT := pg_get_functiondef('public.prevent_locked_booking_update()'::regprocedure);
  v_before TEXT := v_def;
BEGIN
  -- Declaração da variável (variantes 2342 e 2348).
  IF position('v_refund_only BOOLEAN' IN v_def) = 0 THEN
    v_def := replace(v_def,
      'v_rpc_checkout BOOLEAN; v_rpc_local_payment BOOLEAN;',
      'v_rpc_checkout BOOLEAN; v_rpc_local_payment BOOLEAN; v_refund_only BOOLEAN;');
    v_def := replace(v_def,
      'v_rpc_checkout BOOLEAN;',
      'v_rpc_checkout BOOLEAN; v_refund_only BOOLEAN;');
  END IF;

  -- Atribuição antes do primeiro uso.
  IF position('v_refund_only :=' IN v_def) = 0 THEN
    v_def := replace(v_def, '  v_rpc_checkout :=',
      '  v_refund_only :=' || chr(10)
      || '    auth.uid() IS NULL' || chr(10)
      || '    AND lower(coalesce(NEW.booking_status::text, '''')) IN (''cancelled'', ''canceled'')' || chr(10)
      || '    AND (to_jsonb(NEW) - ARRAY[''booking_status'',''cancellation_reason'',''refund_status'',''refund_error'',''refund_updated_at'',''payment_status'',''updated_at''])' || chr(10)
      || '        IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY[''booking_status'',''cancellation_reason'',''refund_status'',''refund_error'',''refund_updated_at'',''payment_status'',''updated_at'']);' || chr(10)
      || '  v_rpc_checkout :=');
  END IF;

  -- Ramificação 1: finalizar (pending/confirmed -> cancelled/...).
  v_def := replace(v_def,
    'AND NOT v_rpc_checkout' || chr(10) || '     AND (to_jsonb(NEW) - v_allowed_finalize_keys)',
    'AND NOT v_rpc_checkout AND NOT v_refund_only' || chr(10) || '     AND (to_jsonb(NEW) - v_allowed_finalize_keys)');

  -- Ramificação 2: já cancelado/concluído imutável (variantes).
  v_def := replace(v_def,
    'AND NOT v_rpc_checkout AND NOT v_rpc_local_payment' || chr(10)
      || '     AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)',
    'AND NOT v_rpc_checkout AND NOT v_rpc_local_payment AND NOT v_refund_only' || chr(10)
      || '     AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)');
  v_def := replace(v_def,
    'AND NOT v_rpc_checkout' || chr(10)
      || '     AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)',
    'AND NOT v_rpc_checkout AND NOT v_refund_only' || chr(10)
      || '     AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)');

  IF position('v_refund_only BOOLEAN' IN v_def) = 0
     OR position('v_refund_only :=' IN v_def) = 0
     OR (length(v_def) - length(replace(v_def, 'NOT v_refund_only', '')))
        / length('NOT v_refund_only') < 2 THEN
    RAISE EXCEPTION '2385: prevent_locked_booking_update sem v_refund_only nas duas ramificacoes, parar';
  END IF;

  IF v_def <> v_before THEN
    EXECUTE v_def;
  END IF;
END $$;

-- Conferência final: trava de estorno e trigger presentes.
DO $$
BEGIN
  IF to_regprocedure('public.booking_cancel_refund_guard()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_trigger
                     WHERE tgname = 'trg_booking_cancel_refund_guard'
                       AND tgrelid = 'public.bookings'::regclass
                       AND NOT tgisinternal)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger
                     WHERE tgname = 'trg_prevent_locked_booking_update'
                       AND tgrelid = 'public.bookings'::regclass
                       AND NOT tgisinternal) THEN
    RAISE EXCEPTION '2385: triggers de cancelamento ausentes, parar';
  END IF;
END $$;

COMMIT;
