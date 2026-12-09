-- =====================================================================
-- 2267: IDEMPOTÊNCIA DE REPASSES + ÍNDICE DO EXECUTOR DE AGENDADOS
-- Deploy manual via Supabase SQL editor.
-- =====================================================================
-- Um agendamento só tem UM repasse. Antes desta migration,
-- process-autonomous-payout inseria uma linha nova em autonomous_payouts a
-- cada execução, sem verificar se já existia repasse para o booking_id.
-- A constraint única parcial abaixo protege contra a condição de corrida
-- entre duas invocações simultâneas (a segunda recebe erro 23505 e o código
-- passa a devolver a linha existente em vez de duplicar).
--
-- Seguro aplicar no banco vivo: autonomous_payouts estava vazia (0 linhas)
-- quando confirmada em 09/12/2026, então não há duplicados a resolver.
-- Se o banco tiver duplicados quando for aplicar, limpar antes (manter a
-- linha mais antiga por booking_id) ou a criação do índice falha.

-- 1) Um repasse por agendamento (booking_id pode ser NULL em linhas
-- legadas sem vínculo; a parcial só trava as que têm booking_id).
CREATE UNIQUE INDEX IF NOT EXISTS idx_payouts_booking_unique
  ON public.autonomous_payouts (booking_id)
  WHERE booking_id IS NOT NULL;

-- 2) Índice do executor de repasses agendados (process-scheduled-payouts):
-- busca pending com scheduled_for vencido, ordenado pelo vencimento.
CREATE INDEX IF NOT EXISTS idx_payouts_due
  ON public.autonomous_payouts (scheduled_for)
  WHERE status = 'pending';
