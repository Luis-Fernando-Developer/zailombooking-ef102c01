-- 2372 Relogio de billing + status derivado (super admin verdade).
-- Causas: mudanca agendada so aplicava se webhook Asaas viesse; fatura nova
-- so nascia por webhook/tela; badge lia companies.status gravado.
BEGIN;
ALTER TABLE public.company_subscriptions
 ADD COLUMN IF NOT EXISTS discount_percentage numeric NOT NULL DEFAULT 0,
 ADD COLUMN IF NOT EXISTS discount_cycles_remaining integer NOT NULL DEFAULT 0,
 ADD COLUMN IF NOT EXISTS cancel_at_period_end boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
 ADD COLUMN IF NOT EXISTS coupon_discount_type text,
 ADD COLUMN IF NOT EXISTS coupon_discount_value numeric,
 ADD COLUMN IF NOT EXISTS coupon_cycles_remaining integer NOT NULL DEFAULT 0;
ALTER TABLE public.companies
 ADD COLUMN IF NOT EXISTS manual_active boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS manual_until timestamptz;

CREATE OR REPLACE FUNCTION public.apply_due_pending_plan_change(_company_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; v_pending jsonb; v_eff timestamptz;
BEGIN
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 v_pending:=s.pending_plan_change;
 IF v_pending IS NULL OR v_pending->>'awaiting_invoice_id' IS NOT NULL THEN RETURN false; END IF;
 v_eff:=coalesce(nullif(v_pending->>'effective_at','')::timestamptz,
                 nullif(v_pending->>'effective_date','')::timestamptz,
                 s.paid_until, s.next_billing_date);
 IF v_eff IS NULL OR v_eff>now() THEN RETURN false; END IF;
 UPDATE company_subscriptions SET
  plan_id=coalesce(nullif(v_pending->>'plan_id','')::uuid,plan_id),
  billing_period=coalesce(nullif(v_pending->>'billing_period',''),billing_period),
  original_price=coalesce(nullif(v_pending->>'price','')::numeric,original_price),
  pending_plan_change=NULL,updated_at=now() WHERE id=s.id RETURNING * INTO s;
 UPDATE companies SET plan_id=s.plan_id,billing_period=s.billing_period WHERE id=_company_id;
 RETURN true;
END $$;

CREATE OR REPLACE FUNCTION public.enforce_subscription_status(_company_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; c record; v_paid_until timestamptz; v_status text; v_grace timestamptz; v_last_paid timestamptz;
BEGIN
 SELECT * INTO c FROM companies WHERE id=_company_id;
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id FOR UPDATE;
 IF NOT FOUND THEN RETURN 'no_subscription'; END IF;
 PERFORM roll_usage_cycle_if_needed(_company_id);
 PERFORM apply_due_pending_plan_change(_company_id);
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id;
 SELECT max(paid_at) INTO v_last_paid FROM company_invoices
  WHERE company_id=_company_id AND status IN ('paid','received','confirmed') AND paid_at IS NOT NULL;
 v_last_paid:=greatest(s.last_paid_at,v_last_paid);
 v_paid_until:=coalesce(s.paid_until,v_last_paid+cycle_interval(s.billing_period));
 v_grace:=CASE WHEN coalesce(s.cancel_at_period_end,false) THEN v_paid_until
  ELSE v_paid_until+make_interval(days=>plan_grace_days(_company_id)) END;
 IF s.billing_status IN ('paused','blocked') THEN v_status:=s.billing_status;
 ELSIF coalesce(s.cancel_at_period_end,false) AND v_paid_until IS NOT NULL AND now()>=v_paid_until THEN v_status:='cancelled';
 ELSIF (c.manual_resource_release_until IS NOT NULL AND c.manual_resource_release_until>now())
    OR (coalesce(c.manual_active,false) AND (c.manual_until IS NULL OR c.manual_until>now())) THEN v_status:='active';
 ELSIF s.trial_started_at IS NOT NULL AND s.trial_converted_at IS NULL
    AND s.trial_ends_at IS NOT NULL AND now()<s.trial_ends_at THEN v_status:='active';
 ELSIF s.is_free_override AND coalesce(s.free_cycles_remaining,0)>0 THEN v_status:='active';
 ELSIF v_paid_until IS NOT NULL AND now()<v_paid_until THEN v_status:='active';
 ELSIF v_grace IS NOT NULL AND now()<v_grace THEN v_status:='past_due';
 ELSE v_status:='suspended'; END IF;
 UPDATE company_subscriptions SET billing_status=v_status,grace_until=v_grace,
  last_paid_at=coalesce(last_paid_at,v_last_paid),paid_until=coalesce(paid_until,v_paid_until),
  status=CASE WHEN v_status IN ('suspended','past_due','cancelled','paused','blocked') THEN v_status
              WHEN status IN ('suspended','past_due','cancelled') THEN 'active' ELSE status END,
  updated_at=now() WHERE company_id=_company_id
   AND (billing_status IS DISTINCT FROM v_status OR grace_until IS DISTINCT FROM v_grace
     OR last_paid_at IS DISTINCT FROM coalesce(last_paid_at,v_last_paid)
     OR paid_until IS DISTINCT FROM coalesce(paid_until,v_paid_until));
 -- Espelho p/ leitores antigos, sem apagar ativacao pendente sem pagamento.
 UPDATE companies SET status=CASE
   WHEN v_status='active' AND status='pending_payment' AND v_last_paid IS NULL THEN status
   ELSE v_status END
  WHERE id=_company_id AND status IS DISTINCT FROM (CASE
   WHEN v_status='active' AND status='pending_payment' AND v_last_paid IS NULL THEN status
   ELSE v_status END);
 RETURN v_status;
END $$;

CREATE OR REPLACE FUNCTION public.ensure_cycle_subscription_invoice(_company_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; inv record; v_anchor timestamptz; v_end timestamptz;
 v_base numeric; v_amount numeric; v_plan text; v_created int:=0; i int;
BEGIN
 FOR i IN 1..24 LOOP
  PERFORM apply_due_pending_plan_change(_company_id);
  SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','subscription_not_found'); END IF;
  IF coalesce(s.cancel_at_period_end,false) OR s.billing_status IN ('paused','blocked') THEN
   RETURN jsonb_build_object('ok',true,'reason','inactive','created',v_created); END IF;
  IF s.trial_started_at IS NOT NULL AND s.trial_converted_at IS NULL
     AND s.trial_ends_at IS NOT NULL AND now()<s.trial_ends_at THEN
   RETURN jsonb_build_object('ok',true,'reason','trial','created',v_created); END IF;
  v_anchor:=coalesce(s.paid_until,s.last_paid_at+cycle_interval(s.billing_period));
  IF v_anchor IS NULL THEN
   -- Sem pagamento anterior: fatura de ativacao e do signup, nao inventar ciclo.
   RETURN jsonb_build_object('ok',true,'reason','no_paid_cycle','created',v_created); END IF;
  -- Fatura aberta: e a pagavel; zero vencida promove e avanca o ciclo.
  SELECT * INTO inv FROM company_invoices WHERE company_id=_company_id
   AND coalesce(kind,'subscription')='subscription' AND status IN ('pending','overdue')
   ORDER BY due_date ASC,created_at ASC LIMIT 1 FOR UPDATE;
  IF FOUND THEN
   IF coalesce(inv.amount,0)<=0 AND inv.due_date<=now()::date THEN
    UPDATE company_invoices SET status='paid',paid_at=now(),updated_at=now()
     WHERE id=inv.id RETURNING * INTO inv;
    UPDATE company_subscriptions SET
     discount_cycles_remaining=greatest(0,coalesce(discount_cycles_remaining,0)-1),
     paid_until=coalesce(inv.cycle_end_at,v_anchor+cycle_interval(s.billing_period)),
     last_paid_at=now(),billing_status='active',status='active',
     next_invoice_at=coalesce(inv.cycle_end_at,v_anchor+cycle_interval(s.billing_period))-interval '5 days',
     next_billing_date=coalesce(inv.cycle_end_at,v_anchor+cycle_interval(s.billing_period)),
     grace_until=coalesce(inv.cycle_end_at,v_anchor+cycle_interval(s.billing_period))
       +make_interval(days=>plan_grace_days(_company_id)),updated_at=now()
     WHERE id=s.id;
    v_created:=v_created+1; CONTINUE;
   END IF;
   IF inv.due_date<now()::date AND inv.status<>'overdue' THEN
    UPDATE company_invoices SET status='overdue',updated_at=now() WHERE id=inv.id RETURNING * INTO inv;
   END IF;
   RETURN jsonb_build_object('ok',true,'invoice_id',inv.id,'created',v_created,'status',inv.status);
  END IF;
  -- So gera no vencimento ou 5 dias antes (next_invoice_at).
  IF now()<v_anchor AND coalesce(s.next_invoice_at,v_anchor-interval '5 days')>now() THEN
   RETURN jsonb_build_object('ok',true,'reason','not_due','created',v_created); END IF;
  v_end:=v_anchor+cycle_interval(s.billing_period);
  SELECT name INTO v_plan FROM subscription_plans WHERE id=s.plan_id;
  v_base:=coalesce(nullif(s.original_price,0),
   (SELECT CASE s.billing_period WHEN 'annual' THEN annual_price
           WHEN 'quarterly' THEN quarterly_price ELSE monthly_price END
    FROM subscription_plans WHERE id=s.plan_id),0);
  v_amount:=v_base;
  IF coalesce(s.discount_cycles_remaining,0)>0 AND coalesce(s.discount_percentage,0)>0 THEN
   v_amount:=round(v_base*(1-least(s.discount_percentage,100)/100),2);
  ELSIF coalesce(s.coupon_cycles_remaining,0)>0 AND s.coupon_discount_value IS NOT NULL THEN
   v_amount:=CASE WHEN s.coupon_discount_type='percentage'
     THEN round(v_base*(1-least(s.coupon_discount_value,100)/100),2)
     ELSE greatest(0,v_base-s.coupon_discount_value) END;
  END IF;
  v_amount:=greatest(0,coalesce(v_amount,0));
  SELECT * INTO inv FROM company_invoices WHERE company_id=_company_id
   AND coalesce(kind,'subscription')='subscription' AND cycle_start_at=v_anchor
   ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
  IF FOUND AND inv.status IN ('paid','received','confirmed') THEN
   -- Ciclo ja pago mas paid_until nao andou: repara e segue p/ proximo.
   UPDATE company_subscriptions SET paid_until=coalesce(inv.cycle_end_at,v_end),
    last_paid_at=greatest(last_paid_at,inv.paid_at),updated_at=now() WHERE id=s.id;
   CONTINUE;
  END IF;
  IF FOUND THEN
   UPDATE company_invoices SET amount=v_amount,billing_period=s.billing_period,
    status=CASE WHEN v_anchor<=now() THEN 'overdue' ELSE 'pending' END,
    due_date=v_anchor::date,cycle_end_at=v_end,updated_at=now()
    WHERE id=inv.id RETURNING * INTO inv;
  ELSE
   INSERT INTO company_invoices(company_id,subscription_id,amount,status,kind,
    billing_period,due_date,cycle_start_at,cycle_end_at,description,metadata)
   VALUES(_company_id,s.id,v_amount,
    CASE WHEN v_anchor<=now() THEN 'overdue' ELSE 'pending' END,'subscription',
    s.billing_period,v_anchor::date,v_anchor,v_end,
    'Assinatura '||coalesce(v_plan,'Zailom Booking')||' — '||
     CASE s.billing_period WHEN 'annual' THEN 'Anual'
          WHEN 'quarterly' THEN 'Trimestral' ELSE 'Mensal' END,
    jsonb_build_object('created_by','billing_clock','recurring',true,
      'original_amount',v_base,'discount_amount',v_base-v_amount))
   RETURNING * INTO inv;
  END IF;
  v_created:=v_created+1;
  IF v_amount<=0 AND v_anchor<=now() THEN CONTINUE; END IF; -- promove no topo
  RETURN jsonb_build_object('ok',true,'invoice_id',inv.id,'created',v_created,'status',inv.status);
 END LOOP;
 RETURN jsonb_build_object('ok',true,'reason','iteration_cap','created',v_created);
END $$;

-- Compat: tela/sync antigos chamam este nome.
CREATE OR REPLACE FUNCTION public.ensure_overdue_subscription_invoice(_company_id uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=public AS $$
 SELECT public.ensure_cycle_subscription_invoice(_company_id) $$;

CREATE OR REPLACE FUNCTION public.billing_clock_tick()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE r record; v_ok int:=0; v_err int:=0; v_res jsonb;
BEGIN
 FOR r IN SELECT company_id FROM company_subscriptions ORDER BY company_id LOOP
  BEGIN
   PERFORM pg_advisory_xact_lock(hashtext('billing:'||r.company_id::text));
   v_res:=ensure_cycle_subscription_invoice(r.company_id);
   PERFORM enforce_subscription_status(r.company_id);
   v_ok:=v_ok+1;
  EXCEPTION WHEN OTHERS THEN
   v_err:=v_err+1; RAISE NOTICE 'billing_clock %: %',r.company_id,SQLERRM;
  END;
 END LOOP;
 RETURN jsonb_build_object('ok',true,'companies',v_ok,'errors',v_err,'at',now());
END $$;

-- Webhook adota fatura local aberta do mesmo ciclo (sem duplicar).
CREATE OR REPLACE FUNCTION public.upsert_asaas_recurring_invoice(
 _asaas_payment_id text,_asaas_subscription_id text,_company_id uuid,
 _amount numeric,_due_date date,_billing_type text,_invoice_url text,
 _bank_slip_url text,_status text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; inv record; v_status text;
BEGIN
 SELECT * INTO s FROM company_subscriptions
  WHERE (_asaas_subscription_id IS NOT NULL AND asaas_subscription_id=_asaas_subscription_id)
     OR (_company_id IS NOT NULL AND company_id=_company_id)
  ORDER BY (asaas_subscription_id=_asaas_subscription_id) DESC LIMIT 1 FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','subscription_not_found'); END IF;
 v_status:=CASE WHEN _status IN ('CONFIRMED','RECEIVED','RECEIVED_IN_CASH') THEN 'paid'
  WHEN _status='OVERDUE' THEN 'overdue'
  WHEN _status IN ('REFUNDED','CHARGEBACK_REQUESTED') THEN 'refunded'
  WHEN _status IN ('DELETED','CANCELLED') THEN 'cancelled' ELSE 'pending' END;
 SELECT * INTO inv FROM company_invoices WHERE asaas_payment_id=_asaas_payment_id FOR UPDATE;
 IF NOT FOUND THEN
  SELECT * INTO inv FROM company_invoices WHERE company_id=s.company_id
   AND coalesce(kind,'subscription')='subscription' AND status IN ('pending','overdue')
   AND asaas_payment_id IS NULL
   AND (cycle_start_at::date=coalesce(_due_date,current_date)
        OR due_date=coalesce(_due_date,current_date))
   ORDER BY created_at ASC LIMIT 1 FOR UPDATE;
 END IF;
 IF FOUND THEN
  UPDATE company_invoices SET amount=coalesce(_amount,amount),
   due_date=coalesce(_due_date,due_date),billing_type=coalesce(_billing_type,billing_type),
   invoice_url=coalesce(_invoice_url,invoice_url),bank_slip_url=coalesce(_bank_slip_url,bank_slip_url),
   asaas_payment_id=coalesce(asaas_payment_id,_asaas_payment_id),
   status=CASE WHEN status='paid' THEN 'paid' ELSE v_status END,updated_at=now()
  WHERE id=inv.id RETURNING * INTO inv;
 ELSE
  INSERT INTO company_invoices(company_id,subscription_id,amount,status,kind,billing_type,
   billing_period,due_date,cycle_start_at,cycle_end_at,description,asaas_payment_id,
   invoice_url,bank_slip_url,metadata)
  VALUES(s.company_id,s.id,coalesce(_amount,s.original_price,0),v_status,'subscription',
   _billing_type,s.billing_period,coalesce(_due_date,current_date),
   coalesce(_due_date,current_date)::timestamptz,
   coalesce(_due_date,current_date)::timestamptz+cycle_interval(s.billing_period),
   'Assinatura Zailom Booking',_asaas_payment_id,_invoice_url,_bank_slip_url,
   jsonb_build_object('asaas_subscription_id',_asaas_subscription_id,'recurring',true))
  RETURNING * INTO inv;
 END IF;
 PERFORM apply_due_pending_plan_change(s.company_id);
 UPDATE company_subscriptions SET next_invoice_at=
   coalesce(_due_date,current_date)::timestamptz-interval '5 days',
   next_billing_date=coalesce(_due_date,current_date)::timestamptz,updated_at=now()
 WHERE id=s.id AND coalesce(cancel_at_period_end,false)=false;
 RETURN jsonb_build_object('ok',true,'invoice_id',inv.id,'company_id',s.company_id,'status',inv.status);
END $$;
REVOKE ALL ON FUNCTION public.upsert_asaas_recurring_invoice(text,text,uuid,numeric,date,text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_asaas_recurring_invoice(text,text,uuid,numeric,date,text,text,text,text) TO service_role;

REVOKE ALL ON FUNCTION public.apply_due_pending_plan_change(uuid),
 public.ensure_cycle_subscription_invoice(uuid),public.billing_clock_tick()
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.apply_due_pending_plan_change(uuid),
 public.ensure_cycle_subscription_invoice(uuid),public.billing_clock_tick() TO service_role;
REVOKE ALL ON FUNCTION public.ensure_overdue_subscription_invoice(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_overdue_subscription_invoice(uuid) TO service_role;

DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_extension WHERE extname='pg_cron') THEN
  BEGIN PERFORM cron.unschedule('billing-clock-hourly');
  EXCEPTION WHEN OTHERS THEN NULL; END;
  PERFORM cron.schedule('billing-clock-hourly','5 * * * *','SELECT public.billing_clock_tick()');
 ELSE RAISE NOTICE 'pg_cron ausente: billing_clock_tick precisa de relogio externo';
 END IF;
END $$;

SELECT public.billing_clock_tick();
NOTIFY pgrst,'reload schema';
COMMIT;
