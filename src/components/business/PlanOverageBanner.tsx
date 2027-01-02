import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  usePlanLimits,
  fetchPlanQuotaUsage,
  type PlanResource,
  type PlanQuotaResource,
  type PlanLimitCheck,
} from "@/hooks/usePlanLimits";

const LABEL: Record<PlanQuotaResource, string> = {
  employees: "profissionais",
  services: "serviços/combos",
  combos: "serviços/combos",
  bookings_month: "agendamentos/mês",
  chatbots: "bots",
  chatbot_messages: "mensagens do chatbot",
  integrations: "integrações",
  whatsapp_instances: "instâncias WhatsApp",
  email: "e-mails",
  email_transactional: "e-mails transacionais",
  email_marketing: "e-mails de marketing",
};

// Recursos conferidos no caminho antigo (sem a RPC de cotas).
const FALLBACK_RESOURCES: PlanResource[] = [
  "employees",
  "services",
  "bookings_month",
  "chatbots",
  "chatbot_messages",
  "integrations",
  "whatsapp_instances",
];

interface QuotaAlertItem {
  resource: PlanQuotaResource;
  usage: number;
  limit: number;
  percent: number;
  resetsAt: string | null;
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString("pt-BR");
}

export function PlanOverageBanner({ companyId }: { companyId?: string }) {
  const { slug } = useParams<{ slug: string }>();
  const navigate = useNavigate();
  const { check } = usePlanLimits(companyId);
  const [items, setItems] = useState<QuotaAlertItem[]>([]);
  const [graceUntil, setGraceUntil] = useState<string | null>(null);

  useEffect(() => {
    if (!companyId) return;
    let active = true;
    (async () => {
      // Caminho principal: todas as cotas numa chamada só.
      const quotas = await fetchPlanQuotaUsage(companyId);
      if (!active) return;

      if (quotas) {
        // Serviços e combos são um limite só: se vierem os dois,
        // mostra um item fundido (o de serviços), sem duplicar.
        const hasServices = quotas.some((q) => q.resource === "services");
        const alerts = quotas
          .filter((q) => !(hasServices && q.resource === "combos"))
          .filter(
            (q): q is typeof q & { limit: number; percent: number } =>
              !q.unlimited && q.limit !== null && q.percent !== null && q.percent >= 80
          )
          .map((q) => ({
            resource: q.resource,
            usage: q.usage,
            limit: q.limit,
            percent: q.percent,
            resetsAt: q.resetsAt,
          }))
          .sort((a, b) => b.percent - a.percent);
        setItems(alerts);
        setGraceUntil(quotas.find((q) => q.graceUntil)?.graceUntil ?? null);
        return;
      }

      // RPC de cotas ainda ausente/falhou: comportamento anterior,
      // conferindo recurso a recurso e avisando só no limite (100%).
      const results = await Promise.all(FALLBACK_RESOURCES.map((r) => check(r)));
      if (!active) return;
      const over = results.filter(
        (r): r is PlanLimitCheck =>
          !!r && !r.unlimited && r.limit !== null && r.limit > 0 && r.current >= r.limit
      );
      setItems(
        over.map((o) => ({
          resource: o.resource,
          usage: o.current,
          limit: o.limit as number,
          percent: (o.current / (o.limit as number)) * 100,
          resetsAt: null,
        }))
      );
      setGraceUntil(results.find((o) => o?.grace_until)?.grace_until ?? null);
    })();
    return () => {
      active = false;
    };
  }, [companyId, check]);

  if (items.length === 0) return null;

  const reachedLimit = items.some((i) => i.percent >= 100);
  const daysLeft = graceUntil
    ? Math.max(0, Math.ceil((new Date(graceUntil).getTime() - Date.now()) / 86400000))
    : null;

  return (
    <div
      className={
        reachedLimit
          ? "rounded-lg border border-destructive/40 bg-destructive/5 p-4 mb-4"
          : "rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 mb-4"
      }
    >
      <div className="flex items-start gap-3">
        <AlertTriangle
          className={
            reachedLimit
              ? "w-5 h-5 text-destructive mt-0.5 shrink-0"
              : "w-5 h-5 text-amber-600 mt-0.5 shrink-0"
          }
        />
        <div className="flex-1">
          <p
            className={
              reachedLimit
                ? "font-semibold text-destructive"
                : "font-semibold text-amber-700"
            }
          >
            {reachedLimit
              ? "Limite do plano atingido"
              : "Você está perto do limite do plano"}
          </p>
          <ul className="text-sm text-muted-foreground mt-1 space-y-0.5">
            {items.map((item) => (
              <li key={item.resource}>
                • <strong>{LABEL[item.resource]}</strong>: {item.usage} usados /{" "}
                {item.limit} permitidos ({Math.round(item.percent)}%)
                {item.resetsAt
                  ? ` — a cota renova em ${formatDate(item.resetsAt)}`
                  : ""}
              </li>
            ))}
          </ul>
          {daysLeft !== null ? (
            <p className="text-sm mt-2">
              Carência da mensalidade: <strong>{daysLeft} dia(s) restantes</strong>. Depois disso, criação e envios suspendem até regularizar; leitura, exportação e pagamento continuam.
            </p>
          ) : reachedLimit ? (
            <p className="text-sm mt-2">
              Novas criações e envios estão bloqueados até voltar dentro do limite ou fazer upgrade.
            </p>
          ) : (
            <p className="text-sm mt-2">
              Ao atingir 100%, novas criações e envios podem ser bloqueados. Considere fazer upgrade antes de travar.
            </p>
          )}
          <Button
            size="sm"
            className="mt-3"
            onClick={() => navigate(`/${slug}/admin/billing`)}
          >
            Gerenciar plano / fazer upgrade
          </Button>
        </div>
      </div>
    </div>
  );
}
