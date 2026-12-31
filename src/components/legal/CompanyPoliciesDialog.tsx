import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { supabase } from "@/lib/supabaseClient";

/** Modal com as políticas da EMPRESA (privacidade/LGPD + cancelamento),
 * já com as variáveis dinâmicas preenchidas pelo servidor. */
export function CompanyPoliciesDialog({ slug, open, onOpenChange, initial = "cancelamento" }:
  { slug?: string; open: boolean; onOpenChange: (v: boolean) => void; initial?: "cancelamento" | "privacidade" }) {
  const [tab, setTab] = useState(initial);
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setTab(initial); }, [initial, open]);
  useEffect(() => {
    if (!open || !slug) return;
    setError(null);
    (supabase as any).rpc("get_company_policies", { p_slug: slug })
      .then(({ data, error }: any) => {
        if (error || !data) setError("Não foi possível carregar as políticas da empresa agora.");
        else setData(data);
      });
  }, [open, slug]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg max-h-[85vh] overflow-auto">
        <DialogHeader>
          <DialogTitle>{data?.company_name ? `Políticas — ${data.company_name}` : "Políticas da empresa"}</DialogTitle>
        </DialogHeader>
        <div className="flex gap-2">
          <button type="button" onClick={() => setTab("cancelamento")}
            className={`rounded-md border px-3 py-1.5 text-sm ${tab === "cancelamento" ? "bg-primary text-primary-foreground" : ""}`}>
            Cancelamento
          </button>
          <button type="button" onClick={() => setTab("privacidade")}
            className={`rounded-md border px-3 py-1.5 text-sm ${tab === "privacidade" ? "bg-primary text-primary-foreground" : ""}`}>
            Privacidade / LGPD
          </button>
        </div>
        {error && <p className="text-sm text-destructive">{error}</p>}
        {!data && !error && <p className="text-sm text-muted-foreground">Carregando…</p>}
        {data && (
          <div className="text-sm leading-6 whitespace-pre-wrap">
            {tab === "cancelamento" ? data.cancellation_text : data.privacy_text}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
