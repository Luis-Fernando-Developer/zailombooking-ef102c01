import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  assertZailomPayChargeUsable,
  computeZailomPaySplit,
  containsSensitiveCardData,
  createZailomPayCharge,
  getZailomPayCharge,
  listZailomPayCustomerCards,
  validateZailomPayCardInput,
  localExternalReference,
  mapZailomPayStatus,
  recipientGateError,
  zailomPayChargeMismatch,
  zailomPayConfigFromEnv,
  ZailomPayError,
} from "../_shared/zailom-pay.ts"
import { applyZailomPayStatus } from "../_shared/zailom-pay-apply.ts"

// Erro com mensagem segura para mostrar ao cliente. Qualquer outro erro
// vira mensagem genérica na resposta (detalhe só no log do servidor).
class UserError extends Error {
  status: number
  constructor(message: string, status = 400) { super(message); this.status = status }
}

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
      throw new UserError('Corpo da requisição inválido.')
    }

    // amount do corpo é ignorado de propósito: o valor cobrado vem sempre do
    // banco (agendamento/serviço/combo/cupom), nunca do navegador.
    // PAN/CVV nunca entram no Booking: cartão chega só como token do
    // Tokenizer (navegador) ou card_id salvo no Pay. Corpo com número/CVV
    // (incl. formato antigo do Asaas) é recusado sem registrar o conteúdo.
    if (containsSensitiveCardData(body)) {
      throw new UserError('Os dados do cartão não devem ser enviados ao sistema. Atualize a página e tente novamente.')
    }
    const { booking_id, method, payer, bookingData, hold_id, saved_card_id } = body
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
    let holdRow: any = null

    if (resolvedBookingId) {
      const { data: existingBooking, error: bErr } = await supabaseClient
        .from('bookings')
        .select('*, company:companies(*)')
        .eq('id', resolvedBookingId)
        .single()

      if (bErr) { console.error('[BOOKING_PAYMENT] Booking lookup error:', bErr.message); throw new Error('booking_lookup_failed') }
      if (!existingBooking) throw new UserError('Agendamento não encontrado.', 404)
      booking = existingBooking
      companyId = String(existingBooking.company_id)
      if (!isTrustedInternalCall) {
        // Só o cliente dono do agendamento (ou funcionário da empresa) pode
        // gerar cobrança para ele.
        const userId = authData?.user?.id ?? ''
        const [{ data: ownerClient }, { data: staffRow }] = await Promise.all([
          supabaseClient.from('clients').select('id')
            .eq('id', existingBooking.client_id).eq('company_id', companyId).eq('user_id', userId).maybeSingle(),
          supabaseClient.from('employees').select('id')
            .eq('company_id', companyId).eq('user_id', userId).maybeSingle(),
        ])
        if (!ownerClient && !staffRow) throw new UserError('Agendamento não encontrado.', 404)
      }
    } else if (resolvedBookingData) {
      const bd = resolvedBookingData
      const required = ['company_id', 'client_id', 'employee_id', 'booking_date', 'booking_time']
      const missing = required.filter((f) => !bd[f])
      if (missing.length) {
        throw new UserError('Dados do agendamento incompletos para gerar o pagamento.')
      }
      companyId = String(bd.company_id)
    } else if (hold_id) {
      // Contrato público simplificado: hold_id + method é suficiente.
      // O hold já contém todo o contexto necessário para o checkout.
      const { data: hold, error: holdError } = await supabaseClient
        .from('booking_slot_holds')
        .select('id, company_id, employee_id, service_id, combo_id, client_id, booking_date, booking_time, start_time, end_time, expires_at, status')
        .eq('id', hold_id)
        .maybeSingle();

      if (holdError || !hold) throw new UserError('Reserva temporária do horário não encontrada.');
      if (hold.status !== 'active' || new Date(hold.expires_at).getTime() <= Date.now()) {
        throw new UserError('O tempo para concluir a reserva acabou. O horário foi liberado.');
      }
      holdRow = hold

      if (!hold.service_id) {
        throw new UserError('O serviço da reserva temporária não foi identificado.');
      }

      const { data: service, error: serviceError } = await supabaseClient
        .from('services')
        .select('id, price')
        .eq('id', hold.service_id)
        .eq('company_id', hold.company_id)
        .maybeSingle();

      if (serviceError || !service) {
        throw new UserError('Serviço da reserva temporária não encontrado.');
      }

      companyId = String(hold.company_id)
      resolvedBookingData = {
        company_id: hold.company_id,
        client_id: hold.client_id,
        employee_id: hold.employee_id,
        service_id: hold.combo_id ? null : hold.service_id,
        combo_id: hold.combo_id ?? null,
        booking_date: hold.booking_date,
        booking_time: String(hold.booking_time).slice(0, 5),
        start_time: hold.start_time,
        end_time: hold.end_time,
        price: Number(service.price ?? 0),
      }
    } else {
      throw new UserError('Dados do agendamento incompletos para gerar o pagamento.')
    }

    // Para pagamento online sem booking pré-criado, o hold é obrigatório.
    if (!resolvedBookingId) {
      if (!hold_id) throw new UserError('Reserva temporária do horário não encontrada.');

      const { data: hold, error: holdError } = await supabaseClient
        .from('booking_slot_holds')
        .select('id, company_id, employee_id, service_id, combo_id, client_id, booking_date, booking_time, start_time, end_time, expires_at, status')
        .eq('id', hold_id)
        .maybeSingle();

      if (holdError || !hold) throw new UserError('Reserva temporária do horário não encontrada.');
      if (hold.status !== 'active' || new Date(hold.expires_at).getTime() <= Date.now()) {
        throw new UserError('O tempo para concluir a reserva acabou. O horário foi liberado.');
      }
      holdRow = hold
      if (hold.combo_id && resolvedBookingData && !resolvedBookingData.combo_id) {
        resolvedBookingData.combo_id = hold.combo_id
        resolvedBookingData.service_id = null
      }
      // Combo escolhido na landing precisa morar no hold (2409): sem isso
      // a conversão cobrava/convertia só o 1º serviço e o pagamento pago
      // podia virar órfão. Grava antes de cobrar; divergência não cobra.
      const bodyComboId = resolvedBookingData?.combo_id ? String(resolvedBookingData.combo_id) : null
      if (bodyComboId && hold.combo_id && String(hold.combo_id) !== bodyComboId) {
        throw new UserError('A reserva temporária não corresponde ao combo escolhido. Escolha o horário novamente.', 409)
      }
      if (bodyComboId && !hold.combo_id) {
        const { error: comboHoldError } = await supabaseClient
          .from('booking_slot_holds')
          .update({ combo_id: bodyComboId, updated_at: new Date().toISOString() })
          .eq('id', hold.id)
          .eq('company_id', companyId)
          .eq('status', 'active')
        if (comboHoldError) {
          console.error('[BOOKING_PAYMENT] Hold combo update error:', comboHoldError.message)
          throw new UserError('Não foi possível registrar o combo nesta reserva. Nenhuma cobrança foi gerada; tente novamente em instantes.', 503)
        }
        holdRow = { ...hold, combo_id: bodyComboId }
      }
      if (
        String(hold.company_id) !== String(companyId) ||
        String(hold.employee_id) !== String(resolvedBookingData?.employee_id) ||
        String(hold.client_id) !== String(resolvedBookingData?.client_id) ||
        String(hold.booking_date) !== String(resolvedBookingData?.booking_date) ||
        String(hold.booking_time).slice(0, 5) !== String(resolvedBookingData?.booking_time).slice(0, 5)
      ) {
        throw new UserError('Reserva temporária não corresponde aos dados deste agendamento.');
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
        if (!authenticatedHoldClient) throw new UserError('Reserva temporária não pertence ao cliente autenticado.', 403);
      } else if (!holdClient) {
        throw new UserError('Cliente da reserva temporária não encontrado.');
      }
    }

    // Suspensão/limite: pagamento online bloqueado no servidor, sem vazar motivo.
    const { data: bookingGate, error: bookingGateError } = await supabaseClient.rpc('public_booking_gate', { _company_id: companyId })
    if (bookingGateError || bookingGate?.allowed !== true) {
      // Gate unico: public_booking_gate (liberacao manual/trial/gratis conta).
      // Nenhuma trava paralela por paid_until/fatura aqui: duplicar a regra
      // na funcao ja barrou empresa liberada manualmente (31/12).
      console.error('[BOOKING_PAYMENT] Gate recusou:', JSON.stringify({
        company_id: companyId, allowed: bookingGate?.allowed ?? null,
        reason: bookingGate?.reason ?? null, rpc_error: bookingGateError?.message ?? null,
      }))
      const gateErr = new UserError(bookingGate?.message || 'Não temos datas disponíveis no momento.', 409)
      ;(gateErr as any).code = bookingGateError ? 'booking_gate_rpc_failed' : 'booking_gate_denied'
      throw gateErr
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
    const KNOWN_METHODS = ['PIX', 'CREDIT_CARD', 'DEBIT_CARD', 'BOLETO']
    if (!KNOWN_METHODS.includes(paymentMethod)) {
      throw new UserError('Método de pagamento inválido. Escolha PIX, cartão de crédito, cartão de débito ou boleto.')
    }
    const normalizedMethod = paymentMethod

    // A cobrança precisa de um cliente identificável no Zailom Pay. Se o Agent
    // não enviou payer, não falha com TypeError: usa o cliente do booking.
    if (!resolvedPayer.name && !resolvedPayer.email && !resolvedPayer.phone && !resolvedPayer.cpf_cnpj) {
      throw new UserError('Dados do cliente não encontrados para gerar o pagamento.')
    }

    // 3. Buscar configurações de pagamento
    const { data: settings, error: sErr } = await supabaseClient
      .from('company_payment_settings')
      .select('*')
      .eq('company_id', companyId)
      .single()

    if (sErr) { console.error('[BOOKING_PAYMENT] Settings lookup error:', sErr.message); throw new Error('settings_lookup_failed') }
    if (!settings) throw new UserError('Configurações de pagamento não encontradas para esta empresa.')

    // 4. Pagamento online é sempre pelo Zailom Pay (decisão de Luis,
    // 2026-12-16): não há gateway direto da empresa nem do autônomo, e a
    // assinatura da empresa continua no Asaas sem passar por aqui.
    // payment_mode 'none' (ou ausente) = checkout online desativado;
    // qualquer outro valor ('zailom_pay') liga a cobrança pelo Pay.
    if (settings.payment_mode && settings.payment_mode !== 'none' &&
        (!settings.wallet_public_code || !settings.online_wallet_code ||
         String(settings.online_wallet_code).toUpperCase() !== String(settings.wallet_public_code).toUpperCase())) {
      throw new UserError('Pagamentos online bloqueados: o código vinculado em Configurações não confere com a carteira desta empresa. Nenhum pagamento foi gerado.')
    }
    if (!settings.payment_mode || settings.payment_mode === 'none') {
      throw new UserError('O pagamento online está desativado para esta empresa. Nenhum pagamento foi gerado; combine o pagamento diretamente com a empresa.')
    }
    // accepted_methods vale no servidor, não só na tela: método desligado
    // pela empresa é recusado mesmo se o navegador pedir.
    const METHOD_SETTING_KEY: Record<string, string> = {
      PIX: 'pix', CREDIT_CARD: 'credit_card', DEBIT_CARD: 'debit_card', BOLETO: 'boleto',
    }
    const acceptedMethods = (settings.accepted_methods && typeof settings.accepted_methods === 'object')
      ? settings.accepted_methods
      : { pix: true, credit_card: true, debit_card: true, boleto: false }
    if (acceptedMethods[METHOD_SETTING_KEY[normalizedMethod]] !== true) {
      throw new UserError('Este método de pagamento não é aceito por esta empresa. Escolha outro método.')
    }
    const selectedMethod = normalizedMethod
    // Cartão tokenizado/salvo: external_customer_id é sempre o usuário
    // autenticado da sessão (valor do corpo é ignorado). Chamada interna
    // confiável (public-api) não paga com cartão do cliente.
    const cardInput = validateZailomPayCardInput({
      card: body.card ?? null,
      legacySavedCardId: saved_card_id ?? null,
      method: selectedMethod,
      externalCustomerId: isTrustedInternalCall ? null : (authData?.user?.id ?? null),
    })
    const targetEmployeeId = booking?.employee_id ?? (resolvedBookingData?.employee_id ? String(resolvedBookingData.employee_id) : null)

    const configuredOrigin = Deno.env.get('PUBLIC_APP_URL') || 'https://booking.zailom.com'
    const origin = configuredOrigin

    // Idempotência: já existe cobrança pendente (ou confirmada) para este
    // hold/agendamento? Devolve a mesma, com os campos de checkout salvos,
    // em vez de criar outra e cobrar o cliente duas vezes. Vale mesmo se
    // o retry pedir outro método: o diálogo mostra o método da cobrança
    // existente. Cobrança cancelada/falha não é reutilizada.
    {
      let existingQuery = supabaseClient
        .from('booking_payments')
        .select('id, booking_id, company_id, provider_payment_id, amount, status, method, payment_data, external_reference, metadata, created_at')
        .eq('provider', 'zailom_pay')
        .eq('company_id', companyId)
        .in('status', ['pending', 'confirmed', 'paid', 'received'])
      if (booking?.id && hold_id) {
        // Cobrança do hold ainda não vinculada ao agendamento também conta.
        const safe = (v: unknown) => String(v).replace(/[^a-zA-Z0-9-]/g, '')
        existingQuery = existingQuery.or(
          `booking_id.eq.${safe(booking.id)},metadata->>hold_id.eq.${safe(hold_id)}`,
        )
      } else if (booking?.id) {
        existingQuery = existingQuery.eq('booking_id', booking.id)
      } else {
        existingQuery = existingQuery.eq('metadata->>hold_id', String(hold_id))
      }
      const { data: existingRows, error: existingError } = await existingQuery
        .order('created_at', { ascending: false })
        .limit(1)
      if (existingError) {
        // Sem conseguir conferir, não cria cobrança nova no escuro.
        console.error('[BOOKING_PAYMENT] Existing payment lookup error:', existingError.message)
        throw new Error('existing_payment_lookup_failed')
      }
      const existing = existingRows?.[0]
      if (existing) {
        const saved = (existing.payment_data && typeof existing.payment_data === 'object')
          ? { ...existing.payment_data } : {}
        const existingStatus = String(existing.status || 'pending').toLowerCase()
        const payment: Record<string, any> = {
          ...saved,
          id: String(existing.provider_payment_id ?? saved.id ?? ''),
          provider: 'zailom_pay',
          method: existing.method ?? saved.method ?? selectedMethod,
          amount: Number(existing.amount ?? saved.amount ?? 0),
          status: ['confirmed', 'paid', 'received'].includes(existingStatus) ? 'confirmed' : 'pending',
          external_reference: localExternalReference(existing) ?? saved.external_reference ?? null,
          invoice_url: saved.invoice_url ?? null,
          bank_slip_url: saved.bank_slip_url ?? null,
          pix_qr_code: saved.pix_qr_code ?? null,
          pix_payload: saved.pix_payload ?? null,
        }
        if (payment.status === 'pending') {
          const usable = payment.method === 'PIX'
            ? Boolean(payment.pix_qr_code || payment.pix_payload || payment.invoice_url)
            : payment.method === 'BOLETO'
              ? Boolean(payment.bank_slip_url || payment.invoice_url)
              : Boolean(payment.invoice_url)
          if (!usable) {
            // Campos de checkout não salvos (registro antigo): busca no Pay
            // e atualiza o registro antes de devolver ao cliente.
            try {
              const payConfig = zailomPayConfigFromEnv((name) => Deno.env.get(name))
              if (!payConfig) throw new Error('zailom_pay_not_configured')
              const charge = await getZailomPayCharge(payConfig, payment.id)
              const mismatch = zailomPayChargeMismatch(charge, {
                amount: payment.amount,
                externalReference: payment.external_reference,
              })
              if (mismatch) throw new Error(`charge_mismatch:${mismatch}`)
              assertZailomPayChargeUsable(charge, payment.method)
              payment.invoice_url = charge.checkout_url
              payment.bank_slip_url = charge.bank_slip_url
              payment.pix_qr_code = charge.pix_qr_code
              payment.pix_payload = charge.pix_payload
              const { error: refreshError } = await supabaseClient
                .from('booking_payments')
                .update({ payment_data: payment })
                .eq('id', existing.id)
              if (refreshError) console.error('[BOOKING_PAYMENT] Checkout refresh save error:', refreshError.message)
            } catch (refreshError: any) {
              console.error('[BOOKING_PAYMENT] Checkout refresh error:', refreshError?.message)
              throw new UserError('Já existe uma cobrança para este agendamento, mas não foi possível recuperar os dados para pagar agora. Não pague outra cobrança; tente novamente em instantes.', 503)
            }
          }
        }
        return new Response(JSON.stringify({ payment, reused: true }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          status: 200,
        })
      }
    }

    // Valor autoritativo do banco: agendamento existente usa o total dele;
    // checkout novo usa o preço cadastrado do combo ou do serviço do hold.
    // O amount do corpo e o price do bookingData são ignorados.
    const comboId = resolvedBookingData?.combo_id ? String(resolvedBookingData.combo_id) : null
    const serviceId = holdRow?.service_id
      ? String(holdRow.service_id)
      : (resolvedBookingData?.service_id ? String(resolvedBookingData.service_id) : null)
    let originalAmount = 0
    if (booking?.id) {
      originalAmount = Number(booking.total_price ?? booking.price ?? 0)
    } else if (comboId) {
      const { data: combo, error: comboError } = await supabaseClient
        .from('service_combos')
        .select('*')
        .eq('id', comboId)
        .eq('company_id', companyId)
        .maybeSingle()
      if (comboError) { console.error('[BOOKING_PAYMENT] Combo lookup error:', comboError.message); throw new Error('combo_lookup_failed') }
      if (!combo) throw new UserError('Combo não encontrado para esta empresa.')
      originalAmount = Number(combo.price ?? combo.combo_price ?? 0)
    } else if (serviceId) {
      const { data: service, error: serviceError } = await supabaseClient
        .from('services')
        .select('id, price')
        .eq('id', serviceId)
        .eq('company_id', companyId)
        .maybeSingle()
      if (serviceError) { console.error('[BOOKING_PAYMENT] Service lookup error:', serviceError.message); throw new Error('service_lookup_failed') }
      if (!service) throw new UserError('Serviço não encontrado para esta empresa.')
      originalAmount = Number(service.price ?? 0)
    } else {
      throw new UserError('Serviço do agendamento não identificado para gerar o pagamento.')
    }
    let amount = originalAmount
    let couponDiscountAmount = 0
    let couponReservationToken: string | null = null

    // O banco calcula e reserva o cupom usando o preço cadastrado, não o valor do navegador.
    if (couponCode) {
      if (booking?.id) throw new UserError('Aplique o cupom antes de registrar o agendamento. Cupons não podem ser adicionados a um agendamento já criado.')
      if (!resolvedBookingData || !companyId) throw new UserError('Dados do agendamento insuficientes para validar o cupom.')
      const { data: couponQuote, error: couponError } = await supabaseClient.rpc('reserve_company_service_coupon', {
        p_company_id: companyId, p_code: couponCode,
        p_service_id: comboId ? null : serviceId, p_combo_id: comboId,
      })
      if (couponError || !couponQuote) {
        console.error('[BOOKING_PAYMENT] Coupon reserve error:', couponError?.message)
        throw new UserError('Não foi possível validar este cupom. Confira o código e tente novamente.')
      }
      originalAmount = Number(couponQuote.original_amount)
      couponDiscountAmount = Number(couponQuote.discount_amount)
      amount = Number(couponQuote.discounted_amount)
      couponReservationToken = String(couponQuote.checkout_token)
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      if (couponReservationToken) await supabaseClient.from('company_service_coupon_redemptions').update({ status: 'cancelled' }).eq('checkout_token', couponReservationToken)
      throw new UserError('O valor deste agendamento é inválido para processar o pagamento online.')
    }
    amount = Math.round(amount * 100) / 100
    originalAmount = Math.round(originalAmount * 100) / 100

    // Referência estável e idempotente: mesmo hold/agendamento + método +
    // valor (+ cupom) gera a mesma referência em qualquer retry, e o Pay
    // devolve a mesma cobrança pela Idempotency-Key.
    const referenceBase = String(booking?.id ?? hold_id)
    // Cartão diferente = tentativa diferente (recusa de um cartão não trava
    // o outro na idempotência); mesmo cartão/token mantém a referência.
    let cardReferenceSuffix = ''
    if (cardInput?.card_id) {
      cardReferenceSuffix = `-card-${cardInput.card_id.replace(/[^a-zA-Z0-9]/g, '').slice(-12).toLowerCase()}`
    } else if (cardInput?.token) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cardInput.token))
      cardReferenceSuffix = `-tok-${Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 12)}`
    }
    const paymentReference = `booking-${referenceBase}-${selectedMethod.toLowerCase()}-${Math.round(amount * 100)}` +
      (couponCode ? `-${couponCode.toLowerCase()}` : '') + cardReferenceSuffix
    // Metadata enviada ao Pay: só identificadores, sem dados do agendamento.
    const paymentMeta = {
      booking_id: booking?.id ?? null,
      company_id: companyId,
      client_id: booking?.client_id ?? resolvedBookingData?.client_id ?? null,
      employee_id: booking?.employee_id ?? resolvedBookingData?.employee_id ?? null,
      service_id: booking?.service_id ?? serviceId,
      combo_id: comboId,
      hold_id: hold_id ?? null,
      external_reference: paymentReference,
      coupon_code: couponCode,
    }

    let chargeStatus = 'pending'
    let mappedStatus: string | null = 'pending'
    let paymentResult: any
    let pixInfo: Record<string, unknown> = { pix_qr_code: null, pix_payload: null }
    let invoiceUrl: string | null = null
    let bankSlipUrl: string | null = null
    // Divisão combinada quando quem recebe é o Zailom Pay (2287). Fica
    // gravada no metadata do pagamento para o webhook registrar o repasse
    // exatamente como foi combinado na cobrança, sem recalcular depois.
    // Só os valores da divisão: chave PIX de ninguém é persistida aqui.
    let zailomPaySplit: Record<string, unknown> | null = null
    try {
      // Pagamentos dos clientes pelo Zailom Pay (decisão de Luis,
      // 2026-12-16). A assinatura da empresa continua no Asaas e não
      // passa por aqui. Contrato: docs/zailom-pay-contrato.md.
      const payConfig = zailomPayConfigFromEnv((name) => Deno.env.get(name))
      if (!payConfig) throw new ZailomPayError('O recebimento pelo Zailom Pay ainda não está configurado no servidor. Nenhum pagamento foi confirmado.', 503, 'zailom_pay_not_configured')
      const companyAccountId = String(settings.zailom_pay_account_id || '').trim() || null
      const companyPixKey = String(settings.zailom_pay_pix_key || '').trim() || null
      const companyParticipantId = String(settings.zailom_pay_participant_id || '').trim() || null
      const companyRecipientId = String(settings.zailom_pay_recipient_id || '').trim() || null

      // Parte do autônomo só existe para profissional autônomo; funcionário
      // fixo não tem repasse, a divisão é empresa x taxa da Zailom. Erro na
      // consulta aborta: nunca tratar falha de leitura como "funcionário
      // fixo" e mandar a parte do autônomo para a empresa.
      let autonomousSharePct: number | null = null
      let autonomousAccountId: string | null = null
      let autonomousPixKey: string | null = null
      let autonomousParticipantId: string | null = null
      let autonomousRecipientId: string | null = null
      let autonomousKycStatus: string | null = null
      if (targetEmployeeId) {
        const { data: empRow, error: empError } = await supabaseClient
          .from('employees')
          .select('employee_type')
          .eq('id', targetEmployeeId)
          .eq('company_id', companyId)
          .maybeSingle()
        if (empError) { console.error('[BOOKING_PAYMENT] Employee lookup error:', empError.message); throw new Error('employee_lookup_failed') }
        if (!empRow) throw new UserError('Profissional do agendamento não encontrado nesta empresa.')
        if (empRow.employee_type === 'autonomo') {
          autonomousSharePct = Number(settings.autonomous_share_pct ?? 95)
          const { data: eps, error: epsError } = await supabaseClient
            .from('employee_payment_settings')
            .select('zailom_pay_account_id, pix_key, zailom_pay_participant_id, zailom_pay_recipient_id, zailom_pay_kyc_status')
            .eq('employee_id', targetEmployeeId)
            .eq('company_id', companyId)
            .maybeSingle()
          if (epsError) { console.error('[BOOKING_PAYMENT] Employee payment settings error:', epsError.message); throw new Error('employee_payment_settings_failed') }
          autonomousAccountId = String(eps?.zailom_pay_account_id || '').trim() || null
          autonomousPixKey = String(eps?.pix_key || '').trim() || null
          autonomousParticipantId = String(eps?.zailom_pay_participant_id || '').trim() || null
          autonomousRecipientId = String(eps?.zailom_pay_recipient_id || '').trim() || null
          autonomousKycStatus = String(eps?.zailom_pay_kyc_status || '').trim() || null
        }
      }

      const { data: feeRule, error: feeError } = await supabaseClient
        .from('wallet_zailom_fee_rules')
        .select('fee_pct, fee_fixed, base, active')
        .eq('company_id', companyId)
        .maybeSingle()
      if (feeError) { console.error('[BOOKING_PAYMENT] Fee rule lookup error:', feeError.message); throw new Error('fee_rule_lookup_failed') }
      const split = computeZailomPaySplit({
        total: amount,
        autonomousSharePct,
        feeRule: feeRule ?? null,
      })
      zailomPaySplit = { ...split }

      // Trava KYC no servidor (modelo 2026-12-23): quem tem parte > 0 na
      // divisão precisa ser recebedor cadastrado e aprovado no Pay. Sem
      // aprovação o checkout bloqueia aqui, com aviso claro — nunca cobra
      // para depois reter a parte de alguém. O Pay repete a trava (422).
      const gateError = recipientGateError([
        {
          amount: split.company_amount,
          participantId: companyParticipantId,
          recipientId: companyRecipientId,
          kycStatus: settings.zailom_pay_kyc_status ?? null,
          label: 'a empresa',
        },
        {
          amount: split.autonomous_amount,
          participantId: autonomousParticipantId,
          recipientId: autonomousRecipientId,
          kycStatus: autonomousKycStatus,
          label: 'o profissional autônomo',
        },
      ])
      if (gateError) throw new UserError(gateError, 422)

      // Cartão salvo precisa ser do próprio cliente autenticado e estar
      // ativo na carteira dele no Pay — card_id de outra pessoa não cobra.
      if (cardInput?.card_id) {
        const ownCards = await listZailomPayCustomerCards(payConfig, cardInput.external_customer_id)
        const own = ownCards.find((c) => c.id === cardInput.card_id)
        if (!own) throw new UserError('Este cartão salvo não foi encontrado na sua carteira. Escolha outro cartão ou informe um novo.', 404)
        if (own.status !== 'active') throw new UserError('Este cartão salvo não está ativo. Escolha outro cartão ou informe um novo.', 422)
      }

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
        companyParticipantId,
        autonomousParticipantId,
        companyRecipientId,
        autonomousRecipientId,
        companyPixKey,
        autonomousPixKey,
        split,
        card: cardInput,
        returnUrl: origin,
        metadata: paymentMeta,
      })
      // A cobrança devolvida precisa ser esta cobrança: mesmo valor e mesma
      // referência. Divergência não vira checkout para o cliente pagar.
      const mismatch = zailomPayChargeMismatch(charge, { amount, externalReference: paymentReference })
      if (mismatch) {
        console.error(`[BOOKING_PAYMENT] Charge mismatch (${mismatch}) charge=${charge.id}`)
        throw new ZailomPayError('O Zailom Pay devolveu uma cobrança diferente da solicitada. Nenhum pagamento foi confirmado; tente novamente.', 503, 'zailom_pay_charge_mismatch')
      }
      assertZailomPayChargeUsable(charge, selectedMethod, { cardProvided: Boolean(cardInput) })
      chargeStatus = charge.status
      mappedStatus = mapZailomPayStatus(charge.status)
      paymentResult = { id: charge.id, status: charge.status, paid_at: (charge.raw as any)?.paid_at ?? null }
      // Checkout só é exibido enquanto a cobrança está pendente: paga,
      // cancelada ou falha já nascem com o desfecho, sem link para pagar.
      if (!mappedStatus || mappedStatus === 'pending') {
        invoiceUrl = charge.checkout_url
        bankSlipUrl = charge.bank_slip_url
        pixInfo = { pix_qr_code: charge.pix_qr_code, pix_payload: charge.pix_payload }
      }
    } catch (paymentError) {
      if (couponReservationToken) {
        await supabaseClient.from('company_service_coupon_redemptions').update({ status: 'cancelled' }).eq('checkout_token', couponReservationToken).eq('status', 'reserved')
      }
      throw paymentError
    }

    const billingType = selectedMethod
    const localStatus = mappedStatus ?? 'pending'
    console.log(`[BOOKING_PAYMENT] Provider=zailom_pay method=${billingType} amount=${amount} status=${localStatus} coupon=${couponCode ?? 'none'}`)
    const responseData = {
      payment: {
        id: paymentResult.id,
        provider: 'zailom_pay',
        method: billingType,
        amount,
        status: localStatus,
        transaction_status: chargeStatus,
        original_amount: couponCode ? originalAmount : amount,
        coupon_discount_amount: couponCode ? couponDiscountAmount : 0,
        coupon_code: couponCode,
        external_reference: paymentReference,
        invoice_url: invoiceUrl,
        bank_slip_url: bankSlipUrl,
        ...pixInfo
      }
    }

    // Gravar no banco ANTES de devolver o checkout: se o registro falhar, o
    // cliente recebe erro e não paga uma cobrança que o Booking não
    // conhece. O retry reaproveita a mesma cobrança pela referência estável.
    // Nasce 'pending' e o desfecho terminal é aplicado logo abaixo pela
    // mesma função idempotente do webhook (repasse, agendamento, cupom).
    const { data: insertedPayment, error: dbErr } = await supabaseClient.from('booking_payments').insert({
      booking_id: booking?.id ?? null,
      company_id: companyId,
      provider_payment_id: String(paymentResult.id),
      provider: 'zailom_pay',
      external_reference: paymentReference,
      amount,
      status: 'pending',
      method: billingType,
      payment_data: responseData.payment,
      metadata: {
        booking_data: resolvedBookingData ?? bookingData ?? null,
        company_id: companyId,
        client_id: booking?.client_id ?? resolvedBookingData?.client_id ?? null,
        employee_id: booking?.employee_id ?? resolvedBookingData?.employee_id ?? null,
        combo_id: comboId,
        hold_id: hold_id ?? null,
        external_reference: paymentReference,
        // Só no Zailom Pay: divisão combinada na cobrança (empresa /
        // autônomo / taxa), para o webhook registrar o repasse igual.
        zailom_pay_split: zailomPaySplit,
        coupon_code: couponCode,
        // Só o fato (salvo/novo+salvar), sem token nem número do cartão.
        card: cardInput ? { saved_card: Boolean(cardInput.card_id), save_requested: cardInput.save === true } : null,
        original_amount: couponCode ? originalAmount : null,
        coupon_discount_amount: couponCode ? couponDiscountAmount : null,
      }
    }).select('id, booking_id, company_id, provider_payment_id, amount, status, external_reference, metadata').single()

    if (dbErr || !insertedPayment) {
      console.error('[BOOKING_PAYMENT] DB Insert Error:', dbErr?.message)
      if (couponReservationToken) {
        await supabaseClient.from('company_service_coupon_redemptions').update({ status: 'cancelled' }).eq('checkout_token', couponReservationToken).eq('status', 'reserved')
      }
      throw new UserError('A cobrança foi gerada, mas não foi registrada no sistema. Não pague ainda; tente novamente em instantes.', 503)
    }

    if (couponReservationToken) {
      const { error: finalizeError } = await supabaseClient.rpc('finalize_company_service_coupon', {
        p_checkout_token: couponReservationToken,
        p_provider_payment_id: String(paymentResult.id),
      })
      if (finalizeError) {
        console.error('[BOOKING_PAYMENT] Falha ao vincular cupom ao pagamento:', finalizeError.message)
        // Antes de pagar, erro de vínculo do cupom para o cliente: ele não
        // paga uma cobrança com desconto que o sistema não amarrou. Se a
        // cobrança já nasceu paga, o pagamento é fato e só fica o log.
        if (localStatus === 'pending') {
          throw new UserError('Não foi possível vincular o cupom a esta cobrança. Não pague ainda; tente novamente em instantes.', 503)
        }
      }
    }

    if (localStatus !== 'pending') {
      try {
        await applyZailomPayStatus(supabaseClient, insertedPayment, localStatus, paymentResult.paid_at)
      } catch (applyError: any) {
        // Webhook/polling reaplicam idempotentemente; o desfecho da
        // cobrança já vai na resposta para o diálogo não mostrar checkout.
        console.error('[BOOKING_PAYMENT] Apply terminal status error:', applyError?.message)
      }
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
    // Código de etapa seguro (sem dado pessoal) para a tela e o suporte
    // identificarem onde falhou; detalhe completo só no log do servidor.
    const rawCode = String(error?.code || error?.message || 'unknown')
    const stageCode = /^[a-z0-9_:\-]{3,80}$/i.test(rawCode) ? rawCode : 'unknown'
    console.error(`[BOOKING_PAYMENT] Error stage=${stageCode}:`, error?.message)
    const known = error instanceof UserError || error instanceof ZailomPayError
    const status = known && typeof error.status === 'number' ? error.status : 500
    const message = known
      ? error.message
      : `Não foi possível gerar o pagamento agora (código: ${stageCode}). Nenhum pagamento foi confirmado; tente novamente.`

    return new Response(JSON.stringify({ error: message, error_code: stageCode }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status,
    })
  }
})
