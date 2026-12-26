-- 2354: permissões individuais por employee_id; nível/preset não concede acesso.
-- Proprietário total. Sócio/demais: somente employee_permissions selecionadas.
-- Tabelas de preset permanecem (histórico), desativadas e sem leitura do app.

-- Materializa o acesso efetivo de quem era admin (antes: catálogo inteiro)
-- antes de normalizar o papel, sem ampliar ninguém.
INSERT INTO public.employee_permissions(employee_id, permission_id)
SELECT e.id, p.id
FROM public.employees e
CROSS JOIN public.permissions p
WHERE e.role::text = 'admin' AND p.is_active = true
ON CONFLICT DO NOTHING;

-- Papel deixa de ser nível: só owner (total) ou employee (permissões individuais).
-- Cargo/função/salário seguem na estrutura organizacional, sem conceder acesso.
UPDATE public.employees
SET role = 'employee'::public.employee_role
WHERE role::text <> 'owner';

CREATE OR REPLACE FUNCTION public.normalize_employee_access_role()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.role::text <> 'owner' THEN
    NEW.role := 'employee'::public.employee_role;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_normalize_employee_access_role ON public.employees;
CREATE TRIGGER trg_normalize_employee_access_role
BEFORE INSERT OR UPDATE OF role ON public.employees
FOR EACH ROW EXECUTE FUNCTION public.normalize_employee_access_role();

UPDATE public.permission_presets SET is_active = false WHERE is_active;
REVOKE SELECT ON public.permission_presets, public.permission_preset_items FROM authenticated, anon;

-- Owner total; demais somente permissão individual vinculada ao employee_id.
CREATE OR REPLACE FUNCTION public.user_has_company_permission(
  _company_id uuid, _permission_code text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_user_id uuid := auth.uid(); v_email text; v_employee_id uuid;
BEGIN
  IF v_user_id IS NULL OR _company_id IS NULL OR _permission_code IS NULL THEN RETURN false; END IF;
  SELECT lower(trim(email)) INTO v_email FROM auth.users WHERE id = v_user_id;
  IF EXISTS (SELECT 1 FROM public.employees e
             WHERE e.company_id=_company_id AND e.is_active=true AND e.role::text='owner'
               AND (e.user_id=v_user_id OR (v_email IS NOT NULL AND v_email<>''
                    AND lower(trim(COALESCE(e.email,'')))=v_email)))
     OR EXISTS (SELECT 1 FROM public.companies c WHERE c.id=_company_id
                  AND v_email IS NOT NULL AND v_email<>''
                  AND lower(trim(COALESCE(c.owner_email,'')))=v_email)
     OR EXISTS (SELECT 1 FROM public.company_partners p
                WHERE p.company_id=_company_id AND p.active IS NOT FALSE
                  AND COALESCE(p.partner_kind,'partner')='owner'
                  AND (p.user_id=v_user_id OR (v_email IS NOT NULL AND v_email<>''
                       AND lower(trim(COALESCE(p.email,'')))=v_email)))
  THEN RETURN true; END IF;
  SELECT e.id INTO v_employee_id FROM public.employees e
  WHERE e.user_id=v_user_id AND e.company_id=_company_id AND e.is_active=true LIMIT 1;
  IF v_employee_id IS NULL THEN RETURN false; END IF;
  RETURN EXISTS (SELECT 1 FROM public.employee_permissions ep
                 JOIN public.permissions p ON p.id=ep.permission_id
                 WHERE ep.employee_id=v_employee_id AND p.code=_permission_code AND p.is_active=true);
END $$;
REVOKE ALL ON FUNCTION public.user_has_company_permission(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.user_has_company_permission(uuid,text) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_my_company_permissions(p_company_id uuid)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_user_id uuid := auth.uid(); v_email text; v_employee record;
        v_is_owner boolean := false; v_codes text[] := ARRAY[]::text[];
BEGIN
  IF v_user_id IS NULL THEN RETURN json_build_object('success',false,'error','Sessao necessaria.'); END IF;
  SELECT lower(trim(email)) INTO v_email FROM auth.users WHERE id=v_user_id;
  SELECT id, role, is_active INTO v_employee FROM public.employees
  WHERE company_id=p_company_id AND user_id=v_user_id
  ORDER BY CASE WHEN role::text='owner' THEN 0 ELSE 1 END LIMIT 1;
  SELECT EXISTS (SELECT 1 FROM public.companies WHERE id=p_company_id
                   AND v_email IS NOT NULL AND v_email<>''
                   AND lower(trim(COALESCE(owner_email,'')))=v_email)
      OR EXISTS (SELECT 1 FROM public.employees e WHERE e.company_id=p_company_id
                   AND e.is_active=true AND e.role::text='owner'
                   AND v_email IS NOT NULL AND v_email<>''
                   AND lower(trim(COALESCE(e.email,'')))=v_email)
      OR EXISTS (SELECT 1 FROM public.company_partners p WHERE p.company_id=p_company_id
                   AND p.active IS NOT FALSE AND COALESCE(p.partner_kind,'partner')='owner'
                   AND (p.user_id=v_user_id OR (v_email IS NOT NULL AND v_email<>''
                        AND lower(trim(COALESCE(p.email,'')))=v_email)))
  INTO v_is_owner;
  IF v_employee.id IS NULL AND NOT v_is_owner THEN
    RETURN json_build_object('success',false,'error','Usuario nao vinculado a esta empresa.');
  END IF;
  IF v_employee.id IS NOT NULL AND v_employee.is_active IS NOT TRUE AND NOT v_is_owner THEN
    RETURN json_build_object('success',false,'error','Vinculo de colaborador inativo.');
  END IF;
  IF v_is_owner OR v_employee.role::text='owner' THEN
    SELECT COALESCE(array_agg(code),ARRAY[]::text[]) INTO v_codes
    FROM public.permissions WHERE is_active=true;
    RETURN json_build_object('success',true,'role','owner',
      'employee_id',v_employee.id,'permissions',v_codes);
  END IF;
  SELECT COALESCE(array_agg(DISTINCT p.code),ARRAY[]::text[]) INTO v_codes
  FROM public.employee_permissions ep
  JOIN public.permissions p ON p.id=ep.permission_id AND p.is_active=true
  WHERE ep.employee_id=v_employee.id;
  RETURN json_build_object('success',true,'role','employee',
    'employee_id',v_employee.id,'permissions',v_codes);
END $$;
REVOKE ALL ON FUNCTION public.get_my_company_permissions(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_company_permissions(uuid) TO authenticated;

-- Atribuir: owner ou quem tem employees.manage_permissions (individual).
CREATE OR REPLACE FUNCTION public.assign_employee_permissions_for_company(
  p_company_id uuid, p_employee_id uuid, p_permission_ids uuid[])
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN json_build_object('success',false,'error','Sessão necessária.'); END IF;
  IF NOT EXISTS (SELECT 1 FROM public.employees WHERE id=p_employee_id AND company_id=p_company_id) THEN
    RETURN json_build_object('success',false,'error','Colaborador não pertence a esta empresa.');
  END IF;
  IF NOT public.user_has_company_permission(p_company_id,'employees.manage_permissions') THEN
    RETURN json_build_object('success',false,'error','Sem permissão para gerenciar permissões.');
  END IF;
  DELETE FROM public.employee_permissions WHERE employee_id=p_employee_id;
  INSERT INTO public.employee_permissions(employee_id,permission_id)
  SELECT p_employee_id,p.id FROM public.permissions p
  WHERE p.id=ANY(COALESCE(p_permission_ids,ARRAY[]::uuid[])) AND p.is_active=true
  ON CONFLICT DO NOTHING;
  RETURN json_build_object('success',true);
EXCEPTION WHEN OTHERS THEN
  RETURN json_build_object('success',false,'error',SQLERRM);
END $$;
REVOKE ALL ON FUNCTION public.assign_employee_permissions_for_company(uuid,uuid,uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assign_employee_permissions_for_company(uuid,uuid,uuid[]) TO authenticated, service_role;

-- RLS employee_permissions sem nível: próprio, owner ou manage_permissions.
DROP POLICY IF EXISTS employee_permissions_select_own_company ON public.employee_permissions;
CREATE POLICY employee_permissions_select_own_company ON public.employee_permissions
FOR SELECT TO authenticated USING (
  EXISTS (SELECT 1 FROM public.employees e WHERE e.id=employee_permissions.employee_id
            AND (e.user_id=auth.uid()
                 OR public.user_has_company_permission(e.company_id,'employees.manage_permissions')))
);
DROP POLICY IF EXISTS employee_permissions_insert_company ON public.employee_permissions;
CREATE POLICY employee_permissions_insert_company ON public.employee_permissions
FOR INSERT TO authenticated WITH CHECK (
  EXISTS (SELECT 1 FROM public.employees e WHERE e.id=employee_permissions.employee_id
            AND public.user_has_company_permission(e.company_id,'employees.manage_permissions'))
);
DROP POLICY IF EXISTS employee_permissions_update_company ON public.employee_permissions;
CREATE POLICY employee_permissions_update_company ON public.employee_permissions
FOR UPDATE TO authenticated
USING (EXISTS (SELECT 1 FROM public.employees e WHERE e.id=employee_permissions.employee_id
                 AND public.user_has_company_permission(e.company_id,'employees.manage_permissions')))
WITH CHECK (EXISTS (SELECT 1 FROM public.employees e WHERE e.id=employee_permissions.employee_id
                 AND public.user_has_company_permission(e.company_id,'employees.manage_permissions')));
DROP POLICY IF EXISTS employee_permissions_delete_company ON public.employee_permissions;
CREATE POLICY employee_permissions_delete_company ON public.employee_permissions
FOR DELETE TO authenticated USING (
  EXISTS (SELECT 1 FROM public.employees e WHERE e.id=employee_permissions.employee_id
            AND public.user_has_company_permission(e.company_id,'employees.manage_permissions'))
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.employee_permissions TO authenticated;

NOTIFY pgrst, 'reload schema';
