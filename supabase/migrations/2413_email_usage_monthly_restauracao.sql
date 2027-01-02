-- 2413: restauracao das tabelas de e-mail ausentes no vivo.
-- A 2357 desenhou cota de e-mail (transacional 500/2000/10000,
-- marketing 100/1000/5000, so provedor Zailom; provedor proprio sem
-- cota), mas email_usage_monthly nao existe no banco vivo
-- (to_regclass NULL conferido em 02/01/2027) e reserve_email_send
-- falharia em runtime. Esta migration cria, de forma idempotente,
-- exatamente as tabelas que o codigo le/escreve (reserve_email_send,
-- plan_quota_usage da 2412, company-email, telas Email/EmailMarketing/
-- Gatilhos), sem inventar uso: nenhuma linha de uso e semeada.
-- email_send_log ganha recipient_email, coluna que company-email
-- grava e a 2357 nao criava.
-- Banco com schema antigo divergente (tabelas ja existentes sem as
-- colunas novas): os ADD COLUMN IF NOT EXISTS abaixo alinham cada
-- tabela antes dos grants, sem apagar nem renomear nada. Foram os
-- ajustes necessarios na aplicacao no vivo em 02/01/2027.
BEGIN;

-- Colunas de cota no plan_limits (padrao 2357), se faltarem.
ALTER TABLE public.plan_limits
 ADD COLUMN IF NOT EXISTS email_transactional_month int NOT NULL DEFAULT 500,
 ADD COLUMN IF NOT EXISTS email_marketing_month int NOT NULL DEFAULT 100,
 ADD COLUMN IF NOT EXISTS email_package_size int NOT NULL DEFAULT 1000,
 ADD COLUMN IF NOT EXISTS email_package_price_cents int NOT NULL DEFAULT 1990,
 ADD COLUMN IF NOT EXISTS email_overage_cents_per_email int NOT NULL DEFAULT 3;

CREATE TABLE IF NOT EXISTS public.company_email_settings(
 company_id uuid PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
 provider_mode text NOT NULL DEFAULT 'platform' CHECK(provider_mode IN('platform','own_api','own_smtp')),
 provider_name text, from_name text, from_email text,
 smtp_host text, smtp_port int, smtp_user text, smtp_secure boolean NOT NULL DEFAULT true,
 secret_ciphertext text, secret_hint text,
 overage_authorized boolean NOT NULL DEFAULT false,
 email_credits int NOT NULL DEFAULT 0 CHECK(email_credits>=0),
 verified_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.company_email_settings
 ADD COLUMN IF NOT EXISTS provider_name text,
 ADD COLUMN IF NOT EXISTS smtp_user text,
 ADD COLUMN IF NOT EXISTS secret_hint text,
 ADD COLUMN IF NOT EXISTS overage_authorized boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS email_credits int NOT NULL DEFAULT 0 CHECK(email_credits>=0),
 ADD COLUMN IF NOT EXISTS verified_at timestamptz;

-- Uso mensal por empresa/tipo: month e a chave do ciclo (2412 grava
-- a data de inicio do ciclo mensal; reserve_email_send idem).
CREATE TABLE IF NOT EXISTS public.email_usage_monthly(
 company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
 month date NOT NULL, kind text NOT NULL CHECK(kind IN('transactional','marketing')),
 sent int NOT NULL DEFAULT 0, overage int NOT NULL DEFAULT 0,
 PRIMARY KEY(company_id,month,kind));

CREATE TABLE IF NOT EXISTS public.email_send_log(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
 kind text NOT NULL, recipient text NOT NULL, recipient_email text, subject text,
 status text NOT NULL, dedupe_key text UNIQUE, provider text,
 overage_cents int NOT NULL DEFAULT 0, error text,
 created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.email_send_log
 ADD COLUMN IF NOT EXISTS recipient_email text;

CREATE TABLE IF NOT EXISTS public.email_overage_charges(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
 month date NOT NULL, emails int NOT NULL DEFAULT 0, amount_cents int NOT NULL DEFAULT 0,
 status text NOT NULL DEFAULT 'pending_wallet' CHECK(status IN('pending_wallet','reserved','paid','waived')),
 UNIQUE(company_id,month));

CREATE TABLE IF NOT EXISTS public.email_triggers(
 company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
 trigger_key text NOT NULL CHECK(trigger_key IN('confirmation','reminder','birthday','return','post_service')),
 enabled boolean NOT NULL DEFAULT true, hours_before int NOT NULL DEFAULT 24,
 days_after int NOT NULL DEFAULT 30, subject text, body text,
 PRIMARY KEY(company_id,trigger_key));
ALTER TABLE public.email_triggers
 ADD COLUMN IF NOT EXISTS trigger_key text CHECK(trigger_key IN('confirmation','reminder','birthday','return','post_service')),
 ADD COLUMN IF NOT EXISTS hours_before int NOT NULL DEFAULT 24,
 ADD COLUMN IF NOT EXISTS days_after int NOT NULL DEFAULT 30,
 ADD COLUMN IF NOT EXISTS subject text,
 ADD COLUMN IF NOT EXISTS body text;

CREATE TABLE IF NOT EXISTS public.email_campaigns(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
 name text NOT NULL, subject text NOT NULL, body text NOT NULL,
 status text NOT NULL DEFAULT 'draft' CHECK(status IN('draft','sending','sent','failed')),
 sent_count int NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz);
ALTER TABLE public.email_campaigns
 ADD COLUMN IF NOT EXISTS body text;

CREATE TABLE IF NOT EXISTS public.email_optins(
 company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
 email text NOT NULL, name text, opted_in boolean NOT NULL DEFAULT true,
 source text, updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(company_id,email));
ALTER TABLE public.email_optins
 ADD COLUMN IF NOT EXISTS name text;

ALTER TABLE public.company_email_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_usage_monthly ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_send_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_overage_charges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_triggers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_optins ENABLE ROW LEVEL SECURITY;

-- Segredo nunca vai pra tela: grant por coluna sem secret_ciphertext.
REVOKE ALL ON public.company_email_settings FROM anon,authenticated;
GRANT SELECT(company_id,provider_mode,provider_name,from_name,from_email,smtp_host,smtp_port,smtp_user,smtp_secure,secret_hint,overage_authorized,email_credits,verified_at,updated_at)
 ON public.company_email_settings TO authenticated;
GRANT SELECT ON public.email_usage_monthly,public.email_send_log,public.email_overage_charges,public.email_optins TO authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.email_triggers,public.email_campaigns TO authenticated;
GRANT ALL ON public.company_email_settings,public.email_usage_monthly,public.email_send_log,
 public.email_overage_charges,public.email_triggers,public.email_campaigns,public.email_optins TO service_role;

-- Policy por empresa (padrao 2357), so se os helpers existirem no vivo.
DO $$ DECLARE t text; BEGIN
 IF to_regprocedure('public.is_company_owner(uuid)') IS NULL
    OR to_regprocedure('public.user_has_company_permission(uuid,text)') IS NULL THEN
  RAISE NOTICE '2413: helpers de permissao ausentes, policies nao criadas';
  RETURN;
 END IF;
 FOREACH t IN ARRAY ARRAY['company_email_settings','email_usage_monthly','email_send_log','email_overage_charges','email_triggers','email_campaigns','email_optins'] LOOP
  EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I',t||'_company',t);
  EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING(public.is_company_owner(company_id) OR public.user_has_company_permission(company_id,''marketing.view'')) WITH CHECK(public.is_company_owner(company_id) OR public.user_has_company_permission(company_id,''marketing.view''))',t||'_company',t);
 END LOOP;
END $$;

COMMIT;
