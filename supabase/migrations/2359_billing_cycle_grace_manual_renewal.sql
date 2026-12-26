-- 2359: ciclo de planos auditado.
-- Carência configurável por plano (padrão 5 dias, editável no super admin),
-- renovação manual de cotas consumida, datas do ciclo coerentes,
-- quota não reseta suspensa e cliente vê motivo claro (sem fingir sem horário).
-- Suspensão bloqueia criação/envio; leitura, exportação e pagamento seguem.
BEGIN;
ALTER TABLE public.plan_limits ADD COLUMN IF NOT EXISTS grace_days integer NOT NULL DEFAULT 5;
ALTER TABLE public.plan_limits DROP CONSTRAINT IF EXISTS plan_limits_grace_days_check;
ALTER TABLE public.plan_limits ADD CONSTRAINT plan_limits_grace_days_check CHECK (grace_days BETWEEN 0 AND 30);
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS force_early_renewal_once boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.plan_grace_days(_company_id uuid)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT coalesce((SELECT pl.grace_days FROM company_subscriptions cs
   LEFT JOIN plan_limits pl ON pl.plan_id=cs.plan_id
   WHERE cs.company_id=_company_id LIMIT 1),5)
$$;

-- Ciclo de uso (30d): rola só operando; suspensa não ganha quota nova.
-- Renovação manual do super admin (force_early_renewal_once) reseta na hora.
CREATE OR REPLACE FUNCTION public.roll_usage_cycle_if_needed(_company_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; v_start timestamptz; v_force boolean; v_paid timestamptz;
BEGIN
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT coalesce(force_early_renewal_once,false) INTO v_force FROM companies WHERE id=_company_id;
 IF v_force THEN
  UPDATE companies SET force_early_renewal_once=false WHERE id=_company_id;
  UPDATE company_subscriptions SET cycle_start_at=now(),
   next_renewal_at=now()+interval '30 days',updated_at=now()
  WHERE company_id=_company_id;
  RETURN;
 END IF;
 v_paid:=coalesce(s.paid_until, s.last_paid_at+cycle_interval(s.billing_period));
 IF NOT (coalesce(s.is_free_override,false) AND coalesce(s.free_cycles_remaining,0)>0)
    AND NOT (s.trial_ends_at IS NOT NULL AND s.trial_converted_at IS NULL AND now()<s.trial_ends_at)
    AND (v_paid IS NULL OR now()>=v_paid+make_interval(days=>plan_grace_days(_company_id)))
    AND NOT EXISTS (SELECT 1 FROM companies c WHERE c.id=_company_id
                    AND c.manual_resource_release_until>now()) THEN
  RETURN; -- suspensa/sem pagamento: quota congelada até regularizar
 END IF;
 v_start:=coalesce(s.cycle_start_at,s.created_at,now());
 WHILE v_start+interval '30 days'<=now() LOOP v_start:=v_start+interval '30 days'; END LOOP;
 IF s.cycle_start_at IS DISTINCT FROM v_start OR s.next_renewal_at IS NULL
    OR s.next_renewal_at<=now() THEN
  UPDATE company_subscriptions SET cycle_start_at=v_start,
   next_renewal_at=v_start+interval '30 days',updated_at=now()
  WHERE company_id=_company_id;
 END IF;
END $$;

CREATE OR REPLACE FUNCTION public.enforce_subscription_status(_company_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; v_paid_until timestamptz; v_status text; v_manual timestamptz; v_grace timestamptz;
BEGIN
 SELECT manual_resource_release_until INTO v_manual FROM companies WHERE id=_company_id;
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id FOR UPDATE;
 IF NOT FOUND THEN RETURN 'no_subscription'; END IF;
 PERFORM roll_usage_cycle_if_needed(_company_id);
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id;
 IF s.billing_status IN ('paused','blocked') THEN RETURN s.billing_status; END IF;
 IF v_manual IS NOT NULL AND v_manual>now() THEN RETURN 'active'; END IF;
 IF s.trial_started_at IS NOT NULL AND s.trial_converted_at IS NULL
    AND s.trial_ends_at IS NOT NULL AND now()<s.trial_ends_at THEN RETURN 'active'; END IF;
 v_paid_until:=coalesce(s.paid_until, s.last_paid_at+cycle_interval(s.billing_period));
 IF s.is_free_override AND coalesce(s.free_cycles_remaining,0)>0 THEN
  v_paid_until:=greatest(coalesce(v_paid_until,now()),now()+interval '1 day');
 END IF;
 v_grace:=v_paid_until+make_interval(days=>plan_grace_days(_company_id));
 IF v_paid_until IS NOT NULL AND now()<v_paid_until THEN v_status:='active';
 ELSIF v_grace IS NOT NULL AND now()<v_grace THEN v_status:='past_due';
 ELSE v_status:='suspended'; END IF;
 UPDATE company_subscriptions SET billing_status=v_status, grace_until=v_grace,
  status=CASE WHEN v_status='suspended' THEN 'suspended'
              WHEN status='suspended' THEN 'active' ELSE status END,
  updated_at=now()
 WHERE company_id=_company_id
   AND (billing_status IS DISTINCT FROM v_status OR grace_until IS DISTINCT FROM v_grace);
 RETURN v_status;
END $$;

-- Pagamento: estende do paid_until se ainda vigente (não perde dias);
-- vencida/suspensa recomeça da data do pagamento. Ciclo de uso reinicia
-- junto quando estava vencido; fatura nova nasce 5 dias antes do vencimento.
CREATE OR REPLACE FUNCTION public.renew_subscription_cycle(_company_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; v_base timestamptz; v_until timestamptz; v_cycle timestamptz;
BEGIN
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 v_base:=CASE WHEN s.paid_until>now() THEN s.paid_until ELSE now() END;
 v_until:=v_base+cycle_interval(s.billing_period);
 v_cycle:=CASE WHEN s.paid_until>now() AND s.cycle_start_at IS NOT NULL
                AND s.cycle_start_at+interval '30 days'>now()
               THEN s.cycle_start_at ELSE now() END;
 UPDATE company_subscriptions SET paid_until=v_until,last_paid_at=now(),
  cycle_start_at=v_cycle,next_renewal_at=v_cycle+interval '30 days',
  next_invoice_at=v_until-interval '5 days',
  grace_until=v_until+make_interval(days=>plan_grace_days(_company_id)),
  billing_status='active',status='active',
  trial_converted_at=coalesce(trial_converted_at,now()),
  free_cycles_remaining=greatest(0,coalesce(free_cycles_remaining,0)
    -CASE WHEN s.is_free_override THEN 1 ELSE 0 END),
  updated_at=now() WHERE company_id=_company_id;
END $$;

-- check_plan_limit: devolve carência/datas reais e motivo.
CREATE OR REPLACE FUNCTION public.check_plan_limit(_company_id uuid,_resource text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE lim record; v_current bigint:=0; v_limit integer; v_status text; v_cycle timestamptz; s record;
BEGIN
 v_status:=enforce_subscription_status(_company_id);
 SELECT * INTO lim FROM plan_limit_for_company(_company_id);
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id;
 v_cycle:=coalesce(s.cycle_start_at,date_trunc('month',now()));
 CASE _resource
  WHEN 'employees' THEN v_limit:=lim.max_employees;
   SELECT count(*) INTO v_current FROM employees WHERE company_id=_company_id AND coalesce(is_active,true);
  WHEN 'services' THEN v_limit:=lim.max_services;
   SELECT (SELECT count(*) FROM services WHERE company_id=_company_id AND coalesce(is_active,true))
        + (SELECT count(*) FROM service_combos WHERE company_id=_company_id AND coalesce(is_active,true)) INTO v_current;
  WHEN 'combos' THEN v_limit:=lim.max_services;
   SELECT (SELECT count(*) FROM services WHERE company_id=_company_id AND coalesce(is_active,true))
        + (SELECT count(*) FROM service_combos WHERE company_id=_company_id AND coalesce(is_active,true)) INTO v_current;
  WHEN 'bookings_month' THEN v_limit:=lim.max_bookings_month;
   SELECT count(*) INTO v_current FROM bookings WHERE company_id=_company_id
    AND created_at>=v_cycle AND created_at<v_cycle+interval '30 days'
    AND coalesce(booking_status,'') NOT IN ('cancelled','canceled','rejected');
  WHEN 'chatbots' THEN v_limit:=lim.max_chatbots;
   SELECT count(*) INTO v_current FROM chatbot_integration WHERE company_id=_company_id
    AND coalesce(is_active,true) AND nullif(flow_default_bot_id,'') IS NOT NULL;
  WHEN 'chatbot_messages' THEN v_limit:=lim.max_chatbot_messages;
   SELECT coalesce(sent_count,0) INTO v_current FROM whatsapp_message_usage
    WHERE company_id=_company_id AND year_month=to_char(now() AT TIME ZONE 'UTC','YYYY-MM');
   v_current:=coalesce(v_current,0);
  WHEN 'whatsapp_instances' THEN
   v_limit:=CASE WHEN lim.max_whatsapp_instances IS NULL OR lim.max_whatsapp_instances<0 THEN lim.max_whatsapp_instances
    ELSE lim.max_whatsapp_instances+coalesce((SELECT extra_whatsapp_instances FROM companies WHERE id=_company_id),0) END;
   SELECT count(*) INTO v_current FROM whatsapp_instances WHERE company_id=_company_id;
  WHEN 'integrations' THEN v_limit:=lim.max_integrations;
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

-- Porta pública: cliente vê só indisponível genérico (sem motivo de
-- plano/limite/suspensão). Alerta com motivo/upgrade é só da empresa.
CREATE OR REPLACE FUNCTION public.public_booking_gate(_company_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_check jsonb;
BEGIN
 v_check:=check_plan_limit(_company_id,'bookings_month');
 IF coalesce((v_check->>'allowed')::boolean,false) THEN
  RETURN jsonb_build_object('allowed',true,'reason',NULL,'message',NULL);
 END IF;
 RETURN jsonb_build_object('allowed',false,'reason','booking_unavailable',
  'message','Horários indisponíveis no momento.');
END $$;
REVOKE ALL ON FUNCTION public.public_booking_gate(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.public_booking_gate(uuid) TO anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.plan_grace_days(uuid) TO authenticated,service_role;

-- Criação de agendamento: cliente nunca vê motivo de plano/suspensão;
-- detalhe fica no alerta da empresa (check_plan_limit/banner).
CREATE OR REPLACE FUNCTION public.enforce_plan_resource_limit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_resource text:=TG_ARGV[0]; v_check jsonb; v_active boolean:=true;
BEGIN
 IF TG_TABLE_NAME IN ('employees','services','service_combos') THEN
  v_active:=coalesce(NEW.is_active,true);
  IF TG_OP='UPDATE' AND (NOT v_active OR coalesce(OLD.is_active,true)) THEN RETURN NEW; END IF;
 END IF;
 IF NOT v_active THEN RETURN NEW; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('plan:'||NEW.company_id::text||':'||v_resource));
 v_check:=check_plan_limit(NEW.company_id,v_resource);
 IF coalesce((v_check->>'allowed')::boolean,false)=false THEN
  RAISE EXCEPTION USING ERRCODE='P0001',
   MESSAGE=CASE WHEN TG_TABLE_NAME='bookings'
     THEN 'Horários indisponíveis no momento.'
     WHEN v_check->>'subscription_status' NOT IN ('active','past_due')
     THEN 'Assinatura suspensa ou vencida. Regularize para continuar criando.'
     ELSE 'Limite do plano atingido para este recurso. Faça upgrade ou desative um item.' END,
   DETAIL='plan_limit:'||v_resource||':'||coalesce(v_check->>'subscription_status','');
 END IF;
 RETURN NEW;
END $$;

NOTIFY pgrst,'reload schema';
COMMIT;
