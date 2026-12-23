-- 2309 — Horário especial permanente por funcionário.
--
-- Entrada/saída próprias do funcionário dentro do setor (ex.: setor
-- 06:00–15:24, ele 05:00–14:24 ou 07:00–16:24 todo dia). A geração da
-- escala nasce com o horário dele e o ponto compara com ele, então o
-- deslocamento combinado não vira atraso nem hora extra. O vínculo é
-- funcionário × setor: trocar de setor não carrega o especial em
-- silêncio (a tela pergunta manter ou voltar ao padrão do setor novo).
-- Remover a linha volta ao padrão do setor nas próximas gerações, sem
-- reescrever escala já aprovada. Idempotente.
--
-- Correções 2026-12-22: duas aplicações falharam no banco vivo com
-- tabela inexistente citada no erro e nada foi criado; o texto
-- publicado não continha essa tabela, então cada objeto abaixo foi
-- conferido um a um contra migrations já aplicadas até a 2308:
-- companies, employees e company_sectors (2261) com FK simples por
-- id (padrão da 2293, aplicada); touch_updated_at (2292/2296,
-- aplicadas); user_belongs_to_company (2027) e
-- user_has_company_permission (2240) com 'hr.manage_attendance'
-- (catálogo da 2200) — exatamente o mesmo par de políticas da 2306,
-- já aplicada. Nenhum outro objeto é referenciado.

CREATE TABLE IF NOT EXISTS public.employee_special_shifts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  sector_id UUID NOT NULL REFERENCES public.company_sectors(id) ON DELETE CASCADE,
  shift_start TIME NOT NULL,
  shift_end TIME NOT NULL,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT employee_special_shifts_unique
    UNIQUE (company_id, employee_id, sector_id)
);

CREATE INDEX IF NOT EXISTS idx_special_shifts_company_sector
  ON public.employee_special_shifts(company_id, sector_id);
CREATE INDEX IF NOT EXISTS idx_special_shifts_employee
  ON public.employee_special_shifts(employee_id);

COMMENT ON TABLE public.employee_special_shifts IS
  'Horário especial permanente do funcionário no setor (2309): entrada/saída próprias; a escala nasce com ele e o ponto compara com ele.';

DROP TRIGGER IF EXISTS trg_employee_special_shifts_updated_at
  ON public.employee_special_shifts;
CREATE TRIGGER trg_employee_special_shifts_updated_at
  BEFORE UPDATE ON public.employee_special_shifts
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

ALTER TABLE public.employee_special_shifts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS special_shifts_company_access
  ON public.employee_special_shifts;
CREATE POLICY special_shifts_company_access
  ON public.employee_special_shifts
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));

DROP POLICY IF EXISTS special_shifts_company_manage
  ON public.employee_special_shifts;
CREATE POLICY special_shifts_company_manage
  ON public.employee_special_shifts
  FOR ALL TO authenticated
  USING (public.user_has_company_permission(company_id, 'hr.manage_attendance'))
  WITH CHECK (public.user_has_company_permission(company_id, 'hr.manage_attendance'));

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.employee_special_shifts TO authenticated;
GRANT ALL ON public.employee_special_shifts TO service_role;

NOTIFY pgrst, 'reload schema';
