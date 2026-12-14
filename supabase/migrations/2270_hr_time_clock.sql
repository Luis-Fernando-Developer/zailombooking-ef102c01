-- =====================================================================
-- 2270: PONTO REAL (quiosque selfie + PIN) — MVP
-- Desenho aprovado pelo Luis em 14/12/2026
-- (fluxo-ponto-quiosque-booking.md). Deploy manual via Supabase SQL
-- editor (NÃO aplicar pelo app). Não usar NULLS NOT DISTINCT nem
-- security_invoker em views (o SQL Editor rejeita ambos, erro 42601).
--
-- COMO FUNCIONA
--   - O tablet NÃO guarda sessão do gestor. Cada aparelho tem um token
--     próprio (criado no painel, mostrado uma única vez, guardado aqui
--     só como hash sha256). O quiosque chama a Edge Function
--     `time-clock-kiosk` (verify_jwt=false), que valida o token, o PIN
--     e a selfie e registra o ponto com horário do SERVIDOR.
--   - PIN guardado com hash bcrypt (pgcrypto), nunca em texto puro,
--     com trava após 5 tentativas erradas (15 minutos).
--   - Registro de ponto é IMUTÁVEL: ninguém edita/apaga a linha. O
--     gestor corrige/anula/adiciona via hr_time_clock_adjustments,
--     sempre com motivo; o valor efetivo sai da view
--     hr_time_clock_effective_punches.
--   - Sequência validada no banco (hr_time_clock_register_punch):
--     entrada → início de intervalo → retorno → saída. Se a jornada
--     esperada (schedule_entries) não tem intervalo, pula para saída.
--   - Resumo diário (hr_time_clock_daily_summaries) calculado dos
--     registros efetivos + jornada esperada + regra de hora extra do
--     setor (2269): horas trabalhadas, intervalo, atraso, saída
--     antecipada, hora extra (dinheiro ou banco) e falta. Dia
--     incompleto fica 'incomplete' — nunca vira salário em silêncio.
--   - Fechamento de período trava registros e ajustes daquelas datas;
--     reabertura também fica registrada.
--   - Selfies em bucket privado `time-clock-selfies`; só gestor com
--     hr.manage_attendance (ou dono/admin) lê. Upload só via Edge
--     Function (service_role).
--   - Fuso do dia de trabalho: America/Sao_Paulo (MVP; turno que vira
--     a meia-noite fica para ajuste do gestor — ver relatório).
--   - Só colaboradores 'fixo' batem ponto (autônomo recebe por repasse).
--
-- O QUE ESTA MIGRATION NÃO FAZ
--   - Não cria segunda folha: o resumo alimenta as regras da base de
--     RH (2269); holerite/folha processada continuam para depois.
--   - Sem reconhecimento facial, sem registro pelo celular do
--     colaborador, sem fila offline e sem leitor de digital (fases
--     seguintes do desenho).
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- ---------------------------------------------------------------------
-- 1) Aparelhos de ponto (tablet/celular na entrada)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.hr_time_clock_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  token_hash TEXT NOT NULL UNIQUE,
  is_active BOOLEAN NOT NULL DEFAULT true,
  last_seen_at TIMESTAMPTZ,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_time_clock_devices_company
  ON public.hr_time_clock_devices(company_id, is_active);

-- ---------------------------------------------------------------------
-- 2) PIN pessoal do colaborador (hash bcrypt, tentativas limitadas)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.hr_time_clock_pins (
  employee_id UUID PRIMARY KEY REFERENCES public.employees(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  pin_hash TEXT NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  updated_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_time_clock_pins_company
  ON public.hr_time_clock_pins(company_id);

-- ---------------------------------------------------------------------
-- 3) Registros de ponto (imutáveis; correção só via ajustes)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.hr_time_clock_punches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  device_id UUID REFERENCES public.hr_time_clock_devices(id) ON DELETE SET NULL,
  punch_type TEXT NOT NULL CHECK (punch_type IN ('clock_in', 'break_start', 'break_end', 'clock_out')),
  punched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  work_date DATE NOT NULL,
  selfie_path TEXT,
  source TEXT NOT NULL DEFAULT 'kiosk' CHECK (source IN ('kiosk', 'manual')),
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (employee_id, work_date, punch_type)
);
CREATE INDEX IF NOT EXISTS idx_time_clock_punches_company_date
  ON public.hr_time_clock_punches(company_id, work_date);
CREATE INDEX IF NOT EXISTS idx_time_clock_punches_employee_date
  ON public.hr_time_clock_punches(employee_id, work_date);

-- ---------------------------------------------------------------------
-- 4) Ajustes do gestor (trilha de auditoria; original nunca é apagado)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.hr_time_clock_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  work_date DATE NOT NULL,
  punch_id UUID REFERENCES public.hr_time_clock_punches(id) ON DELETE SET NULL,
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('correct_time', 'add_punch', 'void_punch')),
  punch_type TEXT NOT NULL CHECK (punch_type IN ('clock_in', 'break_start', 'break_end', 'clock_out')),
  original_punched_at TIMESTAMPTZ,
  corrected_punched_at TIMESTAMPTZ,
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 3),
  created_by UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_time_clock_adjustments_company_date
  ON public.hr_time_clock_adjustments(company_id, work_date);
CREATE INDEX IF NOT EXISTS idx_time_clock_adjustments_punch
  ON public.hr_time_clock_adjustments(punch_id, created_at DESC);

-- ---------------------------------------------------------------------
-- 5) Fechamento / reabertura de período (histórico completo)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.hr_time_clock_period_closures (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL CHECK (period_end >= period_start),
  action TEXT NOT NULL CHECK (action IN ('close', 'reopen')),
  reason TEXT,
  created_by UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_time_clock_closures_company
  ON public.hr_time_clock_period_closures(company_id, period_start, period_end, created_at DESC);

-- ---------------------------------------------------------------------
-- 6) Resumo diário (calculado; alimenta jornada/hora extra/banco)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.hr_time_clock_daily_summaries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  work_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('complete', 'incomplete', 'absent', 'day_off', 'awaiting', 'no_schedule')),
  clock_in_at TIMESTAMPTZ,
  break_start_at TIMESTAMPTZ,
  break_end_at TIMESTAMPTZ,
  clock_out_at TIMESTAMPTZ,
  worked_minutes INTEGER,
  break_minutes INTEGER,
  expected_minutes INTEGER,
  late_minutes INTEGER NOT NULL DEFAULT 0,
  early_leave_minutes INTEGER NOT NULL DEFAULT 0,
  overtime_minutes INTEGER NOT NULL DEFAULT 0,
  overtime_pay_mode TEXT CHECK (overtime_pay_mode IS NULL OR overtime_pay_mode IN ('money', 'bank')),
  is_complete BOOLEAN NOT NULL DEFAULT false,
  is_absent BOOLEAN NOT NULL DEFAULT false,
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (employee_id, work_date)
);
CREATE INDEX IF NOT EXISTS idx_time_clock_summaries_company_date
  ON public.hr_time_clock_daily_summaries(company_id, work_date);

-- ---------------------------------------------------------------------
-- 7) Helpers de permissão / período / jornada esperada
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hr_time_clock_can_manage(p_company_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.user_has_company_permission(p_company_id, 'hr.manage_attendance')
      OR public.user_has_company_permission(p_company_id, 'hr.manage_employees')
      OR public.user_can_admin_company_org(auth.uid(), p_company_id);
$$;

CREATE OR REPLACE FUNCTION public.hr_time_clock_can_view(p_company_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.user_has_company_permission(p_company_id, 'hr.view')
      OR public.hr_time_clock_can_manage(p_company_id);
$$;

CREATE OR REPLACE FUNCTION public.hr_time_clock_is_period_closed(p_company_id UUID, p_date DATE)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE((
    SELECT c.action = 'close'
    FROM public.hr_time_clock_period_closures c
    WHERE c.company_id = p_company_id
      AND p_date BETWEEN c.period_start AND c.period_end
    ORDER BY c.created_at DESC
    LIMIT 1
  ), false);
$$;

-- Jornada esperada do dia a partir da escala existente (schedule_entries).
-- Prefere escala aprovada; entry_type 'T' = dia de trabalho, demais = folga.
CREATE OR REPLACE FUNCTION public.hr_time_clock_expected(p_employee_id UUID, p_date DATE)
RETURNS TABLE (
  entry_type TEXT,
  start_time TIME,
  end_time TIME,
  break_start TIME,
  break_end TIME
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT se.entry_type::text, se.start_time, se.end_time, se.break_start, se.break_end
  FROM public.schedule_entries se
  JOIN public.schedules s ON s.id = se.schedule_id
  WHERE se.employee_id = p_employee_id
    AND se.entry_date = p_date
  ORDER BY (s.status IN ('approved', 'partially_approved')) DESC, s.created_at DESC
  LIMIT 1;
$$;

-- Próxima ação válida do dia (sequência do desenho aprovado).
-- Retorna 'clock_in' | 'break_start' | 'break_end' | 'clock_out' | 'done'.
CREATE OR REPLACE FUNCTION public.hr_time_clock_next_action(p_employee_id UUID, p_work_date DATE)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_has_break BOOLEAN := true;
  v_types TEXT[];
  v_exp RECORD;
BEGIN
  SELECT * INTO v_exp FROM public.hr_time_clock_expected(p_employee_id, p_work_date);
  IF FOUND AND v_exp.entry_type = 'T' THEN
    v_has_break := v_exp.break_start IS NOT NULL AND v_exp.break_end IS NOT NULL;
  END IF;

  SELECT COALESCE(array_agg(p.punch_type), '{}') INTO v_types
  FROM public.hr_time_clock_punches p
  LEFT JOIN LATERAL (
    SELECT a.adjustment_type
    FROM public.hr_time_clock_adjustments a
    WHERE a.punch_id = p.id
      AND a.adjustment_type IN ('void_punch', 'correct_time')
    ORDER BY a.created_at DESC
    LIMIT 1
  ) adj ON true
  WHERE p.employee_id = p_employee_id
    AND p.work_date = p_work_date
    AND COALESCE(adj.adjustment_type, '') <> 'void_punch';

  IF NOT ('clock_in' = ANY (v_types)) THEN RETURN 'clock_in'; END IF;
  IF v_has_break AND NOT ('break_start' = ANY (v_types)) THEN RETURN 'break_start'; END IF;
  IF v_has_break AND NOT ('break_end' = ANY (v_types)) THEN RETURN 'break_end'; END IF;
  IF NOT ('clock_out' = ANY (v_types)) THEN RETURN 'clock_out'; END IF;
  RETURN 'done';
END;
$$;

-- ---------------------------------------------------------------------
-- 8) View de registros efetivos (original + último ajuste aplicado).
--    Filtro de acesso embutido na definição (sem security_invoker).
--    Uso interno (Edge Function/resumo) lê as tabelas base, não a view.
-- ---------------------------------------------------------------------
CREATE OR REPLACE VIEW public.hr_time_clock_effective_punches AS
SELECT
  p.id,
  p.company_id,
  p.employee_id,
  p.device_id,
  p.punch_type,
  p.punched_at AS original_punched_at,
  COALESCE(adj.corrected_punched_at, p.punched_at) AS effective_punched_at,
  (adj.adjustment_type = 'void_punch') AS is_voided,
  adj.id AS last_adjustment_id,
  adj.reason AS last_adjustment_reason,
  p.work_date,
  p.selfie_path,
  p.source,
  p.created_by,
  p.created_at
FROM public.hr_time_clock_punches p
LEFT JOIN LATERAL (
  SELECT a.id, a.adjustment_type, a.corrected_punched_at, a.reason
  FROM public.hr_time_clock_adjustments a
  WHERE a.punch_id = p.id
    AND a.adjustment_type IN ('void_punch', 'correct_time')
  ORDER BY a.created_at DESC
  LIMIT 1
) adj ON true
WHERE public.hr_time_clock_can_view(p.company_id)
   OR EXISTS (
     SELECT 1 FROM public.employees e
     WHERE e.id = p.employee_id AND e.user_id = auth.uid()
   );

-- ---------------------------------------------------------------------
-- 9) Resumo diário: recalcula um dia a partir dos registros efetivos,
--    da jornada esperada e da regra de hora extra do setor (2269).
--    Tolerância de 5 min para atraso/saída antecipada. Dia incompleto
--    não gera horas trabalhadas (nunca vira salário em silêncio).
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hr_time_clock_refresh_summary_day(p_employee_id UUID, p_work_date DATE)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company_id UUID;
  v_today DATE := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_exp RECORD;
  v_has_expected BOOLEAN := false;
  v_in TIMESTAMPTZ; v_bs TIMESTAMPTZ; v_be TIMESTAMPTZ; v_out TIMESTAMPTZ;
  v_expected_minutes INTEGER;
  v_worked INTEGER; v_break INTEGER;
  v_late INTEGER := 0; v_early INTEGER := 0; v_overtime INTEGER := 0;
  v_pay_mode TEXT;
  v_status TEXT;
  v_complete BOOLEAN := false;
  v_absent BOOLEAN := false;
  r RECORD;
BEGIN
  SELECT company_id INTO v_company_id FROM public.employees WHERE id = p_employee_id;
  IF v_company_id IS NULL THEN RETURN; END IF;

  SELECT * INTO v_exp FROM public.hr_time_clock_expected(p_employee_id, p_work_date);
  v_has_expected := FOUND AND v_exp.entry_type = 'T'
    AND v_exp.start_time IS NOT NULL AND v_exp.end_time IS NOT NULL;

  FOR r IN
    SELECT p.punch_type,
           COALESCE(adj.corrected_punched_at, p.punched_at) AS eff_at,
           COALESCE(adj.adjustment_type, '') = 'void_punch' AS voided
    FROM public.hr_time_clock_punches p
    LEFT JOIN LATERAL (
      SELECT a.adjustment_type, a.corrected_punched_at
      FROM public.hr_time_clock_adjustments a
      WHERE a.punch_id = p.id
        AND a.adjustment_type IN ('void_punch', 'correct_time')
      ORDER BY a.created_at DESC
      LIMIT 1
    ) adj ON true
    WHERE p.employee_id = p_employee_id AND p.work_date = p_work_date
  LOOP
    IF r.voided THEN CONTINUE; END IF;
    IF r.punch_type = 'clock_in' THEN v_in := r.eff_at;
    ELSIF r.punch_type = 'break_start' THEN v_bs := r.eff_at;
    ELSIF r.punch_type = 'break_end' THEN v_be := r.eff_at;
    ELSIF r.punch_type = 'clock_out' THEN v_out := r.eff_at;
    END IF;
  END LOOP;

  IF v_has_expected THEN
    v_expected_minutes := GREATEST(0,
      (EXTRACT(EPOCH FROM (v_exp.end_time - v_exp.start_time)) / 60)::int
      - CASE WHEN v_exp.break_start IS NOT NULL AND v_exp.break_end IS NOT NULL
             THEN (EXTRACT(EPOCH FROM (v_exp.break_end - v_exp.break_start)) / 60)::int
             ELSE 0 END);
  END IF;

  v_complete := v_in IS NOT NULL AND v_out IS NOT NULL
    AND (v_bs IS NULL OR v_be IS NOT NULL);

  IF v_complete THEN
    v_break := CASE WHEN v_bs IS NOT NULL AND v_be IS NOT NULL
                    THEN GREATEST(0, (EXTRACT(EPOCH FROM (v_be - v_bs)) / 60)::int)
                    ELSE 0 END;
    v_worked := GREATEST(0,
      (EXTRACT(EPOCH FROM (v_out - v_in)) / 60)::int - v_break);
    IF v_has_expected THEN
      v_late := GREATEST(0,
        (EXTRACT(EPOCH FROM (
          v_in - ((p_work_date + v_exp.start_time) AT TIME ZONE 'America/Sao_Paulo')
        )) / 60)::int - 5);
      v_early := GREATEST(0,
        (EXTRACT(EPOCH FROM (
          ((p_work_date + v_exp.end_time) AT TIME ZONE 'America/Sao_Paulo') - v_out
        )) / 60)::int - 5);
      v_overtime := GREATEST(0, v_worked - v_expected_minutes);
      IF v_overtime > 0 THEN
        SELECT COALESCE(otr.pay_mode, 'money') INTO v_pay_mode
        FROM public.employees e
        LEFT JOIN public.company_groups g ON g.id = e.org_group_id
        LEFT JOIN public.company_overtime_rules otr
          ON otr.company_id = e.company_id AND otr.sector_id = g.sector_id
        WHERE e.id = p_employee_id;
        v_pay_mode := COALESCE(v_pay_mode, 'money');
      END IF;
    END IF;
  END IF;

  IF v_in IS NULL AND v_out IS NULL AND v_bs IS NULL AND v_be IS NULL THEN
    IF NOT v_has_expected THEN
      v_status := 'day_off';
    ELSIF p_work_date < v_today THEN
      v_status := 'absent';
      v_absent := true;
    ELSE
      v_status := 'awaiting';
    END IF;
  ELSIF v_complete THEN
    v_status := CASE WHEN v_has_expected THEN 'complete' ELSE 'no_schedule' END;
  ELSE
    v_status := 'incomplete';
  END IF;

  INSERT INTO public.hr_time_clock_daily_summaries (
    company_id, employee_id, work_date, status,
    clock_in_at, break_start_at, break_end_at, clock_out_at,
    worked_minutes, break_minutes, expected_minutes,
    late_minutes, early_leave_minutes, overtime_minutes, overtime_pay_mode,
    is_complete, is_absent, refreshed_at
  ) VALUES (
    v_company_id, p_employee_id, p_work_date, v_status,
    v_in, v_bs, v_be, v_out,
    CASE WHEN v_complete THEN v_worked END,
    CASE WHEN v_complete THEN v_break END,
    v_expected_minutes,
    v_late, v_early, v_overtime, v_pay_mode,
    v_complete, v_absent, now()
  )
  ON CONFLICT (employee_id, work_date) DO UPDATE SET
    status = EXCLUDED.status,
    clock_in_at = EXCLUDED.clock_in_at,
    break_start_at = EXCLUDED.break_start_at,
    break_end_at = EXCLUDED.break_end_at,
    clock_out_at = EXCLUDED.clock_out_at,
    worked_minutes = EXCLUDED.worked_minutes,
    break_minutes = EXCLUDED.break_minutes,
    expected_minutes = EXCLUDED.expected_minutes,
    late_minutes = EXCLUDED.late_minutes,
    early_leave_minutes = EXCLUDED.early_leave_minutes,
    overtime_minutes = EXCLUDED.overtime_minutes,
    overtime_pay_mode = EXCLUDED.overtime_pay_mode,
    is_complete = EXCLUDED.is_complete,
    is_absent = EXCLUDED.is_absent,
    refreshed_at = now();
END;
$$;

-- Recalcula o resumo de todos os fixos ativos no período (gestor).
CREATE OR REPLACE FUNCTION public.hr_time_clock_refresh_summaries(
  p_company_id UUID, p_start DATE, p_end DATE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count INTEGER := 0;
  r RECORD;
  d DATE;
BEGIN
  IF NOT public.hr_time_clock_can_manage(p_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para recalcular o resumo de ponto.';
  END IF;
  IF p_end < p_start OR p_end - p_start > 92 THEN
    RAISE EXCEPTION 'Período inválido (máximo de 93 dias).';
  END IF;
  FOR r IN
    SELECT id FROM public.employees
    WHERE company_id = p_company_id AND employee_type = 'fixo' AND is_active IS NOT FALSE
  LOOP
    d := p_start;
    WHILE d <= p_end LOOP
      PERFORM public.hr_time_clock_refresh_summary_day(r.id, d);
      v_count := v_count + 1;
      d := d + 1;
    END LOOP;
  END LOOP;
  RETURN jsonb_build_object('company_id', p_company_id, 'days_refreshed', v_count);
END;
$$;

-- ---------------------------------------------------------------------
-- 10) PIN: definir (gestor) e verificar (só Edge Function/service_role)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hr_time_clock_set_pin(p_employee_id UUID, p_pin TEXT)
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
    RAISE EXCEPTION 'Colaborador não encontrado.';
  END IF;
  IF NOT public.hr_time_clock_can_manage(v_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para definir o PIN de ponto.';
  END IF;
  IF p_pin IS NULL OR p_pin !~ '^[0-9]{4,8}$' THEN
    RAISE EXCEPTION 'O PIN deve ter de 4 a 8 dígitos.';
  END IF;
  INSERT INTO public.hr_time_clock_pins (employee_id, company_id, pin_hash, failed_attempts, locked_until, updated_by, updated_at)
  VALUES (p_employee_id, v_company_id, extensions.crypt(p_pin, extensions.gen_salt('bf')), 0, NULL, auth.uid(), now())
  ON CONFLICT (employee_id) DO UPDATE SET
    pin_hash = EXCLUDED.pin_hash,
    failed_attempts = 0,
    locked_until = NULL,
    updated_by = auth.uid(),
    updated_at = now();
  RETURN jsonb_build_object('employee_id', p_employee_id, 'pin_set', true);
END;
$$;

-- Estado dos PINs para o painel (nunca expõe o hash).
CREATE OR REPLACE FUNCTION public.hr_time_clock_pin_status(p_company_id UUID)
RETURNS TABLE (employee_id UUID, has_pin BOOLEAN, locked_until TIMESTAMPTZ)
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
    SELECT e.id, p.employee_id IS NOT NULL, p.locked_until
    FROM public.employees e
    LEFT JOIN public.hr_time_clock_pins p ON p.employee_id = e.id
    WHERE e.company_id = p_company_id AND e.employee_type = 'fixo';
END;
$$;

-- Verificação com trava: 5 erros = 15 minutos bloqueado.
-- Chamada SOMENTE pela Edge Function (service_role).
CREATE OR REPLACE FUNCTION public.hr_time_clock_verify_pin(p_employee_id UUID, p_pin TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.hr_time_clock_pins%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.hr_time_clock_pins
  WHERE employee_id = p_employee_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'no_pin');
  END IF;
  IF v_row.locked_until IS NOT NULL AND v_row.locked_until > now() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'pin_locked', 'locked_until', v_row.locked_until);
  END IF;
  IF extensions.crypt(COALESCE(p_pin, ''), v_row.pin_hash) = v_row.pin_hash THEN
    UPDATE public.hr_time_clock_pins
    SET failed_attempts = 0, locked_until = NULL, updated_at = now()
    WHERE employee_id = p_employee_id;
    RETURN jsonb_build_object('ok', true);
  END IF;
  UPDATE public.hr_time_clock_pins
  SET failed_attempts = failed_attempts + 1,
      locked_until = CASE WHEN failed_attempts + 1 >= 5
                          THEN now() + interval '15 minutes' END,
      updated_at = now()
  WHERE employee_id = p_employee_id
  RETURNING failed_attempts, locked_until INTO v_row.failed_attempts, v_row.locked_until;
  RETURN jsonb_build_object(
    'ok', false,
    'error', CASE WHEN v_row.locked_until IS NOT NULL THEN 'pin_locked' ELSE 'invalid_pin' END,
    'attempts_left', GREATEST(0, 5 - v_row.failed_attempts),
    'locked_until', v_row.locked_until
  );
END;
$$;

-- ---------------------------------------------------------------------
-- 11) Aparelhos: criar (token mostrado uma vez), rotacionar, ativar
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hr_time_clock_create_device(p_company_id UUID, p_name TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_token TEXT := 'zlm_ponto_' || encode(extensions.gen_random_bytes(24), 'hex');
  v_id UUID;
BEGIN
  IF NOT public.hr_time_clock_can_manage(p_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para criar aparelho de ponto.';
  END IF;
  IF p_name IS NULL OR length(trim(p_name)) < 1 THEN
    RAISE EXCEPTION 'Informe o nome do aparelho (ex.: Recepção).';
  END IF;
  INSERT INTO public.hr_time_clock_devices (company_id, name, token_hash, created_by)
  VALUES (p_company_id, trim(p_name),
          encode(extensions.digest(v_token, 'sha256'), 'hex'), auth.uid())
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('device_id', v_id, 'device_token', v_token);
END;
$$;

CREATE OR REPLACE FUNCTION public.hr_time_clock_rotate_device(p_device_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company_id UUID;
  v_token TEXT := 'zlm_ponto_' || encode(extensions.gen_random_bytes(24), 'hex');
BEGIN
  SELECT company_id INTO v_company_id
  FROM public.hr_time_clock_devices WHERE id = p_device_id;
  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'Aparelho não encontrado.';
  END IF;
  IF NOT public.hr_time_clock_can_manage(v_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para rotacionar o token do aparelho.';
  END IF;
  UPDATE public.hr_time_clock_devices
  SET token_hash = encode(extensions.digest(v_token, 'sha256'), 'hex'),
      is_active = true, updated_at = now()
  WHERE id = p_device_id;
  RETURN jsonb_build_object('device_id', p_device_id, 'device_token', v_token);
END;
$$;

-- ---------------------------------------------------------------------
-- 12) Registro do ponto (só Edge Function/service_role): sequência,
--     trava de toque duplo, período fechado e horário do servidor.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hr_time_clock_register_punch(
  p_device_id UUID,
  p_employee_id UUID,
  p_selfie_path TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_device public.hr_time_clock_devices%ROWTYPE;
  v_employee RECORD;
  v_work_date DATE := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_next TEXT;
  v_punch public.hr_time_clock_punches%ROWTYPE;
  v_last_at TIMESTAMPTZ;
BEGIN
  SELECT * INTO v_device FROM public.hr_time_clock_devices WHERE id = p_device_id;
  IF NOT FOUND OR NOT v_device.is_active THEN
    RETURN jsonb_build_object('ok', false, 'error', 'device_inactive');
  END IF;

  SELECT id, company_id, name, employee_type, is_active INTO v_employee
  FROM public.employees WHERE id = p_employee_id;
  IF NOT FOUND OR v_employee.company_id <> v_device.company_id
     OR v_employee.employee_type <> 'fixo' OR v_employee.is_active IS FALSE THEN
    RETURN jsonb_build_object('ok', false, 'error', 'employee_not_found');
  END IF;

  IF p_selfie_path IS NULL OR length(trim(p_selfie_path)) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'selfie_required');
  END IF;

  IF public.hr_time_clock_is_period_closed(v_device.company_id, v_work_date) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'period_closed');
  END IF;

  -- Serializa registros simultâneos do mesmo colaborador no dia.
  PERFORM pg_advisory_xact_lock(hashtext(p_employee_id::text || ':' || v_work_date::text));

  SELECT MAX(punched_at) INTO v_last_at
  FROM public.hr_time_clock_punches
  WHERE employee_id = p_employee_id AND work_date = v_work_date;
  IF v_last_at IS NOT NULL AND v_last_at > now() - interval '60 seconds' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'duplicate');
  END IF;

  v_next := public.hr_time_clock_next_action(p_employee_id, v_work_date);
  IF v_next = 'done' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'day_complete');
  END IF;

  INSERT INTO public.hr_time_clock_punches (
    company_id, employee_id, device_id, punch_type, punched_at, work_date, selfie_path, source
  ) VALUES (
    v_device.company_id, p_employee_id, p_device_id, v_next, now(), v_work_date, p_selfie_path, 'kiosk'
  )
  RETURNING * INTO v_punch;

  UPDATE public.hr_time_clock_devices SET last_seen_at = now() WHERE id = p_device_id;
  PERFORM public.hr_time_clock_refresh_summary_day(p_employee_id, v_work_date);

  RETURN jsonb_build_object(
    'ok', true,
    'punch_id', v_punch.id,
    'punch_type', v_punch.punch_type,
    'punched_at', v_punch.punched_at,
    'work_date', v_punch.work_date,
    'employee_name', v_employee.name,
    'next_action', public.hr_time_clock_next_action(p_employee_id, v_work_date)
  );
EXCEPTION
  WHEN unique_violation THEN
    RETURN jsonb_build_object('ok', false, 'error', 'duplicate');
END;
$$;

-- ---------------------------------------------------------------------
-- 13) Ajuste manual do gestor + fechamento/reabertura de período
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hr_time_clock_adjust_punch(
  p_company_id UUID,
  p_employee_id UUID,
  p_work_date DATE,
  p_adjustment_type TEXT,
  p_punch_type TEXT,
  p_corrected_punched_at TIMESTAMPTZ,
  p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_punch public.hr_time_clock_punches%ROWTYPE;
  v_adjustment_id UUID;
BEGIN
  IF NOT public.hr_time_clock_can_manage(p_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para ajustar ponto.';
  END IF;
  IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN
    RAISE EXCEPTION 'Informe o motivo do ajuste.';
  END IF;
  IF public.hr_time_clock_is_period_closed(p_company_id, p_work_date) THEN
    RAISE EXCEPTION 'Período fechado: reabra o período para ajustar.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.employees
    WHERE id = p_employee_id AND company_id = p_company_id
  ) THEN
    RAISE EXCEPTION 'Colaborador não encontrado nesta empresa.';
  END IF;

  SELECT * INTO v_punch FROM public.hr_time_clock_punches
  WHERE employee_id = p_employee_id AND work_date = p_work_date AND punch_type = p_punch_type;

  IF p_adjustment_type = 'add_punch' THEN
    IF FOUND THEN
      RAISE EXCEPTION 'Já existe registro deste tipo no dia; corrija o horário ou anule.';
    END IF;
    IF p_corrected_punched_at IS NULL THEN
      RAISE EXCEPTION 'Informe o horário do registro adicionado.';
    END IF;
    INSERT INTO public.hr_time_clock_punches (
      company_id, employee_id, device_id, punch_type, punched_at, work_date,
      selfie_path, source, created_by
    ) VALUES (
      p_company_id, p_employee_id, NULL, p_punch_type, p_corrected_punched_at,
      p_work_date, NULL, 'manual', auth.uid()
    )
    RETURNING * INTO v_punch;
    INSERT INTO public.hr_time_clock_adjustments (
      company_id, employee_id, work_date, punch_id, adjustment_type, punch_type,
      original_punched_at, corrected_punched_at, reason, created_by
    ) VALUES (
      p_company_id, p_employee_id, p_work_date, v_punch.id, 'add_punch', p_punch_type,
      NULL, p_corrected_punched_at, trim(p_reason), auth.uid()
    )
    RETURNING id INTO v_adjustment_id;
  ELSIF p_adjustment_type IN ('correct_time', 'void_punch') THEN
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Registro não encontrado para ajustar.';
    END IF;
    IF p_adjustment_type = 'correct_time' AND p_corrected_punched_at IS NULL THEN
      RAISE EXCEPTION 'Informe o horário corrigido.';
    END IF;
    INSERT INTO public.hr_time_clock_adjustments (
      company_id, employee_id, work_date, punch_id, adjustment_type, punch_type,
      original_punched_at, corrected_punched_at, reason, created_by
    ) VALUES (
      p_company_id, p_employee_id, p_work_date, v_punch.id, p_adjustment_type, p_punch_type,
      v_punch.punched_at,
      CASE WHEN p_adjustment_type = 'correct_time' THEN p_corrected_punched_at END,
      trim(p_reason), auth.uid()
    )
    RETURNING id INTO v_adjustment_id;
  ELSE
    RAISE EXCEPTION 'Tipo de ajuste inválido.';
  END IF;

  PERFORM public.hr_time_clock_refresh_summary_day(p_employee_id, p_work_date);
  RETURN jsonb_build_object('ok', true, 'adjustment_id', v_adjustment_id, 'punch_id', v_punch.id);
END;
$$;

CREATE OR REPLACE FUNCTION public.hr_time_clock_close_period(
  p_company_id UUID, p_start DATE, p_end DATE, p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_incomplete INTEGER;
BEGIN
  IF NOT public.hr_time_clock_can_manage(p_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para fechar o período de ponto.';
  END IF;
  IF p_end < p_start THEN
    RAISE EXCEPTION 'Período inválido.';
  END IF;
  PERFORM public.hr_time_clock_refresh_summaries(p_company_id, p_start, p_end);
  SELECT COUNT(*) INTO v_incomplete
  FROM public.hr_time_clock_daily_summaries
  WHERE company_id = p_company_id AND work_date BETWEEN p_start AND p_end
    AND status = 'incomplete';
  INSERT INTO public.hr_time_clock_period_closures (
    company_id, period_start, period_end, action, reason, created_by
  ) VALUES (p_company_id, p_start, p_end, 'close', p_reason, auth.uid());
  RETURN jsonb_build_object('ok', true, 'incomplete_days', v_incomplete);
END;
$$;

CREATE OR REPLACE FUNCTION public.hr_time_clock_reopen_period(
  p_company_id UUID, p_start DATE, p_end DATE, p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.hr_time_clock_can_manage(p_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para reabrir o período de ponto.';
  END IF;
  IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN
    RAISE EXCEPTION 'Informe o motivo da reabertura.';
  END IF;
  INSERT INTO public.hr_time_clock_period_closures (
    company_id, period_start, period_end, action, reason, created_by
  ) VALUES (p_company_id, p_start, p_end, 'reopen', trim(p_reason), auth.uid());
  RETURN jsonb_build_object('ok', true);
END;
$$;

-- ---------------------------------------------------------------------
-- 14) RLS: leitura para gestor (hr.view/manage) e para o próprio
--     funcionário; escrita só pelas RPCs acima (security definer).
--     PIN: nenhuma leitura direta (hash nunca sai do banco).
-- ---------------------------------------------------------------------
ALTER TABLE public.hr_time_clock_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hr_time_clock_pins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hr_time_clock_punches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hr_time_clock_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hr_time_clock_period_closures ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hr_time_clock_daily_summaries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS time_clock_devices_select ON public.hr_time_clock_devices;
CREATE POLICY time_clock_devices_select ON public.hr_time_clock_devices
  FOR SELECT TO authenticated
  USING (public.hr_time_clock_can_view(company_id));
DROP POLICY IF EXISTS time_clock_devices_update ON public.hr_time_clock_devices;
CREATE POLICY time_clock_devices_update ON public.hr_time_clock_devices
  FOR UPDATE TO authenticated
  USING (public.hr_time_clock_can_manage(company_id))
  WITH CHECK (public.hr_time_clock_can_manage(company_id));

DROP POLICY IF EXISTS time_clock_punches_select ON public.hr_time_clock_punches;
CREATE POLICY time_clock_punches_select ON public.hr_time_clock_punches
  FOR SELECT TO authenticated
  USING (
    public.hr_time_clock_can_view(company_id)
    OR EXISTS (SELECT 1 FROM public.employees e
               WHERE e.id = employee_id AND e.user_id = auth.uid())
  );

DROP POLICY IF EXISTS time_clock_adjustments_select ON public.hr_time_clock_adjustments;
CREATE POLICY time_clock_adjustments_select ON public.hr_time_clock_adjustments
  FOR SELECT TO authenticated
  USING (
    public.hr_time_clock_can_view(company_id)
    OR EXISTS (SELECT 1 FROM public.employees e
               WHERE e.id = employee_id AND e.user_id = auth.uid())
  );

DROP POLICY IF EXISTS time_clock_closures_select ON public.hr_time_clock_period_closures;
CREATE POLICY time_clock_closures_select ON public.hr_time_clock_period_closures
  FOR SELECT TO authenticated
  USING (public.hr_time_clock_can_view(company_id));

DROP POLICY IF EXISTS time_clock_summaries_select ON public.hr_time_clock_daily_summaries;
CREATE POLICY time_clock_summaries_select ON public.hr_time_clock_daily_summaries
  FOR SELECT TO authenticated
  USING (
    public.hr_time_clock_can_view(company_id)
    OR EXISTS (SELECT 1 FROM public.employees e
               WHERE e.id = employee_id AND e.user_id = auth.uid())
  );

GRANT SELECT ON public.hr_time_clock_devices, public.hr_time_clock_punches,
  public.hr_time_clock_adjustments, public.hr_time_clock_period_closures,
  public.hr_time_clock_daily_summaries, public.hr_time_clock_effective_punches
  TO authenticated;
GRANT UPDATE (name, is_active, updated_at) ON public.hr_time_clock_devices TO authenticated;
GRANT ALL ON public.hr_time_clock_devices, public.hr_time_clock_pins,
  public.hr_time_clock_punches, public.hr_time_clock_adjustments,
  public.hr_time_clock_period_closures, public.hr_time_clock_daily_summaries
  TO service_role;

-- Funções internas do quiosque: só a Edge Function (service_role).
REVOKE EXECUTE ON FUNCTION public.hr_time_clock_verify_pin(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.hr_time_clock_register_punch(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.hr_time_clock_refresh_summary_day(UUID, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_verify_pin(UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_register_punch(UUID, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_refresh_summary_day(UUID, DATE) TO service_role;
REVOKE EXECUTE ON FUNCTION public.hr_time_clock_next_action(UUID, DATE) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.hr_time_clock_expected(UUID, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_next_action(UUID, DATE) TO service_role;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_expected(UUID, DATE) TO service_role;

-- ---------------------------------------------------------------------
-- 15) Storage privado das selfies: leitura só do gestor; upload só
--     pela Edge Function (service_role). Caminho:
--     <company_id>/<employee_id>/<work_date>/<uuid>.jpg
-- ---------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public)
VALUES ('time-clock-selfies', 'time-clock-selfies', false)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS time_clock_selfies_select ON storage.objects;
CREATE POLICY time_clock_selfies_select ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'time-clock-selfies'
    AND public.hr_time_clock_can_manage(split_part(name, '/', 1)::uuid)
  );

NOTIFY pgrst, 'reload schema';
