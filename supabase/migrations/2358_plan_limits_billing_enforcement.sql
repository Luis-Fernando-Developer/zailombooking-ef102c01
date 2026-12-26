-- 2358: limites/inadimplência no servidor (site, API pública, Flow e WhatsApp).
-- Leitura/exportação não são bloqueadas: travas só em criação/envio/ativação.
BEGIN;
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS manual_resource_release_until timestamptz,
 ADD COLUMN IF NOT EXISTS extra_whatsapp_instances integer NOT NULL DEFAULT 0;
ALTER TABLE public.company_subscriptions
 ADD COLUMN IF NOT EXISTS paid_until timestamptz,
 ADD COLUMN IF NOT EXISTS cycle_start_at timestamptz,
 ADD COLUMN IF NOT EXISTS next_renewal_at timestamptz,
 ADD COLUMN IF NOT EXISTS next_invoice_at timestamptz,
 ADD COLUMN IF NOT EXISTS grace_until timestamptz,
 ADD COLUMN IF NOT EXISTS billing_status text NOT NULL DEFAULT 'active',
 ADD COLUMN IF NOT EXISTS billing_period text NOT NULL DEFAULT 'monthly',
 ADD COLUMN IF NOT EXISTS is_free_override boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS free_cycles_remaining integer NOT NULL DEFAULT 0,
 ADD COLUMN IF NOT EXISTS last_paid_at timestamptz,
 ADD COLUMN IF NOT EXISTS trial_started_at timestamptz,
 ADD COLUMN IF NOT EXISTS trial_ends_at timestamptz,
 ADD COLUMN IF NOT EXISTS trial_converted_at timestamptz;

CREATE OR REPLACE FUNCTION public.cycle_interval(_period text)
RETURNS interval LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE lower(coalesce(_period,'monthly'))
  WHEN 'annual' THEN interval '365 days'
  WHEN 'quarterly' THEN interval '90 days'
  ELSE interval '30 days' END
$$;

CREATE OR REPLACE FUNCTION public.roll_usage_cycle_if_needed(_company_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; v_start timestamptz;
BEGIN
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 v_start:=coalesce(s.cycle_start_at,s.created_at,now());
 WHILE v_start+interval '30 days'<=now() LOOP v_start:=v_start+interval '30 days'; END LOOP;
 IF s.cycle_start_at IS DISTINCT FROM v_start OR s.next_renewal_at IS NULL THEN
  UPDATE company_subscriptions SET cycle_start_at=v_start,
   next_renewal_at=v_start+interval '30 days',updated_at=now()
  WHERE company_id=_company_id;
 END IF;
END $$;

CREATE OR REPLACE FUNCTION public.enforce_subscription_status(_company_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; v_paid_until timestamptz; v_status text; v_manual timestamptz;
BEGIN
 SELECT manual_resource_release_until INTO v_manual FROM companies WHERE id=_company_id;
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id FOR UPDATE;
 IF NOT FOUND THEN RETURN 'no_subscription'; END IF;
 PERFORM roll_usage_cycle_if_needed(_company_id);
 IF s.billing_status IN ('paused','blocked') THEN RETURN s.billing_status; END IF;
 IF v_manual IS NOT NULL AND v_manual>now() THEN RETURN 'active'; END IF;
 IF s.trial_started_at IS NOT NULL AND s.trial_converted_at IS NULL
    AND s.trial_ends_at IS NOT NULL AND now()<s.trial_ends_at THEN RETURN 'active'; END IF;
 v_paid_until:=s.paid_until;
 IF v_paid_until IS NULL AND s.last_paid_at IS NOT NULL THEN
  v_paid_until:=s.last_paid_at+cycle_interval(s.billing_period);
 END IF;
 IF s.is_free_override AND coalesce(s.free_cycles_remaining,0)>0 THEN
  v_paid_until:=greatest(coalesce(v_paid_until,now()),now()+interval '1 day');
 END IF;
 IF v_paid_until IS NOT NULL AND now()<v_paid_until THEN v_status:='active';
 ELSIF v_paid_until IS NOT NULL AND now()<v_paid_until+interval '24 hours' THEN v_status:='past_due';
 ELSE v_status:='suspended'; END IF;
 IF v_status IS DISTINCT FROM s.billing_status THEN
  UPDATE company_subscriptions SET billing_status=v_status,
   status=CASE WHEN v_status='suspended' THEN 'suspended' ELSE status END,updated_at=now()
  WHERE company_id=_company_id;
 END IF;
 RETURN v_status;
END $$;

CREATE OR REPLACE FUNCTION public.is_company_active(_company_id uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=public AS $$
 SELECT public.enforce_subscription_status(_company_id) IN ('active','past_due')
$$;

CREATE OR REPLACE FUNCTION public.renew_subscription_cycle(_company_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; v_base timestamptz; v_until timestamptz;
BEGIN
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 v_base:=CASE WHEN s.paid_until>now() THEN s.paid_until ELSE now() END;
 v_until:=v_base+cycle_interval(s.billing_period);
 UPDATE company_subscriptions SET paid_until=v_until,last_paid_at=now(),
  cycle_start_at=coalesce(cycle_start_at,now()),
  next_renewal_at=coalesce(cycle_start_at,now())+interval '30 days',
  next_invoice_at=v_until-interval '5 days',grace_until=v_until+interval '24 hours',
  billing_status='active',status='active',trial_converted_at=coalesce(trial_converted_at,now()),
  free_cycles_remaining=greatest(0,coalesce(free_cycles_remaining,0)-CASE WHEN s.is_free_override THEN 1 ELSE 0 END),
  updated_at=now() WHERE company_id=_company_id;
END $$;

-- Pagamento idempotente: webhook repetido não estende ciclo duas vezes.
CREATE OR REPLACE FUNCTION public.mark_subscription_invoice_paid_v2(
 _asaas_payment_id text,_invoice_id uuid,_paid_at timestamptz DEFAULT now())
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_invoice record; v_activation boolean:=false;
BEGIN
 SELECT * INTO v_invoice FROM company_invoices WHERE id=_invoice_id FOR UPDATE;
 IF NOT FOUND THEN RETURN json_build_object('ok',false,'error','invoice_not_found'); END IF;
 IF v_invoice.status='paid' THEN
  RETURN json_build_object('ok',true,'idempotent',true,'company_id',v_invoice.company_id);
 END IF;
 UPDATE company_invoices SET status='paid',paid_at=coalesce(_paid_at,now()),
  asaas_payment_id=coalesce(asaas_payment_id,_asaas_payment_id),updated_at=now() WHERE id=_invoice_id;
 IF coalesce(v_invoice.kind,'subscription')='subscription' THEN
  UPDATE company_invoices SET status='cancelled',updated_at=now()
  WHERE company_id=v_invoice.company_id AND status='pending' AND kind='subscription'
    AND id<>_invoice_id AND due_date=v_invoice.due_date;
  PERFORM renew_subscription_cycle(v_invoice.company_id);
 END IF;
 SELECT EXISTS(SELECT 1 FROM owner_company_confirmations occ
  JOIN employees e ON e.id=occ.employee_id AND e.company_id=occ.company_id
  WHERE occ.company_id=v_invoice.company_id AND occ.confirmed_at IS NULL
    AND nullif(e.password_hash,'') IS NULL) INTO v_activation;
 IF v_activation THEN
  UPDATE company_subscriptions SET status='pending',billing_status='active',updated_at=now()
   WHERE company_id=v_invoice.company_id;
  UPDATE companies SET status='pending_payment' WHERE id=v_invoice.company_id;
 ELSE
  UPDATE companies SET status='active' WHERE id=v_invoice.company_id;
 END IF;
 RETURN json_build_object('ok',true,'company_id',v_invoice.company_id,
  'activation_pending',v_activation,'credentials_preserved',NOT v_activation);
END $$;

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

CREATE OR REPLACE FUNCTION public.check_plan_limit(_company_id uuid,_resource text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE lim record; v_current bigint:=0; v_limit integer; v_status text; v_cycle timestamptz;
BEGIN
 v_status:=enforce_subscription_status(_company_id);
 SELECT * INTO lim FROM plan_limit_for_company(_company_id);
 SELECT cycle_start_at INTO v_cycle FROM company_subscriptions WHERE company_id=_company_id;
 v_cycle:=coalesce(v_cycle,date_trunc('month',now()));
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
  'in_grace',v_status='past_due','grace_until',NULL,
  'allowed',v_status IN ('active','past_due') AND (v_limit IS NULL OR v_limit<0 OR v_current<v_limit),
  'subscription_status',v_status);
END $$;

CREATE OR REPLACE FUNCTION public.check_plan_limit_v2(_company_id uuid,_resource text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=public AS $$
 SELECT public.check_plan_limit(_company_id,_resource)
$$;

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
   MESSAGE=CASE WHEN v_check->>'subscription_status' NOT IN ('active','past_due')
    THEN 'Assinatura suspensa ou vencida. Regularize para continuar criando.'
    ELSE 'Limite do plano atingido para este recurso. Faça upgrade ou desative um item.' END,
   DETAIL='plan_limit:'||v_resource||':'||coalesce(v_check->>'subscription_status','');
 END IF;
 RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_plan_limit_employees ON employees;
CREATE TRIGGER trg_plan_limit_employees BEFORE INSERT OR UPDATE OF is_active,company_id ON employees
 FOR EACH ROW EXECUTE FUNCTION enforce_plan_resource_limit('employees');
DROP TRIGGER IF EXISTS trg_plan_limit_services ON services;
CREATE TRIGGER trg_plan_limit_services BEFORE INSERT OR UPDATE OF is_active,company_id ON services
 FOR EACH ROW EXECUTE FUNCTION enforce_plan_resource_limit('services');
DROP TRIGGER IF EXISTS trg_plan_limit_combos ON service_combos;
CREATE TRIGGER trg_plan_limit_combos BEFORE INSERT OR UPDATE OF is_active,company_id ON service_combos
 FOR EACH ROW EXECUTE FUNCTION enforce_plan_resource_limit('combos');
DROP TRIGGER IF EXISTS trg_plan_limit_whatsapp_instances ON whatsapp_instances;
CREATE TRIGGER trg_plan_limit_whatsapp_instances BEFORE INSERT ON whatsapp_instances
 FOR EACH ROW EXECUTE FUNCTION enforce_plan_resource_limit('whatsapp_instances');
DROP TRIGGER IF EXISTS trg_enforce_active_subscription_on_bookings ON bookings;
DROP TRIGGER IF EXISTS trg_plan_limit_bookings ON bookings;
CREATE TRIGGER trg_plan_limit_bookings BEFORE INSERT ON bookings
 FOR EACH ROW EXECUTE FUNCTION enforce_plan_resource_limit('bookings_month');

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
  'max_messages_month',CASE WHEN lim.max_chatbot_messages<0 THEN NULL ELSE lim.max_chatbot_messages END,
  'current_connections',v_conn,'current_messages_month',coalesce(v_msg,0),
  'connections_allowed',v_status IN ('active','past_due') AND (v_max_conn IS NULL OR v_conn<v_max_conn),
  'messages_allowed',v_status IN ('active','past_due') AND
   (lim.max_chatbot_messages IS NULL OR lim.max_chatbot_messages<0 OR coalesce(v_msg,0)<lim.max_chatbot_messages));
END $$;

-- Reserva atômica antes do envio; liberar se provedor recusar.
CREATE OR REPLACE FUNCTION public.whatsapp_reserve_message(p_company uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE lim record; v_month text:=to_char(now() AT TIME ZONE 'UTC','YYYY-MM'); v_count integer;
BEGIN
 IF enforce_subscription_status(p_company) NOT IN ('active','past_due') THEN RETURN false; END IF;
 SELECT * INTO lim FROM plan_limit_for_company(p_company);
 INSERT INTO whatsapp_message_usage(company_id,year_month,sent_count,updated_at)
 VALUES(p_company,v_month,0,now()) ON CONFLICT(company_id,year_month) DO NOTHING;
 UPDATE whatsapp_message_usage SET sent_count=sent_count+1,updated_at=now()
 WHERE company_id=p_company AND year_month=v_month
  AND (lim.max_chatbot_messages IS NULL OR lim.max_chatbot_messages<0 OR sent_count<lim.max_chatbot_messages)
 RETURNING sent_count INTO v_count;
 RETURN v_count IS NOT NULL;
END $$;
CREATE OR REPLACE FUNCTION public.whatsapp_release_message(p_company uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=public AS $$
 UPDATE whatsapp_message_usage SET sent_count=greatest(0,sent_count-1),updated_at=now()
 WHERE company_id=p_company AND year_month=to_char(now() AT TIME ZONE 'UTC','YYYY-MM')
$$;
-- Compatibilidade: bump antigo não pode furar reserva/limite.
CREATE OR REPLACE FUNCTION public.whatsapp_bump_usage(p_company uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN PERFORM whatsapp_reserve_message(p_company); END $$;

REVOKE ALL ON FUNCTION enforce_subscription_status(uuid),renew_subscription_cycle(uuid),
 mark_subscription_invoice_paid_v2(text,uuid,timestamptz),whatsapp_reserve_message(uuid),
 whatsapp_release_message(uuid),whatsapp_bump_usage(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION enforce_subscription_status(uuid),renew_subscription_cycle(uuid),
 mark_subscription_invoice_paid_v2(text,uuid,timestamptz),whatsapp_reserve_message(uuid),
 whatsapp_release_message(uuid),whatsapp_bump_usage(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION check_plan_limit(uuid,text),check_plan_limit_v2(uuid,text),
 whatsapp_get_plan_limits(uuid),is_company_active(uuid) TO authenticated,service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
