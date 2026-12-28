-- 2393 — Reconcilia status x refund_status de booking_payments.
--
-- Problema (28/12/2026): o painel do cliente já mostrava os
-- cancelados como estornados, mas a carteira ainda exibia
-- "pagamentos sem agendamento vinculado" — cobranças órfãs de
-- tentativas que pagaram e nunca viraram agendamento. Conferência
-- pagamento a pagamento: os 4 cancelados (R$ 210) e os 6 órfãos
-- (R$ 250) são cobranças distintas no Pay/Z2PAY; todos já estão
-- estornados com prova. O risco de dupla contagem é os dois campos
-- divergirem: refund_status='refunded' com status='confirmed'
-- fazia ledger/carteira contarem de novo um valor já devolvido.
--
-- Correção na fonte: trigger normaliza os dois campos em qualquer
-- escrita, backfill reconcilia o passado e o ledger é refeito.
-- Nenhum registro é apagado; estorno continua exigindo prova do Pay.
BEGIN;

CREATE OR REPLACE FUNCTION public.normalize_booking_payment_refund_status()
RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF lower(coalesce(NEW.refund_status::text, '')) = 'refunded'
     OR NEW.refunded_at IS NOT NULL THEN
    -- Prova de estorno manda: nunca volta a contar como confirmado.
    IF lower(coalesce(NEW.refund_status::text, '')) <> 'manual_returned' THEN
      NEW.refund_status := 'refunded';
    END IF;
    NEW.refunded_at := coalesce(NEW.refunded_at, now());
    NEW.status := 'refunded';
    NEW.refund_next_attempt_at := NULL;
    NEW.refund_claimed_until := NULL;
  ELSIF lower(coalesce(NEW.status::text, '')) = 'refunded'
        AND NEW.refund_status IS NULL THEN
    NEW.refund_status := 'refunded';
    NEW.refunded_at := coalesce(NEW.refunded_at, now());
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_normalize_booking_payment_refund_status
  ON public.booking_payments;
CREATE TRIGGER trg_normalize_booking_payment_refund_status
  BEFORE INSERT OR UPDATE ON public.booking_payments
  FOR EACH ROW
  EXECUTE FUNCTION public.normalize_booking_payment_refund_status();

-- Backfill: qualquer divergência existente converge para estornado.
UPDATE public.booking_payments
   SET refund_status = CASE
         WHEN lower(coalesce(refund_status::text, '')) = 'manual_returned'
         THEN refund_status ELSE 'refunded' END,
       refunded_at = coalesce(refunded_at, now()),
       status = 'refunded',
       refund_next_attempt_at = NULL,
       refund_claimed_until = NULL
 WHERE lower(coalesce(refund_status::text, '')) = 'refunded'
    OR refunded_at IS NOT NULL
    OR lower(coalesce(status::text, '')) = 'refunded';

-- Ledger refeito das empresas com pagamento estornado, para o saldo
-- não carregar lançamento de valor já devolvido.
DO $$
DECLARE
  v_company uuid;
BEGIN
  IF to_regprocedure('public.refresh_wallet_ledger(uuid)') IS NOT NULL THEN
    FOR v_company IN
      SELECT DISTINCT company_id
        FROM public.booking_payments
       WHERE lower(coalesce(status::text, '')) = 'refunded'
         AND company_id IS NOT NULL
    LOOP
      PERFORM public.refresh_wallet_ledger(v_company);
    END LOOP;
  END IF;
END $$;

-- Prova interna: nenhum pagamento pode estar estornado num campo e
-- confirmado no outro depois desta migration.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.booking_payments
     WHERE (lower(coalesce(refund_status::text, '')) = 'refunded'
            OR refunded_at IS NOT NULL)
       AND lower(coalesce(status::text, '')) <> 'refunded'
  ) THEN
    RAISE EXCEPTION '2393: divergencia status x refund_status restou';
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
