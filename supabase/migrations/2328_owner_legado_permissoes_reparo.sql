-- =====================================================================
-- 2328 - Proprietario legado com todas as permissoes: reparo da
-- aplicacao divergente da 2327 (Luis, 24/12/2026).
--
-- Defeito: owner de empresa antiga (anterior ao modelo de posse
-- temporaria) salvando socio recebia "sem permissao (finance.manage)"
-- mesmo apos o redeploy. Investigacao no banco vivo: catalogo
-- permissions tem finance.view/manage ativos; company_partners existe
-- com as colunas da 2323 e 0 linhas; permission_templates,
-- professional_permissions e professionals NAO existem. O relatorio
-- de aplicacao da 2327 citou esses objetos inexistentes mais
-- zailom_owner_permissions_check e trg_block_salary_reserve — ou
-- seja, o SQL executado no vivo nao foi o arquivo 2327 do repo, e a
-- funcao/policy/grant vivos podem nao ser os do repo. Com login
-- owner, todas as versoes do repo (2240/2318/2327) deixariam salvar;
-- a negacao so se explica por objeto vivo divergente.
--
-- Esta migration reinstala, idempotente e so com objetos confirmados
-- no vivo/repo:
--   1) catalogo finance.view/manage ativos;
--   2) user_has_company_permission com owner integral por tres vias
--      (employees.role='owner' ativo por user_id OU e-mail do login
--      — credencial antiga com user_id nulo/divergente —,
--      companies.owner_email, company_partners partner_kind='owner'
--      ativo por user_id/e-mail), admin pelo catalogo, demais pela
--      permissao explicita. Nao promove ninguem: quem nao e owner
--      continua sem finance.manage;
--   3) get_my_company_permissions com os mesmos criterios de owner;
--   4) grants + RLS de company_partners exatamente como 2316+2323,
--      removendo policies desconhecidas (divergentes);
--   5) remove os objetos divergentes nomeados no relatorio da 2327
--      se existirem (trigger trg_block_salary_reserve e funcao
--      zailom_owner_permissions_check sem dependentes).
--
-- Nao toca em reservas salariais: se a parte 4-5 da 2327 tambem nao
-- foi aplicada no vivo, reaplicar o arquivo 2327 do repo depois
-- (idempotente). Sem NULLS NOT DISTINCT/security_invoker.
-- =====================================================================

-- 0) Pre-checagem: so objetos reais -----------------------------------
DO $$
DECLARE v_missing text;
BEGIN
  SELECT string_agg(name, ', ') INTO v_missing
  FROM unnest(ARRAY['public.companies','public.employees','public.permissions',
    'public.employee_permissions','public.company_partners']) AS name
  WHERE to_regclass(name) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '2328 abortada, objetos ausentes: %', v_missing;
  END IF;
END $$;

-- 1) Catalogo ----------------------------------------------------------
INSERT INTO public.permissions (code, name, description, module, sort_order, is_active)
VALUES ('finance.view','Visualizar financeiro','Acessar financeiro.','finance',70,true),
       ('finance.manage','Gerenciar financeiro','Gerenciar financeiro.','finance',71,true)
ON CONFLICT (code) DO UPDATE SET is_active = true;

-- 2) Owner tem todas as permissoes da empresa -------------------------
CREATE OR REPLACE FUNCTION public.user_has_company_permission(
  _company_id uuid, _permission_code text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_user_id uuid := auth.uid(); v_email text;
        v_employee_id uuid; v_role text;
BEGIN
  IF v_user_id IS NULL OR _company_id IS NULL OR _permission_code IS NULL THEN
    RETURN false;
  END IF;
  SELECT lower(trim(email)) INTO v_email FROM auth.users WHERE id = v_user_id;

  IF EXISTS (SELECT 1 FROM public.employees e
             WHERE e.company_id = _company_id AND e.is_active = true
               AND e.role::text = 'owner'
               AND (e.user_id = v_user_id
                    OR (v_email IS NOT NULL AND v_email <> ''
                        AND lower(trim(COALESCE(e.email,''))) = v_email)))
     OR EXISTS (SELECT 1 FROM public.companies c
                WHERE c.id = _company_id
                  AND v_email IS NOT NULL AND v_email <> ''
                  AND lower(trim(COALESCE(c.owner_email,''))) = v_email)
     OR EXISTS (SELECT 1 FROM public.company_partners p
                WHERE p.company_id = _company_id AND p.active IS NOT FALSE
                  AND COALESCE(p.partner_kind,'partner') = 'owner'
                  AND (p.user_id = v_user_id
                       OR (v_email IS NOT NULL AND v_email <> ''
                           AND lower(trim(COALESCE(p.email,''))) = v_email)))
  THEN RETURN true; END IF;

  SELECT e.id, e.role INTO v_employee_id, v_role
  FROM public.employees e
  WHERE e.user_id = v_user_id AND e.company_id = _company_id AND e.is_active = true
  ORDER BY CASE WHEN e.role = 'owner' THEN 0 ELSE 1 END LIMIT 1;
  IF v_employee_id IS NULL THEN RETURN false; END IF;

  IF v_role::text = 'admin' THEN
    RETURN EXISTS (SELECT 1 FROM public.permissions p
                   WHERE p.code = _permission_code AND p.is_active = true);
  END IF;
  RETURN EXISTS (SELECT 1 FROM public.employee_permissions ep
                 JOIN public.permissions p ON p.id = ep.permission_id
                 WHERE ep.employee_id = v_employee_id
                   AND p.code = _permission_code AND p.is_active = true);
END $$;
REVOKE ALL ON FUNCTION public.user_has_company_permission(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.user_has_company_permission(uuid,text) TO authenticated;

-- 3) Contexto de permissoes do front, mesmos criterios de owner -------
CREATE OR REPLACE FUNCTION public.get_my_company_permissions(p_company_id uuid)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_user_id uuid := auth.uid(); v_email text; v_employee record;
        v_is_owner boolean := false; v_codes text[] := ARRAY[]::text[];
BEGIN
  IF v_user_id IS NULL THEN
    RETURN json_build_object('success', false, 'error', 'Sessao necessaria.');
  END IF;
  SELECT lower(trim(email)) INTO v_email FROM auth.users WHERE id = v_user_id;
  SELECT id, role, is_active INTO v_employee FROM public.employees
  WHERE company_id = p_company_id AND user_id = v_user_id
  ORDER BY CASE WHEN role::text='owner' THEN 0 ELSE 1 END LIMIT 1;

  SELECT EXISTS (SELECT 1 FROM public.companies
                 WHERE id = p_company_id AND v_email IS NOT NULL AND v_email <> ''
                   AND lower(trim(COALESCE(owner_email,''))) = v_email)
      OR EXISTS (SELECT 1 FROM public.employees e
                 WHERE e.company_id = p_company_id AND e.is_active = true
                   AND e.role::text = 'owner'
                   AND v_email IS NOT NULL AND v_email <> ''
                   AND lower(trim(COALESCE(e.email,''))) = v_email)
      OR EXISTS (SELECT 1 FROM public.company_partners p
                 WHERE p.company_id = p_company_id AND p.active IS NOT FALSE
                   AND COALESCE(p.partner_kind,'partner') = 'owner'
                   AND (p.user_id = v_user_id
                        OR (v_email IS NOT NULL AND v_email <> ''
                            AND lower(trim(COALESCE(p.email,''))) = v_email)))
  INTO v_is_owner;

  IF v_employee.id IS NULL AND NOT v_is_owner THEN
    RETURN json_build_object('success', false, 'error', 'Usuario nao vinculado a esta empresa.');
  END IF;
  IF v_employee.id IS NOT NULL AND v_employee.is_active IS NOT TRUE AND NOT v_is_owner THEN
    RETURN json_build_object('success', false, 'error', 'Vinculo de colaborador inativo.');
  END IF;
  IF v_is_owner OR v_employee.role::text IN ('owner','admin') THEN
    SELECT COALESCE(array_agg(code), ARRAY[]::text[]) INTO v_codes
    FROM public.permissions WHERE is_active = true;
    RETURN json_build_object('success', true,
      'role', CASE WHEN v_is_owner OR v_employee.role::text='owner'
                   THEN 'owner' ELSE v_employee.role::text END,
      'employee_id', v_employee.id, 'permissions', v_codes);
  END IF;
  SELECT COALESCE(array_agg(DISTINCT p.code), ARRAY[]::text[]) INTO v_codes
  FROM public.employee_permissions ep
  JOIN public.permissions p ON p.id = ep.permission_id AND p.is_active = true
  WHERE ep.employee_id = v_employee.id;
  RETURN json_build_object('success', true, 'role', v_employee.role::text,
    'employee_id', v_employee.id, 'permissions', v_codes);
END $$;
REVOKE ALL ON FUNCTION public.get_my_company_permissions(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_company_permissions(uuid) TO authenticated;

-- 4) Policies/grants de company_partners: remove desconhecidas
--    (divergentes) e recria exatamente as da 2316 + 2323 --------------
GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_partners TO authenticated;
GRANT ALL ON public.company_partners TO service_role;
ALTER TABLE public.company_partners ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT policyname FROM pg_policies
           WHERE schemaname='public' AND tablename='company_partners' LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.company_partners', r.policyname);
  END LOOP;
END $$;
CREATE POLICY "partners_finance_select" ON public.company_partners
  FOR SELECT TO authenticated
  USING (public.user_has_company_permission(company_id,'finance.view')
      OR public.user_has_company_permission(company_id,'finance.manage'));
CREATE POLICY "partners_finance_manage" ON public.company_partners
  FOR ALL TO authenticated
  USING (public.user_has_company_permission(company_id,'finance.manage'))
  WITH CHECK (public.user_has_company_permission(company_id,'finance.manage'));
CREATE POLICY "partners_self_select" ON public.company_partners
  FOR SELECT TO authenticated
  USING (user_id = auth.uid()
      OR (email IS NOT NULL
          AND lower(email) = lower(COALESCE(auth.jwt() ->> 'email',''))));

-- 5) Objetos divergentes nomeados no relatorio da 2327 (inexistentes
--    no repo): remove se existirem ------------------------------------
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT t.tgname, c.relname FROM pg_trigger t
           JOIN pg_class c ON c.oid=t.tgrelid
           JOIN pg_namespace n ON n.oid=c.relnamespace
           WHERE n.nspname='public' AND t.tgname='trg_block_salary_reserve' LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', r.tgname, r.relname);
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p
           JOIN pg_namespace n ON n.oid=p.pronamespace
           WHERE n.nspname='public' AND p.proname='zailom_owner_permissions_check' LOOP
    BEGIN
      EXECUTE format('DROP FUNCTION IF EXISTS %s', r.sig);
    EXCEPTION WHEN dependent_objects_still_exist THEN
      RAISE NOTICE 'zailom_owner_permissions_check mantida: ainda tem dependentes (%)', r.sig;
    END;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
