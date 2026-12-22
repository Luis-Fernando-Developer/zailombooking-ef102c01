-- 2301 — Atendimento ao cliente separado de ativo/inativo +
-- fluxo completo de desligamento (programado, cancelar, recontratar,
-- fechamento de acordo). Idempotente.
--
-- employees.is_active continua sendo "trabalha na empresa" (escala,
-- ponto, folha, disponibilidade). O novo performs_client_service diz
-- se o colaborador realiza procedimento de atendimento ao cliente
-- (barba, corte...) e portanto aparece para agendamento.
-- employee_terminations continua sendo a fonte única do desligamento;
-- ganha status 'scheduled' e colunas de auditoria/fechamento.

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS performs_client_service BOOLEAN;

-- Quem já tinha serviço vinculado atende cliente; quem nunca teve,
-- começa desligado do atendimento (não aparecia no agendamento mesmo,
-- porque a lista do cliente exige serviço vinculado). Só preenche
-- quem ainda está NULL, para reexecutar sem desfazer ajuste manual.
UPDATE public.employees e
   SET performs_client_service = EXISTS (
         SELECT 1 FROM public.employee_services es WHERE es.employee_id = e.id)
 WHERE e.performs_client_service IS NULL;

ALTER TABLE public.employees
  ALTER COLUMN performs_client_service SET DEFAULT TRUE,
  ALTER COLUMN performs_client_service SET NOT NULL;

COMMENT ON COLUMN public.employees.performs_client_service IS
  'Realiza procedimento de atendimento ao cliente e aparece para agendamento. Diferente de is_active (trabalha na empresa).';

ALTER TABLE public.employee_terminations
  ADD COLUMN IF NOT EXISTS settlement_release_days INTEGER NOT NULL DEFAULT 10,
  ADD COLUMN IF NOT EXISTS settlement_release_date DATE,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_by UUID,
  ADD COLUMN IF NOT EXISTS cancellation_reason TEXT,
  ADD COLUMN IF NOT EXISTS rehired_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS rehired_by UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'employee_terminations_settlement_days_check'
  ) THEN
    ALTER TABLE public.employee_terminations
      ADD CONSTRAINT employee_terminations_settlement_days_check
      CHECK (settlement_release_days >= 0);
  END IF;
END $$;

-- Status ganha 'scheduled' (desligamento programado para data futura).
ALTER TABLE public.employee_terminations
  DROP CONSTRAINT IF EXISTS employee_terminations_status_check;
ALTER TABLE public.employee_terminations
  ADD CONSTRAINT employee_terminations_status_check
  CHECK (status IN ('scheduled','open','paid','cancelled'));

-- Um desligamento vigente por funcionário (programado ou efetivado
-- ainda não pago/cancelado); histórico cancelado/pago não bloqueia.
CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_terminations_one_current
  ON public.employee_terminations(employee_id)
  WHERE status IN ('scheduled','open');

-- Fechamento padrão dos registros existentes: último dia + 10 dias
-- (prazo legal), sem sobrescrever o que já foi configurado.
UPDATE public.employee_terminations
   SET settlement_release_date = last_work_date + settlement_release_days
 WHERE settlement_release_date IS NULL;
