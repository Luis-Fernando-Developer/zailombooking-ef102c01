-- =====================================================================
-- 2292: Nova escala 5x2 / 12x36 por setor + jornada de trabalho da
-- empresa + ponto com virada de dia (plantão noturno).
-- Desenho aprovado: docs/desenho-nova-escala-5x2-12x36.md
-- (seções 3, 4.3, 8 e 11) + jornada definida por Luis em 17/12/2026.
-- Deploy manual via Supabase SQL Editor, DEPOIS da 2291.
-- NÃO aplicar pelo app. Sem NULLS NOT DISTINCT nem security_invoker
-- (o SQL Editor do Supabase rejeita ambos com erro 42601).
-- Idempotente o bastante para rodar de novo: IF NOT EXISTS, DO blocks
-- para constraints e DROP POLICY IF EXISTS antes de recriar.
--
-- JORNADA x HORÁRIO DE FUNCIONAMENTO (não confundir):
--   company_work_journey_settings é a JORNADA DE TRABALHO padrão da
--   empresa (horas semanais, turno padrão, tolerância de ponto),
--   definida manualmente pelo gestor. NÃO é horário de atendimento
--   ao cliente: isso continua sendo business_hours, e é business_hours
--   que get_available_slots consulta para saber se a empresa abre.
--   A jornada da empresa é o padrão do qual a configuração de cada
--   setor parte; o turno que vale para o funcionário é o materializado
--   na schedule_entry da escala aprovada (turno fixo configurado no
--   setor, ou exceção do funcionário), e é dele que saem esperado,
--   atraso, saída antecipada e hora extra (trabalhado - esperado).
--
-- O QUE ESTA MIGRATION CRIA/ALTERA
--   1) company_work_journey_settings - jornada manual da empresa.
--   2) schedule_sector_configs       - modelo/turno/regra de domingo
--                                      por setor (desenho 3.1).
--   3) schedule_sector_day_limits    - máx. de folgas / mín. trabalhando
--                                      por dia da semana (0=domingo).
--   4) schedule_employee_assignments - fase (âncora) do funcionário com
--                                      vigência e exceções registradas.
--   5) Colunas novas em schedules e schedule_entries (aditivas; escala
--      antiga fica com sector_id NULL = legada, entry antiga fica com
--      end_day_offset 0 e origin 'legacy').
--   6) Ponto com virada de dia (desenho 4.3), sem quebrar o 5x2 diurno
--      nem a redução de aviso prévio da 2279:
--        - hr_time_clock_expected passa a devolver end_day_offset
--          (assinatura de entrada igual; coluna nova no retorno).
--        - hr_time_clock_refresh_summary_day: minutos esperados com
--          offset e intervalo cruzando a meia-noite; saída antecipada
--          comparando com o fim no dia seguinte; tolerância de
--          atraso/saída antecipada vinda de
--          company_work_journey_settings.overtime_tolerance_minutes
--          (padrão 5 = comportamento atual da 2270, sem mudança para
--          quem não configurar nada).
--        - hr_time_clock_register_punch: work_date resolvido pelo
--          plantão aberto de ontem com end_day_offset = 1 (entrada sem
--          saída); sem plantão aberto, vale a data do calendário
--          (America/Sao_Paulo), como hoje.
--        - hr_time_clock_resolve_work_date: helper novo com essa
--          resolução, para a Edge Function do quiosque poder mostrar a
--          próxima ação certa de madrugada (hoje ela consulta
--          hr_time_clock_next_action pela data do calendário; o
--          registro em si já sai certo por esta migration).
--   7) Slots (decisão D6): entry com end_day_offset = 1 (plantão
--      noturno) NÃO gera slot de agendamento; 12x36 diurno gera
--      normalmente. get_available_slots é alterada por patch cirúrgico
--      sobre a definição viva (mesmo padrão da 2250, sem recopiar as
--      ~400 linhas e sem perder ajustes posteriores); is_slot_available
--      é recriada da 2053 com a mesma trava explícita, porque no fluxo
--      de reagendamento (p_ignore_booking) ela não passa só pela lista
--      de get_available_slots.
--
-- O QUE ESTA MIGRATION NÃO FAZ
--   - Não gera escala nenhuma nem converte escala legada (desenho 8.2).
--   - Não mexe em business_hours, folha, monthly_hours nem adicional
--     noturno (decisão D10 / risco da seção 12 do desenho).
--   - Não cria exclusion constraint de vigência em assignments: a
--     regra "uma atribuição vigente por funcionário por data" fica
--     para a função que grava (desenho 3.1), com o índice
--     (employee_id, valid_from) dando suporte à conferência.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Jornada de trabalho padrão da empresa (manual)
--    weekly_hours: jornada semanal padrão (padrão 40).
--    default_*: turno padrão sugerido ao configurar um setor.
--    overtime_tolerance_minutes: tolerância aplicada a atraso e saída
--    antecipada no resumo do ponto (padrão 5, igual ao fixo da 2270).
--    NÃO é horário de funcionamento/atendimento (business_hours).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_work_journey_settings (
  company_id UUID PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
  weekly_hours NUMERIC(5,2) NOT NULL DEFAULT 40
    CHECK (weekly_hours > 0 AND weekly_hours <= 60),
  default_shift_start TIME,
  default_shift_end TIME,
  default_break_start TIME,
  default_break_end TIME,
  overtime_tolerance_minutes INTEGER NOT NULL DEFAULT 5
    CHECK (overtime_tolerance_minutes BETWEEN 0 AND 60),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.company_work_journey_settings IS
  'Jornada de trabalho padrão da empresa, definida manualmente (2292). Não é horário de funcionamento/atendimento: isso é business_hours. É o padrão do qual a configuração de escala de cada setor parte.';
COMMENT ON COLUMN public.company_work_journey_settings.overtime_tolerance_minutes IS
  'Tolerância (min) aplicada a atraso e saída antecipada no resumo do ponto. Padrão 5 = comportamento da 2270.';

-- ---------------------------------------------------------------------
-- 2) Configuração de escala por setor (desenho 3.1)
--    model: só 5x2 ou 12x36. rest_distribution: só faz sentido no 5x2
--    (folgas seguidas ou separadas; decisão D1, padrão seguidas).
--    Turno do setor: shift_start/shift_end; 12x36 noturno é
--    19:00-07:00 (fim menor que início = vira o dia; a entry gerada
--    carrega end_day_offset = 1). Intervalo pode cair após a
--    meia-noite (ex.: 01:00-02:00). break_mode só faz sentido no
--    12x36 (CLT art. 59-A: intervalo concedido ou indenizado).
--    weekly_hours: jornada semanal do setor, derivada do turno/modelo
--    na tela ao configurar, mas editável (ex.: 5x2 de 8h = 40;
--    12x36 indenizado = 42 em média; concedido 11h = 38,5).
--    FK composta (company_id, sector_id): o setor tem que ser da
--    mesma empresa (company_sectors tem UNIQUE(company_id, id) desde
--    a 2261).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.schedule_sector_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  sector_id UUID NOT NULL,
  model TEXT NOT NULL DEFAULT '5x2' CHECK (model IN ('5x2', '12x36')),
  rest_distribution TEXT NOT NULL DEFAULT 'consecutive'
    CHECK (rest_distribution IN ('consecutive', 'separated')),
  phase_rotation_weeks INTEGER
    CHECK (phase_rotation_weeks IS NULL OR phase_rotation_weeks >= 1),
  shift_start TIME NOT NULL,
  shift_end TIME NOT NULL,
  break_start TIME,
  break_end TIME,
  break_mode TEXT NOT NULL DEFAULT 'concedido'
    CHECK (break_mode IN ('concedido', 'indenizado')),
  weekly_hours NUMERIC(5,2) NOT NULL DEFAULT 40
    CHECK (weekly_hours > 0 AND weekly_hours <= 60),
  sunday_max_interval_weeks INTEGER NOT NULL DEFAULT 3
    CHECK (sunday_max_interval_weeks BETWEEN 1 AND 52),
  sunday_extra_off_auto BOOLEAN NOT NULL DEFAULT true,
  weekly_rest_days_target NUMERIC(3,1) NOT NULL DEFAULT 2
    CHECK (weekly_rest_days_target >= 0 AND weekly_rest_days_target <= 7),
  weekly_hours_cap NUMERIC(5,2) NOT NULL DEFAULT 42
    CHECK (weekly_hours_cap > 0 AND weekly_hours_cap <= 60),
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, sector_id),
  CONSTRAINT schedule_sector_configs_sector_fk
    FOREIGN KEY (company_id, sector_id)
    REFERENCES public.company_sectors(company_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_schedule_sector_configs_company
  ON public.schedule_sector_configs(company_id, active);

COMMENT ON TABLE public.schedule_sector_configs IS
  'Configuração da escala 5x2/12x36 por setor da Estrutura Organizacional (2292, desenho 3.1). Uma linha por setor; active=false tira o setor da geração sem apagar histórico.';
COMMENT ON COLUMN public.schedule_sector_configs.weekly_hours IS
  'Jornada semanal do setor: derivada do turno/modelo ao configurar, mas editável. Não é o divisor da folha (company_payroll_settings.monthly_hours).';
COMMENT ON COLUMN public.schedule_sector_configs.sunday_max_interval_weeks IS
  'Domingo de folga pelo menos 1 vez a cada N semanas (3 = comércio, 7 = regra geral).';

-- ---------------------------------------------------------------------
-- 3) Limite de folgas por dia da semana (desenho 3.1)
--    day_of_week 0 = domingo (mesma convenção de business_hours).
--    max_off NULL = sem limite; min_on_duty opcional (cobertura).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.schedule_sector_day_limits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  config_id UUID NOT NULL REFERENCES public.schedule_sector_configs(id) ON DELETE CASCADE,
  day_of_week SMALLINT NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  max_off INTEGER CHECK (max_off IS NULL OR max_off >= 0),
  min_on_duty INTEGER CHECK (min_on_duty IS NULL OR min_on_duty >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (config_id, day_of_week)
);

COMMENT ON TABLE public.schedule_sector_day_limits IS
  'Limite de funcionários de folga (max_off) e mínimo trabalhando (min_on_duty) por dia da semana do setor (2292). day_of_week 0 = domingo.';

-- ---------------------------------------------------------------------
-- 4) Atribuição do funcionário ao modelo, com vigência (desenho 3.1)
--    anchor_date: no 5x2, primeiro dia de folga do par conhecido; no
--    12x36, um dia de plantão conhecido. A fase de qualquer data sai
--    de (data - anchor_date) mod ciclo, e atravessa os períodos.
--    Overrides NULL = usa o do setor; preenchido = exceção registrada
--    (notes guarda o motivo). Mudança de setor/modelo/turno encerra a
--    linha (valid_to) e abre outra; sector_id é o setor no momento da
--    atribuição (snapshot). Excluir o setor (org_delete_sector, 2274,
--    só sem grupos dentro) apaga em cascata config/limites/atribuições
--    do setor, igual à regra de hora extra; schedules/entries ficam
--    com sector_id NULL (histórico preservado). A tela de confirmação
--    de exclusão de setor deve avisar isso quando houver config.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.schedule_employee_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  sector_id UUID NOT NULL,
  model TEXT NOT NULL CHECK (model IN ('5x2', '12x36')),
  rest_distribution TEXT
    CHECK (rest_distribution IS NULL
           OR rest_distribution IN ('consecutive', 'separated')),
  shift_start TIME,
  shift_end TIME,
  break_start TIME,
  break_end TIME,
  break_mode TEXT
    CHECK (break_mode IS NULL OR break_mode IN ('concedido', 'indenizado')),
  anchor_date DATE NOT NULL,
  valid_from DATE NOT NULL,
  valid_to DATE CHECK (valid_to IS NULL OR valid_to >= valid_from),
  source TEXT NOT NULL DEFAULT 'manual'
    CHECK (source IN ('manual', 'generated', 'repeat', 'migration')),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT schedule_employee_assignments_sector_fk
    FOREIGN KEY (company_id, sector_id)
    REFERENCES public.company_sectors(company_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_schedule_assignments_employee
  ON public.schedule_employee_assignments(employee_id, valid_from);
CREATE INDEX IF NOT EXISTS idx_schedule_assignments_company_sector
  ON public.schedule_employee_assignments(company_id, sector_id, valid_from);

COMMENT ON TABLE public.schedule_employee_assignments IS
  'Vínculo do funcionário com o modelo 5x2/12x36 e sua fase (anchor_date), com vigência (2292, desenho 3.1). Overrides NULL = usa a configuração do setor.';

-- Triggers de updated_at (mesmo helper das escalas, 2017/2027).
DROP TRIGGER IF EXISTS trg_company_work_journey_settings_updated_at
  ON public.company_work_journey_settings;
CREATE TRIGGER trg_company_work_journey_settings_updated_at
  BEFORE UPDATE ON public.company_work_journey_settings
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

DROP TRIGGER IF EXISTS trg_schedule_sector_configs_updated_at
  ON public.schedule_sector_configs;
CREATE TRIGGER trg_schedule_sector_configs_updated_at
  BEFORE UPDATE ON public.schedule_sector_configs
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

DROP TRIGGER IF EXISTS trg_schedule_sector_day_limits_updated_at
  ON public.schedule_sector_day_limits;
CREATE TRIGGER trg_schedule_sector_day_limits_updated_at
  BEFORE UPDATE ON public.schedule_sector_day_limits
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

DROP TRIGGER IF EXISTS trg_schedule_employee_assignments_updated_at
  ON public.schedule_employee_assignments;
CREATE TRIGGER trg_schedule_employee_assignments_updated_at
  BEFORE UPDATE ON public.schedule_employee_assignments
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ---------------------------------------------------------------------
-- 5) RLS das tabelas novas — padrão da casa (2185/2269): leitura para
--    quem pertence à empresa; escrita com hr.manage_attendance
--    (user_has_company_permission já inclui dono/admin da empresa).
-- ---------------------------------------------------------------------
ALTER TABLE public.company_work_journey_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.schedule_sector_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.schedule_sector_day_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.schedule_employee_assignments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS journey_settings_company_access
  ON public.company_work_journey_settings;
CREATE POLICY journey_settings_company_access
  ON public.company_work_journey_settings
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));
DROP POLICY IF EXISTS journey_settings_company_manage
  ON public.company_work_journey_settings;
CREATE POLICY journey_settings_company_manage
  ON public.company_work_journey_settings
  FOR ALL TO authenticated
  USING (public.user_has_company_permission(company_id, 'hr.manage_attendance'))
  WITH CHECK (public.user_has_company_permission(company_id, 'hr.manage_attendance'));

DROP POLICY IF EXISTS schedule_sector_configs_company_access
  ON public.schedule_sector_configs;
CREATE POLICY schedule_sector_configs_company_access
  ON public.schedule_sector_configs
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));
DROP POLICY IF EXISTS schedule_sector_configs_company_manage
  ON public.schedule_sector_configs;
CREATE POLICY schedule_sector_configs_company_manage
  ON public.schedule_sector_configs
  FOR ALL TO authenticated
  USING (public.user_has_company_permission(company_id, 'hr.manage_attendance'))
  WITH CHECK (public.user_has_company_permission(company_id, 'hr.manage_attendance'));

DROP POLICY IF EXISTS schedule_sector_day_limits_company_access
  ON public.schedule_sector_day_limits;
CREATE POLICY schedule_sector_day_limits_company_access
  ON public.schedule_sector_day_limits
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.schedule_sector_configs c
    WHERE c.id = config_id
      AND public.user_belongs_to_company(auth.uid(), c.company_id)
  ));
DROP POLICY IF EXISTS schedule_sector_day_limits_company_manage
  ON public.schedule_sector_day_limits;
CREATE POLICY schedule_sector_day_limits_company_manage
  ON public.schedule_sector_day_limits
  FOR ALL TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.schedule_sector_configs c
    WHERE c.id = config_id
      AND public.user_has_company_permission(c.company_id, 'hr.manage_attendance')
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.schedule_sector_configs c
    WHERE c.id = config_id
      AND public.user_has_company_permission(c.company_id, 'hr.manage_attendance')
  ));

DROP POLICY IF EXISTS schedule_assignments_company_access
  ON public.schedule_employee_assignments;
CREATE POLICY schedule_assignments_company_access
  ON public.schedule_employee_assignments
  FOR SELECT TO authenticated
  USING (public.user_belongs_to_company(auth.uid(), company_id));
DROP POLICY IF EXISTS schedule_assignments_company_manage
  ON public.schedule_employee_assignments;
CREATE POLICY schedule_assignments_company_manage
  ON public.schedule_employee_assignments
  FOR ALL TO authenticated
  USING (public.user_has_company_permission(company_id, 'hr.manage_attendance'))
  WITH CHECK (public.user_has_company_permission(company_id, 'hr.manage_attendance'));

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.company_work_journey_settings,
     public.schedule_sector_configs,
     public.schedule_sector_day_limits,
     public.schedule_employee_assignments
  TO authenticated;
GRANT ALL
  ON public.company_work_journey_settings,
     public.schedule_sector_configs,
     public.schedule_sector_day_limits,
     public.schedule_employee_assignments
  TO service_role;

-- ---------------------------------------------------------------------
-- 6) Colunas novas em schedules / schedule_entries (desenho 3.2)
--    Todas opcionais/com padrão: escala e entry antigas continuam
--    válidas sem conversão. sector_id NULL em schedules = escala
--    legada (empresa inteira); escala nova é de um setor.
-- ---------------------------------------------------------------------
ALTER TABLE public.schedules
  ADD COLUMN IF NOT EXISTS sector_id UUID,
  ADD COLUMN IF NOT EXISTS model TEXT
    CHECK (model IS NULL OR model IN ('5x2', '12x36')),
  ADD COLUMN IF NOT EXISTS generation_mode TEXT
    CHECK (generation_mode IS NULL
           OR generation_mode IN ('auto', 'repeat_previous', 'manual', 'legacy')),
  ADD COLUMN IF NOT EXISTS source_schedule_id UUID
    REFERENCES public.schedules(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS config_snapshot JSONB,
  ADD COLUMN IF NOT EXISTS generation_report JSONB;

-- FK composta: setor da escala tem que ser da mesma empresa
-- (tenant_id). Com sector_id NULL a FK não se aplica (legada).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'schedules_sector_fk'
  ) THEN
    ALTER TABLE public.schedules
      ADD CONSTRAINT schedules_sector_fk
      FOREIGN KEY (tenant_id, sector_id)
      REFERENCES public.company_sectors(company_id, id)
      ON DELETE SET NULL (sector_id);
  END IF;
END $$;

-- Uma escala por setor por período (desenho 3.2): elimina a
-- sobreposição que fazia ponto e reservas escolherem entries
-- diferentes. Sobreposição parcial de períodos do mesmo setor é
-- recusada na criação (validação da RPC/tela), não aqui.
CREATE UNIQUE INDEX IF NOT EXISTS uq_schedules_sector_period
  ON public.schedules(tenant_id, sector_id, period_start, period_end)
  WHERE sector_id IS NOT NULL;

ALTER TABLE public.schedule_entries
  ADD COLUMN IF NOT EXISTS sector_id UUID
    REFERENCES public.company_sectors(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS model TEXT
    CHECK (model IS NULL OR model IN ('5x2', '12x36')),
  ADD COLUMN IF NOT EXISTS end_day_offset SMALLINT NOT NULL DEFAULT 0
    CHECK (end_day_offset IN (0, 1)),
  ADD COLUMN IF NOT EXISTS rest_kind TEXT
    CHECK (rest_kind IS NULL
           OR rest_kind IN ('dsr', 'extra_sunday', 'compensatory', 'holiday')),
  ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'legacy'
    CHECK (origin IN ('legacy', 'generated', 'manual', 'repeat',
                      'absence', 'vacation', 'termination')),
  ADD COLUMN IF NOT EXISTS locked BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN public.schedules.sector_id IS
  'Setor da escala nova (2292). NULL = escala legada da empresa inteira.';
COMMENT ON COLUMN public.schedules.config_snapshot IS
  'Foto da configuração do setor + limites no momento da geração (2292).';
COMMENT ON COLUMN public.schedules.generation_report IS
  'Relatório da geração: limites, domingos, violações, sugestões (2292, desenho 5.5).';
COMMENT ON COLUMN public.schedule_entries.end_day_offset IS
  '1 quando o plantão termina no dia seguinte (12x36 noturno: entry_date é a data de início, ex. 19:00-07:00). 0 = termina no mesmo dia (2292, desenho 4.3).';
COMMENT ON COLUMN public.schedule_entries.rest_kind IS
  'Por que o dia é folga: dsr (ciclo), extra_sunday (folga extra de domingo), compensatory, holiday (2292).';
COMMENT ON COLUMN public.schedule_entries.origin IS
  'De onde a entry veio: legacy (anterior à 2292), generated, manual, repeat, absence, vacation, termination.';
COMMENT ON COLUMN public.schedule_entries.locked IS
  'Edição manual trava a célula: regenerar preserva células travadas (2292).';

-- ---------------------------------------------------------------------
-- 7) Jornada esperada com virada de dia (desenho 4.3)
--    Mesma função da 2279 (inclui redução de aviso prévio), com:
--      a) coluna nova end_day_offset no retorno (0 = termina no mesmo
--         dia; 1 = plantão termina no dia seguinte). Por mudar o tipo
--         de retorno, precisa DROP + CREATE (CREATE OR REPLACE não
--         aceita). Consumidores conferidos por grep: só
--         hr_time_clock_next_action e hr_time_clock_refresh_summary_day
--         (ambos SELECT * INTO RECORD, toleram a coluna nova); nenhum
--         uso no front nem em Edge Function.
--      b) entry antiga/manual com end_time < start_time e offset 0 é
--         tratada como virada de dia (offset derivado = 1), mesma
--         regra do turno do setor (desenho 3.1: fim menor que início
--         vira o dia). Entry diurna não muda em nada.
--      c) redução de 2h do aviso (2279) calculada em minutos absolutos
--         (offset x 1440 + horário), para funcionar também no plantão
--         noturno: 19:00-07:00 reduz para 19:00-05:00 do dia seguinte;
--         se a redução cruzar a meia-noite para trás (ex.: fim 01:00
--         vira 23:00), o offset volta a 0. No diurno o resultado é o
--         mesmo da 2279, inclusive descartar o intervalo quando o
--         início dele cai no/depois do novo fim.
-- ---------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.hr_time_clock_expected(UUID, DATE);
CREATE FUNCTION public.hr_time_clock_expected(p_employee_id UUID, p_date DATE)
RETURNS TABLE (
  entry_type TEXT,
  start_time TIME,
  end_time TIME,
  break_start TIME,
  break_end TIME,
  end_day_offset SMALLINT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_entry_type TEXT;
  v_start TIME;
  v_end TIME;
  v_break_start TIME;
  v_break_end TIME;
  v_offset SMALLINT := 0;
  v_start_minutes INTEGER;
  v_end_minutes INTEGER;
  v_break_start_minutes INTEGER;
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.employee_absences a
    WHERE a.employee_id = p_employee_id
      AND a.absence_type = 'notice_reduction'
      AND p_date BETWEEN a.start_date AND a.end_date
  ) THEN
    RETURN QUERY SELECT 'FO'::text, NULL::time, NULL::time,
                        NULL::time, NULL::time, 0::smallint;
    RETURN;
  END IF;

  SELECT se.entry_type::text, se.start_time, se.end_time,
         se.break_start, se.break_end, COALESCE(se.end_day_offset, 0)
    INTO v_entry_type, v_start, v_end, v_break_start, v_break_end, v_offset
  FROM public.schedule_entries se
  JOIN public.schedules s ON s.id = se.schedule_id
  WHERE se.employee_id = p_employee_id
    AND se.entry_date = p_date
  ORDER BY (s.status IN ('approved', 'partially_approved')) DESC, s.created_at DESC
  LIMIT 1;

  -- [2292] Virada de dia derivada para entry sem offset gravado.
  IF v_entry_type = 'T' AND v_offset = 0
     AND v_start IS NOT NULL AND v_end IS NOT NULL AND v_end < v_start THEN
    v_offset := 1;
  END IF;

  IF v_entry_type = 'T' AND v_start IS NOT NULL AND v_end IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.employee_terminations t
    WHERE t.employee_id = p_employee_id
      AND t.notice_type = 'worked'
      AND t.notice_reduction_applied = 'two_hours'
      AND t.status <> 'cancelled'
      AND p_date BETWEEN COALESCE(t.notice_start_date,
                                  t.last_work_date - (GREATEST(t.notice_days, 1) - 1))
                     AND t.last_work_date
  ) THEN
    -- [2292] Minutos absolutos desde a meia-noite de p_date: o fim de
    -- plantão noturno vale offset x 1440 + end_time. Reduzir 2h e só
    -- aplicar se sobrar jornada depois do início (regra da 2279).
    v_start_minutes := EXTRACT(HOUR FROM v_start)::int * 60
                     + EXTRACT(MINUTE FROM v_start)::int;
    v_end_minutes := v_offset * 1440
                   + EXTRACT(HOUR FROM v_end)::int * 60
                   + EXTRACT(MINUTE FROM v_end)::int
                   - 120;
    IF v_end_minutes > v_start_minutes THEN
      v_offset := (v_end_minutes / 1440)::smallint;
      v_end := make_time((v_end_minutes / 60) % 24, v_end_minutes % 60, 0);
      IF v_break_start IS NOT NULL THEN
        v_break_start_minutes := EXTRACT(HOUR FROM v_break_start)::int * 60
                               + EXTRACT(MINUTE FROM v_break_start)::int
                               + CASE WHEN v_break_start < v_start
                                      THEN 1440 ELSE 0 END;
        IF v_break_start_minutes >= v_end_minutes THEN
          v_break_start := NULL;
          v_break_end := NULL;
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN QUERY SELECT v_entry_type, v_start, v_end,
                      v_break_start, v_break_end,
                      COALESCE(v_offset, 0::smallint);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.hr_time_clock_expected(UUID, DATE)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_expected(UUID, DATE)
  TO service_role;

-- ---------------------------------------------------------------------
-- 8) Resumo diário com virada de dia (desenho 4.3)
--    Cópia cirúrgica da função da 2270; mudanças marcadas [2292]:
--      - minutos esperados somam end_day_offset x 24h e o intervalo
--        que cruza a meia-noite (horário de intervalo menor que o
--        início do plantão pertence ao dia seguinte);
--      - saída antecipada compara com work_date + offset + end_time;
--      - tolerância de atraso/saída antecipada vem de
--        company_work_journey_settings (padrão 5 = 2270);
--      - falta só depois que o fim do turno passa (plantão noturno
--        que começou ontem e ainda está correndo de madrugada fica
--        'awaiting', não 'absent'; no diurno o resultado é o mesmo de
--        "work_date < hoje").
--    Hora extra continua trabalhado - esperado, a partir do turno
--    fixo materializado na entry da escala (sem tolerância sobre a
--    hora extra em si, como na 2270; a tolerância é só de atraso e
--    saída antecipada).
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hr_time_clock_refresh_summary_day(p_employee_id UUID, p_work_date DATE)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company_id UUID;
  v_exp RECORD;
  v_has_expected BOOLEAN := false;
  v_offset INTEGER := 0;          -- [2292] end_day_offset do turno
  v_tolerance INTEGER := 5;       -- [2292] tolerância configurável
  v_shift_end_at TIMESTAMPTZ;     -- [2292] fim absoluto do turno
  v_in TIMESTAMPTZ; v_bs TIMESTAMPTZ; v_be TIMESTAMPTZ; v_out TIMESTAMPTZ;
  v_expected_minutes INTEGER;
  v_expected_break_minutes INTEGER := 0;  -- [2292]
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
  -- [2292]
  IF v_has_expected THEN
    v_offset := COALESCE(v_exp.end_day_offset, 0);
    v_shift_end_at := (((p_work_date + v_offset) + v_exp.end_time)
                       AT TIME ZONE 'America/Sao_Paulo');
  END IF;
  SELECT COALESCE(
    (SELECT j.overtime_tolerance_minutes
       FROM public.company_work_journey_settings j
      WHERE j.company_id = v_company_id),
    5) INTO v_tolerance;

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
    -- [2292] Intervalo em minutos absolutos: no plantão que vira o
    -- dia, horário de intervalo menor que o início do turno é do dia
    -- seguinte (01:00-02:00 num turno 19:00-07:00 = 60 min; intervalo
    -- 23:30-00:30 também = 60). No diurno (offset 0) é a conta da
    -- 2270, sem nenhum acréscimo.
    IF v_exp.break_start IS NOT NULL AND v_exp.break_end IS NOT NULL THEN
      v_expected_break_minutes :=
        (EXTRACT(HOUR FROM v_exp.break_end)::int * 60
         + EXTRACT(MINUTE FROM v_exp.break_end)::int
         + CASE WHEN v_offset = 1 AND v_exp.break_end < v_exp.start_time
                THEN 1440 ELSE 0 END)
        - (EXTRACT(HOUR FROM v_exp.break_start)::int * 60
           + EXTRACT(MINUTE FROM v_exp.break_start)::int
           + CASE WHEN v_offset = 1 AND v_exp.break_start < v_exp.start_time
                  THEN 1440 ELSE 0 END);
    END IF;
    v_expected_minutes := GREATEST(0,
      (EXTRACT(EPOCH FROM (v_exp.end_time - v_exp.start_time)) / 60)::int
      + v_offset * 1440
      - v_expected_break_minutes);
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
        )) / 60)::int - v_tolerance);
      -- [2292] Fim no dia seguinte quando o plantão vira a meia-noite.
      v_early := GREATEST(0,
        (EXTRACT(EPOCH FROM (v_shift_end_at - v_out)) / 60)::int - v_tolerance);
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
    -- [2292] Falta só com o turno já encerrado (ver cabeçalho da seção).
    ELSIF v_shift_end_at < now() THEN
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

REVOKE EXECUTE ON FUNCTION public.hr_time_clock_refresh_summary_day(UUID, DATE)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_refresh_summary_day(UUID, DATE)
  TO service_role;

-- ---------------------------------------------------------------------
-- 9) work_date da batida com plantão aberto (desenho 4.3)
--    Se ontem havia plantão T com end_day_offset = 1 e o funcionário
--    bateu entrada sem bater saída (batidas anuladas pelo gestor não
--    contam), a batida de agora pertence ao work_date de ontem
--    (intervalo/saída de madrugada fecham o plantão). Sem plantão
--    aberto, vale a data do calendário recebida — regra atual,
--    intacta para o 5x2 diurno.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hr_time_clock_resolve_work_date(
  p_employee_id UUID, p_calendar_date DATE
)
RETURNS DATE
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prev DATE := p_calendar_date - 1;
  v_exp RECORD;
BEGIN
  SELECT * INTO v_exp FROM public.hr_time_clock_expected(p_employee_id, v_prev);
  IF FOUND AND v_exp.entry_type = 'T'
     AND COALESCE(v_exp.end_day_offset, 0) = 1
     AND EXISTS (
       SELECT 1 FROM public.hr_time_clock_punches p
       WHERE p.employee_id = p_employee_id
         AND p.work_date = v_prev
         AND p.punch_type = 'clock_in'
         AND NOT EXISTS (
           SELECT 1 FROM public.hr_time_clock_adjustments a
           WHERE a.punch_id = p.id AND a.adjustment_type = 'void_punch'
         )
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.hr_time_clock_punches p
       WHERE p.employee_id = p_employee_id
         AND p.work_date = v_prev
         AND p.punch_type = 'clock_out'
         AND NOT EXISTS (
           SELECT 1 FROM public.hr_time_clock_adjustments a
           WHERE a.punch_id = p.id AND a.adjustment_type = 'void_punch'
         )
     ) THEN
    RETURN v_prev;
  END IF;
  RETURN p_calendar_date;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.hr_time_clock_resolve_work_date(UUID, DATE)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_resolve_work_date(UUID, DATE)
  TO service_role;

-- Registro do ponto: cópia cirúrgica da 2270; única mudança [2292] é
-- resolver o work_date pelo plantão aberto antes das travas de
-- período fechado, toque duplo e sequência (todas passam a olhar o
-- dia do plantão, não o do calendário).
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

  -- [2292] Batida de madrugada fecha o plantão de ontem, se aberto.
  v_work_date := public.hr_time_clock_resolve_work_date(p_employee_id, v_work_date);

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

REVOKE EXECUTE ON FUNCTION public.hr_time_clock_register_punch(UUID, UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_register_punch(UUID, UUID, TEXT)
  TO service_role;

-- ---------------------------------------------------------------------
-- 10) Slots de agendamento: plantão noturno não atende cliente (D6)
--     Entry com end_day_offset = 1 não gera slot; 12x36 diurno
--     (offset 0) gera normalmente pelos horários do plantão. Entry
--     legada com end_time < start_time também é tratada como noturna
--     (antes ela já gerava zero slots por acidente; agora é regra
--     explícita, com reason 'night_shift').
--
--     get_available_slots: patch cirúrgico sobre a definição VIVA via
--     pg_get_functiondef (mesmo padrão das 2181/2182/2250), inserindo
--     a trava logo depois da escolha da entry e antes do trecho que
--     recusa folga/sem horário. Não recopiar a função inteira evita
--     perder ajustes feitos depois da 2204/2250. Se o trecho esperado
--     não existir na definição viva, a migration PARA com exceção
--     (nada é aplicado pela metade em silêncio): conferir a definição
--     atual de get_available_slots e inserir a trava manualmente
--     depois da seleção de v_entry.
-- ---------------------------------------------------------------------
DO $$
DECLARE
  v_def TEXT;
  v_match TEXT;
  -- Âncora insensível a espaços/quebras de linha: a definição viva
  -- pode ter sido reformatada (edição no painel, patches anteriores)
  -- sem mudar a lógica. O trecho casado é preservado como está e a
  -- trava entra logo antes dele. Se nem assim casar, aborta seguro.
  v_pattern TEXT := $pat$(IF\s+v_entry\.entry_type\s+IN\s*\(\s*'F'\s*,\s*'A'\s*,\s*'FE'\s*,\s*'D'\s*,\s*'DO'\s*\)\s+OR\s+v_entry\.start_time\s+IS\s+NULL\s+OR\s+v_entry\.end_time\s+IS\s+NULL\s+THEN\s+RETURN\s+QUERY\s+SELECT\s+NULL::TIME\s*,\s*\('off_'\s*\|\|\s*v_entry\.entry_type\)::TEXT\s*;\s*RETURN\s*;\s*END\s+IF\s*;)$pat$;
  v_guard TEXT := $new$-- [2292] Plantão noturno (vira o dia) não gera slot de
  -- agendamento (decisão D6); 12x36 diurno gera normalmente.
  IF COALESCE(v_entry.end_day_offset, 0) = 1
     OR (v_entry.start_time IS NOT NULL AND v_entry.end_time IS NOT NULL
         AND v_entry.end_time < v_entry.start_time) THEN
    RETURN QUERY SELECT NULL::TIME, 'night_shift'::TEXT; RETURN;
  END IF;

  $new$;
BEGIN
  SELECT pg_get_functiondef(
    'public.get_available_slots(uuid,uuid,uuid,date,boolean)'::regprocedure
  ) INTO v_def;

  IF position('night_shift' IN v_def) > 0 THEN
    RETURN;  -- já aplicada (rodar de novo não duplica a trava)
  END IF;

  v_match := (regexp_match(v_def, v_pattern))[1];

  IF v_match IS NULL THEN
    RAISE EXCEPTION 'Não foi possível localizar o trecho da entry em get_available_slots; nenhuma alteração de slots foi aplicada. Conferir a definição viva e inserir a trava de plantão noturno (end_day_offset = 1) depois da seleção de v_entry.';
  END IF;

  EXECUTE replace(v_def, v_match, v_guard || v_match);
END $$;

-- is_slot_available: cópia da 2053 (gate de escrita = estar na lista
-- de get_available_slots; reagendamento com p_ignore_booking mantém a
-- checagem conservadora de conflito), com a trava [2292] no topo:
-- sem ela, o caminho de reagendamento poderia aceitar horário em dia
-- de plantão noturno só por não haver booking conflitante.
CREATE OR REPLACE FUNCTION public.is_slot_available(
  p_company         UUID,
  p_employee        UUID,
  p_service         UUID,
  p_date            DATE,
  p_start           TIME,
  p_ignore_booking  UUID DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_duration INT;
  v_end TIME;
BEGIN
  -- [2292] Plantão noturno não é horário de atendimento (D6), usando
  -- a mesma escolha de entry de get_available_slots (escala aprovada,
  -- entry editada por último).
  IF EXISTS (
    SELECT 1
      FROM (
        SELECT se.end_day_offset, se.start_time, se.end_time
          FROM public.schedule_entries se
          JOIN public.schedules s ON s.id = se.schedule_id
         WHERE se.employee_id = p_employee
           AND se.entry_date  = p_date
           AND s.tenant_id    = p_company
           AND s.status IN ('approved', 'partially_approved')
         ORDER BY se.updated_at DESC
         LIMIT 1
      ) e
     WHERE COALESCE(e.end_day_offset, 0) = 1
        OR (e.start_time IS NOT NULL AND e.end_time IS NOT NULL
            AND e.end_time < e.start_time)
  ) THEN
    RETURN FALSE;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.get_available_slots(p_company, p_employee, p_service, p_date) gs
     WHERE gs.slot = p_start
  ) THEN
    RETURN TRUE;
  END IF;

  IF p_ignore_booking IS NULL THEN
    RETURN FALSE;
  END IF;

  SELECT COALESCE(duration_minutes, 30)
    INTO v_duration
    FROM public.services
   WHERE id = p_service
     AND company_id = p_company;

  IF v_duration IS NULL THEN
    RETURN FALSE;
  END IF;

  v_end := (p_start::INTERVAL + (v_duration || ' min')::INTERVAL)::TIME;

  RETURN NOT EXISTS (
    SELECT 1
      FROM public.bookings bk
     WHERE bk.company_id = p_company
       AND bk.employee_id = p_employee
       AND bk.booking_date = p_date
       AND bk.id <> p_ignore_booking
       AND LOWER(COALESCE(bk.booking_status::TEXT, '')) NOT IN ('cancelled','canceled','rejected','no_show')
       AND (p_start, v_end) OVERLAPS (
             ((bk.start_time AT TIME ZONE 'America/Sao_Paulo'))::TIME,
             COALESCE(
               ((bk.end_time AT TIME ZONE 'America/Sao_Paulo'))::TIME,
               (((bk.start_time AT TIME ZONE 'America/Sao_Paulo'))::TIME
                  + (COALESCE(bk.duration_minutes, 30) || ' min')::INTERVAL)
             )
           )
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.is_slot_available(UUID, UUID, UUID, DATE, TIME, UUID)
  TO authenticated, anon, service_role;

NOTIFY pgrst, 'reload schema';
