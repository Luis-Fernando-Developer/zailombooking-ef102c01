import { useCallback } from "react";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";

export type PlanResource =
  | "employees"
  | "services"
  | "combos"
  | "bookings_month"
  | "chatbots"
  | "chatbot_messages"
  | "integrations"
  | "whatsapp_instances"
  | "email_transactional"
  | "email_marketing";

export interface PlanLimitCheck {
  resource: PlanResource;
  current: number;
  limit: number | null;
  plan_name: string | null;
  unlimited: boolean;
  in_grace: boolean;
  grace_until: string | null;
  allowed: boolean;
  subscription_status?: string | null;
}

const RESOURCE_LABEL: Record<PlanResource, string> = {
  employees: "profissionais ativos",
  services: "servicos ativos",
  combos: "combos ativos",
  bookings_month: "agendamentos no mes",
  chatbots: "bots",
  chatbot_messages: "mensagens",
  integrations: "integracoes",
  whatsapp_instances: "instancias de WhatsApp",
  email_transactional: "e-mails transacionais",
  email_marketing: "e-mails de marketing",
};

const COLUMN_MAP: Record<PlanResource, string> = {
  employees:          "max_employees",
  services:           "max_services",
  combos:             "max_services",
  bookings_month:     "max_bookings_month",
  chatbots:           "max_chatbots",
  chatbot_messages:   "max_chatbot_messages",
  integrations:       "max_integrations",
  whatsapp_instances: "max_whatsapp_instances",
  email_transactional: "email_transactional_month",
  email_marketing:     "email_marketing_month",
};

/** Recurso de cota: os do plano mais um "email" genérico, se a RPC o usar. */
export type PlanQuotaResource = PlanResource | "email";

export interface PlanQuotaUsage {
  resource: PlanQuotaResource;
  usage: number;
  limit: number | null;
  /** 0–100+ (pode passar de 100); null quando ilimitado/sem limite. */
  percent: number | null;
  unlimited: boolean;
  /** Quando a cota renova, se a RPC informar. */
  resetsAt: string | null;
  graceUntil: string | null;
}

const QUOTA_RESOURCE_ALIASES: Record<string, PlanQuotaResource> = {
  employees: "employees",
  employee: "employees",
  professionals: "employees",
  services: "services",
  service: "services",
  combos: "combos",
  combo: "combos",
  bookings_month: "bookings_month",
  bookings: "bookings_month",
  appointments: "bookings_month",
  chatbots: "chatbots",
  chatbot: "chatbots",
  bots: "chatbots",
  chatbot_messages: "chatbot_messages",
  messages: "chatbot_messages",
  integrations: "integrations",
  integration: "integrations",
  whatsapp_instances: "whatsapp_instances",
  whatsapp: "whatsapp_instances",
  instances: "whatsapp_instances",
  email: "email",
  emails: "email",
  email_transactional: "email_transactional",
  email_transactional_month: "email_transactional",
  transactional_email: "email_transactional",
  email_transacional: "email_transactional",
  email_marketing: "email_marketing",
  email_marketing_month: "email_marketing",
  marketing_email: "email_marketing",
};

function quotaNumber(row: any, fields: string[]): number | null {
  for (const field of fields) {
    const value = row?.[field];
    if (value !== undefined && value !== null && value !== "") {
      const n = Number(value);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function normalizeQuotaRow(resourceKey: unknown, row: any): PlanQuotaUsage | null {
  const resource =
    QUOTA_RESOURCE_ALIASES[String(resourceKey ?? "").trim().toLowerCase()];
  if (!resource) return null;
  const data = typeof row === "number" ? { usage: row } : row ?? {};
  const usage =
    quotaNumber(data, ["usage", "used", "current", "count", "consumed", "used_count"]) ?? 0;
  const rawLimit = quotaNumber(data, [
    "limit",
    "max",
    "quota",
    "allowed",
    "limit_value",
    "max_allowed",
  ]);
  const unlimited =
    data.unlimited === true ||
    data.is_unlimited === true ||
    rawLimit === null ||
    rawLimit < 0 ||
    rawLimit >= 999999;
  const limit = unlimited ? null : rawLimit;
  let percent: number | null = null;
  if (!unlimited && limit !== null && limit > 0) {
    percent = (usage / limit) * 100;
  } else if (!unlimited) {
    const provided = quotaNumber(data, [
      "percent",
      "percentage",
      "usage_percent",
      "percent_used",
      "pct",
    ]);
    if (provided !== null) percent = provided > 0 && provided <= 1 ? provided * 100 : provided;
  }
  const resetsAt =
    data.next_renewal_at ??
    data.resets_at ??
    data.reset_at ??
    data.renews_at ??
    data.renewal_date ??
    data.next_reset_at ??
    data.quota_resets_at ??
    data.period_end ??
    null;
  return {
    resource,
    usage,
    limit,
    percent,
    unlimited,
    resetsAt: resetsAt ? String(resetsAt) : null,
    graceUntil: data.grace_until ? String(data.grace_until) : null,
  };
}

/**
 * Uso de todas as cotas do plano numa chamada só (RPC plan_quota_usage,
 * migration 2412). Aceita lista de linhas ou objeto por recurso, para
 * não quebrar se o formato variar. Retorna null se a RPC ainda não
 * existir/falhar — quem chama cai no comportamento anterior.
 */
export async function fetchPlanQuotaUsage(
  companyId: string
): Promise<PlanQuotaUsage[] | null> {
  let data: unknown;
  try {
    const result = await supabase.rpc("plan_quota_usage", {
      _company_id: companyId,
    });
    if (result.error) return null;
    data = result.data;
  } catch {
    return null;
  }
  if (data === null || data === undefined) return null;

  const rows: PlanQuotaUsage[] = [];
  const push = (key: unknown, row: any) => {
    const normalized = normalizeQuotaRow(key, row);
    if (normalized && !rows.some((r) => r.resource === normalized.resource)) {
      rows.push(normalized);
    }
  };

  const list = Array.isArray(data)
    ? data
    : Array.isArray((data as any).resources)
      ? (data as any).resources
      : Array.isArray((data as any).usage)
        ? (data as any).usage
        : Array.isArray((data as any).quotas)
          ? (data as any).quotas
          : null;

  if (list) {
    for (const row of list) push(row?.resource ?? row?.key ?? row?.name ?? row?.type, row);
  } else if (typeof data === "object") {
    if ((data as any).resource || (data as any).key) {
      push((data as any).resource ?? (data as any).key, data);
    } else {
      for (const [key, row] of Object.entries(data as Record<string, any>)) {
        push(key, row);
      }
    }
  }

  return rows.length > 0 ? rows : null;
}

export function usePlanLimits(companyId?: string) {
  const { toast } = useToast();

  const check = useCallback(
    async (resource: PlanResource): Promise<PlanLimitCheck | null> => {
      if (!companyId) return null;

      // 1) v2 rpc: retorna limites + subscription_status
      const { data, error } = await supabase.rpc("check_plan_limit_v2", {
        _company_id: companyId,
        _resource: resource,
      });

      if (error) {
        console.error("[usePlanLimits] rpc error:", error);
      }

      // 2) fonte da verdade: plan_limits
      const { data: sub } = await supabase
        .from("company_subscriptions")
        .select("plan_id, subscription_plans(name), billing_status")
        .eq("company_id", companyId)
        .maybeSingle();

      const subscriptionPlanId = (sub as any)?.plan_id?.toString() ?? null;
      const planKey =
        ((sub as any)?.subscription_plans?.name ?? "starter")
          .toString()
          .toLowerCase();

      const { data: limitRowById } = subscriptionPlanId
        ? await supabase
            .from("plan_limits")
            .select("*")
            .eq("plan_id", subscriptionPlanId)
            .maybeSingle()
        : { data: null };

      const { data: limitRowByName } = limitRowById
        ? { data: null }
        : await supabase
            .from("plan_limits")
            .select("*")
            .ilike("plan_name", planKey)
            .maybeSingle();

      const resolvedLimitRow = limitRowById ?? limitRowByName;

      const col = COLUMN_MAP[resource];
      // Só sobrescreve o limite da RPC quando existe linha em
      // plan_limits com a coluna: sem linha, o limite da RPC vale
      // (antes, linha ausente virava -1 = ilimitado e apagava o
      // limite real retornado por check_plan_limit_v2).
      const hasLimitRow =
        !!resolvedLimitRow && (resolvedLimitRow as any)[col] !== undefined;
      const rawLimit = hasLimitRow ? (resolvedLimitRow as any)[col] : null;
      const rowUnlimited = rawLimit === -1 || rawLimit === null;
      const rowLimit = rowUnlimited ? null : Number(rawLimit);

      const base = (data as unknown as PlanLimitCheck) ?? {
        resource,
        current: 0,
        limit: hasLimitRow ? rowLimit : null,
        plan_name: planKey,
        unlimited: hasLimitRow ? rowUnlimited : true,
        in_grace: false,
        grace_until: null,
        allowed: true,
      };

      const unlimited = hasLimitRow ? rowUnlimited : base.unlimited ?? base.limit === null;
      const limit = hasLimitRow ? rowLimit : base.limit ?? null;

      const subStatus =
        (base as any).subscription_status ??
        (sub as any)?.billing_status ??
        "active";
      const inactive =
        subStatus === "suspended" || subStatus === "blocked" || subStatus === "paused";

      const result: PlanLimitCheck = {
        ...base,
        limit,
        unlimited,
        plan_name: planKey,
        subscription_status: subStatus,
        allowed:
          !inactive && (unlimited || limit === null || base.current < limit),
      };
      return result;
    },
    [companyId],
  );

  const guard = useCallback(
    async (resource: PlanResource): Promise<boolean> => {
      const r = await check(resource);
      if (!r) return true; // fail-open se rpc falhou
      if (r.allowed) return true;

      if (
        r.subscription_status === "suspended" ||
        r.subscription_status === "blocked" ||
        r.subscription_status === "paused"
      ) {
        toast({
          title: "Assinatura inativa",
          description:
            "Sua assinatura esta " +
            r.subscription_status +
            ". Regularize o pagamento para continuar usando o sistema.",
          variant: "destructive",
        });
        return false;
      }

      toast({
        title: "Limite do plano atingido",
        description: `Seu plano ${r.plan_name ?? ""} permite ${r.limit} ${RESOURCE_LABEL[resource]} (uso atual: ${r.current}). Faca upgrade ou desative algum item para continuar.`,
        variant: "destructive",
      });
      return false;
    },
    [check, toast],
  );

  return { check, guard };
}
