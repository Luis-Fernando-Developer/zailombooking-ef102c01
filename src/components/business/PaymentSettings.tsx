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
  const [unlocking, setUnlocking] = useState(false);
  const [changeReason, setChangeReason] = useState("");
  const [changeConfirmed, setChangeConfirmed] = useState(false);
  const [savedCode, setSavedCode] = useState("");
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
      .select("payment_mode, accepted_methods, autonomous_share_pct, wallet_public_code, online_wallet_code, zailom_pay_kyc_status, zailom_pay_environment")
      .eq("company_id", companyId)
      .maybeSingle();
    if (data) {
      setSettings({
        // Caminho único: qualquer valor diferente de 'none' conta como
        // pagamento online ligado (via Zailom Pay).
        payment_mode: data.payment_mode && data.payment_mode !== "none" ? "zailom_pay" : "none",
        accepted_methods: data.accepted_methods || { ...DEFAULT_METHODS },
        autonomous_share_pct: data.autonomous_share_pct ?? 95,
        wallet_public_code: data.wallet_public_code || null,
        online_wallet_code: data.online_wallet_code || "",
        kyc_status: data.zailom_pay_kyc_status || "not_registered",
        kyc_environment: data.zailom_pay_environment || null,
      });
      setSavedCode(data.online_wallet_code || ""); setUnlocking(false); setChangeReason(""); setChangeConfirmed(false);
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
      if (payload.payment_mode !== "none") {
        const { data: linkData, error: linkError } = await supabase.functions.invoke("zailom-pay-recipient", {
          body: { action: "link_online_wallet", scope: "company", company_id: companyId, wallet_code: String(settings.online_wallet_code || "").trim(), change_reason: changeReason.trim(), confirm_change: changeConfirmed },
        });
        if (linkError || linkData?.error) {
          let msg = linkData?.error;
          try { msg = msg || (await linkError?.context?.json())?.error; } catch {}
          throw new Error(msg || "Código da carteira não confere com a Carteira da empresa. Confira e cole o mesmo código.");
        }
      }
      const { error } = await (supabase as any).from("company_payment_settings").upsert(payload, { onConflict: "company_id" });
      if (error) throw error;
      toast({ title: "Configurações salvas" });
      await load();
    } catch (e: any) {
      toast({ title: "Erro ao salvar", description: /non-2xx|Edge Function/i.test(e.message||"") ? "Código da carteira não confere com a Carteira da empresa. Confira e cole o mesmo código." : e.message, variant: "destructive" });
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
            <div className="text-sm font-medium">Carteira vinculada aos pagamentos online</div>
            <p className="text-xs text-muted-foreground">
              O cadastro e a verificação (KYC) da empresa ficam só na <strong>Carteira da empresa</strong>.
              Lá é gerado o código identificador da carteira (não é senha): copie e cole aqui.
              Se o código divergir da carteira desta empresa, os pagamentos online ficam bloqueados
              e nenhuma cobrança é gerada — o dinheiro nunca cai em outra carteira.
            </p>
            <div>
              <label className="text-sm font-medium">Código da carteira da empresa</label>
              <Input value={settings.online_wallet_code || ""} disabled={!canManage || saving || (!!savedCode && !unlocking)}
                onChange={(e) => setSettings({ ...settings, online_wallet_code: e.target.value.toUpperCase() })}
                placeholder="ZWL-XXXXXXXXXXXX" className="mt-1 font-mono" />
            </div>
            {!!savedCode && !unlocking && canManage && (
              <div className="flex items-center gap-2"><span className="text-xs text-muted-foreground">Código salvo e travado.</span>
              <Button type="button" variant="outline" size="sm" onClick={() => setUnlocking(true)}>Trocar código</Button></div>
            )}
            {unlocking && (
              <div className="space-y-2 rounded border p-3">
                <p className="text-xs">Troca só pelo dono, com confirmação e motivo registrado.</p>
                <Input value={changeReason} onChange={(e)=>setChangeReason(e.target.value)} placeholder="Motivo da troca (mín. 10 caracteres)" />
                <label className="flex gap-2 text-xs"><input type="checkbox" checked={changeConfirmed} onChange={(e)=>setChangeConfirmed(e.target.checked)} /> Confirmo a troca do código vinculado.</label>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              Status: {!settings.wallet_public_code ? "carteira ainda sem código — cadastre a empresa na Carteira da empresa."
                : settings.online_wallet_code && settings.online_wallet_code.toUpperCase() === String(settings.wallet_public_code).toUpperCase()
                  ? settings.kyc_status === "approved" ? `vinculada e verificação aprovada${settings.kyc_environment === "sandbox" ? " no sandbox (teste)" : ""}.` : "código confere, mas a verificação da carteira ainda não está aprovada."
                  : "código não vinculado ou divergente — pagamentos online bloqueados."}
            </p>
            <p className="text-xs text-muted-foreground">
              A assinatura da sua empresa continua no Asaas. O Zailom Pay cuida só dos pagamentos
              dos clientes: a divisão cai no saldo de quem tem cadastro aprovado e cada um saca por PIX.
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
