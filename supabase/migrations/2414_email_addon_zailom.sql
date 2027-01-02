-- 2414: adicional de e-mail Zailom (opcional, qualquer plano).
-- Provedor proprio: sem taxa/sem cota. Provedor Zailom: so com
-- adicional ativo. Cota do plano deixa de existir (sem legado).
-- WhatsApp de agendamento continua obrigatorio quando configurado;
-- e-mail (confirmacao e marketing) so para cliente que optou.
BEGIN;

CREATE TABLE IF NOT EXISTS public.email_addon_tiers(
 id text PRIMARY KEY, name text NOT NULL,
 price_cents integer NOT NULL CHECK(price_cents>=0),
 transactional_month integer NOT NULL CHECK(transactional_month>=0),
 marketing_month integer NOT NULL CHECK(marketing_month>=0),
 extra_package_size integer NOT NULL DEFAULT 1000 CHECK(extra_package_size>0),
 extra_package_price_cents integer NOT NULL DEFAULT 990 CHECK(extra_package_price_cents>=0),
 is_active boolean NOT NULL DEFAULT true, sort_order integer NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
INSERT INTO public.email_addon_tiers(id,name,price_cents,transactional_month,marketing_month,sort_order) VALUES
 ('essencial','Essencial',1900,1000,500,1),
 ('profissional','Profissional',3900,5000,2500,2),
 ('volume','Volume',7900,15000,7500,3)
ON CONFLICT(id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.company_email_addons(
 company_id uuid PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
 tier_id text REFERENCES public.email_addon_tiers(id),
 status text NOT NULL DEFAULT 'inactive' CHECK(status IN ('inactive','active','cancelled')),
 current_period_start timestamptz, current_period_end timestamptz,
 cancel_at_period_end boolean NOT NULL DEFAULT false,
 pending_tier_id text REFERENCES public.email_addon_tiers(id),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.email_addon_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_email_addons ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS email_addon_tiers_read ON public.email_addon_tiers;
CREATE POLICY email_addon_tiers_read ON public.email_addon_tiers FOR SELECT USING(is_active);
DROP POLICY IF EXISTS company_email_addons_read ON public.company_email_addons;
CREATE POLICY company_email_addons_read ON public.company_email_addons FOR SELECT
 USING(EXISTS(SELECT 1 FROM public.employees e WHERE e.company_id=company_email_addons.company_id
   AND e.user_id=auth.uid() AND coalesce(e.is_active,true)));
GRANT SELECT ON public.email_addon_tiers TO anon,authenticated;
GRANT SELECT ON public.company_email_addons TO authenticated;
GRANT ALL ON public.email_addon_tiers,public.company_email_addons TO service_role;

-- Sem legado: cota incluida no plano nao vale mais.
UPDATE public.plan_limits SET email_transactional_month=0,email_marketing_month=0,
 email_package_size=1000,email_package_price_cents=990,email_overage_cents_per_email=0;
UPDATE public.subscription_plans SET features=coalesce((
 SELECT jsonb_agg(f) FROM jsonb_array_elements_text(
   CASE WHEN jsonb_typeof(features)='array' THEN features ELSE '[]'::jsonb END) f
 WHERE f NOT ILIKE '%e-mail%transacion%' AND f NOT ILIKE '%emails transacion%'
   AND f NOT ILIKE '%gerente de conta%'), '[]'::jsonb)
WHERE features IS NOT NULL;

CREATE OR REPLACE FUNCTION public.email_addon_active(_company_id uuid)
RETURNS TABLE(tier_id text,transactional_month integer,marketing_month integer,
 extra_package_size integer,extra_package_price_cents integer,period_end timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT a.tier_id,t.transactional_month,t.marketing_month,t.extra_package_size,
        t.extra_package_price_cents,a.current_period_end
 FROM company_email_addons a JOIN email_addon_tiers t ON t.id=a.tier_id
 WHERE a.company_id=_company_id AND a.status='active'
   AND a.current_period_end IS NOT NULL AND a.current_period_end>now()
$$;

-- Reserva: proprio livre; Zailom exige adicional ativo.
CREATE OR REPLACE FUNCTION public.reserve_email_send(p_company uuid,p_kind text,p_own_provider boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_limit int; v_sent int; v_month date; v_over boolean; v_credits int;
 v_addon record;
BEGIN
 IF public.enforce_subscription_status(p_company) NOT IN ('active','past_due') THEN
  RETURN jsonb_build_object('allowed',false,'reason','subscription_suspended');
 END IF;
 IF p_own_provider THEN RETURN jsonb_build_object('allowed',true,'own_provider',true); END IF;
 SELECT * INTO v_addon FROM public.email_addon_active(p_company);
 IF NOT FOUND THEN
  RETURN jsonb_build_object('allowed',false,'reason','email_addon_required',
   'message','E-mail pelo provedor Zailom exige o adicional de e-mail ativo. Configure seu provedor proprio ou contrate o adicional.');
 END IF;
 v_limit:=CASE WHEN p_kind='marketing' THEN v_addon.marketing_month ELSE v_addon.transactional_month END;
 v_month:=usage_cycle_key(p_company);
 INSERT INTO public.email_usage_monthly(company_id,month,kind) VALUES(p_company,v_month,p_kind)
  ON CONFLICT(company_id,month,kind) DO NOTHING;
 SELECT sent INTO v_sent FROM public.email_usage_monthly
  WHERE company_id=p_company AND month=v_month AND kind=p_kind FOR UPDATE;
 SELECT coalesce(overage_authorized,false),coalesce(email_credits,0) INTO v_over,v_credits
  FROM public.company_email_settings WHERE company_id=p_company;
 v_over:=coalesce(v_over,false); v_credits:=coalesce(v_credits,0);
 IF v_sent < v_limit THEN
  UPDATE public.email_usage_monthly SET sent=sent+1 WHERE company_id=p_company AND month=v_month AND kind=p_kind;
  RETURN jsonb_build_object('allowed',true,'used',v_sent+1,'limit',v_limit,'alert80',v_limit>0 AND (v_sent+1)>=v_limit*0.8);
 END IF;
 IF v_credits>0 THEN
  UPDATE public.company_email_settings SET email_credits=email_credits-1 WHERE company_id=p_company;
  UPDATE public.email_usage_monthly SET sent=sent+1 WHERE company_id=p_company AND month=v_month AND kind=p_kind;
  RETURN jsonb_build_object('allowed',true,'used',v_sent+1,'limit',v_limit,'credit',true,'alert80',true);
 END IF;
 IF v_over THEN
  -- Excedente autorizado = pacote extra (1000 por R$9,90 padrao),
  -- registrado e reservado na carteira; creditos entram e 1 e usado.
  INSERT INTO public.company_email_settings(company_id,provider_mode,email_credits)
   VALUES(p_company,'platform',v_addon.extra_package_size-1)
  ON CONFLICT(company_id) DO UPDATE SET email_credits=coalesce(company_email_settings.email_credits,0)+v_addon.extra_package_size-1;
  UPDATE public.email_usage_monthly SET sent=sent+1,overage=overage+1 WHERE company_id=p_company AND month=v_month AND kind=p_kind;
  INSERT INTO public.email_overage_charges(company_id,month,emails,amount_cents)
   VALUES(p_company,v_month,v_addon.extra_package_size,v_addon.extra_package_price_cents)
  ON CONFLICT(company_id,month) DO UPDATE SET emails=email_overage_charges.emails+excluded.emails,
   amount_cents=email_overage_charges.amount_cents+excluded.amount_cents;
  INSERT INTO public.wallet_reserves(wallet_id,company_id,kind,amount,note,active)
   SELECT w.id,p_company,'other',(v_addon.extra_package_price_cents::numeric/100),
    'Pacote extra de e-mail '||to_char(v_month,'MM/YYYY'),true
   FROM public.wallets w WHERE w.company_id=p_company AND w.owner_type='company' LIMIT 1;
  RETURN jsonb_build_object('allowed',true,'used',v_sent+1,'limit',v_limit,
   'overage_cents',v_addon.extra_package_price_cents,'package',true,'alert80',true);
 END IF;
 RETURN jsonb_build_object('allowed',false,'used',v_sent,'limit',v_limit,'reason','quota_exceeded');
END $$;

-- Aplica fatura paga do adicional (idempotente pelo claim no metadata).
CREATE OR REPLACE FUNCTION public.apply_paid_email_addon(_invoice_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE inv record; v_action text; v_tier text; v_start timestamptz; v_end timestamptz;
BEGIN
 SELECT * INTO inv FROM company_invoices WHERE id=_invoice_id FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'reason','invoice_not_found'); END IF;
 IF coalesce(inv.kind,'') NOT IN ('email_addon','email_package') THEN
  RETURN jsonb_build_object('ok',true,'applied',false,'reason','not_email_addon'); END IF;
 IF inv.status<>'paid' THEN RETURN jsonb_build_object('ok',false,'reason','not_paid'); END IF;
 IF inv.metadata->>'email_addon_applied_at' IS NOT NULL THEN
  RETURN jsonb_build_object('ok',true,'applied',false,'reason','already_applied'); END IF;
 v_action:=coalesce(inv.metadata->>'action','subscribe');
 v_tier:=inv.metadata->>'tier_id';
 IF v_action='buy_package' THEN
  INSERT INTO public.company_email_settings(company_id,provider_mode,email_credits)
   VALUES(inv.company_id,'platform',coalesce((inv.metadata->>'package_size')::int,1000))
  ON CONFLICT(company_id) DO UPDATE
   SET email_credits=coalesce(company_email_settings.email_credits,0)+coalesce((inv.metadata->>'package_size')::int,1000);
 ELSE
  SELECT current_period_start,current_period_end INTO v_start,v_end
   FROM company_email_addons WHERE company_id=inv.company_id;
  IF v_action='renew' AND v_end IS NOT NULL AND v_end>now() THEN
   v_start:=v_end; v_end:=v_end+interval '1 month';
  ELSIF v_action='upgrade' AND v_end IS NOT NULL AND v_end>now() THEN
   v_start:=coalesce(v_start,now()); -- mantem vencimento, so sobe a faixa
  ELSE
   v_start:=now(); v_end:=now()+interval '1 month';
  END IF;
  INSERT INTO public.company_email_addons(company_id,tier_id,status,current_period_start,current_period_end,cancel_at_period_end,pending_tier_id,updated_at)
   VALUES(inv.company_id,v_tier,'active',v_start,v_end,false,NULL,now())
  ON CONFLICT(company_id) DO UPDATE SET tier_id=EXCLUDED.tier_id,status='active',
   current_period_start=EXCLUDED.current_period_start,current_period_end=EXCLUDED.current_period_end,
   cancel_at_period_end=false,pending_tier_id=NULL,updated_at=now();
 END IF;
 UPDATE company_invoices SET metadata=metadata||jsonb_build_object('email_addon_applied_at',now())
  WHERE id=_invoice_id;
 RETURN jsonb_build_object('ok',true,'applied',true,'action',v_action,'tier_id',v_tier);
END $$;

-- Estado dos canais p/ aviso no painel. WhatsApp agendamento e
-- obrigatorio quando configurado; e-mail e opcional do cliente.
CREATE OR REPLACE FUNCTION public.company_channel_status(_company_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public AS $$
DECLARE v_wa boolean:=false; v_own boolean:=false; v_addon boolean:=false;
BEGIN
 BEGIN
  SELECT EXISTS(SELECT 1 FROM whatsapp_instances
   WHERE company_id=_company_id AND lower(coalesce(status,'')) IN ('connected','open','online')) INTO v_wa;
 EXCEPTION WHEN OTHERS THEN v_wa:=false; END;
 SELECT coalesce(provider_mode,'platform')<>'platform' AND secret_hint IS NOT NULL
  INTO v_own FROM company_email_settings WHERE company_id=_company_id;
 v_own:=coalesce(v_own,false);
 SELECT EXISTS(SELECT 1 FROM public.email_addon_active(_company_id)) INTO v_addon;
 RETURN jsonb_build_object('whatsapp_connected',v_wa,'email_own_provider',v_own,
  'email_addon_active',v_addon,'email_usable',v_own OR v_addon,
  'no_channel',NOT v_wa AND NOT (v_own OR v_addon));
END $$;

-- plan_quota_usage: e-mail so com adicional ativo, limite da faixa.
-- (Reaproveita a 2412 trocando o bloco de e-mail via substituicao
-- segura: se o bloco nao casar, mantem e avisa no log.)
DO $patch$
DECLARE v_def text; v_new text;
BEGIN
 v_def:=pg_get_functiondef('public.plan_quota_usage(uuid)'::regprocedure);
 v_new:=replace(v_def,
  'IF coalesce(v_provider,''platform'')=''platform'' THEN',
  'IF coalesce(v_provider,''platform'')=''platform'' AND EXISTS(SELECT 1 FROM public.email_addon_active(_company_id)) THEN');
 v_new:=replace(v_new,
  'SELECT CASE WHEN v_email.kind=''marketing'' THEN pl.email_marketing_month
                ELSE pl.email_transactional_month END INTO v_limit
    FROM company_subscriptions cs JOIN plan_limits pl ON pl.plan_id=cs.plan_id
    WHERE cs.company_id=_company_id LIMIT 1;',
  'SELECT CASE WHEN v_email.kind=''marketing'' THEN a.marketing_month ELSE a.transactional_month END
    INTO v_limit FROM public.email_addon_active(_company_id) a LIMIT 1;');
 v_new:=replace(v_new,
  'v_limit:=CASE WHEN v_email.kind=''marketing'' THEN 100 ELSE 500 END;',
  'v_limit:=0;');
 v_new:=replace(v_new,'''E-mail transacional''','''E-mail confirmacao/lembrete''');
 IF v_new=v_def THEN RAISE NOTICE '2414 plan_quota_usage: bloco nao casou, revisar';
 ELSE EXECUTE v_new; END IF;
END $patch$;

-- Relogio: vencimento do adicional (cancelamento/downgrade agendado)
-- e fatura de renovacao 5 dias antes do fim do periodo.
CREATE OR REPLACE FUNCTION public.email_addon_clock_tick()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE r record; v_renew int:=0; v_closed int:=0;
BEGIN
 FOR r IN SELECT * FROM company_email_addons WHERE status='active' LOOP
  IF r.current_period_end IS NOT NULL AND r.current_period_end<=now() THEN
   IF r.cancel_at_period_end THEN
    UPDATE company_email_addons SET status='cancelled',cancel_at_period_end=false,updated_at=now()
     WHERE company_id=r.company_id; v_closed:=v_closed+1;
   ELSIF r.pending_tier_id IS NOT NULL THEN
    UPDATE company_email_addons SET tier_id=r.pending_tier_id,pending_tier_id=NULL,
     current_period_start=r.current_period_end,
     current_period_end=r.current_period_end+interval '1 month',updated_at=now()
     WHERE company_id=r.company_id;
   END IF;
  ELSIF r.current_period_end IS NOT NULL AND NOT r.cancel_at_period_end
        AND r.current_period_end<=now()+interval '5 days' THEN
   INSERT INTO company_invoices(company_id,amount,status,due_date,description,kind,metadata)
   SELECT r.company_id,t.price_cents/100.0,'pending',r.current_period_end::date,
    'Renovacao do adicional de e-mail Zailom '||t.name,'email_addon',
    jsonb_build_object('action','renew','tier_id',coalesce(r.pending_tier_id,r.tier_id),
     'period_end',r.current_period_end)
   FROM email_addon_tiers t WHERE t.id=coalesce(r.pending_tier_id,r.tier_id)
     AND NOT EXISTS(SELECT 1 FROM company_invoices i WHERE i.company_id=r.company_id
       AND i.kind='email_addon' AND i.status IN ('pending','overdue')
       AND i.metadata->>'action'='renew'
       AND i.metadata->>'period_end'=r.current_period_end::text);
   IF FOUND THEN v_renew:=v_renew+1; END IF;
  END IF;
 END LOOP;
 RETURN jsonb_build_object('ok',true,'renewal_invoices',v_renew,'closed',v_closed);
END $$;

DO $patch2$
DECLARE v_def text;
BEGIN
 v_def:=pg_get_functiondef('public.billing_clock_tick()'::regprocedure);
 IF position('email_addon_clock_tick' in v_def)=0 THEN
  EXECUTE replace(v_def,'RETURN jsonb_build_object(''ok'',true,''companies'',v_ok',
   'PERFORM public.email_addon_clock_tick();
 RETURN jsonb_build_object(''ok'',true,''companies'',v_ok');
 END IF;
END $patch2$;

REVOKE ALL ON FUNCTION public.reserve_email_send(uuid,text,boolean),
 public.apply_paid_email_addon(uuid),public.email_addon_clock_tick() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_email_send(uuid,text,boolean),
 public.apply_paid_email_addon(uuid),public.email_addon_clock_tick() TO service_role;
GRANT EXECUTE ON FUNCTION public.company_channel_status(uuid),public.email_addon_active(uuid)
 TO authenticated,service_role;
-- Aceites separados do cliente: e-mail confirmacao x marketing.
-- WhatsApp agendamento obrigatorio; marketing WhatsApp ja tem
-- marketing_whatsapp_opt_in proprio e nao se mistura.
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS email_transactional_opt_in boolean NOT NULL DEFAULT false;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS email_marketing_opt_in boolean NOT NULL DEFAULT false;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS email_opt_in_at timestamptz;
CREATE TABLE IF NOT EXISTS public.client_communication_preferences(
 company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
 email text NOT NULL, phone text,
 whatsapp_marketing_opt_in boolean NOT NULL DEFAULT false,
 email_transactional_opt_in boolean NOT NULL DEFAULT false,
 email_marketing_opt_in boolean NOT NULL DEFAULT false,
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(company_id,email));
ALTER TABLE public.client_communication_preferences ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.client_communication_preferences TO service_role;
CREATE OR REPLACE FUNCTION public.record_client_communication_preferences(
 p_company_id uuid,p_email text,p_phone text,
 p_whatsapp_marketing boolean,p_email_transactional boolean,p_email_marketing boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 INSERT INTO client_communication_preferences(company_id,email,phone,whatsapp_marketing_opt_in,
  email_transactional_opt_in,email_marketing_opt_in,updated_at)
 VALUES(p_company_id,lower(trim(p_email)),p_phone,coalesce(p_whatsapp_marketing,false),
  coalesce(p_email_transactional,false),coalesce(p_email_marketing,false),now())
 ON CONFLICT(company_id,email) DO UPDATE SET phone=EXCLUDED.phone,
  whatsapp_marketing_opt_in=EXCLUDED.whatsapp_marketing_opt_in,
  email_transactional_opt_in=EXCLUDED.email_transactional_opt_in,
  email_marketing_opt_in=EXCLUDED.email_marketing_opt_in,updated_at=now();
 UPDATE clients SET marketing_whatsapp_opt_in=coalesce(p_whatsapp_marketing,false),
  email_transactional_opt_in=coalesce(p_email_transactional,false),
  email_marketing_opt_in=coalesce(p_email_marketing,false),email_opt_in_at=now()
 WHERE company_id=p_company_id AND lower(email)=lower(trim(p_email));
 RETURN jsonb_build_object('ok',true);
END $$;
GRANT EXECUTE ON FUNCTION public.record_client_communication_preferences(uuid,text,text,boolean,boolean,boolean)
 TO anon,authenticated,service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
