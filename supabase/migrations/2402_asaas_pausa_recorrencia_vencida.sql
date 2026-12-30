-- 2402: pausa da recorrencia Asaas por fatura vencida (nao e cancelamento).
-- A assinatura fica INACTIVE no Asaas e cobrancas futuras sao excluidas la;
-- ao pagar a vencida, volta ACTIVE com nextDueDate no fim do ciclo pago.
ALTER TABLE public.company_subscriptions
 ADD COLUMN IF NOT EXISTS asaas_recurrence_paused_at timestamptz,
 ADD COLUMN IF NOT EXISTS asaas_recurrence_pause_reason text;
