import { supabase } from "./supabaseClient";

/**
 * Booking é a fonte única de pessoas/permissões do Zailom Flow.
 * Papel no Flow derivado das permissões do Booking:
 *  chatbot.view -> viewer | chatbot.edit/chatbot.manage -> editor
 *  chatbot.manage_instances/whatsapp.manage/whatsapp.connect_instance -> admin
 *  employees.role='owner' -> owner (só proprietário definido; quem
 *  cadastrou a empresa NÃO vira membro).
 */
export const FLOW_PERMISSION_CODES = [
  "chatbot.view", "chatbot.edit", "chatbot.manage",
  "chatbot.manage_instances", "whatsapp.manage", "whatsapp.connect_instance",
] as const;

export type FlowRole = "owner" | "admin" | "editor" | "viewer";

export function deriveFlowRole(codes: string[]): FlowRole | null {
  const has = (c: string) => codes.includes(c);
  if (has("chatbot.manage_instances") || has("whatsapp.manage") || has("whatsapp.connect_instance")) return "admin";
  if (has("chatbot.edit") || has("chatbot.manage")) return "editor";
  if (has("chatbot.view")) return "viewer";
  return null;
}

const CODE_MESSAGES: Record<string, string> = {
  invalid_format: "A chave do Flow salva é antiga/inválida (não é zf_live_). Clique em “Reprovisionar Flow” para gerar uma chave nova.",
  flow_key_invalid_format: "A chave do Flow salva é antiga/inválida (não é zf_live_). Clique em “Reprovisionar Flow” para gerar uma chave nova.",
  not_found: "A chave do Flow salva não foi encontrada no Flow (antiga ou de outro workspace). Reprovisione para gerar uma chave nova.",
  revoked: "A chave do Flow salva foi revogada. Reprovisione para gerar uma chave nova.",
  expired: "A chave do Flow salva expirou. Reprovisione para gerar uma chave nova.",
  insufficient_scope: "A chave do Flow não tem permissão para esta operação. Reprovisione para gerar uma chave com as permissões certas.",
  missing_scopes: "A chave do Flow está sem as permissões necessárias. Reprovisione para gerar uma chave nova.",
  not_connected: "Integração do Flow não conectada. Reprovisione ou conecte uma chave nova.",
  flow_unreachable: "O Zailom Flow não respondeu agora (fora do ar ou sem conexão). Tente de novo em instantes.",
  flow_members_endpoint_missing: "O Flow ainda não aceita a sincronização de membros nesta versão. As permissões ficaram salvas no Booking e serão enviadas quando o Flow atualizar.",
  flow_owner_required: "Defina o proprietário da empresa no Booking antes de provisionar o Flow: sem proprietário, o workspace fica sem membro humano.",
  forbidden: "Seu acesso não permite gerenciar a integração do Flow desta empresa.",
  unauthorized: "Sua sessão expirou. Entre de novo e tente outra vez.",
};

export function flowMessagePt(code?: string | null, message?: string | null, status?: number | null): string {
  if (code && CODE_MESSAGES[code]) return CODE_MESSAGES[code];
  if (message && /[áàâãéêíóôõúç]/i.test(message) && !/edge function|non-2xx/i.test(message)) return message;
  if (status === 401 || status === 403) return "O Flow recusou a chave salva (revogada, expirada ou sem permissão). Reprovisione para gerar uma chave nova.";
  if (!status || status >= 500) return CODE_MESSAGES.flow_unreachable;
  return "Não foi possível concluir a operação com o Flow. Tente de novo; se repetir, reprovisione a integração.";
}

/** Extrai código+mensagem PT do erro de uma Edge Function, nunca o cru inglês. */
export async function edgeErrorPt(error: any, data?: any): Promise<string> {
  let body: any = data?.error || data?.code ? data : null;
  if (!body && error?.context) {
    try {
      const ctx = error.context;
      if (typeof ctx.clone === "function") body = await ctx.clone().json().catch(() => null);
      if (!body && typeof ctx.text === "function") {
        const text = await ctx.text().catch(() => "");
        try { body = JSON.parse(text); } catch { body = null; }
      }
    } catch { body = null; }
  }
  const code = body?.code ?? (typeof body?.error === "string" ? body.error : null);
  return flowMessagePt(code, body?.message ?? body?.detail ?? null, body?.status ?? error?.context?.status ?? null);
}

export interface FlowMembersSyncResult { ok: boolean; message: string; pending?: unknown[]; members?: number }

/** Envia a lista completa de membros ao Flow. Nunca lança; erro vem em PT. */
export async function syncFlowMembers(companyId: string, reason = "manual"): Promise<FlowMembersSyncResult> {
  try {
    const { data, error } = await supabase.functions.invoke("chatbot-integration", {
      body: { action: "sync-members", company_id: companyId, reason },
    });
    if (error || data?.error || data?.success === false) {
      return { ok: false, message: await edgeErrorPt(error, data), pending: data?.pending };
    }
    return {
      ok: true,
      message: data?.message || "Membros do Flow sincronizados.",
      pending: data?.pending,
      members: data?.members_count,
    };
  } catch {
    return { ok: false, message: CODE_MESSAGES.flow_unreachable };
  }
}
