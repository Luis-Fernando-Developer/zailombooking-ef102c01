-- 2368: gate público genérico + verdade de pagamento pela fatura paga.
-- Diagnóstico empresa teste (2026-12-26): última fatura paga 2026-11-05
-- (mensal), paid_until/last_paid_at nulos, sem fatura de dezembro,
-- status='active'/billing_status='past_due' gravados divergindo do
-- cálculo. Vencida de verdade após carência de 24h: NÃO liberar.
-- O defeito é mostrar motivo/horários ao cliente e só barrar no fim.
BEGIN;
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS manual_active boolean NOT NULL DEFAULT false;
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS manual_until timestamptz;

-- Backfill somente de fatura realmente paga (nunca de next_billing_date
-- ou next_renewal_at, que rolam sem pagamento).
UPDATE public.company_subscriptions cs
SET last_paid_at = src.paid_at,
    paid_until = src.paid_at + public.cycle_interval(cs.billing_period),
    updated_at = now()
FROM (
  SELECT DISTINCT ON (company_id) company_id, paid_at
  FROM public.company_invoices
  WHERE status IN ('paid','received','confirmed') AND paid_at IS NOT NULL
  ORDER BY company_id, paid_at DESC
) src
WHERE src.company_id = cs.company_id
  AND (cs.last_paid_at IS NULL OR cs.last_paid_at < src.paid_at);

CREATE OR REPLACE FUNCTION public.enforce_subscription_status(_company_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; v_paid_until timestamptz; v_status text;
        v_manual timestamptz; v_grace timestamptz; v_last_paid timestamptz;
        v_manual_active boolean; v_manual_until timestamptz;
BEGIN
 SELECT manual_resource_release_until, manual_active, manual_until
   INTO v_manual, v_manual_active, v_manual_until
   FROM companies WHERE id=_company_id;
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id FOR UPDATE;
 IF NOT FOUND THEN RETURN 'no_subscription'; END IF;
 PERFORM roll_usage_cycle_if_needed(_company_id);
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id;
 IF s.billing_status IN ('paused','blocked') THEN RETURN s.billing_status; END IF;
 IF coalesce(s.cancel_at_period_end,false) AND s.paid_until IS NOT NULL AND now()>=s.paid_until THEN
   RETURN 'cancelled';
 END IF;
 IF v_manual IS NOT NULL AND v_manual>now() THEN RETURN 'active'; END IF;
 IF coalesce(v_manual_active,false) AND (v_manual_until IS NULL OR v_manual_until>now()) THEN RETURN 'active'; END IF;
 IF s.trial_started_at IS NOT NULL AND s.trial_converted_at IS NULL
    AND s.trial_ends_at IS NOT NULL AND now()<s.trial_ends_at THEN RETURN 'active'; END IF;
 SELECT max(paid_at) INTO v_last_paid FROM company_invoices
  WHERE company_id=_company_id AND status IN ('paid','received','confirmed') AND paid_at IS NOT NULL;
 v_last_paid := greatest(s.last_paid_at, v_last_paid);
 v_paid_until := coalesce(s.paid_until, v_last_paid + cycle_interval(s.billing_period));
 IF s.is_free_override AND coalesce(s.free_cycles_remaining,0)>0 THEN
  v_paid_until := greatest(coalesce(v_paid_until,now()), now()+interval '1 day');
 END IF;
 v_grace := v_paid_until + make_interval(days=>plan_grace_days(_company_id));
 IF v_paid_until IS NOT NULL AND now()<v_paid_until THEN v_status:='active';
 ELSIF v_grace IS NOT NULL AND now()<v_grace THEN v_status:='past_due';
 ELSE v_status:='suspended'; END IF;
 UPDATE company_subscriptions
    SET billing_status=v_status, grace_until=v_grace,
        last_paid_at=coalesce(last_paid_at, v_last_paid),
        paid_until=coalesce(paid_until, v_paid_until),
        status=CASE WHEN v_status='suspended' THEN 'suspended'
                    WHEN status='suspended' THEN 'active' ELSE status END,
        updated_at=now()
  WHERE company_id=_company_id
    AND (billing_status IS DISTINCT FROM v_status OR grace_until IS DISTINCT FROM v_grace
         OR last_paid_at IS DISTINCT FROM coalesce(last_paid_at, v_last_paid)
         OR paid_until IS DISTINCT FROM coalesce(paid_until, v_paid_until));
 RETURN v_status;
END $$;

-- Porta pública: cliente só sabe que não agenda online agora.
CREATE OR REPLACE FUNCTION public.public_booking_gate(_company_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_check jsonb;
BEGIN
 v_check := check_plan_limit(_company_id,'bookings_month');
 IF coalesce((v_check->>'allowed')::boolean,false) THEN
  RETURN jsonb_build_object('allowed',true,'reason',NULL,'message',NULL);
 END IF;
 RETURN jsonb_build_object('allowed',false,'reason','booking_unavailable',
  'message','Esta empresa não está realizando agendamentos online no momento.');
END $$;
REVOKE ALL ON FUNCTION public.public_booking_gate(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.public_booking_gate(uuid) TO anon,authenticated,service_role;

-- Trigger de bookings: mensagem genérica ao cliente (motivo só no DETAIL
-- interno e no alerta da empresa).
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
     THEN 'Esta empresa não está realizando agendamentos online no momento.'
     WHEN v_check->>'subscription_status' NOT IN ('active','past_due')
     THEN 'Assinatura suspensa ou vencida. Regularize para continuar criando.'
     ELSE 'Limite do plano atingido para este recurso. Faça upgrade ou desative um item.' END,
   DETAIL='plan_limit:'||v_resource||':'||coalesce(v_check->>'subscription_status','');
 END IF;
 RETURN NEW;
END $$;

NOTIFY pgrst,'reload schema';
COMMIT;
