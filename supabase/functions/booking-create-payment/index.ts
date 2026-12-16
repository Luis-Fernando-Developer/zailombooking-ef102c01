import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  computeZailomPaySplit,
  createZailomPayCharge,
  zailomPayConfigFromEnv,
  ZailomPayError,
} from "../_shared/zailom-pay.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-retry-count, traceparent, tracestate, baggage',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
}

serve(async (req) => {
  // 1. Resposta rápida para preflight CORS
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const supabaseClient = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } }
    )

    // A função é chamada pelo navegador. O preflight não passa pelo verify_jwt da plataforma,
    // então a autenticação do POST é validada aqui.
    const authHeader = req.headers.get('Authorization') ?? ''
    const jwt = authHeader.replace(/^Bearer\s+/i, '').trim()
    const apiKeyHeader = (req.headers.get('apikey') ?? '').trim()
    const serviceRoleKey = (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '').trim()

    // public-api uses a service-role Supabase client to invoke this function.
    // Depending on the Functions client/runtime, the service-role credential can
    // arrive as apikey instead of Authorization. Trust only the exact secret.
    const isTrustedInternalCall = Boolean(
      serviceRoleKey &&
      ((jwt && jwt === serviceRoleKey) || (apiKeyHeader && apiKeyHeader === serviceRoleKey))
    )

    if (!jwt && !isTrustedInternalCall) {
      return new Response(JSON.stringify({ error: 'Sessão não autenticada.' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 401,
      })
    }
    const { data: authData, error: authError } = isTrustedInternalCall
      ? { data: { user: null }, error: null }
      : await supabaseClient.auth.getUser(jwt)

    if (!isTrustedInternalCall && (authError || !authData?.user)) {
      console.error('[BOOKING_PAYMENT] Auth error:', authError?.message)
      return new Response(JSON.stringify({ error: 'Sessão inválida ou expirada.' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 401,
      })
    }

    // 2. Extração do corpo com log básico
    const rawBody = await req.text()
    console.log('[BOOKING_PAYMENT] Request received')
    
    let body
    try {
      body = JSON.parse(rawBody)
    } catch (e) {
      throw new Error('Corpo da requisição inválido')
    }

    const { booking_id, method, payer, amount: bodyAmount, bookingData, hold_id, saved_card_id } = body
    const couponCode = String(body.coupon_code ?? '').trim().toUpperCase() || null

    // --- RESOLUÇÃO DO CONTEXTO ---
    // Online: o booking definitivo ainda não existe. Quando o consumidor
    // envia apenas hold_id, o próprio hold é a fonte de verdade para empresa,
    // cliente, profissional, serviço, data e horário.
    let resolvedBookingId: string | undefined = booking_id || undefined
    let booking: any = null
    let companyId: string | undefined = undefined
    let resolvedBookingData: Record<string, any> | null =
      bookingData && typeof bookingData === 'object' ? { ...(bookingData as Record<string, any>) } : null

    if (resolvedBookingId) {
      const { data: existingBooking, error: bErr } = await supabaseClient
        .from('bookings')
        .select('*, company:companies(*)')
        .eq('id', resolvedBookingId)
        .single()

      if (bErr || !existingBooking) throw new Error('Agendamento não encontrado')
      booking = existingBooking
      companyId = String(existingBooking.company_id)
    } else if (resolvedBookingData) {
      const bd = resolvedBookingData
      const required = ['company_id', 'client_id', 'employee_id', 'booking_date', 'booking_time']
      const missing = required.filter((f) => !bd[f])
      if (missing.length) {
        throw new Error(`bookingData campos obrigatórios faltando: ${missing.join(', ')}`)
      }
      companyId = String(bd.company_id)
    } else if (hold_id) {
      // Contrato público simplificado: hold_id + method é suficiente.
      // O hold já contém todo o contexto necessário para o checkout.
      const { data: hold, error: holdError } = await supabaseClient
        .from('booking_slot_holds')
        .select('id, company_id, employee_id, service_id, client_id, booking_date, booking_time, start_time, end_time, expires_at, status')
        .eq('id', hold_id)
        .maybeSingle();

      if (holdError || !hold) throw new Error('Reserva temporária do horário não encontrada.');
      if (hold.status !== 'active' || new Date(hold.expires_at).getTime() <= Date.now()) {
        throw new Error('O tempo para concluir a reserva acabou. O horário foi liberado.');
      }

      if (!hold.service_id) {
        throw new Error('O serviço da reserva temporária não foi identificado.');
      }

      const { data: service, error: serviceError } = await supabaseClient
        .from('services')
        .select('id, price')
        .eq('id', hold.service_id)
        .eq('company_id', hold.company_id)
        .maybeSingle();

      if (serviceError || !service) {
        throw new Error('Serviço da reserva temporária não encontrado.');
      }

      companyId = String(hold.company_id)
      resolvedBookingData = {
        company_id: hold.company_id,
        client_id: hold.client_id,
        employee_id: hold.employee_id,
        service_id: hold.service_id,
        booking_date: hold.booking_date,
        booking_time: String(hold.booking_time).slice(0, 5),
        start_time: hold.start_time,
        end_time: hold.end_time,
        price: Number(service.price ?? 0),
      }
    } else {
      throw new Error('booking_id, hold_id ou bookingData é obrigatório')
    }

    // Para pagamento online sem booking pré-criado, o hold é obrigatório.
    if (!resolvedBookingId) {
      if (!hold_id) throw new Error('Reserva temporária do horário não encontrada.');

      const { data: hold, error: holdError } = await supabaseClient
        .from('booking_slot_holds')
        .select('id, company_id, employee_id, service_id, client_id, booking_date, booking_time, start_time, end_time, expires_at, status')
        .eq('id', hold_id)
        .maybeSingle();

      if (holdError || !hold) throw new Error('Reserva temporária do horário não encontrada.');
      if (hold.status !== 'active' || new Date(hold.expires_at).getTime() <= Date.now()) {
        throw new Error('O tempo para concluir a reserva acabou. O horário foi liberado.');
      }
      if (
        String(hold.company_id) !== String(companyId) ||
        String(hold.employee_id) !== String(resolvedBookingData?.employee_id) ||
        String(hold.client_id) !== String(resolvedBookingData?.client_id) ||
        String(hold.booking_date) !== String(resolvedBookingData?.booking_date) ||
        String(hold.booking_time).slice(0, 5) !== String(resolvedBookingData?.booking_time).slice(0, 5)
      ) {
        throw new Error('Reserva temporária não corresponde aos dados deste agendamento.');
      }

      const { data: holdClient } = await supabaseClient
        .from('clients')
        .select('id')
        .eq('id', hold.client_id)
        .eq('company_id', companyId)
        .maybeSingle();

      if (!isTrustedInternalCall) {
        // Em chamadas diretas do navegador, o hold precisa pertencer ao usuário autenticado.
        const { data: authenticatedHoldClient } = await supabaseClient
          .from('clients')
          .select('id')
          .eq('id', hold.client_id)
          .eq('company_id', companyId)
          .eq('user_id', authData?.user?.id ?? '')
          .maybeSingle();
        if (!authenticatedHoldClient) throw new Error('Reserva temporária não pertence ao cliente autenticado.');
      } else if (!holdClient) {
        throw new Error('Cliente da reserva temporária não encontrado.');
      }
    }

    // O checkout web envia payer explicitamente. O Agent/API pode enviar apenas
    // booking_id; nesse caso, resolve os dados do pagador pelo cliente do agendamento.
    let resolvedPayer = payer && typeof payer === 'object' ? { ...payer } : {}
    const payerClientId = booking?.client_id ?? resolvedBookingData?.client_id ?? null
    if (payerClientId) {
      const { data: clientRow } = await supabaseClient
        .from('clients')
        .select('id,name,email,phone,cpf')
        .eq('id', payerClientId)
        .eq('company_id', companyId)
        .maybeSingle()

      if (clientRow) {
        resolvedPayer = {
          name: resolvedPayer.name || clientRow.name || 'Cliente',
          email: resolvedPayer.email || clientRow.email || undefined,
          phone: resolvedPayer.phone || clientRow.phone || undefined,
          cpf_cnpj: resolvedPayer.cpf_cnpj || clientRow.cpf || undefined,
        }
      }
    }
    const paymentMethod = String(method || 'PIX').trim().toUpperCase()
    const normalizedMethod = paymentMethod === 'PIX' ? 'PIX'
      : paymentMethod === 'CREDIT_CARD' ? 'CREDIT_CARD'
      : paymentMethod === 'DEBIT_CARD' ? 'DEBIT_CARD'
      : paymentMethod === 'BOLETO' ? 'BOLETO'
      : paymentMethod

    // A cobrança precisa de um cliente identificável no Zailom Pay. Se o Agent
    // não enviou payer, não falha com TypeError: usa o cliente do booking.
    if (!resolvedPayer.name && !resolvedPayer.email && !resolvedPayer.phone && !resolvedPayer.cpf_cnpj) {
      throw new Error('Dados do cliente não encontrados para gerar o pagamento.')
    }

    // 3. Buscar configurações de pagamento
    const { data: settings, error: sErr } = await supabaseClient
      .from('company_payment_settings')
      .select('*')
      .eq('company_id', companyId)
      .single()

    if (sErr || !settings) throw new Error('Configurações de pagamento não encontradas')

    // 4. Pagamento online é sempre pelo Zailom Pay (decisão de Luis,
    // 2026-12-16): não há gateway direto da empresa nem do autônomo, e a
    // assinatura da empresa continua no Asaas sem passar por aqui.
    // payment_mode 'none' (ou ausente) = checkout online desativado;
    // qualquer outro valor ('zailom_pay') liga a cobrança pelo Pay.
    if (!settings.payment_mode || settings.payment_mode === 'none') {
      throw new Error('O pagamento online está desativado para esta empresa. Nenhum pagamento foi gerado; combine o pagamento diretamente com a empresa.')
    }
    if (saved_card_id) {
      throw new Error('Cartão salvo não está disponível no pagamento pelo Zailom Pay. Escolha PIX, cartão ou boleto sem cartão salvo.')
    }
    const targetEmployeeId = booking?.employee_id ?? (resolvedBookingData?.employee_id ? String(resolvedBookingData.employee_id) : null)

    // Identificador interno estável para reconciliar o pagamento com o Zailom Pay.
    const paymentReference = `booking-${crypto.randomUUID()}`
    const configuredOrigin = Deno.env.get('PUBLIC_APP_URL') || 'https://booking.zailom.com'
    const origin = configuredOrigin
    const bookingAmount = Number(booking?.total_price ?? booking?.price ?? resolvedBookingData?.price ?? 0)
    let originalAmount = Number(bodyAmount || bookingAmount || 0)
    let amount = originalAmount
    let couponDiscountAmount = 0
    let couponReservationToken: string | null = null

    // O banco calcula e reserva o cupom usando o preço cadastrado, não o valor do navegador.
    if (couponCode) {
      if (booking?.id) throw new Error('Aplique o cupom antes de registrar o agendamento. Cupons não podem ser adicionados a um agendamento já criado.')
      if (!resolvedBookingData || !companyId) throw new Error('Dados do agendamento insuficientes para validar o cupom.')
      const serviceId = resolvedBookingData.service_id ? String(resolvedBookingData.service_id) : null
      const comboId = resolvedBookingData.combo_id ? String(resolvedBookingData.combo_id) : null
      const { data: couponQuote, error: couponError } = await supabaseClient.rpc('reserve_company_service_coupon', {
        p_company_id: companyId, p_code: couponCode, p_service_id: serviceId, p_combo_id: comboId,
      })
      if (couponError || !couponQuote) throw new Error(couponError?.message || 'Não foi possível validar este cupom.')
      originalAmount = Number(couponQuote.original_amount)
      couponDiscountAmount = Number(couponQuote.discount_amount)
      amount = Number(couponQuote.discounted_amount)
      couponReservationToken = String(couponQuote.checkout_token)
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      if (couponReservationToken) await supabaseClient.from('company_service_coupon_redemptions').update({ status: 'cancelled' }).eq('checkout_token', couponReservationToken)
      throw new Error(`O valor do agendamento (${amount}) é inválido para processar o pagamento.`)
    }

    const selectedMethod = ['PIX', 'CREDIT_CARD', 'DEBIT_CARD', 'BOLETO'].includes(normalizedMethod)
      ? normalizedMethod
      : 'PIX'
    const paymentMeta = {
      booking_id: booking?.id ?? null,
      company_id: companyId,
      client_id: booking?.client_id ?? resolvedBookingData?.client_id ?? null,
      employee_id: booking?.employee_id ?? resolvedBookingData?.employee_id ?? null,
      service_id: booking?.service_id ?? resolvedBookingData?.service_id ?? null,
      combo_id: resolvedBookingData?.combo_id ?? null,
      hold_id: hold_id ?? null,
      reward_payment: Boolean(resolvedBookingData?.reward_id),
      booking_data: resolvedBookingData ?? bookingData ?? null,
      external_reference: paymentReference,
      coupon_code: couponCode,
      original_amount: couponCode ? originalAmount : null,
      coupon_discount_amount: couponCode ? couponDiscountAmount : null,
    }

    let paymentResult: any
    let pixInfo: Record<string, unknown> = {}
    let invoiceUrl: string | null = null
    let bankSlipUrl: string | null = null
    // Divisão combinada quando quem recebe é o Zailom Pay (2287). Fica
    // gravada no metadata do pagamento para o webhook registrar o repasse
    // exatamente como foi combinado na cobrança, sem recalcular depois.
    let zailomPaySplit: Record<string, unknown> | null = null
    try {
      // Pagamentos dos clientes pelo Zailom Pay (decisão de Luis,
      // 2026-12-16). A assinatura da empresa continua no Asaas e não
      // passa por aqui. Contrato: docs/zailom-pay-contrato.md.
      const payConfig = zailomPayConfigFromEnv((name) => Deno.env.get(name))
      if (!payConfig) throw new ZailomPayError('O recebimento pelo Zailom Pay ainda não está configurado no servidor. Nenhum pagamento foi confirmado.', 503, 'zailom_pay_not_configured')
      const companyAccountId = String(settings.zailom_pay_account_id || '').trim() || null
      const companyPixKey = String(settings.zailom_pay_pix_key || '').trim() || null
      if (!companyAccountId && !companyPixKey) throw new Error('Esta empresa recebe pelo Zailom Pay, mas ainda não cadastrou a chave PIX de recebimento nas configurações. É só inserir a chave PIX, sem conta em gateway.')

      // Parte do autônomo só existe para profissional autônomo; funcionário
      // fixo não tem repasse, a divisão é empresa x taxa da Zailom.
      let autonomousSharePct: number | null = null
      let autonomousAccountId: string | null = null
      let autonomousPixKey: string | null = null
      if (targetEmployeeId) {
        const { data: empRow } = await supabaseClient
          .from('employees')
          .select('employee_type')
          .eq('id', targetEmployeeId)
          .maybeSingle()
        if (empRow?.employee_type === 'autonomo') {
          autonomousSharePct = Number(settings.autonomous_share_pct ?? 95)
          const { data: eps } = await supabaseClient
            .from('employee_payment_settings')
            .select('zailom_pay_account_id, pix_key')
            .eq('employee_id', targetEmployeeId)
            .maybeSingle()
          autonomousAccountId = String(eps?.zailom_pay_account_id || '').trim() || null
          autonomousPixKey = String(eps?.pix_key || '').trim() || null
          if (autonomousSharePct > 0 && !autonomousAccountId && !autonomousPixKey) {
            throw new Error('O profissional autônomo ainda não cadastrou a chave PIX de recebimento dele, então a parte dele não tem para onde ir. Peça para ele cadastrar a chave PIX antes de cobrar pelo Zailom Pay.')
          }
        }
      }

      const { data: feeRule } = await supabaseClient
        .from('wallet_zailom_fee_rules')
        .select('fee_pct, fee_fixed, base, active')
        .eq('company_id', companyId)
        .maybeSingle()
      const split = computeZailomPaySplit({
        total: amount,
        autonomousSharePct,
        feeRule: feeRule ?? null,
      })
      zailomPaySplit = { ...split, company_account_id: companyAccountId, autonomous_account_id: autonomousAccountId, company_pix_key: companyPixKey, autonomous_pix_key: autonomousPixKey }

      const charge = await createZailomPayCharge(payConfig, {
        externalReference: paymentReference,
        amount,
        method: selectedMethod,
        description: `Agendamento online ${paymentReference}`,
        payer: {
          name: resolvedPayer.name || 'Cliente',
          email: resolvedPayer.email,
          phone: resolvedPayer.phone,
          cpf_cnpj: resolvedPayer.cpf_cnpj,
        },
        companyAccountId,
        autonomousAccountId,
        companyPixKey,
        autonomousPixKey,
        split,
        returnUrl: origin,
        metadata: paymentMeta,
      })
      paymentResult = { id: charge.id, status: charge.status }
      invoiceUrl = charge.checkout_url
      bankSlipUrl = charge.bank_slip_url
      if (charge.pix_qr_code || charge.pix_payload) {
        pixInfo = { pix_qr_code: charge.pix_qr_code, pix_payload: charge.pix_payload }
      }
      if (selectedMethod !== 'PIX' && !invoiceUrl) {
        throw new ZailomPayError('O Zailom Pay não retornou o link de checkout.', 503, 'zailom_pay_bad_response')
      }
    } catch (paymentError) {
      if (couponReservationToken) {
        await supabaseClient.from('company_service_coupon_redemptions').update({ status: 'cancelled' }).eq('checkout_token', couponReservationToken).eq('status', 'reserved')
      }
      throw paymentError
    }

    const billingType = selectedMethod
    console.log(`[BOOKING_PAYMENT] Provider=zailom_pay method=${billingType} amount=${amount} coupon=${couponCode ?? 'none'}`)
    const responseData = {
      payment: {
        id: paymentResult.id,
        provider: 'zailom_pay',
        method: billingType,
        amount,
        original_amount: couponCode ? originalAmount : amount,
        coupon_discount_amount: couponCode ? couponDiscountAmount : 0,
        coupon_code: couponCode,
        external_reference: paymentReference,
        invoice_url: invoiceUrl,
        bank_slip_url: bankSlipUrl,
        ...pixInfo
      }
    }

    if (couponReservationToken) {
      const { error: finalizeError } = await supabaseClient.rpc('finalize_company_service_coupon', {
        p_checkout_token: couponReservationToken,
        p_provider_payment_id: String(paymentResult.id),
      })
      if (finalizeError) {
        console.error('[BOOKING_PAYMENT] Falha ao vincular cupom ao pagamento:', finalizeError.message)
      }
    }

    // Gravar no banco
    const { error: dbErr } = await supabaseClient.from('booking_payments').insert({
      booking_id: booking?.id ?? null,
      company_id: companyId,
      provider_payment_id: String(paymentResult.id),
      provider: 'zailom_pay',
      amount,
      status: 'pending',
      method: billingType,
      payment_data: responseData.payment,
      metadata: {
        booking_data: resolvedBookingData ?? bookingData ?? null,
        company_id: companyId,
        client_id: booking?.client_id ?? resolvedBookingData?.client_id ?? null,
        employee_id: booking?.employee_id ?? resolvedBookingData?.employee_id ?? null,
        combo_id: resolvedBookingData?.combo_id ?? null,
        hold_id: hold_id ?? null,
        external_reference: paymentReference,
        // Só no Zailom Pay: divisão combinada na cobrança (empresa /
        // autônomo / taxa), para o webhook registrar o repasse igual.
        zailom_pay_split: zailomPaySplit,
        coupon_code: couponCode,
        original_amount: couponCode ? originalAmount : null,
        coupon_discount_amount: couponCode ? couponDiscountAmount : null,
      }
    })

    if (dbErr) {
      console.error('[BOOKING_PAYMENT] DB Insert Error:', dbErr.message)
      // Não falha a requisição se a cobrança no Zailom Pay foi criada, mas tenta logar o erro
    } else if (booking?.id) {
      fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/notify-booking-event`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
          'apikey': Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
        },
        body: JSON.stringify({ booking_id: booking.id, event_key: 'payment_pending' }),
      }).catch((e) => console.warn('[BOOKING_PAYMENT] payment_pending notification failed:', e?.message ?? e))
    }

    return new Response(JSON.stringify(responseData), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 200,
    })

  } catch (error: any) {
    console.error('[BOOKING_PAYMENT] Error:', error.message)
    
    const status = typeof error.status === 'number'
      ? error.status
      : /unauthorized|invalid api key|access denied|autorização falhou/i.test(error.message) ? 401 : 400
    const message = error.message

    return new Response(JSON.stringify({ error: message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status,
    })
  }
})




