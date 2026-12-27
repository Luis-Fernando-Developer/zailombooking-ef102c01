-- 2380: subscription_roll_usage_cycle / trigger de limite morriam com
-- record "v" sem campo "billing_cycle": a coluna real de
-- company_subscriptions (e companies) e billing_period, nao existe
-- billing_cycle em nenhuma tabela. Funcoes vivas fora do repo
-- (subscription_roll_usage_cycle, enforce_monthly_booking_limit e
-- irmaos) referenciavam v.billing_cycle e/ou selecionavam colunas
-- explicitas sem o periodo, entao o record nao tinha o campo.
-- Esta migration corrige TODAS as funcoes publicas que citam
-- billing_cycle, preservando o corpo vivo:
--   1) <record>.billing_cycle  -> <record>.billing_period
--   2) billing_cycle solto (SELECT/WHERE/SET/INSERT) -> billing_period
--      (sem tocar em literal entre aspas)
--   3) SELECT explicito ... INTO <record> FROM company_subscriptions/
--      companies sem billing_period ganha ", billing_period" antes do
--      INTO, para o record realmente ter o campo (SELECT * ja tem).
-- Se subscription_roll_usage_cycle(uuid) nao existir, cria delegando
-- para roll_usage_cycle_if_needed (2361). Guard aborta nomeando a
-- funcao se sobrar qualquer billing_cycle.
BEGIN;

DO $patch$
DECLARE
  r record;
  v_def text;
  v_new text;
BEGIN
  FOR r IN
    SELECT p.oid, p.proname, pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.prokind IN ('f', 'p')
       AND p.prosrc ~* '\mbilling_cycle\M'
  LOOP
    v_def := pg_get_functiondef(r.oid);
    v_new := v_def;
    -- 1) record.campo
    v_new := regexp_replace(v_new,
      '([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*billing_cycle\M',
      '\1.billing_period', 'gi');
    -- 2) coluna solta, fora de literal/qualificador
    v_new := regexp_replace(v_new,
      '([^''".A-Za-z0-9_])billing_cycle\M',
      '\1billing_period', 'gi');
    -- 3) SELECT explicito sem billing_period: injeta antes do INTO.
    --    So em selecoes de company_subscriptions/companies (donas da
    --    coluna); SELECT * nao casa (lookahead) e ja traz o campo.
    IF v_new ~* 'SELECT\s+(?!\*)[^;]*\sINTO\s+(STRICT\s+)?[A-Za-z_][A-Za-z0-9_]*\s+FROM\s+(public\.)?(company_subscriptions|companies)\M'
       AND v_new !~* 'SELECT\s+[^;]*\mbilling_period\M[^;]*\sINTO\s+(STRICT\s+)?[A-Za-z_][A-Za-z0-9_]*\s+FROM\s+(public\.)?(company_subscriptions|companies)\M' THEN
      v_new := regexp_replace(v_new,
        '(SELECT\s+(?!\*)[^;]*?)(\s+INTO\s+(?:STRICT\s+)?[A-Za-z_][A-Za-z0-9_]*\s+FROM\s+(?:public\.)?(?:company_subscriptions|companies)\M)',
        '\1, billing_period\2', 'gi');
    END IF;
    IF v_new IS DISTINCT FROM v_def THEN
      BEGIN
        EXECUTE v_new;
      EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION '2380: falha ao corrigir %(%) [%]: %', r.proname, r.args, SQLSTATE, SQLERRM;
      END;
    END IF;
  END LOOP;
END
$patch$;

-- Canonica: se a funcao chamada pelo trigger nao existir no vivo,
-- cria delegando para a regra vigente (2361). Se ja existe, o patch
-- acima ja corrigiu o corpo dela; nao recria nem muda assinatura.
DO $canon$
BEGIN
  IF to_regprocedure('public.subscription_roll_usage_cycle(uuid)') IS NULL
     AND to_regprocedure('public.roll_usage_cycle_if_needed(uuid)') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.subscription_roll_usage_cycle(_company_id uuid)
      RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS
      $body$ SELECT public.roll_usage_cycle_if_needed(_company_id) $body$
    $fn$;
  END IF;
END
$canon$;

DO $guard$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', ', ')
    INTO v_bad
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
     AND p.prosrc ~* '\mbilling_cycle\M';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '2380: ainda ha billing_cycle em: %', v_bad;
  END IF;
  IF to_regprocedure('public.subscription_roll_usage_cycle(uuid)') IS NULL THEN
    RAISE EXCEPTION '2380: subscription_roll_usage_cycle(uuid) nao existe e nao foi criada';
  END IF;
END
$guard$;

NOTIFY pgrst, 'reload schema';
COMMIT;
