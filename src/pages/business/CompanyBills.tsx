import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { format, startOfMonth } from "date-fns";
import { AlertTriangle, Loader2, Pencil, Plus, Receipt } from "lucide-react";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { useWalletData } from "@/hooks/useWalletData";
import {
  BILL_CATEGORIES, BILL_STATUS_LABEL, billCategoryLabel, billsInMonth, billsTotal,
  cashAlert, missingBillCategories, monthlyProfit, nextMonthlyDue, nthBusinessDay,
} from "@/lib/companyBills";

// Contas da empresa — rota /:slug/admin/contas
// Cada gasto tem vencimento próprio: pendente -> reservada (separa o
// dinheiro na carteira) -> paga. Folha (adiantamento + 5º dia útil) e
// pró-labore (dia próprio de cada sócio) aparecem como próximos
// vencimentos. Lucro do mês desconta contas/folha/pró-labore/taxas.

const BRL = (v: number) => (Number(v) || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const num = (v: any) => Number(v || 0);
const parseMoney = (v: string) => {
  const n = Number(String(v || "").replace(/\./g, "").replace(",", "."));
  return Number.isFinite(n) ? n : 0;
};
const todayStr = () => new Date().toISOString().slice(0, 10);
const dateLabel = (d: string) => {
  const [y, m, day] = String(d).slice(0, 10).split("-").map(Number);
  return y ? new Date(y, m - 1, day).toLocaleDateString("pt-BR") : d;
};

interface BillForm { id: string | null; category: string; description: string; amount: string; due_date: string; recurrence: string; }
const emptyForm = (): BillForm => ({ id: null, category: "rent", description: "", amount: "", due_date: todayStr(), recurrence: "monthly" });

export default function BusinessCompanyBills() {
  const { slug } = useParams<{ slug: string }>();
  const { toast } = useToast();
  const range = useMemo(() => ({
    from: format(startOfMonth(new Date()), "yyyy-MM-dd"),
    to: todayStr(),
  }), []);
  const wallet = useWalletData(slug || "", "company", range);

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [company, setCompany] = useState<any>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [bills, setBills] = useState<any[]>([]);
  const [partners, setPartners] = useState<any[]>([]);
  const [payrollSettings, setPayrollSettings] = useState<any>(null);
  const [salaryReserve, setSalaryReserve] = useState(0);
  const [form, setForm] = useState<BillForm>(emptyForm());
  const [showForm, setShowForm] = useState(false);
  const [competence, setCompetence] = useState(() => todayStr().slice(0, 7));

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [{ data: auth }, { data: c, error: ce }] = await Promise.all([
        supabase.auth.getUser(),
        supabase.from("companies").select("id,name,slug").eq("slug", slug).single(),
      ]);
      if (ce || !c) throw ce || new Error("Empresa não encontrada.");
      setUserId(auth.user?.id ?? null);
      setCompany(c);
      const [billsRes, partnersRes, settingsRes, reservesRes] = await Promise.all([
        (supabase as any).from("company_bills").select("*").eq("company_id", c.id).order("due_date"),
        (supabase as any).from("company_partners").select("id,name,pro_labore_amount,pro_labore_pay_day,works_in_operation,active").eq("company_id", c.id),
        (supabase as any).from("company_payroll_settings").select("*").eq("company_id", c.id).maybeSingle(),
        (supabase as any).from("wallet_reserves").select("amount,kind").eq("company_id", c.id).eq("active", true),
      ]);
      if (billsRes.error) throw billsRes.error;
      setBills(billsRes.data || []);
      setPartners(partnersRes.data || []);
      setPayrollSettings(settingsRes.data || null);
      setSalaryReserve(((reservesRes.data || []) as any[])
        .filter((r) => r.kind === "salary").reduce((s, r) => s + num(r.amount), 0));
    } catch (e: any) {
      const msg = String(e?.message || "");
      toast({
        title: "Não foi possível carregar as contas",
        description: /company_bills|does not exist|schema cache/i.test(msg)
          ? "A área de contas ainda não foi liberada no banco de dados. Aplique a atualização e tente de novo."
          : "Tente de novo em instantes.",
        variant: "destructive",
      });
    } finally { setLoading(false); }
  }, [slug, toast]);

  useEffect(() => { load(); }, [load]);

  const monthBills = useMemo(() => billsInMonth(bills, competence), [bills, competence]);
  const proLaboreTotal = partners
    .filter((p) => p.active !== false && p.works_in_operation)
    .reduce((s, p) => s + num(p.pro_labore_amount), 0);
  const profit = monthlyProfit({
    received: wallet.gross, bills, competence,
    payroll: salaryReserve, proLabore: proLaboreTotal, fees: wallet.fees.zailomPeriod,
  });
  const missing = missingBillCategories(bills, competence);
  const alert = cashAlert(bills, todayStr(), wallet.companyFreeBalance);

  const [cy, cm] = competence.split("-").map(Number);
  const payrollDates: { label: string; date: string }[] = [];
  if (payrollSettings?.pay_mode === "advance" && payrollSettings.advance_day) {
    payrollDates.push({
      label: `Adiantamento da folha (${num(payrollSettings.advance_pct)}% do salário)`,
      date: `${competence}-${String(payrollSettings.advance_day).padStart(2, "0")}`,
    });
  }
  payrollDates.push({
    label: payrollSettings?.pay_rule === "fixed_day"
      ? `Salário da folha (dia ${payrollSettings.pay_day || 5})`
      : `Salário da folha (${payrollSettings?.pay_business_day || 5}º dia útil)`,
    date: payrollSettings?.pay_rule === "fixed_day"
      ? `${competence}-${String(payrollSettings.pay_day || 5).padStart(2, "0")}`
      : nthBusinessDay(cy, cm, payrollSettings?.pay_business_day || 5),
  });
  const proLaboreDates = partners
    .filter((p) => p.active !== false && p.works_in_operation && num(p.pro_labore_amount) > 0)
    .map((p) => ({
      label: `Pró-labore de ${p.name} — ${BRL(num(p.pro_labore_amount))}`,
      date: `${competence}-${String(p.pro_labore_pay_day || 5).padStart(2, "0")}`,
    }));

  async function saveBill() {
    if (!company || busy) return;
    if (!form.description.trim() || parseMoney(form.amount) <= 0 || !form.due_date) {
      toast({ title: "Preencha descrição, valor maior que zero e vencimento", variant: "destructive" });
      return;
    }
    setBusy("save");
    try {
      const payload = {
        company_id: company.id, category: form.category,
        description: form.description.trim(), amount: parseMoney(form.amount),
        due_date: form.due_date, recurrence: form.recurrence,
        updated_at: new Date().toISOString(),
      };
      const { error } = form.id
        ? await (supabase as any).from("company_bills").update(payload).eq("id", form.id)
        : await (supabase as any).from("company_bills").insert({ ...payload, created_by: userId });
      if (error) throw error;
      toast({ title: form.id ? "Conta atualizada" : "Conta cadastrada" });
      setForm(emptyForm()); setShowForm(false);
      await load();
    } catch {
      toast({ title: "Não foi possível salvar a conta", description: "Confira os dados e tente de novo.", variant: "destructive" });
    } finally { setBusy(null); }
  }

  async function setStatus(bill: any, status: string) {
    if (!company || busy) return;
    setBusy(bill.id);
    try {
      if (status === "reserved") {
        const { data: walletRow } = await (supabase as any).from("wallets").select("id")
          .eq("company_id", company.id).eq("owner_type", "company").is("employee_id", null).maybeSingle();
        if (!walletRow?.id) throw new Error("wallet_missing");
        const { data: reserve, error: rErr } = await (supabase as any).from("wallet_reserves").insert({
          wallet_id: walletRow.id, company_id: company.id, kind: "bill",
          amount: num(bill.amount), active: true, company_bill_id: bill.id,
          note: `${billCategoryLabel(bill.category)} — ${bill.description}`, created_by: userId,
        }).select("id").single();
        if (rErr) throw rErr;
        const { error } = await (supabase as any).from("company_bills")
          .update({ status, wallet_reserve_id: reserve.id, updated_at: new Date().toISOString() }).eq("id", bill.id);
        if (error) throw error;
      } else {
        if (bill.wallet_reserve_id) {
          await (supabase as any).from("wallet_reserves").update({ active: false }).eq("id", bill.wallet_reserve_id);
        }
        const { error } = await (supabase as any).from("company_bills").update({
          status, wallet_reserve_id: null,
          paid_at: status === "paid" ? new Date().toISOString() : null,
          updated_at: new Date().toISOString(),
        }).eq("id", bill.id);
        if (error) throw error;
        if (status === "paid" && bill.recurrence === "monthly") {
          await (supabase as any).from("company_bills").insert({
            company_id: company.id, category: bill.category, description: bill.description,
            amount: num(bill.amount), due_date: nextMonthlyDue(bill.due_date),
            recurrence: "monthly", created_by: userId,
          });
        }
      }
      toast({ title: status === "paid" ? "Conta paga" : status === "reserved" ? "Dinheiro reservado na carteira" : "Conta atualizada" });
      await Promise.all([load(), wallet.refresh()]);
    } catch {
      toast({ title: "Não foi possível atualizar a conta", description: "Tente de novo em instantes.", variant: "destructive" });
    } finally { setBusy(null); }
  }

  return (
    <BusinessLayout companySlug={slug || ""} companyName={company?.name || wallet.company?.name || ""} companyId={company?.id || wallet.company?.id} userRole={wallet.isOwner ? "owner" : "admin"} currentUser={wallet.currentUser}>
      <div className="mx-auto w-full max-w-5xl space-y-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="flex items-center gap-2 text-2xl font-bold"><Receipt className="h-6 w-6" /> Contas da empresa</h1>
          <Button onClick={() => { setForm(emptyForm()); setShowForm(!showForm); }}>
            <Plus className="mr-1 h-4 w-4" /> Nova conta
          </Button>
        </div>
        <p className="text-sm text-muted-foreground">
          Cada gasto tem seu vencimento: aluguel, luz, água, produtos, impostos. Pendente vira
          reservada (separa o dinheiro na carteira) e depois paga. O lucro do mês só aparece
          depois de contas, folha, pró-labore e taxas — faturamento não é lucro.
        </p>

        {alert && (
          <Card className="border-destructive">
            <CardContent className="flex gap-2 pt-4 text-sm text-destructive">
              <AlertTriangle className="h-5 w-5 shrink-0" /> {alert}
            </CardContent>
          </Card>
        )}

        {showForm && (
          <Card><CardContent className="grid gap-3 pt-4 sm:grid-cols-2">
            <div><Label>Categoria</Label>
              <Select value={form.category} onValueChange={(v) => setForm({ ...form, category: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{BILL_CATEGORIES.map((c) => <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>)}</SelectContent>
              </Select></div>
            <div><Label>Descrição</Label>
              <Input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="Ex.: Aluguel da loja" /></div>
            <div><Label>Valor (R$)</Label>
              <Input inputMode="decimal" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} placeholder="Ex.: 2.500,00" /></div>
            <div><Label>Vencimento</Label>
              <Input type="date" value={form.due_date} onChange={(e) => setForm({ ...form, due_date: e.target.value })} /></div>
            <div><Label>Repete?</Label>
              <Select value={form.recurrence} onValueChange={(v) => setForm({ ...form, recurrence: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="monthly">Todo mês (gera a próxima ao pagar)</SelectItem>
                  <SelectItem value="none">Só desta vez</SelectItem>
                </SelectContent>
              </Select></div>
            <div className="flex items-end gap-2">
              <Button disabled={busy === "save"} onClick={saveBill}>
                {busy === "save" && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                {form.id ? "Salvar alterações" : "Cadastrar conta"}
              </Button>
              <Button variant="outline" onClick={() => setShowForm(false)}>Cancelar</Button>
            </div>
          </CardContent></Card>
        )}

        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
            <CardTitle>Resumo do mês</CardTitle>
            <Input type="month" className="w-44" value={competence} onChange={(e) => setCompetence(e.target.value)} />
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="grid gap-2 sm:grid-cols-3">
              <div>Pendentes: <strong>{BRL(billsTotal(monthBills, ["pending"]))}</strong></div>
              <div>Reservadas: <strong>{BRL(billsTotal(monthBills, ["reserved"]))}</strong></div>
              <div>Pagas: <strong>{BRL(billsTotal(monthBills, ["paid"]))}</strong></div>
            </div>
            <div className="border-t pt-2">
              Recebimentos do mês {BRL(wallet.gross)} − contas {BRL(profit.billsTotal)}
              {" "}(impostos {BRL(profit.taxesTotal)}) − folha reservada {BRL(salaryReserve)}
              {" "}− pró-labore {BRL(proLaboreTotal)} − taxas {BRL(wallet.fees.zailomPeriod)}
              {" "}= <strong>lucro apurado {BRL(profit.profit)}</strong>, dividido pelas cotas em Sócios.
            </div>
            {missing.length > 0 && (
              <p className="flex gap-2 text-amber-600">
                <AlertTriangle className="h-5 w-5 shrink-0" />
                Sem conta lançada neste mês em: {missing.join(", ")}. Confira antes de fechar o mês —
                gasto faltando infla o lucro.
              </p>
            )}
            <div className="border-t pt-2">
              <p className="font-medium">Vencimentos da folha e do pró-labore neste mês</p>
              {[...payrollDates, ...proLaboreDates].sort((a, b) => a.date.localeCompare(b.date)).map((d) => (
                <p key={d.label + d.date}>{dateLabel(d.date)} — {d.label}</p>
              ))}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle>Contas</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            {loading && <Loader2 className="h-5 w-5 animate-spin" />}
            {!loading && bills.length === 0 && (
              <p className="text-sm text-muted-foreground">Nenhuma conta cadastrada. Comece pelo aluguel, luz e impostos.</p>
            )}
            {bills.filter((b) => b.status !== "cancelled").map((b) => (
              <div key={b.id} className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
                <div>
                  <p className="font-medium">{b.description} <Badge variant="outline">{billCategoryLabel(b.category)}</Badge>
                    {b.recurrence === "monthly" && <Badge variant="secondary">mensal</Badge>}</p>
                  <p className="text-sm text-muted-foreground">
                    {BRL(num(b.amount))} · vence {dateLabel(b.due_date)} · {BILL_STATUS_LABEL[b.status as keyof typeof BILL_STATUS_LABEL] || b.status}
                    {b.status !== "paid" && String(b.due_date) < todayStr() && <span className="text-destructive"> · vencida</span>}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {b.status === "pending" && <>
                    <Button size="sm" variant="outline" disabled={busy === b.id} onClick={() => setStatus(b, "reserved")}>Reservar na carteira</Button>
                    <Button size="sm" disabled={busy === b.id} onClick={() => setStatus(b, "paid")}>Marcar paga</Button>
                  </>}
                  {b.status === "reserved" && <Button size="sm" disabled={busy === b.id} onClick={() => setStatus(b, "paid")}>Pagar (sai da carteira)</Button>}
                  {b.status !== "paid" && <>
                    <Button size="sm" variant="ghost" onClick={() => {
                      setForm({ id: b.id, category: b.category, description: b.description, amount: String(num(b.amount)).replace(".", ","), due_date: String(b.due_date).slice(0, 10), recurrence: b.recurrence });
                      setShowForm(true);
                    }}><Pencil className="h-4 w-4" /></Button>
                    <Button size="sm" variant="ghost" disabled={busy === b.id} onClick={() => setStatus(b, "cancelled")}>Cancelar</Button>
                  </>}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>
    </BusinessLayout>
  );
}
