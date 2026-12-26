-- 2361: carencia padrao 24h (1 dia, configuravel 0-30 no super admin).
-- Uso durante a carencia conta na cota do ciclo vigente: o ciclo de uso
-- congela vencido (carencia ou suspenso) e a contagem nao tem teto de janela.
-- Pagar desbloqueia o RESTANTE da cota: nao reseta cycle_start/next_renewal
-- nem desloca o vencimento (paid_until estende da ancora anterior).
-- Cota cheia so na proxima renovacao do ciclo (roll quando operando/pago).
BEGIN;
ALTER TABLE public.plan_limits ALTER COLUMN grace_days SET DEFAULT 1;
UPDATE public.plan_limits SET grace_days=1 WHERE grace_days=2;

CREATE OR REPLACE FUNCTION public.plan_grace_days(_company_id uuid)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT coalesce((SELECT pl.grace_days FROM company_subscriptions cs
   LEFT JOIN plan_limits pl ON pl.plan_id=cs.plan_id
   WHERE cs.company_id=_company_id LIMIT 1),1)
$$;

-- Ciclo de uso (30d): rola so operando e pago. Vencido (carencia/suspenso)
-- congela: uso na carencia consome a cota do ciclo vigente, sem cota nova
-- antes de pagar. Renovacao manual do super admin segue resetando na hora.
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
    AND (v_paid IS NULL OR now()>=v_paid)
    AND NOT EXISTS (SELECT 1 FROM companies c WHERE c.id=_company_id
                    AND c.manual_resource_release_until>now()) THEN
  RETURN; -- vencido: quota congelada ate regularizar (uso na carencia conta)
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

-- Pagamento: estende paid_until da ancora anterior (vencimento nao desloca
-- pelo atraso) e NAO reseta ciclo/cota: desbloqueia o restante do ciclo
-- vigente; cota cheia so na proxima renovacao. Primeira compra (nunca
-- pagou) ancora em now(). Atraso maior que um ciclo: uma fatura paga
-- estende um ciclo; segue vencida ate pagar a seguinte.
CREATE OR REPLACE FUNCTION public.renew_subscription_cycle(_company_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; v_base timestamptz; v_until timestamptz; v_cycle timestamptz; v_status text;
BEGIN
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 v_base:=CASE WHEN s.last_paid_at IS NULL OR s.paid_until IS NULL THEN now()
              ELSE s.paid_until END;
 v_until:=v_base+cycle_interval(s.billing_period);
 v_cycle:=coalesce(s.cycle_start_at,now());
 v_status:=CASE WHEN now()<v_until THEN 'active'
                WHEN now()<v_until+make_interval(days=>plan_grace_days(_company_id))
                THEN 'past_due' ELSE 'suspended' END;
 UPDATE company_subscriptions SET paid_until=v_until,last_paid_at=now(),
  cycle_start_at=v_cycle,
  next_renewal_at=coalesce(s.next_renewal_at,v_cycle+interval '30 days'),
  next_invoice_at=v_until-interval '5 days',
  grace_until=v_until+make_interval(days=>plan_grace_days(_company_id)),
  billing_status=v_status,
  status=CASE WHEN v_status='suspended' THEN 'suspended' ELSE 'active' END,
  trial_converted_at=coalesce(trial_converted_at,now()),
  free_cycles_remaining=greatest(0,coalesce(free_cycles_remaining,0)
    -CASE WHEN s.is_free_override THEN 1 ELSE 0 END),
  updated_at=now() WHERE company_id=_company_id;
END $$;

-- check_plan_limit: agendamentos contam desde cycle_start sem teto de
-- janela, para uso na carencia (apos cycle_start+30d) seguir contando
-- na cota do ciclo vigente em vez de sumir da contagem.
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
    AND created_at>=v_cycle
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

-- Recalcula grace_until/status com a carencia de 24h.
UPDATE public.company_subscriptions cs
SET grace_until=coalesce(cs.paid_until, cs.last_paid_at+cycle_interval(cs.billing_period))
  + make_interval(days=>plan_grace_days(cs.company_id))
WHERE coalesce(cs.paid_until, cs.last_paid_at) IS NOT NULL;

GRANT EXECUTE ON FUNCTION public.plan_grace_days(uuid) TO authenticated,service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
