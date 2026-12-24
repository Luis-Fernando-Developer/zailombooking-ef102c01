-- 2330 - Socios: reparo curto de grants/funcao/policies (24/12/2026).
-- Prova coletada no vivo: sessao do Luis e do proprietario
-- (auth user = employees.user_id do owner ativo, e-mail igual ao
-- companies.owner_email) e o payload vai para a empresa certa, mas o
-- insert em company_partners volta 42501. Logo o objeto vivo
-- (grant, funcao ou policy) diverge do repo: a 2328 aplicada por
-- transcricao nao ficou igual ao arquivo. Esta migration e curta e
-- idempotente, reinstala os tres objetos e FALHA se, simulando o
-- login de cada proprietario ativo, finance.manage nao for true.

GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_partners TO authenticated;
GRANT ALL ON public.company_partners TO service_role;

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
  SELECT e.id, e.role::text INTO v_employee_id, v_role
  FROM public.employees e
  WHERE e.user_id = v_user_id AND e.company_id = _company_id AND e.is_active = true
  ORDER BY CASE WHEN e.role::text = 'owner' THEN 0 ELSE 1 END LIMIT 1;
  IF v_employee_id IS NULL THEN RETURN false; END IF;
  IF v_role = 'admin' THEN
    RETURN EXISTS (SELECT 1 FROM public.permissions p
                   WHERE p.code = _permission_code AND p.is_active = true);
  END IF;
  RETURN EXISTS (SELECT 1 FROM public.employee_permissions ep
                 JOIN public.permissions p ON p.id = ep.permission_id
                 WHERE ep.employee_id = v_employee_id
                   AND p.code = _permission_code AND p.is_active = true);
END $$;
REVOKE ALL ON FUNCTION public.user_has_company_permission(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.user_has_company_permission(uuid,text) TO authenticated, service_role;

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

-- Prova dentro da propria migration: privilegios e simulacao do
-- login de cada proprietario ativo. Se algo divergir, aborta.
DO $$
DECLARE r record;
BEGIN
  IF NOT has_table_privilege('authenticated','public.company_partners','INSERT')
     OR NOT has_table_privilege('authenticated','public.company_partners','SELECT')
     OR NOT has_table_privilege('authenticated','public.company_partners','UPDATE')
     OR NOT has_function_privilege('authenticated',
          'public.user_has_company_permission(uuid,text)','EXECUTE') THEN
    RAISE EXCEPTION '2330: privilegio ausente para authenticated em company_partners/funcao';
  END IF;
  FOR r IN SELECT e.company_id, e.user_id FROM public.employees e
           WHERE e.role::text='owner' AND e.is_active=true AND e.user_id IS NOT NULL LOOP
    PERFORM set_config('request.jwt.claim.sub', r.user_id::text, true);
    PERFORM set_config('request.jwt.claims',
      json_build_object('sub', r.user_id::text, 'role','authenticated')::text, true);
    IF NOT public.user_has_company_permission(r.company_id,'finance.manage') THEN
      RAISE EXCEPTION '2330: proprietario % sem finance.manage na empresa %',
        r.user_id, r.company_id;
    END IF;
  END LOOP;
  PERFORM set_config('request.jwt.claim.sub','',true);
  PERFORM set_config('request.jwt.claims','',true);
END $$;

NOTIFY pgrst, 'reload schema';
