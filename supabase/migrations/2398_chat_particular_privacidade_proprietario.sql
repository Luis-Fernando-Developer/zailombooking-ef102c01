-- 2398: Bate-papo particular privado de verdade + proprietário nos contatos.
--
-- Problemas corrigidos:
--  1) A policy de SELECT criada na 2012 liberava TODAS as mensagens da
--     empresa para quem tinha chat.view, inclusive conversas particulares
--     entre outras duas pessoas. Particular agora só lê quem é remetente
--     ou destinatário (geral continua para quem tem chat.view/proprietário).
--  2) O proprietário identificado por companies.owner_email pode não ter
--     linha em employees; ele sumia dos contatos do funcionário e a
--     conversa particular proprietário <-> funcionário ficava sem volta.
--     chat_company_members() devolve os membros do bate-papo já incluindo
--     o proprietário, sem expor e-mail.
--  3) Anexo de conversa particular também só é legível pelos participantes.
--
-- Permissões continuam individuais: chat.view lê, chat.send envia,
-- proprietário sempre pode. Destinatário particular precisa ter chat.view
-- (ou ser o proprietário) para a mensagem ser aceita.
--
-- REAPLICÁVEL / schema vivo: a tabela de mensagens é public.chat_messages
-- (channel_type general/direct + sender_user_id/recipient_user_id).
-- NÃO existe tabela de conversas separada neste banco: não criar,
-- não renomear e não referenciar outro nome de tabela. Tudo abaixo é
-- idempotente (IF NOT EXISTS / DROP POLICY IF EXISTS / CREATE OR REPLACE)
-- para rodar de novo após uma tentativa parcial sem erro.

-- 0) Garantir a tabela viva e as colunas que as policies/funções usam,
--    mesmo se alguma migration antiga (2010/2011) não tiver rodado inteira.
CREATE TABLE IF NOT EXISTS public.chat_messages (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  channel_type      TEXT NOT NULL DEFAULT 'general'
                      CHECK (channel_type IN ('general','direct')),
  sender_user_id    UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  recipient_user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  content           TEXT,
  attachment_url    TEXT,
  attachment_type   TEXT,
  attachment_name   TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS company_id        UUID,
  ADD COLUMN IF NOT EXISTS channel_type      TEXT DEFAULT 'general',
  ADD COLUMN IF NOT EXISTS sender_user_id    UUID,
  ADD COLUMN IF NOT EXISTS recipient_user_id UUID,
  ADD COLUMN IF NOT EXISTS content           TEXT,
  ADD COLUMN IF NOT EXISTS attachment_url    TEXT,
  ADD COLUMN IF NOT EXISTS attachment_type   TEXT,
  ADD COLUMN IF NOT EXISTS attachment_name   TEXT,
  ADD COLUMN IF NOT EXISTS created_at        TIMESTAMPTZ DEFAULT now();

-- Colunas de employees lidas por chat_company_members().
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS avatar_url         TEXT,
  ADD COLUMN IF NOT EXISTS internal_job_title TEXT,
  ADD COLUMN IF NOT EXISTS is_active          BOOLEAN DEFAULT true;

GRANT SELECT, INSERT ON public.chat_messages TO authenticated;
GRANT ALL ON public.chat_messages TO service_role;

-- Bucket de anexos (privado), caso ainda não exista no vivo.
INSERT INTO storage.buckets (id, name, public)
VALUES ('chat-attachments', 'chat-attachments', false)
ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION public.user_can_chat(_user_id UUID, _company_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    EXISTS (
      SELECT 1
      FROM public.companies c
      JOIN auth.users u ON lower(trim(u.email)) = lower(trim(c.owner_email))
      WHERE c.id = _company_id
        AND u.id = _user_id
    )
    OR EXISTS (
      SELECT 1
      FROM public.employees e
      WHERE e.company_id = _company_id
        AND e.user_id = _user_id
        AND e.role = 'owner'
        AND COALESCE(e.is_active, true)
    )
    OR EXISTS (
      SELECT 1
      FROM public.employees e
      JOIN public.employee_permissions ep ON ep.employee_id = e.id
      JOIN public.permissions p ON p.id = ep.permission_id
      WHERE e.company_id = _company_id
        AND e.user_id = _user_id
        AND COALESCE(e.is_active, true)
        AND p.code = 'chat.view'
        AND p.is_active = true
    );
$$;

CREATE OR REPLACE FUNCTION public.user_can_send_chat(_user_id UUID, _company_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    EXISTS (
      SELECT 1
      FROM public.companies c
      JOIN auth.users u ON lower(trim(u.email)) = lower(trim(c.owner_email))
      WHERE c.id = _company_id
        AND u.id = _user_id
    )
    OR EXISTS (
      SELECT 1
      FROM public.employees e
      WHERE e.company_id = _company_id
        AND e.user_id = _user_id
        AND e.role = 'owner'
        AND COALESCE(e.is_active, true)
    )
    OR EXISTS (
      SELECT 1
      FROM public.employees e
      JOIN public.employee_permissions ep ON ep.employee_id = e.id
      JOIN public.permissions p ON p.id = ep.permission_id
      WHERE e.company_id = _company_id
        AND e.user_id = _user_id
        AND COALESCE(e.is_active, true)
        AND p.code = 'chat.send'
        AND p.is_active = true
    );
$$;

GRANT EXECUTE ON FUNCTION public.user_can_chat(UUID, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.user_can_send_chat(UUID, UUID) TO authenticated;

-- Membros do bate-papo: colaboradores com chat.view + proprietário
-- (mesmo sem linha em employees). Só quem pode usar o chat lista.
-- DROP antes: CREATE OR REPLACE falha se uma versão anterior da função
-- tiver tipo de retorno diferente no banco vivo.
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
           NULLIF(trim(COALESCE(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name', '')), '') AS meta_name
    FROM public.companies c
    JOIN auth.users u ON lower(trim(u.email)) = lower(trim(c.owner_email))
    WHERE c.id = _company_id
  ),
  members AS (
    SELECT e.user_id,
           COALESCE(NULLIF(trim(e.name), ''), 'Sem nome') AS name,
           e.role::text AS role,
           e.avatar_url,
           e.internal_job_title AS job_title,
           (e.role = 'owner' OR e.user_id IN (SELECT user_id FROM owner_user)) AS is_owner
    FROM public.employees e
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
           NULL::text AS avatar_url,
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

ALTER TABLE public.chat_messages ENABLE ROW LEVEL SECURITY;

-- Derrubar TODAS as policies atuais de chat_messages (não só as de nome
-- conhecido): policy permissiva legada soma com OR e anularia a
-- privacidade do particular, e policy legada quebrada travaria a leitura.
DO $$
DECLARE pol RECORD;
BEGIN
  FOR pol IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'chat_messages'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.chat_messages', pol.policyname);
  END LOOP;
END $$;

CREATE POLICY "chat_messages_select"
ON public.chat_messages
FOR SELECT
TO authenticated
USING (
  (
    channel_type = 'general'
    AND public.user_can_chat(auth.uid(), company_id)
  )
  OR (
    channel_type = 'direct'
    AND (sender_user_id = auth.uid() OR recipient_user_id = auth.uid())
    AND (
      public.user_can_chat(auth.uid(), company_id)
      -- Mensagem de sistema para o cliente (sem remetente) continua
      -- legível pelo próprio destinatário.
      OR sender_user_id IS NULL
    )
  )
);

DROP POLICY IF EXISTS "chat_messages_insert" ON public.chat_messages;
CREATE POLICY "chat_messages_insert"
ON public.chat_messages
FOR INSERT
TO authenticated
WITH CHECK (
  sender_user_id = auth.uid()
  AND public.user_can_send_chat(auth.uid(), company_id)
  AND (
    (channel_type = 'general' AND recipient_user_id IS NULL)
    OR (
      channel_type = 'direct'
      AND recipient_user_id IS NOT NULL
      AND recipient_user_id <> auth.uid()
      AND public.user_can_chat(recipient_user_id, company_id)
    )
  )
);

-- Anexos: geral para quem tem chat.view; particular só participantes
-- (quem enviou sempre lê o próprio arquivo).
DROP POLICY IF EXISTS "chat_attach_select" ON storage.objects;
CREATE POLICY "chat_attach_select" ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'chat-attachments'
    AND (
      split_part(name, '/', 2) = auth.uid()::text
      OR EXISTS (
        SELECT 1
        FROM public.chat_messages m
        WHERE m.attachment_url = name
          AND public.user_can_chat(auth.uid(), m.company_id)
          AND (
            m.channel_type = 'general'
            OR m.sender_user_id = auth.uid()
            OR m.recipient_user_id = auth.uid()
          )
      )
    )
  );

DROP POLICY IF EXISTS "chat_attach_insert" ON storage.objects;
CREATE POLICY "chat_attach_insert" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'chat-attachments'
    AND public.user_can_send_chat(auth.uid(), (split_part(name, '/', 1))::uuid)
    AND split_part(name, '/', 2) = auth.uid()::text
  );

NOTIFY pgrst, 'reload schema';
