// Meus holerites: o funcionário vê só os próprios holerites já
// disponibilizados pelo RH (RLS em payslips/payslip_items, migration
// 2278), imprime/salva em PDF pelo navegador e dá ciência eletrônica.
// Rota: /:slug/admin/meus-holerites
import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { Banknote, CheckCircle2, Clock, Palmtree, Printer, ReceiptText } from "lucide-react";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { usePayslipPrinter } from "@/components/business/PayslipPrintDocument";
import { TimesheetPanel } from "@/components/business/TimesheetPanel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { supabase } from "@/lib/supabaseClient";
import type { User } from "@supabase/supabase-js";
import { useToast } from "@/hooks/use-toast";
import { formatBRL, formatRegistration } from "@/lib/hrSalary";
import { summarizeCommissions, type CommissionEntry } from "@/lib/serviceCommission";
import {
  TIME_BANK_KIND_LABEL, expiryStatus, formatBankMinutes, timeBankBalance,
  type TimeBankEntry,
} from "@/lib/timeBank";
import {
  PAYROLL_KIND_LABEL, formatDateBR, type PayrollRunKind,
} from "@/lib/payroll";

interface Company { id: string; name: string; slug: string; owner_email: string | null }
interface Payslip {
  id: string; run_id: string; version: number; employee_name: string;
  registration_number: number | null; chain_label: string | null;
  gross_total: number; deductions_total: number; net_total: number;
  inss_base: number; fgts_amount: number; irrf_base: number;
  published_at: string | null; acknowledged_at: string | null;
}
interface Item { id: string; payslip_id: string; kind: string; name: string; reference: string | null; amount: number; position: number }
interface MyVacation {
  id: string; start_date: string; end_date: string; days: number;
  sold_days: number; advance_thirteenth: boolean; status: string;
  decision_reason: string | null;
  acquisition_start: string; vacation_type: string | null;
  fraction_index: number | null;
}
const VACATION_STATUS_LABEL: Record<string, string> = {
  pre_scheduled: "Pré-programada (aguardando aprovação do RH)",
  scheduled: "Aprovada e programada",
  paid: "Paga",
  taken: "Gozada",
  rejected: "Recusada",
  cancelled: "Cancelada",
};
interface RunInfo { id: string; kind: PayrollRunKind; competence_year: number; competence_month: number; payment_date: string | null; status: string }

const MONTHS = ["Janeiro","Fevereiro","Março","Abril","Maio","Junho","Julho","Agosto","Setembro","Outubro","Novembro","Dezembro"];

export default function MyPayslips() {
  const { slug } = useParams<{ slug: string }>();
  const payslipPrinter = usePayslipPrinter();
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
  const [myEmployee, setMyEmployee] = useState<
    { id: string; name: string; registration_number: number | null; admission_date: string | null; created_at: string | null } | null
  >(null);
  const [myVacations, setMyVacations] = useState<MyVacation[]>([]);
  const [myCommissions, setMyCommissions] = useState<CommissionEntry[]>([]);
  const [myConfirmations, setMyConfirmations] = useState<any[]>([]);
  const [myTimeBank, setMyTimeBank] = useState<TimeBankEntry[]>([]);

  const loadVacations = useCallback(async (companyId: string, employeeId: string | null) => {
    if (!employeeId) { setMyVacations([]); return; }
    const { data } = await supabase.from("employee_vacations")
      .select("id,start_date,end_date,days,sold_days,advance_thirteenth,status,decision_reason,acquisition_start,vacation_type,fraction_index")
      .eq("company_id", companyId).eq("employee_id", employeeId)
      .order("start_date", { ascending: false });
    setMyVacations((data || []) as MyVacation[]);
  }, []);

  // Meus Holerites mostra SOMENTE os holerites do funcionário vinculado
  // ao login, mesmo para owner/RH (que na tela do RH veem todos). Sem
  // funcionário vinculado, nenhum holerite aparece.
  const load = useCallback(async (companyId: string, employeeId: string | null) => {
    if (!employeeId) { setPayslips([]); setItems([]); setSelectedId(null); return; }
    const { data: slips } = await supabase.from("payslips").select("*")
      .eq("company_id", companyId).eq("employee_id", employeeId).eq("status", "published")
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
      const { data: employee } = await supabase.from("employees")
        .select("id,role,name,registration_number,admission_date,created_at")
        .eq("company_id", companyData.id).eq("user_id", authData.user.id).maybeSingle();
      if (employee) {
        setMyEmployee(employee as typeof myEmployee);
        const now = new Date();
        const monthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
        const { data: commissionRows } = await supabase
          .from("hr_service_commissions")
          .select("employee_id,service_date,amount,status,mode,rule_value")
          .eq("company_id", companyData.id).eq("employee_id", employee.id)
          .eq("status", "active").gte("service_date", monthStart)
          .order("service_date", { ascending: false });
        setMyCommissions(((commissionRows || []) as CommissionEntry[]).map((c) => ({
          ...c, amount: Number(c.amount),
          rule_value: c.rule_value == null ? null : Number(c.rule_value),
        })));
        await supabase.rpc("completion_process_due", { p_company: companyData.id });
        const { data: confRows } = await supabase
          .from("booking_completion_confirmations")
          .select("status,confirmed_channel,deadline_at,contest_reason,requested_at")
          .eq("company_id", companyData.id).eq("employee_id", employee.id)
          .in("status", ["awaiting", "contested", "expired_no_presence"])
          .order("requested_at", { ascending: false });
        setMyConfirmations(confRows || []);
        const { data: bankRows } = await supabase
          .from("hr_time_bank_entries")
          .select("id,employee_id,entry_date,kind,minutes,source,source_ref,reason,expires_at,created_at")
          .eq("company_id", companyData.id).eq("employee_id", employee.id)
          .order("entry_date", { ascending: false });
        setMyTimeBank((bankRows || []) as TimeBankEntry[]);
      }
      const isOwner = String(companyData.owner_email ?? "").trim().toLowerCase() ===
        String(authData.user.email ?? "").trim().toLowerCase();
      setUserRole(isOwner ? "owner" : employee?.role || "employee");
      await load(companyData.id, employee?.id ?? null);
      await loadVacations(companyData.id, employee?.id ?? null);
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
    if (company) await load(company.id, myEmployee?.id ?? null);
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
      <div className="mx-auto w-full max-w-5xl space-y-4 p-4 sm:p-6">
        <div className="print:hidden">
          <h1 className="text-xl font-semibold">Meus holerites</h1>
          <p className="text-sm text-muted-foreground">
            Só aparecem os holerites que o RH já disponibilizou, e só os seus.
          </p>
        </div>
        {(myCommissions.length > 0 || myConfirmations.length > 0) && (() => {
          const summary = summarizeCommissions(myCommissions);
          return (
            <Card className="print:hidden">
              <CardHeader className="px-4 sm:px-6">
                <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
                  <Banknote className="h-5 w-5" /> Minha comissão do mês
                </CardTitle>
                <CardDescription>
                  {summary.reference} · saldo a receber de extra no holerite:{" "}
                  <strong>{formatBRL(summary.total)}</strong>
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-1 text-sm">
                {myCommissions.slice(0, 10).map((c, i) => (
                  <div key={i} className="flex justify-between gap-2 [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                    <span className="text-muted-foreground">Serviço em {formatDateBR(c.service_date)}</span>
                    <span>{formatBRL(Number(c.amount))}</span>
                  </div>
                ))}
                {myConfirmations.map((c, i) => (
                  <div key={`conf-${i}`} className="flex justify-between gap-2 [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                    <span className={c.status === "contested" ? "text-destructive" : "text-muted-foreground"}>
                      {c.status === "contested"
                        ? `Contestado pelo cliente: ${c.contest_reason || ""}`
                        : c.status === "expired_no_presence"
                          ? "Prazo vencido sem presença do cliente: aguardando o gestor, sem comissão por enquanto"
                          : `Aguardando confirmação do cliente (prazo ${new Date(c.deadline_at).toLocaleString("pt-BR")}; automática só com presença)`}
                    </span>
                    <span className="text-muted-foreground">ainda não conta</span>
                  </div>
                ))}
                {myCommissions.length > 10 && (
                  <p className="text-xs text-muted-foreground">
                    e mais {myCommissions.length - 10} serviço(s) neste mês.
                  </p>
                )}
              </CardContent>
            </Card>
          );
        })()}
        {myEmployee && myTimeBank.length > 0 && (() => {
          const balance = timeBankBalance(myTimeBank);
          const expiry = expiryStatus(myTimeBank, new Date().toLocaleDateString("en-CA"));
          return (
            <Card className="print:hidden">
              <CardHeader className="px-4 sm:px-6">
                <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
                  <Clock className="h-5 w-5" /> Meu banco de horas
                </CardTitle>
                <CardDescription>
                  Saldo acumulado: <strong>{formatBankMinutes(balance)}</strong>
                  {expiry.expiredMinutes > 0
                    ? ` · ${formatBankMinutes(expiry.expiredMinutes)} vencidas, a pagar pela empresa`
                    : expiry.expiringSoonMinutes > 0
                      ? ` · ${formatBankMinutes(expiry.expiringSoonMinutes)} vencem até ${formatDateBR(expiry.nextExpiry ?? "")}`
                      : ""}
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-1 text-sm">
                {myTimeBank.slice(0, 10).map((e) => (
                  <div key={e.id} className="flex justify-between gap-2 [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                    <span className="text-muted-foreground">
                      {formatDateBR(e.entry_date)} · {TIME_BANK_KIND_LABEL[e.kind]}
                      {e.reason ? ` · ${e.reason}` : ""}
                    </span>
                    <span>{e.minutes >= 0 ? "+" : ""}{formatBankMinutes(e.minutes)}</span>
                  </div>
                ))}
              </CardContent>
            </Card>
          );
        })()}
        {myEmployee && (
          <div className="print:hidden">
            <TimesheetPanel
              companyId={company.id}
              companyName={company.name}
              employees={[{ id: myEmployee.id, name: myEmployee.name, registration_number: myEmployee.registration_number }]}
              fixedEmployeeId={myEmployee.id}
            />
          </div>
        )}
        {myEmployee && (
          <Card className="print:hidden">
            <CardHeader className="px-4 sm:px-6">
              <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
                <Palmtree className="h-5 w-5" /> Minhas férias
              </CardTitle>
              <CardDescription>
                Suas férias programadas pelo RH. Para pedir férias, fale
                pessoalmente com o seu responsável, que repassa ao setor
                responsável.
              </CardDescription>
            </CardHeader>
            <CardContent className="px-4 sm:px-6 space-y-4">
              <div className="space-y-2">
                {myVacations.length === 0 && (
                  <p className="text-sm text-muted-foreground">Nenhuma férias programada ainda.</p>
                )}
                {myVacations.map((v) => (
                  <div key={v.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm">
                    <span>
                      {formatDateBR(v.start_date)} a {formatDateBR(v.end_date)} · {v.days} dias
                      {v.vacation_type === "fractional" ? ` · fracionada${v.fraction_index ? ` (parte ${v.fraction_index})` : ""}` : ""}
                      {v.sold_days ? ` + ${v.sold_days} vendidos` : ""}
                      {v.advance_thirteenth ? " · com 50% do 13º" : ""}
                      {v.decision_reason ? ` · ${v.decision_reason}` : ""}
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <Badge variant="secondary">{VACATION_STATUS_LABEL[v.status] ?? v.status}</Badge>
                    </span>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        )}
        {!myEmployee && (
          <Card><CardContent className="px-4 sm:px-6 pt-6 text-sm text-muted-foreground">
            Seu login ainda não está vinculado a um funcionário desta empresa,
            por isso nenhum holerite aparece aqui. Peça ao RH para vincular
            seu cadastro. (Na tela RH → Holerites, o RH continua vendo todos.)
          </CardContent></Card>
        )}
        {myEmployee && payslips.length === 0 && (
          <Card><CardContent className="px-4 sm:px-6 pt-6 text-sm text-muted-foreground">
            Nenhum holerite disponibilizado ainda. Quando o RH disponibilizar, ele aparece aqui antes do pagamento.
          </CardContent></Card>
        )}
        <div className="grid gap-4 [&>*]:min-w-0 lg:grid-cols-[300px_1fr]">
          <div className="space-y-2 print:hidden">
            {payslips.map((slip) => {
              const run = runs.get(slip.run_id);
              return (
                <button key={slip.id} type="button" onClick={() => setSelectedId(slip.id)}
                  className={`w-full rounded-lg border p-3 text-left ${slip.id === selectedId ? "border-primary" : ""}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 break-words font-medium">
                      {run ? PAYROLL_KIND_LABEL[run.kind] : "Holerite"}
                    </span>
                    {!slip.acknowledged_at && <Badge className="shrink-0">Novo</Badge>}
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
              <CardHeader className="px-4 sm:px-6">
                <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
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
              <CardContent className="px-4 sm:px-6 space-y-3">
                <div className="space-y-1 text-sm">
                  {selectedItems.filter((i) => i.kind !== "info").map((item) => (
                    <div key={item.id} className="flex justify-between gap-4 [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                      <span>{item.kind === "deduction" ? "− " : "+ "}{item.name}
                        {item.reference ? <span className="text-muted-foreground"> ({item.reference})</span> : ""}</span>
                      <span>{formatBRL(Number(item.amount))}</span>
                    </div>
                  ))}
                  <div className="flex justify-between gap-4 border-t pt-2 font-medium [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                    <span>Total de proventos</span><span>{formatBRL(Number(selected.gross_total))}</span>
                  </div>
                  <div className="flex justify-between gap-4 [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                    <span>Total de descontos</span><span>{formatBRL(Number(selected.deductions_total))}</span>
                  </div>
                  <div className="flex justify-between gap-4 border-t pt-2 text-base font-semibold [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                    <span>Líquido a receber</span><span>{formatBRL(Number(selected.net_total))}</span>
                  </div>
                </div>
                {selectedItems.some((i) => i.kind === "info") && (
                  <div className="space-y-1 border-t pt-2 text-sm text-muted-foreground">
                    {selectedItems.filter((i) => i.kind === "info").map((item) => (
                      <div key={item.id} className="flex justify-between gap-4 [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                        <span>{item.name}{item.reference ? ` (${item.reference})` : ""}</span>
                        <span>{Number(item.amount) > 0 ? formatBRL(Number(item.amount)) : ""}</span>
                      </div>
                    ))}
                    <div className="flex justify-between gap-4 [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                      <span>Bases: INSS/FGTS {formatBRL(Number(selected.inss_base))} · IRRF {formatBRL(Number(selected.irrf_base))}</span>
                      <span>FGTS {formatBRL(Number(selected.fgts_amount))}</span>
                    </div>
                  </div>
                )}
                <div className="flex flex-wrap gap-2 pt-2 print:hidden">
                  <Button variant="outline" disabled={!selectedRun} onClick={() => selectedRun && payslipPrinter.print({
                    companyName: company.name,
                    kind: selectedRun.kind,
                    competenceMonth: selectedRun.competence_month,
                    competenceYear: selectedRun.competence_year,
                    employeeName: selected.employee_name,
                    registrationNumber: selected.registration_number,
                    chainLabel: selected.chain_label,
                    paymentDate: selectedRun.payment_date,
                    publishedAt: selected.published_at,
                    version: selected.version,
                    items: selectedItems,
                    grossTotal: Number(selected.gross_total),
                    deductionsTotal: Number(selected.deductions_total),
                    netTotal: Number(selected.net_total),
                    inssBase: Number(selected.inss_base),
                    irrfBase: Number(selected.irrf_base),
                    fgtsAmount: Number(selected.fgts_amount),
                  })}>
                    <Printer className="mr-2 h-4 w-4" /> Imprimir / salvar PDF
                  </Button>
                  {selected.acknowledged_at ? (
                    <Badge variant="secondary" className="max-w-full items-center gap-1 whitespace-normal text-left">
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
      {payslipPrinter.printElement}
    </BusinessLayout>
  );
}
