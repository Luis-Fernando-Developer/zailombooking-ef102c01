-- 2370 Corrige a 2369: ensure_overdue_subscription_invoice fazia
-- INSERT ... ON CONFLICT (company_id,cycle_start_at), mas nao existe
-- indice unico nessas colunas (o unico e uq_company_invoices_asaas_payment).
-- O Postgres recusa em runtime (42P10: no unique/exclusion constraint
-- matching the ON CONFLICT specification), a fatura vencida nunca era
-- criada e a tela engolia o erro. Agora: idempotencia por leitura sob o
-- lock da assinatura (mesmo lock do upsert_asaas_recurring_invoice),
-- sem depender de indice; indice unico parcial criado se nao houver
-- duplicado; backfill das assinaturas ja suspensas/vencidas.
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
  IF inv.due_date<now()::date AND inv.status<>'overdue' THEN
   UPDATE company_invoices SET status='overdue',updated_at=now() WHERE id=inv.id RETURNING * INTO inv;
  END IF;
  RETURN jsonb_build_object('ok',true,'invoice_id',inv.id,'created',false,'status',inv.status);
 END IF;
 SELECT name INTO v_plan FROM subscription_plans WHERE id=s.plan_id;
 v_amount:=coalesce(nullif(s.original_price,0),
  (SELECT CASE s.billing_period WHEN 'annual' THEN annual_price
          WHEN 'quarterly' THEN quarterly_price ELSE monthly_price END
   FROM subscription_plans WHERE id=s.plan_id),0);
 -- Fatura do mesmo ciclo ja existe fechada: paga nao reabre nem gera
 -- cobranca; cancelada/estornada/falha reabre como vencida.
 SELECT * INTO inv FROM company_invoices
  WHERE company_id=_company_id AND coalesce(kind,'subscription')='subscription'
    AND cycle_start_at=v_paid_until
  ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
 IF FOUND THEN
  IF inv.status='paid' THEN
   RETURN jsonb_build_object('ok',true,'invoice_id',NULL,'reason','cycle_paid','status','paid');
  END IF;
  UPDATE company_invoices
   SET status='overdue',
       amount=CASE WHEN amount>0 THEN amount ELSE v_amount END,
       due_date=v_paid_until::date,updated_at=now()
   WHERE id=inv.id RETURNING * INTO inv;
  RETURN jsonb_build_object('ok',true,'invoice_id',inv.id,'created',false,'status',inv.status);
 END IF;
 INSERT INTO company_invoices(company_id,subscription_id,amount,status,kind,
  billing_period,due_date,cycle_start_at,cycle_end_at,description,metadata)
 VALUES(_company_id,s.id,v_amount,'overdue','subscription',s.billing_period,
  v_paid_until::date,v_paid_until,v_paid_until+cycle_interval(s.billing_period),
  'Assinatura '||coalesce(v_plan,'Zailom Booking')||' — '||
   CASE s.billing_period WHEN 'annual' THEN 'Anual'
        WHEN 'quarterly' THEN 'Trimestral' ELSE 'Mensal' END,
  jsonb_build_object('created_by','overdue_sync','recurring',true))
 RETURNING * INTO inv;
 RETURN jsonb_build_object('ok',true,'invoice_id',inv.id,'created',true,'status',inv.status);
END $$;
REVOKE ALL ON FUNCTION public.ensure_overdue_subscription_invoice(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_overdue_subscription_invoice(uuid) TO service_role;

-- Trava extra contra duplicado do mesmo ciclo, se os dados permitirem.
DO $$ BEGIN
 CREATE UNIQUE INDEX IF NOT EXISTS uq_company_invoices_company_cycle
  ON public.company_invoices(company_id,cycle_start_at)
  WHERE cycle_start_at IS NOT NULL AND coalesce(kind,'subscription')='subscription';
EXCEPTION WHEN unique_violation THEN
 RAISE NOTICE 'uq_company_invoices_company_cycle nao criado: duplicados existentes';
END $$;

-- Backfill: quem ja esta suspenso/vencido ganha a fatura agora, sem
-- depender de abrir a tela de billing. Erro numa empresa nao derruba
-- a migration nem as outras.
DO $$ DECLARE r record; BEGIN
 FOR r IN SELECT company_id FROM company_subscriptions
  WHERE billing_status IN ('suspended','past_due') OR status='suspended' LOOP
  BEGIN
   PERFORM public.ensure_overdue_subscription_invoice(r.company_id);
  EXCEPTION WHEN OTHERS THEN
   RAISE NOTICE 'ensure_overdue falhou p/ %: %', r.company_id, SQLERRM;
  END;
 END LOOP;
END $$;
NOTIFY pgrst,'reload schema';
COMMIT;
