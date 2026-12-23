import { useEffect, useState } from "react";
import { supabase } from "@/lib/supabaseClient";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { Loader2, Wallet } from "lucide-react";
import { ZailomPayRecipientPanel } from "./ZailomPayRecipientPanel";

interface Props {
  employeeId: string;
  companyId: string;
}

// Recebimento do autônomo pelo Zailom Pay (modelo 2026-12-23): cadastro
// de recebedor com KYC aprovado, saldo da divisão e saque PIX para chave
// do mesmo titular. O percentual do acordo é definido pela empresa e aqui
// é somente leitura.
export function AutonomousPayoutSettings({ employeeId, companyId }: Props) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [companySharePct, setCompanySharePct] = useState<number | null>(null);
  const [prefill, setPrefill] = useState<{ name?: string; email?: string; phone?: string }>({});

  useEffect(() => { load(); /* eslint-disable-next-line */ }, [employeeId]);

  async function load() {
    setLoading(true);
    const [{ data: comp }, { data: employee, error }] = await Promise.all([
      (supabase as any)
        .from("company_payment_settings")
        .select("autonomous_share_pct")
        .eq("company_id", companyId)
        .maybeSingle(),
      (supabase as any)
        .from("employees")
        .select("name, email, phone")
        .eq("id", employeeId)
        .maybeSingle(),
    ]);
    if (error) {
      toast({ title: "Erro ao carregar", description: error.message, variant: "destructive" });
    }
    setCompanySharePct(comp?.autonomous_share_pct ?? 95);
    if (employee) {
      setPrefill({
        name: employee.name || undefined,
        email: employee.email || undefined,
        phone: employee.phone || undefined,
      });
    }
    setLoading(false);
  }

  if (loading) {
    return <div className="flex justify-center py-8"><Loader2 className="w-6 h-6 animate-spin" /></div>;
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Wallet className="w-5 h-5" /> Meu recebimento pelo Zailom Pay (Autônomo)
          </CardTitle>
          <CardDescription>
            Quando um cliente paga um serviço seu, o Zailom Pay recebe e divide o valor entre
            empresa e você pelo percentual do acordo. A sua parte cai no seu saldo de recebedor
            aprovado e você saca por PIX para a sua chave, do mesmo titular. Sem a verificação
            de identidade aprovada, a cobrança dos seus atendimentos fica bloqueada para a sua
            parte não ficar retida.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="rounded-lg border bg-muted/40 p-3 text-sm">
            <div className="font-medium mb-1">Seu percentual no acordo com a empresa</div>
            <p className="text-xs text-muted-foreground">
              Você recebe {companySharePct ?? 95}% do valor do serviço — o restante fica com a
              empresa. Apenas a empresa pode alterar esse percentual.
            </p>
          </div>

          <ZailomPayRecipientPanel
            scope="autonomous"
            companyId={companyId}
            employeeId={employeeId}
            canManage
            prefillName={prefill.name}
            prefillEmail={prefill.email}
            prefillPhone={prefill.phone}
          />
        </CardContent>
      </Card>
    </div>
  );
}
