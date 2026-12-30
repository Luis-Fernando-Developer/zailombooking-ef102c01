-- 2401: fatura futura de ciclo seguinte nao entra antes da hora.
-- Diagnostico 2026-12-30 (foto do Luis): empresa suspensa com fatura
-- vencida de 05/12/2026 mostrava tambem pendentes de 05/01/2027 e
-- 05/02/2027. O Asaas gera as cobrancas da recorrencia com antecedencia
-- e sync_invoices/webhook importavam TODAS via upsert_asaas_recurring_invoice,
-- criando divida futura duplicada na tela e empurrando next_billing_date
-- para o ciclo mais distante importado.
-- Regra: so existe UMA fatura de assinatura aberta pagavel por vez.
-- A seguinte entra no vencimento dela (ou 5 dias antes, se nao houver
-- fatura aberta anterior). Cobranca futura ignorada aqui continua no
-- Asaas e e reimportada pela sincronizacao/webhook quando chegar a hora.
BEGIN;

CREATE OR REPLACE FUNCTION public.upsert_asaas_recurring_invoice(
 _asaas_payment_id text,_asaas_subscription_id text,_company_id uuid,
 _amount numeric,_due_date date,_billing_type text,_invoice_url text,
 _bank_slip_url text,_status text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; inv record; v_status text; v_due date;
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
 v_due:=coalesce(_due_date,current_date);
 -- Futura distante: nao importar ainda (nem ressuscitar a que a limpeza
 -- abaixo removeu). Pagamento confirmado sempre entra, mesmo adiantado.
 IF v_status='pending' AND v_due>current_date+5 THEN
  RETURN jsonb_build_object('ok',true,'skipped',true,'reason','future_invoice_not_due','due_date',v_due);
 END IF;
 -- Ja existe fatura aberta de ciclo anterior e esta ainda nao venceu:
 -- e o ciclo seguinte, nao uma segunda divida pagavel agora.
 IF v_status='pending' AND v_due>current_date AND EXISTS(
   SELECT 1 FROM company_invoices
   WHERE company_id=s.company_id
     AND coalesce(kind,'subscription')='subscription'
     AND status IN ('pending','overdue')
     AND due_date<v_due
     AND coalesce(asaas_payment_id,'')<>coalesce(_asaas_payment_id,'')) THEN
  RETURN jsonb_build_object('ok',true,'skipped',true,'reason','previous_cycle_still_open','due_date',v_due);
 END IF;
 SELECT * INTO inv FROM company_invoices WHERE asaas_payment_id=_asaas_payment_id FOR UPDATE;
 IF NOT FOUND THEN
  SELECT * INTO inv FROM company_invoices WHERE company_id=s.company_id
   AND coalesce(kind,'subscription')='subscription' AND status IN ('pending','overdue')
   AND asaas_payment_id IS NULL
   AND (cycle_start_at::date=v_due OR due_date=v_due)
   ORDER BY created_at ASC LIMIT 1 FOR UPDATE;
 END IF;
 IF FOUND THEN
  UPDATE company_invoices SET amount=coalesce(_amount,amount),
   due_date=v_due,billing_type=coalesce(_billing_type,billing_type),
   invoice_url=coalesce(_invoice_url,invoice_url),bank_slip_url=coalesce(_bank_slip_url,bank_slip_url),
   asaas_payment_id=coalesce(asaas_payment_id,_asaas_payment_id),
   status=CASE WHEN status='paid' THEN 'paid' ELSE v_status END,updated_at=now()
  WHERE id=inv.id RETURNING * INTO inv;
 ELSE
  INSERT INTO company_invoices(company_id,subscription_id,amount,status,kind,billing_type,
   billing_period,due_date,cycle_start_at,cycle_end_at,description,asaas_payment_id,
   invoice_url,bank_slip_url,metadata)
  VALUES(s.company_id,s.id,coalesce(_amount,s.original_price,0),v_status,'subscription',
   _billing_type,s.billing_period,v_due,
   v_due::timestamptz,
   v_due::timestamptz+cycle_interval(s.billing_period),
   'Assinatura Zailom Booking',_asaas_payment_id,_invoice_url,_bank_slip_url,
   jsonb_build_object('asaas_subscription_id',_asaas_subscription_id,'recurring',true))
  RETURNING * INTO inv;
 END IF;
 PERFORM apply_due_pending_plan_change(s.company_id);
 -- next_* aponta para a fatura aberta mais antiga, nunca para ciclo futuro.
 UPDATE company_subscriptions SET
   next_invoice_at=coalesce(
     (SELECT min(due_date) FROM company_invoices
      WHERE company_id=s.company_id
        AND coalesce(kind,'subscription')='subscription'
        AND status IN ('pending','overdue'))::timestamptz-interval '5 days',
     v_due::timestamptz-interval '5 days'),
   next_billing_date=coalesce(
     (SELECT min(due_date) FROM company_invoices
      WHERE company_id=s.company_id
        AND coalesce(kind,'subscription')='subscription'
        AND status IN ('pending','overdue'))::timestamptz,
     v_due::timestamptz),
   updated_at=now()
 WHERE id=s.id AND coalesce(cancel_at_period_end,false)=false;
 RETURN jsonb_build_object('ok',true,'invoice_id',inv.id,'company_id',s.company_id,'status',inv.status);
END $$;
REVOKE ALL ON FUNCTION public.upsert_asaas_recurring_invoice(text,text,uuid,numeric,date,text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_asaas_recurring_invoice(text,text,uuid,numeric,date,text,text,text,text) TO service_role;

-- Limpeza do que ja foi importado adiantado: pendente de assinatura que
-- vence depois de 5 dias, ou que e ciclo seguinte com fatura anterior
-- ainda aberta. So o registro local sai; a cobranca continua no Asaas e
-- volta pela sincronizacao quando chegar o vencimento. Paga/vencida e
-- fatura de troca de plano nao sao tocadas.
DELETE FROM company_invoices i
WHERE coalesce(i.kind,'subscription')='subscription'
  AND i.status='pending'
  AND (i.due_date>current_date+5
       OR (i.due_date>current_date AND EXISTS(
             SELECT 1 FROM company_invoices o
             WHERE o.company_id=i.company_id AND o.id<>i.id
               AND coalesce(o.kind,'subscription')='subscription'
               AND o.status IN ('pending','overdue')
               AND o.due_date<i.due_date)));

-- Reaponta next_* de quem ficou com a data do ciclo futuro importado.
UPDATE company_subscriptions s SET
  next_billing_date=o.due_date::timestamptz,
  next_invoice_at=o.due_date::timestamptz-interval '5 days',
  updated_at=now()
FROM (SELECT company_id,min(due_date) AS due_date FROM company_invoices
      WHERE coalesce(kind,'subscription')='subscription'
        AND status IN ('pending','overdue')
      GROUP BY company_id) o
WHERE o.company_id=s.company_id
  AND coalesce(s.cancel_at_period_end,false)=false
  AND (s.next_billing_date IS DISTINCT FROM o.due_date::timestamptz
       OR s.next_invoice_at IS DISTINCT FROM o.due_date::timestamptz-interval '5 days');

NOTIFY pgrst,'reload schema';
COMMIT;
