// Meus holerites: o funcionário vê só os próprios holerites já
// disponibilizados pelo RH (RLS em payslips/payslip_items, migration
// 2278), imprime/salva em PDF pelo navegador e dá ciência eletrônica.
// Rota: /:slug/admin/meus-holerites
import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { CheckCircle2, Printer, ReceiptText } from "lucide-react";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { supabase } from "@/lib/supabaseClient";
import type { User } from "@supabase/supabase-js";
import { useToast } from "@/hooks/use-toast";
import { formatBRL, formatRegistration } from "@/lib/hrSalary";
import { PAYROLL_KIND_LABEL, formatDateBR, type PayrollRunKind } from "@/lib/payroll";

interface Company { id: string; name: string; slug: string; owner_email: string | null }
interface Payslip {
  id: string; run_id: string; version: number; employee_name: string;
  registration_number: number | null; chain_label: string | null;
  gross_total: number; deductions_total: number; net_total: number;
  inss_base: number; fgts_amount: number; irrf_base: number;
  published_at: string | null; acknowledged_at: string | null;
}
interface Item { id: string; payslip_id: string; kind: string; name: string; reference: string | null; amount: number; position: number }
interface RunInfo { id: string; kind: PayrollRunKind; competence_year: number; competence_month: number; payment_date: string | null; status: string }

const MONTHS = ["Janeiro","Fevereiro","Março","Abril","Maio","Junho","Julho","Agosto","Setembro","Outubro","Novembro","Dezembro"];

export default function MyPayslips() {
  const { slug } = useParams<{ slug: string }>();
  const { toast } = useToast();
  const [company, setCompany] = useState<Company | null>(null);
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [userRole, setUserRole] = useState("employee");
  const [loading, setLoading] = useState(true);
  const [payslips, setPayslips] = useState<Payslip[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [runs, setRuns] = useState<Map<string, RunInfo>>(new Map());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async (companyId: string) => {
    const { data: slips } = await supabase.from("payslips").select("*")
      .eq("company_id", companyId).eq("status", "published")
      .order("published_at", { ascending: false });
    const list = (slips || []) as Payslip[];
    setPayslips(list);
    if (list.length > 0) {
      const [{ data: itemRows }, { data: runRows }] = await Promise.all([
        supabase.from("payslip_items").select("*")
          .in("payslip_id", list.map((s) => s.id)).order("position"),
        supabase.from("payroll_runs")
          .select("id,kind,competence_year,competence_month,payment_date,status")
          .in("id", [...new Set(list.map((s) => s.run_id))]),
      ]);
      setItems((itemRows || []) as Item[]);
      setRuns(new Map(((runRows || []) as RunInfo[]).map((r) => [r.id, r])));
      setSelectedId((prev) => prev ?? list[0].id);
    }
  }, []);

  useEffect(() => {
    (async () => {
      const [{ data: companyData }, { data: authData }] = await Promise.all([
        supabase.from("companies").select("id,name,slug,owner_email").eq("slug", slug).single(),
        supabase.auth.getUser(),
      ]);
      if (!companyData || !authData.user) { setLoading(false); return; }
      setCompany(companyData as Company);
      setCurrentUser(authData.user);
      const { data: employee } = await supabase.from("employees").select("id,role")
        .eq("company_id", companyData.id).eq("user_id", authData.user.id).maybeSingle();
      const isOwner = String(companyData.owner_email ?? "").trim().toLowerCase() ===
        String(authData.user.email ?? "").trim().toLowerCase();
      setUserRole(isOwner ? "owner" : employee?.role || "employee");
      await load(companyData.id);
      setLoading(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);

  const acknowledge = async (payslipId: string) => {
    if (busy) return;
    setBusy(payslipId);
    const { data, error } = await supabase.rpc("payslip_acknowledge", { p_payslip_id: payslipId });
    setBusy(null);
    if (error || data !== true) {
      toast({ title: "Não foi possível registrar a ciência", description: error?.message, variant: "destructive" });
      return;
    }
    toast({ title: "Ciência registrada", description: "O RH consegue ver que você viu este holerite." });
    if (company) await load(company.id);
  };

  const selected = payslips.find((p) => p.id === selectedId) ?? null;
  const selectedRun = selected ? runs.get(selected.run_id) : undefined;
  const selectedItems = selected ? items.filter((i) => i.payslip_id === selected.id) : [];

  if (loading || !company) {
    return (
      <BusinessLayout companySlug={slug ?? ""} companyName="Carregando..." companyId="" userRole={userRole} currentUser={currentUser}>
        <div className="p-6 text-sm text-muted-foreground">Carregando holerites...</div>
      </BusinessLayout>
    );
  }

  return (
    <BusinessLayout companySlug={company.slug} companyName={company.name} companyId={company.id} userRole={userRole} currentUser={currentUser}>
      <div className="mx-auto w-full max-w-5xl space-y-4 p-4">
        <div className="print:hidden">
          <h1 className="text-xl font-semibold">Meus holerites</h1>
          <p className="text-sm text-muted-foreground">
            Só aparecem os holerites que o RH já disponibilizou, e só os seus.
          </p>
        </div>
        {payslips.length === 0 && (
          <Card><CardContent className="pt-6 text-sm text-muted-foreground">
            Nenhum holerite disponibilizado ainda. Quando o RH disponibilizar, ele aparece aqui antes do pagamento.
          </CardContent></Card>
        )}
        <div className="grid gap-4 lg:grid-cols-[300px_1fr]">
          <div className="space-y-2 print:hidden">
            {payslips.map((slip) => {
              const run = runs.get(slip.run_id);
              return (
                <button key={slip.id} type="button" onClick={() => setSelectedId(slip.id)}
                  className={`w-full rounded-lg border p-3 text-left ${slip.id === selectedId ? "border-primary" : ""}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">
                      {run ? PAYROLL_KIND_LABEL[run.kind] : "Holerite"}
                    </span>
                    {!slip.acknowledged_at && <Badge>Novo</Badge>}
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {run ? `${MONTHS[run.competence_month - 1]}/${run.competence_year}` : ""} ·
                    Líquido {formatBRL(Number(slip.net_total))}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Pagamento: {formatDateBR(run?.payment_date)} · versão {slip.version}
                  </p>
                </button>
              );
            })}
          </div>

          {selected && (
            <Card className="print:border-none print:shadow-none">
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <ReceiptText className="h-5 w-5" />
                  {selectedRun ? PAYROLL_KIND_LABEL[selectedRun.kind] : "Holerite"}
                  {selectedRun ? ` — ${MONTHS[selectedRun.competence_month - 1]}/${selectedRun.competence_year}` : ""}
                </CardTitle>
                <CardDescription>
                  {company.name} · {selected.employee_name}
                  {selected.registration_number ? ` · matrícula ${formatRegistration(selected.registration_number)}` : ""}
                  {selected.chain_label ? ` · ${selected.chain_label}` : ""}
                  <br />
                  Pagamento previsto: {formatDateBR(selectedRun?.payment_date)} ·
                  Disponibilizado em {formatDateBR(selected.published_at)}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="space-y-1 text-sm">
                  {selectedItems.filter((i) => i.kind !== "info").map((item) => (
                    <div key={item.id} className="flex justify-between gap-4">
                      <span>{item.kind === "deduction" ? "− " : "+ "}{item.name}
                        {item.reference ? <span className="text-muted-foreground"> ({item.reference})</span> : ""}</span>
                      <span>{formatBRL(Number(item.amount))}</span>
                    </div>
                  ))}
                  <div className="flex justify-between gap-4 border-t pt-2 font-medium">
                    <span>Total de proventos</span><span>{formatBRL(Number(selected.gross_total))}</span>
                  </div>
                  <div className="flex justify-between gap-4">
                    <span>Total de descontos</span><span>{formatBRL(Number(selected.deductions_total))}</span>
                  </div>
                  <div className="flex justify-between gap-4 border-t pt-2 text-base font-semibold">
                    <span>Líquido a receber</span><span>{formatBRL(Number(selected.net_total))}</span>
                  </div>
                </div>
                {selectedItems.some((i) => i.kind === "info") && (
                  <div className="space-y-1 border-t pt-2 text-sm text-muted-foreground">
                    {selectedItems.filter((i) => i.kind === "info").map((item) => (
                      <div key={item.id} className="flex justify-between gap-4">
                        <span>{item.name}{item.reference ? ` (${item.reference})` : ""}</span>
                        <span>{Number(item.amount) > 0 ? formatBRL(Number(item.amount)) : ""}</span>
                      </div>
                    ))}
                    <div className="flex justify-between gap-4">
                      <span>Bases: INSS/FGTS {formatBRL(Number(selected.inss_base))} · IRRF {formatBRL(Number(selected.irrf_base))}</span>
                      <span>FGTS {formatBRL(Number(selected.fgts_amount))}</span>
                    </div>
                  </div>
                )}
                <div className="flex flex-wrap gap-2 pt-2 print:hidden">
                  <Button variant="outline" onClick={() => window.print()}>
                    <Printer className="mr-2 h-4 w-4" /> Imprimir / salvar PDF
                  </Button>
                  {selected.acknowledged_at ? (
                    <Badge variant="secondary" className="items-center gap-1">
                      <CheckCircle2 className="h-4 w-4" />
                      Ciência registrada em {formatDateBR(selected.acknowledged_at)}
                    </Badge>
                  ) : (
                    <Button disabled={busy !== null} onClick={() => void acknowledge(selected.id)}>
                      {busy === selected.id ? "Registrando..." : "Li e estou ciente"}
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      </div>
    </BusinessLayout>
  );
}
