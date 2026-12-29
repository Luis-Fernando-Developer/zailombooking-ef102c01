// ============================================================================
// Zailom Pay — cliente + contrato (lado do Booking)
//
// Decisão de Luis (2026-12-16): pagamentos dos clientes finais são recebidos
// pelo Zailom Pay; a assinatura das empresas continua no Asaas, sem mudança.
//
// Este módulo é o ÚNICO lugar que fala com a API do Zailom Pay a partir do
// Booking. O contrato completo que o Pay precisa implementar está em
// docs/zailom-pay-contrato.md. Resumo:
//   POST {ZAILOM_PAY_API_URL}/v1/charges          cria cobrança (idempotente)
//   GET  {ZAILOM_PAY_API_URL}/v1/charges/{id}     consulta status
//   POST {ZAILOM_PAY_API_URL}/v1/charges/{id}/refund  estorno total idempotente
//   GET  .../v1/payment-methods/tokenizer-config  config pública do Tokenizer
//   GET/POST .../v1/customers/{externalId}/cards  cartões salvos (mascarados)
//   DELETE .../v1/customers/{externalId}/cards/{cardId}
// Cartão: PAN/CVV nunca passam pelo Booking. O navegador tokeniza direto na
// Z2PAY (Tokenizer) e só o token / card_id mascarado chega aqui.
//   Webhook do Pay -> Edge Function zailom-pay-webhook, assinado com
//   HMAC-SHA256 (header x-zailom-pay-signature: sha256=<hex do corpo cru>).
//
// Segredos vivem só em secrets das Edge Functions, nunca no navegador nem
// em tabela legível por authenticated:
//   ZAILOM_PAY_API_URL        base da API do Pay (ex.: https://pay.zailom.com)
//   ZAILOM_PAY_API_KEY        chave do Booking como cliente do Pay
//   ZAILOM_PAY_WEBHOOK_SECRET segredo compartilhado da assinatura do webhook
//
// Sem URL/chave configuradas, nada muda: empresas seguem no gateway direto
// e uma empresa marcada para o Zailom Pay recebe erro claro no checkout,
// sem pagamento marcado como confirmado.
// ============================================================================

export interface ZailomPayConfig {
  apiUrl: string;
  apiKey: string;
  /** Derivado do prefixo da chave: zpk_test_ = sandbox, zpk_live_ = produção. */
  environment?: "sandbox" | "production";
}

export function zailomPayConfigFromEnv(
  getEnv: (name: string) => string | undefined,
): ZailomPayConfig | null {
  // Secrets colados à mão costumam vir com aspas, espaços/quebras de linha
  // ou o sufixo da rota (/api, /api/v1). Sem limpar, o fetch morre antes
  // de qualquer resposta (header inválido/host errado) e o erro vira um
  // genérico "não foi possível falar" que esconde a causa real.
  const clean = (v: string | undefined) =>
    (v ?? "").trim().replace(/^["']|["']$/g, "").replace(/\s+/g, "");
  let apiUrl = clean(getEnv("ZAILOM_PAY_API_URL")).replace(/\/+$/, "");
  const apiKey = clean(getEnv("ZAILOM_PAY_API_KEY"));
  if (!apiUrl || !apiKey) return null;
  if (!/^https?:\/\//i.test(apiUrl)) apiUrl = `https://${apiUrl}`;
  apiUrl = apiUrl.replace(/\/(api\/v1|api|v1)$/i, "");
  if (!/^zpk_(test|live)_[A-Za-z0-9_-]{32,}$/.test(apiKey)) {
    throw new ZailomPayError(
      "A chave do Zailom Pay configurada no servidor está fora do formato esperado (precisa ser a chave de produto do Pay, começando com zpk_test_ ou zpk_live_). Confira o segredo ZAILOM_PAY_API_KEY. Nenhuma operação foi confirmada.",
      503,
      "zailom_pay_bad_key",
    );
  }
  // A chave da API e as chaves PIX dos recebedores trafegam nessa chamada:
  // https é obrigatório. http só em sandbox local (localhost/loopback).
  let parsed: URL;
  try {
    parsed = new URL(apiUrl);
  } catch {
    throw new ZailomPayError(
      "A URL do Zailom Pay configurada no servidor é inválida. Nenhum pagamento foi confirmado.",
      503,
      "zailom_pay_bad_url",
    );
  }
  const isLocalSandbox = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocalSandbox)) {
    throw new ZailomPayError(
      "A URL do Zailom Pay precisa usar https:// (http só em sandbox local). Nenhum pagamento foi confirmado.",
      503,
      "zailom_pay_insecure_url",
    );
  }
  return { apiUrl, apiKey, environment: apiKey.startsWith("zpk_live_") ? "production" : "sandbox" };
}

export class ZailomPayError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 502, code = "zailom_pay_error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;

export interface ZailomPaySplit {
  /** Parte do autônomo (0 quando não há autônomo no atendimento). */
  autonomous_amount: number;
  /** Taxa da Zailom retida pelo Pay. */
  zailom_fee_amount: number;
  /** Parte da empresa: total - autônomo - taxa. Nunca negativa. */
  company_amount: number;
  autonomous_share_pct: number;
}

/**
 * Divisão combinada a partir das configurações que já existem no Booking:
 * autonomous_share_pct do acordo e a regra de taxa em wallet_zailom_fee_rules
 * (base gross = % sobre o total; company_share = % sobre a parte da empresa
 * antes da taxa). Sem regra ativa, taxa zero — mesmo comportamento da
 * carteira hoje. A soma das três partes é sempre o total, centavo a centavo:
 * a empresa absorve o arredondamento.
 */
export function computeZailomPaySplit(input: {
  total: number;
  autonomousSharePct: number | null;
  feeRule: { fee_pct: number; fee_fixed: number; base: string; active: boolean } | null;
}): ZailomPaySplit {
  const total = round2(Math.max(0, Number(input.total) || 0));
  const sharePct = input.autonomousSharePct == null
    ? 0
    : Math.min(100, Math.max(0, Number(input.autonomousSharePct) || 0));
  const autonomous = round2(total * sharePct / 100);

  let fee = 0;
  const rule = input.feeRule;
  if (rule?.active) {
    const baseAmount = rule.base === "company_share" ? total - autonomous : total;
    fee = round2(baseAmount * (Number(rule.fee_pct) || 0) / 100 + (Number(rule.fee_fixed) || 0));
  }
  // A taxa fica entre 0 e o que sobra depois do autônomo: nunca come a
  // parte do autônomo, nunca deixa a empresa negativa e nunca vira bônus
  // (regra com percentual/fixo negativo não infla a parte da empresa).
  fee = Math.min(Math.max(fee, 0), round2(total - autonomous));
  const company = round2(total - autonomous - fee);
  return {
    autonomous_amount: autonomous,
    zailom_fee_amount: fee,
    company_amount: company,
    autonomous_share_pct: sharePct,
  };
}

export interface CreateChargeInput {
  /** Referência estável do Booking (external_reference). Idempotência. */
  externalReference: string;
  amount: number;
  method: string; // PIX | CREDIT_CARD | DEBIT_CARD | BOLETO
  description: string;
  payer: { name?: string; email?: string; phone?: string; cpf_cnpj?: string };
  companyAccountId: string | null;
  autonomousAccountId: string | null;
  /** Recebedor KYC no Pay (modelo 2026-12-23): participantId e/ou rec_. */
  companyParticipantId?: string | null;
  autonomousParticipantId?: string | null;
  companyRecipientId?: string | null;
  autonomousRecipientId?: string | null;
  /** Chave PIX de destino do saque (mesmo titular do recebedor). */
  companyPixKey: string | null;
  autonomousPixKey: string | null;
  split: ZailomPaySplit;
  /** Cartão tokenizado no navegador ou salvo no Pay. Nunca PAN/CVV. */
  card?: ZailomPayCardChargeInput | null;
  returnUrl: string;
  metadata: Record<string, unknown>;
}

export interface ZailomPayCharge {
  id: string;
  status: string;
  /** Valor cobrado, como o Pay devolveu. null = Pay não informou (divergência). */
  amount: number | null;
  /** Referência do Booking ecoada pelo Pay. null = não informou (divergência). */
  external_reference: string | null;
  checkout_url: string | null;
  pix_qr_code: string | null;
  pix_payload: string | null;
  bank_slip_url: string | null;
  raw: Record<string, unknown>;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

async function requestJson(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  opts: { surfacePayMessage?: boolean; refundFailedAsResult?: boolean } = {},
): Promise<Record<string, any>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (e) {
    const aborted = (e as Error)?.name === "AbortError";
    // Causa real só no log do servidor (sem chave nem dados do usuário):
    // host + nome/mensagem do erro de rede. Na tela, mensagem específica
    // por tipo de falha, para não esconder config errada atrás de genérico.
    const cause = `${(e as Error)?.name ?? "Error"}: ${(e as Error)?.message ?? ""}`.slice(0, 200);
    let host = "";
    try { host = new URL(url).host; } catch { /* url já validada na config */ }
    console.error(`[ZAILOM_PAY] fetch falhou host=${host} causa=${cause}`);
    const lower = cause.toLowerCase();
    const detail = aborted
      ? "O Zailom Pay demorou para responder."
      : /invalid header|header.*invalid|invalid character/.test(lower)
      ? "A chave do Zailom Pay configurada no servidor tem caractere inválido. Confira o segredo ZAILOM_PAY_API_KEY (sem aspas nem espaços)."
      : /dns|enotfound|name resolution|nodename|getaddrinfo/.test(lower)
      ? "O endereço do Zailom Pay configurado no servidor não resolve (DNS). Confira o segredo ZAILOM_PAY_API_URL: precisa ser só a base, ex.: https://api-pay.zailom.com, sem /api no fim."
      : /certificate|tls|ssl|handshake/.test(lower)
      ? "A conexão segura (TLS) com o Zailom Pay falhou. Confira o endereço configurado e o certificado do servidor do Pay."
      : /refused|reset|econn|network|connection|socket|unreachable/.test(lower)
      ? "A conexão com o servidor do Zailom Pay foi recusada ou caiu no caminho. Confira se o Pay está no ar e se o endereço configurado está certo."
      : "Não foi possível falar com o Zailom Pay.";
    throw new ZailomPayError(
      `${detail} Nenhuma operação foi confirmada; tente novamente.`,
      503,
      aborted ? "zailom_pay_timeout" : "zailom_pay_unreachable",
    );
  } finally {
    clearTimeout(timer);
  }
  const raw = await response.text().catch(() => "");
  let payload: Record<string, any> = {};
  let parsedJson = true;
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    // Resposta não-JSON (HTML de proxy, texto cru) nunca é mostrada ao
    // cliente: vira erro genérico e o detalhe fica só no log do servidor.
    parsedJson = false;
  }
  // Estorno failed: o Pay responde 422 com o refund no corpo — é
  // resultado real (nada devolvido), não erro genérico nem sucesso.
  if (opts.refundFailedAsResult && response.status === 422 && parsedJson &&
      payload?.refund?.status === "failed") {
    return payload;
  }
  if (!response.ok || !parsedJson) {
    const code = parsedJson
      ? String(payload?.error?.code || payload?.code || "zailom_pay_rejected")
      : "zailom_pay_bad_response";
    console.error(`[ZAILOM_PAY] HTTP ${response.status} code=${code} json=${parsedJson}`);
    // Só mensagens conhecidas (por código) chegam ao cliente; qualquer
    // outra coisa do Pay vira mensagem genérica, sem detalhe interno.
    // Nas rotas de recebedor/saque (usuário logado, não cliente final) a
    // mensagem em português do Pay pode ser mostrada: ela explica o que
    // falta no cadastro/KYC/saldo.
    const known: Record<string, string> = {
      invalid_method: "Este método de pagamento não é aceito para esta cobrança. Escolha outro método.",
      invalid_amount: "O valor desta cobrança é inválido. Nenhum pagamento foi confirmado.",
      payer_invalid: "Os dados do pagador são inválidos. Confira e tente novamente.",
      recipient_missing: "Falta o cadastro de recebedor de quem vai receber. Nenhum pagamento foi confirmado.",
      recipient_not_approved: "Quem vai receber ainda não teve o cadastro aprovado (KYC) no Zailom Pay. Nenhum pagamento foi confirmado.",
      kyc_not_approved: "O cadastro de recebedor ainda não foi aprovado (KYC) no Zailom Pay.",
      recipient_kyc_pending: "A verificação de identidade (KYC) do recebedor ainda está pendente no Zailom Pay.",
      insufficient_balance: "Saldo insuficiente para este saque.",
      withdrawal_not_allowed: "O saque não está liberado para este recebedor agora.",
      pix_key_holder_mismatch: "A chave PIX de saque precisa ser do mesmo titular do cadastro aprovado.",
      charge_not_found: "A cobrança não foi encontrada no Zailom Pay. Nenhum pagamento foi confirmado.",
      refund_not_allowed: "Este pagamento não pode ser estornado online agora. O estorno continua pendente; fale com a empresa.",
      charge_not_paid: "Esta cobrança não consta como paga no Zailom Pay, então não há estorno a fazer.",
      already_refunded: "Este pagamento já foi estornado.",
      refund_failed: "O Zailom Pay não conseguiu concluir o estorno agora. Ele continua pendente: tente novamente.",
      refund_refused: "O estorno foi recusado pelo provedor de pagamento. Nada foi devolvido ao cliente. Ele continua pendente: tente novamente.",
      refund_partial_failed: "Parte do valor foi devolvida, mas o restante do estorno falhou. Ele continua pendente: tente novamente para estornar o restante.",
      refund_provider_invalid_response: "O provedor não confirmou o estorno desta cobrança. Nada foi devolvido. Ele continua pendente: tente novamente.",
      refund_amount_not_supported: "Este estorno precisa ser do valor integral pago. Nada foi devolvido; fale com a empresa.",
      invalid_transition: "Esta cobrança não está paga no Zailom Pay, então não há estorno a fazer agora.",
      charge_reference_required: "Este pagamento não tem cobrança vinculada no Zailom Pay, então o estorno não pôde ser pedido.",
      charge_reference_conflict: "Os dados deste pagamento apontam para cobranças diferentes no Zailom Pay. Nada foi devolvido; fale com a empresa.",
      refund_not_found: "O estorno não foi encontrado no Zailom Pay. Ele continua pendente: tente novamente.",
      insufficient_balance_for_refund: "O saldo de quem recebeu ainda não cobre este estorno. Ele continua pendente: tente novamente depois.",
      recipient_not_found: "Este recebedor não existe no Zailom Pay para o produto/ambiente da chave configurada (ex.: cadastro feito com chave de teste e consulta com chave de produção, ou o contrário). Confira o ambiente da chave ZAILOM_PAY_API_KEY e cadastre o recebedor neste ambiente.",
      recipient_not_created: "O cadastro ainda não foi criado na Z2PAY pelo Zailom Pay, então ainda não há link de verificação nem saldo. Confira nome, CPF/CNPJ, e-mail e chave PIX do mesmo titular e atualize o cadastro.",
      unauthorized: "A chave do Zailom Pay configurada no servidor foi recusada (inválida, revogada ou expirada). Confira o segredo ZAILOM_PAY_API_KEY no painel do Pay.",
      forbidden: "A chave do Zailom Pay configurada no servidor não tem a permissão necessária para esta operação (escopos da operação). Gere uma chave com payments:read/write, recipients:read/write e payouts:read/write.",
      insufficient_provider_balance: "A Z2PAY ainda não liberou saldo suficiente para este saque (liquidação pendente), mesmo havendo divisão registrada.",
      invalid_idempotency_key: "Pedido sem identificador válido. Recarregue a tela e tente novamente.",
      recipient_document_approved: "Este cadastro já foi aprovado com outro CPF/CNPJ. A troca de documento de recebedor aprovado só pelo suporte, com novo cadastro e nova verificação.",
      recipient_document_conflict: "Não foi possível vincular este CPF/CNPJ agora porque ele já está em outro cadastro. Atualize o status e tente novamente; se persistir, fale com o suporte.",
      recipient_sync_environment_unavailable: "A sincronização está indisponível neste ambiente: a chave do Zailom Pay é de um ambiente (teste/produção) e a Z2PAY configurada no Pay é de outro. Confira Z2PAY_ENVIRONMENT na stack do Pay.",
      kyc_link_environment_unavailable: "O link de verificação está indisponível neste ambiente: a chave do Zailom Pay é de um ambiente (teste/produção) e a Z2PAY configurada no Pay é de outro. Confira Z2PAY_ENVIRONMENT na stack do Pay.",
      z2pay_not_configured: "A integração com a Z2PAY está desligada ou sem configuração no servidor do Zailom Pay. Confira a stack do Pay (Z2PAY_ENABLED, chave e endereço da Z2PAY) e tente novamente.",
      z2pay_auth_failed: "A Z2PAY recusou a credencial configurada no Zailom Pay. Confira se a chave da Z2PAY é do mesmo ambiente do endereço configurado (sandbox com sandbox, produção com produção).",
      recipient_not_found_at_provider: "Este recebedor não existe na Z2PAY neste ambiente (pode ter sido criado em outro ambiente ou nunca criado). Atualize o cadastro para criar o recebedor neste ambiente e abrir a verificação.",
      recipient_lookup_failed: "Não foi possível consultar o vínculo do recebedor no Zailom Pay agora. Tente novamente; se persistir, confira o log do container do Pay.",
      z2pay_sync_failed: "A Z2PAY não respondeu como esperado ao sincronizar o status. Tente novamente em instantes; se persistir, confira o log do container do Pay.",
      z2pay_kyc_link_failed: "A Z2PAY não respondeu como esperado ao gerar o link de verificação. Tente novamente em instantes; se persistir, confira o log do container do Pay.",
      recipient_not_onboarded: "Quem vai receber ainda não concluiu o cadastro de recebedor no Zailom Pay. Nenhum pagamento foi confirmado; pague no local ou tente depois que a empresa concluir o cadastro.",
      recipient_kyc_not_approved: "Quem vai receber ainda não teve o cadastro aprovado (KYC) no Zailom Pay. Nenhum pagamento foi confirmado; pague no local ou tente depois da aprovação.",
      charge_provider_not_ready: "O pagamento online está indisponível neste ambiente agora (provedor ou sincronização do recebedor). Nenhum pagamento foi confirmado; pague no local ou tente novamente em instantes.",
      provider_owner_not_active: "A conta principal de recebimento ainda não está ativa no provedor. Nenhum pagamento foi confirmado; pague no local.",
      method_not_supported_by_provider: "Este método ainda não está disponível no pagamento online. Escolha Pix ou pague no local. Nenhum pagamento foi confirmado.",
      payer_incomplete_for_provider: "Faltam dados do pagador para gerar a cobrança online. Confira nome, e-mail e CPF/CNPJ e tente novamente.",
      invalid_payer: "Os dados do pagador estão incompletos. Confira e tente novamente.",
      invalid_payer_document: "O CPF/CNPJ do pagador é inválido. Confira e tente novamente.",
      company_pix_key_missing: "A empresa ainda não cadastrou o destino de recebimento. Nenhum pagamento foi confirmado; pague no local.",
      autonomous_pix_key_missing: "O profissional ainda não cadastrou o destino de recebimento. Nenhum pagamento foi confirmado; pague no local.",
      idempotency_conflict: "Esta tentativa de pagamento já foi registrada com dados diferentes. Recarregue a tela e tente novamente; nenhum pagamento novo foi confirmado.",
      invalid_external_reference: "A referência desta cobrança é inválida. Recarregue a tela e tente novamente.",
      amount_too_large: "O valor desta cobrança está acima do limite do pagamento online. Nenhum pagamento foi confirmado.",
      unsupported_currency: "A moeda desta cobrança não é aceita no pagamento online. Nenhum pagamento foi confirmado.",
      unsupported_method: "Este método de pagamento não é aceito para esta cobrança. Escolha outro método.",
      invalid_split: "A divisão de valores desta cobrança é inválida. Nenhum pagamento foi confirmado.",
      split_reallocation_not_allowed: "O Zailom Pay não permite trocar a divisão desta cobrança no estado atual dela.",
      reallocate_split_not_allowed: "O Zailom Pay não permite trocar a divisão desta cobrança no estado atual dela.",
      insufficient_balance_for_reallocation: "O saldo de quem recebeu ainda não cobre a transferência da divisão para o novo profissional (pode já ter sido sacado).",
      insufficient_balance_for_split_reallocation: "O saldo de quem recebeu ainda não cobre a transferência da divisão para o novo profissional (pode já ter sido sacado).",
      split_mismatch: "A divisão de valores não fecha com o total desta cobrança. Nenhum pagamento foi confirmado.",
      split_amount_too_small: "O valor é pequeno demais para dividir entre os recebedores. Nenhum pagamento foi confirmado.",
      invalid_return_url: "O endereço de retorno desta cobrança é inválido. Nenhum pagamento foi confirmado.",
      charge_provider_invalid_response: "O provedor de pagamento respondeu de forma inesperada. Nenhum pagamento foi confirmado; tente novamente em instantes.",
      charge_provider_error: "O provedor recusou a geração desta cobrança. Nenhum pagamento foi confirmado; pague no local ou tente novamente em instantes.",
      pix_key_invalid: "A chave PIX de saque é inválida ou não é do mesmo titular do CPF/CNPJ cadastrado.",
      card_not_found: "Este cartão salvo não foi encontrado na sua carteira. Escolha outro cartão ou informe um novo.",
      customer_card_not_found: "Este cartão salvo não foi encontrado na sua carteira. Escolha outro cartão ou informe um novo.",
      invalid_card_token: "Não foi possível validar o cartão informado. Confira os dados e tente novamente; nenhum pagamento foi confirmado.",
      card_token_expired: "A validação do cartão expirou. Informe os dados do cartão novamente; nenhum pagamento foi confirmado.",
      card_declined: "O cartão foi recusado pelo emissor. Tente outro cartão; nenhum pagamento foi confirmado.",
      card_not_active: "Este cartão salvo não está ativo. Escolha outro cartão ou informe um novo.",
      customer_not_found: "Sua carteira de cartões ainda não foi criada. Adicione um cartão para continuar.",
      tokenizer_not_configured: "O cadastro de cartão está indisponível neste ambiente agora. Pague no local ou tente novamente em instantes.",
      card_limit_reached: "Você atingiu o limite de cartões salvos. Remova um cartão para adicionar outro.",
      card_validation_refused: "O cartão foi recusado na validação de R$ 1,23 e não foi salvo. Nada foi cobrado. Confira os dados, o limite e tente outro cartão de crédito.",
      card_validation_refund_failed: "O cartão foi validado e salvo, mas o estorno dos R$ 1,23 não foi confirmado agora. Não cadastre o cartão de novo; se o valor não voltar, fale com o suporte.",
      card_validation_inconclusive: "A validação do cartão ficou inconclusiva e ele não foi salvo. Se aparecer R$ 1,23 na fatura, ele será estornado automaticamente.",
      card_validation_unavailable: "Não foi possível validar o cartão agora. Nada foi cobrado nem salvo; tente novamente em instantes.",
    };
    const payMessage = typeof payload?.error === "string"
      ? payload.error
      : typeof payload?.error?.message === "string"
      ? payload.error.message
      : typeof payload?.message === "string"
      ? payload.message
      : null;
    // 404 sem JSON é o texto puro do proxy (Traefik) quando nenhum router
    // casa o host: o container pode estar "running" e mesmo assim a rota
    // pública não existir. Isso é defeito de publicação/endereço, não do
    // cadastro — a tela precisa dizer isso em vez do genérico.
    const routeMissing = !parsedJson && response.status === 404;
    const proxyDown = !parsedJson && response.status >= 502;
    const message = known[code] ??
      (routeMissing
        ? "O endereço público do Zailom Pay respondeu 404: a rota do Pay não está publicada no servidor (proxy/Traefik), mesmo com o container rodando. Confira o redeploy da stack do Pay e o segredo ZAILOM_PAY_API_URL (só a base, ex.: https://api-pay.zailom.com). Nenhuma operação foi confirmada."
        : proxyDown
        ? "O proxy do servidor do Zailom Pay respondeu erro de gateway: o Pay não está alcançável pela rota pública agora. Confira se a stack do Pay subiu e o /health responde. Nenhuma operação foi confirmada."
        : opts.surfacePayMessage && payMessage && code !== "zailom_pay_rejected" && !/internal server error/i.test(payMessage)
        ? payMessage.slice(0, 300)
        : "O Zailom Pay não conseguiu processar a operação agora. Nenhum pagamento foi confirmado; tente novamente.");
    throw new ZailomPayError(
      message,
      response.status >= 500 || !parsedJson ? 503 : response.status === 422 ? 422 : 400,
      routeMissing ? "zailom_pay_route_not_found" : proxyDown ? "zailom_pay_gateway_error" : code,
    );
  }
  return payload;
}

function normalizeCharge(payload: Record<string, any>): ZailomPayCharge {
  const charge = (payload?.charge ?? payload) as Record<string, any>;
  const id = String(charge?.id ?? "");
  if (!id) {
    throw new ZailomPayError("O Zailom Pay não retornou o identificador da cobrança.", 503, "zailom_pay_bad_response");
  }
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
  const amount = Number(charge?.amount);
  return {
    id,
    status: String(charge?.status ?? "pending"),
    amount: Number.isFinite(amount) ? round2(amount) : null,
    external_reference: str(charge?.external_reference),
    checkout_url: str(charge?.checkout_url) ?? str(charge?.invoice_url),
    pix_qr_code: str(charge?.pix_qr_code),
    pix_payload: str(charge?.pix_payload) ?? str(charge?.pix_copy_paste),
    bank_slip_url: str(charge?.bank_slip_url),
    raw: charge,
  };
}

export async function createZailomPayCharge(
  config: ZailomPayConfig,
  input: CreateChargeInput,
  fetchImpl: FetchLike = fetch,
  timeoutMs = 15000,
): Promise<ZailomPayCharge> {
  const payload = await requestJson(fetchImpl, `${config.apiUrl}/v1/charges`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
      // Mesma referência = mesma cobrança, mesmo em retry do checkout.
      "Idempotency-Key": input.externalReference,
    },
    body: JSON.stringify({
      external_reference: input.externalReference,
      amount: round2(input.amount),
      currency: "BRL",
      method: input.method,
      description: input.description,
      payer: input.payer,
      recipients: {
        company_account_id: input.companyAccountId,
        autonomous_account_id: input.autonomousAccountId,
        // Recebedores KYC aprovados (modelo 2026-12-23): a divisão cai no
        // saldo de cada recebedor; a chave PIX é só o destino do saque.
        company_participant_id: input.companyParticipantId ?? null,
        autonomous_participant_id: input.autonomousParticipantId ?? null,
        company_recipient_id: input.companyRecipientId ?? null,
        autonomous_recipient_id: input.autonomousRecipientId ?? null,
        company_pix_key: input.companyPixKey,
        autonomous_pix_key: input.autonomousPixKey,
      },
      split: {
        autonomous_amount: input.split.autonomous_amount,
        company_amount: input.split.company_amount,
        zailom_fee_amount: input.split.zailom_fee_amount,
        autonomous_share_pct: input.split.autonomous_share_pct,
      },
      ...(input.card ? { card: input.card } : {}),
      return_url: input.returnUrl,
      metadata: input.metadata,
    }),
  }, timeoutMs);
  return normalizeCharge(payload);
}

export async function getZailomPayCharge(
  config: ZailomPayConfig,
  chargeId: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs = 10000,
): Promise<ZailomPayCharge> {
  const payload = await requestJson(
    fetchImpl,
    `${config.apiUrl}/v1/charges/${encodeURIComponent(chargeId)}`,
    { headers: { Authorization: `Bearer ${config.apiKey}` } },
    timeoutMs,
  );
  return normalizeCharge(payload);
}


export interface ZailomPayRefund {
  id: string | null;
  /** refunded = prova de devolução; processing = aguardando; failed = recusado. */
  status: "refunded" | "processing" | "failed";
  amount: number | null;
  charge_id: string | null;
  /** Código/mensagem em português quando failed (sem jargão interno). */
  failure_code: string | null;
  message: string | null;
  raw: Record<string, unknown>;
}

export function mapZailomPayRefundStatus(value: unknown): ZailomPayRefund["status"] {
  switch (String(value ?? "").toLowerCase()) {
    case "refunded": case "completed": case "succeeded": case "success": case "done":
      return "refunded";
    case "failed": case "refused": case "rejected": case "error": case "cancelled": case "canceled":
      return "failed";
    default:
      // pending/processing/requested/desconhecido: nunca vira sucesso.
      return "processing";
  }
}

/** Mensagens do estorno failed para a tela (código do Pay -> português). */
export const REFUND_FAILURE_MESSAGE: Record<string, string> = {
  refund_failed: "O Zailom Pay não conseguiu concluir o estorno agora. Ele continua pendente: tente novamente.",
  refund_refused: "O estorno foi recusado pelo provedor de pagamento. Nada foi devolvido ao cliente. Ele continua pendente: tente novamente.",
  refund_partial_failed: "Parte do valor foi devolvida, mas o restante do estorno falhou. Ele continua pendente: tente novamente para estornar o restante.",
  refund_provider_invalid_response: "O provedor não confirmou o estorno desta cobrança. Nada foi devolvido. Ele continua pendente: tente novamente.",
};

/**
 * Estorno total de uma cobrança paga (cancelamento de agendamento).
 * Contrato assumido com o Pay (mesma família das cobranças):
 *   POST /v1/charges/{charge_id}/refund
 *   Authorization: Bearer <chave do produto>
 *   Idempotency-Key: booking-refund:{booking_id}:{booking_payment_id}
 *   Body: { amount, reason, external_reference }
 *   200/201/202: { refund: { id, charge_id, status, amount } }
 *     status refunded|processing|pending|failed (ou charge.status=refunded)
 * Repetir com a mesma chave devolve o MESMO estorno, sem duplicar.
 * O webhook charge.refunded continua sendo a prova final assíncrona.
 */
export async function refundZailomPayCharge(
  config: ZailomPayConfig,
  input: { chargeId: string; idempotencyKey: string; amount: number; reason?: string; externalReference?: string | null },
  fetchImpl: FetchLike = fetch,
  timeoutMs = 15000,
): Promise<ZailomPayRefund> {
  if (!input.chargeId.trim()) {
    throw new ZailomPayError("Este pagamento online não tem cobrança vinculada no Zailom Pay, então o estorno não pôde ser pedido.", 422, "charge_not_found");
  }
  const payload = await requestJson(
    fetchImpl,
    `${config.apiUrl}/v1/charges/${encodeURIComponent(input.chargeId)}/refund`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": input.idempotencyKey,
      },
      body: JSON.stringify({
        amount: round2(input.amount),
        reason: input.reason ?? "Agendamento cancelado",
        external_reference: input.externalReference ?? null,
      }),
    },
    timeoutMs,
    { surfacePayMessage: true, refundFailedAsResult: true },
  );
  const refund = (payload?.refund ?? payload) as Record<string, any>;
  const charge = (payload?.charge ?? {}) as Record<string, any>;
  const statusRaw = refund?.status ?? charge?.status;
  const amount = Number(refund?.amount ?? charge?.amount);
  return {
    id: typeof refund?.id === "string" && refund.id ? refund.id : null,
    status: mapZailomPayRefundStatus(statusRaw),
    amount: Number.isFinite(amount) ? round2(amount) : null,
    charge_id: String(refund?.charge_id ?? charge?.id ?? input.chargeId),
    failure_code: typeof refund?.failure_code === "string" ? refund.failure_code
      : typeof payload?.error?.code === "string" ? payload.error.code : null,
    message: mapZailomPayRefundStatus(statusRaw) === "failed"
      ? REFUND_FAILURE_MESSAGE[String(refund?.failure_code ?? payload?.error?.code ?? "")] ??
        "O Zailom Pay recusou o estorno agora. Ele continua pendente: tente novamente."
      : null,
    raw: refund,
  };
}

export interface ZailomPaySplitSide {
  participant_id: string | null;
  recipient_id: string | null;
  /** Valor em reais (não centavos). */
  amount: number;
}

/**
 * Realocação de quem atende: troca a divisão de uma cobrança já criada
 * (pendente ou paga) sem tocar na taxa da Zailom.
 * Contrato com o Pay:
 *   POST /v1/charges/{charge_id}/reallocate-split
 *   Authorization: Bearer <chave do produto>
 *   Body: { idempotency_key, company: {participant_id, recipient_id, amount},
 *           autonomous: {participant_id, recipient_id, amount} | null }
 *   amount em reais; company.amount + (autonomous?.amount ?? 0) + taxa
 *   original = total da cobrança (a taxa fica intacta no Pay).
 * Repetir com a mesma idempotency_key devolve o mesmo resultado, sem
 * mover saldo duas vezes. Qualquer 2xx é sucesso; erro vira
 * ZailomPayError em português e quem chamou NÃO realoca.
 */
export async function reallocateZailomPaySplit(
  config: ZailomPayConfig,
  input: {
    chargeId: string;
    idempotencyKey: string;
    company: ZailomPaySplitSide;
    autonomous: ZailomPaySplitSide | null;
  },
  fetchImpl: FetchLike = fetch,
  timeoutMs = 15000,
): Promise<Record<string, any>> {
  if (!input.chargeId.trim()) {
    throw new ZailomPayError("Este pagamento online não tem cobrança vinculada no Zailom Pay, então a divisão não pôde ser transferida para o novo profissional.", 422, "charge_not_found");
  }
  const side = (s: ZailomPaySplitSide) => ({
    participant_id: s.participant_id ?? null,
    recipient_id: s.recipient_id ?? null,
    amount: round2(s.amount),
  });
  return await requestJson(
    fetchImpl,
    `${config.apiUrl}/v1/charges/${encodeURIComponent(input.chargeId)}/reallocate-split`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": input.idempotencyKey,
      },
      body: JSON.stringify({
        idempotency_key: input.idempotencyKey,
        company: side(input.company),
        autonomous: input.autonomous ? side(input.autonomous) : null,
      }),
    },
    timeoutMs,
    { surfacePayMessage: true },
  );
}

/**
 * Referência externa do pagamento local: a coluna
 * booking_payments.external_reference é a fonte única (gravada na criação
 * pela booking-create-payment). O fallback para metadata só cobre registro
 * antigo, anterior à coluna (migration 2312 faz o backfill).
 */
export function localExternalReference(
  paymentRow: {
    external_reference?: unknown;
    metadata?: { external_reference?: unknown } | null;
  } | null | undefined,
): string | null {
  const fromColumn = paymentRow?.external_reference;
  if (typeof fromColumn === "string" && fromColumn.trim()) return fromColumn;
  const fromMetadata = paymentRow?.metadata?.external_reference;
  if (typeof fromMetadata === "string" && fromMetadata.trim()) return fromMetadata;
  return null;
}

/**
 * Confere a cobrança devolvida pelo Pay contra o pagamento local: valor e
 * referência precisam bater centavo a centavo. Retorna o motivo da
 * divergência ou null quando confere. Ausência de amount/external_reference
 * também é divergência — sem eles não há como provar que é a mesma cobrança.
 */
export function zailomPayChargeMismatch(
  charge: Pick<ZailomPayCharge, "amount" | "external_reference">,
  expected: { amount: number; externalReference: string | null },
): string | null {
  if (charge.amount == null) return "amount_missing";
  if (round2(charge.amount) !== round2(Number(expected.amount) || 0)) return "amount_mismatch";
  if (!expected.externalReference) return "external_reference_missing_local";
  if (!charge.external_reference) return "external_reference_missing";
  if (charge.external_reference !== expected.externalReference) return "external_reference_mismatch";
  return null;
}

/**
 * Cobrança pendente precisa ser pagável pelo método escolhido: PIX exige
 * QR, copia-e-cola ou checkout; boleto exige link do boleto ou checkout;
 * cartão exige checkout. Cobrança já em estado terminal (paga/cancelada/
 * falha) não precisa de checkout — quem chama trata o desfecho.
 */
export function assertZailomPayChargeUsable(
  charge: ZailomPayCharge,
  method: string,
  opts: { cardProvided?: boolean } = {},
): void {
  const mapped = mapZailomPayStatus(charge.status);
  if (mapped && mapped !== "pending") return;
  const m = String(method || "").toUpperCase();
  // Cobrança com token/cartão salvo pode nascer pendente processando no
  // provedor, sem link de checkout: o polling/webhook traz o desfecho.
  if (opts.cardProvided && (m === "CREDIT_CARD" || m === "DEBIT_CARD")) return;
  const ok = m === "PIX"
    ? Boolean(charge.pix_qr_code || charge.pix_payload || charge.checkout_url)
    : m === "BOLETO"
    ? Boolean(charge.bank_slip_url || charge.checkout_url)
    : Boolean(charge.checkout_url);
  if (!ok) {
    throw new ZailomPayError(
      "O Zailom Pay não retornou os dados para pagar esta cobrança. Nenhum pagamento foi confirmado; tente novamente.",
      503,
      "zailom_pay_bad_response",
    );
  }
}

/** Status do Pay -> status de booking_payments. null = sem mudança. */
export function mapZailomPayStatus(payStatus: string): string | null {
  switch (String(payStatus || "").toLowerCase()) {
    case "paid":
    case "confirmed":
    case "received":
    case "settled":
      return "confirmed";
    case "refunded":
    case "charged_back":
    case "chargeback":
      return "refunded";
    case "cancelled":
    case "canceled":
    case "expired":
      return "cancelled";
    case "failed":
    case "refused":
      return "failed";
    case "pending":
    case "processing":
    case "waiting_payment":
      return "pending";
    default:
      return null;
  }
}

const hex = (bytes: Uint8Array) =>
  Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");

/** Comparação em tempo constante para hex de mesmo tamanho. */
function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Assinatura do webhook: header `x-zailom-pay-signature: sha256=<hex>`,
 * HMAC-SHA256 do corpo cru com ZAILOM_PAY_WEBHOOK_SECRET.
 * Sem segredo configurado, retorna false sempre (o receptor recusa).
 */
export async function verifyZailomPaySignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string | undefined,
): Promise<boolean> {
  const cleanSecret = (secret ?? "").trim();
  if (!cleanSecret || !signatureHeader) return false;
  const provided = signatureHeader.trim().toLowerCase().replace(/^sha256=/, "");
  if (!/^[0-9a-f]{64}$/.test(provided)) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(cleanSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  return timingSafeEqualHex(hex(new Uint8Array(digest)), provided);
}

// ============================================================================
// Recebedores KYC, saldo e saque PIX (modelo confirmado em 2026-12-23)
//
// O cliente paga a cobrança na conta da plataforma no Z2PAY via Zailom Pay;
// a divisão cai no saldo de cada recebedor com KYC aprovado (empresa e/ou
// autônomo) e o saldo sai por saque PIX para chave do mesmo titular. Sem
// KYC aprovado, o recebedor não entra na divisão nem saca — a trava vale no
// servidor (booking-create-payment e zailom-pay-recipient), não só na tela,
// e o Pay repete a trava respondendo 422.
//
// Rotas do Pay (chave de produto, escopos recipients:*/payouts:*):
//   POST /api/v1/recipients                      cadastra/atualiza recebedor
//   GET  /api/v1/recipients/{participantId}      vínculo + status KYC
//   POST /api/v1/recipients/{participantId}/sync sincroniza status
//   POST /api/v1/recipients/{participantId}/kyc-link  link efêmero de KYC
//   GET  /api/v1/recipients/{participantId}/balance   saldo
//   POST /api/v1/recipients/{participantId}/withdrawals        pede saque
//   GET  /api/v1/recipients/{participantId}/withdrawals        lista saques
//   POST /api/v1/recipients/{participantId}/withdrawals/{id}/cancel
// ============================================================================

export type ZailomPayKycStatus =
  | "not_registered"
  | "pending"
  | "under_review"
  | "action_required"
  | "approved"
  | "rejected"
  | "suspended";

/** Status crus do Pay/Z2PAY -> status guardado no Booking. */
export function normalizeKycStatus(value: unknown): ZailomPayKycStatus {
  switch (String(value ?? "").trim().toLowerCase()) {
    case "approved":
    case "active":
    case "verified":
    case "completed":
      return "approved";
    case "rejected":
    case "refused":
    case "denied":
      return "rejected";
    case "action_required":
    case "pending_documents":
    case "needs_action":
    case "documents_required":
      return "action_required";
    case "under_review":
    case "in_review":
    case "processing":
    case "analysis":
      return "under_review";
    case "suspended":
    case "blocked":
      return "suspended";
    case "pending":
    case "created":
    case "waiting":
    case "new":
      return "pending";
    default:
      return "pending";
  }
}

export function isKycApproved(status: unknown): boolean {
  return normalizeKycStatus(status) === "approved" &&
    String(status ?? "").trim() !== "";
}

export function payEnvironment(config: ZailomPayConfig): "sandbox" | "production" {
  return config.environment ??
    (config.apiKey.startsWith("zpk_live_") ? "production" : "sandbox");
}

/**
 * Aprovação REAL: status aprovado confirmado pelo provedor (sync/webhook),
 * nunca simulação/manual e nunca aprovação de outro ambiente reaproveitada
 * (cadastro aprovado no sandbox não libera saque em produção).
 * environment gravado nulo = aprovação antiga ainda não reconfirmada.
 */
export function isKycApprovedReal(input: {
  status: unknown;
  simulated?: boolean | null;
  storedEnvironment?: string | null;
  currentEnvironment: "sandbox" | "production";
}): boolean {
  return isKycApproved(input.status) && input.simulated !== true &&
    input.storedEnvironment === input.currentEnvironment;
}

/**
 * Dados do recebedor travados depois que o cadastro foi enviado ao Pay
 * (pendente/em análise/precisa de ação/aprovado/suspenso): alteração só
 * pelo suporte. Antes de enviar — e se foi recusado — continua editável
 * para corrigir e reenviar.
 */
export function recipientDataLocked(input: {
  participantId: unknown;
  status: unknown;
}): boolean {
  if (!String(input.participantId ?? "").trim()) return false;
  return ["pending", "under_review", "action_required", "approved", "suspended"]
    .includes(normalizeKycStatus(input.status)) &&
    String(input.status ?? "").trim().toLowerCase() !== "not_registered";
}

export interface ObligationLine { key: string; label: string; amount: number }

/**
 * Livre total após obrigações: saldo total registrado menos TODAS as
 * obrigações (salários, contas, reservas, sócios, autônomos, taxas).
 * Saque pelo Pay nunca passa do saldo no Pay nem do livre total.
 */
export function computeFreeBalance(input: {
  payAvailable: number;
  totalBalance: number;
  obligations: ObligationLine[];
}): { obligationsTotal: number; freeTotal: number; withdrawable: number; lines: ObligationLine[] } {
  const lines = input.obligations
    .map((l) => ({ ...l, amount: round2(Math.max(0, Number(l.amount) || 0)) }))
    .filter((l) => l.amount > 0);
  const obligationsTotal = round2(lines.reduce((sum, l) => sum + l.amount, 0));
  const freeTotal = round2((Number(input.totalBalance) || 0) - obligationsTotal);
  const withdrawable = round2(Math.max(0, Math.min(Number(input.payAvailable) || 0, freeTotal)));
  return { obligationsTotal, freeTotal, withdrawable, lines };
}

export interface RecipientGateSide {
  /** Parte da divisão em reais; só quem tem parte > 0 precisa de KYC. */
  amount: number;
  participantId: string | null;
  recipientId: string | null;
  kycStatus: string | null;
  /** Como chamar o lado na mensagem ("a empresa" / "o profissional autônomo"). */
  label: string;
}

/**
 * Trava da divisão: quem tem parte > 0 precisa estar cadastrado como
 * recebedor no Pay E com KYC aprovado. Retorna a mensagem em português
 * para bloquear o checkout, ou null quando pode cobrar. Pura/testável.
 */
export function recipientGateError(sides: RecipientGateSide[]): string | null {
  for (const side of sides) {
    if (!(Number(side.amount) > 0)) continue;
    if (!side.participantId && !side.recipientId) {
      return `O pagamento online está bloqueado: ${side.label} ainda não concluiu o cadastro de recebedor no Zailom Pay (dados e verificação de identidade). Nenhum pagamento foi gerado; combine o pagamento diretamente ou tente depois que o cadastro for concluído.`;
    }
    if (!isKycApproved(side.kycStatus)) {
      const status = normalizeKycStatus(side.kycStatus);
      const detail = status === "rejected"
        ? "foi recusada"
        : status === "suspended"
        ? "está suspensa"
        : status === "action_required"
        ? "precisa de documentos/informações adicionais"
        : "ainda está em análise";
      return `O pagamento online está bloqueado: a verificação de identidade (KYC) de ${side.label} ${detail} no Zailom Pay. Sem aprovação, a parte dele não pode entrar na divisão. Nenhum pagamento foi gerado; combine o pagamento diretamente ou tente depois da aprovação.`;
    }
  }
  return null;
}

export interface RecipientInput {
  /** Nome/razão social do recebedor. Para CPF, nome civil completo. */
  name: string;
  /** CPF (11) ou CNPJ (14), com ou sem máscara. */
  document: string;
  email: string;
  phone?: string | null;
  /** 'individual' (CPF) ou 'company' (CNPJ); derivado do documento se vazio. */
  type?: string | null;
  /** Chave PIX de destino do saque, do mesmo titular. */
  pixKey: string;
  pixKeyType?: string | null;
}

export interface ValidatedRecipient {
  name: string;
  document: string;
  email: string;
  phone: string | null;
  type: "individual" | "company";
  pixKey: string;
  pixKeyType: string | null;
}

const PIX_KEY_TYPES = ["cpf", "cnpj", "email", "phone", "random"];

/** Validação pura do cadastro de recebedor. Erro em português ou dados limpos. */
export function validateRecipientInput(
  input: Partial<RecipientInput>,
): { ok: true; value: ValidatedRecipient } | { ok: false; error: string } {
  const name = String(input.name ?? "").trim().replace(/\s+/g, " ");
  if (name.length < 3) return { ok: false, error: "Informe o nome completo ou a razão social de quem vai receber." };
  const document = String(input.document ?? "").replace(/\D/g, "");
  if (![11, 14].includes(document.length) || /^(\d)\1+$/.test(document)) {
    return { ok: false, error: "Informe um CPF (11 dígitos) ou CNPJ (14 dígitos) válido do titular que vai receber." };
  }
  const type = document.length === 11 ? "individual" : "company";
  if (input.type && String(input.type) !== type) {
    return {
      ok: false,
      error: type === "individual"
        ? "Documento de 11 dígitos é CPF: o tipo do recebedor precisa ser pessoa física."
        : "Documento de 14 dígitos é CNPJ: o tipo do recebedor precisa ser pessoa jurídica.",
    };
  }
  if (type === "individual" && name.split(" ").length < 2) {
    return { ok: false, error: "Para CPF, informe o nome civil completo do titular (nome e sobrenome)." };
  }
  const email = String(input.email ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, error: "Informe um e-mail válido do titular que vai receber." };
  }
  const phoneDigits = String(input.phone ?? "").replace(/\D/g, "");
  if (phoneDigits && (phoneDigits.length < 10 || phoneDigits.length > 13)) {
    return { ok: false, error: "Telefone inválido: informe DDD + número, ou deixe em branco." };
  }
  const pixKeyRaw = String(input.pixKey ?? "").trim();
  if (!pixKeyRaw) {
    return { ok: false, error: "Informe a chave PIX de saque. Ela precisa ser do mesmo titular do CPF/CNPJ cadastrado." };
  }
  const selectedPixKeyType = input.pixKeyType ? String(input.pixKeyType).trim().toLowerCase() : null;
  if (selectedPixKeyType && !PIX_KEY_TYPES.includes(selectedPixKeyType)) {
    return { ok: false, error: "Tipo de chave PIX inválido. Escolha CPF, CNPJ, e-mail, telefone ou aleatória." };
  }
  const pixDigits = pixKeyRaw.replace(/\D/g, "");
  const looksDocument = [11, 14].includes(pixDigits.length) && /^[\d.\-/ ]+$/.test(pixKeyRaw);
  let pixKey = pixKeyRaw;
  let pixKeyType = selectedPixKeyType;
  if (looksDocument || selectedPixKeyType === "cpf" || selectedPixKeyType === "cnpj") {
    if (![11, 14].includes(pixDigits.length)) {
      return { ok: false, error: "Chave PIX CPF/CNPJ inválida: informe 11 dígitos (CPF) ou 14 dígitos (CNPJ)." };
    }
    if (pixDigits !== document) {
      return { ok: false, error: "A chave PIX CPF/CNPJ precisa ser o documento do titular cadastrado. Confira o CPF/CNPJ e a chave." };
    }
    // Tipo deriva dos dígitos: CPF selecionado como CNPJ (ou o
    // contrário) é corrigido aqui, nunca enviado errado ao Pay.
    pixKey = pixDigits;
    pixKeyType = pixDigits.length === 11 ? "cpf" : "cnpj";
  } else if (pixKeyType === "email") {
    pixKey = pixKeyRaw.toLowerCase();
  } else if (pixKeyType === "phone") {
    pixKey = pixDigits;
  }
  return {
    ok: true,
    value: {
      name,
      document,
      email,
      phone: phoneDigits || null,
      type,
      pixKey,
      pixKeyType,
    },
  };
}

/** Valor de saque válido: positivo, 2 casas, dentro do saldo quando conhecido. */
export function validateWithdrawalAmount(
  amount: unknown,
  availableBalance: number | null,
): { ok: true; value: number } | { ok: false; error: string } {
  const value = round2(Number(amount));
  if (!Number.isFinite(value) || value <= 0) {
    return { ok: false, error: "Informe um valor de saque maior que zero." };
  }
  if (availableBalance != null && value > round2(availableBalance)) {
    return { ok: false, error: "O valor do saque é maior que o saldo disponível." };
  }
  return { ok: true, value };
}

export interface ZailomPayRecipient {
  participantId: string | null;
  recipientId: string | null;
  kycStatus: ZailomPayKycStatus;
  onboardingStatus: string | null;
  registrationStatus: string | null;
  registrationErrorCode: string | null;
  retryScheduled: boolean;
  /** Aprovação simulada/manual: nunca conta como aprovada. */
  simulated: boolean;
  /** Prova do Pay neste ambiente (sync/webhook Z2PAY). null = Pay antigo não informou. */
  kycApproved: boolean | null;
  /** Ambiente da prova: sandbox = aprovação automática de teste, sem documento. */
  environment: "sandbox" | "production" | null;
  testApproval: boolean;
  kycUrl: string | null;
  kycLinkError: string | null;
  raw: Record<string, unknown>;
}

function normalizeRecipient(payload: Record<string, any>): ZailomPayRecipient {
  const r = (payload?.recipient ?? payload?.data ?? payload) as Record<string, any>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  return {
    participantId: str(r?.participantId) ?? str(r?.participant_id) ?? str(r?.id),
    recipientId: str(r?.externalRecipientId) ?? str(r?.external_recipient_id) ??
      str(r?.recipientId) ?? str(r?.recipient_id),
    kycStatus: normalizeKycStatus(r?.kycStatus ?? r?.kyc_status ?? r?.status),
    onboardingStatus: str(r?.onboardingStatus) ?? str(r?.onboarding_status),
    registrationStatus: str(r?.registrationStatus) ?? str(r?.registration_status),
    registrationErrorCode: str(r?.errorCode) ?? str(r?.error_code) ??
      str(payload?.errorCode) ?? str(payload?.error_code),
    retryScheduled: payload?.retryScheduled === true,
    simulated: payload?.simulation === true || r?.simulation === true ||
      r?.kycSimulation === true || r?.kyc_simulation === true,
    kycApproved: typeof (r?.kycApproved ?? r?.kyc_approved ?? payload?.kycApproved) === "boolean"
      ? (r?.kycApproved ?? r?.kyc_approved ?? payload?.kycApproved) : null,
    environment: ["sandbox", "production"].includes(
      r?.kycEnvironment ?? r?.environment ?? payload?.kycEnvironment ?? payload?.environment)
      ? (r?.kycEnvironment ?? r?.environment ?? payload?.kycEnvironment ?? payload?.environment)
      : null,
    testApproval: r?.testApproval === true || payload?.testApproval === true,
    kycUrl: str(r?.kycUrl) ?? str(r?.kyc_url) ?? str(payload?.kycUrl),
    kycLinkError: str(payload?.kycLinkError?.message) ?? str(r?.kycLinkError?.message) ?? str(payload?.kyc_link_error) ?? str(r?.kyc_link_error),
    raw: r ?? {},
  };
}

const recipientHeaders = (config: ZailomPayConfig) => ({
  Authorization: `Bearer ${config.apiKey}`,
  "Content-Type": "application/json",
});

/**
 * Cadastra/atualiza o recebedor no Pay. externalOrganizationId é a chave
 * estável do Booking (empresa: company_id; autônomo: employee:<id>), então
 * repetir a chamada atualiza o mesmo recebedor, nunca duplica.
 */
export async function registerZailomPayRecipient(
  config: ZailomPayConfig,
  input: { externalOrganizationId: string; recipient: ValidatedRecipient },
  fetchImpl: FetchLike = fetch,
  timeoutMs = 20000,
): Promise<ZailomPayRecipient> {
  const r = input.recipient;
  const payload = await requestJson(fetchImpl, `${config.apiUrl}/api/v1/recipients`, {
    method: "POST",
    headers: recipientHeaders(config),
    body: JSON.stringify({
      externalOrganizationId: input.externalOrganizationId,
      externalUserId: input.externalOrganizationId,
      legalName: r.type === "company" ? r.name : undefined,
      displayName: r.name,
      personName: r.type === "individual" ? r.name : undefined,
      name: r.name,
      email: r.email,
      taxId: r.document,
      document: r.document,
      type: r.type,
      phone: r.phone ?? undefined,
      pixKey: r.pixKey,
      pixKeyType: r.pixKeyType ?? undefined,
    }),
  }, timeoutMs, { surfacePayMessage: true });
  return normalizeRecipient(payload);
}

export async function getZailomPayRecipient(
  config: ZailomPayConfig,
  participantId: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs = 15000,
): Promise<ZailomPayRecipient> {
  const payload = await requestJson(
    fetchImpl,
    `${config.apiUrl}/api/v1/recipients/${encodeURIComponent(participantId)}`,
    { headers: recipientHeaders(config) },
    timeoutMs,
    { surfacePayMessage: true },
  );
  const recipient = normalizeRecipient(payload);
  if (!recipient.participantId) recipient.participantId = participantId;
  return recipient;
}

/** Pede sincronização do status no provedor e devolve o vínculo atualizado. */
export async function syncZailomPayRecipient(
  config: ZailomPayConfig,
  participantId: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs = 20000,
): Promise<ZailomPayRecipient> {
  const payload = await requestJson(
    fetchImpl,
    `${config.apiUrl}/api/v1/recipients/${encodeURIComponent(participantId)}/sync`,
    { method: "POST", headers: recipientHeaders(config), body: "{}" },
    timeoutMs,
    { surfacePayMessage: true },
  );
  const mapped = payload?.mappedStatus ?? payload?.mapped_status;
  if (mapped || payload?.recipient) {
    const recipient = normalizeRecipient(payload);
    if (!recipient.participantId) recipient.participantId = participantId;
    if (mapped) recipient.kycStatus = normalizeKycStatus(mapped);
    if (payload?.simulation === true) recipient.simulated = true;
    if (typeof payload?.kycApproved === "boolean") recipient.kycApproved = payload.kycApproved;
    else if (recipient.kycStatus === "approved") recipient.kycApproved = true;
    if (["sandbox", "production"].includes(payload?.kycEnvironment ?? payload?.environment))
      recipient.environment = payload?.kycEnvironment ?? payload?.environment;
    if (payload?.testApproval === true) recipient.testApproval = true;
    return recipient;
  }
  return getZailomPayRecipient(config, participantId, fetchImpl, timeoutMs);
}

/** Link efêmero de KYC: mostrar na hora, nunca persistir. */
export async function createZailomPayKycLink(
  config: ZailomPayConfig,
  participantId: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs = 20000,
): Promise<{
  kycUrl: string | null; expiresAt: string | null;
  alreadyApproved: boolean; environment: "sandbox" | "production" | null;
  testApproval: boolean;
}> {
  const payload = await requestJson(
    fetchImpl,
    `${config.apiUrl}/api/v1/recipients/${encodeURIComponent(participantId)}/kyc-link`,
    { method: "POST", headers: recipientHeaders(config), body: "{}" },
    timeoutMs,
    { surfacePayMessage: true },
  );
  const data = (payload?.data ?? payload) as Record<string, any>;
  const kycUrl = typeof data?.kycUrl === "string" ? data.kycUrl
    : typeof data?.kyc_url === "string" ? data.kyc_url : "";
  // Já aprovado com prova neste ambiente não é erro: no sandbox é a
  // aprovação automática de teste (sem documento); em produção, a
  // verificação real já foi concluída. Quem chama rotula e segue.
  if (!kycUrl && (data?.alreadyApproved === true || data?.kycApproved === true)) {
    return {
      kycUrl: null,
      expiresAt: null,
      alreadyApproved: true,
      environment: ["sandbox", "production"].includes(data?.kycEnvironment ?? data?.environment)
        ? (data?.kycEnvironment ?? data?.environment) : null,
      testApproval: data?.testApproval === true,
    };
  }
  if (!kycUrl.startsWith("https://")) {
    throw new ZailomPayError(
      "O Zailom Pay não retornou o link de verificação agora. Tente novamente em instantes.",
      503,
      "zailom_pay_bad_response",
    );
  }
  return {
    kycUrl,
    expiresAt: typeof data?.expiresAt === "string" ? data.expiresAt : null,
    alreadyApproved: false,
    environment: ["sandbox", "production"].includes(data?.kycEnvironment ?? data?.environment)
      ? (data?.kycEnvironment ?? data?.environment) : null,
    testApproval: false,
  };
}

export interface ZailomPayBalance {
  available: number;
  pending: number;
  reserved: number;
  grossAvailable: number;
  paidSplit: number;
  withdrawn: number;
  kycStatus: string | null;
  providerWithdrawable: number | null;
  providerBalanceError: string | null;
  currency: string;
  raw: Record<string, unknown>;
}

export async function getZailomPayBalance(
  config: ZailomPayConfig,
  participantId: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs = 15000,
): Promise<ZailomPayBalance> {
  const payload = await requestJson(
    fetchImpl,
    `${config.apiUrl}/api/v1/recipients/${encodeURIComponent(participantId)}/balance`,
    { headers: recipientHeaders(config) },
    timeoutMs,
    { surfacePayMessage: true },
  );
  const b = (payload?.balance ?? payload?.data ?? payload) as Record<string, any>;
  const num = (...vals: unknown[]) => {
    for (const v of vals) {
      if (v == null || v === "") continue;
      const n = Number(v);
      if (Number.isFinite(n)) return round2(n);
    }
    return 0;
  };
  const provider = (b?.provider_balance ?? b?.providerBalance ?? null) as Record<string, any> | null;
  return {
    available: num(b?.available, b?.availableBalance, b?.available_balance, b?.balance),
    pending: num(b?.pending, b?.pending_split, b?.pendingBalance, b?.pending_balance),
    reserved: num(b?.reserved),
    grossAvailable: num(b?.gross_available, b?.grossAvailable, b?.available),
    paidSplit: num(b?.paid_split, b?.paidSplit),
    withdrawn: num(b?.withdrawn),
    kycStatus: typeof b?.kyc_status === "string" ? b.kyc_status : null,
    providerWithdrawable: provider ? num(provider.withdrawable) : null,
    providerBalanceError: typeof b?.provider_balance_error === "string"
      ? b.provider_balance_error : null,
    currency: typeof b?.currency === "string" ? b.currency : "BRL",
    raw: b ?? {},
  };
}

export interface ZailomPayWithdrawal {
  id: string;
  status: string;
  amount: number;
  pixKey: string | null;
  createdAt: string | null;
  raw: Record<string, unknown>;
}

function normalizeWithdrawal(w: Record<string, any>): ZailomPayWithdrawal {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  return {
    id: String(w?.id ?? w?.withdrawalId ?? w?.withdrawal_id ?? ""),
    status: String(w?.status ?? "pending"),
    amount: round2(Number(w?.amount) || 0),
    pixKey: str(w?.pixKey) ?? str(w?.pix_key),
    createdAt: str(w?.createdAt) ?? str(w?.created_at),
    raw: w ?? {},
  };
}

/**
 * Pedido de saque PIX. Idempotency-Key estável por pedido: repetir o mesmo
 * pedido (duplo clique/retry) devolve o mesmo saque, nunca saca duas vezes.
 */
export async function createZailomPayWithdrawal(
  config: ZailomPayConfig,
  input: { participantId: string; amount: number; pixKey: string; idempotencyKey: string },
  fetchImpl: FetchLike = fetch,
  timeoutMs = 20000,
): Promise<ZailomPayWithdrawal> {
  const payload = await requestJson(
    fetchImpl,
    `${config.apiUrl}/api/v1/recipients/${encodeURIComponent(input.participantId)}/withdrawals`,
    {
      method: "POST",
      headers: { ...recipientHeaders(config), "Idempotency-Key": input.idempotencyKey },
      body: JSON.stringify({
        amount: round2(input.amount),
        currency: "BRL",
        pixKey: input.pixKey,
        idempotencyKey: input.idempotencyKey,
      }),
    },
    timeoutMs,
    { surfacePayMessage: true },
  );
  const withdrawal = normalizeWithdrawal(
    (payload?.withdrawal ?? payload?.data ?? payload) as Record<string, any>,
  );
  if (!withdrawal.id) {
    throw new ZailomPayError(
      "O Zailom Pay não confirmou o pedido de saque. Confira o saldo e os saques antes de pedir de novo.",
      503,
      "zailom_pay_bad_response",
    );
  }
  return withdrawal;
}

export async function listZailomPayWithdrawals(
  config: ZailomPayConfig,
  participantId: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs = 15000,
): Promise<ZailomPayWithdrawal[]> {
  const payload = await requestJson(
    fetchImpl,
    `${config.apiUrl}/api/v1/recipients/${encodeURIComponent(participantId)}/withdrawals`,
    { headers: recipientHeaders(config) },
    timeoutMs,
    { surfacePayMessage: true },
  );
  const list = (payload?.withdrawals ?? payload?.data ?? payload?.items ?? []) as unknown;
  return Array.isArray(list)
    ? list.map((w) => normalizeWithdrawal(w as Record<string, any>)).filter((w) => w.id)
    : [];
}

export async function cancelZailomPayWithdrawal(
  config: ZailomPayConfig,
  input: { participantId: string; withdrawalId: string },
  fetchImpl: FetchLike = fetch,
  timeoutMs = 20000,
): Promise<ZailomPayWithdrawal> {
  const payload = await requestJson(
    fetchImpl,
    `${config.apiUrl}/api/v1/recipients/${encodeURIComponent(input.participantId)}/withdrawals/${encodeURIComponent(input.withdrawalId)}/cancel`,
    { method: "POST", headers: recipientHeaders(config), body: "{}" },
    timeoutMs,
    { surfacePayMessage: true },
  );
  return normalizeWithdrawal(
    (payload?.withdrawal ?? payload?.data ?? payload) as Record<string, any>,
  );
}

// ============================================================================
// Cartões salvos do cliente (Zailom Pay / Z2PAY)
//
// externalId do cliente no Pay = id do usuário autenticado no Booking
// (auth.users.id), sempre derivado no servidor — nunca aceito do navegador.
// O Pay guarda o cartão na Z2PAY e devolve só dados mascarados; o Booking
// não grava tabela local de cartões (sem PAN, sem CVV, sem token salvo).
// ============================================================================

export interface ZailomPayCardValidation {
  amount_minor: number;
  currency: string;
  refunded_automatically: boolean;
  card_type?: string;
  debit_supported?: boolean;
  refunded?: boolean;
  refund_pending?: boolean;
  message: string;
}

export interface ZailomPayTokenizerConfig {
  company_id: string;
  environment: string;
  api_base_url: string;
  /** Aviso da validação R$ 1,23 + estorno, p/ a tela mostrar antes de salvar. */
  card_validation: ZailomPayCardValidation | null;
}

export interface ZailomPaySavedCard {
  id: string;
  /** Só "credit" é salvo/usável online; débito só local/maquininha. */
  card_type: "credit" | "debit";
  brand: string | null;
  last4: string;
  holder_name: string | null;
  exp_month: number | null;
  exp_year: number | null;
  status: string;
}

export interface ZailomPayCardChargeInput {
  token?: string;
  card_id?: string;
  save?: boolean;
  card_type: "credit";
  external_customer_id: string;
}

export interface CardPayerInput {
  name?: string;
  email?: string;
  phone?: string;
  document?: string;
  cpf_cnpj?: string;
}

const SENSITIVE_CARD_KEYS = new Set([
  "number", "card_number", "pan", "cvv", "ccv", "csc", "security_code",
  "creditcard", "credit_card", "method_data", "expiry", "expiration",
  "expiry_month", "expiry_year", "exp_month", "exp_year",
]);

/**
 * true se o corpo traz PAN/CVV (ou o formato antigo do Asaas) em qualquer
 * nível. O Booking recusa: tokenização é só no navegador, direto na Z2PAY.
 */
export function containsSensitiveCardData(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object" || depth > 6) return false;
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_CARD_KEYS.has(key.toLowerCase())) return true;
    if (containsSensitiveCardData(inner, depth + 1)) return true;
  }
  return false;
}

export function sanitizeCardPayer(payer: unknown): {
  name: string; email?: string; phone?: string; document: string;
} | null {
  if (!payer || typeof payer !== "object") return null;
  const p = payer as CardPayerInput;
  const name = String(p.name ?? "").trim().slice(0, 160);
  const document = String(p.document ?? p.cpf_cnpj ?? "").replace(/\D/g, "");
  const email = String(p.email ?? "").trim().slice(0, 200);
  const phone = String(p.phone ?? "").replace(/\D/g, "").slice(0, 15);
  if (!name || !(document.length === 11 || document.length === 14)) return null;
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return null;
  return { name, document, ...(email ? { email } : {}), ...(phone ? { phone } : {}) };
}

/**
 * Valida o bloco `card` do checkout e monta o que vai ao Pay.
 * externalCustomerId vem da sessão autenticada; qualquer valor do corpo é
 * ignorado. Retorna null quando não há cartão (PIX/boleto/hosted checkout).
 */
export const DEBIT_NOT_SUPPORTED_MESSAGE =
  "Cartão de débito não pode ser salvo nem usado no pagamento online. " +
  "Débito só no local, na maquininha da empresa. Online, use cartão " +
  "de crédito ou outro método aceito pela empresa (PIX ou boleto). " +
  "Nada foi cobrado nem salvo.";

/** card_type declarado: ausente/crédito = credit; débito recusa claro. */
export function normalizeDeclaredCardType(value: unknown): "credit" {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!v || v === "credit" || v === "credit_card") return "credit";
  if (v === "debit" || v === "debit_card")
    throw new ZailomPayError(DEBIT_NOT_SUPPORTED_MESSAGE, 422, "debit_card_not_supported");
  throw new ZailomPayError("Tipo de cartão inválido. Só cartão de crédito pode ser salvo.", 400, "invalid_card_type");
}

export function validateZailomPayCardInput(input: {
  card: unknown;
  legacySavedCardId?: unknown;
  method: string;
  externalCustomerId: string | null;
}): ZailomPayCardChargeInput | null {
  const legacyId = typeof input.legacySavedCardId === "string" && input.legacySavedCardId.trim()
    ? input.legacySavedCardId.trim() : null;
  const raw = input.card && typeof input.card === "object"
    ? { ...(input.card as Record<string, unknown>) }
    : legacyId ? { card_id: legacyId } : null;
  if (!raw) return null;
  const method = String(input.method || "").toUpperCase();
  if (method === "DEBIT_CARD") {
    // Z2PAY não documenta débito tokenizado/salvo: só credit_card.
    throw new ZailomPayError(DEBIT_NOT_SUPPORTED_MESSAGE, 422, "debit_card_not_supported");
  }
  normalizeDeclaredCardType(raw.card_type);
  if (method !== "CREDIT_CARD") {
    throw new ZailomPayError("Cartão salvo/token só pode ser usado em pagamento com cartão de crédito.", 400, "card_method_mismatch");
  }
  if (!input.externalCustomerId) {
    throw new ZailomPayError("Faça login para pagar com cartão salvo ou salvar o cartão.", 401, "card_auth_required");
  }
  const token = typeof raw.token === "string" ? raw.token.trim() : "";
  const cardId = typeof raw.card_id === "string" ? raw.card_id.trim() : "";
  if (Boolean(token) === Boolean(cardId)) {
    throw new ZailomPayError("Informe um cartão salvo ou um novo cartão, não os dois.", 400, "card_input_invalid");
  }
  if (token && (token.length < 8 || token.length > 512 || /\s/.test(token))) {
    throw new ZailomPayError("Não foi possível validar o cartão informado. Confira os dados e tente novamente.", 400, "card_token_invalid");
  }
  if (cardId && !/^[A-Za-z0-9_-]{3,128}$/.test(cardId)) {
    throw new ZailomPayError("Cartão salvo inválido. Escolha outro cartão.", 400, "card_id_invalid");
  }
  const save = raw.save === true;
  if (save && !token) {
    throw new ZailomPayError("Só um cartão novo pode ser salvo durante o pagamento.", 400, "card_save_invalid");
  }
  return {
    ...(token ? { token } : {}),
    ...(cardId ? { card_id: cardId } : {}),
    ...(token ? { save } : {}),
    card_type: "credit" as const,
    external_customer_id: input.externalCustomerId,
  };
}

function parseCardExp(card: Record<string, any>): { month: number | null; year: number | null } {
  const month = Number(card.exp_month ?? card.expiry_month ?? card.expiration_month);
  const year = Number(card.exp_year ?? card.expiry_year ?? card.expiration_year);
  if (Number.isInteger(month) && month >= 1 && month <= 12 && Number.isInteger(year) && year >= 2000) {
    return { month, year };
  }
  const exp = String(card.exp ?? card.expiration ?? card.expiry ?? "").trim();
  const m = exp.match(/^(\d{1,2})\s*[/-]\s*(\d{2,4})$/);
  if (m) {
    const mm = Number(m[1]);
    let yy = Number(m[2]);
    if (yy < 100) yy += 2000;
    if (mm >= 1 && mm <= 12) return { month: mm, year: yy };
  }
  return { month: null, year: null };
}

export function normalizeZailomPayCard(payload: unknown): ZailomPaySavedCard | null {
  const card = ((payload as any)?.card ?? payload) as Record<string, any> | null;
  if (!card || typeof card !== "object") return null;
  const id = String(card.id ?? card.card_id ?? "").trim();
  const last4 = String(card.last4 ?? card.last_four ?? card.card_last4 ?? "").replace(/\D/g, "").slice(-4);
  if (!id || !/^\d{4}$/.test(last4)) return null;
  const { month, year } = parseCardExp(card);
  const brand = String(card.brand ?? card.card_brand ?? "").trim();
  const holder = String(card.holder_name ?? card.holder ?? "").trim();
  const declaredType = String(card.card_type ?? card.cardType ?? card.type ?? "").trim().toLowerCase();
  return {
    id,
    card_type: declaredType === "debit" || declaredType === "debit_card" ? "debit" : "credit",
    brand: brand || null,
    last4,
    holder_name: holder || null,
    exp_month: month,
    exp_year: year,
    status: String(card.status ?? "active").trim().toLowerCase() || "active",
  };
}

export function normalizeZailomPayCards(payload: unknown): ZailomPaySavedCard[] {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as any)?.cards) ? (payload as any).cards
    : Array.isArray((payload as any)?.data) ? (payload as any).data : [];
  return list.map(normalizeZailomPayCard).filter((c): c is ZailomPaySavedCard => Boolean(c));
}

const payHeaders = (config: ZailomPayConfig) => ({
  Authorization: `Bearer ${config.apiKey}`,
  "Content-Type": "application/json",
});

export function normalizeCardValidation(raw: unknown): ZailomPayCardValidation | null {
  const v = (raw && typeof raw === "object" ? raw : null) as Record<string, any> | null;
  if (!v || !Number.isInteger(v.amount_minor) || typeof v.message !== "string") return null;
  return {
    amount_minor: v.amount_minor,
    currency: String(v.currency ?? "BRL"),
    refunded_automatically: v.refunded_automatically !== false,
    ...(typeof v.card_type === "string" ? { card_type: v.card_type } : {}),
    ...(typeof v.debit_supported === "boolean" ? { debit_supported: v.debit_supported } : {}),
    ...(typeof v.refunded === "boolean" ? { refunded: v.refunded } : {}),
    ...(typeof v.refund_pending === "boolean" ? { refund_pending: v.refund_pending } : {}),
    message: v.message.slice(0, 300),
  };
}

export async function getZailomPayTokenizerConfig(
  config: ZailomPayConfig,
  fetchImpl: FetchLike = fetch,
): Promise<ZailomPayTokenizerConfig> {
  const payload = await requestJson(fetchImpl, `${config.apiUrl}/v1/payment-methods/tokenizer-config`, {
    headers: payHeaders(config),
  }, 10000, { surfacePayMessage: true });
  const cfg = (payload?.tokenizer_config ?? payload?.config ?? payload) as Record<string, any>;
  const companyId = String(cfg?.company_id ?? cfg?.companyId ?? "").trim();
  const apiBaseUrl = String(cfg?.api_base_url ?? cfg?.apiUrl ?? cfg?.api_url ?? "").trim();
  if (!companyId || !/^https:\/\//i.test(apiBaseUrl)) {
    throw new ZailomPayError("O cadastro de cartão está indisponível neste ambiente agora. Tente novamente em instantes.", 503, "tokenizer_not_configured");
  }
  return {
    company_id: companyId,
    environment: String(cfg?.environment ?? config.environment ?? "sandbox"),
    api_base_url: apiBaseUrl.replace(/\/+$/, ""),
    card_validation: normalizeCardValidation(cfg?.card_validation),
  };
}

export async function listZailomPayCustomerCards(
  config: ZailomPayConfig,
  externalCustomerId: string,
  fetchImpl: FetchLike = fetch,
): Promise<ZailomPaySavedCard[]> {
  const payload = await requestJson(
    fetchImpl,
    `${config.apiUrl}/v1/customers/${encodeURIComponent(externalCustomerId)}/cards`,
    { headers: payHeaders(config) },
    10000,
    { surfacePayMessage: true },
  );
  return normalizeZailomPayCards(payload);
}

export async function addZailomPayCustomerCard(
  config: ZailomPayConfig,
  externalCustomerId: string,
  input: { token: string; card_type?: unknown; payer: NonNullable<ReturnType<typeof sanitizeCardPayer>> },
  fetchImpl: FetchLike = fetch,
): Promise<{ card: ZailomPaySavedCard; validation: ZailomPayCardValidation | null }> {
  const payload = await requestJson(
    fetchImpl,
    `${config.apiUrl}/v1/customers/${encodeURIComponent(externalCustomerId)}/cards`,
    {
      method: "POST",
      headers: payHeaders(config),
      body: JSON.stringify({
        token: input.token,
        card_type: normalizeDeclaredCardType(input.card_type),
        payer: input.payer,
      }),
    },
    15000,
    { surfacePayMessage: true },
  );
  const card = normalizeZailomPayCard(payload);
  if (!card) {
    throw new ZailomPayError("O cartão foi enviado, mas não foi possível confirmar o cadastro. Atualize a carteira antes de tentar de novo.", 503, "zailom_pay_bad_response");
  }
  return { card, validation: normalizeCardValidation(payload?.validation) };
}

export async function deleteZailomPayCustomerCard(
  config: ZailomPayConfig,
  externalCustomerId: string,
  cardId: string,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  await requestJson(
    fetchImpl,
    `${config.apiUrl}/v1/customers/${encodeURIComponent(externalCustomerId)}/cards/${encodeURIComponent(cardId)}`,
    { method: "DELETE", headers: payHeaders(config) },
    10000,
    { surfacePayMessage: true },
  );
}
