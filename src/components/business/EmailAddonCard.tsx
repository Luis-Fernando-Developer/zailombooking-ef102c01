import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabaseClient";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { Mail, AlertTriangle } from "lucide-react";

const brl = (cents: number) => (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const num = (n: number) => n.toLocaleString("pt-BR");

export function EmailAddonCard({ companyId }: { companyId?: string }) {
  const { toast } = useToast();
  const [tiers, setTiers] = useState<any[]>([]);
  const [addon, setAddon] = useState<any>(null);
  const [channels, setChannels] = useState<any>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [pix, setPix] = useState<any>(null);

  const load = useCallback(async () => {
    if (!companyId) return;
    const [{ data: t }, { data: a }, { data: ch }] = await Promise.all([
      supabase.from("email_addon_tiers").select("*").eq("is_active", true).order("sort_order"),
      supabase.from("company_email_addons").select("*").eq("company_id", companyId).maybeSingle(),
      supabase.rpc("company_channel_status", { _company_id: companyId }),
    ]);
    setTiers(t ?? []); setAddon(a); setChannels(ch);
  }, [companyId]);
  useEffect(() => { load(); }, [load]);

  const active = addon?.status === "active" && addon.current_period_end &&
    new Date(addon.current_period_end) > new Date();
  const current = tiers.find((t) => t.id === addon?.tier_id);

  const call = async (action: string, tierId?: string) => {
    if (!companyId || busy) return;
    setBusy(action + (tierId ?? ""));
    const { data, error } = await supabase.functions.invoke("email-addon-billing",
      { body: { action, company_id: companyId, tier_id: tierId } });
    setBusy(null);
    if (error || data?.error) {
      toast({ title: "Não foi possível", description: data?.error ?? error?.message, variant: "destructive" });
      return;
    }
    if (data?.pix_payload || data?.invoice_url) setPix(data);
    toast({ title: data?.applied ? "Adicional ativo" : "Pedido registrado",
      description: data?.message ?? (data?.applied ? "Cota liberada." : "Pague a fatura para ativar.") });
    load();
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Mail className="h-5 w-5" /> Adicional de e-mail Zailom</CardTitle>
        <CardDescription>
          Opcional, em qualquer plano. Com seu provedor próprio, sem taxa e sem cota.
          WhatsApp de confirmação continua obrigatório quando configurado; e-mail só vai
          para cliente que optou por receber.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {channels?.no_channel && (
          <p className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-amber-700 dark:text-amber-400">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>Sem canal de aviso: WhatsApp não conectado e e-mail sem provedor próprio nem adicional ativo.
              Seus clientes não recebem confirmação. Conecte o WhatsApp ou ative um provedor de e-mail.</span>
          </p>
        )}
        {active && current ? (
          <p>Faixa atual: <strong>{current.name}</strong> — {num(current.transactional_month)} confirmações/lembretes
            + {num(current.marketing_month)} marketing/mês, renova em{" "}
            {new Date(addon.current_period_end).toLocaleDateString("pt-BR")}.
            {addon.cancel_at_period_end && " Cancelamento agendado para o fim do período."}
            {addon.pending_tier_id && ` Troca para ${tiers.find((t) => t.id === addon.pending_tier_id)?.name ?? addon.pending_tier_id} na renovação.`}
          </p>
        ) : <p className="text-muted-foreground">Nenhum adicional ativo. Sem ele, e-mail só sai pelo seu provedor próprio.</p>}
        <div className="grid gap-3 sm:grid-cols-3">
          {tiers.map((t) => (
            <div key={t.id} className="rounded-lg border p-3 space-y-2">
              <p className="font-semibold">{t.name}</p>
              <p className="text-lg font-bold">{brl(t.price_cents)}<span className="text-xs font-normal text-muted-foreground">/mês</span></p>
              <p className="text-muted-foreground">{num(t.transactional_month)} confirmações/lembretes<br />
                {num(t.marketing_month)} marketing</p>
              <Button size="sm" className="w-full" disabled={!!busy || (active && addon.tier_id === t.id)}
                onClick={() => call(active ? "change" : "subscribe", t.id)}>
                {busy?.endsWith(t.id) ? "Registrando..." : active && addon.tier_id === t.id ? "Faixa atual"
                  : active ? (t.price_cents > (current?.price_cents ?? 0) ? "Subir de faixa" : "Descer na renovação")
                  : "Contratar"}
              </Button>
            </div>
          ))}
        </div>
        {active && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={!!busy} onClick={() => call("buy_package")}>
              Comprar pacote extra ({num(current?.extra_package_size ?? 1000)} por {brl(current?.extra_package_price_cents ?? 990)})
            </Button>
            {addon.cancel_at_period_end
              ? <Button size="sm" variant="outline" disabled={!!busy} onClick={() => call("reactivate")}>Manter adicional</Button>
              : <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => call("cancel")}>Cancelar no fim do período</Button>}
          </div>
        )}
        {pix && !pix.applied && (
          <div className="rounded-lg border p-3 space-y-2">
            <p className="font-medium">Pague para ativar: {brl(Math.round((pix.amount_due ?? 0) * 100))}</p>
            {pix.pix_qr_code && <img alt="QR Code Pix" className="h-40 w-40" src={`data:image/png;base64,${pix.pix_qr_code}`} />}
            {pix.pix_payload && <p className="break-all text-xs text-muted-foreground">{pix.pix_payload}</p>}
            {pix.invoice_url && <a className="underline" href={pix.invoice_url} target="_blank" rel="noreferrer">Abrir fatura</a>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
