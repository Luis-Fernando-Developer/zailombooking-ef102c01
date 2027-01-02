-- 2412: troca de plano/ciclo + cota mensal no aniversario + alerta 80/100%.
-- Regras (Luis): precos mantidos. Upgrade no mesmo ciclo e proporcional
-- (fatura plan_change paga, datas intactas). Ciclo maior cobra o preco
-- cheio do novo ciclo menos o credito dos dias nao usados (calculo da
-- fatura fora daqui) e o ciclo novo comeca no pagamento. Downgrade vale
-- na renovacao (pending_plan_change, sem fatura imediata).
-- Dois relogios: (1) pagamento do ciclo contratado (paid_until/
-- next_billing_date/next_invoice_at = vencimento - 5 dias, fatura ja
-- gerada pelo relogio da 2372); (2) cota de recursos renova MENSAL no
-- aniversario de cycle_start_at (next_renewal_at = inicio + 1 mes),
-- nao mais a cada 30 dias nem no mes calendario. Uso de WhatsApp e
-- e-mail passa a ser gravado na chave do ciclo (data de inicio), com
-- backfill do mes calendario corrente sem resetar cota ja consumida.
-- Alerta no sininho (company_notifications) em 80% e 100% da cota.
-- Idempotente e tolerante a vivo divergente: colunas com IF NOT EXISTS,
-- helpers opcionais via to_regprocedure/to_regclass.
BEGIN;

-- Colunas das quais esta migration depende (padrao 2358/2372).
ALTER TABLE public.companies
 ADD COLUMN IF NOT EXISTS plan_id uuid,
 ADD COLUMN IF NOT EXISTS billing_period text,
 ADD COLUMN IF NOT EXISTS status text,
 ADD COLUMN IF NOT EXISTS force_early_renewal_once boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS manual_resource_release_until timestamptz,
 ADD COLUMN IF NOT EXISTS extra_whatsapp_instances integer NOT NULL DEFAULT 0;
ALTER TABLE public.company_subscriptions
 ADD COLUMN IF NOT EXISTS billing_period text NOT NULL DEFAULT 'monthly',
 ADD COLUMN IF NOT EXISTS original_price numeric,
 ADD COLUMN IF NOT EXISTS pending_plan_change jsonb,
 ADD COLUMN IF NOT EXISTS paid_until timestamptz,
 ADD COLUMN IF NOT EXISTS cycle_start_at timestamptz,
 ADD COLUMN IF NOT EXISTS next_renewal_at timestamptz,
 ADD COLUMN IF NOT EXISTS next_invoice_at timestamptz,
 ADD COLUMN IF NOT EXISTS next_billing_date timestamptz,
 ADD COLUMN IF NOT EXISTS grace_until timestamptz,
 ADD COLUMN IF NOT EXISTS last_paid_at timestamptz,
 ADD COLUMN IF NOT EXISTS billing_status text NOT NULL DEFAULT 'active',
 ADD COLUMN IF NOT EXISTS is_free_override boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS free_cycles_remaining integer NOT NULL DEFAULT 0,
 ADD COLUMN IF NOT EXISTS trial_ends_at timestamptz,
 ADD COLUMN IF NOT EXISTS trial_converted_at timestamptz,
 ADD COLUMN IF NOT EXISTS cancel_at_period_end boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;
ALTER TABLE public.company_invoices
 ADD COLUMN IF NOT EXISTS kind text,
 ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
 ADD COLUMN IF NOT EXISTS paid_at timestamptz,
 ADD COLUMN IF NOT EXISTS updated_at timestamptz;
ALTER TABLE public.company_notifications
 ADD COLUMN IF NOT EXISTS target_user_id uuid,
 ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
 ADD COLUMN IF NOT EXISTS link text,
 ADD COLUMN IF NOT EXISTS message text;
ALTER TABLE public.plan_limits
 ADD COLUMN IF NOT EXISTS grace_days integer NOT NULL DEFAULT 1,
 ADD COLUMN IF NOT EXISTS email_transactional_month integer NOT NULL DEFAULT 500,
 ADD COLUMN IF NOT EXISTS email_marketing_month integer NOT NULL DEFAULT 100,
 ADD COLUMN IF NOT EXISTS email_overage_cents_per_email integer NOT NULL DEFAULT 3;

-- Bases conferidas no repo (2358/2361), recriadas identicas p/ nao
-- depender de ordem de aplicacao no vivo.
CREATE OR REPLACE FUNCTION public.cycle_interval(_period text)
RETURNS interval LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE lower(coalesce(_period,'monthly'))
  WHEN 'annual' THEN interval '365 days'
  WHEN 'quarterly' THEN interval '90 days'
  ELSE interval '30 days' END
$$;

CREATE OR REPLACE FUNCTION public.plan_grace_days(_company_id uuid)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT coalesce((SELECT pl.grace_days FROM company_subscriptions cs
   LEFT JOIN plan_limits pl ON pl.plan_id=cs.plan_id
   WHERE cs.company_id=_company_id LIMIT 1),1)
$$;

-- 1) Cota mensal no aniversario: +1 mes em loop a partir de
-- cycle_start_at; next_renewal_at = inicio + 1 mes. Congelamento de
-- vencido/carencia, force_early, trial/free/manual release da 2361
-- mantidos: vencido nao ganha cota nova antes de regularizar, e o uso
-- na carencia segue contando no ciclo vigente.
CREATE OR REPLACE FUNCTION public.roll_usage_cycle_if_needed(_company_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE s record; v_start timestamptz; v_force boolean; v_paid timestamptz; v_guard int:=0;
BEGIN
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT coalesce(force_early_renewal_once,false) INTO v_force FROM companies WHERE id=_company_id;
 IF coalesce(v_force,false) THEN
  UPDATE companies SET force_early_renewal_once=false WHERE id=_company_id;
  UPDATE company_subscriptions SET cycle_start_at=now(),
   next_renewal_at=now()+interval '1 month',updated_at=now()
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
 WHILE v_start+interval '1 month'<=now() AND v_guard<600 LOOP
  v_start:=v_start+interval '1 month'; v_guard:=v_guard+1;
 END LOOP;
 IF s.cycle_start_at IS DISTINCT FROM v_start
    OR s.next_renewal_at IS DISTINCT FROM v_start+interval '1 month' THEN
  UPDATE company_subscriptions SET cycle_start_at=v_start,
   next_renewal_at=v_start+interval '1 month',updated_at=now()
  WHERE company_id=_company_id;
 END IF;
END $$;

-- 2) Chave do ciclo de cota: data de inicio do ciclo vigente. So le
-- (quem rola e roll_usage_cycle_if_needed via enforce_subscription_
-- status, chamado antes nos caminhos de consumo); fallback mes atual.
CREATE OR REPLACE FUNCTION public.usage_cycle_key(_company_id uuid)
RETURNS date LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT coalesce(
  (SELECT cs.cycle_start_at::date FROM company_subscriptions cs
    WHERE cs.company_id=_company_id LIMIT 1),
  date_trunc('month',now())::date)
$$;

-- 3) Backfill sem resetar cota: rola cada empresa (respeitando o
-- congelamento de vencido) e copia o uso do mes calendario corrente
-- para a chave do ciclo atual com GREATEST, so quando a chave difere
-- do mes corrente. Reexecutar nao duplica nem zera.
DO $backfill$
DECLARE r record;
BEGIN
 FOR r IN SELECT company_id FROM company_subscriptions ORDER BY company_id LOOP
  BEGIN
   PERFORM roll_usage_cycle_if_needed(r.company_id);
  EXCEPTION WHEN OTHERS THEN
   RAISE NOTICE '2412 roll %: %',r.company_id,SQLERRM;
  END;
 END LOOP;

 IF to_regclass('public.whatsapp_message_usage') IS NOT NULL THEN
  INSERT INTO whatsapp_message_usage(company_id,year_month,sent_count,updated_at)
  SELECT u.company_id,to_char(usage_cycle_key(u.company_id),'YYYY-MM-DD'),
         u.sent_count,now()
  FROM whatsapp_message_usage u
  JOIN company_subscriptions cs ON cs.company_id=u.company_id
  WHERE u.year_month=to_char(now() AT TIME ZONE 'UTC','YYYY-MM')
    AND usage_cycle_key(u.company_id)<>date_trunc('month',now())::date
  ON CONFLICT(company_id,year_month) DO UPDATE
   SET sent_count=greatest(whatsapp_message_usage.sent_count,EXCLUDED.sent_count),
       updated_at=now();
 END IF;

 IF to_regclass('public.email_usage_monthly') IS NOT NULL THEN
  INSERT INTO email_usage_monthly(company_id,month,kind,sent,overage)
  SELECT u.company_id,usage_cycle_key(u.company_id),u.kind,u.sent,u.overage
  FROM email_usage_monthly u
  JOIN company_subscriptions cs ON cs.company_id=u.company_id
  WHERE u.month=date_trunc('month',now())::date
    AND usage_cycle_key(u.company_id)<>date_trunc('month',now())::date
  ON CONFLICT(company_id,month,kind) DO UPDATE
   SET sent=greatest(email_usage_monthly.sent,EXCLUDED.sent),
       overage=greatest(email_usage_monthly.overage,EXCLUDED.overage);
 END IF;
 -- email_overage_charges nao e copiado: cobranca do mes calendario
 -- fica registrada onde nasceu; excedente novo grava na chave do ciclo.
END $backfill$;

-- check_plan_limit: base 2382; chatbot_messages le a chave do ciclo.
CREATE OR REPLACE FUNCTION public.check_plan_limit(_company_id uuid,_resource text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE lim record; v_current bigint:=0; v_limit integer; v_status text; v_cycle timestamptz; s record;
BEGIN
 v_status:=enforce_subscription_status(_company_id);
 SELECT * INTO lim FROM plan_limit_for_company(_company_id);
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id;
 v_cycle:=coalesce(s.cycle_start_at,date_trunc('month',now()));
 CASE
  WHEN _resource IN ('employees','professionals','staff','users') THEN v_limit:=lim.max_employees;
   SELECT count(*) INTO v_current FROM employees WHERE company_id=_company_id AND coalesce(is_active,true);
  WHEN _resource IN ('services','combos') THEN v_limit:=lim.max_services;
   SELECT (SELECT count(*) FROM services WHERE company_id=_company_id AND coalesce(is_active,true))
        + (SELECT count(*) FROM service_combos WHERE company_id=_company_id AND coalesce(is_active,true)) INTO v_current;
  WHEN _resource IN ('bookings_month','bookings','appointments','appointments_month') THEN v_limit:=lim.max_bookings_month;
   SELECT count(*) INTO v_current FROM bookings WHERE company_id=_company_id
    AND created_at>=v_cycle
    AND booking_status::text NOT IN ('cancelled','canceled','rejected');
  WHEN _resource IN ('chatbots','bots','chatbot','bot') THEN v_limit:=lim.max_chatbots;
   SELECT count(*) INTO v_current FROM chatbot_integration WHERE company_id=_company_id
    AND coalesce(is_active,true) AND nullif(flow_default_bot_id,'') IS NOT NULL;
  WHEN _resource IN ('chatbot_messages','messages','messages_month','whatsapp_messages') THEN v_limit:=lim.max_chatbot_messages;
   SELECT coalesce(sent_count,0) INTO v_current FROM whatsapp_message_usage
    WHERE company_id=_company_id
      AND year_month=to_char(usage_cycle_key(_company_id),'YYYY-MM-DD');
   v_current:=coalesce(v_current,0);
  WHEN _resource IN ('whatsapp_instances','whatsapp','instances','connections') THEN
   v_limit:=CASE WHEN lim.max_whatsapp_instances IS NULL OR lim.max_whatsapp_instances<0 THEN lim.max_whatsapp_instances
    ELSE lim.max_whatsapp_instances+coalesce((SELECT extra_whatsapp_instances FROM companies WHERE id=_company_id),0) END;
   SELECT count(*) INTO v_current FROM whatsapp_instances WHERE company_id=_company_id;
  WHEN _resource IN ('integrations','integration') THEN v_limit:=lim.max_integrations;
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
  'usage_cycle_key',usage_cycle_key(_company_id),
  'allowed',v_status IN ('active','past_due') AND (v_limit IS NULL OR v_limit<0 OR v_current<v_limit),
  'reason',CASE WHEN v_status NOT IN ('active','past_due') THEN 'subscription_suspended'
                WHEN v_limit IS NOT NULL AND v_limit>=0 AND v_current>=v_limit THEN 'plan_limit_reached'
                ELSE NULL END,
  'subscription_status',v_status);
END $$;

CREATE OR REPLACE FUNCTION public.check_plan_limit_v2(_company_id uuid,_resource text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=public AS $$
 SELECT public.check_plan_limit(_company_id,_resource)
$$;

-- whatsapp_get_plan_limits: base 2382; mensagens na chave do ciclo.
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
  WHERE company_id=p_company
    AND year_month=to_char(usage_cycle_key(p_company),'YYYY-MM-DD');
 RETURN jsonb_build_object('plan_name',lim.plan_name,'subscription_status',v_status,
  'base_max_connections',lim.max_whatsapp_instances,'max_connections',v_max_conn,
  'max_whatsapp_instances',lim.max_whatsapp_instances,
  'max_chatbots',lim.max_chatbots,'max_bots',lim.max_chatbots,
  'max_messages_month',CASE WHEN lim.max_chatbot_messages<0 THEN NULL ELSE lim.max_chatbot_messages END,
  'max_chatbot_messages',lim.max_chatbot_messages,
  'current_connections',v_conn,'current_messages_month',coalesce(v_msg,0),
  'usage_cycle_key',usage_cycle_key(p_company),
  'connections_allowed',v_status IN ('active','past_due') AND (v_max_conn IS NULL OR v_conn<v_max_conn),
  'messages_allowed',v_status IN ('active','past_due') AND
   (lim.max_chatbot_messages IS NULL OR lim.max_chatbot_messages<0 OR coalesce(v_msg,0)<lim.max_chatbot_messages));
END $$;

-- Reserva atomica antes do envio, na chave do ciclo; liberar se o
-- provedor recusar (sem rolar: devolve na chave vigente da reserva).
CREATE OR REPLACE FUNCTION public.whatsapp_reserve_message(p_company uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE lim record; v_key text; v_count integer;
BEGIN
 IF enforce_subscription_status(p_company) NOT IN ('active','past_due') THEN RETURN false; END IF;
 v_key:=to_char(usage_cycle_key(p_company),'YYYY-MM-DD');
 SELECT * INTO lim FROM plan_limit_for_company(p_company);
 INSERT INTO whatsapp_message_usage(company_id,year_month,sent_count,updated_at)
 VALUES(p_company,v_key,0,now()) ON CONFLICT(company_id,year_month) DO NOTHING;
 UPDATE whatsapp_message_usage SET sent_count=sent_count+1,updated_at=now()
 WHERE company_id=p_company AND year_month=v_key
  AND (lim.max_chatbot_messages IS NULL OR lim.max_chatbot_messages<0 OR sent_count<lim.max_chatbot_messages)
 RETURNING sent_count INTO v_count;
 RETURN v_count IS NOT NULL;
END $$;

-- Overload usado pelas edge functions com p_kind (chatbot/broadcast):
-- mesma cota, delega para a reserva canonica.
-- No vivo esta sobrecarga retornava jsonb; CREATE OR REPLACE nao troca
-- tipo de retorno (42P13), entao derruba antes de recriar como boolean.
DROP FUNCTION IF EXISTS public.whatsapp_reserve_message(uuid,text);
CREATE OR REPLACE FUNCTION public.whatsapp_reserve_message(p_company uuid,p_kind text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=public AS $$
 SELECT public.whatsapp_reserve_message(p_company)
$$;

CREATE OR REPLACE FUNCTION public.whatsapp_release_message(p_company uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=public AS $$
 UPDATE whatsapp_message_usage SET sent_count=greatest(0,sent_count-1),updated_at=now()
 WHERE company_id=p_company
   AND year_month=to_char(usage_cycle_key(p_company),'YYYY-MM-DD')
$$;

-- Compatibilidade: bump antigo nao pode furar reserva/limite.
CREATE OR REPLACE FUNCTION public.whatsapp_bump_usage(p_company uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN PERFORM whatsapp_reserve_message(p_company); END $$;

-- reserve_email_send: base 2403; uso e excedente na chave do ciclo.
CREATE OR REPLACE FUNCTION public.reserve_email_send(p_company uuid,p_kind text,p_own_provider boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_limit int; v_sent int; v_month date;
 v_over boolean; v_credits int; v_price int;
BEGIN
 IF public.enforce_subscription_status(p_company) NOT IN ('active','past_due') THEN
  RETURN jsonb_build_object('allowed',false,'reason','subscription_suspended');
 END IF;
 IF p_own_provider THEN RETURN jsonb_build_object('allowed',true,'own_provider',true); END IF;
 v_month:=usage_cycle_key(p_company);
 SELECT CASE WHEN p_kind='marketing' THEN pl.email_marketing_month ELSE pl.email_transactional_month END,
        pl.email_overage_cents_per_email INTO v_limit,v_price
 FROM public.company_subscriptions cs JOIN public.plan_limits pl ON pl.plan_id=cs.plan_id
 WHERE cs.company_id=p_company LIMIT 1;
 IF v_limit IS NULL THEN v_limit:=CASE WHEN p_kind='marketing' THEN 100 ELSE 500 END; v_price:=3; END IF;
 INSERT INTO public.email_usage_monthly(company_id,month,kind) VALUES(p_company,v_month,p_kind)
  ON CONFLICT(company_id,month,kind) DO NOTHING;
 SELECT sent INTO v_sent FROM public.email_usage_monthly
  WHERE company_id=p_company AND month=v_month AND kind=p_kind FOR UPDATE;
 SELECT coalesce(overage_authorized,false),coalesce(email_credits,0) INTO v_over,v_credits
  FROM public.company_email_settings WHERE company_id=p_company;
 v_over:=coalesce(v_over,false); v_credits:=coalesce(v_credits,0);
 IF v_sent < v_limit THEN
  UPDATE public.email_usage_monthly SET sent=sent+1 WHERE company_id=p_company AND month=v_month AND kind=p_kind;
  RETURN jsonb_build_object('allowed',true,'used',v_sent+1,'limit',v_limit,'alert80',(v_sent+1)>=v_limit*0.8);
 END IF;
 IF v_credits>0 THEN
  UPDATE public.company_email_settings SET email_credits=email_credits-1 WHERE company_id=p_company;
  UPDATE public.email_usage_monthly SET sent=sent+1 WHERE company_id=p_company AND month=v_month AND kind=p_kind;
  RETURN jsonb_build_object('allowed',true,'used',v_sent+1,'limit',v_limit,'credit',true,'alert80',true);
 END IF;
 IF v_over THEN
  UPDATE public.email_usage_monthly SET sent=sent+1,overage=overage+1 WHERE company_id=p_company AND month=v_month AND kind=p_kind;
  INSERT INTO public.email_overage_charges(company_id,month,emails,amount_cents) VALUES(p_company,v_month,1,v_price)
   ON CONFLICT(company_id,month) DO UPDATE SET emails=email_overage_charges.emails+1,
    amount_cents=email_overage_charges.amount_cents+excluded.amount_cents;
  -- reserva na carteira da empresa (obrigacao nao sacavel)
  INSERT INTO public.wallet_reserves(wallet_id,company_id,kind,amount,note,active)
   SELECT w.id,p_company,'other',(v_price::numeric/100),'Excedente de e-mail '||to_char(v_month,'MM/YYYY'),true
   FROM public.wallets w WHERE w.company_id=p_company AND w.owner_type='company' LIMIT 1;
  RETURN jsonb_build_object('allowed',true,'used',v_sent+1,'limit',v_limit,'overage_cents',v_price,'alert80',true);
 END IF;
 RETURN jsonb_build_object('allowed',false,'used',v_sent,'limit',v_limit,'reason','quota_exceeded');
END $$;

-- 4) Troca paga (base 2077). metadata: new_plan_id, billing_period,
-- new_price, change_kind ('same_cycle_upgrade'|'cycle_upgrade'),
-- previous_*. Idempotente: claim em metadata.plan_change_applied_at
-- (so depois de validar; fatura invalida nao queima o claim).
-- Sem change_kind (fatura antiga) mantem o comportamento da 2077:
-- so plano/preco, datas intactas.
CREATE OR REPLACE FUNCTION public.apply_paid_plan_change(_invoice_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE
 inv record; s record;
 v_plan_id uuid; v_period text; v_price numeric; v_kind text;
 v_paid_at timestamptz; v_paid_until timestamptz; v_claimed uuid;
BEGIN
 SELECT * INTO inv FROM company_invoices WHERE id=_invoice_id FOR UPDATE;
 IF NOT FOUND THEN
  RETURN jsonb_build_object('ok',false,'reason','invoice_not_found');
 END IF;
 IF coalesce(inv.kind,'subscription')<>'plan_change' THEN
  RETURN jsonb_build_object('ok',true,'applied',false,'reason','not_a_plan_change');
 END IF;
 IF inv.metadata->>'plan_change_applied_at' IS NOT NULL THEN
  RETURN jsonb_build_object('ok',true,'applied',false,'reason','already_applied',
   'plan_change_applied_at',inv.metadata->>'plan_change_applied_at');
 END IF;
 v_plan_id:=nullif(inv.metadata->>'new_plan_id','')::uuid;
 v_period:=coalesce(nullif(inv.metadata->>'billing_period',''),'monthly');
 v_price:=coalesce(nullif(inv.metadata->>'new_price','')::numeric,0);
 v_kind:=coalesce(nullif(inv.metadata->>'change_kind',''),'same_cycle_upgrade');
 IF v_kind='plan_upgrade' THEN v_kind:='same_cycle_upgrade'; END IF;
 IF v_plan_id IS NULL THEN
  RETURN jsonb_build_object('ok',false,'reason','missing_new_plan_id');
 END IF;
 IF v_kind NOT IN ('same_cycle_upgrade','cycle_upgrade') THEN
  RETURN jsonb_build_object('ok',false,'reason','unknown_change_kind','change_kind',v_kind);
 END IF;
 IF to_regclass('public.subscription_plans') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM subscription_plans WHERE id=v_plan_id) THEN
  RETURN jsonb_build_object('ok',false,'reason','plan_not_found','plan_id',v_plan_id);
 END IF;
 SELECT * INTO s FROM company_subscriptions WHERE company_id=inv.company_id FOR UPDATE;
 IF NOT FOUND THEN
  RETURN jsonb_build_object('ok',false,'reason','subscription_not_found');
 END IF;

 -- Claim atomico: so um chamador aplica, mesmo com webhook repetido.
 UPDATE company_invoices
  SET metadata=coalesce(metadata,'{}'::jsonb)
        ||jsonb_build_object('plan_change_applied_at',now(),'change_kind',v_kind),
      updated_at=now()
  WHERE id=inv.id AND metadata->>'plan_change_applied_at' IS NULL
  RETURNING id INTO v_claimed;
 IF v_claimed IS NULL THEN
  RETURN jsonb_build_object('ok',true,'applied',false,'reason','already_applied');
 END IF;

 IF v_kind='cycle_upgrade' THEN
  -- Ciclo novo comeca no pagamento; cota mensal recomeca junto
  -- (cycle_start_at=paid_at, aniversario mensal a partir dai).
  v_paid_at:=coalesce(inv.paid_at,now());
  v_paid_until:=v_paid_at+CASE v_period WHEN 'annual' THEN interval '1 year' WHEN 'quarterly' THEN interval '3 months' ELSE interval '1 month' END;
  UPDATE company_subscriptions SET
   plan_id=v_plan_id,billing_period=v_period,
   original_price=CASE WHEN v_price>0 THEN v_price ELSE original_price END,
   pending_plan_change=NULL,
   paid_until=v_paid_until,next_billing_date=v_paid_until,
   next_invoice_at=v_paid_until-interval '5 days',
   grace_until=v_paid_until+make_interval(days=>plan_grace_days(inv.company_id)),
   last_paid_at=v_paid_at,
   cycle_start_at=v_paid_at,next_renewal_at=v_paid_at+interval '1 month',
   billing_status='active',status='active',
   trial_converted_at=coalesce(trial_converted_at,v_paid_at),
   cancel_at_period_end=false,cancelled_at=NULL,
   updated_at=now()
  WHERE company_id=inv.company_id;
  -- Fatura de assinatura pendente do ciclo antigo nao cobra mais;
  -- vencida (overdue) nao e cancelada aqui.
  UPDATE company_invoices SET status='cancelled',updated_at=now()
  WHERE company_id=inv.company_id AND id<>inv.id
    AND coalesce(kind,'subscription')='subscription' AND status='pending';
  UPDATE companies SET plan_id=v_plan_id,billing_period=v_period,status='active'
  WHERE id=inv.company_id;
 ELSE
  -- Mesmo ciclo: so plano/preco; vencimento e cota intactos.
  UPDATE company_subscriptions SET
   plan_id=v_plan_id,billing_period=v_period,
   original_price=CASE WHEN v_price>0 THEN v_price ELSE original_price END,
   pending_plan_change=NULL,updated_at=now()
  WHERE company_id=inv.company_id;
  UPDATE companies SET plan_id=v_plan_id,billing_period=v_period
  WHERE id=inv.company_id;
 END IF;

 RETURN jsonb_build_object('ok',true,'applied',true,'change_kind',v_kind,
  'plan_id',v_plan_id,'billing_period',v_period,
  'previous_plan_id',coalesce(inv.metadata->>'previous_plan_id',s.plan_id::text),
  'previous_billing_period',coalesce(inv.metadata->>'previous_billing_period',s.billing_period),
  'paid_until',v_paid_until);
END $$;

-- 5) Uso da cota por recurso (tela de assinatura + alerta).
-- Mensais (renovam no aniversario): bookings_month, chatbot_messages,
-- email_*. Estoque (sem renovacao): os demais.
CREATE OR REPLACE FUNCTION public.plan_quota_usage(_company_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE
 v_items jsonb:='[]'::jsonb; v_check jsonb; v_res record; s record;
 v_key date; v_provider text; v_email record; v_current bigint; v_limit integer;
 v_member boolean:=false;
BEGIN
 -- Usuario logado so ve a cota da propria empresa; service/cron livre.
 IF auth.uid() IS NOT NULL THEN
  SELECT EXISTS (SELECT 1 FROM employees e WHERE e.company_id=_company_id
                 AND e.user_id=auth.uid() AND coalesce(e.is_active,true))
    INTO v_member;
  IF NOT v_member AND to_regprocedure('public.user_belongs_to_company(uuid,uuid)') IS NOT NULL THEN
   EXECUTE 'SELECT public.user_belongs_to_company($1,$2)' INTO v_member
    USING auth.uid(),_company_id;
  END IF;
  IF NOT coalesce(v_member,false) THEN RETURN '[]'::jsonb; END IF;
 END IF;

 PERFORM enforce_subscription_status(_company_id); -- rola a cota se venceu o aniversario
 SELECT * INTO s FROM company_subscriptions WHERE company_id=_company_id;
 v_key:=usage_cycle_key(_company_id);

 FOR v_res IN SELECT * FROM (VALUES
   ('employees','Funcionários',false),
   ('services','Serviços',false),
   ('bookings_month','Agendamentos do mês',true),
   ('chatbots','Chatbots',false),
   ('whatsapp_instances','Instâncias de WhatsApp',false),
   ('integrations','Integrações',false),
   ('chatbot_messages','Mensagens do chatbot',true)
  ) AS t(resource,label,monthly) LOOP
  v_check:=check_plan_limit(_company_id,v_res.resource);
  v_current:=coalesce((v_check->>'current')::bigint,0);
  v_limit:=(v_check->>'limit')::integer;
  v_items:=v_items||jsonb_build_object(
   'resource',v_res.resource,'label',v_res.label,'monthly',v_res.monthly,
   'current',v_current,'limit',v_limit,
   'unlimited',coalesce((v_check->>'unlimited')::boolean,false),
   'percent',CASE WHEN coalesce((v_check->>'unlimited')::boolean,false)
                    OR v_limit IS NULL THEN NULL
                  WHEN v_limit>0 THEN round(v_current*100.0/v_limit,1)
                  WHEN v_current>0 THEN 100 ELSE 0 END,
   'period_key',CASE WHEN v_res.monthly THEN v_key::text
                     ELSE to_char(now(),'YYYY-MM') END,
   'next_renewal_at',CASE WHEN v_res.monthly THEN s.next_renewal_at END);
 END LOOP;

 -- E-mail: so conta na cota com provedor da plataforma (sem settings
 -- = platform, padrao da 2357); provedor proprio fica fora.
 BEGIN
  SELECT provider_mode INTO v_provider FROM company_email_settings
   WHERE company_id=_company_id;
  IF coalesce(v_provider,'platform')='platform' THEN
   FOR v_email IN SELECT * FROM (VALUES
      ('email_transactional','E-mail transacional','transactional'),
      ('email_marketing','E-mail marketing','marketing')
     ) AS t(resource,label,kind) LOOP
    SELECT CASE WHEN v_email.kind='marketing' THEN pl.email_marketing_month
                ELSE pl.email_transactional_month END INTO v_limit
    FROM company_subscriptions cs JOIN plan_limits pl ON pl.plan_id=cs.plan_id
    WHERE cs.company_id=_company_id LIMIT 1;
    IF v_limit IS NULL THEN
     v_limit:=CASE WHEN v_email.kind='marketing' THEN 100 ELSE 500 END;
    END IF;
    SELECT coalesce(sent,0) INTO v_current FROM email_usage_monthly
     WHERE company_id=_company_id AND month=v_key AND kind=v_email.kind;
    v_current:=coalesce(v_current,0);
    v_items:=v_items||jsonb_build_object(
     'resource',v_email.resource,'label',v_email.label,'monthly',true,
     'current',v_current,'limit',v_limit,'unlimited',false,
     'percent',CASE WHEN v_limit>0 THEN round(v_current*100.0/v_limit,1)
                    WHEN v_current>0 THEN 100 ELSE 0 END,
     'period_key',v_key::text,'next_renewal_at',s.next_renewal_at);
   END LOOP;
  END IF;
 EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE '2412 plan_quota_usage email %: %',_company_id,SQLERRM;
 END;

 RETURN v_items;
END $$;

-- 6) Alerta 80/100% no sininho, 1x por recurso/threshold/periodo/
-- destinatario. Destinatarios: owner (employees role=owner) e quem
-- tem subscription.manage (employee_permissions x permissions, 2354);
-- sem nenhum destinatario, 1 linha com target_user_id NULL (sino da
-- empresa). Estoque usa period_key YYYY-MM (realerta no mes seguinte
-- se continuar >=80%); mensal usa a chave do ciclo.
DO $index$
BEGIN
 EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS uq_company_notifications_plan_quota
  ON public.company_notifications(company_id,type,(metadata->>''resource''),
   (metadata->>''period_key''),
   coalesce(target_user_id,''00000000-0000-0000-0000-000000000000''::uuid))
  WHERE type LIKE ''plan_quota_%''';
EXCEPTION WHEN OTHERS THEN
 RAISE NOTICE '2412 indice dedupe alerta: %',SQLERRM;
END $index$;

CREATE OR REPLACE FUNCTION public.emit_plan_quota_alerts(_company_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE
 v_usage jsonb; v_item jsonb; v_recipients uuid[]; v_perm uuid[];
 v_threshold int; v_type text; v_title text; v_message text;
 v_pct text; v_inserted int:=0; v_rows int; v_member boolean:=false;
BEGIN
 -- Usuario logado so dispara alerta da propria empresa; service/cron
 -- (auth.uid() NULL) livre.
 IF auth.uid() IS NOT NULL THEN
  SELECT EXISTS (SELECT 1 FROM employees e WHERE e.company_id=_company_id
                 AND e.user_id=auth.uid() AND coalesce(e.is_active,true))
    INTO v_member;
  IF NOT v_member AND to_regprocedure('public.is_company_owner(uuid)') IS NOT NULL THEN
   EXECUTE 'SELECT public.is_company_owner($1)' INTO v_member USING _company_id;
  END IF;
  IF NOT v_member AND to_regprocedure('public.user_has_company_permission(uuid,text)') IS NOT NULL THEN
   EXECUTE 'SELECT public.user_has_company_permission($1,$2)' INTO v_member
    USING _company_id,'subscription.manage';
  END IF;
  IF NOT v_member AND to_regprocedure('public.user_belongs_to_company(uuid,uuid)') IS NOT NULL THEN
   EXECUTE 'SELECT public.user_belongs_to_company($1,$2)' INTO v_member
    USING auth.uid(),_company_id;
  END IF;
  IF NOT coalesce(v_member,false) THEN
   RETURN jsonb_build_object('ok',false,'error','forbidden');
  END IF;
 END IF;

 SELECT coalesce(array_agg(DISTINCT e.user_id),ARRAY[]::uuid[]) INTO v_recipients
 FROM employees e
 WHERE e.company_id=_company_id AND e.role::text='owner'
   AND e.user_id IS NOT NULL AND coalesce(e.is_active,true);
 IF to_regclass('public.employee_permissions') IS NOT NULL
    AND to_regclass('public.permissions') IS NOT NULL THEN
  EXECUTE 'SELECT coalesce(array_agg(DISTINCT e.user_id),ARRAY[]::uuid[])
   FROM employees e
   JOIN employee_permissions ep ON ep.employee_id=e.id
   JOIN permissions p ON p.id=ep.permission_id
   WHERE e.company_id=$1 AND e.user_id IS NOT NULL
     AND coalesce(e.is_active,true)
     AND p.code=''subscription.manage'' AND coalesce(p.is_active,true)'
  INTO v_perm USING _company_id;
  SELECT coalesce(array_agg(DISTINCT u),ARRAY[]::uuid[]) INTO v_recipients
  FROM unnest(v_recipients||coalesce(v_perm,ARRAY[]::uuid[])) AS u;
 END IF;

 v_usage:=plan_quota_usage(_company_id);
 FOR v_item IN SELECT value FROM jsonb_array_elements(v_usage) LOOP
  CONTINUE WHEN coalesce((v_item->>'unlimited')::boolean,false)
             OR v_item->>'limit' IS NULL OR v_item->>'percent' IS NULL
             OR (v_item->>'percent')::numeric<80
             OR ((v_item->>'limit')::int<=0 AND (v_item->>'current')::bigint<=0);
  v_threshold:=CASE WHEN (v_item->>'current')::bigint>=(v_item->>'limit')::int
                    THEN 100 ELSE 80 END;
  v_type:='plan_quota_'||v_threshold;
  v_pct:=CASE WHEN (v_item->>'percent')::numeric=trunc((v_item->>'percent')::numeric)
              THEN trunc((v_item->>'percent')::numeric)::int::text
              ELSE (v_item->>'percent')::numeric::text END;
  v_title:=CASE WHEN v_threshold=100
    THEN 'Limite do plano atingido: '||(v_item->>'label')
    ELSE 'Cota do plano em '||v_pct||'%: '||(v_item->>'label') END;
  v_message:='Você já usou '||(v_item->>'current')||' de '||(v_item->>'limit')
   ||' ('||v_pct||'%) da cota de '||lower(v_item->>'label')||' do seu plano.'
   ||CASE WHEN coalesce((v_item->>'monthly')::boolean,false)
           AND v_item->>'next_renewal_at' IS NOT NULL
     THEN ' A cota renova em '
       ||to_char((v_item->>'next_renewal_at')::timestamptz
                 AT TIME ZONE 'America/Sao_Paulo','DD/MM/YYYY')||'.'
     ELSE ' Faça upgrade ou libere espaço removendo itens.' END;

  INSERT INTO company_notifications(company_id,target_user_id,type,title,message,link,metadata)
  SELECT _company_id,t.user_id,v_type,v_title,v_message,'/admin/billing',
   jsonb_build_object('resource',v_item->>'resource','label',v_item->>'label',
    'threshold',v_threshold,'current',(v_item->>'current')::bigint,
    'limit',(v_item->>'limit')::int,'percent',(v_item->>'percent')::numeric,
    'period_key',v_item->>'period_key','monthly',coalesce((v_item->>'monthly')::boolean,false))
  FROM (SELECT unnest(CASE WHEN cardinality(v_recipients)>0 THEN v_recipients
                           ELSE ARRAY[NULL::uuid] END) AS user_id) t
  WHERE NOT EXISTS (SELECT 1 FROM company_notifications n
   WHERE n.company_id=_company_id AND n.type=v_type
     AND n.metadata->>'resource'=v_item->>'resource'
     AND n.metadata->>'period_key'=v_item->>'period_key'
     AND n.target_user_id IS NOT DISTINCT FROM t.user_id)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_rows=ROW_COUNT;
  v_inserted:=v_inserted+v_rows;
 END LOOP;

 RETURN jsonb_build_object('ok',true,'inserted',v_inserted,
  'recipients',cardinality(v_recipients));
END $$;

-- 7) Relogio de billing (base 2372) + alerta de cota por empresa,
-- com excecao isolada: alerta quebrado nao derruba o tick.
CREATE OR REPLACE FUNCTION public.billing_clock_tick()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE r record; v_ok int:=0; v_err int:=0; v_alerts int:=0; v_res jsonb;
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
  BEGIN
   v_res:=emit_plan_quota_alerts(r.company_id);
   v_alerts:=v_alerts+coalesce((v_res->>'inserted')::int,0);
  EXCEPTION WHEN OTHERS THEN
   RAISE NOTICE 'billing_clock alerta cota %: %',r.company_id,SQLERRM;
  END;
 END LOOP;
 RETURN jsonb_build_object('ok',true,'companies',v_ok,'errors',v_err,
  'quota_alerts',v_alerts,'at',now());
END $$;

REVOKE ALL ON FUNCTION public.whatsapp_reserve_message(uuid),
 public.whatsapp_reserve_message(uuid,text),public.whatsapp_release_message(uuid),
 public.whatsapp_bump_usage(uuid),public.reserve_email_send(uuid,text,boolean),
 public.apply_paid_plan_change(uuid),public.billing_clock_tick()
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.whatsapp_reserve_message(uuid),
 public.whatsapp_reserve_message(uuid,text),public.whatsapp_release_message(uuid),
 public.whatsapp_bump_usage(uuid),public.reserve_email_send(uuid,text,boolean),
 public.apply_paid_plan_change(uuid),public.billing_clock_tick()
 TO service_role;
GRANT EXECUTE ON FUNCTION public.usage_cycle_key(uuid),
 public.plan_quota_usage(uuid),public.emit_plan_quota_alerts(uuid),
 public.check_plan_limit(uuid,text),public.check_plan_limit_v2(uuid,text),
 public.whatsapp_get_plan_limits(uuid),public.plan_grace_days(uuid)
 TO authenticated,service_role;

NOTIFY pgrst,'reload schema';
COMMIT;
