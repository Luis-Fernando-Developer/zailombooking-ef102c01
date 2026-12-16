import { useEffect, useState } from "react";
import { supabase } from "@/lib/supabaseClient";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { Loader2, Wallet } from "lucide-react";

interface Props {
  employeeId: string;
  companyId: string;
}

export function AutonomousPayoutSettings({ employeeId, companyId }: Props) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [settings, setSettings] = useState<any>({
    pix_key: "",
    zailom_pay_account_id: "",
  });
  const [companySharePct, setCompanySharePct] = useState<number | null>(null);

  useEffect(() => { load(); /* eslint-disable-next-line */ }, [employeeId]);

  async function load() {
    setLoading(true);
    const [{ data }, { data: comp }] = await Promise.all([
      (supabase as any).from("employee_payment_settings")
        .select("pix_key, zailom_pay_account_id").eq("employee_id", employeeId).maybeSingle(),
      (supabase as any)
        .from("company_payment_settings")
        .select("autonomous_share_pct")
        .eq("company_id", companyId)
        .maybeSingle(),
    ]);
    if (data) {
      setSettings({
        pix_key: data.pix_key || "",
        zailom_pay_account_id: data.zailom_pay_account_id || "",
      });
    }
    // Percentual do acordo, definido pela empresa. Somente leitura aqui:
    // o autônomo vê quanto recebe por serviço, mas só a empresa altera
    // (PaymentSettings). É o percentual que o Zailom Pay usa na divisão.
    setCompanySharePct(comp?.autonomous_share_pct ?? 95);
    setLoading(false);
  }

  async function save() {
    if (saving) return;
    setSaving(true);
    try {
      const payload: any = {
        employee_id: employeeId,
        company_id: companyId,
        pix_key: String(settings.pix_key || "").trim() || null,
        zailom_pay_account_id: String(settings.zailom_pay_account_id || "").trim() || null,
        is_active: true,
        updated_at: new Date().toISOString(),
      };
      const { error } = await (supabase as any)
        .from("employee_payment_settings")
        .upsert(payload, { onConflict: "employee_id" });
      if (error) throw error;
      toast({ title: "Chave PIX de recebimento salva" });
      await load();
    } catch (e: any) {
      toast({ title: "Erro ao salvar", description: e.message, variant: "destructive" });
    } finally { setSaving(false); }
  }

  if (loading) {
    return <div className="flex justify-center py-8"><Loader2 className="w-6 h-6 animate-spin" /></div>;
  }

  const readyToReceive = !!(String(settings.pix_key || "").trim() || String(settings.zailom_pay_account_id || "").trim());

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Wallet className="w-5 h-5" /> Minha chave PIX de recebimento (Autônomo)
            {readyToReceive
              ? <Badge variant="secondary" className="text-[10px]">Pronto para receber</Badge>
              : <Badge variant="destructive" className="text-[10px]">Falta a chave PIX</Badge>}
          </CardTitle>
          <CardDescription>
            Quando um cliente paga um serviço seu, o Zailom Pay recebe, divide o valor entre
            empresa e você pelo percentual do acordo e repassa a sua parte direto para a chave
            PIX abaixo. Você não precisa de conta em gateway nenhum.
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

          <div>
            <Label>Chave PIX de recebimento</Label>
            <Input value={settings.pix_key}
              onChange={(e) => setSettings({ ...settings, pix_key: e.target.value })}
              placeholder="CPF, e-mail, telefone ou aleatória" />
            <p className="text-xs text-muted-foreground mt-1">
              É para essa chave que o Zailom Pay repassa a sua parte. Sem ela, a cobrança dos seus atendimentos fica bloqueada para a sua parte não ficar retida.
            </p>
          </div>

          <div>
            <Label>Conta no Zailom Pay (opcional)</Label>
            <Input value={settings.zailom_pay_account_id}
              onChange={(e) => setSettings({ ...settings, zailom_pay_account_id: e.target.value })}
              placeholder="Identificador da sua conta no Zailom Pay" />
            <p className="text-xs text-muted-foreground mt-1">
              Se você tiver conta no Zailom Pay, informe o identificador. Sem conta, o repasse vai direto para a sua chave PIX acima.
            </p>
          </div>

          <div className="flex justify-end">
            <Button onClick={save} disabled={saving}>
              {saving && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}{saving ? "Salvando..." : "Salvar"}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
