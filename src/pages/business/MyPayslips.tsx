// Meus holerites: o funcionário vê só os próprios holerites já
// disponibilizados pelo RH (RLS em payslips/payslip_items, migration
// 2278), imprime/salva em PDF pelo navegador e dá ciência eletrônica.
// Rota: /:slug/admin/meus-holerites
import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { Banknote, CheckCircle2, Palmtree, Printer, ReceiptText } from "lucide-react";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { supabase } from "@/lib/supabaseClient";
import { fetchEmployeeRestDates } from "@/lib/api/schedules";
import type { User } from "@supabase/supabase-js";
import { useToast } from "@/hooks/use-toast";
import { formatBRL, formatRegistration } from "@/lib/hrSalary";
import { summarizeCommissions, type CommissionEntry } from "@/lib/serviceCommission";
import {
  PAYROLL_KIND_LABEL, addDays, formatDateBR, parseISODate, toISODate,
  vacationConcessiveOverflow, vacationEntitlement, vacationNoticeWarning,
  vacationPlanError, vacationStartDateError, vacationStartRuleError,
  type PayrollRunKind,
} from "@/lib/payroll";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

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
    { id: string; admission_date: string | null; created_at: string | null } | null
  >(null);
  const [myVacations, setMyVacations] = useState<MyVacation[]>([]);
  const [myCommissions, setMyCommissions] = useState<CommissionEntry[]>([]);
  const [myConfirmations, setMyConfirmations] = useState<any[]>([]);
  const [vacDraft, setVacDraft] = useState(
    { start_date: "", days: "30", sold_days: "0", advance_thirteenth: false },
  );
  const [overflowConfirmed, setOverflowConfirmed] = useState(false);
  // Feriados municipais cadastrados e descanso semanal da própria
  // escala, para a regra de início das férias (CLT art. 134 §3º).
  // restDates null = sem escala no período, vale o domingo.
  const [municipalHolidays, setMunicipalHolidays] = useState<Set<string>>(new Set());
  const [restDates, setRestDates] = useState<Set<string> | null>(null);

  const loadVacations = useCallback(async (companyId: string) => {
    const { data } = await supabase.from("employee_vacations")
      .select("id,start_date,end_date,days,sold_days,advance_thirteenth,status,decision_reason,acquisition_start,vacation_type,fraction_index")
      .eq("company_id", companyId)
      .order("start_date", { ascending: false });
    setMyVacations((data || []) as MyVacation[]);
  }, []);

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
      const { data: employee } = await supabase.from("employees")
        .select("id,role,admission_date,created_at")
        .eq("company_id", companyData.id).eq("user_id", authData.user.id).maybeSingle();
      if (employee) {
        setMyEmployee(employee as typeof myEmployee);
        const [{ data: holidayRows }, rest] = await Promise.all([
          supabase.from("company_holidays").select("holiday_date")
            .eq("company_id", companyData.id),
          fetchEmployeeRestDates(
            employee.id,
            toISODate(addDays(new Date(), -2)),
            toISODate(addDays(new Date(), 400)),
          ),
        ]);
        setMunicipalHolidays(new Set(
          (holidayRows || []).map((h) => String(h.holiday_date).slice(0, 10)),
        ));
        setRestDates(rest);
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
      }
      const isOwner = String(companyData.owner_email ?? "").trim().toLowerCase() ===
        String(authData.user.email ?? "").trim().toLowerCase();
      setUserRole(isOwner ? "owner" : employee?.role || "employee");
      await load(companyData.id);
      await loadVacations(companyData.id);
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

  const requestVacation = async () => {
    if (!company || !myEmployee || busy) return;
    if (!vacDraft.start_date) {
      toast({ title: "Escolha a data de início das férias", variant: "destructive" });
      return;
    }
    const startDateError = vacationStartDateError([vacDraft.start_date]);
    if (startDateError) {
      toast({ title: "Pedido não enviado", description: startDateError, variant: "destructive" });
      return;
    }
    const startRuleError = vacationStartRuleError(
      [vacDraft.start_date], { municipalHolidays, restDates },
    );
    if (startRuleError) {
      toast({ title: "Pedido não enviado", description: startRuleError, variant: "destructive" });
      return;
    }
    const admission = myEmployee.admission_date ?? myEmployee.created_at?.slice(0, 10);
    if (!admission) {
      toast({ title: "Sem data de admissão no cadastro", description: "Peça ao RH para cadastrar antes de pedir férias.", variant: "destructive" });
      return;
    }
    const days = Number(vacDraft.days);
    const soldDays = vacDraft.sold_days.trim() === "" ? 0 : Number(vacDraft.sold_days);
    const start = parseISODate(vacDraft.start_date);
    const entitlement = vacationEntitlement({ admissionDate: admission, referenceDate: start });
    // Mesmo saldo do período que o RH enxerga: partes já pedidas ou
    // efetivadas do mesmo período contam para a regra de fracionar
    // (até 3 partes, uma >= 14, demais >= 5, abono <= 10 no total).
    const periodRows = myVacations.filter((v) =>
      v.acquisition_start === entitlement.acquisitionStart &&
      ["pre_scheduled", "scheduled", "paid", "taken"].includes(v.status));
    const type = periodRows.length === 0 && days + soldDays === 30
      ? "complete" : "fractional";
    const planError = vacationPlanError({
      type, partDays: [days], soldDays,
      existingPartDays: periodRows.map((v) => v.days),
      existingSoldDays: periodRows.reduce((sum, v) => sum + v.sold_days, 0),
    });
    if (planError) {
      toast({ title: "Pedido não enviado", description: planError, variant: "destructive" });
      return;
    }
    const overflow = vacationConcessiveOverflow({
      admissionDate: admission,
      acquisitionStart: entitlement.acquisitionStart,
      endDate: toISODate(addDays(start, days - 1)),
    });
    if (overflow.overflowDays > 0 && !overflowConfirmed) {
      toast({
        title: "Férias fora do prazo do concessivo",
        description:
          `Este período termina depois do fim do concessivo (${formatDateBR(overflow.concessiveEndDate)}): ` +
          `${overflow.overflowDays} dia(s) seriam pagos em dobro. Confirme na tela se é isso mesmo.`,
        variant: "destructive",
      });
      return;
    }
    setBusy("vacation-request");
    const { error } = await supabase.from("employee_vacations").insert({
      company_id: company.id, employee_id: myEmployee.id,
      acquisition_start: entitlement.acquisitionStart,
      acquisition_end: entitlement.acquisitionEnd,
      start_date: vacDraft.start_date,
      end_date: toISODate(addDays(start, days - 1)),
      days, sold_days: soldDays,
      advance_thirteenth: vacDraft.advance_thirteenth,
      vacation_type: type,
      fraction_group_id: type === "fractional" ? crypto.randomUUID() : null,
      fraction_index: type === "fractional" ? periodRows.length + 1 : null,
      status: "pre_scheduled",
      requested_by: currentUser?.id ?? null,
      created_by: currentUser?.id ?? null,
    });
    setBusy(null);
    if (error) {
      toast({ title: "Não foi possível enviar o pedido", description: error.message, variant: "destructive" });
      return;
    }
    toast({
      title: "Pedido de férias enviado",
      description: "Fica pré-programado e só vale depois da aprovação do RH.",
    });
    setVacDraft({ start_date: "", days: "30", sold_days: "0", advance_thirteenth: false });
    setOverflowConfirmed(false);
    await loadVacations(company.id);
  };

  const cancelVacationRequest = async (id: string) => {
    if (!company || busy) return;
    setBusy(`vac-cancel-${id}`);
    const { error } = await supabase.from("employee_vacations")
      .update({ status: "cancelled", decision_reason: "Cancelado pelo funcionário" })
      .eq("id", id).eq("status", "pre_scheduled");
    setBusy(null);
    if (error) {
      toast({ title: "Não foi possível cancelar", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: "Pedido cancelado" });
    await loadVacations(company.id);
  };

  const vacStartError = vacationStartDateError([vacDraft.start_date]) ??
    vacationStartRuleError([vacDraft.start_date], { municipalHolidays, restDates });
  const vacNoticeWarning = vacationNoticeWarning([vacDraft.start_date]);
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
        {(myCommissions.length > 0 || myConfirmations.length > 0) && (() => {
          const summary = summarizeCommissions(myCommissions);
          return (
            <Card className="print:hidden">
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Banknote className="h-5 w-5" /> Minha comissão do mês
                </CardTitle>
                <CardDescription>
                  {summary.reference} · saldo a receber de extra no holerite:{" "}
                  <strong>{formatBRL(summary.total)}</strong>
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-1 text-sm">
                {myCommissions.slice(0, 10).map((c, i) => (
                  <div key={i} className="flex justify-between gap-2">
                    <span className="text-muted-foreground">Serviço em {formatDateBR(c.service_date)}</span>
                    <span>{formatBRL(Number(c.amount))}</span>
                  </div>
                ))}
                {myConfirmations.map((c, i) => (
                  <div key={`conf-${i}`} className="flex justify-between gap-2">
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
        {myEmployee && (
          <Card className="print:hidden">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Palmtree className="h-5 w-5" /> Minhas férias
              </CardTitle>
              <CardDescription>
                Peça o período que você quer: fica pré-programado e só entra em
                vigor depois da aprovação do RH.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap items-end gap-2">
                <div className="space-y-1">
                  <Label>Início</Label>
                  <Input type="date" min={toISODate(new Date())} value={vacDraft.start_date}
                    onChange={(e) => setVacDraft((d) => ({ ...d, start_date: e.target.value }))} />
                </div>
                <div className="space-y-1">
                  <Label>Dias</Label>
                  <Input type="number" min="1" max="30" className="w-24" value={vacDraft.days}
                    onChange={(e) => setVacDraft((d) => ({ ...d, days: e.target.value }))} />
                </div>
                <div className="space-y-1">
                  <Label>Dias vendidos (abono)</Label>
                  <Input type="number" min="0" max="10" className="w-28" value={vacDraft.sold_days}
                    onChange={(e) => setVacDraft((d) => ({ ...d, sold_days: e.target.value }))} />
                  <p className="max-w-56 text-xs text-muted-foreground">
                    Abono: no máximo 10 dias no período inteiro. Fracionando, são até
                    3 partes: uma com pelo menos 14 dias e as demais com pelo menos 5.
                  </p>
                </div>
                <label className="flex items-center gap-2 text-sm">
                  <Switch checked={vacDraft.advance_thirteenth}
                    onCheckedChange={(v) => setVacDraft((d) => ({ ...d, advance_thirteenth: v }))} />
                  Adiantamento de 50% do 13º
                </label>
                <Button disabled={busy !== null || vacStartError !== null}
                  title={vacStartError ?? undefined}
                  onClick={() => void requestVacation()}>
                  {busy === "vacation-request" ? "Enviando..." : "Pedir férias"}
                </Button>
              </div>
              {vacStartError && (
                <p className="text-sm font-medium text-destructive">{vacStartError}</p>
              )}
              {vacNoticeWarning && (
                <p className="text-sm font-medium text-amber-600 dark:text-amber-400">
                  {vacNoticeWarning}
                </p>
              )}
              {(() => {
                const admission = myEmployee.admission_date ?? myEmployee.created_at?.slice(0, 10);
                if (!admission || !vacDraft.start_date || !(Number(vacDraft.days) > 0)) return null;
                const start = parseISODate(vacDraft.start_date);
                const ent = vacationEntitlement({ admissionDate: admission, referenceDate: start });
                const overflow = vacationConcessiveOverflow({
                  admissionDate: admission,
                  acquisitionStart: ent.acquisitionStart,
                  endDate: toISODate(addDays(start, Number(vacDraft.days) - 1)),
                });
                if (overflow.overflowDays === 0) return null;
                return (
                  <label className="flex items-start gap-2 text-sm font-medium text-destructive">
                    <input type="checkbox" className="mt-1"
                      checked={overflowConfirmed}
                      onChange={(e) => setOverflowConfirmed(e.target.checked)} />
                    Este período termina depois do fim do concessivo
                    ({formatDateBR(overflow.concessiveEndDate)}): {overflow.overflowDays} dia(s)
                    pagos em dobro. Confirmo que quero pedir assim mesmo.
                  </label>
                );
              })()}
              <div className="space-y-2">
                {myVacations.length === 0 && (
                  <p className="text-sm text-muted-foreground">Nenhum pedido ou férias registradas ainda.</p>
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
                    <span className="flex items-center gap-2">
                      <Badge variant="secondary">{VACATION_STATUS_LABEL[v.status] ?? v.status}</Badge>
                      {v.status === "pre_scheduled" && (
                        <Button size="sm" variant="ghost" disabled={busy !== null}
                          onClick={() => void cancelVacationRequest(v.id)}>
                          {busy === `vac-cancel-${v.id}` ? "Cancelando..." : "Cancelar pedido"}
                        </Button>
                      )}
                    </span>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        )}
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
