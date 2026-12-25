-- DO NOT APPLY: replaced by 2348_local_payment_repair.sql.
-- 2347: reaplicable repair for local payment destination.
-- It replaces 2343, 2344 and 2345. Apply only this file.
-- DO NOT apply 2343, 2344 or 2345 after this file exists.
-- Exact real tables, copied from the live schema:
--   public.bookings
--   public.booking_payments
--   public.wallets
--   public.wallet_ledger_entries
--   public.wallet_balances
--   public.employees
-- The entries table starts with the word wallet, then ledger,
-- then entries: wallet_ledger_entries. It never starts with
-- the word company. If the editor shows a ledger table whose
-- name starts with company, the transfer corrupted the text:
-- stop, do not adapt, retransmit in smaller parts.
-- Exact real functions:
--   public.refresh_wallet_ledger(uuid)
--   public.prevent_locked_booking_update()
--   public.completion_can_manage(uuid,uuid)
--   public.user_has_company_permission(uuid,text)
-- bookings has booking_status, payment_status, payment_method
-- and price. bookings has no status and no ends_at column.
-- Rule: card machine and direct Pix enter company_balance.
-- Cash stays in cash_on_hand for the end-of-day count.
-- Neither forges a Zailom Pay charge. Neither is withdrawable
-- Pay balance. Idempotent and safe to rerun.
BEGIN;
DO $$
DECLARE
  v_missing TEXT := '';
  v_column TEXT;
BEGIN
  IF to_regclass('public.bookings') IS NULL THEN
    v_missing := v_missing || ' table:bookings';
  END IF;
  IF to_regclass('public.booking_payments') IS NULL THEN
    v_missing := v_missing || ' table:booking_payments';
  END IF;
  IF to_regclass('public.wallets') IS NULL THEN
    v_missing := v_missing || ' table:wallets';
  END IF;
  IF to_regclass('public.wallet_ledger_entries') IS NULL THEN
    v_missing := v_missing || ' table:wallet_ledger_entries';
  END IF;
  IF to_regclass('public.employees') IS NULL THEN
    v_missing := v_missing || ' table:employees';
  END IF;
  IF to_regprocedure('public.refresh_wallet_ledger(uuid)') IS NULL THEN
    v_missing := v_missing || ' fn:refresh_wallet_ledger';
  END IF;
  IF to_regprocedure('public.prevent_locked_booking_update()') IS NULL THEN
    v_missing := v_missing || ' fn:prevent_locked_booking_update';
  END IF;
  IF to_regprocedure('public.completion_can_manage(uuid,uuid)') IS NULL THEN
    v_missing := v_missing || ' fn:completion_can_manage';
  END IF;
  IF to_regprocedure('public.user_has_company_permission(uuid,text)') IS NULL THEN
    v_missing := v_missing || ' fn:user_has_company_permission';
  END IF;
  FOREACH v_column IN ARRAY ARRAY[
      'bookings.id','bookings.company_id','bookings.employee_id',
      'bookings.booking_status','bookings.payment_status',
      'bookings.payment_method','bookings.price','bookings.updated_at',
      'booking_payments.id','booking_payments.booking_id',
      'booking_payments.company_id','booking_payments.provider',
      'booking_payments.provider_payment_id','booking_payments.amount',
      'booking_payments.status','booking_payments.method',
      'booking_payments.paid_at','booking_payments.metadata',
      'booking_payments.created_at',
      'wallets.id','wallets.company_id','wallets.owner_type',
      'wallets.employee_id',
      'wallet_ledger_entries.wallet_id',
      'wallet_ledger_entries.company_id',
      'wallet_ledger_entries.category',
      'wallet_ledger_entries.direction',
      'wallet_ledger_entries.amount',
      'wallet_ledger_entries.source_type',
      'wallet_ledger_entries.source_id',
      'employees.id','employees.user_id'] LOOP
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public'
                      AND table_name = split_part(v_column, '.', 1)
                      AND column_name = split_part(v_column, '.', 2)) THEN
      v_missing := v_missing || ' column:' || v_column;
    END IF;
  END LOOP;
  IF v_missing <> '' THEN
    RAISE EXCEPTION '2347: real schema objects missing:%', v_missing;
  END IF;
END $$;

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS local_payment_method TEXT,
  ADD COLUMN IF NOT EXISTS local_paid_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS local_paid_by UUID;
ALTER TABLE public.booking_payments
  ADD COLUMN IF NOT EXISTS received_by UUID;

CREATE UNIQUE INDEX IF NOT EXISTS booking_payments_local_once_idx
  ON public.booking_payments (booking_id)
  WHERE provider = 'local' AND status = 'confirmed';

ALTER TABLE public.wallet_ledger_entries
  DROP CONSTRAINT IF EXISTS wallet_ledger_entries_category_check;
ALTER TABLE public.wallet_ledger_entries
  ADD CONSTRAINT wallet_ledger_entries_category_check
  CHECK (category IN ('pending','available','reserved','blocked',
                      'in_transit','cash_on_hand','company_balance'));

CREATE OR REPLACE VIEW public.wallet_balances AS
SELECT
  w.id AS wallet_id,
  w.company_id,
  w.owner_type,
  w.employee_id,
  COALESCE(SUM(CASE WHEN e.category = 'pending' THEN CASE WHEN e.direction = 'in' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS pending,
  COALESCE(SUM(CASE WHEN e.category = 'available' THEN CASE WHEN e.direction = 'in' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS available,
  COALESCE(SUM(CASE WHEN e.category = 'reserved' THEN CASE WHEN e.direction = 'in' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS reserved,
  COALESCE(SUM(CASE WHEN e.category = 'blocked' THEN CASE WHEN e.direction = 'in' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS blocked,
  COALESCE(SUM(CASE WHEN e.category = 'in_transit' THEN CASE WHEN e.direction = 'in' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS in_transit,
  COALESCE(SUM(CASE WHEN e.category = 'cash_on_hand' THEN CASE WHEN e.direction = 'in' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS cash_on_hand,
  COALESCE(SUM(CASE WHEN e.category = 'company_balance' THEN CASE WHEN e.direction = 'in' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS company_balance
FROM public.wallets w
LEFT JOIN public.wallet_ledger_entries e ON e.wallet_id = w.id
WHERE public.user_has_company_permission(w.company_id, 'finance.view')
   OR public.user_has_company_permission(w.company_id, 'finance.manage')
   OR EXISTS (SELECT 1 FROM public.employees emp
              WHERE emp.id = w.employee_id AND emp.user_id = auth.uid())
GROUP BY w.id, w.company_id, w.owner_type, w.employee_id;
GRANT SELECT ON public.wallet_balances TO authenticated;

-- Patch refresh_wallet_ledger to the final classification, from any
-- of the three known states: original, post-2343, or already final.
DO $$
DECLARE
  v_def TEXT := pg_get_functiondef('public.refresh_wallet_ledger(uuid)'::regprocedure);
  v_before TEXT;
BEGIN
  IF position('company_balance' IN v_def) = 0 THEN
    v_before := v_def;
    IF position('p.created_at, p.paid_at, p.provider,' IN v_def) > 0 THEN
      v_def := replace(v_def, 'p.created_at, p.paid_at, p.provider,',
                       'p.created_at, p.paid_at, p.provider, p.method,');
    ELSIF position('p.created_at, p.paid_at,' IN v_def) > 0 THEN
      v_def := replace(v_def, 'p.created_at, p.paid_at,',
                       'p.created_at, p.paid_at, p.provider, p.method,');
    END IF;
    IF position('CASE WHEN r.provider = ''local'' THEN ''cash_on_hand'' ELSE ''available'' END' IN v_def) > 0 THEN
      v_def := replace(v_def,
        'CASE WHEN r.provider = ''local'' THEN ''cash_on_hand'' ELSE ''available'' END',
        'CASE WHEN r.provider = ''local'' AND r.method IN (''pix_direct'', ''card_machine'') THEN ''company_balance'' WHEN r.provider = ''local'' THEN ''cash_on_hand'' ELSE ''available'' END');
    ELSE
      v_def := replace(v_def,
        'COALESCE((r.paid_at)::date, (r.created_at)::date), ''in'', ''available'',',
        'COALESCE((r.paid_at)::date, (r.created_at)::date), ''in'', CASE WHEN r.provider = ''local'' AND r.method IN (''pix_direct'', ''card_machine'') THEN ''company_balance'' WHEN r.provider = ''local'' THEN ''cash_on_hand'' ELSE ''available'' END,');
    END IF;
    IF position('CASE WHEN r.provider = ''local'' THEN ''Recebido no local (caixa da empresa)'' ELSE ''Recebimento confirmado (agendamento)'' END' IN v_def) > 0 THEN
      v_def := replace(v_def,
        'CASE WHEN r.provider = ''local'' THEN ''Recebido no local (caixa da empresa)'' ELSE ''Recebimento confirmado (agendamento)'' END',
        'CASE WHEN r.provider = ''local'' AND r.method IN (''pix_direct'', ''card_machine'') THEN ''Saldo da empresa (cartao/Pix direto)'' WHEN r.provider = ''local'' THEN ''Caixa em especie (recebido no local)'' ELSE ''Recebimento confirmado (agendamento)'' END');
    ELSE
      v_def := replace(v_def, '''Recebimento confirmado (agendamento)''',
        'CASE WHEN r.provider = ''local'' AND r.method IN (''pix_direct'', ''card_machine'') THEN ''Saldo da empresa (cartao/Pix direto)'' WHEN r.provider = ''local'' THEN ''Caixa em especie (recebido no local)'' ELSE ''Recebimento confirmado (agendamento)'' END');
    END IF;
    IF v_def = v_before
       OR position('company_balance' IN v_def) = 0
       OR position('p.provider, p.method,' IN v_def) = 0 THEN
      RAISE EXCEPTION '2347: refresh_wallet_ledger anchor diverged, stop';
    END IF;
    EXECUTE v_def;
  END IF;
END $$;

-- Narrow exception in the locked-row guard so the signed RPC can
-- mark a completed booking as paid, changing only payment fields.
DO $$
DECLARE
  v_def TEXT := pg_get_functiondef('public.prevent_locked_booking_update()'::regprocedure);
  v_before TEXT;
BEGIN
  IF position('zailom.local_payment_rpc' IN v_def) = 0 THEN
    v_before := v_def;
    v_def := replace(v_def, 'v_rpc_checkout BOOLEAN;',
      'v_rpc_checkout BOOLEAN; v_rpc_local_payment BOOLEAN;');
    v_def := replace(v_def, '  IF v_old_state IN (''cancelled'', ''canceled'', ''completed'')',
      '  v_rpc_local_payment :='
      || ' COALESCE(current_setting(''zailom.local_payment_rpc'', true), '''') = ''1'''
      || ' AND OLD.payment_method = ''local'''
      || ' AND lower(coalesce(OLD.payment_status::text, '''')) = ''pending'''
      || ' AND lower(coalesce(NEW.payment_status::text, '''')) = ''confirmed'''
      || ' AND NEW.local_paid_at IS NOT NULL AND NEW.local_paid_by IS NOT NULL'
      || ' AND NEW.local_payment_method IN (''cash'',''pix_direct'',''card_machine'',''other'')'
      || ' AND (to_jsonb(NEW) - ARRAY[''payment_status'',''local_payment_method'','
      || '''local_paid_at'',''local_paid_by'',''updated_at''])'
      || ' IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY[''payment_status'','
      || '''local_payment_method'',''local_paid_at'',''local_paid_by'',''updated_at'']);'
      || chr(10)
      || '  IF v_old_state IN (''cancelled'', ''canceled'', ''completed'')');
    v_def := replace(v_def,
      'AND NOT v_rpc_checkout' || chr(10) || '     AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN',
      'AND NOT v_rpc_checkout AND NOT v_rpc_local_payment' || chr(10)
      || '     AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN');
    IF v_def = v_before
       OR position('v_rpc_local_payment' IN v_def) = 0 THEN
      RAISE EXCEPTION '2347: prevent_locked_booking_update anchor diverged, stop';
    END IF;
    EXECUTE v_def;
  END IF;
END $$;

-- Direct updates cannot forge a local receipt; only the signed RPC.
CREATE OR REPLACE FUNCTION public.booking_local_payment_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
BEGIN
  IF auth.uid() IS NULL
     OR coalesce(current_setting('zailom.local_payment_rpc', true), '') = '1' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.local_paid_at IS NOT NULL OR NEW.local_paid_by IS NOT NULL THEN
      RAISE EXCEPTION 'Agendamento novo nao nasce pago no local.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.local_payment_method IS DISTINCT FROM OLD.local_payment_method
     OR NEW.local_paid_at IS DISTINCT FROM OLD.local_paid_at
     OR NEW.local_paid_by IS DISTINCT FROM OLD.local_paid_by
     OR (OLD.payment_method = 'local'
         AND lower(coalesce(OLD.payment_status::text, '')) = 'pending'
         AND lower(coalesce(NEW.payment_status::text, '')) = 'confirmed') THEN
    RAISE EXCEPTION 'Recebimento no local so pode ser confirmado na recepcao, informando como o cliente pagou.';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_booking_local_payment_guard ON public.bookings;
CREATE TRIGGER trg_booking_local_payment_guard
  BEFORE INSERT OR UPDATE ON public.bookings
  FOR EACH ROW EXECUTE FUNCTION public.booking_local_payment_guard();

CREATE OR REPLACE FUNCTION public.booking_confirm_local_payment(
  p_booking_id UUID, p_method TEXT)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE
  v_row public.bookings%ROWTYPE;
  v_state_text TEXT;
BEGIN
  IF p_method NOT IN ('cash','pix_direct','card_machine','other') THEN
    RAISE EXCEPTION 'Informe como o cliente pagou: dinheiro, Pix direto na empresa, cartao na maquininha ou outro.';
  END IF;
  SELECT * INTO v_row FROM public.bookings
   WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agendamento nao encontrado.'; END IF;
  IF NOT (public.completion_can_manage(v_row.company_id, v_row.employee_id)
          OR public.user_has_company_permission(v_row.company_id, 'finance.manage')) THEN
    RAISE EXCEPTION 'Sem permissao para confirmar o recebimento neste agendamento.';
  END IF;
  IF coalesce(v_row.payment_method, '') <> 'local' THEN
    RAISE EXCEPTION 'Este agendamento nao e de pagamento no local.';
  END IF;
  v_state_text := lower(coalesce(v_row.booking_status::text, ''));
  IF v_state_text IN ('cancelled', 'canceled', 'no_show') THEN
    RAISE EXCEPTION 'Agendamento cancelado ou com falta nao recebe pagamento.';
  END IF;
  IF lower(coalesce(v_row.payment_status::text, '')) = 'confirmed' THEN
    RETURN 'already_paid';
  END IF;
  IF coalesce(v_row.price, 0) <= 0 THEN
    RAISE EXCEPTION 'Agendamento sem valor para receber.';
  END IF;

  INSERT INTO public.booking_payments
    (booking_id, company_id, provider, provider_payment_id, amount,
     status, method, paid_at, received_by, metadata)
  VALUES
    (p_booking_id, v_row.company_id, 'local',
     'local:' || p_booking_id::text, v_row.price,
     'confirmed', p_method, now(), auth.uid(),
     jsonb_build_object('source', 'reception_local_payment',
                        'received_by', auth.uid(),
                        'destination',
                        CASE WHEN p_method IN ('pix_direct', 'card_machine')
                             THEN 'company_balance'
                             ELSE 'cash_on_hand' END))
  ON CONFLICT (booking_id)
    WHERE provider = 'local' AND status = 'confirmed'
  DO NOTHING;

  PERFORM set_config('zailom.local_payment_rpc', '1', true);
  UPDATE public.bookings
     SET payment_status = 'confirmed',
         local_payment_method = p_method,
         local_paid_at = now(),
         local_paid_by = auth.uid()
   WHERE id = p_booking_id;

  PERFORM public.refresh_wallet_ledger(v_row.company_id);
  RETURN 'paid_local';
END;
$fn$;
REVOKE ALL ON FUNCTION public.booking_confirm_local_payment(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.booking_confirm_local_payment(UUID, TEXT)
  TO authenticated;

-- Reclassify local receipts recorded before this repair, if any.
UPDATE public.booking_payments
   SET metadata = COALESCE(metadata, '{}'::jsonb)
       || jsonb_build_object('destination',
            CASE WHEN method IN ('pix_direct', 'card_machine')
                 THEN 'company_balance' ELSE 'cash_on_hand' END)
 WHERE provider = 'local';

DO $$
DECLARE
  v_company UUID;
BEGIN
  FOR v_company IN
    SELECT DISTINCT company_id FROM public.booking_payments
     WHERE provider = 'local'
  LOOP
    PERFORM public.refresh_wallet_ledger(v_company);
  END LOOP;
END $$;

DO $$
BEGIN
  IF to_regprocedure('public.booking_confirm_local_payment(uuid,text)') IS NULL
     OR position('company_balance' IN pg_get_functiondef(
          'public.refresh_wallet_ledger(uuid)'::regprocedure)) = 0
     OR position('zailom.local_payment_rpc' IN pg_get_functiondef(
          'public.prevent_locked_booking_update()'::regprocedure)) = 0
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public'
                       AND table_name = 'wallet_balances'
                       AND column_name = 'company_balance')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public'
                       AND table_name = 'wallet_balances'
                       AND column_name = 'cash_on_hand')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger
                     WHERE tgname = 'trg_booking_local_payment_guard'
                       AND tgrelid = 'public.bookings'::regclass
                       AND NOT tgisinternal)
     OR EXISTS (SELECT 1
                  FROM public.wallet_ledger_entries e
                  JOIN public.booking_payments p
                    ON p.id = e.source_id
                 WHERE e.source_type = 'booking_payment'
                   AND p.provider = 'local'
                   AND p.status IN ('confirmed', 'paid', 'free')
                   AND e.category IS DISTINCT FROM
                       CASE WHEN p.method IN ('pix_direct', 'card_machine')
                            THEN 'company_balance' ELSE 'cash_on_hand' END) THEN
    RAISE EXCEPTION '2347: internal proof failed, nothing applied';
  END IF;
END $$;
COMMIT;
NOTIFY pgrst, 'reload schema';
