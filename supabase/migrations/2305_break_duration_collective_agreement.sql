-- =====================================================================
-- 2305 — Intervalo por DURAÇÃO + acordo coletivo (redesenho 2026-12-22)
--
-- Até aqui o intervalo era um horário fixo igual para todos
-- (default_break_start/end na jornada, break_start/end no setor e na
-- entry). Agora a jornada define a DURAÇÃO do intervalo (e em quantas
-- partes ele pode ser fracionado) e a escala individual distribui o
-- horário de cada funcionário de forma escalonada
-- (src/lib/breakRules.ts + scheduleEngine.ts), respeitando o teto de
-- pessoas em intervalo ao mesmo tempo configurado no setor.
--
-- Faixas CLT validadas na tela/motor (breakRules.breakDurationError):
-- jornada > 6h = 60–120 min (30–120 com acordo coletivo ativo);
-- 4–6h = mínimo 15; até 4h = opcional (pausa só via acordo).
-- O banco guarda só os limites estruturais (0–240, partes 1–3); a
-- faixa legal depende da jornada e fica na regra pura.
--
-- Acordo coletivo: documento (PDF/imagem) em bucket privado
-- 'collective-agreements', caminho <company_id>/<arquivo>, com a linha
-- em company_collective_agreements. Só quem gerencia folha/RH
-- (hr_can_manage_payroll, 2278) lê/escreve tabela e bucket.
-- collective_agreement_enabled só liga com documento atual anexado
-- (trigger abaixo): a tela envia o documento primeiro e liga depois;
-- para trocar o documento, envia o novo (vira o atual) antes de
-- remover o antigo, ou desliga o acordo antes de remover.
--
-- Nada destrutivo: default_break_start/end e break_start/end
-- permanecem como legado (entries antigas e leitura histórica).
-- Idempotente: pode reaplicar sem sobrescrever ajuste já feito.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Jornada da empresa: duração, fracionamento e acordo coletivo
-- ---------------------------------------------------------------------
ALTER TABLE public.company_work_journey_settings
  ADD COLUMN IF NOT EXISTS break_duration_minutes INTEGER,
  ADD COLUMN IF NOT EXISTS break_parts INTEGER DEFAULT 1,
  ADD COLUMN IF NOT EXISTS collective_agreement_enabled BOOLEAN DEFAULT false;

-- Backfill da duração a partir do horário fixo legado, tratando a
-- virada da meia-noite (ex.: 23:00–00:00 = 60). Início = fim conta
-- como sem intervalo (0), não 24h. Sem horário legado, 60 (padrão da
-- jornada acima de 6h). Só preenche onde está vazio: reaplicar não
-- sobrescreve ajuste. Teto de 240 protege o check abaixo de legado
-- absurdo.
UPDATE public.company_work_journey_settings
   SET break_duration_minutes = CASE
         WHEN default_break_start IS NOT NULL
          AND default_break_end IS NOT NULL
          AND default_break_end <> default_break_start
         THEN LEAST(240, GREATEST(0, ROUND(
           EXTRACT(EPOCH FROM (default_break_end - default_break_start)) / 60
           + CASE WHEN default_break_end < default_break_start THEN 1440 ELSE 0 END
         )::INTEGER))
         WHEN default_break_start IS NOT NULL
          AND default_break_end IS NOT NULL
         THEN 0
         ELSE 60
       END
 WHERE break_duration_minutes IS NULL;

UPDATE public.company_work_journey_settings
   SET break_parts = 1
 WHERE break_parts IS NULL;

UPDATE public.company_work_journey_settings
   SET collective_agreement_enabled = false
 WHERE collective_agreement_enabled IS NULL;

ALTER TABLE public.company_work_journey_settings
  ALTER COLUMN break_duration_minutes SET DEFAULT 60,
  ALTER COLUMN break_duration_minutes SET NOT NULL,
  ALTER COLUMN break_parts SET DEFAULT 1,
  ALTER COLUMN break_parts SET NOT NULL,
  ALTER COLUMN collective_agreement_enabled SET DEFAULT false,
  ALTER COLUMN collective_agreement_enabled SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'company_work_journey_settings_break_duration_check'
  ) THEN
    ALTER TABLE public.company_work_journey_settings
      ADD CONSTRAINT company_work_journey_settings_break_duration_check
      CHECK (break_duration_minutes BETWEEN 0 AND 240);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'company_work_journey_settings_break_parts_check'
  ) THEN
    ALTER TABLE public.company_work_journey_settings
      ADD CONSTRAINT company_work_journey_settings_break_parts_check
      CHECK (break_parts BETWEEN 1 AND 3);
  END IF;
END $$;

COMMENT ON COLUMN public.company_work_journey_settings.break_duration_minutes IS
  'Duração do intervalo intrajornada em minutos (2305). A jornada define a duração; o horário de cada funcionário é escalonado na escala. Faixa CLT validada na tela/motor: >6h 60–120 (30–120 com acordo coletivo), 4–6h mínimo 15, até 4h opcional. default_break_start/end são legado.';
COMMENT ON COLUMN public.company_work_journey_settings.break_parts IS
  'Em quantas partes o intervalo pode ser fracionado (1–3, padrão 1) (2305). As partes são distribuídas ao longo da jornada com trabalho entre elas.';
COMMENT ON COLUMN public.company_work_journey_settings.collective_agreement_enabled IS
  'Acordo coletivo ativo para regras de intervalo (2305): permite reduzir o intervalo de jornada >6h até 30 min e pausa em jornada até 4h. Só liga com documento atual em company_collective_agreements (trigger).';

-- ---------------------------------------------------------------------
-- 2) Setor: teto de simultaneidade e override opcional de duração
-- ---------------------------------------------------------------------
ALTER TABLE public.schedule_sector_configs
  ADD COLUMN IF NOT EXISTS max_simultaneous_breaks INTEGER,
  ADD COLUMN IF NOT EXISTS break_duration_minutes INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'schedule_sector_configs_max_simultaneous_breaks_check'
  ) THEN
    ALTER TABLE public.schedule_sector_configs
      ADD CONSTRAINT schedule_sector_configs_max_simultaneous_breaks_check
      CHECK (max_simultaneous_breaks IS NULL OR max_simultaneous_breaks > 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'schedule_sector_configs_break_duration_check'
  ) THEN
    ALTER TABLE public.schedule_sector_configs
      ADD CONSTRAINT schedule_sector_configs_break_duration_check
      CHECK (break_duration_minutes IS NULL
             OR break_duration_minutes BETWEEN 0 AND 240);
  END IF;
END $$;

COMMENT ON COLUMN public.schedule_sector_configs.max_simultaneous_breaks IS
  'Máximo de pessoas do setor em intervalo ao mesmo tempo (2305). NULL = sem limite rígido, só escalona os inícios.';
COMMENT ON COLUMN public.schedule_sector_configs.break_duration_minutes IS
  'Override opcional da duração do intervalo neste setor, em minutos (2305). NULL herda company_work_journey_settings.break_duration_minutes. break_start/end são legado.';

-- ---------------------------------------------------------------------
-- 3) Entry da escala: partes do intervalo escalonado
-- ---------------------------------------------------------------------
ALTER TABLE public.schedule_entries
  ADD COLUMN IF NOT EXISTS break_parts JSONB;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'schedule_entries_break_parts_check'
  ) THEN
    ALTER TABLE public.schedule_entries
      ADD CONSTRAINT schedule_entries_break_parts_check
      CHECK (break_parts IS NULL OR jsonb_typeof(break_parts) = 'array');
  END IF;
END $$;

COMMENT ON COLUMN public.schedule_entries.break_parts IS
  'Partes do intervalo escalonado do dia (2305): [{"start":"12:00","end":"12:30"}, ...] em HH:MM de relógio (vira a meia-noite no noturno). break_start = início da primeira parte, break_end = fim da última; entre as partes há trabalho. NULL = legado de horário fixo ou sem intervalo por duração.';

-- ---------------------------------------------------------------------
-- 4) Documento do acordo coletivo (metadados; arquivo no bucket)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_collective_agreements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  uploaded_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_at TIMESTAMPTZ,
  removed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  is_current BOOLEAN NOT NULL DEFAULT true
);

-- Um documento atual (não removido) por empresa.
CREATE UNIQUE INDEX IF NOT EXISTS idx_company_collective_agreements_current
  ON public.company_collective_agreements(company_id)
  WHERE is_current AND removed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_company_collective_agreements_company
  ON public.company_collective_agreements(company_id, uploaded_at DESC);

COMMENT ON TABLE public.company_collective_agreements IS
  'Documento do acordo coletivo da empresa (2305). Arquivo no bucket privado collective-agreements, caminho <company_id>/<arquivo>. Um atual por empresa; remoção é lógica (removed_at) para manter histórico.';
COMMENT ON COLUMN public.company_collective_agreements.storage_path IS
  'Caminho no bucket collective-agreements: <company_id>/<arquivo>. O primeiro segmento é o company_id usado nas policies de storage.';
COMMENT ON COLUMN public.company_collective_agreements.is_current IS
  'Documento vigente do acordo. Trocar = inserir o novo como atual e desmarcar/remover o antigo.';

ALTER TABLE public.company_collective_agreements ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS company_collective_agreements_hr_manage
  ON public.company_collective_agreements;
CREATE POLICY company_collective_agreements_hr_manage
  ON public.company_collective_agreements
  FOR ALL TO authenticated
  USING (public.hr_can_manage_payroll(company_id))
  WITH CHECK (public.hr_can_manage_payroll(company_id));

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.company_collective_agreements TO authenticated;
GRANT ALL ON public.company_collective_agreements TO service_role;

-- ---------------------------------------------------------------------
-- 5) Bucket privado do acordo coletivo
--    Mesmo padrão do time-clock-selfies (2270), com escrita liberada
--    para quem gerencia folha/RH (upload é pela tela, não Edge
--    Function). Caminho: <company_id>/<arquivo>. O CASE com regex
--    evita erro de cast quando o primeiro segmento não é UUID.
-- ---------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public)
VALUES ('collective-agreements', 'collective-agreements', false)
ON CONFLICT (id) DO UPDATE SET public = false;

DROP POLICY IF EXISTS collective_agreements_select ON storage.objects;
CREATE POLICY collective_agreements_select ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'collective-agreements'
    AND CASE
          WHEN split_part(name, '/', 1) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          THEN public.hr_can_manage_payroll(split_part(name, '/', 1)::uuid)
          ELSE false
        END
  );

DROP POLICY IF EXISTS collective_agreements_insert ON storage.objects;
CREATE POLICY collective_agreements_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'collective-agreements'
    AND CASE
          WHEN split_part(name, '/', 1) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          THEN public.hr_can_manage_payroll(split_part(name, '/', 1)::uuid)
          ELSE false
        END
  );

DROP POLICY IF EXISTS collective_agreements_update ON storage.objects;
CREATE POLICY collective_agreements_update ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'collective-agreements'
    AND CASE
          WHEN split_part(name, '/', 1) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          THEN public.hr_can_manage_payroll(split_part(name, '/', 1)::uuid)
          ELSE false
        END
  )
  WITH CHECK (
    bucket_id = 'collective-agreements'
    AND CASE
          WHEN split_part(name, '/', 1) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          THEN public.hr_can_manage_payroll(split_part(name, '/', 1)::uuid)
          ELSE false
        END
  );

DROP POLICY IF EXISTS collective_agreements_delete ON storage.objects;
CREATE POLICY collective_agreements_delete ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'collective-agreements'
    AND CASE
          WHEN split_part(name, '/', 1) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          THEN public.hr_can_manage_payroll(split_part(name, '/', 1)::uuid)
          ELSE false
        END
  );

-- ---------------------------------------------------------------------
-- 6) Trava: acordo ligado exige documento atual anexado
--    - Ligar collective_agreement_enabled sem documento atual: recusa.
--    - Remover/desmarcar o documento atual com o acordo ligado e sem
--      outro atual: recusa (envie o novo antes, ou desligue antes).
--    DELETE físico não é travado de propósito: limpeza administrativa
--    e cascade de exclusão da empresa não podem ficar presos aqui;
--    a remoção normal é lógica (removed_at).
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.company_collective_agreement_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_TABLE_NAME = 'company_work_journey_settings' THEN
    IF NEW.collective_agreement_enabled AND NOT EXISTS (
      SELECT 1 FROM public.company_collective_agreements a
       WHERE a.company_id = NEW.company_id
         AND a.is_current
         AND a.removed_at IS NULL
    ) THEN
      RAISE EXCEPTION 'Para ativar o acordo coletivo, anexe primeiro o documento do acordo.'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- company_collective_agreements: a linha era o documento atual e
  -- deixa de ser (removida ou desmarcada).
  IF OLD.is_current AND OLD.removed_at IS NULL
     AND (NOT NEW.is_current OR NEW.removed_at IS NOT NULL)
     AND EXISTS (
       SELECT 1 FROM public.company_work_journey_settings j
        WHERE j.company_id = OLD.company_id
          AND j.collective_agreement_enabled
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.company_collective_agreements a
        WHERE a.company_id = OLD.company_id
          AND a.id <> OLD.id
          AND a.is_current
          AND a.removed_at IS NULL
     ) THEN
    RAISE EXCEPTION 'O acordo coletivo está ativo e este é o documento atual. Envie o novo documento antes de remover este, ou desative o acordo coletivo primeiro.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_journey_collective_agreement_guard
  ON public.company_work_journey_settings;
CREATE TRIGGER trg_journey_collective_agreement_guard
  BEFORE INSERT OR UPDATE OF collective_agreement_enabled, company_id
  ON public.company_work_journey_settings
  FOR EACH ROW EXECUTE FUNCTION public.company_collective_agreement_guard();

DROP TRIGGER IF EXISTS trg_collective_agreement_document_guard
  ON public.company_collective_agreements;
CREATE TRIGGER trg_collective_agreement_document_guard
  BEFORE UPDATE OF is_current, removed_at
  ON public.company_collective_agreements
  FOR EACH ROW EXECUTE FUNCTION public.company_collective_agreement_guard();

NOTIFY pgrst, 'reload schema';

-- =====================================================================
-- 7) Intervalo excedente: retorno além do devido (complemento do
--    Luis, 2026-12-22)
--
-- Intervalo não entra em horas trabalhadas (worked já desconta o
-- intervalo real desde a 2270/2304). Retorno de intervalo além do
-- break_end esperado, descontada a tolerância de atraso, é o
-- "intervalo excedente": a MESMA conta que já entra em late_minutes,
-- agora também gravada separada em break_excess_minutes para a folha
-- saber a porção e não contar duas vezes.
--   retorno 30 min além do devido, tolerância 5 → excedente 25
--   retorno exato (ou dentro da tolerância)     → excedente 0
--
-- Destino do excedente, pelo modo do setor (overtime_pay_mode, agora
-- sempre resolvido quando há escala esperada, não só com hora extra):
--   setor em banco   → débito no banco de horas (seção 8); a folha
--                      NÃO desconta essa porção de novo em dinheiro.
--   setor em dinheiro → sem débito no banco; o desconto segue na
--                      folha via late_minutes, como já era.
-- =====================================================================

ALTER TABLE public.hr_time_clock_daily_summaries
  ADD COLUMN IF NOT EXISTS break_excess_minutes INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'hr_time_clock_daily_summaries_break_excess_check'
  ) THEN
    ALTER TABLE public.hr_time_clock_daily_summaries
      ADD CONSTRAINT hr_time_clock_daily_summaries_break_excess_check
      CHECK (break_excess_minutes >= 0);
  END IF;
END $$;

COMMENT ON COLUMN public.hr_time_clock_daily_summaries.break_excess_minutes IS
  'Intervalo excedente do dia (2305): retorno de intervalo além do break_end esperado, menos a tolerância de atraso. É a mesma porção já incluída em late_minutes, gravada separada: setor em banco debita do banco de horas e a folha não desconta em dinheiro de novo; setor em dinheiro desconta via late_minutes. Intervalo exato = 0 e worked_minutes já exclui o intervalo real.';
COMMENT ON COLUMN public.hr_time_clock_daily_summaries.overtime_pay_mode IS
  'Modo do setor no dia (money/bank), resolvido sempre que há escala esperada (2305), não só quando há hora extra: é ele que decide se o intervalo excedente debita do banco ou desconta em dinheiro na folha. NULL = sem escala esperada.';

-- Resumo diário: mesma função da 2304, com break_excess_minutes e
-- overtime_pay_mode sempre resolvido pelo setor.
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
  v_late_tolerance INTEGER := 5;     -- [2304] tolerância de atraso/saída antecipada
  v_overtime_tolerance INTEGER := 5; -- [2304] tolerância antes de contar hora extra
  v_shift_end_at TIMESTAMPTZ;     -- [2292] fim absoluto do turno
  v_in TIMESTAMPTZ; v_bs TIMESTAMPTZ; v_be TIMESTAMPTZ; v_out TIMESTAMPTZ;
  v_expected_minutes INTEGER;
  v_expected_break_minutes INTEGER := 0;  -- [2292]
  v_worked INTEGER; v_break INTEGER;
  v_late INTEGER := 0; v_early INTEGER := 0; v_overtime INTEGER := 0;
  v_break_excess INTEGER := 0;    -- [2305] retorno de intervalo além do devido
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
    -- [2305] Modo do setor sempre resolvido quando há escala
    -- esperada (antes só com hora extra > 0): sem isso, dia com
    -- intervalo excedente e sem hora extra não saberia se debita do
    -- banco ou desconta em dinheiro. Sem regra do setor, dinheiro.
    SELECT COALESCE(otr.pay_mode, 'money') INTO v_pay_mode
    FROM public.employees e
    LEFT JOIN public.company_groups g ON g.id = e.org_group_id
    LEFT JOIN public.company_overtime_rules otr
      ON otr.company_id = e.company_id AND otr.sector_id = g.sector_id
    WHERE e.id = p_employee_id;
    v_pay_mode := COALESCE(v_pay_mode, 'money');
  END IF;
  SELECT COALESCE(j.late_tolerance_minutes, 5),
         COALESCE(j.overtime_tolerance_minutes, 5)
    INTO v_late_tolerance, v_overtime_tolerance
    FROM public.company_work_journey_settings j
   WHERE j.company_id = v_company_id;
  v_late_tolerance := COALESCE(v_late_tolerance, 5);
  v_overtime_tolerance := COALESCE(v_overtime_tolerance, 5);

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
    -- Intervalo (o devido e o excedente) fora das horas trabalhadas.
    v_worked := GREATEST(0,
      (EXTRACT(EPOCH FROM (v_out - v_in)) / 60)::int - v_break);
    IF v_has_expected THEN
      -- [2304] Atraso conta só o excedente além da tolerância de
      -- atraso (regra que já existia): atraso de 12 com tolerância 5
      -- registra 7. Vale para entrada e retorno de intervalo.
      v_late := GREATEST(0,
        (EXTRACT(EPOCH FROM (
          v_in - ((p_work_date + v_exp.start_time) AT TIME ZONE 'America/Sao_Paulo')
        )) / 60)::int - v_late_tolerance);
      IF v_be IS NOT NULL AND v_exp.break_end IS NOT NULL THEN
        -- [2305] A porção do retorno além do devido entra em
        -- late_minutes (como já entrava) E fica gravada separada em
        -- break_excess_minutes: retorno 30 além, tolerância 5 → 25
        -- nos dois. Com break_parts, break_end é o fim da última
        -- parte (seção 3); retorno exato → 0.
        v_break_excess := GREATEST(0,
          (EXTRACT(EPOCH FROM (
            v_be - (((p_work_date
              + CASE WHEN v_offset = 1 AND v_exp.break_end < v_exp.start_time
                     THEN 1 ELSE 0 END)
              + v_exp.break_end) AT TIME ZONE 'America/Sao_Paulo')
          )) / 60)::int - v_late_tolerance);
        v_late := v_late + v_break_excess;
      END IF;
      -- [2292] Fim no dia seguinte quando o plantão vira a meia-noite.
      -- [2304] Saída antecipada usa a tolerância de atraso.
      v_early := GREATEST(0,
        (EXTRACT(EPOCH FROM (v_shift_end_at - v_out)) / 60)::int - v_late_tolerance);
      -- [2304] Hora extra só além da jornada, descontada a tolerância
      -- de hora extra (excedente, mesma regra do atraso).
      v_overtime := GREATEST(0, v_worked - v_expected_minutes - v_overtime_tolerance);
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
    break_excess_minutes,
    is_complete, is_absent, refreshed_at
  ) VALUES (
    v_company_id, p_employee_id, p_work_date, v_status,
    v_in, v_bs, v_be, v_out,
    CASE WHEN v_complete THEN v_worked END,
    CASE WHEN v_complete THEN v_break END,
    v_expected_minutes,
    v_late, v_early, v_overtime, v_pay_mode,
    v_break_excess,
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
    break_excess_minutes = EXCLUDED.break_excess_minutes,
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
-- 8) Débito do intervalo excedente no banco de horas
--
-- Setor em banco: o excedente debita do saldo (kind 'debit',
-- source 'break_excess', um por funcionário+dia pelo índice único
-- de 2302). Sem saldo, o saldo fica negativo no extrato — é dívida
-- a compensar com hora extra futura, não desconto automático.
-- time_bank_allow_negative NÃO governa este débito: ela continua
-- governando só a compensação manual do RH (hr_time_bank_compensate,
-- 2302), que é o RH tirando saldo; o excedente é fato do ponto e
-- entra sempre, senão o funcionário em banco não pagaria o retorno
-- atrasado em lugar nenhum (a folha não desconta essa porção).
-- Setor em dinheiro: nenhum débito; desconto na folha via late.
--
-- Carimbo de competência/folha-alvo igual ao crédito (2303): mesmo
-- corte de apuração + defasagem, gravado na sincronização e sem
-- mudar com configuração nova. expires_at NULL: dívida não vence
-- (vencimento é do crédito a compensar).
-- ---------------------------------------------------------------------

-- Novo kind 'debit': troca o CHECK de 2302 (inline, sem nome fixo)
-- por um nomeado com os cinco valores. Idempotente: reaplicar
-- derruba e recria o mesmo CHECK.
DO $$
DECLARE
  v_constraint TEXT;
BEGIN
  FOR v_constraint IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.hr_time_bank_entries'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%credit%'
       AND pg_get_constraintdef(oid) LIKE '%compensation%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.hr_time_bank_entries DROP CONSTRAINT %I',
      v_constraint
    );
  END LOOP;
  ALTER TABLE public.hr_time_bank_entries
    ADD CONSTRAINT hr_time_bank_entries_kind_check
    CHECK (kind IN ('credit', 'compensation', 'payout', 'adjustment', 'debit'));
END $$;

COMMENT ON COLUMN public.hr_time_bank_entries.kind IS
  'credit = hora extra do ponto em setor banco; debit = intervalo excedente do ponto em setor banco (2305, minutes negativo, pode deixar o saldo devendo); compensation/payout/adjustment = lançamentos do RH/folha.';
COMMENT ON COLUMN public.company_payroll_settings.time_bank_allow_negative IS
  'Permite compensação manual do RH além do saldo (2302). Não governa o débito de intervalo excedente (2305): ele é fato do ponto, entra sempre em setor banco e pode deixar o saldo negativo (dívida) mesmo com esta configuração desligada.';

-- Sincronização: mesma função da 2303, mais o débito do excedente.
-- Idempotente dos dois lados: sincronizar de novo atualiza minutos
-- sem duplicar; excedente zerado (ou setor que virou dinheiro)
-- remove o débito daquele dia. Retorna créditos + débitos gravados.
CREATE OR REPLACE FUNCTION public.hr_time_bank_sync(
  p_company_id UUID,
  p_from DATE,
  p_to DATE
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_months INTEGER;
  v_cut_day INTEGER;
  v_lag INTEGER;
  v_count INTEGER;
  v_debit_count INTEGER;
BEGIN
  IF NOT public.hr_can_manage_payroll(p_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para gerenciar o banco de horas desta empresa';
  END IF;
  SELECT COALESCE(time_bank_compensation_months, 6),
         apuration_cut_day,
         COALESCE(time_bank_lag_months, 1)
    INTO v_months, v_cut_day, v_lag
  FROM public.company_payroll_settings WHERE company_id = p_company_id;
  v_months := COALESCE(v_months, 6);
  v_lag := LEAST(2, GREATEST(0, COALESCE(v_lag, 1)));

  DELETE FROM public.hr_time_bank_entries b
  WHERE b.company_id = p_company_id
    AND b.source = 'time_clock'
    AND b.entry_date BETWEEN p_from AND p_to
    AND NOT EXISTS (
      SELECT 1 FROM public.hr_time_clock_daily_summaries s
      WHERE s.company_id = b.company_id
        AND s.employee_id = b.employee_id
        AND s.work_date = b.entry_date
        AND s.overtime_pay_mode = 'bank'
        AND s.overtime_minutes > 0
    );

  -- [2305] Débito órfão sai: excedente zerado no recálculo, resumo
  -- apagado ou setor que deixou de ser banco.
  DELETE FROM public.hr_time_bank_entries b
  WHERE b.company_id = p_company_id
    AND b.source = 'break_excess'
    AND b.entry_date BETWEEN p_from AND p_to
    AND NOT EXISTS (
      SELECT 1 FROM public.hr_time_clock_daily_summaries s
      WHERE s.company_id = b.company_id
        AND s.employee_id = b.employee_id
        AND s.work_date = b.entry_date
        AND s.overtime_pay_mode = 'bank'
        AND s.break_excess_minutes > 0
    );

  INSERT INTO public.hr_time_bank_entries (
    company_id, employee_id, entry_date, kind, minutes, source, source_ref,
    reason, expires_at, apuration_year, apuration_month, target_year, target_month
  )
  SELECT
    s.company_id, s.employee_id, s.work_date, 'credit', s.overtime_minutes,
    'time_clock', s.work_date::text, 'Hora extra do ponto (setor em banco de horas)',
    (s.work_date + (v_months || ' months')::interval)::date,
    EXTRACT(YEAR FROM c.comp)::int,
    EXTRACT(MONTH FROM c.comp)::int,
    EXTRACT(YEAR FROM c.comp + (v_lag || ' months')::interval)::int,
    EXTRACT(MONTH FROM c.comp + (v_lag || ' months')::interval)::int
  FROM public.hr_time_clock_daily_summaries s,
       LATERAL (SELECT public.hr_time_bank_apuration_competence(s.work_date, v_cut_day) AS comp) c
  WHERE s.company_id = p_company_id
    AND s.work_date BETWEEN p_from AND p_to
    AND s.overtime_pay_mode = 'bank'
    AND s.overtime_minutes > 0
  ON CONFLICT (employee_id, source, source_ref) WHERE source_ref IS NOT NULL
  DO UPDATE SET
    minutes = EXCLUDED.minutes,
    expires_at = EXCLUDED.expires_at,
    apuration_year = COALESCE(public.hr_time_bank_entries.apuration_year, EXCLUDED.apuration_year),
    apuration_month = COALESCE(public.hr_time_bank_entries.apuration_month, EXCLUDED.apuration_month),
    target_year = COALESCE(public.hr_time_bank_entries.target_year, EXCLUDED.target_year),
    target_month = COALESCE(public.hr_time_bank_entries.target_month, EXCLUDED.target_month),
    updated_at = now();

  GET DIAGNOSTICS v_count = ROW_COUNT;

  -- [2305] Débito do intervalo excedente, só setor em banco. Mesmo
  -- carimbo do crédito; folha-alvo original não muda com
  -- configuração nova; sem vencimento.
  INSERT INTO public.hr_time_bank_entries (
    company_id, employee_id, entry_date, kind, minutes, source, source_ref,
    reason, expires_at, apuration_year, apuration_month, target_year, target_month
  )
  SELECT
    s.company_id, s.employee_id, s.work_date, 'debit', -s.break_excess_minutes,
    'break_excess', s.work_date::text,
    'Intervalo excedente (retorno além do devido)',
    NULL,
    EXTRACT(YEAR FROM c.comp)::int,
    EXTRACT(MONTH FROM c.comp)::int,
    EXTRACT(YEAR FROM c.comp + (v_lag || ' months')::interval)::int,
    EXTRACT(MONTH FROM c.comp + (v_lag || ' months')::interval)::int
  FROM public.hr_time_clock_daily_summaries s,
       LATERAL (SELECT public.hr_time_bank_apuration_competence(s.work_date, v_cut_day) AS comp) c
  WHERE s.company_id = p_company_id
    AND s.work_date BETWEEN p_from AND p_to
    AND s.overtime_pay_mode = 'bank'
    AND s.break_excess_minutes > 0
  ON CONFLICT (employee_id, source, source_ref) WHERE source_ref IS NOT NULL
  DO UPDATE SET
    kind = 'debit',
    minutes = EXCLUDED.minutes,
    reason = EXCLUDED.reason,
    expires_at = NULL,
    apuration_year = COALESCE(public.hr_time_bank_entries.apuration_year, EXCLUDED.apuration_year),
    apuration_month = COALESCE(public.hr_time_bank_entries.apuration_month, EXCLUDED.apuration_month),
    target_year = COALESCE(public.hr_time_bank_entries.target_year, EXCLUDED.target_year),
    target_month = COALESCE(public.hr_time_bank_entries.target_month, EXCLUDED.target_month),
    updated_at = now();

  GET DIAGNOSTICS v_debit_count = ROW_COUNT;
  RETURN v_count + v_debit_count;
END;
$$;

GRANT EXECUTE ON FUNCTION public.hr_time_bank_sync(UUID, DATE, DATE) TO authenticated;

NOTIFY pgrst, 'reload schema';

-- =====================================================================
-- 9) Tratativa de batida esquecida (Luis, 2026-12-22)
--
-- Cenário A: entrada, saída p/ intervalo, esquece o retorno, bate a
-- saída final (3 registros). Cenário B: entrada, saída p/ intervalo,
-- retorno, esquece a saída final (3 registros). O sistema não pode
-- sair debitando/descontando simplesmente: dia ímpar ou em sequência
-- impossível fica PENDENTE (status incomplete + incomplete_reason em
-- português) até o gestor completar/corrigir pelo ajuste auditado
-- que já existe (hr_time_clock_adjust_punch, motivo obrigatório).
--
-- Enquanto pendente: worked/break NULL e late/early/overtime/
-- break_excess = 0 no resumo (já era assim para A/B; agora vale
-- também para sequência impossível, que antes podia virar
-- "completo" — ex.: retorno sem saída p/ intervalo debitava
-- excedente, saída antes da entrada gerava minutos absurdos).
-- hr_time_bank_sync ignora dia incompleto dos dois lados (não cria
-- crédito/débito e apaga o órfão se o dia voltar a ficar pendente),
-- e a folha não desconta nem paga extra do dia pendente (regra pura
-- em src/lib/timeBank.ts + HrPayrollRuns). Corrigido pelo ajuste, o
-- resumo recalcula inteiro e a sincronização idempotente (2302)
-- grava crédito/débito uma vez só, sem duplicar.
--
-- Esta seção substitui as definições das seções 7/8 acima (mesma
-- migration, ainda não aplicada) e a do ajuste da 2272.
-- =====================================================================

ALTER TABLE public.hr_time_clock_daily_summaries
  ADD COLUMN IF NOT EXISTS incomplete_reason TEXT;

COMMENT ON COLUMN public.hr_time_clock_daily_summaries.incomplete_reason IS
  'Motivo da pendência quando status=incomplete (2305): falta retorno do intervalo / falta saída final / falta entrada / batida fora de ordem ou duplicada. NULL nos demais status. Dia pendente não debita banco, não desconta na folha nem paga hora extra até o gestor completar/corrigir pelo ajuste auditado.';

-- Resumo diário: mesma função da seção 7, com motivo da pendência e
-- sequência impossível/duplicada também pendente (nunca "completo").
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
  v_late_tolerance INTEGER := 5;     -- [2304] tolerância de atraso/saída antecipada
  v_overtime_tolerance INTEGER := 5; -- [2304] tolerância antes de contar hora extra
  v_shift_end_at TIMESTAMPTZ;     -- [2292] fim absoluto do turno
  v_in TIMESTAMPTZ; v_bs TIMESTAMPTZ; v_be TIMESTAMPTZ; v_out TIMESTAMPTZ;
  v_expected_minutes INTEGER;
  v_expected_break_minutes INTEGER := 0;  -- [2292]
  v_worked INTEGER; v_break INTEGER;
  v_late INTEGER := 0; v_early INTEGER := 0; v_overtime INTEGER := 0;
  v_break_excess INTEGER := 0;    -- [2305] retorno de intervalo além do devido
  v_pay_mode TEXT;
  v_status TEXT;
  v_complete BOOLEAN := false;
  v_absent BOOLEAN := false;
  v_reason TEXT;                  -- [2305] motivo da pendência
  v_dup BOOLEAN := false;         -- [2305] mesmo tipo batido 2x no dia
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
    -- [2305] Modo do setor sempre resolvido quando há escala
    -- esperada (antes só com hora extra > 0): sem isso, dia com
    -- intervalo excedente e sem hora extra não saberia se debita do
    -- banco ou desconta em dinheiro. Sem regra do setor, dinheiro.
    SELECT COALESCE(otr.pay_mode, 'money') INTO v_pay_mode
    FROM public.employees e
    LEFT JOIN public.company_groups g ON g.id = e.org_group_id
    LEFT JOIN public.company_overtime_rules otr
      ON otr.company_id = e.company_id AND otr.sector_id = g.sector_id
    WHERE e.id = p_employee_id;
    v_pay_mode := COALESCE(v_pay_mode, 'money');
  END IF;
  SELECT COALESCE(j.late_tolerance_minutes, 5),
         COALESCE(j.overtime_tolerance_minutes, 5)
    INTO v_late_tolerance, v_overtime_tolerance
    FROM public.company_work_journey_settings j
   WHERE j.company_id = v_company_id;
  v_late_tolerance := COALESCE(v_late_tolerance, 5);
  v_overtime_tolerance := COALESCE(v_overtime_tolerance, 5);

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
    ORDER BY eff_at
  LOOP
    IF r.voided THEN CONTINUE; END IF;
    -- [2305] Duplicada do mesmo tipo: a UNIQUE da 2270 já impede no
    -- banco, mas se um dia existir (importação/legado), o dia fica
    -- pendente em vez de uma batida sobrescrever a outra em silêncio.
    IF r.punch_type = 'clock_in' THEN
      IF v_in IS NOT NULL THEN v_dup := true; ELSE v_in := r.eff_at; END IF;
    ELSIF r.punch_type = 'break_start' THEN
      IF v_bs IS NOT NULL THEN v_dup := true; ELSE v_bs := r.eff_at; END IF;
    ELSIF r.punch_type = 'break_end' THEN
      IF v_be IS NOT NULL THEN v_dup := true; ELSE v_be := r.eff_at; END IF;
    ELSIF r.punch_type = 'clock_out' THEN
      IF v_out IS NOT NULL THEN v_dup := true; ELSE v_out := r.eff_at; END IF;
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

  -- [2305] Tratativa: motivo da pendência (mesma regra pura de
  -- src/lib/timeClock.ts incompleteReason). Qualquer motivo = dia
  -- pendente: minutos zerados abaixo, sem débito/desconto/extra.
  IF v_dup THEN
    v_reason := 'Batida duplicada no dia — confira os registros';
  ELSIF v_be IS NOT NULL AND v_bs IS NULL THEN
    v_reason := 'Batida fora de ordem: retorno de intervalo sem saída para o intervalo';
  ELSIF v_bs IS NOT NULL AND v_in IS NOT NULL AND v_bs < v_in THEN
    v_reason := 'Batida fora de ordem: saída para o intervalo antes da entrada';
  ELSIF v_be IS NOT NULL AND v_bs IS NOT NULL AND v_be < v_bs THEN
    v_reason := 'Batida fora de ordem: retorno antes da saída para o intervalo';
  ELSIF v_out IS NOT NULL AND v_be IS NOT NULL AND v_out < v_be THEN
    v_reason := 'Batida fora de ordem: saída final antes do retorno do intervalo';
  ELSIF v_out IS NOT NULL AND v_bs IS NOT NULL AND v_be IS NULL AND v_out < v_bs THEN
    v_reason := 'Batida fora de ordem: saída final antes da saída para o intervalo';
  ELSIF v_out IS NOT NULL AND v_in IS NOT NULL AND v_out <= v_in THEN
    v_reason := 'Batida fora de ordem: saída final antes ou junto da entrada';
  ELSIF v_out IS NOT NULL AND v_in IS NOT NULL
        AND v_out - v_in > interval '24 hours' THEN
    v_reason := 'Batida fora de ordem: saída final mais de 24h depois da entrada';
  ELSIF v_in IS NULL
        AND (v_bs IS NOT NULL OR v_be IS NOT NULL OR v_out IS NOT NULL) THEN
    v_reason := 'Falta entrada';
  ELSIF v_bs IS NOT NULL AND v_be IS NULL AND v_out IS NOT NULL THEN
    -- Cenário A: esqueceu o retorno e bateu a saída final.
    v_reason := 'Falta retorno do intervalo';
  ELSIF v_bs IS NOT NULL AND v_be IS NULL THEN
    v_reason := 'Falta retorno do intervalo e saída final';
  ELSIF v_in IS NOT NULL AND v_out IS NULL THEN
    -- Cenário B: retornou do intervalo e esqueceu a saída final.
    v_reason := 'Falta saída final';
  END IF;

  v_complete := v_reason IS NULL
    AND v_in IS NOT NULL AND v_out IS NOT NULL
    AND (v_bs IS NULL OR v_be IS NOT NULL);

  IF v_complete THEN
    v_break := CASE WHEN v_bs IS NOT NULL AND v_be IS NOT NULL
                    THEN GREATEST(0, (EXTRACT(EPOCH FROM (v_be - v_bs)) / 60)::int)
                    ELSE 0 END;
    -- Intervalo (o devido e o excedente) fora das horas trabalhadas.
    v_worked := GREATEST(0,
      (EXTRACT(EPOCH FROM (v_out - v_in)) / 60)::int - v_break);
    IF v_has_expected THEN
      -- [2304] Atraso conta só o excedente além da tolerância de
      -- atraso (regra que já existia): atraso de 12 com tolerância 5
      -- registra 7. Vale para entrada e retorno de intervalo.
      v_late := GREATEST(0,
        (EXTRACT(EPOCH FROM (
          v_in - ((p_work_date + v_exp.start_time) AT TIME ZONE 'America/Sao_Paulo')
        )) / 60)::int - v_late_tolerance);
      IF v_be IS NOT NULL AND v_exp.break_end IS NOT NULL THEN
        -- [2305] A porção do retorno além do devido entra em
        -- late_minutes (como já entrava) E fica gravada separada em
        -- break_excess_minutes: retorno 30 além, tolerância 5 → 25
        -- nos dois. Com break_parts, break_end é o fim da última
        -- parte (seção 3); retorno exato → 0.
        v_break_excess := GREATEST(0,
          (EXTRACT(EPOCH FROM (
            v_be - (((p_work_date
              + CASE WHEN v_offset = 1 AND v_exp.break_end < v_exp.start_time
                     THEN 1 ELSE 0 END)
              + v_exp.break_end) AT TIME ZONE 'America/Sao_Paulo')
          )) / 60)::int - v_late_tolerance);
        v_late := v_late + v_break_excess;
      END IF;
      -- [2292] Fim no dia seguinte quando o plantão vira a meia-noite.
      -- [2304] Saída antecipada usa a tolerância de atraso.
      v_early := GREATEST(0,
        (EXTRACT(EPOCH FROM (v_shift_end_at - v_out)) / 60)::int - v_late_tolerance);
      -- [2304] Hora extra só além da jornada, descontada a tolerância
      -- de hora extra (excedente, mesma regra do atraso).
      v_overtime := GREATEST(0, v_worked - v_expected_minutes - v_overtime_tolerance);
    END IF;
  END IF;
  -- Dia pendente: v_late/v_early/v_overtime/v_break_excess ficam 0 e
  -- worked/break NULL — nada debita, desconta ou paga até resolver.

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
    break_excess_minutes, incomplete_reason,
    is_complete, is_absent, refreshed_at
  ) VALUES (
    v_company_id, p_employee_id, p_work_date, v_status,
    v_in, v_bs, v_be, v_out,
    CASE WHEN v_complete THEN v_worked END,
    CASE WHEN v_complete THEN v_break END,
    v_expected_minutes,
    v_late, v_early, v_overtime, v_pay_mode,
    v_break_excess,
    CASE WHEN v_status = 'incomplete' THEN v_reason END,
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
    break_excess_minutes = EXCLUDED.break_excess_minutes,
    incomplete_reason = EXCLUDED.incomplete_reason,
    is_complete = EXCLUDED.is_complete,
    is_absent = EXCLUDED.is_absent,
    refreshed_at = now();
END;
$$;

REVOKE EXECUTE ON FUNCTION public.hr_time_clock_refresh_summary_day(UUID, DATE)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_refresh_summary_day(UUID, DATE)
  TO service_role;

-- Sincronização do banco: mesma função da seção 8, ignorando dia
-- incompleto/pendente dos dois lados. Os minutos do dia pendente já
-- são 0 no resumo; a trava aqui é a segunda linha de defesa (resumo
-- antigo/defasado) e faz o débito/crédito órfão sair se o dia voltar
-- a ficar pendente depois de já ter sincronizado.
CREATE OR REPLACE FUNCTION public.hr_time_bank_sync(
  p_company_id UUID,
  p_from DATE,
  p_to DATE
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_months INTEGER;
  v_cut_day INTEGER;
  v_lag INTEGER;
  v_count INTEGER;
  v_debit_count INTEGER;
BEGIN
  IF NOT public.hr_can_manage_payroll(p_company_id) THEN
    RAISE EXCEPTION 'Sem permissão para gerenciar o banco de horas desta empresa';
  END IF;
  SELECT COALESCE(time_bank_compensation_months, 6),
         apuration_cut_day,
         COALESCE(time_bank_lag_months, 1)
    INTO v_months, v_cut_day, v_lag
  FROM public.company_payroll_settings WHERE company_id = p_company_id;
  v_months := COALESCE(v_months, 6);
  v_lag := LEAST(2, GREATEST(0, COALESCE(v_lag, 1)));

  DELETE FROM public.hr_time_bank_entries b
  WHERE b.company_id = p_company_id
    AND b.source = 'time_clock'
    AND b.entry_date BETWEEN p_from AND p_to
    AND NOT EXISTS (
      SELECT 1 FROM public.hr_time_clock_daily_summaries s
      WHERE s.company_id = b.company_id
        AND s.employee_id = b.employee_id
        AND s.work_date = b.entry_date
        AND s.is_complete
        AND s.status <> 'incomplete'
        AND s.overtime_pay_mode = 'bank'
        AND s.overtime_minutes > 0
    );

  -- [2305] Débito órfão sai: excedente zerado no recálculo, resumo
  -- apagado, setor que deixou de ser banco ou dia que voltou a ficar
  -- pendente (batida anulada/esquecida depois do débito).
  DELETE FROM public.hr_time_bank_entries b
  WHERE b.company_id = p_company_id
    AND b.source = 'break_excess'
    AND b.entry_date BETWEEN p_from AND p_to
    AND NOT EXISTS (
      SELECT 1 FROM public.hr_time_clock_daily_summaries s
      WHERE s.company_id = b.company_id
        AND s.employee_id = b.employee_id
        AND s.work_date = b.entry_date
        AND s.is_complete
        AND s.status <> 'incomplete'
        AND s.overtime_pay_mode = 'bank'
        AND s.break_excess_minutes > 0
    );

  INSERT INTO public.hr_time_bank_entries (
    company_id, employee_id, entry_date, kind, minutes, source, source_ref,
    reason, expires_at, apuration_year, apuration_month, target_year, target_month
  )
  SELECT
    s.company_id, s.employee_id, s.work_date, 'credit', s.overtime_minutes,
    'time_clock', s.work_date::text, 'Hora extra do ponto (setor em banco de horas)',
    (s.work_date + (v_months || ' months')::interval)::date,
    EXTRACT(YEAR FROM c.comp)::int,
    EXTRACT(MONTH FROM c.comp)::int,
    EXTRACT(YEAR FROM c.comp + (v_lag || ' months')::interval)::int,
    EXTRACT(MONTH FROM c.comp + (v_lag || ' months')::interval)::int
  FROM public.hr_time_clock_daily_summaries s,
       LATERAL (SELECT public.hr_time_bank_apuration_competence(s.work_date, v_cut_day) AS comp) c
  WHERE s.company_id = p_company_id
    AND s.work_date BETWEEN p_from AND p_to
    AND s.is_complete
    AND s.status <> 'incomplete'
    AND s.overtime_pay_mode = 'bank'
    AND s.overtime_minutes > 0
  ON CONFLICT (employee_id, source, source_ref) WHERE source_ref IS NOT NULL
  DO UPDATE SET
    minutes = EXCLUDED.minutes,
    expires_at = EXCLUDED.expires_at,
    apuration_year = COALESCE(public.hr_time_bank_entries.apuration_year, EXCLUDED.apuration_year),
    apuration_month = COALESCE(public.hr_time_bank_entries.apuration_month, EXCLUDED.apuration_month),
    target_year = COALESCE(public.hr_time_bank_entries.target_year, EXCLUDED.target_year),
    target_month = COALESCE(public.hr_time_bank_entries.target_month, EXCLUDED.target_month),
    updated_at = now();

  GET DIAGNOSTICS v_count = ROW_COUNT;

  -- [2305] Débito do intervalo excedente, só setor em banco e dia
  -- resolvido. Mesmo carimbo do crédito; folha-alvo original não
  -- muda com configuração nova; sem vencimento.
  INSERT INTO public.hr_time_bank_entries (
    company_id, employee_id, entry_date, kind, minutes, source, source_ref,
    reason, expires_at, apuration_year, apuration_month, target_year, target_month
  )
  SELECT
    s.company_id, s.employee_id, s.work_date, 'debit', -s.break_excess_minutes,
    'break_excess', s.work_date::text,
    'Intervalo excedente (retorno além do devido)',
    NULL,
    EXTRACT(YEAR FROM c.comp)::int,
    EXTRACT(MONTH FROM c.comp)::int,
    EXTRACT(YEAR FROM c.comp + (v_lag || ' months')::interval)::int,
    EXTRACT(MONTH FROM c.comp + (v_lag || ' months')::interval)::int
  FROM public.hr_time_clock_daily_summaries s,
       LATERAL (SELECT public.hr_time_bank_apuration_competence(s.work_date, v_cut_day) AS comp) c
  WHERE s.company_id = p_company_id
    AND s.work_date BETWEEN p_from AND p_to
    AND s.is_complete
    AND s.status <> 'incomplete'
    AND s.overtime_pay_mode = 'bank'
    AND s.break_excess_minutes > 0
  ON CONFLICT (employee_id, source, source_ref) WHERE source_ref IS NOT NULL
  DO UPDATE SET
    kind = 'debit',
    minutes = EXCLUDED.minutes,
    reason = EXCLUDED.reason,
    expires_at = NULL,
    apuration_year = COALESCE(public.hr_time_bank_entries.apuration_year, EXCLUDED.apuration_year),
    apuration_month = COALESCE(public.hr_time_bank_entries.apuration_month, EXCLUDED.apuration_month),
    target_year = COALESCE(public.hr_time_bank_entries.target_year, EXCLUDED.target_year),
    target_month = COALESCE(public.hr_time_bank_entries.target_month, EXCLUDED.target_month),
    updated_at = now();

  GET DIAGNOSTICS v_debit_count = ROW_COUNT;
  RETURN v_count + v_debit_count;
END;
$$;

GRANT EXECUTE ON FUNCTION public.hr_time_bank_sync(UUID, DATE, DATE) TO authenticated;

-- Ajuste do gestor: mesma função da 2272 (trava de clique repetido),
-- com um furo fechado — completar registro que existe mas foi
-- ANULADO. Antes, "adicionar registro esquecido" batia no "já existe
-- registro deste tipo" mesmo anulado, e o gestor ficava sem o caminho
-- natural de completar o retorno/saída. Agora completar um anulado
-- revive o registro como correção auditada (correct_time, do horário
-- original para o informado, com o motivo): é o formato que resumo,
-- view de efetivos e próxima ação do quiosque já entendem, sem
-- apagar o original nem duplicar batida (UNIQUE da 2270).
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
  v_has_punch BOOLEAN := false;
  v_latest_type TEXT;
  v_adjustment_id UUID;
  v_existing_id UUID;
  v_existing_punch_id UUID;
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

  -- Trava de clique repetido: mesmo ajuste em até 15 segundos
  -- retorna o já gravado em vez de duplicar a auditoria.
  SELECT a.id, a.punch_id INTO v_existing_id, v_existing_punch_id
  FROM public.hr_time_clock_adjustments a
  WHERE a.company_id = p_company_id
    AND a.employee_id = p_employee_id
    AND a.work_date = p_work_date
    AND a.adjustment_type = p_adjustment_type
    AND a.punch_type = p_punch_type
    AND a.reason = trim(p_reason)
    AND (
      a.corrected_punched_at =
        CASE WHEN p_adjustment_type = 'void_punch' THEN NULL
             ELSE p_corrected_punched_at END
      OR (
        a.corrected_punched_at IS NULL
        AND CASE WHEN p_adjustment_type = 'void_punch' THEN NULL
                 ELSE p_corrected_punched_at END IS NULL
      )
    )
    AND a.created_at > now() - interval '15 seconds'
  ORDER BY a.created_at DESC
  LIMIT 1;
  IF v_existing_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'ok', true, 'adjustment_id', v_existing_id,
      'punch_id', v_existing_punch_id, 'duplicate', true
    );
  END IF;

  SELECT * INTO v_punch FROM public.hr_time_clock_punches
  WHERE employee_id = p_employee_id AND work_date = p_work_date AND punch_type = p_punch_type;
  v_has_punch := FOUND;
  IF v_has_punch THEN
    SELECT a.adjustment_type INTO v_latest_type
    FROM public.hr_time_clock_adjustments a
    WHERE a.punch_id = v_punch.id
      AND a.adjustment_type IN ('void_punch', 'correct_time')
    ORDER BY a.created_at DESC
    LIMIT 1;
  END IF;

  IF p_adjustment_type = 'add_punch' THEN
    IF v_has_punch AND COALESCE(v_latest_type, '') <> 'void_punch' THEN
      RAISE EXCEPTION 'Já existe registro deste tipo no dia; corrija o horário ou anule.';
    END IF;
    IF p_corrected_punched_at IS NULL THEN
      RAISE EXCEPTION 'Informe o horário do registro adicionado.';
    END IF;
    IF NOT v_has_punch THEN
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
    ELSE
      -- [2305] Registro anulado sendo completado: revive como
      -- correção auditada (ver cabeçalho desta função).
      INSERT INTO public.hr_time_clock_adjustments (
        company_id, employee_id, work_date, punch_id, adjustment_type, punch_type,
        original_punched_at, corrected_punched_at, reason, created_by
      ) VALUES (
        p_company_id, p_employee_id, p_work_date, v_punch.id, 'correct_time', p_punch_type,
        v_punch.punched_at, p_corrected_punched_at, trim(p_reason), auth.uid()
      )
      RETURNING id INTO v_adjustment_id;
    END IF;
  ELSIF p_adjustment_type IN ('correct_time', 'void_punch') THEN
    IF NOT v_has_punch THEN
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

  -- Corrigido/completado: o resumo do dia recalcula inteiro na hora.
  PERFORM public.hr_time_clock_refresh_summary_day(p_employee_id, p_work_date);
  RETURN jsonb_build_object('ok', true, 'adjustment_id', v_adjustment_id, 'punch_id', v_punch.id);
END;
$$;

-- Resumos já gravados: recalcula só os dias pendentes ou em sequência
-- impossível (ex.: "completo" antigo com retorno sem saída p/
-- intervalo), para ganharem motivo e minutos zerados sem esperar
-- alguém recalcular o período. Lista coletada antes do loop para o
-- UPDATE do resumo não interferir na varredura.
DO $$
DECLARE
  v_employee_ids UUID[];
  v_work_dates DATE[];
  i INTEGER;
BEGIN
  SELECT array_agg(employee_id ORDER BY employee_id, work_date),
         array_agg(work_date ORDER BY employee_id, work_date)
    INTO v_employee_ids, v_work_dates
  FROM public.hr_time_clock_daily_summaries
  WHERE status = 'incomplete'
     OR (break_end_at IS NOT NULL AND break_start_at IS NULL)
     OR (break_start_at IS NOT NULL AND clock_in_at IS NOT NULL
         AND break_start_at < clock_in_at)
     OR (break_end_at IS NOT NULL AND break_start_at IS NOT NULL
         AND break_end_at < break_start_at)
     OR (clock_out_at IS NOT NULL AND break_end_at IS NOT NULL
         AND clock_out_at < break_end_at)
     OR (clock_in_at IS NOT NULL AND clock_out_at IS NOT NULL
         AND (clock_out_at <= clock_in_at
              OR clock_out_at - clock_in_at > interval '24 hours'));
  IF v_employee_ids IS NOT NULL THEN
    FOR i IN 1 .. array_length(v_employee_ids, 1) LOOP
      PERFORM public.hr_time_clock_refresh_summary_day(
        v_employee_ids[i], v_work_dates[i]
      );
    END LOOP;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
