import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { AlertOctagon } from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import { Button } from "@/components/ui/button";

/**
 * Banner exibido quando a assinatura da empresa esta suspensa,
 * bloqueada ou pausada. NAO redireciona nem trava a navegacao:
 * painel, ponto, RH, leitura, exportacao, carteira/saque e
 * pagamento da assinatura continuam. Suspensa so barra criacao
 * de agendamento e envios, com trava no servidor/gate publico.
 */
export function SubscriptionSuspendedBanner({ companyId }: { companyId?: string }) {
  const { slug } = useParams<{ slug: string }>();
  const navigate = useNavigate();
  const [status, setStatus] = useState<string | null>(null);
  const [graceUntil, setGraceUntil] = useState<string | null>(null);

  useEffect(() => {
    if (!companyId) return;
    let cancelled = false;
    (async () => {
      const { data } = await supabase
        .from("company_subscriptions")
        .select("billing_status, grace_until, next_renewal_at")
        .eq("company_id", companyId)
        .maybeSingle();
      if (cancelled) return;
      setStatus(data?.billing_status ?? null);
      setGraceUntil(data?.grace_until ?? null);
    })();
    return () => { cancelled = true; };
  }, [companyId]);

  if (!status || status === "active" || status === "past_due") return null;

  const label: Record<string, string> = {
    suspended: "Assinatura suspensa",
    blocked:   "Assinatura bloqueada",
    paused:    "Assinatura pausada",
  };
  const message: Record<string, string> = {
    suspended: "Agendamentos online e envios estão pausados até regularizar. O painel continua aberto: ponto, RH, leitura, exportação, carteira e pagamento seguem funcionando.",
    blocked:   "Agendamentos online e envios estão pausados. O painel continua aberto para ponto, RH, leitura, exportação, carteira e pagamento. Entre em contato com o suporte.",
    paused:    "Agendamentos online e envios estão pausados. O painel continua aberto para ponto, RH, leitura, exportação, carteira e pagamento.",
  };

  return (
    <div className="rounded-lg border border-destructive/60 bg-destructive/10 p-4 mb-4">
      <div className="flex items-start gap-3">
        <AlertOctagon className="w-5 h-5 text-destructive mt-0.5 shrink-0" />
        <div className="flex-1">
          <p className="font-semibold text-destructive">{label[status] ?? "Assinatura inativa"}</p>
          <p className="text-sm text-muted-foreground mt-1">
            {message[status] ?? "Regularize sua assinatura para continuar."}
          </p>
          {graceUntil && status === "suspended" && (
            <p className="text-xs text-muted-foreground mt-1">
              Ciclo venceu em {new Date(graceUntil).toLocaleString("pt-BR")}.
            </p>
          )}
          <Button
            size="sm"
            variant="destructive"
            className="mt-3"
            onClick={() => navigate(`/${slug}/admin/billing?tab=invoices&regularize=1`)}
          >
            Regularizar pagamento
          </Button>
        </div>
      </div>
    </div>
  );
}
