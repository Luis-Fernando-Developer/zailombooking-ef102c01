-- =====================================================================
-- 2277: RH — INSS progressivo automático (tabela do governo)
-- Modelo aprovado pelo Luis em 15/12/2026.
-- Deploy manual via Supabase SQL editor (NÃO aplicar pelo app).
-- Não usar NULLS NOT DISTINCT nem security_invoker (o SQL Editor
-- rejeita ambos com erro 42601).
--
-- O QUE MUDA
--   - company_payroll_item_types.calc ganha o tipo 'inss': o desconto
--     deixa de ser percentual fixo sobre a base (o preset antigo era
--     14% fixo, errado) e passa a ser calculado por funcionário,
--     por fatia, sobre o BRUTO (salário de contribuição), pela
--     tabela progressiva do governo.
--   - Item INSS já cadastrado (name 'INSS', desconto) é convertido
--     para calc='inss'; o valor percentual antigo é zerado porque
--     não é mais usado.
--   - Nova tabela hr_inss_brackets: faixas versionadas por ano de
--     competência, ÚNICA/GLOBAL — a regra do governo é a mesma para
--     todas as empresas, então admin atualiza uma vez e vale para
--     todas. Quando o governo publicar tabela nova (todo ano, em
--     janeiro), o painel avisa na Folha que falta a tabela do ano
--     corrente e o dono cadastra as faixas do ano novo na própria
--     tela, sem depender de código nem de conferência externa.
--     Enquanto não cadastrar, a conta usa o ano mais recente
--     disponível e a tela avisa que é tabela de ano anterior.
--   - Seed da tabela oficial de 2026 (Portaria Interministerial
--     MPS/MF nº 13, de 09/01/2026):
--       até R$ 1.621,00            → 7,5%
--       R$ 1.621,01 a R$ 2.902,84  → 9%
--       R$ 2.902,85 a R$ 4.354,27  → 12%
--       R$ 4.354,28 a R$ 8.475,55  → 14%
--     Acima do teto de R$ 8.475,55 o desconto trava em R$ 988,09.
--
-- O QUE ESTA MIGRATION NÃO FAZ
--   - Não implementa IRRF nem folha processada/holerite; o líquido
--     da tela continua estimativa, agora com INSS progressivo real.
--   - Não altera Vale Transporte (6% sobre a base), Vale
--     Alimentação, adicionais, reservas nem repasses.
--   Rodar de novo não duplica faixas nem reconverte o INSS.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) calc 'inss' em company_payroll_item_types.
--    O CHECK original (2269) só aceita 'percent'/'fixed'; troca a
--    constraint pelo nome que ela tiver no banco.
-- ---------------------------------------------------------------------
DO $$
DECLARE
  v_constraint text;
BEGIN
  SELECT conname INTO v_constraint
  FROM pg_constraint
  WHERE conrelid = 'public.company_payroll_item_types'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%calc%';
  IF v_constraint IS NOT NULL THEN
    EXECUTE format(
      'ALTER TABLE public.company_payroll_item_types DROP CONSTRAINT %I',
      v_constraint
    );
  END IF;
END $$;

ALTER TABLE public.company_payroll_item_types
  ADD CONSTRAINT company_payroll_item_types_calc_check
  CHECK (calc IN ('percent', 'fixed', 'inss'));

-- INSS já cadastrado vira progressivo sobre o bruto.
UPDATE public.company_payroll_item_types
SET calc = 'inss', applies_to = 'gross', value = 0, updated_at = now()
WHERE kind = 'deduction'
  AND lower(trim(name)) = 'inss'
  AND calc <> 'inss';

-- ---------------------------------------------------------------------
-- 2) Faixas do INSS versionadas por ano — tabela única/global.
--    salary_from/salary_to delimitam a faixa como na tabela oficial;
--    a conta aplica a alíquota só sobre a fatia do bruto dentro da
--    faixa e trava no teto da última. Leitura para qualquer usuário
--    autenticado; escrita só para quem administra RH (dono/admin ou
--    hr.manage_employees) em alguma empresa — atualizar uma vez vale
--    para todas, porque a regra do governo é uma só.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.hr_inss_brackets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  competence_year INTEGER NOT NULL CHECK (competence_year BETWEEN 2000 AND 2100),
  bracket_order INTEGER NOT NULL CHECK (bracket_order >= 1),
  salary_from NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (salary_from >= 0),
  salary_to NUMERIC(12,2) NOT NULL CHECK (salary_to > 0),
  rate NUMERIC(5,2) NOT NULL CHECK (rate >= 0 AND rate <= 100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (competence_year, bracket_order)
);
CREATE INDEX IF NOT EXISTS idx_hr_inss_brackets_year
  ON public.hr_inss_brackets(competence_year, bracket_order);

CREATE OR REPLACE FUNCTION public.hr_can_manage_inss_table()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.companies c
    WHERE public.user_can_admin_company_org(auth.uid(), c.id)
       OR public.user_has_company_permission(c.id, 'hr.manage_employees')
  );
$$;
GRANT EXECUTE ON FUNCTION public.hr_can_manage_inss_table() TO authenticated;

ALTER TABLE public.hr_inss_brackets ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS hr_inss_brackets_read ON public.hr_inss_brackets;
CREATE POLICY hr_inss_brackets_read ON public.hr_inss_brackets
  FOR SELECT TO authenticated
  USING (true);
DROP POLICY IF EXISTS hr_inss_brackets_manage ON public.hr_inss_brackets;
CREATE POLICY hr_inss_brackets_manage ON public.hr_inss_brackets
  FOR ALL TO authenticated
  USING (public.hr_can_manage_inss_table())
  WITH CHECK (public.hr_can_manage_inss_table());

GRANT SELECT, INSERT, UPDATE, DELETE ON public.hr_inss_brackets TO authenticated;
GRANT ALL ON public.hr_inss_brackets TO service_role;

-- ---------------------------------------------------------------------
-- 3) Seed da tabela oficial de 2026 (uma vez, global).
--    ON CONFLICT DO NOTHING: rodar de novo não duplica nem sobrescreve
--    faixa que o admin já tenha ajustado na tela.
-- ---------------------------------------------------------------------
INSERT INTO public.hr_inss_brackets
  (competence_year, bracket_order, salary_from, salary_to, rate)
VALUES
  (2026, 1,    0.00, 1621.00,  7.5),
  (2026, 2, 1621.01, 2902.84,  9.0),
  (2026, 3, 2902.85, 4354.27, 12.0),
  (2026, 4, 4354.28, 8475.55, 14.0)
ON CONFLICT (competence_year, bracket_order) DO NOTHING;

NOTIFY pgrst, 'reload schema';
