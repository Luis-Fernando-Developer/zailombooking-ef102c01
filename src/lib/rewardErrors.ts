/**
 * Tradutor puro de erros do módulo de brindes para português acionável.
 *
 * A tela nunca mostra o erro cru do banco/PostgREST: cada caso conhecido
 * vira uma frase dizendo o que aconteceu e o que fazer. Erro desconhecido
 * cai num fallback claro, sem vazar nome de tabela/coluna/constraint.
 */

export type RewardErrorAction = "salvar" | "excluir" | "carregar";

type ErrorLike = {
  code?: unknown;
  message?: unknown;
  details?: unknown;
  hint?: unknown;
  status?: unknown;
};

function textOf(error: unknown): string {
  if (!error) return "";
  if (typeof error === "string") return error;
  const e = error as ErrorLike;
  return [e.code, e.message, e.details, e.hint]
    .filter((part): part is string => typeof part === "string")
    .join(" ");
}

function codeOf(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  const code = (error as ErrorLike).code;
  return typeof code === "string" ? code : "";
}

const ACTION_VERB: Record<RewardErrorAction, string> = {
  salvar: "salvar o brinde",
  excluir: "excluir o brinde",
  carregar: "carregar os brindes",
};

/**
 * Converte um erro (Supabase/PostgREST/rede) numa mensagem em português
 * pronta para o toast. `action` diz em qual operação o erro aconteceu.
 */
export function rewardErrorMessage(
  error: unknown,
  action: RewardErrorAction = "salvar",
): string {
  const code = codeOf(error);
  const text = textOf(error);
  const lower = text.toLowerCase();
  const verb = ACTION_VERB[action];

  // Tabela/coluna ainda não existe no banco (migration pendente) — caso da
  // foto: client_reward_services faltando, PostgREST PGRST205.
  if (
    code === "PGRST205" ||
    code === "PGRST204" ||
    code === "42P01" ||
    code === "42703" ||
    lower.includes("schema cache") ||
    lower.includes("could not find the table") ||
    lower.includes("could not find the") && lower.includes("column") ||
    lower.includes("does not exist")
  ) {
    return `Não foi possível ${verb}: o banco de dados ainda não foi atualizado para brindes. Avise o suporte para aplicar a atualização e tente de novo.`;
  }

  // Permissão / RLS.
  if (
    code === "42501" ||
    code === "PGRST301" ||
    lower.includes("row-level security") ||
    lower.includes("row level security") ||
    lower.includes("permission denied") ||
    lower.includes("not authorized") ||
    lower.includes("jwt")
  ) {
    return `Você não tem permissão para ${verb}. Peça a um administrador da empresa para liberar seu acesso a serviços e tente de novo.`;
  }

  // Referência quebrada: serviço/brinde apagado ou de outra empresa.
  if (
    code === "23503" ||
    lower.includes("foreign key") ||
    lower.includes("violates foreign key constraint")
  ) {
    return `Não foi possível ${verb}: um dos serviços selecionados não existe mais ou não pertence a esta empresa. Atualize a página, confira os serviços do brinde e tente de novo.`;
  }

  // Duplicado: mesmo serviço duas vezes no brinde / registro repetido.
  if (
    code === "23505" ||
    lower.includes("duplicate key") ||
    lower.includes("unique constraint") ||
    lower.includes("already exists")
  ) {
    return `Não foi possível ${verb}: esse vínculo já existe (serviço repetido no brinde). Remova a repetição e tente de novo.`;
  }

  // Valor fora da regra (check constraint / número inválido).
  if (
    code === "23514" ||
    code === "22P02" ||
    code === "22003" ||
    lower.includes("check constraint") ||
    lower.includes("invalid input syntax") ||
    lower.includes("out of range")
  ) {
    return `Não foi possível ${verb}: algum valor está fora da regra (confira valor do brinde, validade em dias e quantidade de procedimentos). Corrija e tente de novo.`;
  }

  // Campo obrigatório vazio.
  if (
    code === "23502" ||
    lower.includes("not-null") ||
    lower.includes("null value in column")
  ) {
    return `Não foi possível ${verb}: falta preencher um campo obrigatório do brinde. Confira nome e serviços selecionados e tente de novo.`;
  }

  // Rede / servidor fora do ar.
  if (
    lower.includes("failed to fetch") ||
    lower.includes("network") ||
    lower.includes("fetch failed") ||
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("econnrefused") ||
    lower.includes("load failed")
  ) {
    return `Não foi possível ${verb}: falha de conexão. Confira sua internet e tente de novo.`;
  }

  // Mensagens nossas, já em português e acionáveis, passam como estão.
  if (
    text &&
    !lower.includes("supabase") &&
    !lower.includes("postgrest") &&
    /[ãõçáéíóúâêôà]/i.test(text) &&
    text.length <= 200
  ) {
    return text;
  }

  return `Não foi possível ${verb} agora. Tente de novo; se continuar, avise o suporte informando o horário do erro.`;
}
