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
  // A taxa nunca come a parte do autônomo nem deixa a empresa negativa.
  fee = Math.min(fee, round2(total - autonomous));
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
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    payload = { message: raw };
  }
  if (!response.ok) {
    const message = payload?.error?.message || payload?.message ||
      `O Zailom Pay recusou a operação (HTTP ${response.status}).`;
    throw new ZailomPayError(String(message), response.status >= 500 ? 503 : 400,
      String(payload?.error?.code || "zailom_pay_rejected"));
  }
  return payload;
}

function normalizeCharge(payload: Record<string, any>): ZailomPayCharge {
  const charge = (payload?.charge ?? payload) as Record<string, any>;
  const id = String(charge?.id ?? "");
  if (!id) {
    throw new ZailomPayError("O Zailom Pay não retornou o identificador da cobrança.", 503, "zailom_pay_bad_response");
  }
  return {
    id,
    status: String(charge?.status ?? "pending"),
    checkout_url: charge?.checkout_url ?? charge?.invoice_url ?? null,
    pix_qr_code: charge?.pix_qr_code ?? null,
    pix_payload: charge?.pix_payload ?? charge?.pix_copy_paste ?? null,
    bank_slip_url: charge?.bank_slip_url ?? null,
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
