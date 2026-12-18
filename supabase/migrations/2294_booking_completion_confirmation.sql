-- 2294: comprovação do cliente + senha de atendimento.
-- Pedido de Luis (2026-12-17): a comissão do funcionário fixo só
-- pode nascer quando o procedimento realmente foi concluído, com
-- comprovação do cliente.
--
-- Fluxo:
--   1. Ao agendar, o cliente recebe a SENHA DE ATENDIMENTO (6
--      dígitos) na tela de sucesso, no e-mail e no WhatsApp quando
--      houver canal. No banco fica só o hash (por empresa, para a
--      equipe buscar pela senha sem vazar para outra empresa).
--      A mesma senha vale na chegada e na saída.
--   2. Na chegada, a equipe busca por senha, CPF ou nome, vê se
--      pagou online ou paga na hora e marca compareceu (check-in).
--      Sem senha/celular/internet, nome/CPF resolve igual.
--   3. Na saída, confirmar com a senha do cliente = presença +
--      saída comprovadas: conclui o agendamento e a comissão
--      nasce uma vez (ledger da 2293). Saída registrada pela
--      equipe sem a senha NÃO gera comissão na hora: fica
--      aguardando confirmação do cliente (link/área/senha),
--      do gestor com motivo, ou automática por prazo.
--   4. Funcionário marcar concluído sem o cliente aparecer não
--      gera comissão. Sem confirmação até o prazo configurável
--      da empresa (padrão 48h), confirma automaticamente SOMENTE
--      com sinal de presença (check-in registrado ou pagamento
--      confirmado). Sem presença, o prazo vence SEM comissão e o
--      caso fica sinalizado para o gestor, que pode marcar falta
--      do cliente (encerra sem comissão) ou confirmar
--      manualmente com motivo.
--   5. Cliente pode contestar dentro do prazo: comissão não
--      nasce e o caso fica bloqueado até o gestor decidir com
--      motivo registrado (nem a senha confirma por cima).
--   6. Cancelar/desconcluir reverte a comissão como na 2293.
-- Autônomo e repasse não mudam: a trava é só da comissão do fixo.
-- Agendamentos já concluídos antes desta migration são marcados
-- como confirmados 'legacy', para não reverter comissão existente.
-- Agendamentos futuros anteriores à migration não têm senha até
-- o cliente (área do cliente) ou a equipe gerar uma.

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

CREATE TABLE IF NOT EXISTS public.company_completion_confirmation_settings (
  company_id UUID PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
  auto_confirm_hours INT NOT NULL DEFAULT 48
    CHECK (auto_confirm_hours BETWEEN 1 AND 720),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID
);

CREATE TABLE IF NOT EXISTS public.booking_completion_confirmations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  booking_id UUID NOT NULL UNIQUE REFERENCES public.bookings(id) ON DELETE CASCADE,
  employee_id UUID REFERENCES public.employees(id) ON DELETE SET NULL,
  client_id UUID REFERENCES public.clients(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'awaiting'
    CHECK (status IN ('awaiting', 'confirmed', 'contested', 'rejected', 'cancelled', 'expired_no_presence', 'no_show')),
  token_hash TEXT,
  presence_signal TEXT CHECK (presence_signal IN ('check_in', 'payment')),
  presence_at TIMESTAMPTZ,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deadline_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '48 hours'),
  confirmed_at TIMESTAMPTZ,
  confirmed_by_type TEXT
    CHECK (confirmed_by_type IN ('client', 'auto', 'manager', 'legacy')),
  confirmed_channel TEXT
    CHECK (confirmed_channel IN ('attendance_code', 'link', 'client_area', 'auto_deadline', 'manager', 'legacy')),
  confirmed_by_user UUID,
  contested_at TIMESTAMPTZ,
  contested_by_user UUID,
  contest_reason TEXT,
  decided_at TIMESTAMPTZ,
  decided_by_user UUID,
  decision_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS attendance_code TEXT,
  ADD COLUMN IF NOT EXISTS checked_in_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS checked_in_by UUID,
  ADD COLUMN IF NOT EXISTS checked_in_via TEXT
    CHECK (checked_in_via IN ('attendance_code', 'manual')),
  ADD COLUMN IF NOT EXISTS checked_out_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS checked_out_by UUID,
  ADD COLUMN IF NOT EXISTS checked_out_via TEXT
    CHECK (checked_out_via IN ('attendance_code', 'manual'));

-- Senha de atendimento: só o hash fica no banco. O hash é por
-- empresa (sha256 de company_id:senha) para a equipe BUSCAR o
-- agendamento pela senha informada na chegada, sem que a senha
-- de uma empresa encontre agendamento de outra. O texto puro só
-- aparece na resposta da emissão (tela/e-mail/WhatsApp do cliente).
CREATE TABLE IF NOT EXISTS public.booking_attendance_codes (
  booking_id UUID PRIMARY KEY REFERENCES public.bookings(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  code_attempts INT NOT NULL DEFAULT 0,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_attendance_codes_company_hash
  ON public.booking_attendance_codes(company_id, code_hash);

-- Trava de força bruta da busca por senha: funcionário tentando
-- adivinhar a senha de um agendamento para liberar a própria
-- comissão esbarra no limite de buscas sem resultado por hora.
CREATE TABLE IF NOT EXISTS public.attendance_code_search_guard (
  user_id UUID PRIMARY KEY,
  window_start TIMESTAMPTZ NOT NULL DEFAULT now(),
  failures INT NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_completion_confirmations_company_status
  ON public.booking_completion_confirmations(company_id, status, deadline_at);
CREATE INDEX IF NOT EXISTS idx_completion_confirmations_employee
  ON public.booking_completion_confirmations(employee_id, status);

-- Prazo da empresa (padrão 48h quando não configurado).
CREATE OR REPLACE FUNCTION public.completion_auto_confirm_hours(p_company UUID)
RETURNS INT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(
    (SELECT auto_confirm_hours
       FROM public.company_completion_confirmation_settings
      WHERE company_id = p_company), 48);
$$;

-- Sinal de presença do cliente: check-in registrado ou pagamento
-- confirmado. Sem um dos dois, não há confirmação automática.
CREATE OR REPLACE FUNCTION public.completion_presence_signal(p_booking_id UUID)
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN b.checked_in_at IS NOT NULL OR b.checked_out_at IS NOT NULL THEN 'check_in'
    WHEN lower(coalesce(b.payment_status::text, '')) = 'confirmed' THEN 'payment'
    WHEN EXISTS (
      SELECT 1 FROM public.booking_payments bp
       WHERE bp.booking_id = b.id
         AND lower(coalesce(bp.status::text, '')) IN ('confirmed', 'paid')
    ) THEN 'payment'
    ELSE NULL
  END
  FROM public.bookings b WHERE b.id = p_booking_id;
$$;

-- Aplica/reverte a comissão de UM booking conforme o estado atual:
-- só gera com agendamento concluído E confirmação 'confirmed'.
-- É a lógica da 2293 com a trava da comprovação na frente.
CREATE OR REPLACE FUNCTION public.hr_apply_service_commission(p_booking_id UUID)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_employee public.employees%ROWTYPE;
  v_sector_id UUID;
  v_category_base NUMERIC;
  v_rule public.company_sector_commission_rules%ROWTYPE;
  v_amount NUMERIC;
  v_confirmed BOOLEAN;
BEGIN
  SELECT * INTO v_booking FROM public.bookings WHERE id = p_booking_id;
  IF NOT FOUND THEN RETURN; END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.booking_completion_confirmations c
     WHERE c.booking_id = p_booking_id AND c.status = 'confirmed'
  ) INTO v_confirmed;

  IF v_booking.employee_id IS NULL
     OR lower(coalesce(v_booking.booking_status::text, '')) <> 'completed'
     OR NOT v_confirmed THEN
    UPDATE public.hr_service_commissions
       SET status = 'reversed', updated_at = now()
     WHERE booking_id = p_booking_id AND status = 'active';
    RETURN;
  END IF;

  SELECT * INTO v_employee FROM public.employees WHERE id = v_booking.employee_id;
  IF NOT FOUND OR coalesce(v_employee.employee_type, '') <> 'fixo' THEN
    UPDATE public.hr_service_commissions
       SET status = 'reversed', updated_at = now()
     WHERE booking_id = p_booking_id AND status = 'active';
    RETURN;
  END IF;

  SELECT g.sector_id, g.base_salary INTO v_sector_id, v_category_base
    FROM public.company_groups g WHERE g.id = v_employee.org_group_id;
  IF v_sector_id IS NULL THEN RETURN; END IF;

  SELECT * INTO v_rule FROM public.company_sector_commission_rules
   WHERE company_id = v_booking.company_id AND sector_id = v_sector_id;
  IF NOT FOUND OR NOT v_rule.enabled OR v_rule.value <= 0 THEN
    UPDATE public.hr_service_commissions
       SET status = 'reversed', updated_at = now()
     WHERE booking_id = p_booking_id AND status = 'active';
    RETURN;
  END IF;

  v_amount := CASE v_rule.mode
    WHEN 'fixed' THEN round(v_rule.value, 2)
    WHEN 'pct_service' THEN round(coalesce(v_booking.price, 0) * v_rule.value / 100, 2)
    ELSE round(coalesce(v_category_base, 0) * v_rule.value / 100, 2)
  END;

  INSERT INTO public.hr_service_commissions
    (company_id, booking_id, employee_id, sector_id, service_date,
     service_price, mode, rule_value, amount, status)
  VALUES
    (v_booking.company_id, v_booking.id, v_booking.employee_id, v_sector_id,
     coalesce(v_booking.booking_date, CURRENT_DATE),
     coalesce(v_booking.price, 0), v_rule.mode, v_rule.value, v_amount, 'active')
  ON CONFLICT (booking_id) DO UPDATE
     SET employee_id = EXCLUDED.employee_id,
         sector_id = EXCLUDED.sector_id,
         service_date = EXCLUDED.service_date,
         service_price = EXCLUDED.service_price,
         mode = EXCLUDED.mode,
         rule_value = EXCLUDED.rule_value,
         amount = EXCLUDED.amount,
         status = 'active',
         updated_at = now();
END;
$$;

-- Trigger do booking: concluir abre a comprovação aguardando e NÃO
-- gera comissão; cancelar/desconcluir cancela a comprovação e
-- reverte a comissão. Substitui a função da 2293.
CREATE OR REPLACE FUNCTION public.hr_sync_service_commission()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_hours INT;
  v_old_status TEXT := CASE WHEN TG_OP = 'UPDATE'
    THEN lower(coalesce(OLD.booking_status::text, '')) ELSE '' END;
BEGIN
  IF lower(coalesce(NEW.booking_status::text, '')) = 'completed' THEN
    v_hours := public.completion_auto_confirm_hours(NEW.company_id);
    INSERT INTO public.booking_completion_confirmations
      (company_id, booking_id, employee_id, client_id, status,
       requested_at, deadline_at, presence_signal, presence_at)
    VALUES
      (NEW.company_id, NEW.id, NEW.employee_id, NEW.client_id, 'awaiting',
       now(), now() + make_interval(hours => v_hours),
       public.completion_presence_signal(NEW.id),
       CASE WHEN public.completion_presence_signal(NEW.id) IS NOT NULL
            THEN now() END)
    ON CONFLICT (booking_id) DO UPDATE
       SET employee_id = EXCLUDED.employee_id,
           client_id = EXCLUDED.client_id,
           status = CASE
             WHEN public.booking_completion_confirmations.status IN ('awaiting', 'contested', 'expired_no_presence')
               THEN public.booking_completion_confirmations.status
             WHEN public.booking_completion_confirmations.status = 'confirmed'
                  AND v_old_status = 'completed'
               THEN 'confirmed'
             ELSE 'awaiting'
           END,
           requested_at = CASE
             WHEN public.booking_completion_confirmations.status IN ('awaiting', 'contested', 'expired_no_presence')
               OR (public.booking_completion_confirmations.status = 'confirmed'
                   AND v_old_status = 'completed')
               THEN public.booking_completion_confirmations.requested_at
             ELSE now()
           END,
           deadline_at = CASE
             WHEN public.booking_completion_confirmations.status IN ('awaiting', 'contested', 'expired_no_presence')
               OR (public.booking_completion_confirmations.status = 'confirmed'
                   AND v_old_status = 'completed')
               THEN public.booking_completion_confirmations.deadline_at
             ELSE now() + make_interval(hours => v_hours)
           END,
           token_hash = CASE
             WHEN public.booking_completion_confirmations.status IN ('awaiting', 'contested', 'expired_no_presence')
               THEN public.booking_completion_confirmations.token_hash ELSE NULL END,
           confirmed_at = CASE
             WHEN public.booking_completion_confirmations.status = 'confirmed'
                  AND v_old_status = 'completed'
               THEN public.booking_completion_confirmations.confirmed_at ELSE NULL END,
           confirmed_by_type = CASE
             WHEN public.booking_completion_confirmations.status = 'confirmed'
                  AND v_old_status = 'completed'
               THEN public.booking_completion_confirmations.confirmed_by_type ELSE NULL END,
           confirmed_channel = CASE
             WHEN public.booking_completion_confirmations.status = 'confirmed'
                  AND v_old_status = 'completed'
               THEN public.booking_completion_confirmations.confirmed_channel ELSE NULL END,
           confirmed_by_user = CASE
             WHEN public.booking_completion_confirmations.status = 'confirmed'
                  AND v_old_status = 'completed'
               THEN public.booking_completion_confirmations.confirmed_by_user ELSE NULL END,
           contested_at = CASE
             WHEN public.booking_completion_confirmations.status = 'contested'
               THEN public.booking_completion_confirmations.contested_at ELSE NULL END,
           contested_by_user = CASE
             WHEN public.booking_completion_confirmations.status = 'contested'
               THEN public.booking_completion_confirmations.contested_by_user ELSE NULL END,
           contest_reason = CASE
             WHEN public.booking_completion_confirmations.status = 'contested'
               THEN public.booking_completion_confirmations.contest_reason ELSE NULL END,
           decided_at = CASE
             WHEN public.booking_completion_confirmations.status IN ('awaiting', 'contested', 'expired_no_presence')
                  OR (public.booking_completion_confirmations.status = 'confirmed'
                      AND v_old_status = 'completed')
               THEN public.booking_completion_confirmations.decided_at ELSE NULL END,
           decided_by_user = CASE
             WHEN public.booking_completion_confirmations.status IN ('awaiting', 'contested', 'expired_no_presence')
                  OR (public.booking_completion_confirmations.status = 'confirmed'
                      AND v_old_status = 'completed')
               THEN public.booking_completion_confirmations.decided_by_user ELSE NULL END,
           decision_reason = CASE
             WHEN public.booking_completion_confirmations.status IN ('awaiting', 'contested', 'expired_no_presence')
                  OR (public.booking_completion_confirmations.status = 'confirmed'
                      AND v_old_status = 'completed')
               THEN public.booking_completion_confirmations.decision_reason ELSE NULL END,
           presence_signal = coalesce(
             public.booking_completion_confirmations.presence_signal,
             public.completion_presence_signal(NEW.id)),
           presence_at = coalesce(
             public.booking_completion_confirmations.presence_at,
             CASE WHEN public.completion_presence_signal(NEW.id) IS NOT NULL
                  THEN now() END),
           updated_at = now();
  ELSE
    UPDATE public.booking_completion_confirmations
       SET status = 'cancelled', updated_at = now()
     WHERE booking_id = NEW.id AND status IN ('awaiting', 'contested', 'expired_no_presence');
  END IF;

  PERFORM public.hr_apply_service_commission(NEW.id);
  RETURN NEW;
END;
$$;

-- Backfill: concluídos anteriores a esta migration contam como
-- confirmados (legacy), para não reverter comissão já existente.
INSERT INTO public.booking_completion_confirmations
  (company_id, booking_id, employee_id, client_id, status,
   requested_at, deadline_at, confirmed_at, confirmed_by_type, confirmed_channel)
SELECT b.company_id, b.id, b.employee_id, b.client_id, 'confirmed',
       now(), now(), now(), 'legacy', 'legacy'
  FROM public.bookings b
 WHERE lower(coalesce(b.booking_status::text, '')) = 'completed'
ON CONFLICT (booking_id) DO NOTHING;

-- Quem pode agir como equipe/gestor neste agendamento.
CREATE OR REPLACE FUNCTION public.completion_can_manage(p_company UUID, p_employee UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(auth.uid() IS NOT NULL AND (
    public.user_has_company_permission(p_company, 'bookings.manage_all')
    OR public.user_has_company_permission(p_company, 'bookings.edit')
    OR public.hr_can_manage_payroll(p_company)
    OR (public.user_has_company_permission(p_company, 'bookings.manage_own')
        AND p_employee IS NOT NULL
        AND p_employee = public.current_employee_id(p_company))
    OR EXISTS (
      SELECT 1 FROM public.companies c
       WHERE c.id = p_company
         AND lower(coalesce(c.owner_email, '')) =
             lower(coalesce(auth.jwt() ->> 'email', ''))
         AND coalesce(c.owner_email, '') <> ''
    )
  ), false);
$$;

CREATE OR REPLACE FUNCTION public.completion_can_decide(p_company UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(auth.uid() IS NOT NULL AND (
    public.user_has_company_permission(p_company, 'bookings.manage_all')
    OR public.hr_can_manage_payroll(p_company)
    OR EXISTS (
      SELECT 1 FROM public.companies c
       WHERE c.id = p_company
         AND lower(coalesce(c.owner_email, '')) =
             lower(coalesce(auth.jwt() ->> 'email', ''))
         AND coalesce(c.owner_email, '') <> ''
    )
  ), false);
$$;

-- ------------------------------------------------------------------
-- Senha de atendimento (nasce no agendamento, vale chegada + saída)
-- ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.attendance_code_hash(p_company UUID, p_code TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE SECURITY DEFINER
SET search_path = public, extensions AS $$
  SELECT encode(extensions.digest(
    p_company::TEXT || ':' || regexp_replace(coalesce(p_code, ''), '\D', '', 'g'),
    'sha256'), 'hex');
$$;

-- Gera senha de 6 dígitos sem colidir com outro agendamento ativo
-- da mesma empresa (pendente/confirmado ou concluído aguardando
-- comprovação), para a busca pela senha achar um só.
CREATE OR REPLACE FUNCTION public.attendance_generate_code(p_company UUID)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_bytes BYTEA;
  v_num INT;
  v_code TEXT;
  v_try INT;
BEGIN
  FOR v_try IN 1..50 LOOP
    LOOP
      v_bytes := extensions.gen_random_bytes(3);
      v_num := get_byte(v_bytes, 0) * 65536 + get_byte(v_bytes, 1) * 256
               + get_byte(v_bytes, 2);
      EXIT WHEN v_num < 16000000; -- rejeição p/ distribuição uniforme
    END LOOP;
    v_code := lpad((v_num % 1000000)::TEXT, 6, '0');
    IF NOT EXISTS (
      SELECT 1
        FROM public.booking_attendance_codes a
        JOIN public.bookings b ON b.id = a.booking_id
       WHERE a.company_id = p_company
         AND a.code_hash = public.attendance_code_hash(p_company, v_code)
         AND (lower(coalesce(b.booking_status::text, '')) IN ('pending', 'confirmed')
              OR EXISTS (
                SELECT 1 FROM public.booking_completion_confirmations c
                 WHERE c.booking_id = b.id
                   AND c.status IN ('awaiting', 'contested', 'expired_no_presence')))
    ) THEN
      RETURN v_code;
    END IF;
  END LOOP;
  RAISE EXCEPTION 'Não foi possível gerar a senha de atendimento. Tente de novo.';
END;
$$;

-- Confere a senha informada. Retorna status em vez de RAISE de
-- propósito: exceção reverteria a transação e o contador de
-- tentativas nunca persistiria (furo da tentativa anterior).
-- Retornos: 'ok' | 'wrong_code' | 'code_locked' | 'no_code'.
CREATE OR REPLACE FUNCTION public.attendance_verify_code(p_booking_id UUID, p_code TEXT)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_row public.booking_attendance_codes%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.booking_attendance_codes
   WHERE booking_id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'no_code'; END IF;
  IF v_row.code_attempts >= 5 THEN RETURN 'code_locked'; END IF;
  IF public.attendance_code_hash(v_row.company_id, p_code) <> v_row.code_hash THEN
    UPDATE public.booking_attendance_codes
       SET code_attempts = code_attempts + 1, updated_at = now()
     WHERE booking_id = p_booking_id;
    RETURN 'wrong_code';
  END IF;
  UPDATE public.booking_attendance_codes
     SET code_attempts = 0, updated_at = now()
   WHERE booking_id = p_booking_id;
  RETURN 'ok';
END;
$$;

-- Emite a senha do agendamento. Chamado pela tela de sucesso do
-- cliente logo após criar o agendamento, pela área do cliente e
-- pela equipe. Sem p_regenerate, se já existe senha, NÃO devolve
-- o texto puro de novo (só o hash está no banco): already_issued
-- = true e code = NULL. Regenerar invalida a senha anterior
-- (e-mail/WhatsApp antigos param de valer) e destrava tentativas.
CREATE OR REPLACE FUNCTION public.booking_attendance_code_issue(
  p_booking_id UUID, p_regenerate BOOLEAN DEFAULT false)
RETURNS TABLE(code TEXT, already_issued BOOLEAN, issued_at TIMESTAMPTZ)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_existing public.booking_attendance_codes%ROWTYPE;
  v_code TEXT;
BEGIN
  SELECT * INTO v_booking FROM public.bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agendamento não encontrado.'; END IF;
  IF NOT (
    public.completion_can_manage(v_booking.company_id, v_booking.employee_id)
    OR EXISTS (
      SELECT 1 FROM public.clients cl
       WHERE cl.id = v_booking.client_id AND cl.user_id = auth.uid()
         AND cl.company_id = v_booking.company_id)
  ) THEN
    RAISE EXCEPTION 'Sem permissão para emitir a senha deste agendamento.';
  END IF;
  IF lower(coalesce(v_booking.booking_status::text, '')) IN ('cancelled', 'no_show') THEN
    RAISE EXCEPTION 'Agendamento cancelado não recebe senha de atendimento.';
  END IF;

  SELECT * INTO v_existing FROM public.booking_attendance_codes
   WHERE booking_id = p_booking_id;
  IF FOUND AND NOT coalesce(p_regenerate, false) THEN
    RETURN QUERY SELECT NULL::TEXT, true, v_existing.issued_at;
    RETURN;
  END IF;

  v_code := public.attendance_generate_code(v_booking.company_id);
  INSERT INTO public.booking_attendance_codes
    (booking_id, company_id, code_hash, code_attempts, issued_at, updated_at)
  VALUES
    (p_booking_id, v_booking.company_id,
     public.attendance_code_hash(v_booking.company_id, v_code), 0, now(), now())
  ON CONFLICT (booking_id) DO UPDATE
     SET code_hash = EXCLUDED.code_hash, code_attempts = 0,
         issued_at = now(), updated_at = now();
  -- Espelho em texto para o painel de chamadas (2295) mostrar a
  -- mesma senha que o cliente recebeu; a validação usa o hash.
  UPDATE public.bookings SET attendance_code = v_code WHERE id = p_booking_id;

  RETURN QUERY SELECT v_code, false, now();
END;
$$;

-- Uso interno das Edge Functions (service_role): resolve a senha
-- que vai no e-mail/WhatsApp sem confiar no texto vindo do
-- navegador. Se p_code veio da tela, só devolve se conferir com
-- o hash. Se não veio e ainda não há senha (ex.: agendamento
-- criado pela equipe), gera uma e devolve para a mensagem. Se já
-- existe e não veio texto, devolve NULL (a senha já foi entregue
-- por outro canal; a mensagem sai sem repetir).
CREATE OR REPLACE FUNCTION public.booking_attendance_code_issue_for_service(
  p_booking_id UUID, p_code TEXT DEFAULT NULL)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_existing public.booking_attendance_codes%ROWTYPE;
  v_code TEXT;
BEGIN
  SELECT * INTO v_booking FROM public.bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF lower(coalesce(v_booking.booking_status::text, '')) IN ('cancelled', 'no_show') THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_existing FROM public.booking_attendance_codes
   WHERE booking_id = p_booking_id;
  IF coalesce(trim(p_code), '') <> '' THEN
    IF FOUND AND public.attendance_code_hash(v_booking.company_id, p_code)
                   = v_existing.code_hash THEN
      UPDATE public.bookings
         SET attendance_code = regexp_replace(p_code, '\D', '', 'g')
       WHERE id = p_booking_id;
      RETURN regexp_replace(p_code, '\D', '', 'g');
    END IF;
    RETURN NULL;
  END IF;
  IF FOUND THEN RETURN NULL; END IF;

  v_code := public.attendance_generate_code(v_booking.company_id);
  INSERT INTO public.booking_attendance_codes
    (booking_id, company_id, code_hash, code_attempts, issued_at, updated_at)
  VALUES
    (p_booking_id, v_booking.company_id,
     public.attendance_code_hash(v_booking.company_id, v_code), 0, now(), now())
  ON CONFLICT (booking_id) DO NOTHING;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public.bookings SET attendance_code = v_code WHERE id = p_booking_id;
  RETURN v_code;
END;
$$;

-- Busca da recepção: senha de atendimento, CPF ou nome do cliente,
-- só dentro da empresa e no escopo de quem busca (gestão vê tudo;
-- quem só tem bookings.manage_own vê os próprios). Mostra status
-- do pagamento para saber se pagou online ou paga na hora.
CREATE OR REPLACE FUNCTION public.booking_attendance_search(
  p_company UUID, p_query TEXT)
RETURNS TABLE(
  booking_id UUID, client_name TEXT, client_cpf TEXT,
  service_name TEXT, employee_name TEXT, booking_date DATE,
  booking_time TEXT, booking_status TEXT, payment_status TEXT,
  payment_method TEXT, price NUMERIC, checked_in_at TIMESTAMPTZ,
  checked_out_at TIMESTAMPTZ, confirmation_status TEXT,
  has_attendance_code BOOLEAN)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_query TEXT := trim(coalesce(p_query, ''));
  v_digits TEXT := regexp_replace(v_query, '\D', '', 'g');
  v_is_code BOOLEAN := length(v_digits) = 6 AND v_query ~ '^[0-9 .-]+$';
  v_all BOOLEAN;
  v_own_employee UUID;
  v_guard public.attendance_code_search_guard%ROWTYPE;
  v_found INT;
BEGIN
  IF length(v_query) < 2 THEN
    RAISE EXCEPTION 'Digite a senha, o CPF ou o nome do cliente.';
  END IF;
  v_all := coalesce(public.user_has_company_permission(p_company, 'bookings.manage_all')
        OR public.user_has_company_permission(p_company, 'bookings.edit')
        OR public.hr_can_manage_payroll(p_company)
        OR EXISTS (
          SELECT 1 FROM public.companies c
           WHERE c.id = p_company
             AND lower(coalesce(c.owner_email, '')) =
                 lower(coalesce(auth.jwt() ->> 'email', ''))
             AND coalesce(c.owner_email, '') <> ''), false);
  IF public.user_has_company_permission(p_company, 'bookings.manage_own') THEN
    v_own_employee := public.current_employee_id(p_company);
  END IF;
  IF auth.uid() IS NULL OR (NOT v_all AND v_own_employee IS NULL) THEN
    RAISE EXCEPTION 'Sem permissão para buscar agendamentos desta empresa.';
  END IF;

  IF v_is_code THEN
    SELECT * INTO v_guard FROM public.attendance_code_search_guard
     WHERE user_id = auth.uid() FOR UPDATE;
    IF FOUND AND v_guard.window_start > now() - interval '1 hour'
       AND v_guard.failures >= 20 THEN
      RAISE EXCEPTION 'Muitas buscas por senha sem resultado. Aguarde e busque pelo nome ou CPF.';
    END IF;
  END IF;

  RETURN QUERY
  SELECT b.id, cl.name, cl.cpf,
         coalesce(s.name, cb.name, 'Serviço'), e.name, b.booking_date,
         b.booking_time::TEXT, b.booking_status::TEXT,
         b.payment_status::TEXT, b.payment_method::TEXT, b.price,
         b.checked_in_at, b.checked_out_at, conf.status,
         EXISTS (SELECT 1 FROM public.booking_attendance_codes a
                  WHERE a.booking_id = b.id)
    FROM public.bookings b
    LEFT JOIN public.clients cl ON cl.id = b.client_id
    LEFT JOIN public.services s ON s.id = b.service_id
    LEFT JOIN public.service_combos cb ON cb.id = b.combo_id
    LEFT JOIN public.employees e ON e.id = b.employee_id
    LEFT JOIN public.booking_completion_confirmations conf
      ON conf.booking_id = b.id
   WHERE b.company_id = p_company
     AND lower(coalesce(b.booking_status::text, ''))
         IN ('pending', 'confirmed', 'completed')
     AND (v_all OR b.employee_id = v_own_employee)
     AND (
       (v_is_code AND EXISTS (
          SELECT 1 FROM public.booking_attendance_codes a
           WHERE a.booking_id = b.id AND a.company_id = p_company
             AND a.code_hash = public.attendance_code_hash(p_company, v_digits)))
       OR (length(v_digits) >= 3 AND cl.cpf IS NOT NULL
           AND regexp_replace(cl.cpf, '\D', '', 'g') LIKE '%' || v_digits || '%')
       OR (v_query ~ '[[:alpha:]]' AND cl.name ILIKE
           '%' || replace(replace(replace(v_query, '\', '\\'), '%', '\%'), '_', '\_') || '%')
     )
   ORDER BY (b.booking_date >= CURRENT_DATE) DESC,
            b.booking_date, b.booking_time
   LIMIT 20;
  GET DIAGNOSTICS v_found = ROW_COUNT;

  IF v_is_code THEN
    IF v_found = 0 THEN
      INSERT INTO public.attendance_code_search_guard (user_id, window_start, failures)
      VALUES (auth.uid(), now(), 1)
      ON CONFLICT (user_id) DO UPDATE
         SET window_start = CASE
               WHEN public.attendance_code_search_guard.window_start
                    <= now() - interval '1 hour' THEN now()
               ELSE public.attendance_code_search_guard.window_start END,
             failures = CASE
               WHEN public.attendance_code_search_guard.window_start
                    <= now() - interval '1 hour' THEN 1
               ELSE public.attendance_code_search_guard.failures + 1 END;
    ELSE
      DELETE FROM public.attendance_code_search_guard WHERE user_id = auth.uid();
    END IF;
  END IF;
END;
$$;

-- Emite token novo do link de comprovação do cliente (texto puro
-- só nesta resposta; no banco fica o hash). Reemitir invalida o
-- link anterior. A senha de atendimento não muda aqui.
CREATE OR REPLACE FUNCTION public.completion_confirmation_issue(p_booking_id UUID)
RETURNS TABLE(token TEXT, deadline_at TIMESTAMPTZ, status TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_conf public.booking_completion_confirmations%ROWTYPE;
  v_token TEXT;
BEGIN
  SELECT * INTO v_conf FROM public.booking_completion_confirmations
   WHERE booking_id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Agendamento sem comprovação aberta. Marque como concluído primeiro.';
  END IF;
  IF NOT public.completion_can_manage(v_conf.company_id, v_conf.employee_id) THEN
    RAISE EXCEPTION 'Sem permissão para emitir o link deste agendamento.';
  END IF;
  IF v_conf.status NOT IN ('awaiting', 'expired_no_presence') THEN
    RETURN QUERY SELECT NULL::TEXT, v_conf.deadline_at, v_conf.status;
    RETURN;
  END IF;

  v_token := encode(extensions.gen_random_bytes(24), 'hex');
  UPDATE public.booking_completion_confirmations
     SET token_hash = encode(extensions.digest(v_token, 'sha256'), 'hex'),
         updated_at = now()
   WHERE id = v_conf.id;

  RETURN QUERY SELECT v_token, v_conf.deadline_at, v_conf.status;
END;
$$;

-- Confirmação interna compartilhada (cliente/gestor/automática).
CREATE OR REPLACE FUNCTION public.completion_do_confirm(
  p_booking_id UUID, p_by_type TEXT, p_channel TEXT, p_user UUID, p_reason TEXT DEFAULT NULL)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_conf public.booking_completion_confirmations%ROWTYPE;
BEGIN
  SELECT * INTO v_conf FROM public.booking_completion_confirmations
   WHERE booking_id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Comprovação não encontrada.'; END IF;
  IF v_conf.status = 'confirmed' THEN RETURN 'confirmed'; END IF;
  -- Contestado bloqueia até o gestor decidir: nem senha, nem link,
  -- nem área do cliente, nem prazo confirmam por cima.
  IF v_conf.status = 'contested' AND p_by_type <> 'manager' THEN
    RAISE EXCEPTION 'Procedimento contestado pelo cliente: aguardando decisão do gestor.';
  END IF;
  IF v_conf.status NOT IN ('awaiting', 'contested', 'expired_no_presence') THEN
    RAISE EXCEPTION 'Esta comprovação já foi encerrada (%).', v_conf.status;
  END IF;

  UPDATE public.booking_completion_confirmations
     SET status = 'confirmed',
         confirmed_at = now(),
         confirmed_by_type = p_by_type,
         confirmed_channel = p_channel,
         confirmed_by_user = p_user,
         decided_at = CASE WHEN p_by_type = 'manager' THEN now() ELSE decided_at END,
         decided_by_user = CASE WHEN p_by_type = 'manager' THEN p_user ELSE decided_by_user END,
         decision_reason = CASE WHEN p_by_type = 'manager' THEN p_reason ELSE decision_reason END,
         updated_at = now()
   WHERE id = v_conf.id;

  PERFORM public.hr_apply_service_commission(p_booking_id);
  RETURN 'confirmed';
END;
$$;

CREATE OR REPLACE FUNCTION public.completion_do_contest(
  p_booking_id UUID, p_user UUID, p_reason TEXT)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_conf public.booking_completion_confirmations%ROWTYPE;
BEGIN
  IF coalesce(trim(p_reason), '') = '' THEN
    RAISE EXCEPTION 'Conte o que aconteceu para contestar.';
  END IF;
  SELECT * INTO v_conf FROM public.booking_completion_confirmations
   WHERE booking_id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Comprovação não encontrada.'; END IF;
  IF v_conf.status = 'contested' THEN RETURN 'contested'; END IF;
  IF v_conf.status <> 'awaiting' THEN
    RAISE EXCEPTION 'Esta comprovação já foi encerrada (%).', v_conf.status;
  END IF;
  IF now() > v_conf.deadline_at THEN
    RAISE EXCEPTION 'O prazo para contestar já terminou.';
  END IF;

  UPDATE public.booking_completion_confirmations
     SET status = 'contested', contested_at = now(),
         contested_by_user = p_user, contest_reason = trim(p_reason),
         updated_at = now()
   WHERE id = v_conf.id;

  PERFORM public.hr_apply_service_commission(p_booking_id);
  RETURN 'contested';
END;
$$;

-- Saída do cliente. Com a senha de atendimento informada por ele:
-- presença + saída comprovadas, conclui o agendamento (se ainda
-- não estava) e confirma a comprovação na hora — a comissão nasce
-- uma vez. Se a chegada não tinha sido registrada, a senha na
-- saída registra chegada e saída no mesmo ato. Sem senha (saída
-- registrada só pela equipe): exige chegada registrada, conclui e
-- fica aguardando confirmação do cliente/gestor/prazo automático
-- (presença é o sinal que libera a automática). Contestado
-- bloqueia até o gestor decidir.
-- Retornos: 'confirmed' | 'awaiting' | 'contested' |
-- 'wrong_code' | 'code_locked' | 'no_code'.
CREATE OR REPLACE FUNCTION public.booking_confirm_checkout(
  p_booking_id UUID, p_code TEXT DEFAULT NULL)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_conf public.booking_completion_confirmations%ROWTYPE;
  v_verify TEXT;
  v_status TEXT;
BEGIN
  SELECT * INTO v_booking FROM public.bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agendamento não encontrado.'; END IF;
  IF NOT public.completion_can_manage(v_booking.company_id, v_booking.employee_id) THEN
    RAISE EXCEPTION 'Sem permissão para confirmar a saída neste agendamento.';
  END IF;
  v_status := lower(coalesce(v_booking.booking_status::text, ''));
  IF v_status IN ('cancelled', 'no_show') THEN
    RAISE EXCEPTION 'Agendamento cancelado ou com falta não tem saída para confirmar.';
  END IF;

  SELECT * INTO v_conf FROM public.booking_completion_confirmations
   WHERE booking_id = p_booking_id;
  IF FOUND AND v_conf.status = 'contested' THEN RETURN 'contested'; END IF;
  IF FOUND AND v_conf.status IN ('rejected', 'no_show', 'cancelled') THEN
    RAISE EXCEPTION 'Esta comprovação já foi encerrada (%).', v_conf.status;
  END IF;

  IF coalesce(trim(p_code), '') <> '' THEN
    v_verify := public.attendance_verify_code(p_booking_id, p_code);
    IF v_verify <> 'ok' THEN RETURN v_verify; END IF;
    UPDATE public.bookings
       SET checked_in_at = coalesce(checked_in_at, now()),
           checked_in_by = coalesce(checked_in_by, auth.uid()),
           checked_in_via = coalesce(checked_in_via, 'attendance_code'),
           checked_out_at = coalesce(checked_out_at, now()),
           checked_out_by = auth.uid(),
           checked_out_via = 'attendance_code',
           booking_status = CASE WHEN v_status IN ('pending', 'confirmed')
                                 THEN 'completed' ELSE booking_status END
     WHERE id = p_booking_id;
    RETURN public.completion_do_confirm(
      p_booking_id, 'client', 'attendance_code', NULL);
  END IF;

  IF v_booking.checked_in_at IS NULL THEN
    RAISE EXCEPTION 'Registre a chegada do cliente antes da saída, ou confirme a saída com a senha dele.';
  END IF;
  UPDATE public.bookings
     SET checked_out_at = coalesce(checked_out_at, now()),
         checked_out_by = auth.uid(),
         checked_out_via = coalesce(checked_out_via, 'manual'),
         booking_status = CASE WHEN v_status IN ('pending', 'confirmed')
                               THEN 'completed' ELSE booking_status END
   WHERE id = p_booking_id;
  SELECT * INTO v_conf FROM public.booking_completion_confirmations
   WHERE booking_id = p_booking_id;
  IF FOUND AND v_conf.status = 'confirmed' THEN RETURN 'confirmed'; END IF;
  RETURN 'awaiting';
END;
$$;

-- Cliente informa a senha de atendimento ao funcionário na saída
-- de um agendamento já marcado como concluído: mesmo caminho do
-- checkout com senha.
CREATE OR REPLACE FUNCTION public.completion_confirm_by_code(p_booking_id UUID, p_code TEXT)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  RETURN public.booking_confirm_checkout(p_booking_id, p_code);
END;
$$;

-- Link do cliente (sem login): consultar, confirmar e contestar.
CREATE OR REPLACE FUNCTION public.completion_get_by_token(p_token TEXT)
RETURNS TABLE(
  company_name TEXT, company_slug TEXT, service_name TEXT,
  employee_name TEXT, booking_date DATE, status TEXT,
  deadline_at TIMESTAMPTZ, confirmed_channel TEXT, contest_reason TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, extensions AS $$
  SELECT co.name, co.slug,
         coalesce(s.name, cb.name, 'Serviço'),
         e.name, b.booking_date, c.status, c.deadline_at,
         c.confirmed_channel, c.contest_reason
    FROM public.booking_completion_confirmations c
    JOIN public.bookings b ON b.id = c.booking_id
    JOIN public.companies co ON co.id = c.company_id
    LEFT JOIN public.services s ON s.id = b.service_id
    LEFT JOIN public.service_combos cb ON cb.id = b.combo_id
    LEFT JOIN public.employees e ON e.id = c.employee_id
   WHERE c.token_hash = encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex')
   LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.completion_act_by_token(
  p_token TEXT, p_action TEXT, p_reason TEXT DEFAULT NULL)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_booking UUID;
BEGIN
  SELECT booking_id INTO v_booking
    FROM public.booking_completion_confirmations
   WHERE token_hash = encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex');
  IF v_booking IS NULL THEN
    RAISE EXCEPTION 'Link inválido ou expirado. Peça um novo à empresa.';
  END IF;
  IF p_action = 'confirm' THEN
    RETURN public.completion_do_confirm(v_booking, 'client', 'link', auth.uid());
  ELSIF p_action = 'contest' THEN
    RETURN public.completion_do_contest(v_booking, auth.uid(), p_reason);
  END IF;
  RAISE EXCEPTION 'Ação inválida.';
END;
$$;

-- Área do cliente logado.
CREATE OR REPLACE FUNCTION public.completion_act_by_client(
  p_booking_id UUID, p_action TEXT, p_reason TEXT DEFAULT NULL)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_conf public.booking_completion_confirmations%ROWTYPE;
BEGIN
  SELECT * INTO v_conf FROM public.booking_completion_confirmations
   WHERE booking_id = p_booking_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Comprovação não encontrada.'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.clients cl
     WHERE cl.id = v_conf.client_id AND cl.user_id = auth.uid()
       AND cl.company_id = v_conf.company_id
  ) THEN
    RAISE EXCEPTION 'Este agendamento não é seu.';
  END IF;
  IF p_action = 'confirm' THEN
    RETURN public.completion_do_confirm(p_booking_id, 'client', 'client_area', auth.uid());
  ELSIF p_action = 'contest' THEN
    RETURN public.completion_do_contest(p_booking_id, auth.uid(), p_reason);
  END IF;
  RAISE EXCEPTION 'Ação inválida.';
END;
$$;

-- Gestor: confirma manualmente (com motivo) ou decide a contestação.
CREATE OR REPLACE FUNCTION public.completion_manager_decide(
  p_booking_id UUID, p_approve BOOLEAN, p_reason TEXT)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_conf public.booking_completion_confirmations%ROWTYPE;
BEGIN
  IF coalesce(trim(p_reason), '') = '' THEN
    RAISE EXCEPTION 'Registre o motivo da decisão.';
  END IF;
  SELECT * INTO v_conf FROM public.booking_completion_confirmations
   WHERE booking_id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Comprovação não encontrada.'; END IF;
  IF NOT public.completion_can_decide(v_conf.company_id) THEN
    RAISE EXCEPTION 'Sem permissão para decidir esta comprovação.';
  END IF;
  IF v_conf.status = 'confirmed' AND p_approve THEN RETURN 'confirmed'; END IF;
  IF v_conf.status NOT IN ('awaiting', 'contested', 'expired_no_presence') THEN
    RAISE EXCEPTION 'Esta comprovação já foi encerrada (%).', v_conf.status;
  END IF;

  IF p_approve THEN
    RETURN public.completion_do_confirm(
      p_booking_id, 'manager', 'manager', auth.uid(), trim(p_reason));
  END IF;

  UPDATE public.booking_completion_confirmations
     SET status = 'rejected', decided_at = now(),
         decided_by_user = auth.uid(), decision_reason = trim(p_reason),
         updated_at = now()
   WHERE id = v_conf.id;
  PERFORM public.hr_apply_service_commission(p_booking_id);
  RETURN 'rejected';
END;
$$;

-- Confirmação automática por prazo: só com sinal de presença.
-- Sem presença, vence sem comissão e sinaliza para o gestor.
-- Idempotente e segura para ser chamada das telas; com pg_cron,
-- roda sozinha de hora em hora.
CREATE OR REPLACE FUNCTION public.completion_process_due(p_company UUID DEFAULT NULL)
RETURNS INT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_row RECORD;
  v_signal TEXT;
  v_count INT := 0;
BEGIN
  FOR v_row IN
    SELECT c.booking_id, c.id AS conf_id
      FROM public.booking_completion_confirmations c
      JOIN public.bookings b ON b.id = c.booking_id
     WHERE c.status = 'awaiting'
       AND c.deadline_at <= now()
       AND lower(coalesce(b.booking_status::text, '')) = 'completed'
       AND (p_company IS NULL OR c.company_id = p_company)
     FOR UPDATE OF c SKIP LOCKED
  LOOP
    v_signal := public.completion_presence_signal(v_row.booking_id);
    IF v_signal IS NOT NULL THEN
      UPDATE public.booking_completion_confirmations
         SET presence_signal = coalesce(presence_signal, v_signal),
             presence_at = coalesce(presence_at, now()),
             updated_at = now()
       WHERE id = v_row.conf_id;
      PERFORM public.completion_do_confirm(
        v_row.booking_id, 'auto', 'auto_deadline', NULL);
    ELSE
      UPDATE public.booking_completion_confirmations
         SET status = 'expired_no_presence', updated_at = now()
       WHERE id = v_row.conf_id;
      PERFORM public.hr_apply_service_commission(v_row.booking_id);
    END IF;
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;

-- Check-in: chegada do cliente registrada pela equipe antes da
-- conclusão, com a senha de atendimento ou manual (busca por
-- nome/CPF, sem senha/celular/internet). É o sinal de presença
-- que libera a confirmação automática por prazo.
-- Retornos: 'checked_in' | 'wrong_code' | 'code_locked' | 'no_code'.
CREATE OR REPLACE FUNCTION public.booking_register_checkin(
  p_booking_id UUID, p_code TEXT DEFAULT NULL)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_verify TEXT;
BEGIN
  SELECT * INTO v_booking FROM public.bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agendamento não encontrado.'; END IF;
  IF NOT public.completion_can_manage(v_booking.company_id, v_booking.employee_id) THEN
    RAISE EXCEPTION 'Sem permissão para registrar a chegada neste agendamento.';
  END IF;
  IF lower(coalesce(v_booking.booking_status::text, '')) IN ('cancelled', 'completed', 'no_show') THEN
    RAISE EXCEPTION 'Chegada só pode ser registrada antes da conclusão.';
  END IF;
  IF coalesce(trim(p_code), '') <> '' THEN
    v_verify := public.attendance_verify_code(p_booking_id, p_code);
    IF v_verify <> 'ok' THEN RETURN v_verify; END IF;
  END IF;
  IF v_booking.checked_in_at IS NOT NULL THEN
    RETURN 'checked_in';
  END IF;
  UPDATE public.bookings
     SET checked_in_at = now(), checked_in_by = auth.uid(),
         checked_in_via = CASE WHEN coalesce(trim(p_code), '') <> ''
                               THEN 'attendance_code' ELSE 'manual' END
   WHERE id = p_booking_id;
  RETURN 'checked_in';
END;
$$;

-- Gestor marca falta do cliente: encerra sem comissão e o
-- agendamento vira no_show, com motivo registrado.
CREATE OR REPLACE FUNCTION public.completion_manager_no_show(
  p_booking_id UUID, p_reason TEXT)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_conf public.booking_completion_confirmations%ROWTYPE;
BEGIN
  IF coalesce(trim(p_reason), '') = '' THEN
    RAISE EXCEPTION 'Registre o motivo da falta.';
  END IF;
  SELECT * INTO v_conf FROM public.booking_completion_confirmations
   WHERE booking_id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Comprovação não encontrada.'; END IF;
  IF NOT public.completion_can_decide(v_conf.company_id) THEN
    RAISE EXCEPTION 'Sem permissão para marcar falta neste agendamento.';
  END IF;
  IF v_conf.status = 'no_show' THEN RETURN 'no_show'; END IF;
  IF v_conf.status NOT IN ('awaiting', 'contested', 'expired_no_presence') THEN
    RAISE EXCEPTION 'Esta comprovação já foi encerrada (%).', v_conf.status;
  END IF;

  UPDATE public.booking_completion_confirmations
     SET status = 'no_show', decided_at = now(),
         decided_by_user = auth.uid(), decision_reason = trim(p_reason),
         updated_at = now()
   WHERE id = v_conf.id;
  UPDATE public.bookings SET booking_status = 'no_show' WHERE id = p_booking_id;
  PERFORM public.hr_apply_service_commission(p_booking_id);
  RETURN 'no_show';
END;
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule(
      'completion-confirmation-auto', '7 * * * *',
      'SELECT public.completion_process_due()');
  END IF;
EXCEPTION WHEN OTHERS THEN
  NULL; -- sem pg_cron, as telas chamam completion_process_due
END $$;

-- RLS: equipe lê a comprovação da empresa; funcionário, as dele;
-- cliente logado, as dele. Escrita só pelas RPCs (security definer).
ALTER TABLE public.company_completion_confirmation_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.booking_completion_confirmations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS completion_settings_read ON public.company_completion_confirmation_settings;
CREATE POLICY completion_settings_read ON public.company_completion_confirmation_settings
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));
DROP POLICY IF EXISTS completion_settings_manage ON public.company_completion_confirmation_settings;
CREATE POLICY completion_settings_manage ON public.company_completion_confirmation_settings
  FOR ALL TO authenticated
  USING (public.completion_can_decide(company_id))
  WITH CHECK (public.completion_can_decide(company_id));

DROP POLICY IF EXISTS completion_confirmations_read ON public.booking_completion_confirmations;
CREATE POLICY completion_confirmations_read ON public.booking_completion_confirmations
  FOR SELECT TO authenticated
  USING (
    public.completion_can_manage(company_id, employee_id)
    OR EXISTS (
      SELECT 1 FROM public.clients cl
       WHERE cl.id = booking_completion_confirmations.client_id
         AND cl.user_id = auth.uid()
    )
    OR EXISTS (
      SELECT 1 FROM public.employees e
       WHERE e.id = booking_completion_confirmations.employee_id
         AND e.user_id = auth.uid()
    )
  );

-- Senha de atendimento: equipe/cliente leem só os metadados
-- (existe senha? quando foi emitida). O hash NÃO é concedido a
-- authenticated — nem select * vaza o hash para força bruta
-- offline. Escrita só pelas RPCs.
ALTER TABLE public.booking_attendance_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attendance_code_search_guard ENABLE ROW LEVEL SECURITY;

-- Helper security definer para a policy não depender do RLS de
-- bookings/clients ao decidir quem lê os metadados da senha.
CREATE OR REPLACE FUNCTION public.attendance_can_read(p_booking_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.bookings b
     WHERE b.id = p_booking_id
       AND (public.completion_can_manage(b.company_id, b.employee_id)
            OR EXISTS (
              SELECT 1 FROM public.clients cl
               WHERE cl.id = b.client_id AND cl.user_id = auth.uid()
                 AND cl.company_id = b.company_id))
  );
$$;

DROP POLICY IF EXISTS attendance_codes_read ON public.booking_attendance_codes;
CREATE POLICY attendance_codes_read ON public.booking_attendance_codes
  FOR SELECT TO authenticated
  USING (public.attendance_can_read(booking_id));

GRANT SELECT ON public.company_completion_confirmation_settings,
  public.booking_completion_confirmations TO authenticated;
GRANT SELECT (booking_id, company_id, issued_at, updated_at)
  ON public.booking_attendance_codes TO authenticated;
GRANT INSERT, UPDATE ON public.company_completion_confirmation_settings TO authenticated;
GRANT ALL ON public.company_completion_confirmation_settings,
  public.booking_completion_confirmations,
  public.booking_attendance_codes,
  public.attendance_code_search_guard TO service_role;

REVOKE ALL ON FUNCTION public.completion_do_confirm(UUID, TEXT, TEXT, UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.completion_do_contest(UUID, UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.hr_apply_service_commission(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.attendance_code_hash(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attendance_generate_code(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attendance_verify_code(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.booking_attendance_code_issue_for_service(UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.booking_attendance_code_issue_for_service(UUID, TEXT)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.attendance_can_read(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.booking_attendance_code_issue(UUID, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.booking_attendance_search(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.booking_confirm_checkout(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.completion_confirmation_issue(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.completion_confirm_by_code(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.completion_act_by_client(UUID, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.completion_manager_decide(UUID, BOOLEAN, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.booking_register_checkin(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.completion_manager_no_show(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.completion_get_by_token(TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.completion_act_by_token(TEXT, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.completion_process_due(UUID) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
