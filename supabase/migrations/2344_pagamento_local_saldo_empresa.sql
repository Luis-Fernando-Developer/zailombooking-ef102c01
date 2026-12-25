-- DO NOT APPLY 2344: superseded by 2345_local_payment_company_balance_repair.sql
-- (one self-contained repair; applying 2344 is no longer needed).
-- 2344: destino certo do pagamento no local (correcao da 2343).
-- Cartao na maquininha e Pix direto caem na conta da empresa:
-- entram no saldo da empresa no ledger (company_balance), sem
-- forjar cobranca do Zailom Pay/Z2PAY e sem virar saque pelo Pay
-- (o dinheiro ja esta no banco/maquininha da empresa).
-- Dinheiro em especie nao passa por conta: fica em cash_on_hand,
-- o caixa fisico para a contagem do fim do dia.
-- "Outro" fica no caixa local ate a empresa classificar melhor.
-- Pre-requisito: 2343 aplicada. Idempotente.
-- Se o editor mostrar bookings.status ou ends_at, a transferencia
-- corrompeu: parar e retransmitir em partes menores.
BEGIN;
DO $$
BEGIN
  IF to_regclass('public.bookings') IS NULL
     OR to_regclass('public.booking_payments') IS NULL
     OR to_regclass('public.wallet_ledger_entries') IS NULL
     OR to_regprocedure('public.booking_confirm_local_payment(uuid,text)') IS NULL
     OR to_regprocedure('public.refresh_wallet_ledger(uuid)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public'
                       AND table_name = 'bookings'
                       AND column_name = 'local_payment_method')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public'
                       AND table_name = 'booking_payments'
                       AND column_name = 'received_by') THEN
    RAISE EXCEPTION '2344: aplicar a 2343 antes, objetos ausentes';
  END IF;
END $$;

-- Nova categoria do ledger: saldo da empresa (banco/maquininha).
ALTER TABLE public.wallet_ledger_entries
  DROP CONSTRAINT IF EXISTS wallet_ledger_entries_category_check;
ALTER TABLE public.wallet_ledger_entries
  ADD CONSTRAINT wallet_ledger_entries_category_check
  CHECK (category IN ('pending','available','reserved','blocked',
                      'in_transit','cash_on_hand','company_balance'));

-- Saldos por categoria, com company_balance no fim (view existente).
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

-- refresh_wallet_ledger: classifica pelo metodo do recebimento.
-- Remendo por ancora na definicao pos-2343; se divergir, aborta.
DO $$
DECLARE
  v_def TEXT := pg_get_functiondef('public.refresh_wallet_ledger(uuid)'::regprocedure);
BEGIN
  IF position('company_balance' IN v_def) = 0 THEN
    IF position('p.created_at, p.paid_at, p.provider,' IN v_def) = 0
       OR position('CASE WHEN r.provider = ''local'' THEN ''cash_on_hand'' ELSE ''available'' END' IN v_def) = 0
       OR position('''Recebido no local (caixa da empresa)''' IN v_def) = 0 THEN
      RAISE EXCEPTION '2344: ancora do refresh_wallet_ledger divergiu, parar';
    END IF;
    v_def := replace(v_def, 'p.created_at, p.paid_at, p.provider,',
                     'p.created_at, p.paid_at, p.provider, p.method,');
    v_def := replace(v_def,
      'CASE WHEN r.provider = ''local'' THEN ''cash_on_hand'' ELSE ''available'' END',
      'CASE WHEN r.provider = ''local'' AND r.method IN (''pix_direct'', ''card_machine'') THEN ''company_balance'' WHEN r.provider = ''local'' THEN ''cash_on_hand'' ELSE ''available'' END');
    v_def := replace(v_def,
      'CASE WHEN r.provider = ''local'' THEN ''Recebido no local (caixa da empresa)'' ELSE ''Recebimento confirmado (agendamento)'' END',
      'CASE WHEN r.provider = ''local'' AND r.method IN (''pix_direct'', ''card_machine'') THEN ''Saldo da empresa (cartao/Pix direto)'' WHEN r.provider = ''local'' THEN ''Caixa em especie (recebido no local)'' ELSE ''Recebimento confirmado (agendamento)'' END');
    EXECUTE v_def;
  END IF;
END $$;

-- RPC registra o destino no pagamento (auditoria do recebimento).
DO $$
DECLARE
  v_def TEXT := pg_get_functiondef(
    'public.booking_confirm_local_payment(uuid,text)'::regprocedure);
BEGIN
  IF position('destination' IN v_def) = 0 THEN
    IF position('''received_by'', auth.uid()))' IN v_def) = 0 THEN
      RAISE EXCEPTION '2344: ancora da RPC de recebimento divergiu, parar';
    END IF;
    v_def := replace(v_def, '''received_by'', auth.uid()))',
      '''received_by'', auth.uid(), ''destination'','
      || ' CASE WHEN p_method IN (''pix_direct'', ''card_machine'')'
      || ' THEN ''company_balance'' ELSE ''cash_on_hand'' END))');
    EXECUTE v_def;
  END IF;
END $$;

-- Recebimentos locais ja registrados: destino e reclassificacao.
UPDATE public.booking_payments
   SET metadata = COALESCE(metadata, '{}'::jsonb)
       || jsonb_build_object('destination',
            CASE WHEN method IN ('pix_direct', 'card_machine')
                 THEN 'company_balance' ELSE 'cash_on_hand' END)
 WHERE provider = 'local';

DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT DISTINCT company_id FROM public.booking_payments
     WHERE provider = 'local'
  LOOP
    PERFORM public.refresh_wallet_ledger(r.company_id);
  END LOOP;
END $$;

DO $$
BEGIN
  IF position('company_balance' IN pg_get_functiondef(
       'public.refresh_wallet_ledger(uuid)'::regprocedure)) = 0
     OR position('pix_direct' IN pg_get_functiondef(
       'public.refresh_wallet_ledger(uuid)'::regprocedure)) = 0
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public'
                       AND table_name = 'wallet_balances'
                       AND column_name = 'company_balance')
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
    RAISE EXCEPTION '2344: prova interna falhou, nada aplicado';
  END IF;
END $$;
COMMIT;
NOTIFY pgrst, 'reload schema';
