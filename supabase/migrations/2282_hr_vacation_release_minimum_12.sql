-- =====================================================================
-- 2282 - Férias: liberação mínima de 12 meses travada no banco
-- Pedido de Luis em 15/12/2026: a regra de liberação da empresa não
-- pode ficar abaixo dos 12 meses mínimos do período aquisitivo legal
-- (CLT art. 130). A 2281 aceitava 0-24 meses com aviso; agora é trava.
-- A empresa só pode liberar depois dos 12 meses (ex.: 12 meses e
-- 15 dias, 14 meses, 18 meses). Férias antecipadas pontuais, com
-- confirmação no registro, continuam possíveis: é exceção caso a
-- caso, não regra configurada abaixo da lei.
-- Idempotente o bastante; sem NULLS NOT DISTINCT / security_invoker.
-- =====================================================================

-- Corrige qualquer regra já salva abaixo do mínimo legal.
UPDATE public.company_payroll_settings
SET vacation_release_months = 12
WHERE vacation_release_months < 12;

-- Troca o CHECK da 2281 (0-24) pelo travado (12-24), localizando a
-- constraint pelo catálogo para rodar de novo sem duplicar.
DO $$
DECLARE
  v_constraint TEXT;
BEGIN
  SELECT conname INTO v_constraint
  FROM pg_constraint
  WHERE conrelid = 'public.company_payroll_settings'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%vacation_release_months%';
  IF v_constraint IS NOT NULL THEN
    EXECUTE format(
      'ALTER TABLE public.company_payroll_settings DROP CONSTRAINT %I',
      v_constraint);
  END IF;
END $$;
ALTER TABLE public.company_payroll_settings
  ADD CONSTRAINT company_payroll_settings_vacation_release_months_check
  CHECK (vacation_release_months BETWEEN 12 AND 24);

COMMENT ON COLUMN public.company_payroll_settings.vacation_release_months IS
  'Meses da admissão até a empresa liberar as férias (2281/2282); mínimo legal de 12 meses do período aquisitivo, a empresa só pode liberar depois disso.';

NOTIFY pgrst, 'reload schema';
