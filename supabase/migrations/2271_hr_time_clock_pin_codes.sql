-- =====================================================================
-- 2271: PONTO — colaborador define o próprio PIN com código de
-- credencial de uso único (evolução aprovada pelo Luis em 14/12/2026,
-- sobre o MVP da migration 2270). Deploy manual via Supabase SQL
-- editor (NÃO aplicar pelo app). Não usar NULLS NOT DISTINCT nem
-- security_invoker em views (o SQL Editor rejeita ambos, erro 42601).
--
-- COMO FUNCIONA
--   - O gestor NÃO define mais o PIN do colaborador (a RPC
--     hr_time_clock_set_pin da 2270 é removida aqui). Em vez disso, o
--     gestor gera um CÓDIGO DE CREDENCIAL de uso único no painel
--     (RH → Ponto → Aparelhos e PINs) e entrega ao colaborador.
--   - O código aparece uma única vez (igual ao token do aparelho),
--     fica guardado só como hash sha256, vale por 7 dias e gerar um
--     novo invalida o anterior ainda não usado. Serve para o primeiro
--     PIN e para redefinir quando o colaborador esquecer.
--   - No tablet ativado, o colaborador toca no nome, digita o código
--     recebido e o novo PIN (duas vezes). A Edge Function
--     time-clock-kiosk valida token do aparelho + colaborador e chama
--     hr_time_clock_redeem_pin_code (só service_role), que confere o
--     código, marca como usado e salva o PIN com hash bcrypt (mesma
--     tabela hr_time_clock_pins da 2270), zerando a trava de PIN.
--   - Tentativas de código erradas são limitadas: 5 erros travam o
--     código por 15 minutos. Código inexistente, expirado, já usado
--     ou errado retornam o MESMO erro genérico ('invalid_code'), sem
--     vazar se o código existe ou não.
--   - O painel enxerga o estado do código (aguardando uso / usado /
--     expirado) pela RPC hr_time_clock_pin_status, sem nunca expor o
--     hash nem o código.
--
-- O QUE ESTA MIGRATION NÃO FAZ
--   - Não altera registros, ajustes, resumo diário nem fechamento
--     (2270). PINs já cadastrados pelo gestor continuam valendo; o
--     colaborador pode redefini-los com um código quando quiser.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Códigos de credencial para o colaborador definir o próprio PIN
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.hr_time_clock_pin_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  invalidated_at TIMESTAMPTZ,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_time_clock_pin_codes_employee
  ON public.hr_time_clock_pin_codes(employee_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_time_clock_pin_codes_company
  ON public.hr_time_clock_pin_codes(company_id);

-- ---------------------------------------------------------------------
-- 2) Gestor gera o código (mostrado uma única vez; novo invalida o
--    anterior ainda não usado). Código legível de 8 caracteres em dois
--    blocos (ex.: ABCD-EFGH), sem caracteres ambíguos (0/O, 1/I/L).
--    O hash é do código normalizado (maiúsculas, sem hífen).
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hr_time_clock_generate_pin_code(p_employee_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company_id UUID;
  v_employee_type TEXT;
  v_alphabet CONSTANT TEXT := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  v_bytes BYTEA := extensions.gen_random_bytes(8);
  v_raw TEXT := '';
  v_code TEXT;
  v_expires_at TIMESTAMPTZ := now() + interval '7 days';
  i INTEGER;
BEGIN
  SELECT company_id, employee_type INTO v_company_id, v_employee_type
  FROM public.employees WHERE id = p_employee_id;
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'Colaborador não encontrado.';
  END IF;
  IF NOT public.hr_time_clock_can_manage(v_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para gerar código de PIN.';
  END IF;
  IF v_employee_type <> 'fixo' THEN
    RAISE EXCEPTION 'Só colaborador fixo bate ponto e define PIN.';
  END IF;

  FOR i IN 0..7 LOOP
    v_raw := v_raw || substr(v_alphabet, (get_byte(v_bytes, i) % length(v_alphabet)) + 1, 1);
  END LOOP;
  v_code := substr(v_raw, 1, 4) || '-' || substr(v_raw, 5, 4);

  -- Gerar um novo invalida o anterior ainda não usado.
  UPDATE public.hr_time_clock_pin_codes
  SET invalidated_at = now()
  WHERE employee_id = p_employee_id
    AND used_at IS NULL
    AND invalidated_at IS NULL;

  INSERT INTO public.hr_time_clock_pin_codes (
    company_id, employee_id, code_hash, expires_at, created_by
  ) VALUES (
    v_company_id, p_employee_id,
    encode(extensions.digest(v_raw, 'sha256'), 'hex'),
    v_expires_at, auth.uid()
  );

  RETURN jsonb_build_object(
    'employee_id', p_employee_id,
    'code', v_code,
    'expires_at', v_expires_at
  );
END;
$$;

-- ---------------------------------------------------------------------
-- 3) Colaborador resgata o código e define o próprio PIN.
--    Chamada SOMENTE pela Edge Function (service_role), que já validou
--    o token do aparelho e que o colaborador é daquela empresa.
--    Erro genérico 'invalid_code' para código inexistente, expirado,
--    já usado/invalidado ou errado — sem vazar qual foi o caso.
--    5 tentativas erradas travam o código por 15 minutos.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hr_time_clock_redeem_pin_code(
  p_employee_id UUID,
  p_code TEXT,
  p_new_pin TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company_id UUID;
  v_employee_type TEXT;
  v_normalized TEXT := upper(regexp_replace(COALESCE(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  v_row public.hr_time_clock_pin_codes%ROWTYPE;
BEGIN
  -- PIN fora do formato não consome tentativa nem o código.
  IF p_new_pin IS NULL OR p_new_pin !~ '^[0-9]{4,8}$' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_new_pin');
  END IF;

  SELECT company_id, employee_type INTO v_company_id, v_employee_type
  FROM public.employees WHERE id = p_employee_id;
  IF v_company_id IS NULL OR v_employee_type <> 'fixo' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_code');
  END IF;

  -- Código ativo mais recente do colaborador (serializa resgates).
  SELECT * INTO v_row
  FROM public.hr_time_clock_pin_codes
  WHERE employee_id = p_employee_id
    AND used_at IS NULL
    AND invalidated_at IS NULL
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE;
  IF NOT FOUND OR v_row.expires_at <= now() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_code');
  END IF;
  IF v_row.locked_until IS NOT NULL AND v_row.locked_until > now() THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'code_locked', 'locked_until', v_row.locked_until
    );
  END IF;

  IF encode(extensions.digest(v_normalized, 'sha256'), 'hex') <> v_row.code_hash THEN
    UPDATE public.hr_time_clock_pin_codes
    SET failed_attempts = failed_attempts + 1,
        locked_until = CASE WHEN failed_attempts + 1 >= 5
                            THEN now() + interval '15 minutes' END
    WHERE id = v_row.id
    RETURNING failed_attempts, locked_until
      INTO v_row.failed_attempts, v_row.locked_until;
    RETURN jsonb_build_object(
      'ok', false,
      'error', CASE WHEN v_row.locked_until IS NOT NULL
                    THEN 'code_locked' ELSE 'invalid_code' END,
      'attempts_left', GREATEST(0, 5 - v_row.failed_attempts),
      'locked_until', v_row.locked_until
    );
  END IF;

  -- Código válido: marca como usado e salva o PIN escolhido pelo
  -- colaborador (hash bcrypt, trava de PIN zerada).
  UPDATE public.hr_time_clock_pin_codes
  SET used_at = now()
  WHERE id = v_row.id;

  INSERT INTO public.hr_time_clock_pins (
    employee_id, company_id, pin_hash, failed_attempts, locked_until, updated_by, updated_at
  ) VALUES (
    p_employee_id, v_company_id,
    extensions.crypt(p_new_pin, extensions.gen_salt('bf')),
    0, NULL, NULL, now()
  )
  ON CONFLICT (employee_id) DO UPDATE SET
    pin_hash = EXCLUDED.pin_hash,
    failed_attempts = 0,
    locked_until = NULL,
    updated_by = NULL,
    updated_at = now();

  RETURN jsonb_build_object('ok', true, 'employee_id', p_employee_id, 'pin_set', true);
END;
$$;

-- ---------------------------------------------------------------------
-- 4) Estado dos PINs e dos códigos para o painel (nunca expõe hash
--    nem código). Substitui a versão da 2270, agora com o estado do
--    código mais recente de cada colaborador fixo.
-- ---------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.hr_time_clock_pin_status(UUID);
CREATE OR REPLACE FUNCTION public.hr_time_clock_pin_status(p_company_id UUID)
RETURNS TABLE (
  employee_id UUID,
  has_pin BOOLEAN,
  locked_until TIMESTAMPTZ,
  code_state TEXT,
  code_expires_at TIMESTAMPTZ,
  code_created_at TIMESTAMPTZ,
  code_used_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.hr_time_clock_can_view(p_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para ver o estado dos PINs.';
  END IF;
  RETURN QUERY
    SELECT
      e.id,
      p.employee_id IS NOT NULL,
      p.locked_until,
      CASE
        WHEN c.id IS NULL THEN NULL
        WHEN c.used_at IS NOT NULL THEN 'used'
        WHEN c.invalidated_at IS NOT NULL THEN 'invalidated'
        WHEN c.expires_at <= now() THEN 'expired'
        ELSE 'pending'
      END,
      c.expires_at,
      c.created_at,
      c.used_at
    FROM public.employees e
    LEFT JOIN public.hr_time_clock_pins p ON p.employee_id = e.id
    LEFT JOIN LATERAL (
      SELECT pc.id, pc.used_at, pc.invalidated_at, pc.expires_at, pc.created_at
      FROM public.hr_time_clock_pin_codes pc
      WHERE pc.employee_id = e.id
      ORDER BY pc.created_at DESC
      LIMIT 1
    ) c ON true
    WHERE e.company_id = p_company_id AND e.employee_type = 'fixo';
END;
$$;

-- ---------------------------------------------------------------------
-- 5) O gestor não define mais o PIN do colaborador: remove a RPC da
--    2270. Redefinir PIN agora é gerar um novo código de credencial.
-- ---------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.hr_time_clock_set_pin(UUID, TEXT);

-- ---------------------------------------------------------------------
-- 6) RLS e permissões: hash do código nunca sai do banco. Leitura do
--    estado só pela RPC acima; resgate só pela Edge Function.
-- ---------------------------------------------------------------------
ALTER TABLE public.hr_time_clock_pin_codes ENABLE ROW LEVEL SECURITY;

GRANT ALL ON public.hr_time_clock_pin_codes TO service_role;

REVOKE EXECUTE ON FUNCTION public.hr_time_clock_redeem_pin_code(UUID, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_redeem_pin_code(UUID, TEXT, TEXT)
  TO service_role;

NOTIFY pgrst, 'reload schema';
