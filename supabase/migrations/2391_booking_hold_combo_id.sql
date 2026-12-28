-- 2391 — combo no hold do checkout online (API pública e landing).
-- Antes o combo só vivia no bookingData/metadata do pagamento: quem
-- seguia o fluxo documentado (hold_id + method) cobrava o 1º serviço
-- e o agendamento nascia sem combo_id. Agora o hold guarda o combo;
-- service_id do hold continua sendo o 1º item (disponibilidade).
BEGIN;
ALTER TABLE public.booking_slot_holds
  ADD COLUMN IF NOT EXISTS combo_id uuid REFERENCES public.service_combos(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_booking_slot_holds_combo_id
  ON public.booking_slot_holds (combo_id) WHERE combo_id IS NOT NULL;
COMMIT;
