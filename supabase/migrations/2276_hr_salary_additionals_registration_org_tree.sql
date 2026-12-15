-- =====================================================================
-- 2276: RH — salário base só na categoria + adicionais nomeados,
-- matrícula do colaborador e função na estrutura organizacional
-- (modelo aprovado pelo Luis em 15/12/2026).
-- Deploy manual via Supabase SQL editor (NÃO aplicar pelo app).
-- Não usar NULLS NOT DISTINCT nem security_invoker (o SQL Editor
-- rejeita ambos com erro 42601).
--
-- MODELO NOVO DO SALÁRIO (substitui a regra da 2269):
--   bruto = base da categoria (company_groups.base_salary)
--         + adicionais nomeados da categoria
--         + adicionais nomeados do cargo
--         + adicionais nomeados da função
--         + adicionais nomeados individuais do funcionário.
--   Ex.: categoria R$ 1.800 + cargo R$ 200 + função R$ 500 = R$ 2.500.
--   Cargo e função NÃO têm piso próprio: só complementam com
--   adicional. base_salary_override do funcionário substitui só a
--   base da categoria; os adicionais somam por cima. Sem base
--   (categoria sem base_salary e sem override) não há salário nem
--   reserva — adicional sozinho não entra.
--   A reserva de salário na carteira passa a ser o BRUTO.
--
-- CONVERSÃO DOS DADOS ATUAIS (preserva os totais de quem está
-- vinculado, sem apagar coluna nenhuma):
--   - salary_additional > 0 de categoria/cargo/função vira adicional
--     nomeado "Adicional da categoria/cargo/função" do mesmo valor.
--   - Piso de cargo acima da base da categoria vira adicional
--     "Complemento salarial do cargo" = piso do cargo − base da
--     categoria. Ex.: categoria 1.800, cargo assistente operacional
--     piso 2.348 + adicional 257 → adicionais do cargo 548 + 257 =
--     805 → bruto 1.800 + 805 = 2.605, o mesmo total de antes.
--   - Piso de função só vira "Complemento salarial da função" pelo
--     que passar do maior entre base da categoria e piso do cargo
--     (senão contaria duas vezes o complemento do cargo). Função com
--     piso abaixo do cargo (ex.: 2.148/2.048 num cargo de piso 2.348)
--     não gera complemento: no modelo novo função só adiciona, nunca
--     abaixa o salário — quem estava numa dessas funções passa a
--     receber base da categoria + adicionais do cargo.
--   - As colunas base_salary/salary_additional de cargo e função e
--     salary_additional da categoria FICAM no banco (histórico), mas
--     a conta e a tela não leem mais esses campos.
--   Rodar esta migration de novo não duplica a conversão (cada
--   adicional convertido só entra se ainda não existir um com o
--   mesmo nome no mesmo nível).
--
-- MATRÍCULA (employees.registration_number):
--   Sequencial por empresa, começando em 1, gerada automaticamente
--   no cadastro por trigger com contador por empresa (atômico: o
--   UPDATE no contador trava a linha, cadastros simultâneos não
--   repetem número). Nunca reutiliza: o contador só sobe, mesmo se
--   o funcionário for desligado ou excluído. Funcionários que já
--   existem recebem número pela ordem de created_at na empresa.
--   Exibição com zeros (0001) é só na tela; o banco guarda o número.
--
-- ESTRUTURA ORGANIZACIONAL:
--   - org_delete_group_position_function: excluir função com a
--     mesma trava de setor/grupo/cargo (2273–2275): função com
--     colaborador vinculado não exclui; a mensagem manda mover ou
--     desvincular antes. Os adicionais da função apagam junto.
--   - org_delete_group / org_delete_group_position passam a apagar
--     junto os adicionais nomeados do grupo/cargo excluído (antes
--     eles ficariam órfãos); as travas continuam as mesmas.
--   - org_move_employee ganha o destino de função
--     (_target_function_id) e passa a gravar org_function_id —
--     antes, mover de cargo mantinha a função antiga, de outro
--     cargo. A assinatura antiga (sem função) é removida.
--   - Trigger de limpeza: excluir categoria/cargo/função/
--     funcionário por qualquer caminho apaga os adicionais
--     nomeados daquele nível, sem órfãos.
--
-- O QUE ESTA MIGRATION NÃO FAZ
--   - Não apaga colunas nem dados de salário antigos (só deixa de
--     usá-los na conta).
--   - Não implementa holerite nem folha processada; líquido na tela
--     é estimativa com os tipos de dedução/benefício configurados.
--   - Não altera repasses, carteiras (só o valor que
--     hr_sync_salary_reserves grava como reserva), ponto ou
--     permissões.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Adicionais nomeados — tabela única para os 4 escopos.
--    scope: 'group' (categoria), 'position' (cargo),
--    'function' (função) ou 'employee' (individual).
--    scope_id é o id do nível/funcionário; como é polimórfico, não
--    tem FK — a limpeza dos órfãos é por trigger (seção 3) e pelas
--    funções de exclusão (seção 5).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.hr_salary_additionals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('group', 'position', 'function', 'employee')),
  scope_id UUID NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  value NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (value >= 0),
  active BOOLEAN NOT NULL DEFAULT true,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_hr_salary_additionals_scope
  ON public.hr_salary_additionals(company_id, scope, scope_id, position, name);

ALTER TABLE public.hr_salary_additionals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS hr_additionals_company_access ON public.hr_salary_additionals;
CREATE POLICY hr_additionals_company_access ON public.hr_salary_additionals
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));
DROP POLICY IF EXISTS hr_additionals_company_manage ON public.hr_salary_additionals;
CREATE POLICY hr_additionals_company_manage ON public.hr_salary_additionals
  FOR ALL TO authenticated
  USING (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  )
  WITH CHECK (
    public.user_has_company_permission(company_id, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), company_id)
  );

GRANT SELECT ON public.hr_salary_additionals TO authenticated;
GRANT ALL ON public.hr_salary_additionals TO service_role;

-- ---------------------------------------------------------------------
-- 2) Conversão dos valores atuais para adicionais nomeados.
--    Cada INSERT só entra se ainda não houver adicional com o mesmo
--    nome no mesmo nível (rodar de novo não duplica).
-- ---------------------------------------------------------------------

-- 2a) salary_additional da categoria → "Adicional da categoria"
INSERT INTO public.hr_salary_additionals (company_id, scope, scope_id, name, value, position)
SELECT g.company_id, 'group', g.id, 'Adicional da categoria', g.salary_additional, 1
FROM public.company_groups g
WHERE g.salary_additional > 0
  AND NOT EXISTS (
    SELECT 1 FROM public.hr_salary_additionals a
    WHERE a.company_id = g.company_id AND a.scope = 'group'
      AND a.scope_id = g.id AND a.name = 'Adicional da categoria'
  );

-- 2b) salary_additional do cargo → "Adicional do cargo"
INSERT INTO public.hr_salary_additionals (company_id, scope, scope_id, name, value, position)
SELECT p.company_id, 'position', p.id, 'Adicional do cargo', p.salary_additional, 1
FROM public.company_group_positions p
WHERE p.salary_additional > 0
  AND NOT EXISTS (
    SELECT 1 FROM public.hr_salary_additionals a
    WHERE a.company_id = p.company_id AND a.scope = 'position'
      AND a.scope_id = p.id AND a.name = 'Adicional do cargo'
  );

-- 2c) salary_additional da função → "Adicional da função"
INSERT INTO public.hr_salary_additionals (company_id, scope, scope_id, name, value, position)
SELECT f.company_id, 'function', f.id, 'Adicional da função', f.salary_additional, 1
FROM public.company_group_position_functions f
WHERE f.salary_additional > 0
  AND NOT EXISTS (
    SELECT 1 FROM public.hr_salary_additionals a
    WHERE a.company_id = f.company_id AND a.scope = 'function'
      AND a.scope_id = f.id AND a.name = 'Adicional da função'
  );

-- 2d) Piso do cargo acima da base da categoria →
--     "Complemento salarial do cargo" (piso do cargo − base da
--     categoria). Categoria sem base conta como 0 aqui: o
--     complemento guarda o piso inteiro, mas o salário só entra
--     quando a categoria tiver base definida (ou override).
INSERT INTO public.hr_salary_additionals (company_id, scope, scope_id, name, value, position)
SELECT p.company_id, 'position', p.id, 'Complemento salarial do cargo',
       p.base_salary - COALESCE(g.base_salary, 0), 0
FROM public.company_group_positions p
JOIN public.company_groups g ON g.id = p.group_id
WHERE p.base_salary IS NOT NULL
  AND p.base_salary - COALESCE(g.base_salary, 0) > 0
  AND NOT EXISTS (
    SELECT 1 FROM public.hr_salary_additionals a
    WHERE a.company_id = p.company_id AND a.scope = 'position'
      AND a.scope_id = p.id AND a.name = 'Complemento salarial do cargo'
  );

-- 2e) Piso da função acima do maior entre base da categoria e piso
--     do cargo → "Complemento salarial da função". Função com piso
--     abaixo do cargo não gera nada (sem complemento negativo e sem
--     contar o complemento do cargo duas vezes).
INSERT INTO public.hr_salary_additionals (company_id, scope, scope_id, name, value, position)
SELECT f.company_id, 'function', f.id, 'Complemento salarial da função',
       f.base_salary - GREATEST(COALESCE(g.base_salary, 0), COALESCE(p.base_salary, 0)), 0
FROM public.company_group_position_functions f
JOIN public.company_group_positions p ON p.id = f.position_id
JOIN public.company_groups g ON g.id = p.group_id
WHERE f.base_salary IS NOT NULL
  AND f.base_salary - GREATEST(COALESCE(g.base_salary, 0), COALESCE(p.base_salary, 0)) > 0
  AND NOT EXISTS (
    SELECT 1 FROM public.hr_salary_additionals a
    WHERE a.company_id = f.company_id AND a.scope = 'function'
      AND a.scope_id = f.id AND a.name = 'Complemento salarial da função'
  );

-- Colunas que saem da conta ficam como histórico, marcadas.
COMMENT ON COLUMN public.company_groups.salary_additional IS
  'Legado (2276): virou adicional nomeado em hr_salary_additionals; a conta não lê mais.';
COMMENT ON COLUMN public.company_group_positions.base_salary IS
  'Legado (2276): cargo não tem piso; a diferença virou "Complemento salarial do cargo" em hr_salary_additionals.';
COMMENT ON COLUMN public.company_group_positions.salary_additional IS
  'Legado (2276): virou adicional nomeado em hr_salary_additionals; a conta não lê mais.';
COMMENT ON COLUMN public.company_group_position_functions.base_salary IS
  'Legado (2276): função não tem piso; a diferença virou "Complemento salarial da função" em hr_salary_additionals.';
COMMENT ON COLUMN public.company_group_position_functions.salary_additional IS
  'Legado (2276): virou adicional nomeado em hr_salary_additionals; a conta não lê mais.';

-- ---------------------------------------------------------------------
-- 3) Limpeza de adicionais órfãos: excluir o nível/funcionário por
--    qualquer caminho apaga os adicionais nomeados dele.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hr_cleanup_salary_additionals()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_scope text;
BEGIN
  v_scope := CASE TG_TABLE_NAME
    WHEN 'company_groups' THEN 'group'
    WHEN 'company_group_positions' THEN 'position'
    WHEN 'company_group_position_functions' THEN 'function'
    WHEN 'employees' THEN 'employee'
    ELSE NULL
  END;
  IF v_scope IS NOT NULL THEN
    DELETE FROM public.hr_salary_additionals
    WHERE scope = v_scope AND scope_id = OLD.id;
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_hr_cleanup_additionals_group ON public.company_groups;
CREATE TRIGGER trg_hr_cleanup_additionals_group
  AFTER DELETE ON public.company_groups
  FOR EACH ROW EXECUTE FUNCTION public.hr_cleanup_salary_additionals();
DROP TRIGGER IF EXISTS trg_hr_cleanup_additionals_position ON public.company_group_positions;
CREATE TRIGGER trg_hr_cleanup_additionals_position
  AFTER DELETE ON public.company_group_positions
  FOR EACH ROW EXECUTE FUNCTION public.hr_cleanup_salary_additionals();
DROP TRIGGER IF EXISTS trg_hr_cleanup_additionals_function
  ON public.company_group_position_functions;
CREATE TRIGGER trg_hr_cleanup_additionals_function
  AFTER DELETE ON public.company_group_position_functions
  FOR EACH ROW EXECUTE FUNCTION public.hr_cleanup_salary_additionals();
DROP TRIGGER IF EXISTS trg_hr_cleanup_additionals_employee ON public.employees;
CREATE TRIGGER trg_hr_cleanup_additionals_employee
  AFTER DELETE ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.hr_cleanup_salary_additionals();

-- ---------------------------------------------------------------------
-- 4) Matrícula sequencial por empresa.
-- ---------------------------------------------------------------------
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS registration_number INTEGER;

CREATE TABLE IF NOT EXISTS public.company_registration_counters (
  company_id UUID PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
  last_number INTEGER NOT NULL DEFAULT 0 CHECK (last_number >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Só o trigger (SECURITY DEFINER) mexe no contador: sem política
-- para authenticated, ninguém lê nem altera pela API.
ALTER TABLE public.company_registration_counters ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.company_registration_counters TO service_role;

-- Funcionários existentes: número pela ordem de cadastro na empresa,
-- continuando depois do maior número que já existir (se houver).
WITH existing_max AS (
  SELECT company_id, COALESCE(MAX(registration_number), 0) AS max_number
  FROM public.employees
  GROUP BY company_id
),
numbered AS (
  SELECT e.id,
         m.max_number + ROW_NUMBER() OVER (
           PARTITION BY e.company_id ORDER BY e.created_at, e.id
         ) AS rn
  FROM public.employees e
  JOIN existing_max m ON m.company_id = e.company_id
  WHERE e.registration_number IS NULL
)
UPDATE public.employees e
SET registration_number = n.rn
FROM numbered n
WHERE e.id = n.id;

-- Contador começa no maior número já usado em cada empresa.
INSERT INTO public.company_registration_counters (company_id, last_number)
SELECT company_id, MAX(registration_number)
FROM public.employees
WHERE registration_number IS NOT NULL
GROUP BY company_id
ON CONFLICT (company_id) DO UPDATE
  SET last_number = GREATEST(
        public.company_registration_counters.last_number, EXCLUDED.last_number),
      updated_at = now();

CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_company_registration
  ON public.employees(company_id, registration_number);

CREATE OR REPLACE FUNCTION public.assign_employee_registration_number()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.company_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.registration_number IS NULL THEN
    -- O INSERT ... ON CONFLICT DO UPDATE trava a linha do contador:
    -- cadastros simultâneos na mesma empresa pegam números distintos
    -- e o contador nunca volta, então número não é reutilizado.
    INSERT INTO public.company_registration_counters (company_id, last_number)
    VALUES (NEW.company_id, 1)
    ON CONFLICT (company_id) DO UPDATE
      SET last_number = public.company_registration_counters.last_number + 1,
          updated_at = now()
    RETURNING last_number INTO NEW.registration_number;
  ELSE
    -- Número informado manualmente: contador acompanha para o próximo
    -- automático não colidir.
    INSERT INTO public.company_registration_counters (company_id, last_number)
    VALUES (NEW.company_id, NEW.registration_number)
    ON CONFLICT (company_id) DO UPDATE
      SET last_number = GREATEST(
            public.company_registration_counters.last_number, EXCLUDED.last_number),
          updated_at = now();
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_assign_employee_registration ON public.employees;
CREATE TRIGGER trg_assign_employee_registration
  BEFORE INSERT ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.assign_employee_registration_number();

-- ---------------------------------------------------------------------
-- 5) Exclusões da estrutura: função ganha a mesma trava dos outros
--    níveis; grupo/cargo apagam os adicionais junto (explícito aqui,
--    além do trigger de limpeza).
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.org_delete_group_position_function(
  _company_id uuid, _function_id uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_name text;
  v_employees integer;
BEGIN
  IF NOT public.user_can_admin_company_org(auth.uid(), _company_id) THEN
    RAISE EXCEPTION 'Somente o proprietário ou administrador pode excluir funções.';
  END IF;

  SELECT name INTO v_name
  FROM public.company_group_position_functions
  WHERE id = _function_id AND company_id = _company_id
  FOR UPDATE;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'Função não encontrada nesta empresa.';
  END IF;

  SELECT count(*) INTO v_employees
  FROM public.employees
  WHERE org_function_id = _function_id AND company_id = _company_id;
  IF v_employees > 0 THEN
    RAISE EXCEPTION 'A função "%" ainda tem % colaborador(es) vinculado(s). Mova os colaboradores para outra função ou desvincule antes de excluir.',
      v_name, v_employees;
  END IF;

  DELETE FROM public.hr_salary_additionals
  WHERE company_id = _company_id AND scope = 'function' AND scope_id = _function_id;
  DELETE FROM public.company_group_position_functions
  WHERE id = _function_id AND company_id = _company_id;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION public.org_delete_group(
  _company_id uuid, _group_id uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_name text;
  v_positions integer;
  v_employees integer;
BEGIN
  IF NOT public.user_can_admin_company_org(auth.uid(), _company_id) THEN
    RAISE EXCEPTION 'Somente o proprietário ou administrador pode excluir grupos.';
  END IF;

  SELECT name INTO v_name
  FROM public.company_groups
  WHERE id = _group_id AND company_id = _company_id
  FOR UPDATE;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'Grupo não encontrado nesta empresa.';
  END IF;

  SELECT count(*) INTO v_positions
  FROM public.company_group_positions
  WHERE group_id = _group_id AND company_id = _company_id;
  IF v_positions > 0 THEN
    RAISE EXCEPTION 'O grupo "%" ainda tem % cargo(s) dentro. Mova ou exclua os cargos antes de excluir o grupo.',
      v_name, v_positions;
  END IF;

  SELECT count(*) INTO v_employees
  FROM public.employees
  WHERE org_group_id = _group_id AND company_id = _company_id;
  IF v_employees > 0 THEN
    RAISE EXCEPTION 'O grupo "%" ainda tem % colaborador(es) vinculado(s). Mova os colaboradores para outro grupo antes de excluir.',
      v_name, v_employees;
  END IF;

  DELETE FROM public.hr_salary_additionals
  WHERE company_id = _company_id AND scope = 'group' AND scope_id = _group_id;
  DELETE FROM public.company_groups
  WHERE id = _group_id AND company_id = _company_id;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION public.org_delete_group_position(
  _company_id uuid, _position_id uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_name text;
  v_functions integer;
  v_employees integer;
BEGIN
  IF NOT public.user_can_admin_company_org(auth.uid(), _company_id) THEN
    RAISE EXCEPTION 'Somente o proprietário ou administrador pode excluir cargos.';
  END IF;

  SELECT name INTO v_name
  FROM public.company_group_positions
  WHERE id = _position_id AND company_id = _company_id
  FOR UPDATE;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'Cargo não encontrado nesta empresa.';
  END IF;

  SELECT count(*) INTO v_functions
  FROM public.company_group_position_functions
  WHERE position_id = _position_id AND company_id = _company_id;
  IF v_functions > 0 THEN
    RAISE EXCEPTION 'O cargo "%" ainda tem % função(ões) cadastrada(s). Exclua as funções antes de excluir o cargo.',
      v_name, v_functions;
  END IF;

  SELECT count(*) INTO v_employees
  FROM public.employees
  WHERE org_position_id = _position_id AND company_id = _company_id;
  IF v_employees > 0 THEN
    RAISE EXCEPTION 'O cargo "%" ainda tem % colaborador(es) vinculado(s). Mova os colaboradores para outro cargo antes de excluir.',
      v_name, v_employees;
  END IF;

  DELETE FROM public.hr_salary_additionals
  WHERE company_id = _company_id AND scope = 'position' AND scope_id = _position_id;
  DELETE FROM public.company_group_positions
  WHERE id = _position_id AND company_id = _company_id;
  RETURN true;
END $$;

GRANT EXECUTE ON FUNCTION public.org_delete_group_position_function(uuid,uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.org_delete_group(uuid,uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.org_delete_group_position(uuid,uuid) TO authenticated;

-- ---------------------------------------------------------------------
-- 6) Mover colaborador passa a aceitar a função de destino e grava
--    org_function_id (antes a função antiga, de outro cargo, ficava
--    pendurada no colaborador). Assinatura antiga removida para não
--    haver chamada ambígua.
-- ---------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.org_move_employee(uuid,uuid,uuid,uuid,text);

CREATE OR REPLACE FUNCTION public.org_move_employee(
  _company_id uuid, _employee_id uuid, _target_group_id uuid,
  _target_position_id uuid DEFAULT NULL,
  _target_function_id uuid DEFAULT NULL,
  _reason text DEFAULT NULL
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_from_group uuid; v_from_position uuid; v_actor uuid := auth.uid();
BEGIN
  SELECT org_group_id, org_position_id INTO v_from_group, v_from_position
  FROM public.employees WHERE id = _employee_id AND company_id = _company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Colaborador não encontrado nesta empresa.'; END IF;
  IF _target_group_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.company_groups WHERE id = _target_group_id AND company_id = _company_id
  ) THEN RAISE EXCEPTION 'Grupo de destino inválido.'; END IF;
  IF _target_position_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.company_group_positions
    WHERE id = _target_position_id AND company_id = _company_id AND group_id = _target_group_id
  ) THEN RAISE EXCEPTION 'Cargo de destino não pertence ao grupo selecionado.'; END IF;
  IF _target_function_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.company_group_position_functions
    WHERE id = _target_function_id AND company_id = _company_id
      AND position_id = _target_position_id
  ) THEN RAISE EXCEPTION 'Função de destino não pertence ao cargo selecionado.'; END IF;

  IF NOT public.user_can_admin_company_org(v_actor, _company_id) THEN
    IF v_from_group IS NULL OR _target_group_id IS NULL
      OR NOT public.user_can_manage_org_group(v_actor, v_from_group, 'org.manage_group_members')
      OR NOT public.user_can_manage_org_group(v_actor, _target_group_id, 'org.manage_group_members') THEN
      RAISE EXCEPTION 'Você não pode movimentar colaboradores entre esses grupos.';
    END IF;
  END IF;

  IF _target_position_id IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.company_group_positions p
      WHERE p.id = _target_position_id AND p.max_members IS NOT NULL
        AND (SELECT count(*) FROM public.employees e WHERE e.org_position_id = p.id AND e.id <> _employee_id) >= p.max_members
    ) THEN RAISE EXCEPTION 'Esse cargo atingiu o limite de ocupantes.'; END IF;
  END IF;

  INSERT INTO public.employee_org_history(
    company_id, employee_id, from_group_id, to_group_id, from_position_id, to_position_id, changed_by, reason
  ) VALUES (_company_id, _employee_id, v_from_group, _target_group_id, v_from_position, _target_position_id, v_actor, _reason);

  UPDATE public.employees
  SET org_group_id = _target_group_id,
      org_position_id = _target_position_id,
      org_function_id = _target_function_id
  WHERE id = _employee_id AND company_id = _company_id;
  RETURN true;
END $$;

GRANT EXECUTE ON FUNCTION public.org_move_employee(uuid,uuid,uuid,uuid,uuid,text) TO authenticated;

-- ---------------------------------------------------------------------
-- 7) hr_sync_salary_reserves: reserva = BRUTO no modelo novo
--    (base da categoria ou override + adicionais nomeados ativos da
--    categoria, do cargo, da função e individuais). Mesma
--    elegibilidade de antes: fixo ativo, sem desligamento vencido.
--    Idempotente: apaga as reservas de salário e recria.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hr_sync_salary_reserves(p_company_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company_wallet UUID;
  v_count INT := 0;
  v_total NUMERIC(12,2) := 0;
  r RECORD;
  v_base NUMERIC(12,2);
  v_additionals NUMERIC(12,2);
  v_gross NUMERIC(12,2);
BEGIN
  IF p_company_id IS NULL THEN
    RAISE EXCEPTION 'p_company_id é obrigatório';
  END IF;
  IF NOT (
    public.user_can_admin_company_org(auth.uid(), p_company_id)
    OR public.user_has_company_permission(p_company_id, 'hr.manage_employees')
    OR public.user_has_company_permission(p_company_id, 'finance.manage')
  ) THEN
    RAISE EXCEPTION 'Sem permissão para sincronizar reservas de salário.';
  END IF;

  -- Garante que a carteira da empresa existe (cria se preciso).
  PERFORM public.refresh_wallet_ledger(p_company_id);
  SELECT id INTO v_company_wallet FROM public.wallets
  WHERE company_id = p_company_id AND owner_type = 'company' AND employee_id IS NULL;
  IF v_company_wallet IS NULL THEN
    RAISE EXCEPTION 'Carteira da empresa não encontrada.';
  END IF;

  DELETE FROM public.wallet_reserves
  WHERE company_id = p_company_id AND kind = 'salary' AND active = true;

  FOR r IN
    SELECT e.id, e.name, e.base_salary_override,
           e.org_group_id, e.org_position_id, e.org_function_id,
           g.base_salary AS group_base
    FROM public.employees e
    LEFT JOIN public.company_groups g ON g.id = e.org_group_id
    WHERE e.company_id = p_company_id
      AND e.employee_type = 'fixo'
      AND e.is_active IS NOT FALSE
      AND (e.termination_effective_date IS NULL OR e.termination_effective_date >= CURRENT_DATE)
  LOOP
    -- Override substitui só a base da categoria; adicionais somam.
    v_base := COALESCE(r.base_salary_override, r.group_base);
    IF v_base IS NULL THEN
      CONTINUE; -- sem base configurada: sem salário, sem reserva.
    END IF;
    SELECT COALESCE(SUM(a.value), 0) INTO v_additionals
    FROM public.hr_salary_additionals a
    WHERE a.company_id = p_company_id
      AND a.active = true
      AND (
        (a.scope = 'group'    AND a.scope_id = r.org_group_id)
        OR (a.scope = 'position' AND a.scope_id = r.org_position_id)
        OR (a.scope = 'function' AND a.scope_id = r.org_function_id)
        OR (a.scope = 'employee' AND a.scope_id = r.id)
      );
    v_gross := v_base + v_additionals;
    IF v_gross <= 0 THEN
      CONTINUE;
    END IF;
    INSERT INTO public.wallet_reserves
      (wallet_id, company_id, kind, amount, note, active, created_by)
    VALUES
      (v_company_wallet, p_company_id, 'salary', v_gross,
       'Salário mensal — ' || r.name, true, auth.uid());
    v_count := v_count + 1;
    v_total := v_total + v_gross;
  END LOOP;

  RETURN jsonb_build_object(
    'company_id', p_company_id,
    'employees_synced', v_count,
    'total_reserved', v_total
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.hr_sync_salary_reserves(UUID) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
