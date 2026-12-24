-- =====================================================================
-- 2327 - Proprietario com todas as permissoes + reserva salarial sem
-- dono/socios (2026-12-24).
--
-- Causa do erro "sem finance.manage" salvando socio: a 2318
-- (restauracao de brindes) reinstalou user_has_company_permission na
-- versao antiga (2201), em que owner so passava se o codigo existisse
-- ativo no catalogo permissions -- revertendo a 2240, que dava acesso
-- integral ao proprietario. Aqui a regra da 2240 volta e cobre tambem
-- o modelo novo: dono cadastrado em company_partners
-- (partner_kind='owner', ativo, vinculado por user_id ou e-mail) tem
-- todas as permissoes da empresa, sem depender do catalogo.
--
-- Reserva salarial: hr_sync_salary_reserves (2300) incluia todo
-- employee_type='fixo', inclusive a credencial legada do proprietario
-- (role='owner', fixo forcado pela 2216) e socio/investidor vinculado.
-- Dono/socio nao recebe salario de folha: recebe pro-labore, lucro
-- pela cota e/ou percentual como autonomo. A reserva passa a excluir
-- owner e qualquer pessoa com papel ativo em company_partners
-- (employee_id, user_id ou e-mail), espelhando shouldShowFixedSalary
-- do front (src/lib/peopleRoles.ts).
--
-- Reservas salariais ja gravadas sao dado derivado sem employee_id:
-- sao limpas aqui (com os lancamentos salary_reserve) e recriadas na
-- proxima sincronizacao, ja sem dono/socios. Reservas kind='partner'
-- (pro-labore/lucro) nao sao tocadas.
--
-- Idempotente. Objetos: companies, employees, permissions,
-- employee_permissions, company_partners (2316/2323), wallets,
-- wallet_reserves, wallet_ledger_entries, refresh_wallet_ledger,
-- user_can_admin_company_org. Sem NULLS NOT DISTINCT/security_invoker.
-- =====================================================================

-- 0) Pre-checagem: so objetos reais -----------------------------------
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(name, ', ') INTO v_missing
  FROM unnest(ARRAY[
    'public.companies','public.employees','public.permissions',
    'public.employee_permissions','public.company_partners',
    'public.wallets','public.wallet_reserves',
    'public.wallet_ledger_entries'
  ]) AS name
  WHERE to_regclass(name) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '2327 abortada, objetos ausentes: %', v_missing;
  END IF;
END $$;

-- 1) Catalogo: finance.view/manage ativos (admin e presets dependem;
--    owner nao depende, mas o catalogo nao pode faltar) ---------------
INSERT INTO public.permissions (code, name, description, module, sort_order, is_active)
VALUES
  ('finance.view', 'Visualizar financeiro', 'Acessar financeiro.', 'finance', 70, true),
  ('finance.manage', 'Gerenciar financeiro', 'Gerenciar financeiro.', 'finance', 71, true)
ON CONFLICT (code) DO UPDATE SET is_active = true;

-- 2) Owner tem todas as permissoes da empresa -------------------------
CREATE OR REPLACE FUNCTION public.user_has_company_permission(
  _company_id uuid, _permission_code text
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_email text;
  v_employee_id uuid;
  v_role text;
BEGIN
  IF v_user_id IS NULL OR _company_id IS NULL OR _permission_code IS NULL THEN
    RETURN false;
  END IF;

  SELECT lower(trim(email)) INTO v_email FROM auth.users WHERE id = v_user_id;

  -- Proprietario: acesso integral, independentemente do catalogo.
  -- Vale para a credencial legada (employees.role='owner'), para o
  -- owner_email da empresa e para o dono do modelo novo
  -- (company_partners partner_kind='owner' ativo).
  IF EXISTS (
    SELECT 1 FROM public.employees e
    WHERE e.user_id = v_user_id
      AND e.company_id = _company_id
      AND e.is_active = true
      AND e.role::text = 'owner'
  ) OR EXISTS (
    SELECT 1 FROM public.companies c
    WHERE c.id = _company_id
      AND v_email IS NOT NULL AND v_email <> ''
      AND lower(trim(COALESCE(c.owner_email, ''))) = v_email
  ) OR EXISTS (
    SELECT 1 FROM public.company_partners p
    WHERE p.company_id = _company_id
      AND p.active IS NOT FALSE
      AND COALESCE(p.partner_kind, 'partner') = 'owner'
      AND (
        p.user_id = v_user_id
        OR (v_email IS NOT NULL AND v_email <> ''
            AND lower(trim(COALESCE(p.email, ''))) = v_email)
      )
  ) THEN
    RETURN true;
  END IF;

  SELECT e.id, e.role
  INTO v_employee_id, v_role
  FROM public.employees e
  WHERE e.user_id = v_user_id
    AND e.company_id = _company_id
    AND e.is_active = true
  ORDER BY CASE WHEN e.role = 'owner' THEN 0 ELSE 1 END
  LIMIT 1;

  IF v_employee_id IS NULL THEN
    RETURN false;
  END IF;

  IF v_role::text = 'admin' THEN
    RETURN EXISTS (
      SELECT 1 FROM public.permissions p
      WHERE p.code = _permission_code AND p.is_active = true
    );
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM public.employee_permissions ep
    JOIN public.permissions p ON p.id = ep.permission_id
    WHERE ep.employee_id = v_employee_id
      AND p.code = _permission_code
      AND p.is_active = true
  );
END;
$$;

REVOKE ALL ON FUNCTION public.user_has_company_permission(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.user_has_company_permission(uuid, text) TO authenticated;

-- 3) Contexto de permissoes do front: dono do modelo novo tambem entra
--    como owner, com o catalogo ativo inteiro -------------------------
CREATE OR REPLACE FUNCTION public.get_my_company_permissions(p_company_id uuid)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_email text;
  v_employee record;
  v_is_owner boolean := false;
  v_codes text[] := ARRAY[]::text[];
BEGIN
  IF v_user_id IS NULL THEN
    RETURN json_build_object('success', false, 'error', 'Sessao necessaria.');
  END IF;

  SELECT lower(trim(email)) INTO v_email FROM auth.users WHERE id = v_user_id;

  SELECT id, role, is_active INTO v_employee
  FROM public.employees
  WHERE company_id = p_company_id AND user_id = v_user_id
  ORDER BY CASE WHEN role::text = 'owner' THEN 0 ELSE 1 END
  LIMIT 1;

  SELECT EXISTS (
    SELECT 1 FROM public.companies
    WHERE id = p_company_id
      AND v_email IS NOT NULL AND v_email <> ''
      AND lower(trim(COALESCE(owner_email, ''))) = v_email
  ) OR EXISTS (
    SELECT 1 FROM public.company_partners p
    WHERE p.company_id = p_company_id
      AND p.active IS NOT FALSE
      AND COALESCE(p.partner_kind, 'partner') = 'owner'
      AND (
        p.user_id = v_user_id
        OR (v_email IS NOT NULL AND v_email <> ''
            AND lower(trim(COALESCE(p.email, ''))) = v_email)
      )
  ) INTO v_is_owner;

  IF v_employee.id IS NULL AND NOT v_is_owner THEN
    RETURN json_build_object('success', false, 'error', 'Usuario nao vinculado a esta empresa.');
  END IF;

  IF v_employee.id IS NOT NULL AND v_employee.is_active IS NOT TRUE AND NOT v_is_owner THEN
    RETURN json_build_object('success', false, 'error', 'Vinculo de colaborador inativo.');
  END IF;

  IF v_is_owner OR v_employee.role::text IN ('owner', 'admin') THEN
    SELECT COALESCE(array_agg(code), ARRAY[]::text[]) INTO v_codes
    FROM public.permissions WHERE is_active = true;
    RETURN json_build_object(
      'success', true,
      'role', CASE WHEN v_is_owner OR v_employee.role::text = 'owner' THEN 'owner' ELSE v_employee.role::text END,
      'employee_id', v_employee.id,
      'permissions', v_codes
    );
  END IF;

  SELECT COALESCE(array_agg(DISTINCT p.code), ARRAY[]::text[]) INTO v_codes
  FROM public.employee_permissions ep
  JOIN public.permissions p ON p.id = ep.permission_id AND p.is_active = true
  WHERE ep.employee_id = v_employee.id;

  RETURN json_build_object('success', true, 'role', v_employee.role::text,
    'employee_id', v_employee.id, 'permissions', v_codes);
END;
$$;

REVOKE ALL ON FUNCTION public.get_my_company_permissions(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_company_permissions(uuid) TO authenticated;

-- 4) Reserva salarial sem dono/socios ---------------------------------
-- Mesma funcao da 2300, com a exclusao de owner e de quem tem papel
-- ativo em company_partners (vinculo por employee_id, user_id ou
-- e-mail). Pro-labore/lucro continua na reserva kind='partner'.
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
    RAISE EXCEPTION 'p_company_id e obrigatorio';
  END IF;
  IF NOT (
    public.user_can_admin_company_org(auth.uid(), p_company_id)
    OR public.user_has_company_permission(p_company_id, 'hr.manage_employees')
    OR public.user_has_company_permission(p_company_id, 'finance.manage')
  ) THEN
    RAISE EXCEPTION 'Sem permissao para sincronizar reservas de salario.';
  END IF;

  PERFORM public.refresh_wallet_ledger(p_company_id);
  SELECT id INTO v_company_wallet FROM public.wallets
  WHERE company_id = p_company_id AND owner_type = 'company' AND employee_id IS NULL;
  IF v_company_wallet IS NULL THEN
    RAISE EXCEPTION 'Carteira da empresa nao encontrada.';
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
      AND COALESCE(e.role::text, '') <> 'owner'
      AND e.is_active IS NOT FALSE
      AND (e.termination_effective_date IS NULL OR e.termination_effective_date >= CURRENT_DATE)
      AND NOT EXISTS (
        SELECT 1 FROM public.company_partners p
        WHERE p.company_id = p_company_id
          AND p.active IS NOT FALSE
          AND (
            p.employee_id = e.id
            OR (p.user_id IS NOT NULL AND e.user_id IS NOT NULL AND p.user_id = e.user_id)
            OR (NULLIF(btrim(lower(COALESCE(p.email, ''))), '') IS NOT NULL
                AND lower(btrim(COALESCE(p.email, ''))) = lower(btrim(COALESCE(e.email, ''))))
          )
      )
  LOOP
    v_base := COALESCE(r.base_salary_override, r.group_base);
    IF v_base IS NULL THEN
      CONTINUE;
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
       'Salario mensal - ' || r.name, true, auth.uid());
    v_count := v_count + 1;
    v_total := v_total + v_gross;
  END LOOP;

  PERFORM public.refresh_wallet_ledger(p_company_id);

  RETURN jsonb_build_object(
    'company_id', p_company_id,
    'employees_synced', v_count,
    'total_reserved', v_total
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.hr_sync_salary_reserves(UUID) TO authenticated, service_role;

-- 5) Limpeza das reservas salariais derivadas ja gravadas (podem conter
--    dono/socios e nao tem employee_id para filtrar). Recriam na
--    proxima sincronizacao, ja com a regra nova. kind='partner' fica.
DELETE FROM public.wallet_ledger_entries
WHERE source_type = 'salary_reserve';
DELETE FROM public.wallet_reserves
WHERE kind = 'salary' AND active = true;

NOTIFY pgrst, 'reload schema';
