-- 2297: alinhamento dos pontos de atendimento (PA) com o banco
-- vivo. A 2295 aplicada criou as tabelas com outros nomes e
-- menos colunas do que o arquivo da migration:
--   service_points              (não company_service_points)
--   service_point_employees     (não employee_service_point_assignments,
--                                só company/employee/service_point)
--   service_calls               (não call_queue_calls, sem snapshot)
--   company_call_panel_settings.panel_enabled (não enabled)
-- e sem as RPCs de escolher/liberar PA, pausa temporária e
-- chamada, nem employee_temporary_pauses. O front já foi
-- corrigido para os nomes reais; esta migration completa o
-- banco sobre esses nomes (colunas de histórico/status, pausa
-- temporária, RPCs e triggers da 2295 portados), sem renomear
-- nem apagar o que já existe. Idempotente.

-- ------------------------------------------------------------------
-- 0) Senha de atendimento no booking (se a frente A já criou, fica)
-- ------------------------------------------------------------------
ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS attendance_code TEXT,
  ADD COLUMN IF NOT EXISTS checked_in_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS checked_in_by UUID;

-- A senha é a mesma da 2294 (código de atendimento entregue ao
-- cliente na tela/e-mail/WhatsApp, espelhado em
-- bookings.attendance_code para o painel mostrar). Aqui ela só é
-- lida; sem senha emitida, o painel mostra nome e PA.

-- ------------------------------------------------------------------
-- 1) Tabelas
-- ------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.service_points (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  is_active BOOLEAN NOT NULL DEFAULT true,
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.company_call_panel_settings (
  company_id UUID PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
  panel_enabled BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID
);

-- Ocupação do PA no dia. Histórico fica (released); o que vale
-- é a linha 'active'. As duas travas do desenho são os índices
-- únicos parciais: um funcionário por PA e um PA por funcionário.
CREATE TABLE IF NOT EXISTS public.service_point_employees (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  service_point_id UUID REFERENCES public.service_points(id) ON DELETE SET NULL,
  service_point_name TEXT NOT NULL,
  work_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released')),
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at TIMESTAMPTZ,
  release_reason TEXT CHECK (release_reason IN
    ('break_start', 'clock_out', 'clock_in_voided', 'manual', 'manager', 'replaced')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Pausa temporária: separada do intervalo do ponto. Não libera
-- PA, não chama próximo; só marca e trava a chamada automática.
CREATE TABLE IF NOT EXISTS public.employee_temporary_pauses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  work_date DATE NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ,
  reason TEXT,
  created_by UUID,
  ended_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);

-- Chamadas do painel. Snapshot de senha/nome/PA: o painel mostra
-- só isso, e o histórico do dia não muda se cadastros mudarem.
-- A chamada vigente do funcionário é a 'called'; chamar de novo
-- marca a anterior como 'superseded' (fica no histórico).
CREATE TABLE IF NOT EXISTS public.service_calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  booking_id UUID NOT NULL REFERENCES public.bookings(id) ON DELETE CASCADE,
  employee_id UUID REFERENCES public.employees(id) ON DELETE SET NULL,
  service_point_id UUID REFERENCES public.service_points(id) ON DELETE SET NULL,
  service_point_name TEXT NOT NULL,
  client_name TEXT,
  attendance_code TEXT,
  work_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'called' CHECK (status IN ('called', 'superseded')),
  origin TEXT NOT NULL DEFAULT 'manual' CHECK (origin IN ('auto', 'manual')),
  called_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  called_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);


-- Colunas que a 2295 do arquivo tinha e o vivo não: ocupação
-- com histórico/status e snapshot da chamada.
ALTER TABLE public.service_points
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS sort_order INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE public.company_call_panel_settings
  ADD COLUMN IF NOT EXISTS panel_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_by UUID;
ALTER TABLE public.service_point_employees
  ADD COLUMN IF NOT EXISTS id UUID NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS service_point_name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS work_date DATE NOT NULL DEFAULT ((now() AT TIME ZONE 'America/Sao_Paulo')::date),
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS release_reason TEXT,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE public.service_calls
  ADD COLUMN IF NOT EXISTS service_point_name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS client_name TEXT,
  ADD COLUMN IF NOT EXISTS attendance_code TEXT,
  ADD COLUMN IF NOT EXISTS work_date DATE NOT NULL DEFAULT ((now() AT TIME ZONE 'America/Sao_Paulo')::date),
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'called',
  ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- Índices depois das colunas novas (no vivo as tabelas já
-- existem sem work_date/status).
CREATE UNIQUE INDEX IF NOT EXISTS uq_service_points_company_name
  ON public.service_points(company_id, lower(trim(name)));
CREATE INDEX IF NOT EXISTS idx_service_points_company
  ON public.service_points(company_id, is_active, sort_order);
CREATE UNIQUE INDEX IF NOT EXISTS uq_assignment_active_point_day
  ON public.service_point_employees(work_date, service_point_id)
  WHERE status = 'active' AND service_point_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_assignment_active_employee_day
  ON public.service_point_employees(work_date, employee_id)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_assignments_company_day
  ON public.service_point_employees(company_id, work_date, status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_temporary_pause_active
  ON public.employee_temporary_pauses(employee_id, work_date)
  WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_temporary_pauses_company_day
  ON public.employee_temporary_pauses(company_id, work_date);
CREATE UNIQUE INDEX IF NOT EXISTS uq_call_active_booking
  ON public.service_calls(booking_id) WHERE status = 'called';
CREATE INDEX IF NOT EXISTS idx_calls_company_day
  ON public.service_calls(company_id, work_date, called_at DESC);

-- ------------------------------------------------------------------
-- 2) Helpers
-- ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.service_point_today()
RETURNS DATE
LANGUAGE sql STABLE
SET search_path = public
AS $$ SELECT (now() AT TIME ZONE 'America/Sao_Paulo')::date; $$;

-- Quem administra PA/painel e pode agir por outro funcionário:
-- mesmo padrão da 2294 (gestor de agendamentos, RH, admin da
-- estrutura ou dono da empresa).
CREATE OR REPLACE FUNCTION public.service_point_can_manage(p_company UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND (
    public.user_has_company_permission(p_company, 'bookings.manage_all')
    OR public.user_has_company_permission(p_company, 'hr.manage_employees')
    OR public.user_can_admin_company_org(auth.uid(), p_company)
    OR EXISTS (
      SELECT 1 FROM public.companies c
       WHERE c.id = p_company
         AND coalesce(c.owner_email, '') <> ''
         AND lower(c.owner_email) = lower(coalesce(auth.jwt() ->> 'email', ''))
    )
  );
$$;

-- Estado do ponto do funcionário no dia, pelos registros
-- efetivos (original menos o anulado pelo gestor; ajuste de
-- adicionar entra como registro manual em hr_time_clock_punches).
-- 'not_arrived' | 'working' | 'on_break' | 'left'
CREATE OR REPLACE FUNCTION public.service_point_clock_state(
  p_employee UUID, p_work_date DATE)
RETURNS TEXT
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company UUID;
BEGIN
  SELECT company_id INTO v_company FROM public.employees WHERE id = p_employee;
  IF v_company IS NULL THEN RETURN 'not_arrived'; END IF;
  -- Leitura direta pela tela: só o próprio funcionário ou alguém
  -- da empresa. Uso interno (trigger/RPC já validada) passa.
  IF auth.uid() IS NOT NULL
     AND NOT public.user_belongs_to_company(auth.uid(), v_company)
     AND NOT public.service_point_can_manage(v_company)
     AND NOT EXISTS (
       SELECT 1 FROM public.employees e
        WHERE e.id = p_employee AND e.user_id = auth.uid()) THEN
    RAISE EXCEPTION 'Sem permissão para ver o ponto deste funcionário.';
  END IF;
  RETURN (
  WITH effective AS (
    SELECT p.punch_type
      FROM public.hr_time_clock_punches p
     WHERE p.employee_id = p_employee
       AND p.work_date = p_work_date
       AND coalesce((
         SELECT a.adjustment_type
           FROM public.hr_time_clock_adjustments a
          WHERE a.punch_id = p.id
            AND a.adjustment_type IN ('void_punch', 'correct_time')
          ORDER BY a.created_at DESC
          LIMIT 1), '') <> 'void_punch'
  )
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM effective WHERE punch_type = 'clock_out')
      THEN 'left'
    WHEN EXISTS (SELECT 1 FROM effective WHERE punch_type = 'break_start')
     AND NOT EXISTS (SELECT 1 FROM effective WHERE punch_type = 'break_end')
      THEN 'on_break'
    WHEN EXISTS (SELECT 1 FROM effective WHERE punch_type = 'clock_in')
      THEN 'working'
    ELSE 'not_arrived'
  END);
END;
$$;

CREATE OR REPLACE FUNCTION public.call_panel_enabled(p_company UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(
    (SELECT panel_enabled FROM public.company_call_panel_settings
      WHERE company_id = p_company), false);
$$;

-- Resolve por quem o chamador pode agir: ele mesmo (funcionário
-- logado) ou, sendo gestor, o funcionário informado.
CREATE OR REPLACE FUNCTION public.service_point_resolve_employee(
  p_company UUID, p_employee_id UUID)
RETURNS UUID
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_self UUID;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Faça login para continuar.';
  END IF;
  SELECT e.id INTO v_self
    FROM public.employees e
   WHERE e.company_id = p_company
     AND e.user_id = auth.uid()
     AND coalesce(e.is_active, true);
  IF p_employee_id IS NULL OR p_employee_id = v_self THEN
    IF v_self IS NULL THEN
      RAISE EXCEPTION 'Seu usuário não está ligado a um funcionário desta empresa.';
    END IF;
    RETURN v_self;
  END IF;
  IF NOT public.service_point_can_manage(p_company) THEN
    RAISE EXCEPTION 'Sem permissão para agir por outro funcionário.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.employees e
     WHERE e.id = p_employee_id AND e.company_id = p_company
  ) THEN
    RAISE EXCEPTION 'Funcionário não encontrado nesta empresa.';
  END IF;
  RETURN p_employee_id;
END;
$$;

-- Libera o PA ativo do funcionário no dia (uso interno).
CREATE OR REPLACE FUNCTION public.service_point_do_release(
  p_employee UUID, p_work_date DATE, p_reason TEXT)
RETURNS INT
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count INT;
BEGIN
  UPDATE public.service_point_employees
     SET status = 'released', released_at = now(),
         release_reason = p_reason, updated_at = now()
   WHERE employee_id = p_employee
     AND work_date = p_work_date
     AND status = 'active';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Sincroniza PA/pausa com o ponto: fora de 'working' (intervalo,
-- saída ou entrada anulada), PA libera e pausa temporária
-- encerra. Em 'working' não faz nada: quem escolhe o PA é o
-- funcionário (quem chegou primeiro, escolhe primeiro).
CREATE OR REPLACE FUNCTION public.service_point_sync_with_clock(
  p_company UUID, p_employee UUID, p_work_date DATE)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_state TEXT;
  v_reason TEXT;
BEGIN
  IF p_work_date <> public.service_point_today() THEN RETURN; END IF;
  v_state := public.service_point_clock_state(p_employee, p_work_date);
  IF v_state = 'working' THEN RETURN; END IF;
  v_reason := CASE v_state
    WHEN 'on_break' THEN 'break_start'
    WHEN 'left' THEN 'clock_out'
    ELSE 'clock_in_voided'
  END;
  PERFORM public.service_point_do_release(p_employee, p_work_date, v_reason);
  UPDATE public.employee_temporary_pauses
     SET ended_at = now(), updated_at = now()
   WHERE employee_id = p_employee
     AND work_date = p_work_date
     AND ended_at IS NULL;
END;
$$;

-- Trigger do ponto: intervalo/saída liberam o PA na hora.
-- Nunca pode derrubar o registro do ponto (quiosque), por isso
-- o EXCEPTION: se algo falhar aqui, o ponto grava mesmo assim e
-- o gestor libera manualmente.
CREATE OR REPLACE FUNCTION public.service_point_on_punch()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  BEGIN
    PERFORM public.service_point_sync_with_clock(
      NEW.company_id, NEW.employee_id, NEW.work_date);
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_service_point_on_punch ON public.hr_time_clock_punches;
CREATE TRIGGER trg_service_point_on_punch
  AFTER INSERT ON public.hr_time_clock_punches
  FOR EACH ROW EXECUTE FUNCTION public.service_point_on_punch();

-- Ajuste manual do gestor também libera pela mesma via: anular
-- a entrada ou adicionar intervalo/saída cai no sync acima.
-- (add_punch grava em hr_time_clock_punches e já dispara o
-- trigger do ponto; aqui cobre void_punch/correct_time.)
CREATE OR REPLACE FUNCTION public.service_point_on_clock_adjustment()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  BEGIN
    PERFORM public.service_point_sync_with_clock(
      NEW.company_id, NEW.employee_id, NEW.work_date);
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_service_point_on_adjustment
  ON public.hr_time_clock_adjustments;
CREATE TRIGGER trg_service_point_on_adjustment
  AFTER INSERT ON public.hr_time_clock_adjustments
  FOR EACH ROW EXECUTE FUNCTION public.service_point_on_clock_adjustment();

-- ------------------------------------------------------------------
-- 3) RPCs de PA e pausa temporária
-- ------------------------------------------------------------------
-- Escolher o PA do dia. Valida: funcionário da empresa, ponto de
-- entrada batido hoje, fora de intervalo/saída, PA ativo e livre.
-- Trocar de PA trabalhando libera o anterior ('replaced').
CREATE OR REPLACE FUNCTION public.service_point_claim(
  p_service_point_id UUID, p_employee_id UUID DEFAULT NULL)
RETURNS public.service_point_employees
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_point public.service_points%ROWTYPE;
  v_employee UUID;
  v_today DATE := public.service_point_today();
  v_state TEXT;
  v_current public.service_point_employees%ROWTYPE;
  v_result public.service_point_employees%ROWTYPE;
BEGIN
  SELECT * INTO v_point FROM public.service_points
   WHERE id = p_id AND company_id = p_company;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ponto de atendimento não encontrado.';
  END IF;
  IF NOT v_point.is_active THEN
    RAISE EXCEPTION 'Este ponto de atendimento está desativado.';
  END IF;

  v_employee := public.service_point_resolve_employee(
    v_point.company_id, p_employee_id);

  v_state := public.service_point_clock_state(v_employee, v_today);
  IF v_state = 'not_arrived' THEN
    RAISE EXCEPTION 'Bata o ponto de entrada antes de escolher o ponto de atendimento.';
  ELSIF v_state = 'on_break' THEN
    RAISE EXCEPTION 'Você está em intervalo. Ao voltar, escolha um ponto de atendimento livre.';
  ELSIF v_state = 'left' THEN
    RAISE EXCEPTION 'Você já bateu a saída de hoje.';
  END IF;

  SELECT * INTO v_current
    FROM public.service_point_employees
   WHERE employee_id = v_employee AND work_date = v_today AND status = 'active';
  IF FOUND AND v_current.service_point_id = v_point.id THEN
    RETURN v_current;
  END IF;
  IF FOUND THEN
    PERFORM public.service_point_do_release(v_employee, v_today, 'replaced');
  END IF;

  BEGIN
    INSERT INTO public.service_point_employees
      (company_id, employee_id, service_point_id, service_point_name, work_date)
    VALUES
      (v_point.company_id, v_employee, v_point.id, v_point.name, v_today)
    RETURNING * INTO v_result;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'Este ponto de atendimento acabou de ser ocupado. Escolha outro.';
  END;
  RETURN v_result;
END;
$$;

-- Liberar o PA manualmente (o próprio funcionário ou o gestor).
CREATE OR REPLACE FUNCTION public.service_point_release(
  p_company_id UUID, p_employee_id UUID DEFAULT NULL)
RETURNS INT
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_employee UUID;
  v_reason TEXT;
BEGIN
  v_employee := public.service_point_resolve_employee(p_company_id, p_employee_id);
  v_reason := CASE
    WHEN p_employee_id IS NOT NULL
     AND p_employee_id <> public.current_employee_id(p_company_id)
    THEN 'manager' ELSE 'manual' END;
  RETURN public.service_point_do_release(
    v_employee, public.service_point_today(), v_reason);
END;
$$;

-- Excluir PA com trava: ocupado hoje não exclui (desative ou
-- espere liberar). O histórico fica pelo nome guardado.
CREATE OR REPLACE FUNCTION public.service_point_delete(p_company UUID, p_id UUID)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_point public.service_points%ROWTYPE;
BEGIN
  SELECT * INTO v_point FROM public.service_points
   WHERE id = p_id AND company_id = p_company;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ponto de atendimento não encontrado.';
  END IF;
  IF NOT public.service_point_can_manage(v_point.company_id) THEN
    RAISE EXCEPTION 'Sem permissão para excluir pontos de atendimento.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.service_point_employees a
     WHERE a.service_point_id = v_point.id
       AND a.work_date = public.service_point_today()
       AND a.status = 'active'
  ) THEN
    RAISE EXCEPTION 'Este ponto está ocupado hoje. Libere ou desative antes de excluir.';
  END IF;
  DELETE FROM public.service_points WHERE id = v_point.id;
END;
$$;

-- Pausa temporária: começa sem liberar o PA e sem chamar
-- ninguém. Só quem bateu entrada e está trabalhando.
CREATE OR REPLACE FUNCTION public.temporary_pause_start(
  p_company_id UUID,
  p_employee_id UUID DEFAULT NULL,
  p_reason TEXT DEFAULT NULL)
RETURNS public.employee_temporary_pauses
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_employee UUID;
  v_today DATE := public.service_point_today();
  v_state TEXT;
  v_result public.employee_temporary_pauses%ROWTYPE;
BEGIN
  v_employee := public.service_point_resolve_employee(p_company_id, p_employee_id);
  v_state := public.service_point_clock_state(v_employee, v_today);
  IF v_state <> 'working' THEN
    RAISE EXCEPTION 'Pausa temporária só depois de bater a entrada e fora do intervalo.';
  END IF;

  SELECT * INTO v_result FROM public.employee_temporary_pauses
   WHERE employee_id = v_employee AND work_date = v_today AND ended_at IS NULL;
  IF FOUND THEN RETURN v_result; END IF;

  BEGIN
    INSERT INTO public.employee_temporary_pauses
      (company_id, employee_id, work_date, reason, created_by)
    VALUES
      (p_company_id, v_employee, v_today,
       nullif(trim(coalesce(p_reason, '')), ''), auth.uid())
    RETURNING * INTO v_result;
  EXCEPTION WHEN unique_violation THEN
    SELECT * INTO v_result FROM public.employee_temporary_pauses
     WHERE employee_id = v_employee AND work_date = v_today AND ended_at IS NULL;
  END;
  RETURN v_result;
END;
$$;

-- ------------------------------------------------------------------
-- 4) Chamadas do painel (interno + RPCs manuais + trigger)
-- ------------------------------------------------------------------
-- Grava a chamada de UM booking para o PA atual do funcionário.
-- Sem PA ativo hoje, retorna NULL (quem chama decide se isso é
-- erro — manual — ou só não chama — automática).
CREATE OR REPLACE FUNCTION public.call_panel_do_call_booking(
  p_booking_id UUID, p_origin TEXT, p_called_by UUID DEFAULT NULL)
RETURNS public.service_calls
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_assignment public.service_point_employees%ROWTYPE;
  v_client_name TEXT;
  v_result public.service_calls%ROWTYPE;
BEGIN
  SELECT * INTO v_booking FROM public.bookings WHERE id = p_booking_id;
  IF NOT FOUND OR v_booking.employee_id IS NULL THEN RETURN NULL; END IF;

  SELECT * INTO v_assignment
    FROM public.service_point_employees
   WHERE employee_id = v_booking.employee_id
     AND work_date = public.service_point_today()
     AND status = 'active';
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT c.name INTO v_client_name
    FROM public.clients c WHERE c.id = v_booking.client_id;

  -- A chamada anterior do funcionário sai de destaque, mas fica
  -- no histórico do painel; rechamar o mesmo cliente também.
  UPDATE public.service_calls
     SET status = 'superseded'
   WHERE company_id = v_booking.company_id
     AND employee_id = v_booking.employee_id
     AND status = 'called';

  INSERT INTO public.service_calls
    (company_id, booking_id, employee_id, service_point_id,
     service_point_name, client_name, attendance_code,
     work_date, origin, called_by)
  VALUES
    (v_booking.company_id, v_booking.id, v_booking.employee_id,
     v_assignment.service_point_id, v_assignment.service_point_name,
     v_client_name, nullif(trim(coalesce(v_booking.attendance_code, '')), ''),
     public.service_point_today(), p_origin, p_called_by)
  RETURNING * INTO v_result;
  RETURN v_result;
END;
$$;

-- Próximo da fila do funcionário: presença registrada, ainda não
-- chamado nem atendido, hoje, ordem de horário e de chegada.
CREATE OR REPLACE FUNCTION public.call_panel_next_booking(
  p_company UUID, p_employee UUID)
RETURNS UUID
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT b.id
    FROM public.bookings b
   WHERE b.company_id = p_company
     AND b.employee_id = p_employee
     AND b.booking_date = public.service_point_today()
     AND b.checked_in_at IS NOT NULL
     AND lower(coalesce(b.booking_status::text, '')) IN ('pending', 'confirmed')
     AND NOT EXISTS (
       SELECT 1 FROM public.service_calls cc
        WHERE cc.booking_id = b.id
          AND cc.work_date = public.service_point_today()
     )
   ORDER BY b.booking_time NULLS LAST, b.checked_in_at, b.created_at
   LIMIT 1;
$$;

-- Chamada automática (uso interno): só com painel ligado, PA
-- ocupado pelo funcionário e fora de pausa temporária.
CREATE OR REPLACE FUNCTION public.call_panel_maybe_call_next(
  p_company UUID, p_employee UUID)
RETURNS public.service_calls
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_next UUID;
BEGIN
  IF p_employee IS NULL OR NOT public.call_panel_enabled(p_company) THEN
    RETURN NULL;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.employee_temporary_pauses tp
     WHERE tp.employee_id = p_employee
       AND tp.work_date = public.service_point_today()
       AND tp.ended_at IS NULL
  ) THEN
    RETURN NULL;
  END IF;
  v_next := public.call_panel_next_booking(p_company, p_employee);
  IF v_next IS NULL THEN RETURN NULL; END IF;
  RETURN public.call_panel_do_call_booking(v_next, 'auto', NULL);
END;
$$;

-- Encerrar a pausa temporária. Se o atendimento terminou durante
-- a pausa e há cliente esperando, o próximo é chamado agora
-- (painel ligado). O PA nunca foi liberado pela pausa.
CREATE OR REPLACE FUNCTION public.temporary_pause_end(
  p_company_id UUID, p_employee_id UUID DEFAULT NULL)
RETURNS INT
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_employee UUID;
  v_count INT;
BEGIN
  v_employee := public.service_point_resolve_employee(p_company_id, p_employee_id);
  UPDATE public.employee_temporary_pauses
     SET ended_at = now(), ended_by = auth.uid(), updated_at = now()
   WHERE employee_id = v_employee
     AND work_date = public.service_point_today()
     AND ended_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count > 0 THEN
    BEGIN
      PERFORM public.call_panel_maybe_call_next(p_company_id, v_employee);
    EXCEPTION WHEN OTHERS THEN
      NULL; -- voltar da pausa nunca trava por causa do painel
    END;
  END IF;
  RETURN v_count;
END;
$$;

-- "Chamar próximo" manual (funcionário ou gestor). Funciona
-- mesmo com o painel desligado na configuração — quem chamou
-- na mão decidiu; a configuração só governa a automática.
-- Em pausa temporária a manual também é permitida (decisão de
-- quem chamou); a pausa trava só a automática.
CREATE OR REPLACE FUNCTION public.call_panel_call_next(
  p_company_id UUID, p_employee_id UUID DEFAULT NULL)
RETURNS public.service_calls
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_employee UUID;
  v_next UUID;
  v_result public.service_calls%ROWTYPE;
BEGIN
  v_employee := public.service_point_resolve_employee(p_company_id, p_employee_id);
  IF NOT EXISTS (
    SELECT 1 FROM public.service_point_employees a
     WHERE a.employee_id = v_employee
       AND a.work_date = public.service_point_today()
       AND a.status = 'active'
  ) THEN
    RAISE EXCEPTION 'Escolha um ponto de atendimento antes de chamar o próximo cliente.';
  END IF;
  v_next := public.call_panel_next_booking(p_company_id, v_employee);
  IF v_next IS NULL THEN
    RAISE EXCEPTION 'Nenhum cliente aguardando na fila (com chegada registrada).';
  END IF;
  v_result := public.call_panel_do_call_booking(v_next, 'manual', auth.uid());
  RETURN v_result;
END;
$$;

-- "Chamar este cliente" manual: o funcionário do agendamento ou
-- um gestor. Não exige chegada registrada (é chamada decidida
-- na mão, ex. recepção chamando quem acabou de chegar), mas
-- exige PA ativo do funcionário e agendamento ainda aberto.
CREATE OR REPLACE FUNCTION public.call_panel_call_booking(p_booking_id UUID)
RETURNS public.service_calls
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_result public.service_calls%ROWTYPE;
BEGIN
  SELECT * INTO v_booking FROM public.bookings WHERE id = p_booking_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Agendamento não encontrado.';
  END IF;
  IF v_booking.employee_id IS NULL THEN
    RAISE EXCEPTION 'Agendamento sem funcionário: não há para qual ponto chamar.';
  END IF;
  PERFORM public.service_point_resolve_employee(
    v_booking.company_id, v_booking.employee_id);
  IF lower(coalesce(v_booking.booking_status::text, ''))
       NOT IN ('pending', 'confirmed') THEN
    RAISE EXCEPTION 'Só dá para chamar cliente de agendamento ainda aberto.';
  END IF;
  v_result := public.call_panel_do_call_booking(
    p_booking_id, 'manual', auth.uid());
  IF v_result.id IS NULL THEN
    RAISE EXCEPTION 'O funcionário ainda não escolheu um ponto de atendimento hoje.';
  END IF;
  RETURN v_result;
END;
$$;

-- Procedimento finalizado -> chama o próximo da fila do
-- funcionário para o PA atual dele. Nunca derruba a conclusão
-- do agendamento (comissão/comprovação da 2294 vêm antes).
CREATE OR REPLACE FUNCTION public.call_panel_on_booking_completed()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old_status TEXT := CASE WHEN TG_OP = 'UPDATE'
    THEN lower(coalesce(OLD.booking_status::text, '')) ELSE '' END;
BEGIN
  IF lower(coalesce(NEW.booking_status::text, '')) = 'completed'
     AND v_old_status <> 'completed'
     AND NEW.employee_id IS NOT NULL
     AND NEW.booking_date = public.service_point_today() THEN
    BEGIN
      PERFORM public.call_panel_maybe_call_next(NEW.company_id, NEW.employee_id);
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_call_panel_on_completed ON public.bookings;
CREATE TRIGGER trg_call_panel_on_completed
  AFTER INSERT OR UPDATE OF booking_status ON public.bookings
  FOR EACH ROW EXECUTE FUNCTION public.call_panel_on_booking_completed();

-- ------------------------------------------------------------------
-- 5) RLS e grants (padrão 2292/2293/2294)
-- Leitura para membros da empresa — é assim que a TV do painel,
-- logada numa conta da empresa, lê só a própria empresa.
-- Cadastro de PA e liga/desliga do painel: só gestor.
-- Ocupação, pausa e chamadas: escrita só pelas RPCs/triggers.
-- ------------------------------------------------------------------
ALTER TABLE public.service_points ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_call_panel_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_point_employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_temporary_pauses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_calls ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS service_points_read ON public.service_points;
CREATE POLICY service_points_read ON public.service_points
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));
DROP POLICY IF EXISTS service_points_manage ON public.service_points;
CREATE POLICY service_points_manage ON public.service_points
  FOR ALL TO authenticated
  USING (public.service_point_can_manage(company_id))
  WITH CHECK (public.service_point_can_manage(company_id));

DROP POLICY IF EXISTS call_panel_settings_read ON public.company_call_panel_settings;
CREATE POLICY call_panel_settings_read ON public.company_call_panel_settings
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));
DROP POLICY IF EXISTS call_panel_settings_manage ON public.company_call_panel_settings;
CREATE POLICY call_panel_settings_manage ON public.company_call_panel_settings
  FOR ALL TO authenticated
  USING (public.service_point_can_manage(company_id))
  WITH CHECK (public.service_point_can_manage(company_id));

DROP POLICY IF EXISTS assignments_read ON public.service_point_employees;
CREATE POLICY assignments_read ON public.service_point_employees
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));

DROP POLICY IF EXISTS temporary_pauses_read ON public.employee_temporary_pauses;
CREATE POLICY temporary_pauses_read ON public.employee_temporary_pauses
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));

DROP POLICY IF EXISTS service_calls_read ON public.service_calls;
CREATE POLICY service_calls_read ON public.service_calls
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));

GRANT SELECT ON public.service_points,
  public.company_call_panel_settings,
  public.service_point_employees,
  public.employee_temporary_pauses,
  public.service_calls TO authenticated;
-- Sem DELETE direto: excluir PA é só pela RPC service_point_delete,
-- que trava se o PA estiver ocupado hoje.
GRANT INSERT, UPDATE ON public.service_points TO authenticated;
GRANT INSERT, UPDATE ON public.company_call_panel_settings TO authenticated;
GRANT ALL ON public.service_points,
  public.company_call_panel_settings,
  public.service_point_employees,
  public.employee_temporary_pauses,
  public.service_calls TO service_role;

REVOKE ALL ON FUNCTION public.service_point_do_release(UUID, DATE, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.service_point_sync_with_clock(UUID, UUID, DATE) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.call_panel_do_call_booking(UUID, TEXT, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.call_panel_maybe_call_next(UUID, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.service_point_resolve_employee(UUID, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.service_point_today() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.call_panel_enabled(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.call_panel_next_booking(UUID, UUID) FROM PUBLIC;
-- can_manage aparece nas policies de RLS (executa como o usuário
-- logado), então authenticated precisa poder executar.
REVOKE ALL ON FUNCTION public.service_point_can_manage(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.service_point_can_manage(UUID) TO authenticated;

GRANT EXECUTE ON FUNCTION public.service_point_claim(UUID, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.service_point_release(UUID, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.service_point_delete(UUID, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.temporary_pause_start(UUID, UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.temporary_pause_end(UUID, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.call_panel_call_next(UUID, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.call_panel_call_booking(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.service_point_clock_state(UUID, DATE) TO authenticated;

NOTIFY pgrst, 'reload schema';
