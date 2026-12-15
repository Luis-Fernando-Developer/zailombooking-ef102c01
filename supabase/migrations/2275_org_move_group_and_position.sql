-- =====================================================================
-- 2275: ESTRUTURA ORGANIZACIONAL — mover grupo e cargo
-- (complemento das 2273/2274, preparada em 15/12/2026 e ainda NÃO
-- publicada/aplicada: aguardando aprovação do Luis antes do redeploy).
-- Deploy manual via Supabase SQL editor (NÃO aplicar pelo app). Não
-- usar NULLS NOT DISTINCT nem security_invoker (o SQL Editor rejeita
-- ambos com erro 42601).
--
-- POR QUE: as travas de exclusão mandam "mova ou exclua" o grupo/cargo
-- de dentro antes de excluir o pai, mas a tela não tinha como mover:
-- só dava para excluir. Estas funções fecham esse caminho.
--
-- MOVER GRUPO para outro setor: cargos e colaboradores acompanham
-- (continuam no mesmo grupo). A partir daí valem a regra de hora
-- extra e o adicional salarial do setor de destino — a tela avisa na
-- confirmação.
--
-- MOVER CARGO para outro grupo: as funções (4º nível) acompanham,
-- porque pertencem ao cargo. Os colaboradores vinculados ao cargo
-- também acompanham (org_group_id passa a ser o grupo de destino),
-- senão ficariam com cargo de um grupo e vínculo em outro, e o grupo
-- antigo continuaria travado para exclusão. Cada colaborador movido
-- ganha linha em employee_org_history, igual ao org_move_employee.
-- =====================================================================

CREATE OR REPLACE FUNCTION public.org_move_group(
  _company_id uuid, _group_id uuid, _target_sector_id uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_name text;
  v_current_sector uuid;
BEGIN
  IF NOT public.user_can_admin_company_org(auth.uid(), _company_id) THEN
    RAISE EXCEPTION 'Somente o proprietário ou administrador pode mover grupos.';
  END IF;

  SELECT name, sector_id INTO v_name, v_current_sector
  FROM public.company_groups
  WHERE id = _group_id AND company_id = _company_id
  FOR UPDATE;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'Grupo não encontrado nesta empresa.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.company_sectors
    WHERE id = _target_sector_id AND company_id = _company_id
  ) THEN
    RAISE EXCEPTION 'Setor de destino inválido para esta empresa.';
  END IF;

  IF v_current_sector = _target_sector_id THEN
    RAISE EXCEPTION 'O grupo "%" já está neste setor.', v_name;
  END IF;

  UPDATE public.company_groups
  SET sector_id = _target_sector_id, updated_at = now()
  WHERE id = _group_id AND company_id = _company_id;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION public.org_move_group_position(
  _company_id uuid, _position_id uuid, _target_group_id uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_name text;
  v_current_group uuid;
BEGIN
  IF NOT public.user_can_admin_company_org(auth.uid(), _company_id) THEN
    RAISE EXCEPTION 'Somente o proprietário ou administrador pode mover cargos.';
  END IF;

  SELECT name, group_id INTO v_name, v_current_group
  FROM public.company_group_positions
  WHERE id = _position_id AND company_id = _company_id
  FOR UPDATE;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'Cargo não encontrado nesta empresa.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.company_groups
    WHERE id = _target_group_id AND company_id = _company_id
  ) THEN
    RAISE EXCEPTION 'Grupo de destino inválido para esta empresa.';
  END IF;

  IF v_current_group = _target_group_id THEN
    RAISE EXCEPTION 'O cargo "%" já está neste grupo.', v_name;
  END IF;

  -- Histórico de cada colaborador que acompanha o cargo.
  INSERT INTO public.employee_org_history(
    company_id, employee_id, from_group_id, to_group_id,
    from_position_id, to_position_id, changed_by, reason
  )
  SELECT _company_id, e.id, e.org_group_id, _target_group_id,
         e.org_position_id, e.org_position_id, auth.uid(),
         'Cargo movido para outro grupo pela estrutura organizacional'
  FROM public.employees e
  WHERE e.company_id = _company_id
    AND e.org_position_id = _position_id
    AND e.org_group_id IS DISTINCT FROM _target_group_id;

  UPDATE public.employees
  SET org_group_id = _target_group_id
  WHERE company_id = _company_id
    AND org_position_id = _position_id;

  UPDATE public.company_group_positions
  SET group_id = _target_group_id
  WHERE id = _position_id AND company_id = _company_id;
  RETURN true;
END $$;

GRANT EXECUTE ON FUNCTION public.org_move_group(uuid,uuid,uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.org_move_group_position(uuid,uuid,uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
