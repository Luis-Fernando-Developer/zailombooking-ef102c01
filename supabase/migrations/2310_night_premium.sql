-- 2310 — Adicional noturno completo (Luis, 2026-12-22).
--
-- CLT art. 73: janela fixa 22:00–05:00, percentual mínimo de 20%
-- sobre a hora diurna (a tela e o CHECK recusam abaixo do legal),
-- hora noturna reduzida de 52min30s (52,5 min reais = 60 min pagos)
-- e prorrogação após as 05:00 na jornada predominantemente noturna
-- (Súmula 60, II, do TST; ex.: 19:00–07:00 mantém o adicional das
-- 05:00 às 07:00). Configuração mora na jornada da empresa
-- (company_work_journey_settings, mesma tela das tolerâncias).
--
-- O resumo diário do ponto ganha night_minutes (reais) e
-- night_payable_minutes (com hora reduzida), gravados por trigger
-- BEFORE INSERT/UPDATE a partir das batidas do próprio resumo —
-- a função hr_time_clock_refresh_summary_day (2304/2305) não é
-- tocada: tolerâncias separadas, intervalo excedente e ponto
-- incompleto seguem como estão. Dia incompleto/sem batidas grava
-- zero: adicional só nasce com o dia resolvido. Banco de horas não
-- recebe minuto noturno: o adicional é sempre pago em dinheiro na
-- folha (verba "Adicional noturno"), com reflexo em DSR, férias,
-- 13º e rescisão pela média, igual à comissão. Idempotente; só
-- referencia objetos que já existem no banco vivo.

ALTER TABLE public.company_work_journey_settings
  ADD COLUMN IF NOT EXISTS night_premium_percent NUMERIC NOT NULL DEFAULT 20,
  ADD COLUMN IF NOT EXISTS night_reduced_hour BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS night_extension_after_5 BOOLEAN NOT NULL DEFAULT true;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'company_journey_night_percent_legal'
  ) THEN
    ALTER TABLE public.company_work_journey_settings
      ADD CONSTRAINT company_journey_night_percent_legal
      CHECK (night_premium_percent >= 20 AND night_premium_percent <= 200);
  END IF;
END $$;

COMMENT ON COLUMN public.company_work_journey_settings.night_premium_percent IS
  'Percentual do adicional noturno sobre a hora diurna (2310). Mínimo legal 20% (CLT art. 73); convenção pode elevar, nunca reduzir.';
COMMENT ON COLUMN public.company_work_journey_settings.night_reduced_hour IS
  'Hora noturna reduzida de 52min30s ligada (2310): 52,5 min reais contam 60 min pagos.';
COMMENT ON COLUMN public.company_work_journey_settings.night_extension_after_5 IS
  'Prorrogação do adicional após as 05:00 na jornada predominantemente noturna (2310, Súmula 60 II TST).';

ALTER TABLE public.hr_time_clock_daily_summaries
  ADD COLUMN IF NOT EXISTS night_minutes INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS night_payable_minutes INTEGER NOT NULL DEFAULT 0;

COMMENT ON COLUMN public.hr_time_clock_daily_summaries.night_minutes IS
  'Minutos reais trabalhados na janela 22:00–05:00 (+ prorrogação), descontado o intervalo real (2310). Zero em dia incompleto.';
COMMENT ON COLUMN public.hr_time_clock_daily_summaries.night_payable_minutes IS
  'Minutos noturnos pagos (2310): night_minutes convertido pela hora reduzida (x60/52,5) quando ligada. Fonte da verba Adicional noturno na folha e da folha de ponto.';

-- Minutos de um segmento dentro da janela 22:00–05:00 (horário de
-- parede America/Sao_Paulo), sem prorrogação.
CREATE OR REPLACE FUNCTION public.hr_night_window_minutes(
  p_start TIMESTAMPTZ, p_end TIMESTAMPTZ
) RETURNS NUMERIC
LANGUAGE plpgsql IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_start TIMESTAMP := p_start AT TIME ZONE 'America/Sao_Paulo';
  v_end TIMESTAMP := p_end AT TIME ZONE 'America/Sao_Paulo';
  v_day DATE;
  v_total NUMERIC := 0;
  v_overlap NUMERIC;
BEGIN
  IF p_start IS NULL OR p_end IS NULL OR p_end <= p_start THEN
    RETURN 0;
  END IF;
  FOR v_day IN
    SELECT generate_series(
      (v_start::date - 1), (v_end::date + 1), interval '1 day'
    )::date
  LOOP
    v_overlap := EXTRACT(EPOCH FROM (
      LEAST(v_end, (v_day + 1) + time '05:00')
      - GREATEST(v_start, v_day + time '22:00')
    )) / 60;
    IF v_overlap > 0 THEN
      v_total := v_total + v_overlap;
    END IF;
  END LOOP;
  RETURN v_total;
END;
$$;

-- Trigger do resumo: calcula os minutos noturnos das batidas reais
-- (intervalo real fora), com prorrogação e hora reduzida conforme a
-- configuração da empresa. Espelho da regra pura
-- src/lib/nightPremium.ts.
CREATE OR REPLACE FUNCTION public.hr_time_clock_night_minutes_trigger()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_reduced BOOLEAN := true;
  v_extension BOOLEAN := true;
  v_night NUMERIC := 0;
  v_worked NUMERIC := 0;
  v_ext NUMERIC := 0;
  v_seg RECORD;
  v_day DATE;
  v_five TIMESTAMP;
  v_from TIMESTAMP;
BEGIN
  NEW.night_minutes := 0;
  NEW.night_payable_minutes := 0;
  IF NOT COALESCE(NEW.is_complete, false)
     OR NEW.clock_in_at IS NULL OR NEW.clock_out_at IS NULL
     OR NEW.clock_out_at <= NEW.clock_in_at THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(j.night_reduced_hour, true),
         COALESCE(j.night_extension_after_5, true)
    INTO v_reduced, v_extension
    FROM public.company_work_journey_settings j
   WHERE j.company_id = NEW.company_id;
  v_reduced := COALESCE(v_reduced, true);
  v_extension := COALESCE(v_extension, true);

  FOR v_seg IN
    SELECT s.seg_start, s.seg_end FROM (
      SELECT NEW.clock_in_at AS seg_start,
             CASE WHEN NEW.break_start_at IS NOT NULL
                       AND NEW.break_end_at IS NOT NULL
                       AND NEW.break_end_at > NEW.break_start_at
                       AND NEW.break_start_at >= NEW.clock_in_at
                       AND NEW.break_end_at <= NEW.clock_out_at
                  THEN NEW.break_start_at ELSE NEW.clock_out_at END AS seg_end
      UNION ALL
      SELECT NEW.break_end_at, NEW.clock_out_at
       WHERE NEW.break_start_at IS NOT NULL
         AND NEW.break_end_at IS NOT NULL
         AND NEW.break_end_at > NEW.break_start_at
         AND NEW.break_start_at >= NEW.clock_in_at
         AND NEW.break_end_at <= NEW.clock_out_at
    ) s WHERE s.seg_end > s.seg_start
  LOOP
    v_worked := v_worked
      + EXTRACT(EPOCH FROM (v_seg.seg_end - v_seg.seg_start)) / 60;
    v_night := v_night
      + public.hr_night_window_minutes(v_seg.seg_start, v_seg.seg_end);
  END LOOP;

  -- Prorrogação: jornada predominantemente noturna que segue depois
  -- das 05:00 mantém o adicional até a saída (05:00–07:00 no
  -- 19:00–07:00). Turno que só encosta na janela (04:00–12:00) não
  -- prorroga a manhã inteira.
  IF v_extension AND v_night > 0 AND v_night * 2 >= v_worked THEN
    FOR v_seg IN
      SELECT s.seg_start, s.seg_end FROM (
        SELECT NEW.clock_in_at AS seg_start,
               CASE WHEN NEW.break_start_at IS NOT NULL
                         AND NEW.break_end_at IS NOT NULL
                         AND NEW.break_end_at > NEW.break_start_at
                         AND NEW.break_start_at >= NEW.clock_in_at
                         AND NEW.break_end_at <= NEW.clock_out_at
                    THEN NEW.break_start_at ELSE NEW.clock_out_at END AS seg_end
        UNION ALL
        SELECT NEW.break_end_at, NEW.clock_out_at
         WHERE NEW.break_start_at IS NOT NULL
           AND NEW.break_end_at IS NOT NULL
           AND NEW.break_end_at > NEW.break_start_at
           AND NEW.break_start_at >= NEW.clock_in_at
           AND NEW.break_end_at <= NEW.clock_out_at
      ) s WHERE s.seg_end > s.seg_start
    LOOP
      FOR v_day IN
        SELECT generate_series(
          ((v_seg.seg_start AT TIME ZONE 'America/Sao_Paulo')::date - 1),
          ((v_seg.seg_end AT TIME ZONE 'America/Sao_Paulo')::date + 1),
          interval '1 day'
        )::date
      LOOP
        v_five := (v_day + 1) + time '05:00';
        -- Só a manhã seguinte a uma janela efetivamente trabalhada.
        IF public.hr_night_window_minutes(
             GREATEST(NEW.clock_in_at,
               ((v_day + time '22:00') AT TIME ZONE 'America/Sao_Paulo')),
             LEAST(NEW.clock_out_at,
               (v_five AT TIME ZONE 'America/Sao_Paulo'))
           ) > 0 THEN
          v_from := GREATEST(
            v_seg.seg_start AT TIME ZONE 'America/Sao_Paulo', v_five);
          IF (v_seg.seg_end AT TIME ZONE 'America/Sao_Paulo') > v_from THEN
            v_ext := v_ext + EXTRACT(EPOCH FROM (
              (v_seg.seg_end AT TIME ZONE 'America/Sao_Paulo') - v_from
            )) / 60;
          END IF;
        END IF;
      END LOOP;
    END LOOP;
  END IF;

  NEW.night_minutes := ROUND(v_night + v_ext)::int;
  NEW.night_payable_minutes := ROUND(
    (v_night + v_ext) * CASE WHEN v_reduced THEN 60.0 / 52.5 ELSE 1 END
  )::int;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_hr_time_clock_night_minutes
  ON public.hr_time_clock_daily_summaries;
CREATE TRIGGER trg_hr_time_clock_night_minutes
  BEFORE INSERT OR UPDATE ON public.hr_time_clock_daily_summaries
  FOR EACH ROW EXECUTE FUNCTION public.hr_time_clock_night_minutes_trigger();

-- Backfill dos resumos completos já existentes (o trigger recalcula).
UPDATE public.hr_time_clock_daily_summaries
   SET refreshed_at = refreshed_at
 WHERE is_complete = true AND clock_in_at IS NOT NULL;

NOTIFY pgrst, 'reload schema';
