-- ============================================================================
-- 2318 - Brindes/fidelidade: restauracao completa e idempotente do modulo
-- ============================================================================
-- Substitui a 2317, que falhou no vivo com 42P01 citando uma tabela de
-- vinculo usuario-empresa inexistente; nada ficou aplicado. Auditoria do
-- arquivo inteiro: nenhuma policy referencia tabela de vinculo -- todas
-- usam os helpers user_has_company_permission / user_is_company_client,
-- cujo vinculo real do sistema e public.employees (+ companies.owner_email
-- para o dono), conforme a migration 2201. Para garantir que a versao
-- viva dos helpers e essa (sem referencia a objeto inexistente), esta
-- migration reinstala os dois helpers exatamente como nas migrations
-- 2201/2166 antes das policies, e faz pre-checagem dos objetos reais
-- referenciados. Nenhum nome de tabela inexistente aparece neste arquivo.
-- Restaura, na ordem de dependencia, reproduzindo 2171/2172/2174/2175/
-- 2176/2178 sem inventar schema novo:
--   1. client_rewards + reward_value/validity_days (2172)
--   2. client_reward_services (2171) -- unico objeto faltando no vivo
--   3. client_reward_achievements (2172) + trava da 2176
--   4. refresh_reward_expirations, award (2174), gatilho em bookings,
--      redeem (2175)
--   5. bookings.payment_method aceita 'reward' (2178)
-- Tudo idempotente: rodar de novo nao quebra nem duplica.

-- ----------------------------------------------------------------------------
-- 0. Pre-checagem: so objetos reais do vivo
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(name, ', ') INTO v_missing
  FROM unnest(ARRAY[
    'public.companies', 'public.services', 'public.clients',
    'public.bookings', 'public.company_notifications',
    'public.employees', 'public.permissions',
    'public.employee_permissions'
  ]) AS name
  WHERE to_regclass(name) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '2318 abortada, objetos reais ausentes no vivo: %', v_missing;
  END IF;
END $$;

-- Helpers de permissao reinstalados na versao do repo (2201/2166):
-- vinculo real = employees + companies.owner_email; cliente = clients.
CREATE OR REPLACE FUNCTION public.user_has_company_permission(
  _company_id uuid, _permission_code text
)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_employee_id uuid;
  v_role text;
BEGIN
  IF v_user_id IS NULL OR _company_id IS NULL OR _permission_code IS NULL THEN RETURN false; END IF;

  IF EXISTS (
    SELECT 1 FROM public.companies c
    JOIN auth.users u ON lower(u.email)=lower(c.owner_email)
    WHERE c.id=_company_id AND u.id=v_user_id
  ) THEN
    RETURN EXISTS (
      SELECT 1 FROM public.permissions p
      WHERE p.code=_permission_code AND p.is_active=true
    );
  END IF;

  SELECT e.id,e.role INTO v_employee_id,v_role
  FROM public.employees e
  WHERE e.user_id=v_user_id AND e.company_id=_company_id AND e.is_active=true
  ORDER BY CASE WHEN e.role='owner' THEN 0 ELSE 1 END
  LIMIT 1;

  IF v_employee_id IS NULL THEN RETURN false; END IF;

  IF v_role::text IN ('owner','admin') THEN
    RETURN EXISTS (
      SELECT 1 FROM public.permissions p
      WHERE p.code=_permission_code AND p.is_active=true
    );
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM public.employee_permissions ep
    JOIN public.permissions p ON p.id=ep.permission_id
    WHERE ep.employee_id=v_employee_id
      AND p.code=_permission_code
      AND p.is_active=true
  );
END;
$$;

REVOKE ALL ON FUNCTION public.user_has_company_permission(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.user_has_company_permission(uuid,text) TO authenticated;

CREATE OR REPLACE FUNCTION public.user_is_company_client(
  _user_id uuid,
  _company_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.clients c
    WHERE c.user_id = _user_id
      AND c.company_id = _company_id
  );
$$;

REVOKE ALL ON FUNCTION public.user_is_company_client(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.user_is_company_client(uuid, uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 1. client_rewards
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.client_rewards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text,
  reward_service_id uuid REFERENCES public.services(id) ON DELETE SET NULL,
  required_procedures integer NOT NULL DEFAULT 1,
  count_specific_service boolean NOT NULL DEFAULT false,
  specific_service_id uuid REFERENCES public.services(id) ON DELETE SET NULL,
  requires_payment_confirmed boolean NOT NULL DEFAULT false,
  requires_completed_booking boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  reward_value numeric(12,2) NOT NULL DEFAULT 0,
  validity_days integer NOT NULL DEFAULT 30,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.client_rewards
  ADD COLUMN IF NOT EXISTS name text,
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS reward_service_id uuid REFERENCES public.services(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS required_procedures integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS count_specific_service boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS specific_service_id uuid REFERENCES public.services(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS requires_payment_confirmed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS requires_completed_booking boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS reward_value numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS validity_days integer NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_rewards_validity_days_check') THEN
    ALTER TABLE public.client_rewards
      ADD CONSTRAINT client_rewards_validity_days_check
      CHECK (validity_days > 0 AND validity_days <= 3650);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_rewards_reward_value_check') THEN
    ALTER TABLE public.client_rewards
      ADD CONSTRAINT client_rewards_reward_value_check
      CHECK (reward_value >= 0);
  END IF;
END $$;

ALTER TABLE public.client_rewards ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS client_rewards_select ON public.client_rewards;
CREATE POLICY client_rewards_select
ON public.client_rewards FOR SELECT TO authenticated
USING (public.user_has_company_permission(company_id, 'services.view'));

DROP POLICY IF EXISTS client_rewards_insert ON public.client_rewards;
CREATE POLICY client_rewards_insert
ON public.client_rewards FOR INSERT TO authenticated
WITH CHECK (public.user_has_company_permission(company_id, 'services.edit'));

DROP POLICY IF EXISTS client_rewards_update ON public.client_rewards;
CREATE POLICY client_rewards_update
ON public.client_rewards FOR UPDATE TO authenticated
USING (public.user_has_company_permission(company_id, 'services.edit'))
WITH CHECK (public.user_has_company_permission(company_id, 'services.edit'));

DROP POLICY IF EXISTS client_rewards_delete ON public.client_rewards;
CREATE POLICY client_rewards_delete
ON public.client_rewards FOR DELETE TO authenticated
USING (public.user_has_company_permission(company_id, 'services.edit'));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.client_rewards TO authenticated;

-- ----------------------------------------------------------------------------
-- 2. client_reward_services (2171)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.client_reward_services (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reward_id uuid NOT NULL REFERENCES public.client_rewards(id) ON DELETE CASCADE,
  service_id uuid NOT NULL REFERENCES public.services(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (reward_id, service_id)
);

CREATE INDEX IF NOT EXISTS idx_client_reward_services_reward_id
  ON public.client_reward_services(reward_id);

CREATE INDEX IF NOT EXISTS idx_client_reward_services_service_id
  ON public.client_reward_services(service_id);

-- Migra o antigo serviço único para a nova relação.
INSERT INTO public.client_reward_services (reward_id, service_id)
SELECT cr.id, cr.reward_service_id
FROM public.client_rewards cr
WHERE cr.reward_service_id IS NOT NULL
ON CONFLICT (reward_id, service_id) DO NOTHING;

ALTER TABLE public.client_reward_services ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS client_reward_services_select ON public.client_reward_services;
CREATE POLICY client_reward_services_select
ON public.client_reward_services
FOR SELECT
TO authenticated
USING (
  EXISTS (
    SELECT 1
    FROM public.client_rewards cr
    WHERE cr.id = client_reward_services.reward_id
      AND public.user_has_company_permission(cr.company_id, 'services.view')
  )
);

DROP POLICY IF EXISTS client_reward_services_insert ON public.client_reward_services;
CREATE POLICY client_reward_services_insert
ON public.client_reward_services
FOR INSERT
TO authenticated
WITH CHECK (
  EXISTS (
    SELECT 1
    FROM public.client_rewards cr
    WHERE cr.id = client_reward_services.reward_id
      AND public.user_has_company_permission(cr.company_id, 'services.edit')
  )
);

DROP POLICY IF EXISTS client_reward_services_update ON public.client_reward_services;
CREATE POLICY client_reward_services_update
ON public.client_reward_services
FOR UPDATE
TO authenticated
USING (
  EXISTS (
    SELECT 1
    FROM public.client_rewards cr
    WHERE cr.id = client_reward_services.reward_id
      AND public.user_has_company_permission(cr.company_id, 'services.edit')
  )
)
WITH CHECK (
  EXISTS (
    SELECT 1
    FROM public.client_rewards cr
    WHERE cr.id = client_reward_services.reward_id
      AND public.user_has_company_permission(cr.company_id, 'services.edit')
  )
);

DROP POLICY IF EXISTS client_reward_services_delete ON public.client_reward_services;
CREATE POLICY client_reward_services_delete
ON public.client_reward_services
FOR DELETE
TO authenticated
USING (
  EXISTS (
    SELECT 1
    FROM public.client_rewards cr
    WHERE cr.id = client_reward_services.reward_id
      AND public.user_has_company_permission(cr.company_id, 'services.edit')
  )
);

GRANT SELECT, INSERT, UPDATE, DELETE
ON public.client_reward_services
TO authenticated;


-- ----------------------------------------------------------------------------
-- 3. client_reward_achievements (2172) + trava da 2176
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.client_reward_achievements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  reward_id UUID NOT NULL REFERENCES public.client_rewards(id) ON DELETE CASCADE,
  achievement_number INTEGER NOT NULL,
  earned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'available',
  redeemed_at TIMESTAMPTZ NULL,
  redeemed_booking_id UUID NULL REFERENCES public.bookings(id) ON DELETE SET NULL,
  qualifying_booking_id UUID NULL REFERENCES public.bookings(id) ON DELETE SET NULL,
  reward_name TEXT NOT NULL,
  reward_description TEXT NULL,
  reward_value NUMERIC(12,2) NOT NULL DEFAULT 0,
  reward_service_ids UUID[] NOT NULL DEFAULT '{}'::UUID[],
  required_procedures INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT client_reward_achievements_status_check
    CHECK (status IN ('available','redeemed','expired')),
  CONSTRAINT client_reward_achievements_number_check
    CHECK (achievement_number > 0),
  CONSTRAINT client_reward_achievements_value_check
    CHECK (reward_value >= 0),
  UNIQUE (client_id, reward_id, achievement_number)
);

CREATE INDEX IF NOT EXISTS idx_reward_achievements_client
  ON public.client_reward_achievements(client_id, status, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_reward_achievements_company
  ON public.client_reward_achievements(company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reward_achievements_expiration
  ON public.client_reward_achievements(status, expires_at);


ALTER TABLE public.client_reward_achievements ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS client_reward_achievements_select ON public.client_reward_achievements;
CREATE POLICY client_reward_achievements_select
ON public.client_reward_achievements
FOR SELECT TO authenticated
USING (
  public.user_is_company_client(auth.uid(), company_id)
  OR public.user_has_company_permission(company_id, 'services.view')
);

-- 2176: cliente nao altera conquista direto; resgate so pela RPC.
DROP POLICY IF EXISTS client_reward_achievements_update ON public.client_reward_achievements;
REVOKE UPDATE ON public.client_reward_achievements FROM authenticated;
GRANT SELECT ON public.client_reward_achievements TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. Funcoes: refresh (2172), award final (2174), gatilho, redeem final (2175)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.refresh_reward_expirations()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_count INTEGER;
BEGIN
  UPDATE public.client_reward_achievements
  SET status = 'expired'
  WHERE status = 'available'
    AND expires_at <= now();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;


CREATE OR REPLACE FUNCTION public.award_client_rewards_for_completed_booking(p_booking_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_reward RECORD;
  v_client_count INTEGER;
  v_existing INTEGER;
  v_to_award INTEGER;
  v_service_ids UUID[];
  v_next INTEGER;
  v_expiry TIMESTAMPTZ;
  v_inserted INTEGER := 0;
  v_user_id UUID;
  v_service_names TEXT;
  v_company_slug TEXT;
  v_achievement_id UUID;
BEGIN
  SELECT * INTO v_booking FROM public.bookings WHERE id = p_booking_id;
  IF NOT FOUND OR v_booking.booking_status::text <> 'completed' OR v_booking.client_id IS NULL THEN RETURN 0; END IF;

  SELECT user_id INTO v_user_id FROM public.clients WHERE id = v_booking.client_id AND company_id = v_booking.company_id;
  SELECT slug INTO v_company_slug FROM public.companies WHERE id = v_booking.company_id;

  FOR v_reward IN
    SELECT * FROM public.client_rewards
    WHERE company_id = v_booking.company_id AND is_active = true AND required_procedures > 0
  LOOP
    IF v_reward.count_specific_service THEN
      IF v_reward.specific_service_id IS NULL OR v_booking.service_id IS DISTINCT FROM v_reward.specific_service_id THEN CONTINUE; END IF;
      SELECT count(*) INTO v_client_count FROM public.bookings b
      WHERE b.client_id = v_booking.client_id AND b.company_id = v_booking.company_id
        AND b.booking_status::text = 'completed' AND b.service_id = v_reward.specific_service_id;
    ELSE
      SELECT count(*) INTO v_client_count FROM public.bookings b
      WHERE b.client_id = v_booking.client_id AND b.company_id = v_booking.company_id
        AND b.booking_status::text = 'completed';
    END IF;

    v_to_award := floor(v_client_count / v_reward.required_procedures)::INTEGER;

    SELECT count(*) INTO v_existing FROM public.client_reward_achievements a
    WHERE a.client_id = v_booking.client_id AND a.reward_id = v_reward.id;

    WHILE v_existing < v_to_award LOOP
      v_next := v_existing + 1;
      v_expiry := now() + make_interval(days => GREATEST(v_reward.validity_days, 1));

      SELECT COALESCE(array_agg(crs.service_id ORDER BY crs.created_at), '{}'::UUID[])
      INTO v_service_ids
      FROM public.client_reward_services crs WHERE crs.reward_id = v_reward.id;

      INSERT INTO public.client_reward_achievements (
        company_id, client_id, reward_id, achievement_number, earned_at, expires_at,
        status, qualifying_booking_id, reward_name, reward_description, reward_value,
        reward_service_ids, required_procedures
      )
      VALUES (
        v_booking.company_id, v_booking.client_id, v_reward.id, v_next, now(), v_expiry,
        'available', p_booking_id, v_reward.name, v_reward.description,
        COALESCE(v_reward.reward_value, 0), COALESCE(v_service_ids, '{}'::UUID[]),
        v_reward.required_procedures
      )
      ON CONFLICT (client_id, reward_id, achievement_number) DO NOTHING;

      IF FOUND THEN
        v_inserted := v_inserted + 1;

        IF v_user_id IS NOT NULL THEN
          SELECT id INTO v_achievement_id
          FROM public.client_reward_achievements
          WHERE client_id = v_booking.client_id AND reward_id = v_reward.id AND achievement_number = v_next;

          SELECT string_agg(s.name, ', ' ORDER BY s.name)
          INTO v_service_names
          FROM public.services s WHERE s.id = ANY(COALESCE(v_service_ids, '{}'::UUID[]));

          INSERT INTO public.company_notifications (
            company_id, target_user_id, type, title, message, link, metadata
          )
          VALUES (
            v_booking.company_id, v_user_id, 'reward_earned',
            '🎁 Você ganhou um brinde!',
            format(
              'Parabéns! Você atingiu %s procedimentos e ganhou "%s". %s%s',
              v_reward.required_procedures, v_reward.name,
              CASE WHEN COALESCE(v_service_names, '') <> '' THEN 'Você pode resgatar: ' || v_service_names || '. ' ELSE '' END,
              CASE WHEN COALESCE(v_reward.reward_value, 0) = 0 THEN 'Valor: grátis.'
                   ELSE format('Valor especial: R$ %s.', to_char(v_reward.reward_value, 'FM999999990D00')) END
            ),
            CASE WHEN COALESCE(v_company_slug, '') <> '' THEN '/' || v_company_slug || '/client/premios' ELSE '/client/premios' END,
            jsonb_build_object(
              'achievement_id', v_achievement_id, 'reward_id', v_reward.id,
              'expires_at', v_expiry, 'source', 'completed_booking'
            )
          );
        END IF;
      END IF;

      v_existing := v_existing + 1;
    END LOOP;
  END LOOP;

  RETURN v_inserted;
END;
$$;


CREATE OR REPLACE FUNCTION public.trg_award_client_rewards()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.booking_status::text = 'completed'
     AND COALESCE(OLD.booking_status::text, '') <> 'completed' THEN
    PERFORM public.award_client_rewards_for_completed_booking(NEW.id);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_award_client_rewards ON public.bookings;
CREATE TRIGGER trg_award_client_rewards
AFTER UPDATE OF booking_status ON public.bookings
FOR EACH ROW
EXECUTE FUNCTION public.trg_award_client_rewards();


CREATE OR REPLACE FUNCTION public.redeem_client_reward(
  p_achievement_id UUID,
  p_booking_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_achievement public.client_reward_achievements%ROWTYPE;
  v_booking public.bookings%ROWTYPE;
BEGIN
  SELECT * INTO v_achievement
  FROM public.client_reward_achievements
  WHERE id = p_achievement_id
    AND status = 'available'
    AND expires_at > now();

  IF NOT FOUND THEN RETURN false; END IF;

  SELECT * INTO v_booking
  FROM public.bookings
  WHERE id = p_booking_id;

  IF NOT FOUND THEN RETURN false; END IF;

  IF v_booking.client_id IS DISTINCT FROM v_achievement.client_id
     OR v_booking.company_id IS DISTINCT FROM v_achievement.company_id
     OR v_booking.service_id IS NULL
     OR NOT (v_booking.service_id = ANY(v_achievement.reward_service_ids))
     OR COALESCE(v_booking.price, 0) <> COALESCE(v_achievement.reward_value, 0)
     OR NOT EXISTS (
       SELECT 1 FROM public.clients c
       WHERE c.id = v_achievement.client_id
         AND c.user_id = auth.uid()
         AND c.company_id = v_achievement.company_id
     )
  THEN
    RETURN false;
  END IF;

  UPDATE public.client_reward_achievements
  SET status = 'redeemed',
      redeemed_at = now(),
      redeemed_booking_id = p_booking_id
  WHERE id = p_achievement_id
    AND status = 'available'
    AND expires_at > now();

  RETURN FOUND;
END;
$$;


REVOKE ALL ON FUNCTION public.redeem_client_reward(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_client_reward(UUID, UUID) TO authenticated;

REVOKE ALL ON FUNCTION public.award_client_rewards_for_completed_booking(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.award_client_rewards_for_completed_booking(UUID) TO service_role;

REVOKE ALL ON FUNCTION public.refresh_reward_expirations() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.refresh_reward_expirations() TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 5. bookings.payment_method aceita 'reward' (2178), sem quebrar dado vivo
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.bookings
    WHERE payment_method IS NOT NULL
      AND payment_method NOT IN ('online', 'local', 'pending', 'reward')
  ) THEN
    ALTER TABLE public.bookings
      DROP CONSTRAINT IF EXISTS bookings_payment_method_chk;
    ALTER TABLE public.bookings
      ADD CONSTRAINT bookings_payment_method_chk
      CHECK (payment_method IN ('online', 'local', 'pending', 'reward'));
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
