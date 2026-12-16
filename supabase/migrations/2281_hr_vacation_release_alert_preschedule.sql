-- =====================================================================
-- 2281 - Férias: regra de liberação da empresa, alerta de férias
-- próximas e pré-programação com aprovação manual (pedido de Luis em
-- 15/12/2026).
--
-- Lei: 12 meses de período aquisitivo + 12 meses de período
-- concessivo para a empresa conceder; depois disso, paga em dobro
-- (CLT arts. 130, 134 e 137). A regra interna de liberação (ex.:
-- 12 meses e 15 dias, 14 meses, 1 ano e 6 meses) só organiza quando
-- a empresa costuma liberar; não muda o prazo legal.
--
-- Pré-programação: status 'pre_scheduled' NÃO entra em vigor sozinha
-- (sem ausência, sem bloquear escala, sem holerite). Só a aprovação
-- manual do RH efetiva: vira 'scheduled', cria a ausência e a folha
-- de férias pelo fluxo existente. 'rejected' guarda a recusa.
-- Idempotente o bastante; sem NULLS NOT DISTINCT / security_invoker.
-- =====================================================================

-- 1) Configuração de férias da empresa --------------------------------
ALTER TABLE public.company_payroll_settings
  ADD COLUMN IF NOT EXISTS vacation_release_months INTEGER NOT NULL DEFAULT 12
    CHECK (vacation_release_months BETWEEN 0 AND 24),
  ADD COLUMN IF NOT EXISTS vacation_release_days INTEGER NOT NULL DEFAULT 0
    CHECK (vacation_release_days BETWEEN 0 AND 31),
  ADD COLUMN IF NOT EXISTS vacation_alert_months INTEGER NOT NULL DEFAULT 2
    CHECK (vacation_alert_months BETWEEN 0 AND 12);

COMMENT ON COLUMN public.company_payroll_settings.vacation_release_months IS
  'Meses da admissão até a empresa liberar as férias (2281); padrão legal 12. Abaixo de 12 é antecipação.';
COMMENT ON COLUMN public.company_payroll_settings.vacation_release_days IS
  'Dias somados aos meses de liberação das férias (2281), ex.: 12 meses e 15 dias.';
COMMENT ON COLUMN public.company_payroll_settings.vacation_alert_months IS
  'Com quantos meses de antecedência da liberação o alerta de férias próximas começa (2281).';

-- 2) Status novos e decisão da pré-programação -------------------------
-- employee_vacations.status nasceu com CHECK na 2278
-- (scheduled/paid/taken/cancelled): localiza a constraint pelo
-- catálogo e troca pela lista completa, rodando de novo sem duplicar.
DO $$
DECLARE
  v_constraint TEXT;
BEGIN
  SELECT conname INTO v_constraint
  FROM pg_constraint
  WHERE conrelid = 'public.employee_vacations'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%status%';
  IF v_constraint IS NOT NULL THEN
    EXECUTE format(
      'ALTER TABLE public.employee_vacations DROP CONSTRAINT %I', v_constraint);
  END IF;
END $$;
ALTER TABLE public.employee_vacations
  ADD CONSTRAINT employee_vacations_status_check
  CHECK (status IN
    ('pre_scheduled','scheduled','paid','taken','rejected','cancelled'));

ALTER TABLE public.employee_vacations
  ADD COLUMN IF NOT EXISTS requested_by UUID,
  ADD COLUMN IF NOT EXISTS decided_by UUID,
  ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS decision_reason TEXT;

COMMENT ON COLUMN public.employee_vacations.status IS
  'pre_scheduled = pré-programada aguardando aprovação do RH (não cria ausência nem holerite); scheduled/paid/taken = efetivada; rejected/cancelled = encerrada sem efeito (2281).';

-- 3) Funcionário pede e acompanha as próprias férias ------------------
-- Leitura dos próprios registros já existe (employee_vacations_own_read,
-- 2278). Aqui: inserir só pedido próprio pré-programado, sem ausência,
-- e cancelar/ajustar só o próprio pedido ainda pré-programado. Nunca
-- aprovar a si mesmo: o WITH CHECK trava o status resultante.
DROP POLICY IF EXISTS employee_vacations_own_request ON public.employee_vacations;
CREATE POLICY employee_vacations_own_request ON public.employee_vacations
  FOR INSERT TO authenticated
  WITH CHECK (
    status = 'pre_scheduled'
    AND absence_id IS NULL
    AND EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.id = employee_vacations.employee_id
        AND e.company_id = employee_vacations.company_id
        AND e.user_id = auth.uid()
    )
  );
DROP POLICY IF EXISTS employee_vacations_own_cancel ON public.employee_vacations;
CREATE POLICY employee_vacations_own_cancel ON public.employee_vacations
  FOR UPDATE TO authenticated
  USING (
    status = 'pre_scheduled'
    AND EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.id = employee_vacations.employee_id
        AND e.user_id = auth.uid()
    )
  )
  WITH CHECK (
    status IN ('pre_scheduled', 'cancelled')
    AND absence_id IS NULL
    AND EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.id = employee_vacations.employee_id
        AND e.company_id = employee_vacations.company_id
        AND e.user_id = auth.uid()
    )
  );

NOTIFY pgrst, 'reload schema';
