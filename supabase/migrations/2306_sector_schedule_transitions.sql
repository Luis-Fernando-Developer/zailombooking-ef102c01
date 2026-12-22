-- 2306 — Troca de setor x escala: vigência da entrada no novo setor.
--
-- Funcionário que muda de setor termina o ciclo vigente da escala
-- antiga e entra no novo setor a partir do dia seguinte ao fim do
-- ciclo (mode = 'cycle_end', padrão), ou já a partir de hoje quando o
-- RH escolhe (mode = 'immediate'). A geração por setor lê esta tabela
-- e nunca gera o mesmo funcionário em dois setores no mesmo dia.
-- Idempotente.

CREATE TABLE IF NOT EXISTS public.schedule_sector_transitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  from_sector_id UUID,
  to_sector_id UUID,
  effective_date DATE NOT NULL,
  mode TEXT NOT NULL DEFAULT 'cycle_end'
    CHECK (mode IN ('cycle_end', 'immediate')),
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sector_transitions_employee
  ON public.schedule_sector_transitions(employee_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sector_transitions_company
  ON public.schedule_sector_transitions(company_id, effective_date);

ALTER TABLE public.schedule_sector_transitions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sector_transitions_company_access
  ON public.schedule_sector_transitions;
CREATE POLICY sector_transitions_company_access
  ON public.schedule_sector_transitions
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));

DROP POLICY IF EXISTS sector_transitions_company_manage
  ON public.schedule_sector_transitions;
CREATE POLICY sector_transitions_company_manage
  ON public.schedule_sector_transitions
  FOR ALL TO authenticated
  USING (public.user_has_company_permission(company_id, 'hr.manage_attendance'))
  WITH CHECK (public.user_has_company_permission(company_id, 'hr.manage_attendance'));

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.schedule_sector_transitions TO authenticated;
GRANT ALL ON public.schedule_sector_transitions TO service_role;

NOTIFY pgrst, 'reload schema';
