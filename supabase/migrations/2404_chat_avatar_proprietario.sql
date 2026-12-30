-- 2404: Avatar/nome reais no bate-papo, inclusive do proprietário.
--
-- Problema: proprietário sem linha em employees entrava nos membros do
-- bate-papo com avatar_url NULL (a foto do cadastro nunca era lida), e
-- colaborador sem foto em employees também ficava sem foto mesmo tendo
-- foto no cadastro. A tela, na própria mensagem, caía para os metadados
-- do login e derivava a inicial do e-mail (um "A" aleatório para quem
-- não tem "A" no nome).
--
-- Correção: chat_company_members() passa a devolver, para todo membro,
-- nome e foto com esta precedência:
--   1) employees.name / employees.avatar_url (onde "Meu Perfil" salva);
--   2) nome/foto do cadastro (auth.users.raw_user_meta_data:
--      full_name/name e avatar_url/picture);
--   3) 'Proprietário' para o dono sem nome em nenhum lugar.
-- E-mail nunca vira nome de exibição nem inicial.
--
-- Idempotente/reaplicável: só recria a função da 2398 com o mesmo
-- retorno; policies e permissões do chat não mudam.

DROP FUNCTION IF EXISTS public.chat_company_members(UUID);
CREATE FUNCTION public.chat_company_members(_company_id UUID)
RETURNS TABLE (
  user_id UUID,
  name TEXT,
  role TEXT,
  avatar_url TEXT,
  job_title TEXT,
  is_self BOOLEAN,
  is_owner BOOLEAN
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH owner_user AS (
    SELECT u.id AS user_id,
           NULLIF(trim(COALESCE(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name', '')), '') AS meta_name,
           NULLIF(trim(COALESCE(u.raw_user_meta_data->>'avatar_url', u.raw_user_meta_data->>'picture', '')), '') AS meta_avatar
    FROM public.companies c
    JOIN auth.users u ON lower(trim(u.email)) = lower(trim(c.owner_email))
    WHERE c.id = _company_id
  ),
  members AS (
    SELECT e.user_id,
           COALESCE(
             NULLIF(trim(e.name), ''),
             NULLIF(trim(COALESCE(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name', '')), ''),
             'Sem nome'
           ) AS name,
           e.role::text AS role,
           COALESCE(
             NULLIF(trim(e.avatar_url), ''),
             NULLIF(trim(COALESCE(u.raw_user_meta_data->>'avatar_url', u.raw_user_meta_data->>'picture', '')), '')
           ) AS avatar_url,
           e.internal_job_title AS job_title,
           (e.role = 'owner' OR e.user_id IN (SELECT user_id FROM owner_user)) AS is_owner
    FROM public.employees e
    LEFT JOIN auth.users u ON u.id = e.user_id
    WHERE e.company_id = _company_id
      AND e.user_id IS NOT NULL
      AND COALESCE(e.is_active, true)
      AND (
        e.role = 'owner'
        OR e.user_id IN (SELECT user_id FROM owner_user)
        OR EXISTS (
          SELECT 1
          FROM public.employee_permissions ep
          JOIN public.permissions p ON p.id = ep.permission_id
          WHERE ep.employee_id = e.id
            AND p.code = 'chat.view'
            AND p.is_active = true
        )
      )
    UNION ALL
    SELECT o.user_id,
           COALESCE(o.meta_name, 'Proprietário') AS name,
           'owner' AS role,
           o.meta_avatar AS avatar_url,
           NULL::text AS job_title,
           true AS is_owner
    FROM owner_user o
    WHERE NOT EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.company_id = _company_id AND e.user_id = o.user_id
    )
  )
  SELECT m.user_id, m.name, m.role, m.avatar_url, m.job_title,
         (m.user_id = auth.uid()) AS is_self, m.is_owner
  FROM members m
  WHERE public.user_can_chat(auth.uid(), _company_id)
  ORDER BY m.is_owner DESC, m.name;
$$;

GRANT EXECUTE ON FUNCTION public.chat_company_members(UUID) TO authenticated;

NOTIFY pgrst, 'reload schema';
