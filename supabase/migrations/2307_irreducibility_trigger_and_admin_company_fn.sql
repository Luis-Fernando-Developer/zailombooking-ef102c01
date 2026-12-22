-- 2307 — Irredutibilidade salarial travada no banco + função que faltava.
--
-- Furo fotografado por Luis em 2026-12-22: mover o proprietário da
-- Diretoria (base 10.000 + adicional do cargo 3.000 = 13.000) para
-- Barbeiros pela tela de editar colaborador derrubou o bruto para
-- 2.221, porque aquele caminho gravava o encaixe direto sem passar
-- pela regra que só existia na Estrutura Organizacional. Agora a
-- regra é do banco: qualquer UPDATE que mude categoria/cargo/função
-- ou override de funcionário fixo recalcula o adicional pessoal
-- "Complemento por irredutibilidade" para o bruto nunca cair.
-- Idem quando a base da categoria é reduzida (vale para todos da
-- categoria sem override).
--
-- Sibling da mesma foto: sincronizar reservas chamava
-- public.user_can_admin_company(uuid), função que não existe no
-- banco vivo (a existente é user_can_admin_company_org(uuid,uuid)).
-- Recriada aqui como delegação com a mesma semântica: o usuário
-- logado administra a empresa (dono pelo e-mail ou owner/admin).
--
-- Correção da primeira tentativa de aplicar (2026-12-22): o banco
-- vivo recusou com relation "public.company_members" does not
-- exist. Não existe tabela company_members neste sistema — membro/
-- papel da empresa é public.employees (role owner/admin) e o dono é
-- public.companies.owner_email, como na definição original da
-- 2261. Por isso a _org é recriada abaixo com esse corpo conhecido
-- antes da delegação: se a versão viva divergir e referenciar a
-- tabela inexistente, ela é substituída; se já estiver certa, é
-- no-op semântico. Idempotente.

CREATE OR REPLACE FUNCTION public.user_can_admin_company_org(_user_id uuid, _company_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT
    EXISTS (SELECT 1 FROM public.companies c
      JOIN auth.users u ON lower(u.email) = lower(c.owner_email)
      WHERE c.id = _company_id AND u.id = _user_id)
    OR EXISTS (SELECT 1 FROM public.employees e
      WHERE e.company_id = _company_id AND e.user_id = _user_id
        AND lower(coalesce(e.role::text,'')) IN ('owner','admin'));
$$;
GRANT EXECUTE ON FUNCTION public.user_can_admin_company_org(uuid, uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.user_can_admin_company(_company_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT public.user_can_admin_company_org(auth.uid(), _company_id);
$$;
GRANT EXECUTE ON FUNCTION public.user_can_admin_company(uuid) TO authenticated, service_role;

-- Bruto de um encaixe: base (override ou categoria) + adicionais
-- ativos da categoria/cargo/função/funcionário. p_include_complement
-- = false exclui o complemento (bruto "novo" antes da trava).
CREATE OR REPLACE FUNCTION public.hr_fit_gross(
  p_company_id uuid,
  p_employee_id uuid,
  p_group_id uuid,
  p_position_id uuid,
  p_function_id uuid,
  p_override numeric,
  p_group_base numeric,
  p_include_complement boolean
)
RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT CASE
    WHEN COALESCE(p_override, p_group_base) IS NULL THEN NULL
    ELSE COALESCE(p_override, p_group_base) + COALESCE((
      SELECT SUM(a.value) FROM public.hr_salary_additionals a
      WHERE a.company_id = p_company_id AND a.active = true
        AND (p_include_complement OR a.name <> 'Complemento por irredutibilidade')
        AND ((a.scope = 'group'    AND a.scope_id = p_group_id)
          OR (a.scope = 'position' AND a.scope_id = p_position_id)
          OR (a.scope = 'function' AND a.scope_id = p_function_id)
          OR (a.scope = 'employee' AND a.scope_id = p_employee_id))
    ), 0)
  END;
$$;

-- Recalcula o complemento de um funcionário dados bruto anterior
-- (com complemento) e bruto novo (sem complemento).
CREATE OR REPLACE FUNCTION public.hr_apply_irreducibility(
  p_company_id uuid,
  p_employee_id uuid,
  p_current_gross numeric,
  p_new_gross numeric
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_complement numeric(12,2);
  v_existing uuid;
BEGIN
  IF p_current_gross IS NULL OR p_new_gross IS NULL THEN
    RETURN; -- sem base de um dos lados não há salário para manter
  END IF;
  v_complement := GREATEST(0, ROUND(p_current_gross - p_new_gross, 2));
  SELECT id INTO v_existing FROM public.hr_salary_additionals
  WHERE company_id = p_company_id AND scope = 'employee'
    AND scope_id = p_employee_id
    AND name = 'Complemento por irredutibilidade'
  LIMIT 1;
  IF v_complement > 0 THEN
    IF v_existing IS NOT NULL THEN
      UPDATE public.hr_salary_additionals
      SET value = v_complement, active = true, updated_at = now()
      WHERE id = v_existing;
    ELSE
      INSERT INTO public.hr_salary_additionals
        (company_id, scope, scope_id, name, value, active)
      VALUES
        (p_company_id, 'employee', p_employee_id,
         'Complemento por irredutibilidade', v_complement, true);
    END IF;
  ELSIF v_existing IS NOT NULL THEN
    -- Novo encaixe paga igual ou mais: complemento absorvido.
    UPDATE public.hr_salary_additionals
    SET value = 0, active = false, updated_at = now()
    WHERE id = v_existing AND active = true;
  END IF;
END;
$$;

-- Troca de encaixe/override em qualquer caminho (Estrutura, editar
-- colaborador, RPC, SQL): o bruto nunca cai.
CREATE OR REPLACE FUNCTION public.hr_employee_irreducibility()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_old_base numeric;
  v_new_base numeric;
BEGIN
  IF OLD.employee_type <> 'fixo' OR NEW.employee_type <> 'fixo' THEN
    RETURN NEW;
  END IF;
  IF OLD.org_group_id IS NOT DISTINCT FROM NEW.org_group_id
     AND OLD.org_position_id IS NOT DISTINCT FROM NEW.org_position_id
     AND OLD.org_function_id IS NOT DISTINCT FROM NEW.org_function_id
     AND OLD.base_salary_override IS NOT DISTINCT FROM NEW.base_salary_override THEN
    RETURN NEW;
  END IF;
  SELECT base_salary INTO v_old_base FROM public.company_groups WHERE id = OLD.org_group_id;
  SELECT base_salary INTO v_new_base FROM public.company_groups WHERE id = NEW.org_group_id;
  PERFORM public.hr_apply_irreducibility(
    NEW.company_id, NEW.id,
    public.hr_fit_gross(NEW.company_id, NEW.id, OLD.org_group_id,
      OLD.org_position_id, OLD.org_function_id, OLD.base_salary_override,
      v_old_base, true),
    public.hr_fit_gross(NEW.company_id, NEW.id, NEW.org_group_id,
      NEW.org_position_id, NEW.org_function_id, NEW.base_salary_override,
      v_new_base, false));
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_hr_employee_irreducibility ON public.employees;
CREATE TRIGGER trg_hr_employee_irreducibility
  AFTER UPDATE OF org_group_id, org_position_id, org_function_id, base_salary_override
  ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.hr_employee_irreducibility();

-- Redução da base da categoria: mantém o bruto de quem está nela
-- (sem override, que não depende da base da categoria).
CREATE OR REPLACE FUNCTION public.hr_group_base_irreducibility()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  r RECORD;
BEGIN
  IF OLD.base_salary IS NOT DISTINCT FROM NEW.base_salary THEN
    RETURN NEW;
  END IF;
  FOR r IN
    SELECT e.id, e.org_position_id, e.org_function_id
    FROM public.employees e
    WHERE e.company_id = NEW.company_id AND e.org_group_id = NEW.id
      AND e.employee_type = 'fixo' AND e.base_salary_override IS NULL
  LOOP
    PERFORM public.hr_apply_irreducibility(
      NEW.company_id, r.id,
      public.hr_fit_gross(NEW.company_id, r.id, NEW.id,
        r.org_position_id, r.org_function_id, NULL, OLD.base_salary, true),
      public.hr_fit_gross(NEW.company_id, r.id, NEW.id,
        r.org_position_id, r.org_function_id, NULL, NEW.base_salary, false));
  END LOOP;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_hr_group_base_irreducibility ON public.company_groups;
CREATE TRIGGER trg_hr_group_base_irreducibility
  AFTER UPDATE OF base_salary ON public.company_groups
  FOR EACH ROW EXECUTE FUNCTION public.hr_group_base_irreducibility();

NOTIFY pgrst, 'reload schema';
