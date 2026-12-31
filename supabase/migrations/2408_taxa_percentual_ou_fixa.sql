-- 2408 — Taxa de cancelamento/falta percentual OU fixa, separada por
-- situação: dentro do prazo (early), em cima da hora (late) e falta
-- (no_show). Config em companies.booking_settings->'cancellation':
--   early_fee_mode/percent/fixed_amount   (padrão fixed R$ 0 = sem taxa)
--   late_fee_mode/percent/fixed_amount    (padrão percent 50)
--   no_show_fee_mode/percent/fixed_amount (padrão percent 100)
-- Valor fixo é por agendamento e nunca passa do total pago (cálculo no
-- servidor, _shared/cancellation-policy.ts). Snapshot do agendamento
-- congela modo/valores aceitos; agendamento antigo sem os campos novos
-- continua percentual (defaults). Variáveis dinâmicas novas no contrato:
-- {{taxa_cancelamento_antecipado}} (+_percentual/_fixa),
-- {{taxa_cancelamento_tardio}} (+_percentual/_fixa),
-- {{taxa_falta}} (+_percentual/_fixa), além dos períodos
-- {{prazo_cancelamento_gratis}} e {{janela_curta}} já existentes.

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS cancellation_fee_mode TEXT,
  ADD COLUMN IF NOT EXISTS cancellation_fee_fixed_amount NUMERIC(12,2);

-- Render das variáveis dinâmicas (mesma regra da tela/servidor).
CREATE OR REPLACE FUNCTION public.render_company_policy(p_company_id UUID, p_kind TEXT)
RETURNS TEXT LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_name TEXT; v_email TEXT; v_cfg JSONB; v_template TEXT; v_out TEXT;
  v_free INT; v_short INT;
  v_early_label TEXT; v_late_label TEXT; v_noshow_label TEXT;
BEGIN
  SELECT name, owner_email, coalesce(booking_settings->'cancellation', '{}'::jsonb)
    INTO v_name, v_email, v_cfg FROM public.companies WHERE id = p_company_id;
  IF v_name IS NULL THEN RETURN NULL; END IF;
  v_free := coalesce((v_cfg->>'free_cancel_minutes')::int, 120);
  v_short := coalesce((v_cfg->>'short_window_minutes')::int, 60);
  v_early_label := CASE
    WHEN coalesce(v_cfg->>'early_fee_mode','fixed') = 'percent'
      THEN CASE WHEN coalesce((v_cfg->>'early_fee_percent')::numeric,0) > 0
        THEN (v_cfg->>'early_fee_percent') || '% do valor pago' ELSE 'sem taxa (0%)' END
    ELSE CASE WHEN coalesce((v_cfg->>'early_fee_fixed_amount')::numeric,0) > 0
      THEN 'R$ ' || replace(to_char((v_cfg->>'early_fee_fixed_amount')::numeric,'FM999999990.00'),'.',',')
      ELSE 'sem taxa (R$ 0,00)' END END;
  v_late_label := CASE
    WHEN coalesce(v_cfg->>'late_fee_mode','percent') = 'fixed'
      THEN CASE WHEN coalesce((v_cfg->>'late_fee_fixed_amount')::numeric,0) > 0
        THEN 'R$ ' || replace(to_char((v_cfg->>'late_fee_fixed_amount')::numeric,'FM999999990.00'),'.',',')
        ELSE 'sem taxa (R$ 0,00)' END
    ELSE CASE WHEN coalesce((v_cfg->>'late_fee_percent')::numeric,50) > 0
      THEN coalesce(v_cfg->>'late_fee_percent','50') || '% do valor pago' ELSE 'sem taxa (0%)' END END;
  v_noshow_label := CASE
    WHEN coalesce(v_cfg->>'no_show_fee_mode','percent') = 'fixed'
      THEN CASE WHEN coalesce((v_cfg->>'no_show_fee_fixed_amount')::numeric,0) > 0
        THEN 'R$ ' || replace(to_char((v_cfg->>'no_show_fee_fixed_amount')::numeric,'FM999999990.00'),'.',',')
        ELSE 'sem taxa (R$ 0,00)' END
    ELSE CASE WHEN coalesce((v_cfg->>'no_show_fee_percent')::numeric,100) > 0
      THEN coalesce(v_cfg->>'no_show_fee_percent','100') || '% do valor pago' ELSE 'sem taxa (0%)' END END;
  IF p_kind = 'privacidade' THEN
    v_template := nullif(trim(coalesce(v_cfg->>'privacy_template','')), '');
    IF v_template IS NULL THEN
      v_template := 'Política de Privacidade e LGPD — {{empresa}}' || chr(10) || chr(10)
        || 'A {{empresa}} trata os dados necessários para cadastro, agendamento, pagamento, comunicação e segurança do atendimento. Campanhas só são enviadas com a sua autorização. Você pode solicitar acesso, correção, revogação de consentimento e exclusão/anonimização dos seus dados pelo canal de atendimento da {{empresa}}; registros exigidos por lei ou obrigação fiscal/financeira podem ser mantidos pelo prazo legal, sem uso para marketing.';
    END IF;
  ELSE
    v_template := nullif(trim(coalesce(v_cfg->>'cancellation_template','')), '');
    IF v_template IS NULL THEN
      v_template := 'Prezado cliente, você pode escolher horários livres para agendar e cancelar serviços na {{empresa}}: cancelando com pelo menos {{prazo_cancelamento_gratis}} de antecedência, a retenção é {{taxa_cancelamento_antecipado}}; agendando faltando até {{janela_curta}} para o procedimento, cancele sem taxa até o horário; cancelamento em cima da hora retém {{taxa_cancelamento_tardio}}; falta retém {{taxa_falta}}; se a {{empresa}} cancelar ou não puder realizar, a devolução é integral.';
    END IF;
  END IF;
  v_out := replace(v_template, '{{empresa}}', v_name);
  v_out := replace(v_out, '{{email_empresa}}', coalesce(v_email,''));
  v_out := replace(v_out, '{{prazo_cancelamento_gratis}}',
    CASE WHEN v_free < 60 THEN v_free || ' minutos'
         WHEN v_free % 1440 = 0 THEN (v_free/1440) || ' dia(s)'
         WHEN v_free % 60 = 0 THEN (v_free/60) || ' hora(s)'
         ELSE (v_free/60) || 'h' || lpad((v_free%60)::text,2,'0') END);
  v_out := replace(v_out, '{{janela_curta}}',
    CASE WHEN v_short < 60 THEN v_short || ' minutos'
         WHEN v_short % 60 = 0 THEN (v_short/60) || ' hora(s)'
         ELSE (v_short/60) || 'h' || lpad((v_short%60)::text,2,'0') END);
  -- Específicas antes das genéricas (prefixo comum).
  v_out := replace(v_out, '{{taxa_cancelamento_antecipado_percentual}}',
    coalesce(v_cfg->>'early_fee_percent','0') || '%');
  v_out := replace(v_out, '{{taxa_cancelamento_antecipado_fixa}}',
    'R$ ' || replace(to_char(coalesce((v_cfg->>'early_fee_fixed_amount')::numeric,0),'FM999999990.00'),'.',','));
  v_out := replace(v_out, '{{taxa_cancelamento_antecipado}}', v_early_label);
  v_out := replace(v_out, '{{taxa_cancelamento_tardio_percentual}}',
    coalesce(v_cfg->>'late_fee_percent','50') || '%');
  v_out := replace(v_out, '{{taxa_cancelamento_tardio_fixa}}',
    'R$ ' || replace(to_char(coalesce((v_cfg->>'late_fee_fixed_amount')::numeric,0),'FM999999990.00'),'.',','));
  v_out := replace(v_out, '{{taxa_cancelamento_tardio}}', v_late_label);
  v_out := replace(v_out, '{{taxa_falta_percentual}}',
    coalesce(v_cfg->>'no_show_fee_percent','100') || '%');
  v_out := replace(v_out, '{{taxa_falta_fixa}}',
    'R$ ' || replace(to_char(coalesce((v_cfg->>'no_show_fee_fixed_amount')::numeric,0),'FM999999990.00'),'.',','));
  v_out := replace(v_out, '{{taxa_falta}}', v_noshow_label);
  RETURN v_out;
END $$;
REVOKE ALL ON FUNCTION public.render_company_policy(UUID, TEXT) FROM public;
GRANT EXECUTE ON FUNCTION public.render_company_policy(UUID, TEXT) TO anon, authenticated, service_role;

-- Snapshot congela também modo/valores da taxa aceita.
CREATE OR REPLACE FUNCTION public.snapshot_cancellation_policy()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_cfg JSONB;
BEGIN
  IF NEW.cancellation_policy_snapshot IS NULL AND NEW.company_id IS NOT NULL THEN
    SELECT coalesce(booking_settings->'cancellation','{}'::jsonb) INTO v_cfg
      FROM public.companies WHERE id = NEW.company_id;
    NEW.cancellation_policy_snapshot := jsonb_build_object(
      'enabled', coalesce((v_cfg->>'enabled')::boolean, true),
      'short_window_minutes', coalesce((v_cfg->>'short_window_minutes')::int, 60),
      'free_cancel_minutes', coalesce((v_cfg->>'free_cancel_minutes')::int, 120),
      'early_fee_mode', CASE WHEN v_cfg->>'early_fee_mode' = 'percent' THEN 'percent' ELSE 'fixed' END,
      'early_fee_percent', coalesce((v_cfg->>'early_fee_percent')::numeric, 0),
      'early_fee_fixed_amount', coalesce((v_cfg->>'early_fee_fixed_amount')::numeric, 0),
      'late_fee_mode', CASE WHEN v_cfg->>'late_fee_mode' = 'fixed' THEN 'fixed' ELSE 'percent' END,
      'late_fee_percent', coalesce((v_cfg->>'late_fee_percent')::numeric, 50),
      'late_fee_fixed_amount', coalesce((v_cfg->>'late_fee_fixed_amount')::numeric, 0),
      'no_show_fee_mode', CASE WHEN v_cfg->>'no_show_fee_mode' = 'fixed' THEN 'fixed' ELSE 'percent' END,
      'no_show_fee_percent', coalesce((v_cfg->>'no_show_fee_percent')::numeric, 100),
      'no_show_fee_fixed_amount', coalesce((v_cfg->>'no_show_fee_fixed_amount')::numeric, 0),
      'version', coalesce(v_cfg->>'version','1'),
      'cancellation_text', public.render_company_policy(NEW.company_id,'cancelamento'),
      'privacy_text', public.render_company_policy(NEW.company_id,'privacidade'));
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_snapshot_cancellation_policy ON public.bookings;
CREATE TRIGGER trg_snapshot_cancellation_policy
  BEFORE INSERT ON public.bookings
  FOR EACH ROW EXECUTE FUNCTION public.snapshot_cancellation_policy();

NOTIFY pgrst, 'reload schema';
