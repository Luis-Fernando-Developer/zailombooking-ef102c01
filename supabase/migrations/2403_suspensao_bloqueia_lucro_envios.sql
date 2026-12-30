-- 2403: suspensão bloqueia só lucro/envios; painel/ponto/RH/leitura/carteira livres.
-- Hold temporário também não nasce com empresa suspensa/no limite.
DROP TRIGGER IF EXISTS trg_plan_limit_booking_holds ON public.booking_slot_holds;
CREATE TRIGGER trg_plan_limit_booking_holds BEFORE INSERT ON public.booking_slot_holds
 FOR EACH ROW EXECUTE FUNCTION public.enforce_plan_resource_limit('bookings_month');

create or replace function public.reserve_email_send(p_company uuid,p_kind text,p_own_provider boolean)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v_limit int; v_sent int; v_month date:=date_trunc('month',now())::date;
 v_over boolean; v_credits int; v_price int;
begin
 if public.enforce_subscription_status(p_company) not in ('active','past_due') then
  return jsonb_build_object('allowed',false,'reason','subscription_suspended');
 end if;
 if p_own_provider then return jsonb_build_object('allowed',true,'own_provider',true); end if;
 select case when p_kind='marketing' then pl.email_marketing_month else pl.email_transactional_month end,
        pl.email_overage_cents_per_email into v_limit,v_price
 from public.company_subscriptions cs join public.plan_limits pl on pl.plan_id=cs.plan_id
 where cs.company_id=p_company limit 1;
 if v_limit is null then v_limit:=case when p_kind='marketing' then 100 else 500 end; v_price:=3; end if;
 insert into public.email_usage_monthly(company_id,month,kind) values(p_company,v_month,p_kind)
  on conflict(company_id,month,kind) do nothing;
 select sent into v_sent from public.email_usage_monthly
  where company_id=p_company and month=v_month and kind=p_kind for update;
 select coalesce(overage_authorized,false),coalesce(email_credits,0) into v_over,v_credits
  from public.company_email_settings where company_id=p_company;
 v_over:=coalesce(v_over,false); v_credits:=coalesce(v_credits,0);
 if v_sent < v_limit then
  update public.email_usage_monthly set sent=sent+1 where company_id=p_company and month=v_month and kind=p_kind;
  return jsonb_build_object('allowed',true,'used',v_sent+1,'limit',v_limit,'alert80',(v_sent+1)>=v_limit*0.8);
 end if;
 if v_credits>0 then
  update public.company_email_settings set email_credits=email_credits-1 where company_id=p_company;
  update public.email_usage_monthly set sent=sent+1 where company_id=p_company and month=v_month and kind=p_kind;
  return jsonb_build_object('allowed',true,'used',v_sent+1,'limit',v_limit,'credit',true,'alert80',true);
 end if;
 if v_over then
  update public.email_usage_monthly set sent=sent+1,overage=overage+1 where company_id=p_company and month=v_month and kind=p_kind;
  insert into public.email_overage_charges(company_id,month,emails,amount_cents) values(p_company,v_month,1,v_price)
   on conflict(company_id,month) do update set emails=email_overage_charges.emails+1,
    amount_cents=email_overage_charges.amount_cents+excluded.amount_cents;
  -- reserva na carteira da empresa (obrigacao nao sacavel)
  insert into public.wallet_reserves(wallet_id,company_id,kind,amount,note,active)
   select w.id,p_company,'other',(v_price::numeric/100),'Excedente de e-mail '||to_char(v_month,'MM/YYYY'),true
   from public.wallets w where w.company_id=p_company and w.owner_type='company' limit 1;
  return jsonb_build_object('allowed',true,'used',v_sent+1,'limit',v_limit,'overage_cents',v_price,'alert80',true);
 end if;
 return jsonb_build_object('allowed',false,'used',v_sent,'limit',v_limit,'reason','quota_exceeded');
end $$;
revoke all on function public.reserve_email_send(uuid,text,boolean) from public,anon,authenticated;
grant execute on function public.reserve_email_send(uuid,text,boolean) to service_role;
