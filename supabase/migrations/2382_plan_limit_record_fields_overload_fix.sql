-- 2382: substitui a 2381 (NAO APLICAR a 2381). A 2381 abortou no
-- guard: a sobrecarga viva plan_limit...(uuid,text) ficou fora do
-- patch porque a exclusao era por NOME (plan_limit_for_company /
-- check_plan_limit / check_plan_limit_v2 / whatsapp_get_plan_limits),
-- entao qualquer sobrecarga desses nomes nao era corrigida e o guard
-- derrubou a transacao inteira (nada da 2381 foi aplicado).
-- Correcao: exclusao so das assinaturas canonicas exatas
-- (plan_limit_for_company(uuid), check_plan_limit(uuid,text),
-- check_plan_limit_v2(uuid,text), whatsapp_get_plan_limits(uuid),
-- recriadas canonicas abaixo); TODAS as outras funcoes, incluindo
-- sobrecargas (uuid,text) e demais assinaturas dos mesmos nomes,
-- entram no patch de aliases. Selecao do patch alinhada ao guard
-- (max_appointments_month, max_monthly_messages,
-- max_whatsapp_messages, max_messages_month tambem selecionam).
-- Resto identico a 2381:
BEGIN;

CREATE OR REPLACE FUNCTION public.plan_limit_for_company(_company_id uuid)
RETURNS TABLE(plan_name text,max_employees integer,max_services integer,max_bookings_month integer,
 max_chatbots integer,max_whatsapp_instances integer,max_integrations integer,max_chatbot_messages integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public AS $$
DECLARE v_name text;
BEGIN
 SELECT sp.name INTO v_name FROM company_subscriptions cs
  LEFT JOIN subscription_plans sp ON sp.id=cs.plan_id WHERE cs.company_id=_company_id LIMIT 1;
 RETURN QUERY SELECT coalesce(pl.plan_name,v_name,'Starter'),
  coalesce(pl.max_employees,CASE WHEN v_name ILIKE '%enterprise%' OR v_name ILIKE '%business%' THEN -1 WHEN v_name ILIKE '%pro%' THEN 5 ELSE 1 END),
  coalesce(pl.max_services,CASE WHEN v_name ILIKE '%enterprise%' OR v_name ILIKE '%business%' THEN -1 WHEN v_name ILIKE '%pro%' THEN 12 ELSE 5 END),
  coalesce(pl.max_bookings_month,CASE WHEN v_name ILIKE '%enterprise%' OR v_name ILIKE '%business%' THEN -1 WHEN v_name ILIKE '%pro%' THEN 700 ELSE 200 END),
  coalesce(pl.max_chatbots,CASE WHEN v_name ILIKE '%enterprise%' OR v_name ILIKE '%business%' THEN -1 WHEN v_name ILIKE '%pro%' THEN 3 ELSE 1 END),
  coalesce(pl.max_whatsapp_instances,CASE WHEN v_name ILIKE '%enterprise%' OR v_name ILIKE '%business%' THEN -1 WHEN v_name ILIKE '%pro%' THEN 3 ELSE 1 END),
  coalesce(pl.max_integrations,CASE WHEN v_name ILIKE '%enterprise%' OR v_name ILIKE '%business%' THEN -1 WHEN v_name ILIKE '%pro%' THEN 10 ELSE 2 END),
  coalesce(pl.max_chatbot_messages,CASE WHEN v_name ILIKE '%enterprise%' OR v_name ILIKE '%business%' THEN -1 WHEN v_name ILIKE '%pro%' THEN 5000 ELSE 700 END)
 FROM company_subscriptions cs LEFT JOIN plan_limits pl ON pl.plan_id=cs.plan_id
 WHERE cs.company_id=_company_id LIMIT 1;
 IF NOT FOUND THEN
  RETURN QUERY SELECT 'Starter',1,5,200,1,1,2,700;
 END IF;
END $$;

DO $patch$
DECLARE
  r record;
  v_def text;
  v_new text;
  v_alias text;
  -- alias -> canonico (record-qualificado; mais longo primeiro)
  v_map text[][] := ARRAY[
    ['max_whatsapp_connections','max_whatsapp_instances'],
    ['max_appointments_month','max_bookings_month'],
    ['max_monthly_bookings','max_bookings_month'],
    ['max_monthly_messages','max_chatbot_messages'],
    ['max_whatsapp_messages','max_chatbot_messages'],
    ['max_messages_month','max_chatbot_messages'],
    ['max_appointments','max_bookings_month'],
    ['max_professionals','max_employees'],
    ['max_integration','max_integrations'],
    ['max_connections','max_whatsapp_instances'],
    ['max_instances','max_whatsapp_instances'],
    ['max_messages','max_chatbot_messages'],
    ['max_bookings','max_bookings_month'],
    ['max_whatsapp','max_whatsapp_instances'],
    ['max_chatbot','max_chatbots'],
    ['max_employee','max_employees'],
    ['max_service','max_services'],
    ['max_staff','max_employees'],
    ['max_users','max_employees'],
    ['max_bots','max_chatbots'],
    ['max_bot','max_chatbots']
  ];
  -- coluna solta segura (nao existe coluna real com esse nome)
  v_loose text[][] := ARRAY[
    ['max_whatsapp_connections','max_whatsapp_instances'],
    ['max_appointments_month','max_bookings_month'],
    ['max_monthly_bookings','max_bookings_month'],
    ['max_appointments','max_bookings_month'],
    ['max_professionals','max_employees'],
    ['max_monthly_messages','max_chatbot_messages'],
    ['max_whatsapp_messages','max_chatbot_messages'],
    ['max_messages_month','max_chatbot_messages'],
    ['max_chatbot','max_chatbots'],
    ['max_bots','max_chatbots'],
    ['max_bot','max_chatbots']
  ];
  i integer;
BEGIN
  FOR r IN
    SELECT p.oid, p.proname, pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.prokind IN ('f', 'p')
       AND NOT EXISTS (
         SELECT 1 FROM unnest(ARRAY[
           to_regprocedure('public.plan_limit_for_company(uuid)')::oid,
           to_regprocedure('public.check_plan_limit(uuid,text)')::oid,
           to_regprocedure('public.check_plan_limit_v2(uuid,text)')::oid,
           to_regprocedure('public.whatsapp_get_plan_limits(uuid)')::oid
         ]) AS canon(oid) WHERE canon.oid = p.oid)
       AND (p.prosrc ~* 'plan_limit_for_company|plan_limits'
            OR p.proname ~* 'limit|plan|whatsapp|chatbot|subscription')
       AND p.prosrc ~* '\m(max_bots|max_bot|max_chatbot|max_professionals|max_appointments_month|max_appointments|max_monthly_bookings|max_monthly_messages|max_whatsapp_messages|max_messages_month|max_messages|max_bookings|max_whatsapp_connections|max_whatsapp|max_connections|max_instances|max_integration|max_employee|max_service|max_staff|max_users)\M'
  LOOP
    v_def := pg_get_functiondef(r.oid);
    v_new := v_def;
    FOR i IN 1 .. array_length(v_map, 1) LOOP
      v_new := regexp_replace(v_new,
        '([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*' || v_map[i][1] || '\M',
        '\1.' || v_map[i][2], 'gi');
    END LOOP;
    FOR i IN 1 .. array_length(v_loose, 1) LOOP
      v_new := regexp_replace(v_new,
        '([^''".A-Za-z0-9_])' || v_loose[i][1] || '\M',
        '\1' || v_loose[i][2], 'gi');
    END LOOP;
    IF v_new IS DISTINCT FROM v_def THEN
      BEGIN
        EXECUTE v_new;
      EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION '2382: falha ao corrigir %(%) [%]: %', r.proname, r.args, SQLSTATE, SQLERRM;
      END;
    END IF;
  END LOOP;
END
$patch$;

-- Canonica (2361): aliases de recurso aceitos, campo canonico sempre.
CREATE OR REPLACE FUNCTION public.check_plan_limit(_company_id uuid,_resource text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE lim record; v_current bigint:=0; v_limit integer; v_status text; v_cycle timestamptz; s record;
BEGIN
 v_status:=enforce_subscription_status(_company_id);
 SELECT * INTO lim FROM plan_limit_for_company(_company_id);
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id;
 v_cycle:=coalesce(s.cycle_start_at,date_trunc('month',now()));
 CASE
  WHEN _resource IN ('employees','professionals','staff','users') THEN v_limit:=lim.max_employees;
   SELECT count(*) INTO v_current FROM employees WHERE company_id=_company_id AND coalesce(is_active,true);
  WHEN _resource IN ('services','combos') THEN v_limit:=lim.max_services;
   SELECT (SELECT count(*) FROM services WHERE company_id=_company_id AND coalesce(is_active,true))
        + (SELECT count(*) FROM service_combos WHERE company_id=_company_id AND coalesce(is_active,true)) INTO v_current;
  WHEN _resource IN ('bookings_month','bookings','appointments','appointments_month') THEN v_limit:=lim.max_bookings_month;
   SELECT count(*) INTO v_current FROM bookings WHERE company_id=_company_id
    AND created_at>=v_cycle
    AND booking_status::text NOT IN ('cancelled','canceled','rejected');
  WHEN _resource IN ('chatbots','bots','chatbot','bot') THEN v_limit:=lim.max_chatbots;
   SELECT count(*) INTO v_current FROM chatbot_integration WHERE company_id=_company_id
    AND coalesce(is_active,true) AND nullif(flow_default_bot_id,'') IS NOT NULL;
  WHEN _resource IN ('chatbot_messages','messages','messages_month','whatsapp_messages') THEN v_limit:=lim.max_chatbot_messages;
   SELECT coalesce(sent_count,0) INTO v_current FROM whatsapp_message_usage
    WHERE company_id=_company_id AND year_month=to_char(now() AT TIME ZONE 'UTC','YYYY-MM');
   v_current:=coalesce(v_current,0);
  WHEN _resource IN ('whatsapp_instances','whatsapp','instances','connections') THEN
   v_limit:=CASE WHEN lim.max_whatsapp_instances IS NULL OR lim.max_whatsapp_instances<0 THEN lim.max_whatsapp_instances
    ELSE lim.max_whatsapp_instances+coalesce((SELECT extra_whatsapp_instances FROM companies WHERE id=_company_id),0) END;
   SELECT count(*) INTO v_current FROM whatsapp_instances WHERE company_id=_company_id;
  WHEN _resource IN ('integrations','integration') THEN v_limit:=lim.max_integrations;
   SELECT (SELECT count(*) FROM whatsapp_integration WHERE company_id=_company_id AND coalesce(is_active,true))
        + (SELECT count(*) FROM chatbot_integration WHERE company_id=_company_id AND coalesce(is_active,true)) INTO v_current;
  ELSE RETURN jsonb_build_object('resource',_resource,'allowed',false,'reason','unknown_resource');
 END CASE;
 RETURN jsonb_build_object('resource',_resource,'current',v_current,
  'limit',CASE WHEN v_limit IS NULL OR v_limit<0 THEN NULL ELSE v_limit END,
  'plan_name',lim.plan_name,'unlimited',v_limit IS NULL OR v_limit<0,
  'in_grace',v_status='past_due','grace_until',s.grace_until,
  'grace_days',plan_grace_days(_company_id),'paid_until',s.paid_until,
  'cycle_start_at',s.cycle_start_at,'next_renewal_at',s.next_renewal_at,
  'next_invoice_at',s.next_invoice_at,
  'allowed',v_status IN ('active','past_due') AND (v_limit IS NULL OR v_limit<0 OR v_current<v_limit),
  'reason',CASE WHEN v_status NOT IN ('active','past_due') THEN 'subscription_suspended'
                WHEN v_limit IS NOT NULL AND v_limit>=0 AND v_current>=v_limit THEN 'plan_limit_reached'
                ELSE NULL END,
  'subscription_status',v_status);
END $$;

-- VOLATILE (padrao): enforce escreve; STABLE quebrava read-only.
CREATE OR REPLACE FUNCTION public.check_plan_limit_v2(_company_id uuid,_resource text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=public AS $$
 SELECT public.check_plan_limit(_company_id,_resource)
$$;

CREATE OR REPLACE FUNCTION public.whatsapp_get_plan_limits(p_company uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE lim record; v_status text; v_conn bigint; v_msg bigint; v_max_conn integer;
BEGIN
 v_status:=enforce_subscription_status(p_company);
 SELECT * INTO lim FROM plan_limit_for_company(p_company);
 v_max_conn:=CASE WHEN lim.max_whatsapp_instances IS NULL OR lim.max_whatsapp_instances<0
  THEN NULL ELSE lim.max_whatsapp_instances+coalesce((SELECT extra_whatsapp_instances FROM companies WHERE id=p_company),0) END;
 SELECT count(*) INTO v_conn FROM whatsapp_instances WHERE company_id=p_company;
 SELECT coalesce(sent_count,0) INTO v_msg FROM whatsapp_message_usage
  WHERE company_id=p_company AND year_month=to_char(now() AT TIME ZONE 'UTC','YYYY-MM');
 RETURN jsonb_build_object('plan_name',lim.plan_name,'subscription_status',v_status,
  'base_max_connections',lim.max_whatsapp_instances,'max_connections',v_max_conn,
  'max_whatsapp_instances',lim.max_whatsapp_instances,
  'max_chatbots',lim.max_chatbots,'max_bots',lim.max_chatbots,
  'max_messages_month',CASE WHEN lim.max_chatbot_messages<0 THEN NULL ELSE lim.max_chatbot_messages END,
  'max_chatbot_messages',lim.max_chatbot_messages,
  'current_connections',v_conn,'current_messages_month',coalesce(v_msg,0),
  'connections_allowed',v_status IN ('active','past_due') AND (v_max_conn IS NULL OR v_conn<v_max_conn),
  'messages_allowed',v_status IN ('active','past_due') AND
   (lim.max_chatbot_messages IS NULL OR lim.max_chatbot_messages<0 OR coalesce(v_msg,0)<lim.max_chatbot_messages));
END $$;

GRANT EXECUTE ON FUNCTION public.check_plan_limit(uuid,text),
  public.check_plan_limit_v2(uuid,text),public.whatsapp_get_plan_limits(uuid)
  TO authenticated,service_role;

DO $guard$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', ', ')
    INTO v_bad
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
     AND (p.prosrc ~* 'plan_limit_for_company|plan_limits'
          OR p.proname ~* 'limit|plan|whatsapp|chatbot|subscription')
     AND p.prosrc ~* '[A-Za-z_][A-Za-z0-9_]*\s*\.\s*(max_bots|max_bot|max_chatbot|max_professionals|max_appointments_month|max_appointments|max_monthly_bookings|max_monthly_messages|max_whatsapp_messages|max_messages_month|max_messages|max_bookings|max_whatsapp_connections|max_whatsapp|max_connections|max_instances|max_integration|max_employee|max_service|max_staff|max_users)\M';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '2382: ainda ha alias de limite em record em: %', v_bad;
  END IF;
END
$guard$;

NOTIFY pgrst, 'reload schema';
COMMIT;
