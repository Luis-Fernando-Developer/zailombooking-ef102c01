-- =====================================================================
-- 2340: PONTO SEGURO — foto de admissão, identidade e prova de vida
-- Pedido do Luis em 24/12/2026: o quiosque não pode listar todos os
-- colaboradores, a selfie quadrada não prova quem bateu e PIN
-- compartilhado não pode deixar um bater pelo outro.
--
-- Desenho:
--   - Foto de admissão em bucket PRIVADO (crachá + referência do
--     reconhecimento). Não é a foto pública de perfil (avatar_url).
--   - Descritor facial (128 números, calculado no aparelho com
--     biblioteca aberta, sem IA paga) e hash do CPF ficam em tabela
--     que o navegador NÃO lê: só a Edge Function (service_role)
--     compara. Dado biométrico é sensível (LGPD): consentimento
--     registrado, finalidade só o ponto, exclusão ao desligar é
--     apagar a linha (RPC de remoção para o gestor).
--   - Desafio de movimentos sorteado pelo servidor, validade curta,
--     uso único: foto impressa/tela de celular não cumpre a sequência.
--   - Tentativas (busca, PIN, rosto) auditadas e limitadas por
--     aparelho: força bruta de nome/CPF/PIN trava.
--   - Registro sem foto de admissão (quem já trabalhava) não trava:
--     entra como pendente de revisão do gestor até cadastrar a foto.
--     Divergência clara de rosto recusa e não registra.
-- =====================================================================

BEGIN;

-- Pré-checagem: objetos reais do ponto (2270). Nome em português de
-- tabela aqui significa transferência corrompida: parar e retransmitir.
DO $$
BEGIN
  IF to_regclass('public.employees') IS NULL
     OR to_regclass('public.hr_time_clock_punches') IS NULL
     OR to_regclass('public.hr_time_clock_devices') IS NULL THEN
    RAISE EXCEPTION '2340: tabelas do ponto ausentes (employees/hr_time_clock_punches/hr_time_clock_devices)';
  END IF;
END $$;

-- 1) Foto de admissão no colaborador (caminho no bucket privado).
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS admission_photo_path TEXT,
  ADD COLUMN IF NOT EXISTS admission_photo_at TIMESTAMPTZ;

-- 2) Identidade do ponto: descritor + CPF (hash) + consentimento.
CREATE TABLE IF NOT EXISTS public.hr_time_clock_identity (
  employee_id UUID PRIMARY KEY REFERENCES public.employees(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  face_descriptor JSONB,
  cpf_hash TEXT,
  cpf_last4 TEXT CHECK (cpf_last4 IS NULL OR cpf_last4 ~ '^[0-9]{4}$'),
  consent_at TIMESTAMPTZ,
  enrolled_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  enrolled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_time_clock_identity_company
  ON public.hr_time_clock_identity(company_id);
CREATE INDEX IF NOT EXISTS idx_time_clock_identity_cpf
  ON public.hr_time_clock_identity(company_id, cpf_hash)
  WHERE cpf_hash IS NOT NULL;

ALTER TABLE public.hr_time_clock_identity ENABLE ROW LEVEL SECURITY;
-- Nenhuma policy para authenticated/anon: o navegador não lê nem
-- grava direto. Cadastro/remoção só pelas RPCs abaixo (gestor) e
-- leitura do descritor só pela Edge Function (service_role).
REVOKE ALL ON public.hr_time_clock_identity FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.hr_time_clock_identity TO service_role;

-- 3) Desafio de prova de vida: sorteado no servidor, uso único.
CREATE TABLE IF NOT EXISTS public.hr_time_clock_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  device_id UUID NOT NULL REFERENCES public.hr_time_clock_devices(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  steps JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_time_clock_challenges_employee
  ON public.hr_time_clock_challenges(employee_id, created_at DESC);
ALTER TABLE public.hr_time_clock_challenges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.hr_time_clock_challenges FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.hr_time_clock_challenges TO service_role;

-- 4) Tentativas auditadas (busca/PIN/rosto) para trava e revisão.
CREATE TABLE IF NOT EXISTS public.hr_time_clock_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  device_id UUID REFERENCES public.hr_time_clock_devices(id) ON DELETE SET NULL,
  employee_id UUID REFERENCES public.employees(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('search', 'pin', 'face', 'punch')),
  success BOOLEAN NOT NULL DEFAULT false,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_time_clock_attempts_device
  ON public.hr_time_clock_attempts(device_id, kind, created_at DESC);
ALTER TABLE public.hr_time_clock_attempts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS time_clock_attempts_select ON public.hr_time_clock_attempts;
CREATE POLICY time_clock_attempts_select ON public.hr_time_clock_attempts
  FOR SELECT TO authenticated
  USING (public.hr_time_clock_can_manage(company_id));
REVOKE INSERT, UPDATE, DELETE ON public.hr_time_clock_attempts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.hr_time_clock_attempts TO service_role;

-- 5) Resultado da identidade em cada registro.
ALTER TABLE public.hr_time_clock_punches
  ADD COLUMN IF NOT EXISTS identity_status TEXT NOT NULL DEFAULT 'legacy'
    CHECK (identity_status IN ('verified', 'pending_review', 'legacy')),
  ADD COLUMN IF NOT EXISTS identity_distance NUMERIC,
  ADD COLUMN IF NOT EXISTS liveness JSONB,
  ADD COLUMN IF NOT EXISTS identity_reviewed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS identity_reviewed_at TIMESTAMPTZ;

-- 6) Bucket privado das fotos de admissão.
-- Caminho: <company_id>/<employee_id>/<uuid>.jpg
INSERT INTO storage.buckets (id, name, public)
VALUES ('employee-admission-photos', 'employee-admission-photos', false)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS admission_photos_select ON storage.objects;
CREATE POLICY admission_photos_select ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'employee-admission-photos'
    AND public.hr_time_clock_can_manage(split_part(name, '/', 1)::uuid)
  );
DROP POLICY IF EXISTS admission_photos_insert ON storage.objects;
CREATE POLICY admission_photos_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'employee-admission-photos'
    AND public.hr_time_clock_can_manage(split_part(name, '/', 1)::uuid)
  );
DROP POLICY IF EXISTS admission_photos_update ON storage.objects;
CREATE POLICY admission_photos_update ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'employee-admission-photos'
    AND public.hr_time_clock_can_manage(split_part(name, '/', 1)::uuid)
  )
  WITH CHECK (
    bucket_id = 'employee-admission-photos'
    AND public.hr_time_clock_can_manage(split_part(name, '/', 1)::uuid)
  );
DROP POLICY IF EXISTS admission_photos_delete ON storage.objects;
CREATE POLICY admission_photos_delete ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'employee-admission-photos'
    AND public.hr_time_clock_can_manage(split_part(name, '/', 1)::uuid)
  );

-- 7) Gestor cadastra/atualiza a identidade (foto já no bucket,
-- descritor calculado no navegador dele, consentimento confirmado).
CREATE OR REPLACE FUNCTION public.hr_time_clock_enroll_identity(
  p_employee_id UUID,
  p_photo_path TEXT,
  p_descriptor JSONB,
  p_cpf_hash TEXT DEFAULT NULL,
  p_cpf_last4 TEXT DEFAULT NULL,
  p_consent BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company_id UUID;
BEGIN
  SELECT company_id INTO v_company_id FROM public.employees WHERE id = p_employee_id;
  IF v_company_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'employee_not_found');
  END IF;
  IF NOT public.hr_time_clock_can_manage(v_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para cadastrar a foto de admissão.';
  END IF;
  IF p_photo_path IS NULL OR split_part(p_photo_path, '/', 1) <> v_company_id::text
     OR split_part(p_photo_path, '/', 2) <> p_employee_id::text THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_photo_path');
  END IF;
  IF p_descriptor IS NULL OR jsonb_typeof(p_descriptor) <> 'array'
     OR jsonb_array_length(p_descriptor) <> 128 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'face_not_detected');
  END IF;
  IF NOT COALESCE(p_consent, false) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'consent_required');
  END IF;

  INSERT INTO public.hr_time_clock_identity (
    employee_id, company_id, face_descriptor, cpf_hash, cpf_last4,
    consent_at, enrolled_by, enrolled_at, updated_at
  ) VALUES (
    p_employee_id, v_company_id, p_descriptor,
    NULLIF(p_cpf_hash, ''), NULLIF(p_cpf_last4, ''),
    now(), auth.uid(), now(), now()
  )
  ON CONFLICT (employee_id) DO UPDATE SET
    face_descriptor = EXCLUDED.face_descriptor,
    cpf_hash = COALESCE(EXCLUDED.cpf_hash, public.hr_time_clock_identity.cpf_hash),
    cpf_last4 = COALESCE(EXCLUDED.cpf_last4, public.hr_time_clock_identity.cpf_last4),
    consent_at = now(),
    enrolled_by = auth.uid(),
    updated_at = now();

  UPDATE public.employees
     SET admission_photo_path = p_photo_path,
         admission_photo_at = now()
   WHERE id = p_employee_id;

  RETURN jsonb_build_object('ok', true);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.hr_time_clock_enroll_identity(UUID, TEXT, JSONB, TEXT, TEXT, BOOLEAN)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_enroll_identity(UUID, TEXT, JSONB, TEXT, TEXT, BOOLEAN)
  TO authenticated, service_role;

-- 8) Estado da identidade para a tela do gestor (sem descritor).
CREATE OR REPLACE FUNCTION public.hr_time_clock_identity_status(p_employee_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company_id UUID;
  v_row public.hr_time_clock_identity%ROWTYPE;
  v_photo TEXT;
BEGIN
  SELECT company_id, admission_photo_path INTO v_company_id, v_photo
    FROM public.employees WHERE id = p_employee_id;
  IF v_company_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'employee_not_found');
  END IF;
  IF NOT public.hr_time_clock_can_manage(v_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para ver a identidade do ponto.';
  END IF;
  SELECT * INTO v_row FROM public.hr_time_clock_identity WHERE employee_id = p_employee_id;
  RETURN jsonb_build_object(
    'ok', true,
    'has_photo', v_photo IS NOT NULL,
    'photo_path', v_photo,
    'has_descriptor', v_row.face_descriptor IS NOT NULL,
    'cpf_last4', v_row.cpf_last4,
    'consent_at', v_row.consent_at,
    'enrolled_at', v_row.enrolled_at
  );
END;
$$;
REVOKE EXECUTE ON FUNCTION public.hr_time_clock_identity_status(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_identity_status(UUID) TO authenticated, service_role;

-- 9) Remoção da identidade (LGPD: desligamento/pedido do titular).
-- Apaga descritor e hash; a foto sai do bucket pela tela do gestor
-- (policy de delete acima) e o caminho é limpo aqui.
CREATE OR REPLACE FUNCTION public.hr_time_clock_remove_identity(p_employee_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company_id UUID;
  v_photo TEXT;
BEGIN
  SELECT company_id, admission_photo_path INTO v_company_id, v_photo
    FROM public.employees WHERE id = p_employee_id;
  IF v_company_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'employee_not_found');
  END IF;
  IF NOT public.hr_time_clock_can_manage(v_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para remover a identidade do ponto.';
  END IF;
  DELETE FROM public.hr_time_clock_identity WHERE employee_id = p_employee_id;
  UPDATE public.employees
     SET admission_photo_path = NULL, admission_photo_at = NULL
   WHERE id = p_employee_id;
  RETURN jsonb_build_object('ok', true, 'photo_path', v_photo);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.hr_time_clock_remove_identity(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_remove_identity(UUID) TO authenticated, service_role;

-- 10) Gestor confirma um registro pendente de revisão (comparou a
-- selfie com a foto de admissão). Não confirma o que já foi recusado:
-- recusa nem vira registro.
CREATE OR REPLACE FUNCTION public.hr_time_clock_review_identity(p_punch_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company_id UUID;
BEGIN
  SELECT company_id INTO v_company_id
    FROM public.hr_time_clock_punches WHERE id = p_punch_id;
  IF v_company_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'punch_not_found');
  END IF;
  IF NOT public.hr_time_clock_can_manage(v_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para revisar o ponto.';
  END IF;
  UPDATE public.hr_time_clock_punches
     SET identity_status = 'verified',
         identity_reviewed_by = auth.uid(),
         identity_reviewed_at = now()
   WHERE id = p_punch_id AND identity_status = 'pending_review';
  RETURN jsonb_build_object('ok', true);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.hr_time_clock_review_identity(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_review_identity(UUID) TO authenticated, service_role;

-- Prova interna: objetos criados e descritor fora do alcance do
-- navegador (authenticated sem SELECT na tabela de identidade).
DO $$
BEGIN
  IF to_regclass('public.hr_time_clock_identity') IS NULL
     OR to_regclass('public.hr_time_clock_challenges') IS NULL
     OR to_regclass('public.hr_time_clock_attempts') IS NULL THEN
    RAISE EXCEPTION '2340: tabelas de identidade não criadas';
  END IF;
  IF has_table_privilege('authenticated', 'public.hr_time_clock_identity', 'SELECT') THEN
    RAISE EXCEPTION '2340: authenticated não pode ler a tabela de identidade';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'employees'
      AND column_name = 'admission_photo_path'
  ) THEN
    RAISE EXCEPTION '2340: employees.admission_photo_path ausente';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'hr_time_clock_punches'
      AND column_name = 'identity_status'
  ) THEN
    RAISE EXCEPTION '2340: hr_time_clock_punches.identity_status ausente';
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
