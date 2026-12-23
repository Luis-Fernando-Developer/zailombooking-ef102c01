import { useEffect, useState } from "react";
import { supabase } from "@/lib/supabaseClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { Loader2, CreditCard, QrCode, Receipt, Banknote } from "lucide-react";

interface Props {
  companyId: string;
  companyName?: string;
  ownerEmail?: string | null;
  ownerPhone?: string | null;
  canManage?: boolean;
  showOnlinePayment?: boolean;
  showAutonomousShare?: boolean;
  showPaymentMethods?: boolean;
}

const METHOD_META: Record<string, { label: string; icon: any; help?: string }> = {
  pix: { label: "PIX", icon: QrCode, help: "Confirmação instantânea, taxa baixa." },
  credit_card: { label: "Cartão de Crédito", icon: CreditCard, help: "Permite parcelamento (1x no MVP)." },
  debit_card: { label: "Cartão de Débito", icon: CreditCard },
  boleto: { label: "Boleto bancário", icon: Receipt, help: "Confirmação em 1-3 dias úteis." },
};

const DEFAULT_METHODS = { pix: true, credit_card: true, debit_card: true, boleto: false };

export function PaymentSettings({
  companyId,
  canManage = false,
  showOnlinePayment = true,
  showAutonomousShare = true,
  showPaymentMethods = true,
}: Props) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [settings, setSettings] = useState<any>({
    payment_mode: "none" as "zailom_pay" | "none",
    accepted_methods: { ...DEFAULT_METHODS },
    autonomous_share_pct: 95,
    zailom_pay_account_id: "",
    zailom_pay_pix_key: "",
  });

  useEffect(() => { load(); }, [companyId]);

  async function load() {
    setLoading(true);
    const { data } = await (supabase as any)
      .from("company_payment_settings")
      .select("payment_mode, accepted_methods, autonomous_share_pct, zailom_pay_account_id, zailom_pay_pix_key")
      .eq("company_id", companyId)
      .maybeSingle();
    if (data) {
      setSettings({
        // Caminho único: qualquer valor diferente de 'none' conta como
        // pagamento online ligado (via Zailom Pay).
        payment_mode: data.payment_mode && data.payment_mode !== "none" ? "zailom_pay" : "none",
        accepted_methods: data.accepted_methods || { ...DEFAULT_METHODS },
        autonomous_share_pct: data.autonomous_share_pct ?? 95,
        zailom_pay_account_id: data.zailom_pay_account_id || "",
        zailom_pay_pix_key: data.zailom_pay_pix_key || "",
      });
    }
    setLoading(false);
  }

  async function save() {
    if (!canManage || saving) return;
    setSaving(true);
    try {
      // Percentual do autônomo: 0–100, com 2 casas. É o percentual que o
      // Zailom Pay usa para dividir o pagamento entre empresa e autônomo.
      const sharePct = Math.min(100, Math.max(0, Number(settings.autonomous_share_pct ?? 95) || 0));
      const payload: any = {
        company_id: companyId,
        payment_mode: settings.payment_mode === "none" ? "none" : "zailom_pay",
        accepted_methods: settings.accepted_methods,
        autonomous_share_pct: Math.round(sharePct * 100) / 100,
        zailom_pay_account_id: String(settings.zailom_pay_account_id || "").trim() || null,
        zailom_pay_pix_key: String(settings.zailom_pay_pix_key || "").trim() || null,
      };
      const { error } = await (supabase as any).from("company_payment_settings").upsert(payload, { onConflict: "company_id" });
      if (error) throw error;
      toast({ title: "Configurações salvas" });
      await load();
    } catch (e: any) {
      toast({ title: "Erro ao salvar", description: e.message, variant: "destructive" });
    } finally { setSaving(false); }
  }

  function toggleMethod(key: string, value: boolean) {
    if (!canManage) return;
    setSettings({ ...settings, accepted_methods: { ...settings.accepted_methods, [key]: value } });
  }

  if (loading) return <div className="flex justify-center py-8"><Loader2 className="w-6 h-6 animate-spin" /></div>;

  const enabled = settings.payment_mode !== "none";
  const readyToReceive = !!(String(settings.zailom_pay_pix_key || "").trim() || String(settings.zailom_pay_account_id || "").trim());

  return (
    <div className="space-y-6">
      {showOnlinePayment && (
        <>
          <div className={`flex items-center justify-between p-4 border rounded-lg transition-colors ${enabled ? "border-primary/40 bg-primary/5" : ""}`}>
            <div className="flex items-start gap-3">
              <Banknote className={`w-5 h-5 mt-1 ${enabled ? "text-primary" : "text-muted-foreground"}`} />
              <div>
                <div className="font-medium flex items-center gap-2">Aceitar pagamento online {enabled && <Badge variant="secondary" className="text-[10px]">Ativo</Badge>}</div>
                <p className="text-sm text-muted-foreground">{enabled ? "Cliente pode pagar online no momento do agendamento. Quem recebe é o Zailom Pay, que divide o valor entre empresa, autônomo e a taxa da Zailom e repassa para as chaves PIX cadastradas." : "Cliente apenas agenda e paga presencialmente no estabelecimento."}</p>
              </div>
            </div>
            <Switch checked={enabled} disabled={!canManage} onCheckedChange={(v) => canManage && setSettings({ ...settings, payment_mode: v ? "zailom_pay" : "none" })} />
          </div>

          <div className="rounded-lg border bg-muted/40 p-4 space-y-3">
            <div className="flex items-center gap-2 text-sm font-medium">
              Recebimento pelo Zailom Pay
              {readyToReceive
                ? <Badge variant="secondary" className="text-[10px]">Pronto para receber</Badge>
                : <Badge variant="destructive" className="text-[10px]">Falta a chave PIX</Badge>}
            </div>
            <div>
              <label className="text-sm font-medium">Chave PIX de recebimento da empresa</label>
              <Input
                value={settings.zailom_pay_pix_key || ""}
                onChange={(e) => setSettings({ ...settings, zailom_pay_pix_key: e.target.value })}
                placeholder="CPF, CNPJ, e-mail, telefone ou chave aleatória"
                disabled={!canManage}
                className="mt-1"
              />
              <p className="text-xs text-muted-foreground mt-1">
                É só isso: o Zailom Pay recebe do cliente e manda a parte da empresa direto para essa chave PIX, sem você precisar de conta em gateway nenhum. O profissional autônomo cadastra a chave PIX dele nas configurações dele; sem a chave dele, a cobrança dos atendimentos dele fica bloqueada para a parte dele não ficar retida.
              </p>
            </div>
            <div>
              <label className="text-sm font-medium">Conta da empresa no Zailom Pay (opcional)</label>
              <Input
                value={settings.zailom_pay_account_id || ""}
                onChange={(e) => setSettings({ ...settings, zailom_pay_account_id: e.target.value })}
                placeholder="Identificador da conta no Zailom Pay, se tiver"
                disabled={!canManage}
                className="mt-1"
              />
            </div>
            <p className="text-xs text-muted-foreground">
              A assinatura da sua empresa continua no Asaas — isso não muda. O Zailom Pay cuida só dos pagamentos dos clientes nos agendamentos, e você não precisa de conta em gateway nenhum para receber deles.
            </p>
          </div>
        </>
      )}

      {showAutonomousShare && (
        <div className="space-y-3">
          <div>
            <label className="text-sm font-medium">Percentual do autônomo (%)</label>
            <div className="flex items-center gap-2 mt-1">
              <Input
                type="number"
                min={0}
                max={100}
                step={0.5}
                value={settings.autonomous_share_pct ?? 95}
                disabled={!canManage}
                onChange={(e) => setSettings({ ...settings, autonomous_share_pct: e.target.value })}
                className="w-28"
              />
              <p className="text-xs text-muted-foreground">
                Do valor do serviço, {Number(settings.autonomous_share_pct ?? 95) || 0}% vai para o
                autônomo. O restante é da empresa, já descontada a taxa da Zailom quando houver
                taxa configurada. O Zailom Pay faz essa divisão e repassa cada parte para a chave PIX cadastrada.
              </p>
            </div>
          </div>
        </div>
      )}

      {showPaymentMethods && (
        <div className="space-y-3">
          {Object.entries(METHOD_META).map(([key, meta]) => {
            const Icon = meta.icon;
            return (
              <div key={key} className="flex items-center justify-between p-3 border rounded-lg">
                <div className="flex items-center gap-3"><Icon className="w-5 h-5 text-muted-foreground" /><div><div className="font-medium">{meta.label}</div><p className="text-xs text-muted-foreground">{meta.help}</p></div></div>
                <Switch checked={!!settings.accepted_methods?.[key]} onCheckedChange={(v) => toggleMethod(key, v)} disabled={!canManage} />
              </div>
            );
          })}
        </div>
      )}

      {(showOnlinePayment || showAutonomousShare || showPaymentMethods) && canManage && (
        <div className="flex justify-end">
          <Button onClick={save} disabled={saving}>{saving && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}{saving ? "Salvando..." : "Salvar configurações"}</Button>
        </div>
      )}
    </div>
  );
}
