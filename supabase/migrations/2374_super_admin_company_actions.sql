-- 2374 Acoes super admin reais: Ativar/Pausar/Bloquear.
-- Antes a tela so gravava companies.status; o status derivado da assinatura
-- ignorava e o relogio sobrescrevia -> sucesso falso.
BEGIN;
CREATE OR REPLACE FUNCTION public.admin_set_company_status(
  _company_id uuid, _action text, _manual_days int DEFAULT 7)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; v_status text; v_manual_until timestamptz; v_overdue boolean;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM user_roles WHERE user_id=auth.uid() AND role::text='super_admin')
  THEN RAISE EXCEPTION 'Apenas super admin pode alterar o status da empresa.'; END IF;
  IF _action NOT IN ('activate','pause','block') THEN
    RAISE EXCEPTION 'Acao invalida.'; END IF;
  SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Empresa sem assinatura.'; END IF;
  PERFORM 1 FROM companies WHERE id=_company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Empresa nao encontrada.'; END IF;

  IF _action IN ('pause','block') THEN
    v_status:=CASE _action WHEN 'pause' THEN 'paused' ELSE 'blocked' END;
    UPDATE company_subscriptions SET billing_status=v_status,status=v_status,updated_at=now()
     WHERE id=s.id;
    UPDATE companies SET status=v_status,manual_active=false,manual_until=NULL WHERE id=_company_id;
    RETURN jsonb_build_object('ok',true,'action',_action,'status',v_status);
  END IF;

  -- activate: tira pausa/bloqueio. Inadimplente NAO apaga fatura nem finge
  -- pagamento: vira liberacao manual explicita com prazo.
  IF _manual_days IS NULL OR _manual_days<1 OR _manual_days>90 THEN
    RAISE EXCEPTION 'Prazo de liberacao manual deve ser de 1 a 90 dias.'; END IF;
  SELECT EXISTS(SELECT 1 FROM company_invoices WHERE company_id=_company_id
    AND coalesce(kind,'subscription')='subscription'
    AND status IN ('pending','overdue') AND due_date<now()::date) INTO v_overdue;
  IF s.paid_until IS NULL OR s.paid_until<=now() OR v_overdue THEN
    v_manual_until:=now()+make_interval(days=>_manual_days);
    UPDATE companies SET manual_active=true,manual_until=v_manual_until WHERE id=_company_id;
  ELSE
    UPDATE companies SET manual_active=false,manual_until=NULL WHERE id=_company_id;
  END IF;
  UPDATE company_subscriptions SET billing_status='active',status='active',updated_at=now()
   WHERE id=s.id AND billing_status IN ('paused','blocked');
  v_status:=public.enforce_subscription_status(_company_id);
  UPDATE companies SET status='active' WHERE id=_company_id;
  IF v_status<>'active' THEN
    RAISE EXCEPTION 'Nao foi possivel ativar (status resultante: %).',v_status; END IF;
  RETURN jsonb_build_object('ok',true,'action',_action,'status',v_status,
    'manual_until',v_manual_until,'overdue_invoice_kept',coalesce(v_overdue,false));
END $$;
REVOKE ALL ON FUNCTION public.admin_set_company_status(uuid,text,int) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.admin_set_company_status(uuid,text,int) TO authenticated,service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
