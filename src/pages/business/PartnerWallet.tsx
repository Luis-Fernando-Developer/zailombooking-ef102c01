import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { Handshake, Loader2 } from "lucide-react";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { ZailomPayRecipientPanel } from "@/components/business/ZailomPayRecipientPanel";
import { PARTNER_KIND_LABEL, partnerTotals, type PartnerKind } from "@/lib/peopleRoles";

// Painel do sócio/investidor — rota /:slug/admin/meu-investimento
// Só o que é dele: cota, lucro acumulado (não diminui quando saca),
// já pago, a receber, histórico por mês/ano e a carteira própria com
// KYC e saque PIX pelo mesmo caminho do autônomo. Investidor não tem
// escala nem atendimento; dono/sócio que também atende usa o painel
// de autônomo para agenda e porcentagem por serviço.

const BRL = (v: number) =>
  (Number(v) || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

const monthLabel = (competence: string) => {
  const [y, m] = String(competence || "").slice(0, 7).split("-").map(Number);
  if (!y || !m) return competence;
  return new Date(y, m - 1, 1).toLocaleDateString("pt-BR", { month: "long", year: "numeric" });
};

export default function BusinessPartnerWallet() {
  const { slug } = useParams<{ slug: string }>();
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [company, setCompany] = useState<any>(null);
  const [partner, setPartner] = useState<any>(null);
  const [items, setItems] = useState<any[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [{ data: auth }, { data: c, error: ce }] = await Promise.all([
        supabase.auth.getUser(),
        supabase.from("companies").select("id,name,slug").eq("slug", slug).single(),
      ]);
      if (ce || !c) throw ce || new Error("Empresa não encontrada.");
      setCompany(c);
      const email = String(auth.user?.email || "").trim().toLowerCase();
      const { data: partners, error: pe } = await (supabase as any)
        .from("company_partners")
        .select("*")
        .eq("company_id", c.id)
        .eq("active", true);
      if (pe) throw pe;
      const mine = (partners || []).find(
        (p: any) =>
          p.user_id === auth.user?.id ||
          (p.email && String(p.email).trim().toLowerCase() === email),
      );
      setPartner(mine || null);
      if (mine) {
        const { data: rows, error: ie } = await (supabase as any)
          .from("partner_closing_items")
          .select("*, partner_profit_closings(competence)")
          .eq("partner_id", mine.id)
          .order("created_at", { ascending: false });
        if (ie) throw ie;
        setItems(
          (rows || []).map((r: any) => ({
            ...r,
            competence: r.partner_profit_closings?.competence ?? null,
          })),
        );
      }
    } catch (e: any) {
      toast({
        title: "Não foi possível carregar seu investimento",
        description: "Tente de novo em instantes.",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  }, [slug, toast]);

  useEffect(() => { load(); }, [load]);

  const totals = useMemo(() => partnerTotals(items), [items]);
  const kind = (partner?.partner_kind as PartnerKind) || "partner";

  return (
    <BusinessLayout
      companySlug={slug || ""}
      companyName={company?.name || ""}
      companyId={company?.id}
      userRole="admin"
    >
      <div className="mx-auto w-full max-w-4xl space-y-4 p-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold">
            <Handshake className="h-6 w-6" /> Meu investimento
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Sua cota, seus lucros e sua carteira. O acumulado é tudo que já foi seu —
            sacar uma parte não apaga o histórico.
          </p>
        </div>

        {loading && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Carregando…
          </p>
        )}

        {!loading && !partner && (
          <Card>
            <CardContent className="p-4 text-sm">
              Nenhum cadastro de sócio/investidor vinculado ao seu login nesta empresa.
              Peça para o responsável cadastrar você em Sócios com este e-mail.
            </CardContent>
          </Card>
        )}

        {!loading && partner && (
          <>
            <Card>
              <CardHeader>
                <CardTitle className="flex flex-wrap items-center gap-2 text-lg">
                  {partner.name}
                  <Badge variant="outline">{PARTNER_KIND_LABEL[kind]}</Badge>
                  <Badge variant="secondary">
                    Cota {Number(partner.quota_pct || 0).toLocaleString("pt-BR", { maximumFractionDigits: 4 })}%
                  </Badge>
                </CardTitle>
              </CardHeader>
              <CardContent className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-md border p-3">
                  <p className="text-xs text-muted-foreground">Lucro acumulado</p>
                  <p className="text-xl font-bold">{BRL(totals.accumulatedProfit)}</p>
                </div>
                <div className="rounded-md border p-3">
                  <p className="text-xs text-muted-foreground">Pró-labore acumulado</p>
                  <p className="text-xl font-bold">{BRL(totals.accumulatedProLabore)}</p>
                </div>
                <div className="rounded-md border p-3">
                  <p className="text-xs text-muted-foreground">Já pago</p>
                  <p className="text-xl font-bold">{BRL(totals.paid)}</p>
                </div>
                <div className="rounded-md border p-3">
                  <p className="text-xs text-muted-foreground">A receber</p>
                  <p className="text-xl font-bold">{BRL(totals.pending)}</p>
                </div>
                {Object.entries(totals.profitByYear).length > 0 && (
                  <p className="text-sm text-muted-foreground sm:col-span-2 lg:col-span-4">
                    Lucro por ano:{" "}
                    {Object.entries(totals.profitByYear)
                      .sort(([a], [b]) => a.localeCompare(b))
                      .map(([year, value]) => `${year}: ${BRL(value)}`)
                      .join(" · ")}
                  </p>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader><CardTitle className="text-lg">Minha carteira</CardTitle></CardHeader>
              <CardContent>
                <ZailomPayRecipientPanel
                  scope="partner"
                  companyId={company.id}
                  partnerId={partner.id}
                  prefillName={partner.name}
                  prefillEmail={partner.email}
                />
              </CardContent>
            </Card>

            <Card>
              <CardHeader><CardTitle className="text-lg">Histórico</CardTitle></CardHeader>
              <CardContent className="space-y-2">
                {items.length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    Nenhum fechamento ainda. Quando o mês fechar, sua parte aparece aqui.
                  </p>
                )}
                {items.map((item) => (
                  <div key={item.id} className="flex flex-wrap items-center gap-2 rounded-md border p-3 text-sm">
                    <span className="min-w-0 flex-1">
                      <span className="capitalize">{monthLabel(item.competence || item.created_at)}</span>
                      {" — "}
                      {item.kind === "pro_labore" ? "pró-labore" : "distribuição de lucro"}
                      {" · "}<strong>{BRL(Number(item.amount) || 0)}</strong>
                    </span>
                    <Badge variant={item.payment_status === "paid" ? "default" : "secondary"}>
                      {item.payment_status === "paid"
                        ? "Pago"
                        : item.payment_status === "cancelled"
                          ? "Cancelado"
                          : "A receber"}
                    </Badge>
                  </div>
                ))}
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </BusinessLayout>
  );
}
