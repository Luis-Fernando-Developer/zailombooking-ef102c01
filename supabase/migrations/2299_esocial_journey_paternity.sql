-- 2299: lacunas do eSocial aprovadas por Luis em 21/12/2026.
-- 1) Salário-paternidade (Lei 15.371/2026): registro próprio +
--    trechos por motivo Tabela 18 (46-52), Empresa Cidadã como
--    opção da empresa. A ausência em employee_absences (enum
--    paternity_leave, migration 2298 aplicada antes) reflete em
--    escala/ponto/folha sem fonte paralela.
-- 2) Jornada dos vínculos (EC 141/2026): ajuste manual de
--    tpJornada por funcionário + última jornada enfileirada, e a
--    fila esocial_events passa a aceitar S-2206.
-- Idempotente; RLS igual às tabelas eSocial/folha existentes
-- (hr_can_manage_payroll).

-- ---------------------------------------------------------------
-- Configuração da empresa: Empresa Cidadã + parâmetro 2029
-- ---------------------------------------------------------------
ALTER TABLE public.company_payroll_settings
  ADD COLUMN IF NOT EXISTS empresa_cidada BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.company_payroll_settings
  ADD COLUMN IF NOT EXISTS paternity_2029_20_days_enabled BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN public.company_payroll_settings.empresa_cidada IS
  'Empresa aderiu ao Programa Empresa Cidadã: prorrogação de 15 dias da licença-paternidade, paga pela empresa sem reembolso (2299).';
COMMENT ON COLUMN public.company_payroll_settings.paternity_2029_20_days_enabled IS
  'Licença-paternidade de 20 dias a partir de 2029, condicionada à meta fiscal da LDO: ligar só com confirmação oficial/contador (2299).';

-- ---------------------------------------------------------------
-- Registro da licença-paternidade
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.employee_paternity_leaves (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  absence_id UUID REFERENCES public.employee_absences(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL CHECK (event_type IN
    ('birth','adoption','guardianship','surviving_parent','maternity_equivalence')),
  event_date DATE NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL CHECK (end_date >= start_date),
  child_disability BOOLEAN NOT NULL DEFAULT false,
  empresa_cidada BOOLEAN NOT NULL DEFAULT false,
  hospitalization_days INTEGER NOT NULL DEFAULT 0 CHECK (hospitalization_days >= 0),
  medical_extension_days INTEGER NOT NULL DEFAULT 0 CHECK (medical_extension_days >= 0),
  equivalence_reason INTEGER CHECK (equivalence_reason IS NULL OR equivalence_reason IN (51, 52)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled')),
  notes TEXT,
  cancel_reason TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_paternity_leaves_company
  ON public.employee_paternity_leaves(company_id, start_date);
CREATE INDEX IF NOT EXISTS idx_paternity_leaves_employee
  ON public.employee_paternity_leaves(employee_id, start_date);

CREATE TABLE IF NOT EXISTS public.employee_paternity_leave_segments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  leave_id UUID NOT NULL
    REFERENCES public.employee_paternity_leaves(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  segment_type TEXT NOT NULL CHECK (segment_type IN
    ('legacy','base','disability','empresa_cidada','hospitalization','medical','maternity_equivalence')),
  -- Motivo Tabela 18 (46-52); NULL só na regra antiga pré-2027.
  reason_code INTEGER CHECK (reason_code IS NULL OR reason_code BETWEEN 46 AND 52),
  start_date DATE NOT NULL,
  end_date DATE NOT NULL CHECK (end_date >= start_date),
  days INTEGER NOT NULL CHECK (days > 0),
  reimbursable BOOLEAN NOT NULL DEFAULT false,
  label TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_paternity_segments_leave
  ON public.employee_paternity_leave_segments(leave_id, start_date);
CREATE INDEX IF NOT EXISTS idx_paternity_segments_company
  ON public.employee_paternity_leave_segments(company_id, start_date);

COMMENT ON TABLE public.employee_paternity_leaves IS
  'Licença-paternidade (Lei 15.371/2026, 2299): fato gerador, período e prorrogações; ausência espelhada em employee_absences.';
COMMENT ON TABLE public.employee_paternity_leave_segments IS
  'Trechos da licença-paternidade por motivo eSocial Tabela 18 (46-52), encadeados sem sobreposição; um S-2230 por trecho (2299).';

-- ---------------------------------------------------------------
-- Jornada eSocial do funcionário (ajuste manual + último envio)
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.employee_esocial_journey (
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  tp_jornada_override INTEGER
    CHECK (tp_jornada_override IS NULL OR tp_jornada_override IN (2,7,9,13,14,15,16,17,18,19)),
  override_reason TEXT,
  override_by UUID,
  override_at TIMESTAMPTZ,
  last_code INTEGER,
  last_weekly_hours NUMERIC(5,2),
  last_signature TEXT,
  last_event_reference TEXT,
  last_status TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, employee_id)
);

COMMENT ON TABLE public.employee_esocial_journey IS
  'Jornada do vínculo no eSocial (EC 141/2026, 2299): ajuste manual de tpJornada que vence o derivado da escala, e última jornada enfileirada/transmitida para detectar mudança.';

-- ---------------------------------------------------------------
-- Fila de eventos passa a aceitar S-2206
-- ---------------------------------------------------------------
DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.esocial_events'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%event_type%'
  LOOP
    EXECUTE format('ALTER TABLE public.esocial_events DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE public.esocial_events
  ADD CONSTRAINT esocial_events_event_type_check
  CHECK (event_type IN
    ('S-1000','S-2200','S-2206','S-2299','S-2230','S-1200','S-1210'));

-- ---------------------------------------------------------------
-- RLS: só quem gerencia folha/eSocial (hr_can_manage_payroll)
-- ---------------------------------------------------------------
ALTER TABLE public.employee_paternity_leaves ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_paternity_leave_segments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_esocial_journey ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS employee_paternity_leaves_manage
  ON public.employee_paternity_leaves;
CREATE POLICY employee_paternity_leaves_manage
  ON public.employee_paternity_leaves
  FOR ALL TO authenticated
  USING (public.hr_can_manage_payroll(company_id))
  WITH CHECK (public.hr_can_manage_payroll(company_id));

DROP POLICY IF EXISTS employee_paternity_leave_segments_manage
  ON public.employee_paternity_leave_segments;
CREATE POLICY employee_paternity_leave_segments_manage
  ON public.employee_paternity_leave_segments
  FOR ALL TO authenticated
  USING (public.hr_can_manage_payroll(company_id))
  WITH CHECK (public.hr_can_manage_payroll(company_id));

DROP POLICY IF EXISTS employee_esocial_journey_manage
  ON public.employee_esocial_journey;
CREATE POLICY employee_esocial_journey_manage
  ON public.employee_esocial_journey
  FOR ALL TO authenticated
  USING (public.hr_can_manage_payroll(company_id))
  WITH CHECK (public.hr_can_manage_payroll(company_id));

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.employee_paternity_leaves TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.employee_paternity_leave_segments TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.employee_esocial_journey TO authenticated;
GRANT ALL ON public.employee_paternity_leaves TO service_role;
GRANT ALL ON public.employee_paternity_leave_segments TO service_role;
GRANT ALL ON public.employee_esocial_journey TO service_role;

NOTIFY pgrst, 'reload schema';
