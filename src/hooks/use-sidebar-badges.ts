import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/lib/supabaseClient";

export type BadgeSeverity = "red" | "yellow";
export interface BadgeInfo {
  count: number;
  severity: BadgeSeverity;
}
export type SidebarBadges = Partial<Record<string, BadgeInfo>>;

async function countQuery(p: any): Promise<number> {
  const r = await p;
  return (r?.count as number) ?? 0;
}

/**
 * Contagens em tempo real para os badges do sidebar.
 * - Vermelho: demanda IMEDIATA do usuário (notificações, mensagens, reagendamento).
 * - Amarelo: demanda APROVAÇÃO/atenção do gestor (solicitações pendentes).
 */
/** Mensagens não lidas do bate-papo (geral + diretas para mim), pela mesma
 * regra da tela de chat: depois do last_read_at de cada conversa. */
async function chatUnread(companyId: string, userId: string): Promise<number> {
  const [{ data: reads }, { data: msgs }] = await Promise.all([
    supabase.from("chat_reads").select("thread_key, last_read_at")
      .eq("company_id", companyId).eq("user_id", userId),
    supabase.from("chat_messages")
      .select("channel_type, sender_user_id, recipient_user_id, created_at")
      .eq("company_id", companyId).neq("sender_user_id", userId)
      .or(`channel_type.eq.general,recipient_user_id.eq.${userId}`)
      .order("created_at", { ascending: false }).limit(500),
  ]);
  const readMap: Record<string, string> = {};
  (reads ?? []).forEach((r: any) => { readMap[r.thread_key] = r.last_read_at; });
  return (msgs ?? []).filter((m: any) => {
    const key = m.channel_type === "general" ? "general" : m.sender_user_id;
    const lr = readMap[key];
    return !lr || m.created_at > lr;
  }).length;
}

export function useSidebarBadges(companyId?: string, userId?: string): SidebarBadges {
  const [badges, setBadges] = useState<SidebarBadges>({});

  const refresh = useCallback(async () => {
    if (!companyId) return;
    const today = new Date().toISOString().slice(0, 10);

    const [agendamentos, solicitacoes, ausencias, horarios, realocacao, notificacoes, batePapo] = await Promise.all([
      countQuery(
        supabase
          .from("bookings")
          .select("id", { count: "exact", head: true })
          .eq("company_id", companyId)
          .eq("booking_date", today)
          .in("booking_status", ["pending", "scheduled"])
      ),
      countQuery(
        supabase
          .from("requests")
          .select("id", { count: "exact", head: true })
          .eq("tenant_id", companyId)
          .eq("status", "pending")
      ),
      countQuery(
        supabase
          .from("requests")
          .select("id", { count: "exact", head: true })
          .eq("tenant_id", companyId)
          .eq("status", "pending")
          .eq("request_type", "absence")
      ),
      countQuery(
        supabase
          .from("schedules")
          .select("id", { count: "exact", head: true })
          .eq("tenant_id", companyId)
          .in("status", ["submitted", "in_review"])
      ),
      countQuery(
        supabase
          .from("bookings")
          .select("id", { count: "exact", head: true })
          .eq("company_id", companyId)
          .gte("booking_date", today)
          .in("booking_status", ["needs_reallocation", "cancelled_by_employee"])
      ),
      userId
        ? countQuery(
            supabase
              .from("company_notifications")
              .select("id", { count: "exact", head: true })
              .eq("company_id", companyId)
              .eq("target_user_id", userId)
              .eq("is_read", false)
          )
        : Promise.resolve(0),
      userId ? chatUnread(companyId, userId) : Promise.resolve(0),
    ]);

    const next: SidebarBadges = {};
    const put = (key: string, count: number, severity: BadgeSeverity) => {
      if (count > 0) next[key] = { count, severity };
    };
    put("Agendamentos", agendamentos, "red");
    put("Solicitações", solicitacoes, "yellow");
    put("Ausências", ausencias, "yellow");
    put("Horários", horarios, "yellow");
    put("Realocação", realocacao, "red");
    put("Notificações", notificacoes, "red");
    put("Bate-papo", batePapo, "red");
    setBadges(next);
  }, [companyId, userId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Tempo real SÓ dos badges: agendamentos, solicitações, notificações e
  // bate-papo. Nada aqui recarrega a página; só as contagens do menu.
  const timer = useRef<number | null>(null);
  useEffect(() => {
    if (!companyId) return;
    const schedule = () => {
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => refresh(), 300);
    };
    const ch = supabase
      .channel(`sidebar-badges-${companyId}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "bookings", filter: `company_id=eq.${companyId}` }, schedule)
      .on("postgres_changes", { event: "*", schema: "public", table: "requests", filter: `tenant_id=eq.${companyId}` }, schedule)
      .on("postgres_changes", { event: "*", schema: "public", table: "company_notifications", filter: `company_id=eq.${companyId}` }, schedule)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "chat_messages", filter: `company_id=eq.${companyId}` }, schedule)
      .on("postgres_changes", { event: "*", schema: "public", table: "chat_reads", filter: `company_id=eq.${companyId}` }, schedule)
      .subscribe();
    return () => {
      if (timer.current) window.clearTimeout(timer.current);
      supabase.removeChannel(ch);
    };
  }, [companyId, refresh]);

  return badges;
}
