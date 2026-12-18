import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { confirmationLabel } from "@/lib/completionConfirmation";

// Página pública do link de comprovação: o cliente confirma no
// celular dele que o procedimento foi realizado, ou contesta.
// Sem login; o token do link é a credencial (hash no banco).
export default function ConfirmProcedure() {
  const { token } = useParams();
  const { toast } = useToast();
  const [info, setInfo] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [contestReason, setContestReason] = useState("");
  const [showContest, setShowContest] = useState(false);

  const load = async () => {
    const { data, error } = await supabase.rpc("completion_get_by_token", {
      p_token: token,
    });
    if (error || !data?.length) {
      setInfo(null);
    } else {
      setInfo(data[0]);
    }
    setLoading(false);
  };

  useEffect(() => {
    // Prazo vencido confirma sozinho antes de mostrar o estado.
    supabase.rpc("completion_process_due").then(() => load());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const act = async (action: "confirm" | "contest") => {
    if (busy) return;
    if (action === "contest" && !contestReason.trim()) {
      toast({ title: "Conte o que aconteceu para contestar.", variant: "destructive" });
      return;
    }
    setBusy(true);
    const { error } = await supabase.rpc("completion_act_by_token", {
      p_token: token,
      p_action: action,
      p_reason: action === "contest" ? contestReason.trim() : null,
    });
    setBusy(false);
    if (error) {
      toast({ title: "Não foi possível registrar", description: error.message, variant: "destructive" });
      return;
    }
    toast({
      title: action === "confirm" ? "Procedimento confirmado. Obrigado!" : "Contestação registrada",
      description:
        action === "confirm"
          ? "A empresa recebeu a sua confirmação."
          : "A empresa vai analisar o caso.",
    });
    await load();
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center p-4">
        <p className="text-muted-foreground">Carregando...</p>
      </div>
    );
  }

  if (!info) {
    return (
      <div className="flex min-h-screen items-center justify-center p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle>Link inválido ou expirado</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground">
              Peça um novo link ou código à empresa para confirmar o procedimento.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  const awaiting = ["awaiting", "expired_no_presence"].includes(info.status);
  const dateBR = info.booking_date
    ? new Date(`${String(info.booking_date).slice(0, 10)}T00:00:00`).toLocaleDateString("pt-BR")
    : "";

  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Confirmar procedimento</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1 text-sm">
            <p><strong>{info.company_name}</strong></p>
            <p>{info.service_name}{info.employee_name ? ` com ${info.employee_name}` : ""}</p>
            {dateBR && <p className="text-muted-foreground">{dateBR}</p>}
            <p className="pt-2 font-medium">
              {confirmationLabel({ status: info.status, confirmed_channel: info.confirmed_channel })}
            </p>
            {info.status === "contested" && info.contest_reason && (
              <p className="text-muted-foreground">Motivo: {info.contest_reason}</p>
            )}
            {info.status === "contested" && (
              <p className="text-muted-foreground">
                A empresa vai analisar e decidir o caso.
              </p>
            )}
          </div>

          {awaiting && (
            <>
              <p className="text-sm text-muted-foreground">
                O procedimento foi realizado? Confirme para a empresa registrar
                a conclusão. Se não foi realizado ou houve problema, conteste.
              </p>
              <Button className="min-h-[48px] w-full" disabled={busy} onClick={() => act("confirm")}>
                {busy ? "Registrando..." : "Sim, foi realizado"}
              </Button>
              {info.status !== "awaiting" ? null : !showContest ? (
                <Button variant="outline" className="min-h-[48px] w-full" disabled={busy}
                  onClick={() => setShowContest(true)}>
                  Não foi realizado / houve problema
                </Button>
              ) : (
                <div className="space-y-2">
                  <Textarea
                    aria-label="Motivo da contestação"
                    placeholder="Conte o que aconteceu"
                    value={contestReason}
                    onChange={(e) => setContestReason(e.target.value)}
                  />
                  <Button variant="destructive" className="min-h-[48px] w-full" disabled={busy}
                    onClick={() => act("contest")}>
                    {busy ? "Registrando..." : "Enviar contestação"}
                  </Button>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
