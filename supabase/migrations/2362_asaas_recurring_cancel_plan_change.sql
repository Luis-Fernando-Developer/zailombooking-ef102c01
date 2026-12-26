-- 2362 Asaas recorrente: fatura de renovacao entra pelo webhook
-- (PAYMENT_CREATED/confirmed com payment.subscription), idempotente por
-- asaas_payment_id. Fatura visivel 5d antes do vencimento (next_invoice_at).
-- Cancelamento no fim do periodo pago; downgrade/ciclo agendado aplica na
-- renovacao. Carencia 24h/suspensao seguem 2359/2361.
BEGIN;
ALTER TABLE public.company_subscriptions
 ADD COLUMN IF NOT EXISTS cancel_at_period_end boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS uq_company_invoices_asaas_payment
 ON public.company_invoices(asaas_payment_id) WHERE asaas_payment_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.upsert_asaas_recurring_invoice(
 _asaas_payment_id text,_asaas_subscription_id text,_company_id uuid,
 _amount numeric,_due_date date,_billing_type text,_invoice_url text,
 _bank_slip_url text,_status text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; inv record; v_status text; v_pending jsonb;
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
 IF FOUND THEN
  UPDATE company_invoices SET amount=coalesce(_amount,amount),
   due_date=coalesce(_due_date,due_date),billing_type=coalesce(_billing_type,billing_type),
   invoice_url=coalesce(_invoice_url,invoice_url),bank_slip_url=coalesce(_bank_slip_url,bank_slip_url),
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
 -- Downgrade/ciclo agendado: aplica quando a fatura do novo ciclo nasce.
 v_pending:=s.pending_plan_change;
 IF v_pending IS NOT NULL AND v_pending->>'awaiting_invoice_id' IS NULL
    AND nullif(v_pending->>'effective_at','') IS NOT NULL
    AND (v_pending->>'effective_at')::timestamptz <= coalesce(_due_date,current_date)::timestamptz+interval '1 day' THEN
  UPDATE company_subscriptions SET plan_id=(v_pending->>'plan_id')::uuid,
   billing_period=coalesce(v_pending->>'billing_period',billing_period),
   original_price=coalesce((v_pending->>'price')::numeric,original_price),
   pending_plan_change=NULL,updated_at=now() WHERE id=s.id;
  UPDATE company_invoices SET billing_period=coalesce(v_pending->>'billing_period',billing_period),
   cycle_end_at=coalesce(_due_date,current_date)::timestamptz
     +cycle_interval(coalesce(v_pending->>'billing_period',s.billing_period))
  WHERE id=inv.id;
 END IF;
 UPDATE company_subscriptions SET next_invoice_at=
   coalesce(_due_date,current_date)::timestamptz-interval '5 days',
   next_billing_date=coalesce(_due_date,current_date)::timestamptz,updated_at=now()
 WHERE id=s.id AND coalesce(cancel_at_period_end,false)=false;
 RETURN jsonb_build_object('ok',true,'invoice_id',inv.id,'company_id',s.company_id,
  'status',inv.status);
END $$;
REVOKE ALL ON FUNCTION public.upsert_asaas_recurring_invoice(text,text,uuid,numeric,date,text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_asaas_recurring_invoice(text,text,uuid,numeric,date,text,text,text,text) TO service_role;

-- Cancelada: opera ate paid_until, sem carencia/renovacao depois.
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
 v_paid_until:=coalesce(s.paid_until,s.last_paid_at+cycle_interval(s.billing_period));
 IF s.is_free_override AND coalesce(s.free_cycles_remaining,0)>0 THEN
  v_paid_until:=greatest(coalesce(v_paid_until,now()),now()+interval '1 day');
 END IF;
 v_grace:=CASE WHEN coalesce(s.cancel_at_period_end,false) THEN v_paid_until
  ELSE v_paid_until+make_interval(days=>plan_grace_days(_company_id)) END;
 IF v_paid_until IS NOT NULL AND now()<v_paid_until THEN v_status:='active';
 ELSIF v_grace IS NOT NULL AND now()<v_grace THEN v_status:='past_due';
 ELSE v_status:='suspended'; END IF;
 UPDATE company_subscriptions SET billing_status=v_status,grace_until=v_grace,
  status=CASE WHEN v_status='suspended' THEN 'suspended'
              WHEN status='suspended' THEN 'active' ELSE status END,updated_at=now()
 WHERE company_id=_company_id
   AND (billing_status IS DISTINCT FROM v_status OR grace_until IS DISTINCT FROM v_grace);
 RETURN v_status;
END $$;
NOTIFY pgrst,'reload schema';
COMMIT;
