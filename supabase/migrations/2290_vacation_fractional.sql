-- 2290: férias completas x fracionadas (17/12/2026).
-- Desenho aprovado por Luis: na tela de registrar férias o RH escolhe
-- Férias completas (30 dias, descanso = 30 - vendidos) ou Férias
-- fracionadas (até 3 partes, uma com pelo menos 14 dias corridos e
-- as demais com pelo menos 5, CLT art. 134 §1º). Cada parte continua
-- sendo uma linha em employee_vacations (ausência, folha e holerite
-- por parte, como já funcionava); as colunas novas dizem o tipo, o
-- grupo das partes do mesmo plano e a posição da parte. O abono
-- (sold_days) fica só na primeira parte do grupo: o limite de 10 dias
-- é do período inteiro, não por parte, e a tela valida a soma das
-- partes + vendidos = 30 (ou saldo restante explícito) somando o que
-- o mesmo acquisition_start já consumiu. Linhas antigas viram
-- 'complete' (eram um bloco só).
ALTER TABLE public.employee_vacations
  ADD COLUMN IF NOT EXISTS vacation_type TEXT NOT NULL DEFAULT 'complete',
  ADD COLUMN IF NOT EXISTS fraction_group_id UUID,
  ADD COLUMN IF NOT EXISTS fraction_index INTEGER;

UPDATE public.employee_vacations
SET vacation_type = 'complete'
WHERE vacation_type IS NULL OR vacation_type NOT IN ('complete', 'fractional');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.employee_vacations'::regclass
      AND conname = 'employee_vacations_vacation_type_check'
  ) THEN
    ALTER TABLE public.employee_vacations
      ADD CONSTRAINT employee_vacations_vacation_type_check
      CHECK (vacation_type IN ('complete', 'fractional'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.employee_vacations'::regclass
      AND conname = 'employee_vacations_fraction_index_check'
  ) THEN
    ALTER TABLE public.employee_vacations
      ADD CONSTRAINT employee_vacations_fraction_index_check
      CHECK (fraction_index IS NULL OR fraction_index BETWEEN 1 AND 3);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_employee_vacations_fraction_group
  ON public.employee_vacations (fraction_group_id)
  WHERE fraction_group_id IS NOT NULL;

COMMENT ON COLUMN public.employee_vacations.vacation_type IS
  'complete = férias completas (30 dias, descanso = 30 - vendidos); fractional = uma parte das férias fracionadas (até 3 partes, uma >= 14 dias e as demais >= 5, CLT art. 134).';
COMMENT ON COLUMN public.employee_vacations.fraction_group_id IS
  'Grupo das partes registradas juntas nas férias fracionadas; NULL em férias completas e em registros antigos.';
COMMENT ON COLUMN public.employee_vacations.fraction_index IS
  'Posição da parte no grupo fracionado (1 a 3); o abono (sold_days) fica só na parte 1.';

NOTIFY pgrst, 'reload schema';
