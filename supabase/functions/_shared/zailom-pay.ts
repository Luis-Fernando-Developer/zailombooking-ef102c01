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
}

export function zailomPayConfigFromEnv(
  getEnv: (name: string) => string | undefined,
): ZailomPayConfig | null {
  const apiUrl = (getEnv("ZAILOM_PAY_API_URL") ?? "").trim().replace(/\/$/, "");
  const apiKey = (getEnv("ZAILOM_PAY_API_KEY") ?? "").trim();
  if (!apiUrl || !apiKey) return null;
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
  return { apiUrl, apiKey };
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
  /** Chave PIX de recebimento: é só isso que empresa/autônomo cadastram. */
  companyPixKey: string | null;
  autonomousPixKey: string | null;
  split: ZailomPaySplit;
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
): Promise<Record<string, any>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (e) {
    const aborted = (e as Error)?.name === "AbortError";
    throw new ZailomPayError(
      aborted
        ? "O Zailom Pay demorou para responder. Nenhum pagamento foi confirmado; tente novamente."
        : "Não foi possível falar com o Zailom Pay. Nenhum pagamento foi confirmado; tente novamente.",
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
  if (!response.ok || !parsedJson) {
    const code = parsedJson ? String(payload?.error?.code || "zailom_pay_rejected") : "zailom_pay_bad_response";
    console.error(`[ZAILOM_PAY] HTTP ${response.status} code=${code} json=${parsedJson}`);
    // Só mensagens conhecidas (por código) chegam ao cliente; qualquer
    // outra coisa do Pay vira mensagem genérica, sem detalhe interno.
    const known: Record<string, string> = {
      invalid_method: "Este método de pagamento não é aceito para esta cobrança. Escolha outro método.",
      invalid_amount: "O valor desta cobrança é inválido. Nenhum pagamento foi confirmado.",
      payer_invalid: "Os dados do pagador são inválidos. Confira e tente novamente.",
      recipient_missing: "Falta a chave PIX de recebimento de quem vai receber. Nenhum pagamento foi confirmado.",
      charge_not_found: "A cobrança não foi encontrada no Zailom Pay. Nenhum pagamento foi confirmado.",
    };
    const message = known[code] ??
      "O Zailom Pay não conseguiu processar a operação agora. Nenhum pagamento foi confirmado; tente novamente.";
    throw new ZailomPayError(message, response.status >= 500 || !parsedJson ? 503 : 400, code);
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
        company_pix_key: input.companyPixKey,
        autonomous_pix_key: input.autonomousPixKey,
      },
      split: {
        autonomous_amount: input.split.autonomous_amount,
        company_amount: input.split.company_amount,
        zailom_fee_amount: input.split.zailom_fee_amount,
        autonomous_share_pct: input.split.autonomous_share_pct,
      },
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
export function assertZailomPayChargeUsable(charge: ZailomPayCharge, method: string): void {
  const mapped = mapZailomPayStatus(charge.status);
  if (mapped && mapped !== "pending") return;
  const m = String(method || "").toUpperCase();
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
