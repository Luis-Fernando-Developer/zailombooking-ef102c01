import { supabase } from "@/lib/supabaseClient";

// Tokenização de cartão no navegador, direto na Z2PAY.
// PAN/CVV existem só nestes campos e na chamada ao Tokenizer: nunca são
// enviados ao Booking (Edge Functions recebem apenas o token gerado).

const TOKENIZER_CDN = "https://cdn.z2pay.com/assets/tokenizer.js";

type TokenizerConfig = { company_id: string; environment: string; api_base_url: string };

declare global {
  interface Window {
    Z2Pay?: {
      Tokenizer: (opts: { companyId: string; apiUrl: string }) => {
        createCardToken: (card: {
          number: string;
          holder: string;
          document: string;
          cvv: string;
          expiration: string;
        }) => Promise<unknown>;
      };
    };
  }
}

let scriptPromise: Promise<void> | null = null;
const configCache = new Map<string, TokenizerConfig>();

function loadTokenizerScript(): Promise<void> {
  if (window.Z2Pay?.Tokenizer) return Promise.resolve();
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = TOKENIZER_CDN;
      script.async = true;
      script.onload = () => (window.Z2Pay?.Tokenizer ? resolve() : reject(new Error("tokenizer_unavailable")));
      script.onerror = () => { scriptPromise = null; reject(new Error("tokenizer_unavailable")); };
      document.head.appendChild(script);
    });
  }
  return scriptPromise;
}

async function tokenizerConfig(companyId: string): Promise<TokenizerConfig> {
  const cached = configCache.get(companyId);
  if (cached) return cached;
  const { data, error } = await supabase.functions.invoke("client-payment-methods", {
    body: { action: "tokenizer-config", company_id: companyId },
  });
  if (error || data?.error || !data?.config?.company_id || !data?.config?.api_base_url) {
    throw new Error(data?.error || "O cadastro de cartão está indisponível agora. Tente novamente em instantes.");
  }
  const config = data.config as TokenizerConfig;
  configCache.set(companyId, config);
  return config;
}

export interface NewCardInput {
  number: string;
  holder: string;
  document: string;
  cvv: string;
  expMonth: string;
  expYear: string;
}

export function validateNewCard(card: NewCardInput): string | null {
  const number = card.number.replace(/\D/g, "");
  if (number.length < 13 || number.length > 19) return "Confira o número do cartão.";
  if (!card.holder.trim()) return "Informe o nome impresso no cartão.";
  const document = card.document.replace(/\D/g, "");
  if (document.length !== 11 && document.length !== 14) return "Confira o CPF/CNPJ do titular do cartão.";
  if (!/^\d{3,4}$/.test(card.cvv)) return "Confira o código de segurança do cartão.";
  const month = Number(card.expMonth);
  const year = Number(card.expYear);
  if (!/^\d{1,2}$/.test(card.expMonth) || month < 1 || month > 12) return "Confira o mês de validade do cartão.";
  if (!/^\d{4}$/.test(card.expYear)) return "Confira o ano de validade com quatro dígitos.";
  const now = new Date();
  if (year < now.getFullYear() || (year === now.getFullYear() && month < now.getMonth() + 1)) {
    return "Este cartão está vencido. Confira a validade.";
  }
  return null;
}

/** Gera o token na Z2PAY. Quem chama limpa número/CVV dos campos em seguida. */
export async function tokenizeCard(companyId: string, card: NewCardInput): Promise<string> {
  const invalid = validateNewCard(card);
  if (invalid) throw new Error(invalid);
  const [config] = await Promise.all([tokenizerConfig(companyId), loadTokenizerScript()]);
  let result: unknown;
  try {
    result = await window.Z2Pay!.Tokenizer({ companyId: config.company_id, apiUrl: config.api_base_url })
      .createCardToken({
        number: card.number.replace(/\D/g, ""),
        holder: card.holder.trim(),
        document: card.document.replace(/\D/g, ""),
        cvv: card.cvv,
        expiration: `${card.expMonth.padStart(2, "0")}/${card.expYear}`,
      });
  } catch {
    throw new Error("Não foi possível validar o cartão informado. Confira os dados e tente novamente.");
  }
  const token = typeof result === "string"
    ? result
    : String((result as any)?.token ?? (result as any)?.id ?? "");
  if (!token || /\s/.test(token)) {
    throw new Error("Não foi possível validar o cartão informado. Confira os dados e tente novamente.");
  }
  return token;
}
