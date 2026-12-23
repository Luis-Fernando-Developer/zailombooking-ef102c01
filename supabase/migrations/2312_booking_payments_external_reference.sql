-- 2312 — external_reference como coluna de booking_payments (fonte única).
--
-- A referência estável da cobrança do Zailom Pay passa a viver na coluna
-- booking_payments.external_reference, gravada pela booking-create-payment
-- na criação e lida por booking-payment-status e zailom-pay-webhook na
-- conferência da cobrança. Antes ela só existia dentro de metadata, e a
-- conferência podia cair em external_reference_missing_local.
-- Idempotente: se a coluna já existir, só faz o backfill do que faltar.

ALTER TABLE public.booking_payments
  ADD COLUMN IF NOT EXISTS external_reference TEXT;

-- Backfill de registros antigos: a referência gravada no metadata.
UPDATE public.booking_payments
SET external_reference = metadata->>'external_reference'
WHERE external_reference IS NULL
  AND metadata->>'external_reference' IS NOT NULL
  AND btrim(metadata->>'external_reference') <> '';

CREATE INDEX IF NOT EXISTS idx_booking_payments_external_reference
  ON public.booking_payments (external_reference)
  WHERE external_reference IS NOT NULL;

NOTIFY pgrst, 'reload schema';
