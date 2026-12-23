import { useEffect, useState } from "react";
import { supabase } from "@/lib/supabaseClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { Loader2, CreditCard, QrCode, Receipt, Banknote } from "lucide-react";
import { ZailomPayRecipientPanel } from "./ZailomPayRecipientPanel";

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
  companyName,
  ownerEmail,
  ownerPhone,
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
  });

  useEffect(() => { load(); }, [companyId]);

  async function load() {
    setLoading(true);
    const { data } = await (supabase as any)
      .from("company_payment_settings")
      .select("payment_mode, accepted_methods, autonomous_share_pct")
      .eq("company_id", companyId)
      .maybeSingle();
    if (data) {
      setSettings({
        // Caminho único: qualquer valor diferente de 'none' conta como
        // pagamento online ligado (via Zailom Pay).
        payment_mode: data.payment_mode && data.payment_mode !== "none" ? "zailom_pay" : "none",
        accepted_methods: data.accepted_methods || { ...DEFAULT_METHODS },
        autonomous_share_pct: data.autonomous_share_pct ?? 95,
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
        // Recebedor/KYC/chave PIX de saque são gravados pelo painel abaixo
        // via Edge Function; não entram neste upsert para não sobrescrever.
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

  return (
    <div className="space-y-6">
      {showOnlinePayment && (
        <>
          <div className={`flex items-center justify-between p-4 border rounded-lg transition-colors ${enabled ? "border-primary/40 bg-primary/5" : ""}`}>
            <div className="flex items-start gap-3">
              <Banknote className={`w-5 h-5 mt-1 ${enabled ? "text-primary" : "text-muted-foreground"}`} />
              <div>
                <div className="font-medium flex items-center gap-2">Aceitar pagamento online {enabled && <Badge variant="secondary" className="text-[10px]">Ativo</Badge>}</div>
                <p className="text-sm text-muted-foreground">{enabled ? "Cliente pode pagar online no momento do agendamento. Quem recebe é o Zailom Pay, que divide o valor entre empresa, autônomo e a taxa da Zailom no saldo de cada recebedor aprovado; o saque sai por PIX." : "Cliente apenas agenda e paga presencialmente no estabelecimento."}</p>
              </div>
            </div>
            <Switch checked={enabled} disabled={!canManage} onCheckedChange={(v) => canManage && setSettings({ ...settings, payment_mode: v ? "zailom_pay" : "none" })} />
          </div>

          <div className="rounded-lg border bg-muted/40 p-4 space-y-3">
            <div className="text-sm font-medium">Recebimento pelo Zailom Pay</div>
            <ZailomPayRecipientPanel
              scope="company"
              companyId={companyId}
              canManage={canManage}
              prefillName={companyName}
              prefillEmail={ownerEmail}
              prefillPhone={ownerPhone}
            />
            <p className="text-xs text-muted-foreground">
              A assinatura da sua empresa continua no Asaas — isso não muda. O Zailom Pay cuida só dos pagamentos dos clientes nos agendamentos: a divisão cai no saldo de quem tem cadastro aprovado (empresa e autônomo) e cada um saca por PIX para a chave do próprio titular.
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
                taxa configurada. O Zailom Pay faz essa divisão no saldo de cada recebedor aprovado, e cada um saca por PIX.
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
