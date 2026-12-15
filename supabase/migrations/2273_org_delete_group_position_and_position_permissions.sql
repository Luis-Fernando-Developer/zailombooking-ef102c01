-- =====================================================================
-- 2273: ESTRUTURA ORGANIZACIONAL — excluir grupo/cargo com trava e
-- fim das permissões de cargo (pedido do Luis em 15/12/2026).
-- Deploy manual via Supabase SQL editor (NÃO aplicar pelo app).
-- Não usar NULLS NOT DISTINCT nem security_invoker (o SQL Editor
-- rejeita ambos com erro 42601).
--
-- O QUE MUDA
--   1) org_delete_group: exclui grupo SOMENTE se ele não tiver cargo
--      (company_group_positions) nem colaborador vinculado
--      (employees.org_group_id). Com cargo dentro, recusa com motivo
--      em português — vale também via API, não só na tela.
--   2) org_delete_group_position: exclui cargo SOMENTE se ele não
--      tiver função do 4º nível (company_group_position_functions,
--      2269) nem colaborador vinculado (employees.org_position_id).
--   3) Permissões de cargo acabam: as permissões do colaborador são
--      as de /admin/colaboradores → permissões (employee_permissions),
--      fonte única. Esta migration APAGA as linhas existentes de
--      company_group_position_permissions (nenhuma fica ativa
--      escondida) e org_set_position_permission passa a recusar.
--   4) user_can_manage_org_group deixa de ler permissões de cargo e
--      passa a aceitar as permissões de colaborador equivalentes,
--      mantendo o escopo do grupo (a pessoa precisa pertencer ao
--      grupo) e dono/admin com acesso total:
--        org.manage_group_members -> hr.manage_employees
--                                    ou employees.edit
--        schedules.manage_group   -> hr.manage_attendance
--      Quem só tinha permissão pelo cargo e não tem a equivalente em
--      Colaboradores → Permissões perde a delegação de líder até o
--      gestor conceder a permissão do colaborador.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Excluir grupo (trava: sem cargo e sem colaborador vinculado)
-- ---------------------------------------------------------------------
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

  DELETE FROM public.company_groups
  WHERE id = _group_id AND company_id = _company_id;
  RETURN true;
END $$;

-- ---------------------------------------------------------------------
-- 2) Excluir cargo (trava: sem função do 4º nível e sem colaborador)
-- ---------------------------------------------------------------------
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

  DELETE FROM public.company_group_positions
  WHERE id = _position_id AND company_id = _company_id;
  RETURN true;
END $$;

GRANT EXECUTE ON FUNCTION public.org_delete_group(uuid,uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.org_delete_group_position(uuid,uuid) TO authenticated;

-- ---------------------------------------------------------------------
-- 3) Fim das permissões de cargo: apaga as existentes e recusa novas.
--    A tabela fica (histórico de schema), mas vazia e sem uso.
-- ---------------------------------------------------------------------
DELETE FROM public.company_group_position_permissions;

CREATE OR REPLACE FUNCTION public.org_set_position_permission(
  _company_id uuid, _position_id uuid, _permission_code text, _enabled boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION 'Permissões de cargo foram desativadas. Configure as permissões do colaborador em Colaboradores, na aba Permissões.';
END $$;

-- ---------------------------------------------------------------------
-- 4) Quem pode operar no grupo: dono/admin, ou colaborador do próprio
--    grupo com a permissão equivalente em employee_permissions.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.user_can_manage_org_group(
  _user_id uuid, _group_id uuid, _permission text DEFAULT 'org.manage_group_members'
)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_company uuid;
  v_codes text[];
BEGIN
  SELECT company_id INTO v_company FROM public.company_groups WHERE id = _group_id;
  IF v_company IS NULL OR NOT public.user_belongs_to_company(_user_id, v_company) THEN
    RETURN false;
  END IF;

  IF public.user_can_admin_company_org(_user_id, v_company) THEN
    RETURN true;
  END IF;

  v_codes := CASE _permission
    WHEN 'org.manage_group_members' THEN ARRAY['hr.manage_employees', 'employees.edit']
    WHEN 'schedules.manage_group' THEN ARRAY['hr.manage_attendance']
    ELSE ARRAY[]::text[]
  END;
  IF array_length(v_codes, 1) IS NULL THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM public.employees e
    JOIN public.employee_permissions ep ON ep.employee_id = e.id
    JOIN public.permissions p ON p.id = ep.permission_id
    WHERE e.company_id = v_company
      AND e.user_id = _user_id
      AND e.is_active = true
      AND e.org_group_id = _group_id
      AND p.code = ANY (v_codes)
      AND p.is_active = true
  );
END;
$$;

NOTIFY pgrst, 'reload schema';
