-- DO NOT APPLY 2343: superseded by 2345_local_payment_company_balance_repair.sql
-- (one self-contained repair; applying 2343 is no longer needed).
-- 2343: confirmar recebimento de pagamento no local (foto 25/12).
-- "Pagar na hora" ficava Pendente para sempre: nao havia como a
-- recepcao marcar que o cliente pagou. Agora a RPC
-- booking_confirm_local_payment registra metodo/data/quem recebeu,
-- cria o booking_payments provider='local' confirmado (fonte do
-- Financeiro e do caixa) e marca o agendamento como Pago.
-- Sem forjar Zailom Pay: recebido no local entra no ledger na
-- categoria cash_on_hand (caixa da empresa), nunca em available,
-- entao nao vira saldo sacavel via PIX nem base de taxa do Pay.
-- Idempotente. Nomes reais: bookings.booking_status/payment_status/
-- payment_method/price; booking_payments.provider/method/paid_at.
-- Se o editor mostrar bookings.status ou ends_at, a transferencia
-- corrompeu: parar e retransmitir em partes menores.
BEGIN;
DO $$
BEGIN
  IF to_regclass('public.bookings') IS NULL
     OR to_regclass('public.booking_payments') IS NULL
     OR to_regclass('public.wallet_ledger_entries') IS NULL
     OR to_regprocedure('public.completion_can_manage(uuid,uuid)') IS NULL
     OR to_regprocedure('public.user_has_company_permission(uuid,text)') IS NULL
     OR to_regprocedure('public.refresh_wallet_ledger(uuid)') IS NULL
     OR to_regprocedure('public.prevent_locked_booking_update()') IS NULL
     OR to_regprocedure('public.booking_completion_guard()') IS NULL THEN
    RAISE EXCEPTION '2343: objetos reais ausentes, parar';
  END IF;
END $$;

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS local_payment_method TEXT,
  ADD COLUMN IF NOT EXISTS local_paid_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS local_paid_by UUID;
ALTER TABLE public.booking_payments
  ADD COLUMN IF NOT EXISTS received_by UUID;

-- Um recebimento local confirmado por agendamento (clique duplo e
-- retry nao duplicam dinheiro no caixa).
CREATE UNIQUE INDEX IF NOT EXISTS booking_payments_local_once_idx
  ON public.booking_payments (booking_id)
  WHERE provider = 'local' AND status = 'confirmed';

-- Caixa da empresa no ledger: categoria propria, fora do sacavel.
ALTER TABLE public.wallet_ledger_entries
  DROP CONSTRAINT IF EXISTS wallet_ledger_entries_category_check;
ALTER TABLE public.wallet_ledger_entries
  ADD CONSTRAINT wallet_ledger_entries_category_check
  CHECK (category IN ('pending','available','reserved','blocked',
                      'in_transit','cash_on_hand'));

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
  COALESCE(SUM(CASE WHEN e.category = 'cash_on_hand' THEN CASE WHEN e.direction = 'in' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS cash_on_hand
FROM public.wallets w
LEFT JOIN public.wallet_ledger_entries e ON e.wallet_id = w.id
WHERE public.user_has_company_permission(w.company_id, 'finance.view')
   OR public.user_has_company_permission(w.company_id, 'finance.manage')
   OR EXISTS (SELECT 1 FROM public.employees emp
              WHERE emp.id = w.employee_id AND emp.user_id = auth.uid())
GROUP BY w.id, w.company_id, w.owner_type, w.employee_id;
GRANT SELECT ON public.wallet_balances TO authenticated;

-- refresh_wallet_ledger: recebido local vai para cash_on_hand.
-- Remendo por ancora na definicao viva; se divergir, aborta tudo.
DO $$
DECLARE
  v_def TEXT := pg_get_functiondef('public.refresh_wallet_ledger(uuid)'::regprocedure);
BEGIN
  IF position('cash_on_hand' IN v_def) = 0 THEN
    IF position('p.created_at, p.paid_at,' IN v_def) = 0
       OR position('COALESCE((r.paid_at)::date, (r.created_at)::date), ''in'', ''available'',' IN v_def) = 0
       OR position('''Recebimento confirmado (agendamento)''' IN v_def) = 0 THEN
      RAISE EXCEPTION '2343: ancora do refresh_wallet_ledger divergiu, parar';
    END IF;
    v_def := replace(v_def, 'p.created_at, p.paid_at,',
                     'p.created_at, p.paid_at, p.provider,');
    v_def := replace(v_def,
      'COALESCE((r.paid_at)::date, (r.created_at)::date), ''in'', ''available'',',
      'COALESCE((r.paid_at)::date, (r.created_at)::date), ''in'', CASE WHEN r.provider = ''local'' THEN ''cash_on_hand'' ELSE ''available'' END,');
    v_def := replace(v_def, '''Recebimento confirmado (agendamento)''',
      'CASE WHEN r.provider = ''local'' THEN ''Recebido no local (caixa da empresa)'' ELSE ''Recebimento confirmado (agendamento)'' END');
    EXECUTE v_def;
  END IF;
END $$;

-- Trava antiga: excecao estreita para a RPC de recebimento local
-- marcar Pago mesmo em agendamento ja realizado, mudando so os
-- campos de pagamento local.
DO $$
DECLARE
  v_def TEXT := pg_get_functiondef('public.prevent_locked_booking_update()'::regprocedure);
BEGIN
  IF position('zailom.local_payment_rpc' IN v_def) = 0 THEN
    IF position('v_rpc_checkout BOOLEAN;' IN v_def) = 0
       OR position('AND NOT v_rpc_checkout' IN v_def) = 0 THEN
      RAISE EXCEPTION '2343: ancora da trava divergiu, parar';
    END IF;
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
    EXECUTE v_def;
  END IF;
END $$;

-- Update direto nao forja Pago no local: so a RPC assinada.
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

-- Confirmar recebimento na recepcao: metodo + data + quem recebeu.
CREATE OR REPLACE FUNCTION public.booking_confirm_local_payment(
  p_booking_id UUID, p_method TEXT)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE
  v_booking public.bookings%ROWTYPE;
  v_state TEXT;
BEGIN
  IF p_method NOT IN ('cash','pix_direct','card_machine','other') THEN
    RAISE EXCEPTION 'Informe como o cliente pagou: dinheiro, Pix direto na empresa, cartao na maquininha ou outro.';
  END IF;
  SELECT * INTO v_booking FROM public.bookings
   WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Agendamento nao encontrado.'; END IF;
  IF NOT (public.completion_can_manage(v_booking.company_id, v_booking.employee_id)
          OR public.user_has_company_permission(v_booking.company_id, 'finance.manage')) THEN
    RAISE EXCEPTION 'Sem permissao para confirmar o recebimento neste agendamento.';
  END IF;
  IF coalesce(v_booking.payment_method, '') <> 'local' THEN
    RAISE EXCEPTION 'Este agendamento nao e de pagamento no local.';
  END IF;
  v_state := lower(coalesce(v_booking.booking_status::text, ''));
  IF v_state IN ('cancelled', 'canceled', 'no_show') THEN
    RAISE EXCEPTION 'Agendamento cancelado ou com falta nao recebe pagamento.';
  END IF;
  IF lower(coalesce(v_booking.payment_status::text, '')) = 'confirmed' THEN
    RETURN 'already_paid';
  END IF;
  IF coalesce(v_booking.price, 0) <= 0 THEN
    RAISE EXCEPTION 'Agendamento sem valor para receber.';
  END IF;

  INSERT INTO public.booking_payments
    (booking_id, company_id, provider, provider_payment_id, amount,
     status, method, paid_at, received_by, metadata)
  VALUES
    (p_booking_id, v_booking.company_id, 'local',
     'local:' || p_booking_id::text, v_booking.price,
     'confirmed', p_method, now(), auth.uid(),
     jsonb_build_object('source', 'reception_local_payment',
                        'received_by', auth.uid()))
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

  PERFORM public.refresh_wallet_ledger(v_booking.company_id);
  RETURN 'paid_local';
END;
$fn$;
REVOKE ALL ON FUNCTION public.booking_confirm_local_payment(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.booking_confirm_local_payment(UUID, TEXT)
  TO authenticated;

DO $$
BEGIN
  IF to_regprocedure('public.booking_confirm_local_payment(uuid,text)') IS NULL
     OR position('cash_on_hand' IN pg_get_functiondef(
          'public.refresh_wallet_ledger(uuid)'::regprocedure)) = 0
     OR position('zailom.local_payment_rpc' IN pg_get_functiondef(
          'public.prevent_locked_booking_update()'::regprocedure)) = 0
     OR NOT EXISTS (SELECT 1 FROM pg_trigger
                     WHERE tgname = 'trg_booking_local_payment_guard'
                       AND tgrelid = 'public.bookings'::regclass
                       AND NOT tgisinternal) THEN
    RAISE EXCEPTION '2343: prova interna falhou, nada aplicado';
  END IF;
END $$;
COMMIT;
NOTIFY pgrst, 'reload schema';
