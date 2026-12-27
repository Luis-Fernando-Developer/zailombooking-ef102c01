-- 2369 Fatura vencida nao pode sumir: se o webhook PAYMENT_CREATED do
-- Asaas nao chegou, a assinatura suspendia sem fatura pagavel na tela.
-- ensure_overdue_subscription_invoice cria/retorna UMA fatura aberta do
-- ciclo vencido (idempotente por fatura aberta e por company+cycle_start).
BEGIN;
CREATE OR REPLACE FUNCTION public.ensure_overdue_subscription_invoice(_company_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; inv record; v_paid_until timestamptz; v_amount numeric; v_plan text;
BEGIN
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','subscription_not_found'); END IF;
 IF coalesce(s.cancel_at_period_end,false) THEN
  RETURN jsonb_build_object('ok',true,'invoice_id',NULL,'reason','cancelled'); END IF;
 IF s.trial_started_at IS NOT NULL AND s.trial_converted_at IS NULL
    AND s.trial_ends_at IS NOT NULL AND now()<s.trial_ends_at THEN
  RETURN jsonb_build_object('ok',true,'invoice_id',NULL,'reason','trial'); END IF;
 IF s.is_free_override AND coalesce(s.free_cycles_remaining,0)>0 THEN
  RETURN jsonb_build_object('ok',true,'invoice_id',NULL,'reason','free'); END IF;
 v_paid_until:=coalesce(s.paid_until,s.last_paid_at+cycle_interval(s.billing_period));
 IF v_paid_until IS NULL OR now()<v_paid_until THEN
  RETURN jsonb_build_object('ok',true,'invoice_id',NULL,'reason','not_overdue'); END IF;
 -- Ja existe fatura aberta (veio do Asaas ou de sync anterior): ela e a pagavel.
 SELECT * INTO inv FROM company_invoices
  WHERE company_id=_company_id AND coalesce(kind,'subscription')='subscription'
    AND status IN ('pending','overdue')
  ORDER BY due_date ASC LIMIT 1 FOR UPDATE;
 IF FOUND THEN
  IF inv.due_date<now() AND inv.status<>'overdue' THEN
   UPDATE company_invoices SET status='overdue',updated_at=now() WHERE id=inv.id RETURNING * INTO inv;
  END IF;
  RETURN jsonb_build_object('ok',true,'invoice_id',inv.id,'created',false,'status',inv.status);
 END IF;
 SELECT name INTO v_plan FROM subscription_plans WHERE id=s.plan_id;
 v_amount:=coalesce(nullif(s.original_price,0),
  (SELECT CASE s.billing_period WHEN 'annual' THEN annual_price
          WHEN 'quarterly' THEN quarterly_price ELSE monthly_price END
   FROM subscription_plans WHERE id=s.plan_id),0);
 INSERT INTO company_invoices(company_id,subscription_id,amount,status,kind,
  billing_period,due_date,cycle_start_at,cycle_end_at,description,metadata)
 VALUES(_company_id,s.id,v_amount,'overdue','subscription',s.billing_period,
  v_paid_until,v_paid_until,v_paid_until+cycle_interval(s.billing_period),
  'Assinatura '||coalesce(v_plan,'Zailom Booking')||' — '||
   CASE s.billing_period WHEN 'annual' THEN 'Anual'
        WHEN 'quarterly' THEN 'Trimestral' ELSE 'Mensal' END,
  jsonb_build_object('created_by','overdue_sync','recurring',true))
 ON CONFLICT (company_id,cycle_start_at) DO UPDATE
  SET status=CASE WHEN company_invoices.status='paid' THEN 'paid' ELSE 'overdue' END,
      amount=CASE WHEN company_invoices.amount>0 THEN company_invoices.amount ELSE EXCLUDED.amount END,
      updated_at=now()
 RETURNING * INTO inv;
 RETURN jsonb_build_object('ok',true,'invoice_id',inv.id,'created',true,'status',inv.status);
END $$;
REVOKE ALL ON FUNCTION public.ensure_overdue_subscription_invoice(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_overdue_subscription_invoice(uuid) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
