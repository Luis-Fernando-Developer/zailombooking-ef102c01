-- 2360: cliente nao ve datas/horarios nem motivo interno; so mensagem generica.
-- Carencia padrao 2 dias (configuravel 0-30 no super admin). Alerta/upgrade: empresa.
BEGIN;
ALTER TABLE public.plan_limits ALTER COLUMN grace_days SET DEFAULT 2;
UPDATE public.plan_limits SET grace_days=2 WHERE grace_days=5;
CREATE OR REPLACE FUNCTION public.plan_grace_days(_company_id uuid)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT coalesce((SELECT pl.grace_days FROM company_subscriptions cs
   LEFT JOIN plan_limits pl ON pl.plan_id=cs.plan_id
   WHERE cs.company_id=_company_id LIMIT 1),2)
$$;
CREATE OR REPLACE FUNCTION public.public_booking_gate(_company_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_check jsonb;
BEGIN
 v_check:=check_plan_limit(_company_id,'bookings_month');
 IF coalesce((v_check->>'allowed')::boolean,false) THEN
  RETURN jsonb_build_object('allowed',true,'reason',NULL,'message',NULL);
 END IF;
 RETURN jsonb_build_object('allowed',false,'reason','booking_unavailable',
  'message','Não temos datas disponíveis no momento. Tente novamente mais tarde.');
END $$;
REVOKE ALL ON FUNCTION public.public_booking_gate(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.public_booking_gate(uuid) TO anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.plan_grace_days(uuid) TO authenticated,service_role;
-- Recalcula grace_until/status com a nova carencia.
UPDATE public.company_subscriptions cs
SET grace_until=coalesce(cs.paid_until, cs.last_paid_at+cycle_interval(cs.billing_period))
  + make_interval(days=>plan_grace_days(cs.company_id))
WHERE coalesce(cs.paid_until, cs.last_paid_at) IS NOT NULL;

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
     THEN 'Não temos datas disponíveis no momento. Tente novamente mais tarde.'
     WHEN v_check->>'subscription_status' NOT IN ('active','past_due')
     THEN 'Assinatura suspensa ou vencida. Regularize para continuar criando.'
     ELSE 'Limite do plano atingido para este recurso. Faça upgrade ou desative um item.' END,
   DETAIL='plan_limit:'||v_resource||':'||coalesce(v_check->>'subscription_status','');
 END IF;
 RETURN NEW;
END $$;

NOTIFY pgrst,'reload schema';
COMMIT;
