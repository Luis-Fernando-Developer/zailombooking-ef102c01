-- =====================================================================
-- 2329) Ponto: dia em curso não é "Incompleto — resolver"
--       (Luis, 24/12/2026)
--
-- Defeito: colaborador bateu só a entrada (10:16) e a tela Hoje já
-- mostrava "Incompleto — resolver / Pendente: Falta saída final".
-- A função de resumo (2305) gravava status incomplete + motivo para
-- qualquer batida parcial, sem olhar o relógio, e a tela derivava a
-- mesma pendência das batidas.
--
-- Regra nova (mesma em src/lib/timeClock.ts):
--   - Dia normal tem 4 batidas. Durante a jornada, batida parcial
--     normal é dia em curso: 1 batida ou voltou do intervalo =
--     'working' (Trabalhando), 2 batidas = 'on_break' (Em
--     intervalo), sem pendência e sem botão Resolver.
--   - 2 batidas (saiu pro intervalo, sem a 3ª) viram 'incomplete'
--     (resolver) quando passar o intervalo programado da empresa
--     + 1h sem retorno (refino do Luis, 24/12/2026): intervalo de
--     1h, saiu 11:00 -> resolver 13:00; intervalo de 2h -> resolver
--     3h depois da saída pro intervalo. Intervalo programado é o
--     DELE: escala individual do dia (schedule_entries break_parts
--     somadas, ou break_start/end da escala aprovada); fallback =
--     intervalo da empresa (company_work_journey_settings.
--     break_duration_minutes ou span legado); sem nenhum, 60.
--   - 3 batidas (voltou do intervalo, sem saída) viram 'incomplete'
--     só depois do fim da jornada programada na escala + tolerância
--     de hora extra da empresa. Sem jornada programada (folga/sem
--     escala): fim do dia da última batida.
--   - 1 batida (só entrada) só vira resolver com o dia encerrado
--     (fim do work_date, ou fim do plantão + tolerância no noturno):
--     quem só bateu a entrada pode estar trabalhando.
--   - Saída final sem retorno do intervalo (esqueceu a volta e
--     bateu a saída), sequência impossível, duplicada e falta
--     entrada: resolver na hora — nenhuma batida futura conserta, e
--     o caso do intervalo esquecido não vira "intervalo gigante".
--   - 4 batidas (ou entrada+saída) = completo, como antes.
--   - 0 batidas: aguardando/falta/folga como antes (falta só depois
--     do fim do turno).
--
-- resolver_after_at guarda o corte no resumo para a tela virar para
-- "resolver" sozinha quando ele passa, sem esperar recálculo. O
-- status gravado acompanha no próximo refresh (batida, ajuste,
-- recalcular resumo, fechamento de período).
--
-- Dinheiro não muda: dia em curso e dia pendente seguem com
-- worked/break NULL e late/early/overtime/break_excess = 0 — sem
-- desconto automático, sem débito no banco, sem hora extra até o
-- dia completar ou o gestor resolver pelo ajuste auditado. Banco de
-- horas e adicional noturno já chaveiam por is_complete.
-- =====================================================================

-- Novos status do dia em curso no CHECK da tabela de resumos.
DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.hr_time_clock_daily_summaries'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%status%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.hr_time_clock_daily_summaries DROP CONSTRAINT %I',
      c.conname);
  END LOOP;
  ALTER TABLE public.hr_time_clock_daily_summaries
    ADD CONSTRAINT hr_time_clock_daily_summaries_status_check
    CHECK (status IN ('complete', 'incomplete', 'absent', 'day_off',
                      'awaiting', 'no_schedule', 'working', 'on_break'));
END $$;

ALTER TABLE public.hr_time_clock_daily_summaries
  ADD COLUMN IF NOT EXISTS resolver_after_at TIMESTAMPTZ;

COMMENT ON COLUMN public.hr_time_clock_daily_summaries.resolver_after_at IS
  'Corte do resolver (2329): instante a partir do qual a batida que falta vira pendência (2 batidas = saída pro intervalo + intervalo programado da empresa + 1h; 3 batidas = fim da jornada programada + tolerância de hora extra; só entrada = fim do dia). NULL em dia completo/sem batidas. A tela compara com agora; o status gravado acompanha no próximo recálculo.';
COMMENT ON COLUMN public.hr_time_clock_daily_summaries.incomplete_reason IS
  'Motivo da pendência quando status=incomplete (2305/2329). NULL em dia em curso (working/on_break), completo, falta e folga. Dia pendente ou em curso não debita banco, não desconta na folha nem paga hora extra até completar/resolver pelo ajuste auditado.';

-- Resumo diário: mesma função da 2305 (seção 9), com o corte de
-- horário da 2329 marcado nos comentários. Tolerâncias separadas,
-- intervalo excedente, adicional noturno (trigger da 2310, chaveado
-- por is_complete) e banco de horas (só dia completo) não mudam.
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
  v_journey_break_minutes INTEGER;        -- [2329] intervalo programado da empresa (fallback)
  v_individual_break_minutes INTEGER;     -- [2329] intervalo da escala individual dele
  v_worked INTEGER; v_break INTEGER;
  v_late INTEGER := 0; v_early INTEGER := 0; v_overtime INTEGER := 0;
  v_break_excess INTEGER := 0;    -- [2305] retorno de intervalo além do devido
  v_pay_mode TEXT;
  v_status TEXT;
  v_complete BOOLEAN := false;
  v_absent BOOLEAN := false;
  v_reason TEXT;                  -- [2305] motivo da pendência
  v_dup BOOLEAN := false;         -- [2305] mesmo tipo batido 2x no dia
  v_immediate BOOLEAN := false;   -- [2329] resolver na hora, sem corte
  v_pending BOOLEAN := false;     -- [2329] motivo já vencido = resolver
  v_resolver_after TIMESTAMPTZ;   -- [2329] corte gravado p/ a tela virar sozinha
  v_fallback_end TIMESTAMPTZ;     -- [2329] fim do dia (sem jornada programada)
  v_last_punch TIMESTAMPTZ;       -- [2329] última batida do dia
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
         COALESCE(j.overtime_tolerance_minutes, 5),
         COALESCE(j.break_duration_minutes,
                  CASE WHEN j.default_break_start IS NOT NULL
                        AND j.default_break_end IS NOT NULL
                       THEN (EXTRACT(EPOCH FROM (j.default_break_end - j.default_break_start)) / 60)::int
                            + CASE WHEN j.default_break_end <= j.default_break_start
                                   THEN 1440 ELSE 0 END
                  END)
    INTO v_late_tolerance, v_overtime_tolerance, v_journey_break_minutes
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

  -- [2329] Intervalo dele: escala individual do dia (mesma escolha
  -- de entrada do hr_time_clock_expected: aprovada primeiro). Com
  -- break_parts, soma as partes (entre elas há trabalho); sem
  -- partes, span break_start/end da escala.
  SELECT CASE
           WHEN jsonb_typeof(se.break_parts) = 'array'
                AND jsonb_array_length(se.break_parts) > 0 THEN (
             SELECT SUM(
               (EXTRACT(HOUR FROM (part->>'end')::time)::int * 60
                + EXTRACT(MINUTE FROM (part->>'end')::time)::int
                + CASE WHEN (part->>'end')::time <= (part->>'start')::time
                       THEN 1440 ELSE 0 END)
               - (EXTRACT(HOUR FROM (part->>'start')::time)::int * 60
                  + EXTRACT(MINUTE FROM (part->>'start')::time)::int)
             )::int
             FROM jsonb_array_elements(se.break_parts) AS part
             WHERE part->>'start' IS NOT NULL AND part->>'end' IS NOT NULL
           )
           WHEN se.break_start IS NOT NULL AND se.break_end IS NOT NULL THEN
             (EXTRACT(HOUR FROM se.break_end)::int * 60
              + EXTRACT(MINUTE FROM se.break_end)::int
              + CASE WHEN se.break_end <= se.break_start THEN 1440 ELSE 0 END)
             - (EXTRACT(HOUR FROM se.break_start)::int * 60
                + EXTRACT(MINUTE FROM se.break_start)::int)
         END
    INTO v_individual_break_minutes
  FROM public.schedule_entries se
  JOIN public.schedules sc ON sc.id = se.schedule_id
  WHERE se.employee_id = p_employee_id AND se.entry_date = p_work_date
    AND se.entry_type::text = 'T'
  ORDER BY (sc.status IN ('approved', 'partially_approved')) DESC,
           sc.created_at DESC
  LIMIT 1;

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
    -- Cenário A: esqueceu o retorno e bateu a saída final. Não é
    -- intervalo gigante: o RH confere se trabalhou depois dele.
    v_reason := 'Falta retorno do intervalo — confira se trabalhou depois do intervalo';
  ELSIF v_bs IS NOT NULL AND v_be IS NULL THEN
    v_reason := 'Falta retorno do intervalo e saída final — pode ter ido embora no intervalo ou esquecido os registros';
  ELSIF v_in IS NOT NULL AND v_out IS NULL AND v_be IS NOT NULL THEN
    -- Cenário B: retornou do intervalo e esqueceu a saída final.
    v_reason := 'Falta saída final';
  ELSIF v_in IS NOT NULL AND v_out IS NULL THEN
    -- Só a entrada: durante o dia é "trabalhando"; o motivo só
    -- aparece depois do corte (fim do dia, abaixo).
    v_reason := 'Só a entrada registrada — falta o restante do dia';
  END IF;

  -- [2329] Corte do "resolver" (regra do Luis, 24/12/2026): batida
  -- parcial normal durante a jornada é dia em curso
  -- (working/on_break), não pendência. O motivo acima só vira
  -- status incomplete depois do corte:
  --   - sequência impossível/duplicada/falta entrada/saída final
  --     sem retorno do intervalo: na hora (batida futura não
  --     conserta sozinha);
  --   - 2 batidas (saiu pro intervalo, sem a 3ª): saída pro
  --     intervalo + intervalo programado da empresa + 1h (Luis,
  --     24/12: intervalo 1h saiu 11:00 -> resolver 13:00; intervalo
  --     2h -> 3h depois da saída). Programado = intervalo DELE na
  --     escala individual, fallback intervalo da empresa, senão 60;
  --   - 3 batidas (voltou, sem saída): fim da jornada programada
  --     (escala, via hr_time_clock_expected, com virada de
  --     meia-noite) + tolerância de hora extra da empresa; sem
  --     jornada programada (folga/sem escala), fim do dia da última
  --     batida;
  --   - 1 batida (só entrada): fim do dia ou fim da jornada +
  --     tolerância no plantão noturno, o que for mais tarde — quem
  --     só bateu a entrada pode estar trabalhando (hora extra, sem
  --     intervalo) e não ganha "resolver" no meio do dia.
  -- resolver_after_at fica gravado no resumo para a tela virar para
  -- "Incompleto — resolver" sozinha quando o corte passa, sem
  -- esperar novo recálculo; o status gravado acompanha no próximo
  -- refresh (batida, ajuste, recalcular, fechamento).
  v_last_punch := GREATEST(v_in, v_bs, v_be, v_out);
  IF v_last_punch IS NOT NULL THEN
    v_fallback_end := ((GREATEST(p_work_date,
                                  (v_last_punch AT TIME ZONE 'America/Sao_Paulo')::date)
                        + 1) + TIME '00:00') AT TIME ZONE 'America/Sao_Paulo';
  END IF;
  v_immediate := v_reason IS NOT NULL AND (
    v_reason LIKE 'Batida%'
    OR v_reason = 'Falta entrada'
    OR (v_bs IS NOT NULL AND v_be IS NULL AND v_out IS NOT NULL));
  IF v_reason IS NULL THEN
    v_resolver_after := NULL;
  ELSIF v_immediate THEN
    v_resolver_after := now();
  ELSIF v_bs IS NULL AND v_be IS NULL AND v_out IS NULL THEN
    v_resolver_after := GREATEST(
      v_fallback_end,
      COALESCE(v_shift_end_at + (v_overtime_tolerance || ' minutes')::interval,
               v_fallback_end));
  ELSIF v_bs IS NOT NULL AND v_be IS NULL AND v_out IS NULL THEN
    -- [2329] 2 batidas: intervalo programado + 1h sem retorno.
    v_resolver_after := v_bs
      + ((COALESCE(NULLIF(v_individual_break_minutes, 0),
                   NULLIF(v_expected_break_minutes, 0),
                   NULLIF(v_journey_break_minutes, 0), 60) + 60)
         || ' minutes')::interval;
  ELSE
    v_resolver_after := COALESCE(
      v_shift_end_at + (v_overtime_tolerance || ' minutes')::interval,
      v_fallback_end);
  END IF;
  v_pending := v_reason IS NOT NULL
    AND (v_immediate OR now() >= v_resolver_after);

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
  -- Dia em curso ou pendente: v_late/v_early/v_overtime/
  -- v_break_excess ficam 0 e worked/break NULL — nada debita,
  -- desconta ou paga até completar/resolver.

  IF v_in IS NULL AND v_out IS NULL AND v_bs IS NULL AND v_be IS NULL THEN
    IF NOT v_has_expected THEN
      v_status := 'day_off';
    -- [2292] Falta só com o turno já encerrado.
    ELSIF v_shift_end_at < now() THEN
      v_status := 'absent';
      v_absent := true;
    ELSE
      v_status := 'awaiting';
    END IF;
  ELSIF v_complete THEN
    v_status := CASE WHEN v_has_expected THEN 'complete' ELSE 'no_schedule' END;
  ELSIF v_pending THEN
    v_status := 'incomplete';
  ELSIF v_bs IS NOT NULL AND v_be IS NULL AND v_out IS NULL THEN
    -- [2329] Dia em curso, em intervalo: sem pendência.
    v_status := 'on_break';
  ELSE
    -- [2329] Dia em curso trabalhando (só entrada ou já voltou do
    -- intervalo; a tela distingue pelo retorno registrado).
    v_status := 'working';
  END IF;

  INSERT INTO public.hr_time_clock_daily_summaries (
    company_id, employee_id, work_date, status,
    clock_in_at, break_start_at, break_end_at, clock_out_at,
    worked_minutes, break_minutes, expected_minutes,
    late_minutes, early_leave_minutes, overtime_minutes, overtime_pay_mode,
    break_excess_minutes, incomplete_reason, resolver_after_at,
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
    v_resolver_after,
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
    resolver_after_at = EXCLUDED.resolver_after_at,
    is_complete = EXCLUDED.is_complete,
    is_absent = EXCLUDED.is_absent,
    refreshed_at = now();
END;
$$;

REVOKE EXECUTE ON FUNCTION public.hr_time_clock_refresh_summary_day(UUID, DATE)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hr_time_clock_refresh_summary_day(UUID, DATE)
  TO service_role;


-- Resumos já gravados: recalcula todo dia com batida e não completo
-- para o de hoje em curso sair de 'incomplete' para
-- working/on_break (motivo limpo, corte gravado) e o dia encerrado
-- pendente ganhar resolver_after_at e o texto novo do motivo, sem
-- esperar alguém recalcular o período. Lista coletada antes do loop
-- para o UPDATE do resumo não interferir na varredura (padrão 2305).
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
  WHERE NOT is_complete
    AND (clock_in_at IS NOT NULL OR break_start_at IS NOT NULL
         OR break_end_at IS NOT NULL OR clock_out_at IS NOT NULL);
  IF v_employee_ids IS NOT NULL THEN
    FOR i IN 1 .. array_length(v_employee_ids, 1) LOOP
      PERFORM public.hr_time_clock_refresh_summary_day(
        v_employee_ids[i], v_work_dates[i]
      );
    END LOOP;
  END IF;
END $$;

-- Resolver exige motivo/observação do responsável: ajuste de ponto
-- sem observação de verdade não grava (front pede o mesmo mínimo).
-- NOT VALID: linhas antigas curtas não travam a migration; toda
-- linha nova é conferida. Auditoria já existente: adjustments guarda
-- reason + created_by (responsável) + original/corrigido + quando, e
-- o resumo recalcula na hora — corrigir "esqueceu a volta mas
-- trabalhou" adicionando o retorno no fim do intervalo programado
-- dele faz a folha descontar SÓ o intervalo; o resto do período
-- conta como trabalhado (worked = saída - entrada - intervalo),
-- nunca a jornada inteira como intervalo gigante.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'hr_time_clock_adjustments_reason_min'
      AND conrelid = 'public.hr_time_clock_adjustments'::regclass
  ) THEN
    ALTER TABLE public.hr_time_clock_adjustments
      ADD CONSTRAINT hr_time_clock_adjustments_reason_min
      CHECK (length(trim(reason)) >= 10) NOT VALID;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
