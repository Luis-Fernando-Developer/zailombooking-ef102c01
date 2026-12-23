-- =====================================================================
-- 2311 - Travas únicas do Zailom Pay (auditoria Booking x Pay,
-- 2026-12-23).
--
-- A idempotência do código (referência estável, busca da cobrança
-- pendente, checagem por external_payout_id) precisa da trava no banco
-- para polling/webhook/retry disputando ao mesmo tempo não gravarem
-- duas linhas para a mesma cobrança nem dois registros do mesmo
-- repasse:
--   booking_payments(provider, provider_payment_id) p/ zailom_pay
--   autonomous_payouts(external_payout_id) p/ mode zailom_pay
--
-- Idempotente. Se já houver duplicados, aborta com mensagem clara
-- listando a contagem, em vez de falhar na criação do índice sem
-- explicação: duplicado se resolve olhando as linhas, não apagando
-- no escuro dentro da migration.
-- =====================================================================

DO $$
DECLARE
  v_dup_payments INTEGER;
  v_dup_payouts INTEGER;
BEGIN
  SELECT count(*) INTO v_dup_payments
  FROM (
    SELECT provider_payment_id
    FROM public.booking_payments
    WHERE provider = 'zailom_pay'
      AND provider_payment_id IS NOT NULL
      AND provider_payment_id <> ''
    GROUP BY provider_payment_id
    HAVING count(*) > 1
  ) d;

  SELECT count(*) INTO v_dup_payouts
  FROM (
    SELECT external_payout_id
    FROM public.autonomous_payouts
    WHERE mode = 'zailom_pay'
      AND external_payout_id IS NOT NULL
      AND external_payout_id <> ''
    GROUP BY external_payout_id
    HAVING count(*) > 1
  ) d;

  IF v_dup_payments > 0 OR v_dup_payouts > 0 THEN
    RAISE EXCEPTION
      '2311 abortada: % cobrança(s) duplicada(s) em booking_payments e % repasse(s) duplicado(s) em autonomous_payouts (zailom_pay). Resolva os duplicados antes de aplicar.',
      v_dup_payments, v_dup_payouts;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS booking_payments_zailom_pay_charge_uq
  ON public.booking_payments (provider, provider_payment_id)
  WHERE provider = 'zailom_pay'
    AND provider_payment_id IS NOT NULL
    AND provider_payment_id <> '';

CREATE UNIQUE INDEX IF NOT EXISTS autonomous_payouts_zailom_pay_external_uq
  ON public.autonomous_payouts (external_payout_id)
  WHERE mode = 'zailom_pay'
    AND external_payout_id IS NOT NULL
    AND external_payout_id <> '';

NOTIFY pgrst, 'reload schema';
