-- =====================================================================
-- 2274: ESTRUTURA ORGANIZACIONAL — excluir setor com trava
-- (pedido do Luis em 15/12/2026, completando a 2273, que fez o mesmo
-- para grupo e cargo). Deploy manual via Supabase SQL editor (NÃO
-- aplicar pelo app). Não usar NULLS NOT DISTINCT nem security_invoker
-- (o SQL Editor rejeita ambos com erro 42601).
--
-- TRAVA: setor com grupo dentro (company_groups.sector_id) NÃO
-- exclui — recusa com motivo em português, valendo também via API,
-- não só na tela. Isso importa porque company_groups.sector_id é
-- ON DELETE CASCADE: sem esta trava, excluir o setor apagaria os
-- grupos (e, em cascata, cargos e funções) sem aviso.
--
-- REGRA DE HORA EXTRA: company_overtime_rules.sector_id também é
-- ON DELETE CASCADE. A regra é só configuração (permite ou não,
-- dinheiro/banco, adicional %): nenhum histórico aponta para ela
-- (o resumo de ponto copia o modo de pagamento) e não existe tela
-- para apagar uma regra. Travar a exclusão por causa dela deixaria
-- o setor inexcluível sem remédio. Por isso, setor sem grupo exclui
-- junto com a sua regra de hora extra, de forma explícita aqui
-- (DELETE antes do setor) e avisada na tela de confirmação — nada
-- fica órfão e nada some em silêncio.
--
-- Colaborador não referencia setor diretamente (só org_group_id,
-- org_position_id e org_function_id), então setor sem grupo não tem
-- colaborador vinculado.
-- =====================================================================

CREATE OR REPLACE FUNCTION public.org_delete_sector(
  _company_id uuid, _sector_id uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_name text;
  v_groups integer;
BEGIN
  IF NOT public.user_can_admin_company_org(auth.uid(), _company_id) THEN
    RAISE EXCEPTION 'Somente o proprietário ou administrador pode excluir setores.';
  END IF;

  SELECT name INTO v_name
  FROM public.company_sectors
  WHERE id = _sector_id AND company_id = _company_id
  FOR UPDATE;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'Setor não encontrado nesta empresa.';
  END IF;

  SELECT count(*) INTO v_groups
  FROM public.company_groups
  WHERE sector_id = _sector_id AND company_id = _company_id;
  IF v_groups > 0 THEN
    RAISE EXCEPTION 'O setor "%" ainda tem % grupo(s) dentro. Mova ou exclua os grupos antes de excluir o setor.',
      v_name, v_groups;
  END IF;

  -- Regra de hora extra do setor: configuração sem histórico e sem
  -- tela de exclusão própria; apaga junto, explicitamente.
  DELETE FROM public.company_overtime_rules
  WHERE sector_id = _sector_id AND company_id = _company_id;

  DELETE FROM public.company_sectors
  WHERE id = _sector_id AND company_id = _company_id;
  RETURN true;
END $$;

GRANT EXECUTE ON FUNCTION public.org_delete_sector(uuid,uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
