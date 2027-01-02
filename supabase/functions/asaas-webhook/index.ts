import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { pauseRecurrenceAndDeleteFuture, reactivateRecurrence, listSubscriptionPayments, asaasReq } from '../_shared/asaas-recurrence.ts'

async function getGatewayConfig(
  adminClient: any,
  provider: string,
  key: string,
): Promise<string | undefined> {
  const envValue = (Deno.env.get(key) ?? '').trim();
  if (envValue) return envValue;

  const { data, error } = await adminClient
    .from('super_admin_gateway_configs')
    .select('value')
    .eq('provider', provider)
    .eq('key', key)
    .maybeSingle();

  if (error) {
    console.error(`[gateway-config] erro ao ler ${provider}/${key}:`, error.message);
    return undefined;
  }
  return data?.value?.trim() || undefined;
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, asaas-access-token',
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  })
}

serve(async (req) => {
  const requestId = crypto.randomUUID().substring(0, 8);
  console.info(`[ASAAS_WEBHOOK][${requestId}] Received ${req.method} request`);

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

    const supabaseClient = createClient(supabaseUrl, supabaseServiceKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false
      }
    });

    const expectedToken = (await getGatewayConfig(supabaseClient, 'asaas', 'ASAAS_WEBHOOK_TOKEN') ?? '').trim();
    if (expectedToken) {
      const received = (
        req.headers.get('asaas-access-token') ||
        req.headers.get('Asaas-Access-Token') ||
        ''
      ).trim();
      if (received !== expectedToken) {
        console.warn(`[ASAAS_WEBHOOK][${requestId}] Token inválido (${received}) — requisição rejeitada`);
        return jsonResponse({ error: 'unauthorized' }, 401);
      }
    }

    const rawBody = await req.text()

    let body
    try {
      body = JSON.parse(rawBody)
    } catch (e) {
      console.error(`[ASAAS_WEBHOOK][${requestId}] JSON parse error:`, (e as Error).message)
      return jsonResponse({ error: 'Invalid JSON', received: true }, 200)
    }

    const event = (body.event || '').toUpperCase();
    const payment = body.payment || body;
    const currentStatus = (payment?.status || body.status || '').toUpperCase();
    const asaasPaymentId: string | null = payment?.id ?? null;

    console.info(`[ASAAS_WEBHOOK][${requestId}] Evento: ${event} | Status: ${currentStatus} | Pagamento: ${asaasPaymentId}`)

    const confirmedEvents = [
      'PAYMENT_CONFIRMED',
      'PAYMENT_RECEIVED',
      'PAYMENT_SETTLED',
      'PAYMENT_AUTHORIZED',
      'PAYMENT_APPROVED_BY_RISK_ANALYSIS',
      'PAYMENT_ANTICIPATED',
      'PAYMENT_DEPOSITED',
      'PAYMENT_CREDIT_CARD_CAPTURE_CONFIRMED',
      'CHECKOUT_PAID',
      'PAYMENT_RECEIVED_IN_CASH'
    ];

    const successStatuses = [
      'CONFIRMED', 'RECEIVED', 'SETTLED', 'AUTHORIZED',
      'RECEIVED_IN_CASH', 'DEPOSITED', 'DONE', 'PAID', 'PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'
    ];

    const failedEvents: Record<string, string> = {
      PAYMENT_OVERDUE: 'overdue',
      PAYMENT_DELETED: 'cancelled',
      PAYMENT_REFUNDED: 'refunded',
      PAYMENT_CHARGEBACK_REQUESTED: 'failed',
      PAYMENT_REPROVED_BY_RISK_ANALYSIS: 'failed',
      PAYMENT_CREDIT_CARD_CAPTURE_REFUSED: 'failed',
    };

    const isConfirmed = confirmedEvents.includes(event) || successStatuses.includes(currentStatus);

    const externalRef: string =
      payment?.externalReference || body.externalReference || body.payment?.externalReference || '';

    let subscriptionInvoiceId: string | null = null;
    if (externalRef.startsWith('subscription:')) {
      subscriptionInvoiceId = externalRef.split(':')[1] ?? null;
    }

    // Renovacao recorrente: Asaas gera a cobranca (40/14/7d antes, conforme
    // conta) com payment.subscription; fatura local nasce/atualiza aqui,
    // idempotente por asaas_payment_id, vencendo em paid_until.
    const asaasSubscriptionId: string | null = payment?.subscription ?? null;
    if (asaasSubscriptionId && asaasPaymentId && event.startsWith('PAYMENT_')) {
      const companyRef = externalRef.startsWith('company:') ? externalRef.split(':')[1] : null;
      const { data: upserted, error: upsertError } = await supabaseClient.rpc(
        'upsert_asaas_recurring_invoice', {
          _asaas_payment_id: asaasPaymentId,
          _asaas_subscription_id: asaasSubscriptionId,
          _company_id: companyRef,
          _amount: payment?.value ?? null,
          _due_date: payment?.dueDate ?? null,
          _billing_type: payment?.billingType ?? null,
          _invoice_url: payment?.invoiceUrl ?? null,
          _bank_slip_url: payment?.bankSlipUrl ?? null,
          _status: currentStatus,
        });
      if (upsertError) {
        console.error(`[ASAAS_WEBHOOK][${requestId}] upsert recorrente erro:`, upsertError.message);
        return jsonResponse({ error: 'recurring_upsert_failed' }, 500);
      }
      if (upserted?.invoice_id) subscriptionInvoiceId = upserted.invoice_id;
    }
    if (event === 'SUBSCRIPTION_DELETED' || event === 'SUBSCRIPTION_INACTIVATED') {
      const subId = body.subscription?.id ?? asaasSubscriptionId;
      // INACTIVE por fatura vencida e PAUSA nossa, nao cancelamento.
      if (event === 'SUBSCRIPTION_INACTIVATED' && subId) {
        const { data: paused } = await supabaseClient.from('company_subscriptions')
          .select('id').eq('asaas_subscription_id', subId)
          .not('asaas_recurrence_paused_at','is',null).maybeSingle();
        if (paused?.id) return jsonResponse({ success: true, kind: 'subscription_paused_overdue' }, 200);
      }
      if (subId) await supabaseClient.from('company_subscriptions')
        .update({ cancel_at_period_end: true, cancelled_at: new Date().toISOString() })
        .eq('asaas_subscription_id', subId);
      return jsonResponse({ success: true, kind: 'subscription_cancelled' }, 200);
    }

    let isSubscriptionCharge = !!subscriptionInvoiceId;
    if (!isSubscriptionCharge && asaasPaymentId) {
      const { data: linked } = await supabaseClient
        .from('company_invoices')
        .select('id')
        .eq('asaas_payment_id', asaasPaymentId)
        .maybeSingle();
      if (linked?.id) {
        isSubscriptionCharge = true;
        subscriptionInvoiceId = linked.id;
      }
    }

    if (isSubscriptionCharge) {
      console.info(`[ASAAS_WEBHOOK][${requestId}] Cobrança de ASSINATURA | fatura=${subscriptionInvoiceId}`);

      if (isConfirmed) {
        const { data, error } = await supabaseClient.rpc('mark_subscription_invoice_paid_v2', {
          _asaas_payment_id: asaasPaymentId,
          _invoice_id: subscriptionInvoiceId,
          _paid_at: new Date().toISOString(),
        });
        
        if (error) {
          console.error(`[ASAAS_WEBHOOK][${requestId}] mark_paid_v2 erro (fallback v1):`, error.message);
          await supabaseClient.rpc('mark_subscription_invoice_paid', {
            _asaas_payment_id: asaasPaymentId,
            _invoice_id: subscriptionInvoiceId,
            _paid_at: new Date().toISOString(),
          });
          // Mesmo no fallback legado, não liberar o painel antes da criação da senha.
          const { data: pendingInvoice } = await supabaseClient
            .from('company_invoices').select('company_id').eq('id', subscriptionInvoiceId).maybeSingle();
          if (pendingInvoice?.company_id) {
            const { data: ownerLink } = await supabaseClient
              .from('owner_company_confirmations').select('id')
              .eq('company_id', pendingInvoice.company_id).is('confirmed_at', null).maybeSingle();
            if (ownerLink) {
              await supabaseClient.from('companies').update({ status: 'pending_payment' }).eq('id', pendingInvoice.company_id);
              await supabaseClient.from('company_subscriptions')
                .update({ status: 'pending', billing_status: 'active' }).eq('company_id', pendingInvoice.company_id);
            }
          }
        }

        const invoiceIdForChange =
          subscriptionInvoiceId ?? (data as any)?.invoice_id ?? null;
        if (invoiceIdForChange) {
          await supabaseClient.rpc('apply_paid_plan_change', { _invoice_id: invoiceIdForChange });
          await supabaseClient.rpc('apply_paid_email_addon', { _invoice_id: invoiceIdForChange });
          // Upgrade pago via PIX: recorrencia Asaas passa ao novo valor/ciclo.
          try {
            const { data: inv } = await supabaseClient.from('company_invoices')
              .select('company_id,kind,metadata').eq('id', invoiceIdForChange).maybeSingle();
            if (inv?.kind === 'plan_change' && inv.metadata?.new_price) {
              const { data: subRow } = await supabaseClient.from('company_subscriptions')
                .select('asaas_subscription_id').eq('company_id', inv.company_id).maybeSingle();
              const key = (await getGatewayConfig(supabaseClient, 'asaas', 'ASAAS_API_KEY') ?? '').trim();
              if (key && subRow?.asaas_subscription_id) {
                const sandbox = key.includes('hmlg') || !key.startsWith('$aact_');
                const cycle = { monthly:'MONTHLY', quarterly:'QUARTERLY', annual:'YEARLY' }[inv.metadata.billing_period ?? 'monthly'];
                // cycle_upgrade: ciclo novo comeca no pagamento, entao a
                // recorrencia passa a vencer no novo vencimento.
                const isCycleUpgrade = inv.metadata.change_kind === 'cycle_upgrade';
                const nextDueDate = isCycleUpgrade && inv.metadata.new_next_billing_date
                  ? String(inv.metadata.new_next_billing_date).slice(0,10) : undefined;
                await fetch(`${sandbox?'https://sandbox.asaas.com/api/v3':'https://www.asaas.com/api/v3'}/subscriptions/${subRow.asaas_subscription_id}`,
                  { method:'PUT', headers:{access_token:key,'Content-Type':'application/json'},
                    body: JSON.stringify({ value:Number(inv.metadata.new_price), cycle, updatePendingPayments:false,
                      ...(nextDueDate ? { nextDueDate } : {}) }) });
                if (isCycleUpgrade) {
                  // Pendente da recorrencia e do ciclo antigo: exclui no
                  // Asaas p/ nao duplicar (vencida nunca e apagada).
                  const payments = await listSubscriptionPayments(key, subRow.asaas_subscription_id);
                  for (const pay of payments) {
                    if (String(pay.status).toUpperCase() === 'PENDING') {
                      await asaasReq(key, `/payments/${pay.id}`, { method:'DELETE' });
                    }
                  }
                }
              }
            }
          } catch (e) { console.error('[ASAAS_WEBHOOK] sync recorrencia:', (e as Error).message); }
        }

        // Pagou a vencida: reativa recorrencia pausada, proximo ciclo so
        // vence no fim do ciclo pago (sem acumular meses nao usados).
        try {
          const { data: paidInv } = await supabaseClient.from('company_invoices')
            .select('company_id').eq('id', subscriptionInvoiceId).maybeSingle();
          if (paidInv?.company_id) {
            const { data: subRow } = await supabaseClient.from('company_subscriptions')
              .select('id,asaas_subscription_id,paid_until,next_billing_date,asaas_recurrence_paused_at')
              .eq('company_id', paidInv.company_id).maybeSingle();
            const { count: stillOverdue } = await supabaseClient.from('company_invoices')
              .select('id',{count:'exact',head:true}).eq('company_id',paidInv.company_id)
              .eq('status','overdue');
            const key = (await getGatewayConfig(supabaseClient,'asaas','ASAAS_API_KEY') ?? '').trim();
            if (key && subRow?.asaas_subscription_id && subRow.asaas_recurrence_paused_at && !stillOverdue) {
              const next = String(subRow.paid_until || subRow.next_billing_date || '').slice(0,10);
              if (next) {
                await reactivateRecurrence(key, subRow.asaas_subscription_id, next);
                await supabaseClient.from('company_subscriptions').update({
                  asaas_recurrence_paused_at:null, asaas_recurrence_pause_reason:null,
                }).eq('id', subRow.id);
              }
            }
          }
        } catch(e){ console.error('[ASAAS_WEBHOOK] reativar recorrencia:',(e as Error).message); }
        // E-mail 3: confirmação de pagamento, sem link de ativação.
        // E-mail 4: agendado no Resend para 60 segundos depois do e-mail 3.
        try {
          const { data: paidInvoice } = await supabaseClient
            .from('company_invoices').select('company_id, amount').eq('id', subscriptionInvoiceId).maybeSingle();
          if (paidInvoice?.company_id) {
            const { data: company } = await supabaseClient.from('companies')
              .select('id, name, owner_name, owner_email').eq('id', paidInvoice.company_id).maybeSingle();
            const { data: ownerLink } = await supabaseClient.from('owner_company_confirmations')
              .select('id, employee_id, email, confirmation_token, confirmed_at, password_setup_email_sent_at, payment_confirmation_email_sent_at, password_setup_email_scheduled_at')
              .eq('company_id', paidInvoice.company_id).is('confirmed_at', null).maybeSingle();
            const resendKey = (Deno.env.get('RESEND_API_KEY') ?? '').trim();
            const from = (Deno.env.get('BILLING_EMAIL_FROM') || Deno.env.get('CLIENT_ACCESS_EMAIL_FROM') || 'Zailom Booking <atendimento@suport-mail.booking.zailom.com>').trim();
            const siteUrl = (Deno.env.get('SITE_URL') || 'https://booking.zailom.com').replace(/\/$/, '');

            if (company && ownerLink && resendKey) {
              const { data: owner } = ownerLink.employee_id
                ? await supabaseClient.from('employees').select('password_hash').eq('id', ownerLink.employee_id).eq('company_id', paidInvoice.company_id).maybeSingle()
                : { data: null };
              const needsActivation = !String(owner?.password_hash ?? '').trim();

              // Claim atômico: apenas uma entrega concorrente do webhook envia cada mensagem.
              if (!ownerLink.payment_confirmation_email_sent_at) {
                const { data: claim } = await supabaseClient.from('owner_company_confirmations')
                  .update({ payment_confirmation_email_sent_at: new Date().toISOString() })
                  .eq('id', ownerLink.id).is('payment_confirmation_email_sent_at', null).select('id').maybeSingle();
                if (claim?.id) {
                  const response = await fetch('https://api.resend.com/emails', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + resendKey },
                    body: JSON.stringify({
                      from, to: [ownerLink.email || company.owner_email],
                      subject: 'Zailom Booking — pagamento confirmado',
                      html: '<h2>Pagamento confirmado!</h2><p>Olá, ' + (company.owner_name || 'empreendedor') + '.</p><p>O pagamento da empresa <strong>' + company.name + '</strong> foi confirmado com sucesso.</p><p>Em instantes, você receberá outro e-mail com as instruções para criar sua senha e ativar sua conta.</p>',
                    }),
                  });
                  if (!response.ok) {
                    await supabaseClient.from('owner_company_confirmations').update({ payment_confirmation_email_sent_at: null }).eq('id', ownerLink.id);
                    console.error('[ASAAS_WEBHOOK][' + requestId + '] Falha no e-mail de pagamento confirmado:', await response.text());
                  } else {
                    // Agenda o e-mail 4 somente depois que o e-mail 3 foi aceito pelo provedor.
                    if (needsActivation && ownerLink.confirmation_token && !ownerLink.password_setup_email_sent_at && !ownerLink.password_setup_email_scheduled_at) {
                      const { data: scheduleClaim } = await supabaseClient.from('owner_company_confirmations')
                        .update({ password_setup_email_scheduled_at: new Date().toISOString() })
                        .eq('id', ownerLink.id).is('password_setup_email_scheduled_at', null)
                        .is('password_setup_email_sent_at', null).select('id').maybeSingle();
                      if (scheduleClaim?.id) {
                        const setupLink = siteUrl + '/confirmar-empresa?token=' + ownerLink.confirmation_token;
                        const scheduledAt = new Date(Date.now() + 60_000).toISOString();
                        const setupResponse = await fetch('https://api.resend.com/emails', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + resendKey },
                          body: JSON.stringify({
                            from, to: [ownerLink.email || company.owner_email],
                            subject: 'Zailom Booking — ação necessária: crie sua senha e ative sua empresa',
                            scheduled_at: scheduledAt,
                            html: '<h2>Falta apenas ativar sua empresa</h2><p>Olá, ' + (company.owner_name || 'empreendedor') + '.</p><p>O pagamento da empresa <strong>' + company.name + '</strong> já foi confirmado. Agora, crie sua senha empresarial para concluir a ativação e liberar seu acesso.</p><p><a href="' + setupLink + '">Criar minha senha e ativar empresa</a></p>',
                          }),
                        });
                        if (setupResponse.ok) {
                          await supabaseClient.from('owner_company_confirmations')
                            .update({ password_setup_email_sent_at: new Date().toISOString() }).eq('id', ownerLink.id);
                        } else {
                          await supabaseClient.from('owner_company_confirmations')
                            .update({ password_setup_email_scheduled_at: null }).eq('id', ownerLink.id);
                          console.error('[ASAAS_WEBHOOK][' + requestId + '] Falha ao agendar e-mail de ativação:', await setupResponse.text());
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        } catch (activationEmailError) {
          console.error('[ASAAS_WEBHOOK][' + requestId + '] Erro nos e-mails de confirmação/ativação:', activationEmailError);
        }
      } else if (failedEvents[event]) {
        await supabaseClient.rpc('mark_subscription_invoice_status', {
          _asaas_payment_id: asaasPaymentId,
          _status: failedEvents[event],
        });
        if (event === 'PAYMENT_OVERDUE' && asaasSubscriptionId) {
          try {
            const key = (await getGatewayConfig(supabaseClient,'asaas','ASAAS_API_KEY') ?? '').trim();
            if (key) {
              const r = await pauseRecurrenceAndDeleteFuture(key, asaasSubscriptionId);
              if (r.paused) await supabaseClient.from('company_subscriptions').update({
                asaas_recurrence_paused_at:new Date().toISOString(),
                asaas_recurrence_pause_reason:'overdue_invoice',
              }).eq('asaas_subscription_id', asaasSubscriptionId);
              console.info('[ASAAS_WEBHOOK] recorrencia pausada, futuras excluidas:', r.deleted.length);
            }
          } catch(e){ console.error('[ASAAS_WEBHOOK] pausar recorrencia:',(e as Error).message); }
        }
      }
      // Cobranca nova gerada com anterior vencida: pausa e exclui a futura
      // no Asaas (nao fica pendencia no nome do cliente).
      if (event === 'PAYMENT_CREATED' && asaasSubscriptionId) {
        try {
          const key = (await getGatewayConfig(supabaseClient,'asaas','ASAAS_API_KEY') ?? '').trim();
          if (key) {
            const r = await pauseRecurrenceAndDeleteFuture(key, asaasSubscriptionId);
            if (r.paused) await supabaseClient.from('company_subscriptions').update({
              asaas_recurrence_paused_at:new Date().toISOString(),
              asaas_recurrence_pause_reason:'overdue_invoice',
            }).eq('asaas_subscription_id', asaasSubscriptionId);
          }
        } catch(e){ console.error('[ASAAS_WEBHOOK] pausar em PAYMENT_CREATED:',(e as Error).message); }
      }

      return jsonResponse({ success: true, kind: 'subscription' }, 200);
    }

    // Não é assinatura: pagamento de cliente final é recebido pelo
    // Zailom Pay, não pelo Asaas. Evento de agendamento/cliente aqui é
    // ignorado (200 para o Asaas não desativar o webhook), sem tocar em
    // booking_payments nem disparar repasse.
    console.info(`[ASAAS_WEBHOOK][${requestId}] Evento ignorado (não é assinatura): ${event} | Pagamento: ${asaasPaymentId}`)
    return jsonResponse({ success: true, kind: 'ignored', ignored: true }, 200)
  } catch (error) {
    console.error(`[ASAAS_WEBHOOK][${requestId}] Fatal error:`, (error as Error).message, (error as Error).stack)
    // Retornamos 200 OK mesmo em erro fatal para evitar que o Asaas desative o webhook por falhas consecutivas
    return jsonResponse({ error: (error as Error).message, stack: (error as Error).stack, fatal: true }, 200)
  }
})