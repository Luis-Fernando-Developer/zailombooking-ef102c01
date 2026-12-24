import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { format, startOfMonth } from "date-fns";
import { AlertTriangle, Handshake, Info, Loader2, Pencil, Plus, RotateCcw, Wallet, XCircle } from "lucide-react";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { useWalletData } from "@/hooks/useWalletData";
import {
  buildClosingItems, closingTotal, duplicateClosingError, paymentGateError,
  proLaboreOf, quotaSum, quotaValidationError, splitProfit,
} from "@/lib/partnerDistribution";
import { PARTNER_KIND_HELP, PARTNER_KIND_LABEL, type PartnerKind } from "@/lib/peopleRoles";
import { billsInMonth, billsTotal, missingBillCategories } from "@/lib/companyBills";

// Sócios — rota /:slug/admin/socios
// Dono não é funcionário fixo: quem trabalha na operação recebe
// pró-labore; o lucro apurado do mês é dividido pelas cotas. Fora da
// folha, da comissão e do repasse de autônomo. Pagamento sai da
// carteira da empresa via PIX, respeitando o disponível não reservado.

const BRL = (v: number) => (Number(v) || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const num = (v: any) => Number(v || 0);
const parseMoney = (v: string) => {
  const n = Number(String(v || "").replace(/\./g, "").replace(",", "."));
  return Number.isFinite(n) ? n : 0;
};
const monthLabel = (competence: string) => {
  const [y, m] = String(competence || "").slice(0, 7).split("-").map(Number);
  if (!y || !m) return competence;
  return new Date(y, m - 1, 1).toLocaleDateString("pt-BR", { month: "long", year: "numeric" });
};
const friendlyError = (e: any, fallback: string) => {
  const msg = String(e?.message || "");
  // Erro original sempre no console: a tradução abaixo já mascarou a
  // causa real uma vez (24/12/2026, aplicação divergente da 2327 —
  // qualquer mensagem com "permission" virava "sem finance.manage").
  console.error("[Sócios] erro original:", e?.code, msg, e);
  if (/partner_profit_closings|idx_partner_closings_active/i.test(msg) && /duplicate|unique/i.test(msg)) {
    return "Já existe um fechamento ativo para este mês. Cancele o atual antes de fazer outro.";
  }
  if (/company_partners|partner_closing/i.test(msg) && /does not exist|schema cache|Could not find/i.test(msg)) {
    return "A área de sócios ainda não foi liberada no banco de dados. Aplique a atualização e tente de novo.";
  }
  // 42501 tambem e grant negado (tabela/funcao sem privilegio para
  // authenticated), que NAO e falta de permissao do usuario: em
  // 24/12/2026 isso mascarou objeto divergente no banco vivo como
  // "sem finance.manage" para o proprio proprietario.
  if (/permission denied for (table|function|sequence|schema)/i.test(msg)) {
    return "O banco de dados não liberou o acesso à área de sócios (privilégio ausente no servidor). Não é a sua permissão: avise o suporte para reaplicar a atualização de sócios.";
  }
  if (/zailom pay recipient link is server-managed/i.test(msg)) {
    return "O vínculo do sócio com a carteira é feito pelo sistema, não neste formulário. Recarregue a página e tente salvar de novo; se persistir, avise o suporte para reaplicar a atualização 2331.";
  }
  if (/row-level security/i.test(msg)) {
    return "Você não tem permissão para mexer nos sócios desta empresa (finance.manage).";
  }
  if (e?.code === "42501") {
    return `O banco recusou salvar o sócio (código 42501). Detalhe: ${msg || "sem detalhe"}`;
  }
  return fallback;
};

interface PartnerForm {
  id: string | null;
  partner_kind: PartnerKind;
  available_for_service: boolean;
  name: string;
  document: string;
  email: string;
  pix_key: string;
  pix_key_type: string;
  quota_pct: string;
  works_in_operation: boolean;
  pro_labore_amount: string;
  pro_labore_pay_day: string;
  employee_id: string;
  active: boolean;
}

const emptyForm: PartnerForm = {
  id: null, partner_kind: "partner", available_for_service: false,
  name: "", document: "", email: "", pix_key: "", pix_key_type: "cpf",
  quota_pct: "", works_in_operation: true, pro_labore_amount: "", pro_labore_pay_day: "5", employee_id: "", active: true,
};

export default function BusinessPartners() {
  const { slug } = useParams<{ slug: string }>();
  const { toast } = useToast();
  const range = useMemo(() => ({
    from: format(startOfMonth(new Date()), "yyyy-MM-dd"),
    to: new Date().toISOString().slice(0, 10),
  }), []);
  const wallet = useWalletData(slug || "", "company", range);

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [company, setCompany] = useState<any>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [partners, setPartners] = useState<any[]>([]);
  const [employees, setEmployees] = useState<any[]>([]);
  const [closings, setClosings] = useState<any[]>([]);
  const [items, setItems] = useState<any[]>([]);
  const [events, setEvents] = useState<any[]>([]);
  const [bills, setBills] = useState<any[]>([]);
  const [form, setForm] = useState<PartnerForm>(emptyForm);
  const [showForm, setShowForm] = useState(false);
  const [competence, setCompetence] = useState(() => new Date().toISOString().slice(0, 7));
  const [informedProfit, setInformedProfit] = useState("");
  const [notes, setNotes] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [{ data: auth }, { data: c, error: ce }] = await Promise.all([
        supabase.auth.getUser(),
        supabase.from("companies").select("id,name,slug,owner_email").eq("slug", slug).single(),
      ]);
      if (ce || !c) throw ce || new Error("Empresa não encontrada.");
      setUserId(auth.user?.id ?? null);
      setCompany(c);
      const [partnersRes, employeesRes, closingsRes, itemsRes, eventsRes, billsRes] = await Promise.all([
        (supabase as any).from("company_partners").select("*").eq("company_id", c.id).order("created_at"),
        supabase.from("employees").select("id,name,employee_type").eq("company_id", c.id).order("name"),
        (supabase as any).from("partner_profit_closings").select("*").eq("company_id", c.id).order("competence", { ascending: false }),
        (supabase as any).from("partner_closing_items").select("*").eq("company_id", c.id).order("created_at"),
        (supabase as any).from("partner_closing_events").select("*").eq("company_id", c.id).order("created_at", { ascending: false }).limit(50),
        (supabase as any).from("company_bills").select("category,amount,due_date,status").eq("company_id", c.id),
      ]);
      if (partnersRes.error) throw partnersRes.error;
      setPartners(partnersRes.data || []);
      setEmployees(employeesRes.data || []);
      setClosings(closingsRes.data || []);
      setItems(itemsRes.data || []);
      setEvents(eventsRes.data || []);
      setBills(billsRes.data || []);
    } catch (e: any) {
      toast({ title: "Não foi possível carregar os sócios", description: friendlyError(e, "Tente de novo em instantes."), variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }, [slug, toast]);

  useEffect(() => { load(); }, [load]);

  const canManage = wallet.canManage;
  const actives = partners.filter((p) => p.active !== false);
  const sum = quotaSum(partners);
  const quotaError = quotaValidationError(partners);
  const profit = parseMoney(informedProfit);
  const draftItems = useMemo(() => buildClosingItems(profit, partners), [profit, partners]);
  const draftTotal = closingTotal(draftItems);
  const shares = useMemo(
    () => new Map(splitProfit(profit, partners).map((s) => [s.partner_id, s.amount])),
    [profit, partners],
  );

  // Sugestão inicial a partir da carteira do mês: recebimentos menos
  // reservas, repasses a realizar e taxas conhecidos. É só ponto de
  // partida — despesas fora do sistema quem sabe é o responsável, e
  // faturamento nunca é dividido como se fosse lucro.
  const monthBills = billsInMonth(bills, competence);
  const billsNotReserved = billsTotal(monthBills, ["pending", "paid"]);
  const missingBills = missingBillCategories(bills, competence);
  const suggestedProfit = Math.round(
    (wallet.gross - billsNotReserved - wallet.balances.reserved
      - wallet.payoutsToSend.filter((p) => p.status === "pending" || p.status === "failed").reduce((s, p) => s + p.amount, 0)
      - wallet.fees.zailomPeriod) * 100,
  ) / 100;

  async function savePartner() {
    if (!company || busy) return;
    if (!form.name.trim()) {
      toast({ title: "Informe o nome do sócio", variant: "destructive" });
      return;
    }
    const quota = parseMoney(form.quota_pct);
    if (quota <= 0 || quota > 100) {
      toast({ title: "Cota inválida", description: "A cota precisa ser maior que 0% e no máximo 100%.", variant: "destructive" });
      return;
    }
    setBusy("partner");
    try {
      const isInvestor = form.partner_kind === "investor";
      const payload: any = {
        company_id: company.id,
        partner_kind: form.partner_kind,
        available_for_service: isInvestor ? false : form.available_for_service,
        name: form.name.trim(),
        document: form.document.trim() || null,
        email: form.email.trim() || null,
        pix_key: form.pix_key.trim() || null,
        pix_key_type: form.pix_key.trim() ? form.pix_key_type : null,
        quota_pct: quota,
        works_in_operation: isInvestor ? false : form.works_in_operation,
        pro_labore_amount: !isInvestor && form.works_in_operation ? Math.max(0, parseMoney(form.pro_labore_amount)) : 0,
        pro_labore_pay_day: Math.min(28, Math.max(1, Number(form.pro_labore_pay_day) || 5)),
        employee_id: form.employee_id || null,
        active: form.active,
        updated_at: new Date().toISOString(),
      };
      const res = form.id
        ? await (supabase as any).from("company_partners").update(payload).eq("id", form.id).eq("company_id", company.id)
        : await (supabase as any).from("company_partners").insert({ ...payload, created_by: userId });
      if (res.error) throw res.error;
      // "Disponível para serviço" do sócio e "realiza atendimento" do
      // colaborador são a mesma coisa: grava nos dois para o dono que
      // atende aparecer no agendamento (a migration 2333 mantém a
      // sincronia no banco para qualquer caminho de escrita).
      if (payload.employee_id) {
        await (supabase as any).from("employees")
          .update({ performs_client_service: payload.available_for_service && payload.active })
          .eq("id", payload.employee_id).eq("company_id", company.id);
      }
      toast({ title: form.id ? "Sócio atualizado" : "Sócio cadastrado" });
      setForm(emptyForm);
      setShowForm(false);
      await load();
    } catch (e: any) {
      toast({ title: "Não foi possível salvar o sócio", description: friendlyError(e, "Confira os dados e tente de novo."), variant: "destructive" });
    } finally {
      setBusy(null);
    }
  }

  function editPartner(p: any) {
    setForm({
      id: p.id,
      partner_kind: (p.partner_kind as PartnerKind) || "partner",
      available_for_service: Boolean(p.available_for_service),
      name: p.name || "", document: p.document || "", email: p.email || "",
      pix_key: p.pix_key || "", pix_key_type: p.pix_key_type || "cpf",
      quota_pct: String(p.quota_pct ?? "").replace(".", ","),
      works_in_operation: Boolean(p.works_in_operation),
      pro_labore_amount: p.pro_labore_amount ? String(p.pro_labore_amount).replace(".", ",") : "",
      pro_labore_pay_day: String(p.pro_labore_pay_day || 5),
      employee_id: p.employee_id || "", active: p.active !== false,
    });
    setShowForm(true);
  }

  async function audit(closingId: string, action: string, details: any = {}) {
    await (supabase as any).from("partner_closing_events").insert({
      closing_id: closingId, company_id: company.id, action, actor_id: userId, details,
    });
  }

  async function closeMonth() {
    if (!company || busy) return;
    if (quotaError) {
      toast({ title: "Não dá para fechar ainda", description: quotaError, variant: "destructive" });
      return;
    }
    const dup = duplicateClosingError(closings, competence);
    if (dup) {
      toast({ title: "Fechamento duplicado", description: dup, variant: "destructive" });
      return;
    }
    if (draftItems.length === 0) {
      toast({ title: "Nada para fechar", description: "Informe o lucro apurado ou cadastre pró-labore de quem trabalha na operação.", variant: "destructive" });
      return;
    }
    setBusy("closing");
    try {
      const { data: closing, error } = await (supabase as any)
        .from("partner_profit_closings")
        .insert({
          company_id: company.id,
          competence: `${competence}-01`,
          status: "confirmed",
          informed_profit: profit,
          suggested_profit: suggestedProfit,
          notes: notes.trim() || null,
          confirmed_by: userId,
          created_by: userId,
        })
        .select("*")
        .single();
      if (error) throw error;
      const { error: itemsError } = await (supabase as any).from("partner_closing_items").insert(
        draftItems.map((i) => ({
          closing_id: closing.id, company_id: company.id, partner_id: i.partner_id,
          kind: i.kind, quota_pct: i.quota_pct, amount: i.amount,
        })),
      );
      if (itemsError) {
        await (supabase as any).from("partner_profit_closings").delete().eq("id", closing.id);
        throw itemsError;
      }
      await audit(closing.id, "confirmed", { competence, informed_profit: profit, total: draftTotal });
      toast({ title: `Fechamento de ${monthLabel(competence)} confirmado`, description: `Total a pagar aos sócios: ${BRL(draftTotal)}. Ele já saiu do disponível livre da carteira.` });
      setInformedProfit("");
      setNotes("");
      await Promise.all([load(), wallet.refresh()]);
    } catch (e: any) {
      toast({ title: "Não foi possível fechar o mês", description: friendlyError(e, "Tente de novo em instantes."), variant: "destructive" });
    } finally {
      setBusy(null);
    }
  }

  async function payItem(item: any) {
    if (!company || busy) return;
    const partner = partners.find((p) => p.id === item.partner_id);
    if (!partner?.pix_key) {
      toast({ title: "Sócio sem chave PIX", description: `Cadastre a chave PIX de ${partner?.name || "o sócio"} antes de registrar o pagamento.`, variant: "destructive" });
      return;
    }
    // O item pendente já está descontado do disponível (obrigação);
    // o dinheiro dele está separado na carteira.
    const gate = paymentGateError(num(item.amount), wallet.withdrawable, num(item.amount));
    if (gate) {
      toast({ title: "Sem saldo para pagar", description: gate, variant: "destructive" });
      return;
    }
    setBusy(`pay-${item.id}`);
    try {
      await (supabase as any).rpc("refresh_wallet_ledger", { p_company_id: company.id });
      const { data: walletRow } = await (supabase as any)
        .from("wallets").select("id")
        .eq("company_id", company.id).eq("owner_type", "company").is("employee_id", null)
        .maybeSingle();
      if (!walletRow?.id) throw new Error("wallet_missing");
      const { data: reserve, error: reserveError } = await (supabase as any)
        .from("wallet_reserves")
        .insert({
          wallet_id: walletRow.id, company_id: company.id, kind: "partner",
          amount: num(item.amount), active: true, partner_closing_item_id: item.id,
          note: `${item.kind === "pro_labore" ? "Pró-labore" : "Distribuição de lucro"} — ${partner.name}`,
          created_by: userId,
        })
        .select("id")
        .single();
      if (reserveError) throw reserveError;
      const { error: updateError } = await (supabase as any)
        .from("partner_closing_items")
        .update({ payment_status: "paid", paid_at: new Date().toISOString(), paid_by: userId, updated_at: new Date().toISOString() })
        .eq("id", item.id).eq("payment_status", "pending");
      if (updateError) {
        await (supabase as any).from("wallet_reserves").update({ active: false }).eq("id", reserve.id);
        throw updateError;
      }
      await audit(item.closing_id, "item_paid", { item_id: item.id, partner: partner.name, kind: item.kind, amount: num(item.amount) });
      toast({ title: "Pagamento registrado", description: `${BRL(num(item.amount))} para ${partner.name} via PIX, saindo da carteira da empresa.` });
      await Promise.all([load(), wallet.refresh()]);
    } catch (e: any) {
      toast({ title: "Não foi possível registrar o pagamento", description: friendlyError(e, "Tente de novo em instantes."), variant: "destructive" });
    } finally {
      setBusy(null);
    }
  }

  async function cancelClosing(closing: any) {
    if (!company || busy) return;
    const closingItems = items.filter((i) => i.closing_id === closing.id);
    if (closingItems.some((i) => i.payment_status === "paid")) {
      toast({ title: "Fechamento já tem pagamento", description: "Não dá para cancelar um fechamento com item pago, para não pagar em duplicidade depois.", variant: "destructive" });
      return;
    }
    const reason = window.prompt(`Cancelar o fechamento de ${monthLabel(closing.competence)}? Informe o motivo:`);
    if (reason === null) return;
    setBusy(`cancel-${closing.id}`);
    try {
      const { error } = await (supabase as any).from("partner_profit_closings")
        .update({ status: "cancelled", cancelled_by: userId, cancelled_at: new Date().toISOString(), cancel_reason: reason.trim() || null, updated_at: new Date().toISOString() })
        .eq("id", closing.id).eq("status", "confirmed");
      if (error) throw error;
      await (supabase as any).from("partner_closing_items")
        .update({ payment_status: "cancelled", updated_at: new Date().toISOString() })
        .eq("closing_id", closing.id).eq("payment_status", "pending");
      await audit(closing.id, "cancelled", { reason: reason.trim() || null });
      toast({ title: "Fechamento cancelado", description: "Os valores voltaram para o disponível livre da carteira." });
      await Promise.all([load(), wallet.refresh()]);
    } catch (e: any) {
      toast({ title: "Não foi possível cancelar", description: friendlyError(e, "Tente de novo em instantes."), variant: "destructive" });
    } finally {
      setBusy(null);
    }
  }

  async function reopenClosing(closing: any) {
    if (!company || busy) return;
    const dup = duplicateClosingError(closings, String(closing.competence).slice(0, 7));
    if (dup) {
      toast({ title: "Não dá para reabrir", description: dup, variant: "destructive" });
      return;
    }
    setBusy(`reopen-${closing.id}`);
    try {
      const { error } = await (supabase as any).from("partner_profit_closings")
        .update({ status: "confirmed", cancelled_by: null, cancelled_at: null, cancel_reason: null, updated_at: new Date().toISOString() })
        .eq("id", closing.id).eq("status", "cancelled");
      if (error) throw error;
      await (supabase as any).from("partner_closing_items")
        .update({ payment_status: "pending", updated_at: new Date().toISOString() })
        .eq("closing_id", closing.id).eq("payment_status", "cancelled");
      await audit(closing.id, "reopened", {});
      toast({ title: "Fechamento reaberto", description: "Os itens voltaram a ficar pendentes de pagamento." });
      await Promise.all([load(), wallet.refresh()]);
    } catch (e: any) {
      toast({ title: "Não foi possível reabrir", description: friendlyError(e, "Tente de novo em instantes."), variant: "destructive" });
    } finally {
      setBusy(null);
    }
  }

  const partnerName = (id: string) => partners.find((p) => p.id === id)?.name || "Sócio";

  return (
    <BusinessLayout
      companySlug={slug || ""}
      companyName={company?.name || wallet.company?.name || ""}
      companyId={company?.id || wallet.company?.id}
      userRole={wallet.isOwner ? "owner" : "admin"}
      currentUser={wallet.currentUser}
    >
      <div className="mx-auto w-full max-w-5xl space-y-4 p-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold"><Handshake className="h-6 w-6" /> Sócios</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Cadastrar a empresa não transforma quem cadastrou em funcionário: as pessoas entram depois,
            cada uma no seu papel — dono, sócio, investidor, autônomo ou fixo — e podem acumular papéis.
            Quem trabalha na operação recebe <strong>pró-labore</strong> pelo trabalho;
            o <strong>lucro apurado</strong> do mês é dividido pelas cotas. Nada disso entra na folha, na comissão
            ou no repasse de autônomo. O pagamento sai da carteira da empresa via PIX.
          </p>
          <div className="mt-3 rounded-md border bg-muted/40 p-3 text-sm">
            <p className="font-medium">Não existe “porcentagem de pró-labore”.</p>
            <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground">
              <li><strong className="text-foreground">Pró-labore</strong> é um <strong className="text-foreground">valor fixo mensal em R$</strong>, definido aqui em Sócios ao editar a pessoa, para quem trabalha na operação. Não é salário de folha.</li>
              <li><strong className="text-foreground">Cota (%)</strong>, também aqui em Sócios, é a porcentagem do <strong className="text-foreground">lucro apurado</strong> que cabe a cada dono/sócio/investidor.</li>
              <li><strong className="text-foreground">Percentual do serviço</strong> é outra conta: vale quando a pessoa atende como autônomo e fica em <strong className="text-foreground">Configurações → Pagamentos → Percentual do autônomo (%)</strong>.</li>
            </ul>
          </div>
          <p className="mt-2 flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
            <Info className="mt-0.5 h-4 w-4 shrink-0" />
            Pró-labore e distribuição de lucro têm tratamento fiscal diferente. O sistema só registra e divide;
            quem confirma imposto e encargos é o contador da empresa.
          </p>
        </div>

        {!wallet.loading && !wallet.allowed && (
          <Card><CardContent className="p-4 text-sm">{wallet.allowedReason || "Você não tem permissão para ver os sócios desta empresa."}</CardContent></Card>
        )}

        {(loading || wallet.loading) && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Carregando…</p>
        )}

        {wallet.allowed && (
          <>
            <Card>
              <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
                <CardTitle className="text-lg">Sócios e cotas</CardTitle>
                {canManage && (
                  <Button size="sm" onClick={() => { setForm(emptyForm); setShowForm((v) => !v); }}>
                    <Plus className="mr-1 h-4 w-4" /> Novo sócio
                  </Button>
                )}
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="text-sm text-muted-foreground">
                  Cotas dos sócios ativos: <strong>{sum.toLocaleString("pt-BR", { maximumFractionDigits: 4 })}%</strong>
                  {quotaError ? <span className="text-destructive"> — {quotaError}</span> : " — fechando em 100%."}
                </p>
                {partners.length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    Nenhum sócio cadastrado. Comece pelo dono: se ele trabalha na operação, ligue o pró-labore;
                    se é só investidor, deixe desligado e ele recebe só a parte do lucro.
                  </p>
                )}
                <div className="space-y-2">
                  {partners.map((p) => (
                    <div key={p.id} className="flex flex-wrap items-center gap-2 rounded-md border p-3">
                      <div className="min-w-0 flex-1">
                        <p className="font-medium">{p.name} <Badge variant="outline">{PARTNER_KIND_LABEL[(p.partner_kind as PartnerKind) || "partner"]}</Badge> {p.available_for_service && <Badge variant="secondary">atende clientes</Badge>} {p.active === false && <Badge variant="secondary">inativo</Badge>}</p>
                        <p className="text-sm text-muted-foreground">
                          Cota {num(p.quota_pct).toLocaleString("pt-BR", { maximumFractionDigits: 4 })}%
                          {p.partner_kind === "investor"
                            ? " · só lucro e carteira, sem escala/atendimento"
                            : p.works_in_operation
                              ? ` · trabalha na operação · pró-labore ${BRL(proLaboreOf(p))}/mês`
                              : " · sem pró-labore"}
                          {p.pix_key ? " · chave PIX cadastrada" : " · sem chave PIX"}
                        </p>
                      </div>
                      {canManage && (
                        <Button size="sm" variant="outline" onClick={() => editPartner(p)}>
                          <Pencil className="mr-1 h-4 w-4" /> Editar
                        </Button>
                      )}
                    </div>
                  ))}
                </div>

                {showForm && canManage && (
                  <div className="grid gap-3 rounded-md border p-3 sm:grid-cols-2">
                    <div className="space-y-1 sm:col-span-2">
                      <Label>Quem é esta pessoa na empresa?</Label>
                      <Select value={form.partner_kind} onValueChange={(v) => setForm({ ...form, partner_kind: v as PartnerKind })}>
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="owner">Dono</SelectItem>
                          <SelectItem value="partner">Sócio</SelectItem>
                          <SelectItem value="investor">Investidor (não trabalha na empresa)</SelectItem>
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">{PARTNER_KIND_HELP[form.partner_kind]}</p>
                    </div>
                    <div className="space-y-1">
                      <Label>Nome do sócio</Label>
                      <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Nome completo" />
                    </div>
                    <div className="space-y-1">
                      <Label>CPF ou CNPJ (opcional)</Label>
                      <Input value={form.document} onChange={(e) => setForm({ ...form, document: e.target.value })} />
                    </div>
                    <div className="space-y-1">
                      <Label>E-mail de login (painel e carteira dele)</Label>
                      <Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="email@exemplo.com" />
                    </div>
                    <div className="space-y-1">
                      <Label>Cota do lucro (%)</Label>
                      <Input inputMode="decimal" value={form.quota_pct} onChange={(e) => setForm({ ...form, quota_pct: e.target.value })} placeholder="Ex.: 60" />
                      <p className="text-xs text-muted-foreground">Porcentagem do lucro apurado. Não é pró-labore nem percentual do serviço.</p>
                    </div>
                    <div className="space-y-1">
                      <Label>Chave PIX para pagamento</Label>
                      <div className="flex gap-2">
                        <Select value={form.pix_key_type} onValueChange={(v) => setForm({ ...form, pix_key_type: v })}>
                          <SelectTrigger className="w-32"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="cpf">CPF</SelectItem>
                            <SelectItem value="cnpj">CNPJ</SelectItem>
                            <SelectItem value="email">E-mail</SelectItem>
                            <SelectItem value="phone">Telefone</SelectItem>
                            <SelectItem value="random">Aleatória</SelectItem>
                          </SelectContent>
                        </Select>
                        <Input value={form.pix_key} onChange={(e) => setForm({ ...form, pix_key: e.target.value })} placeholder="Chave do sócio" />
                      </div>
                    </div>
                    {form.partner_kind !== "investor" && (
                    <div className="flex items-center justify-between gap-2 rounded-md border p-3">
                      <div>
                        <p className="text-sm font-medium">Disponível para realizar serviço</p>
                        <p className="text-xs text-muted-foreground">Atende clientes como profissional agendável, sem virar funcionário fixo nem ganhar salário de folha. Vincule o cadastro de autônomo dele abaixo para agenda/recebimento; o percentual do serviço fica em Configurações → Pagamentos.</p>
                      </div>
                      <Switch checked={form.available_for_service} onCheckedChange={(v) => setForm({ ...form, available_for_service: v })} />
                    </div>
                    )}
                    {form.partner_kind !== "investor" && (
                    <div className="flex items-center justify-between gap-2 rounded-md border p-3">
                      <div>
                        <p className="text-sm font-medium">Trabalha na operação</p>
                        <p className="text-xs text-muted-foreground">Ligado: pode receber pró-labore pelo trabalho na operação. Desligado: sem pró-labore, só lucro pela cota.</p>
                      </div>
                      <Switch checked={form.works_in_operation} onCheckedChange={(v) => setForm({ ...form, works_in_operation: v })} />
                    </div>
                    )}
                    <div className="space-y-1">
                      <Label>Pró-labore — valor fixo mensal (R$)</Label>
                      <Input inputMode="decimal" disabled={form.partner_kind === "investor" || !form.works_in_operation} value={form.pro_labore_amount}
                        onChange={(e) => setForm({ ...form, pro_labore_amount: e.target.value })} placeholder="Ex.: 3.000,00" />
                      <p className="text-xs text-muted-foreground">
                        {form.partner_kind === "investor"
                          ? "Investidor não recebe pró-labore: só lucro pela cota."
                          : form.works_in_operation
                            ? "Valor fixo por mês, fora da folha. Não coloque porcentagem aqui; 0,00 = sem pró-labore."
                            : "Ligue “Trabalha na operação” para definir o valor fixo mensal. Sem isso, só lucro pela cota."}
                      </p>
                    </div>
                    <div className="space-y-1">
                      <Label>Dia de pagamento do pró-labore (1 a 28)</Label>
                      <Input inputMode="numeric" disabled={form.partner_kind === "investor" || !form.works_in_operation} value={form.pro_labore_pay_day}
                        onChange={(e) => setForm({ ...form, pro_labore_pay_day: e.target.value })} placeholder="Ex.: 5" />
                      <p className="text-xs text-muted-foreground">Data própria de cada sócio, separada da folha. Aparece nos vencimentos em Contas da empresa.</p>
                    </div>
                    <div className="space-y-1">
                      <Label>Vincular a colaborador já cadastrado (opcional)</Label>
                      <Select value={form.employee_id || "none"} onValueChange={(v) => setForm({ ...form, employee_id: v === "none" ? "" : v })}>
                        <SelectTrigger><SelectValue placeholder="Sem vínculo" /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">Sem vínculo</SelectItem>
                          {employees.map((e) => (
                            <SelectItem key={e.id} value={e.id}>{e.name}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">O vínculo só identifica a mesma pessoa nos papéis dela. Não cria salário, não entra na folha e não muda o cadastro atual dele.</p>
                    </div>
                    <div className="flex items-center justify-between gap-2 rounded-md border p-3">
                      <p className="text-sm font-medium">Sócio ativo</p>
                      <Switch checked={form.active} onCheckedChange={(v) => setForm({ ...form, active: v })} />
                    </div>
                    <div className="flex gap-2 sm:col-span-2">
                      <Button onClick={savePartner} disabled={busy === "partner"}>
                        {busy === "partner" && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                        {form.id ? "Salvar sócio" : "Cadastrar sócio"}
                      </Button>
                      <Button variant="outline" onClick={() => { setForm(emptyForm); setShowForm(false); }}>Cancelar</Button>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader><CardTitle className="text-lg">Fechamento do mês</CardTitle></CardHeader>
              <CardContent className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1">
                    <Label>Mês do fechamento</Label>
                    <Input type="month" value={competence} onChange={(e) => setCompetence(e.target.value)} />
                  </div>
                  <div className="space-y-1">
                    <Label>Lucro apurado do mês (R$)</Label>
                    <Input inputMode="decimal" value={informedProfit} onChange={(e) => setInformedProfit(e.target.value)} placeholder="Ex.: 8.000,00" />
                  </div>
                  <div className="space-y-1">
                    <Label>Observação (opcional)</Label>
                    <Input value={notes} onChange={(e) => setNotes(e.target.value)} />
                  </div>
                </div>
                <p className="text-sm text-muted-foreground">
                  Sugestão inicial a partir da carteira deste mês: <strong>{BRL(suggestedProfit)}</strong>
                  {" "}(recebimentos menos contas do mês lançadas em Contas da empresa, reservas da folha,
                  repasses a realizar e taxas). Faturamento não é lucro.
                  {missingBills.length > 0 && (
                    <span className="text-amber-600"> Sem conta lançada neste mês em: {missingBills.join(", ")} — confira antes de fechar, gasto faltando infla o lucro.</span>
                  )}
                  {" "}
                  <Button size="sm" variant="link" className="h-auto p-0" onClick={() => setInformedProfit(String(Math.max(0, suggestedProfit)).replace(".", ","))}>
                    Usar a sugestão
                  </Button>
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[520px] text-sm">
                    <thead>
                      <tr className="border-b text-left text-muted-foreground">
                        <th className="py-2 pr-2">Sócio</th><th className="py-2 pr-2">Cota</th>
                        <th className="py-2 pr-2">Lucro</th><th className="py-2 pr-2">Pró-labore</th><th className="py-2">Total</th>
                      </tr>
                    </thead>
                    <tbody>
                      {actives.map((p) => (
                        <tr key={p.id} className="border-b last:border-0">
                          <td className="py-2 pr-2 font-medium">{p.name}</td>
                          <td className="py-2 pr-2">{num(p.quota_pct).toLocaleString("pt-BR", { maximumFractionDigits: 4 })}%</td>
                          <td className="py-2 pr-2">{BRL(shares.get(p.id) ?? 0)}</td>
                          <td className="py-2 pr-2">{BRL(proLaboreOf(p))}</td>
                          <td className="py-2 font-medium">{BRL((shares.get(p.id) ?? 0) + proLaboreOf(p))}</td>
                        </tr>
                      ))}
                      {actives.length === 0 && (
                        <tr><td colSpan={5} className="py-3 text-muted-foreground">Cadastre os sócios para simular o fechamento.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <p className="flex items-center gap-2 text-sm">
                    <Wallet className="h-4 w-4" />
                    Total do fechamento: <strong>{BRL(draftTotal)}</strong>
                    {" · "}disponível não reservado na carteira: <strong>{BRL(wallet.withdrawable)}</strong>
                  </p>
                  {draftTotal > wallet.withdrawable && draftTotal > 0 && (
                    <p className="flex items-center gap-1 text-sm text-amber-700 dark:text-amber-300">
                      <AlertTriangle className="h-4 w-4" />
                      O total passa do disponível de hoje: o fechamento fica registrado como obrigação e cada pagamento só sai quando houver saldo.
                    </p>
                  )}
                </div>
                {canManage && (
                  <Button onClick={closeMonth} disabled={busy === "closing" || Boolean(quotaError)}>
                    {busy === "closing" && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                    Fechar {monthLabel(competence)}
                  </Button>
                )}
                {quotaError && <p className="text-sm text-destructive">{quotaError}</p>}
              </CardContent>
            </Card>

            <Card>
              <CardHeader><CardTitle className="text-lg">Histórico de fechamentos</CardTitle></CardHeader>
              <CardContent className="space-y-3">
                {closings.length === 0 && <p className="text-sm text-muted-foreground">Nenhum fechamento ainda.</p>}
                {closings.map((closing) => {
                  const closingItems = items.filter((i) => i.closing_id === closing.id);
                  const total = closingTotal(closingItems.filter((i) => i.payment_status !== "cancelled"));
                  return (
                    <div key={closing.id} className="space-y-2 rounded-md border p-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="font-medium capitalize">{monthLabel(closing.competence)}</p>
                        <Badge variant={closing.status === "cancelled" ? "secondary" : "default"}>
                          {closing.status === "cancelled" ? "Cancelado" : "Confirmado"}
                        </Badge>
                        <span className="text-sm text-muted-foreground">
                          Lucro apurado {BRL(num(closing.informed_profit))} · total {BRL(total)}
                          {closing.cancel_reason ? ` · motivo do cancelamento: ${closing.cancel_reason}` : ""}
                        </span>
                        <span className="ml-auto flex gap-2">
                          {canManage && closing.status === "confirmed" && (
                            <Button size="sm" variant="outline" disabled={busy === `cancel-${closing.id}`} onClick={() => cancelClosing(closing)}>
                              <XCircle className="mr-1 h-4 w-4" /> Cancelar
                            </Button>
                          )}
                          {canManage && closing.status === "cancelled" && (
                            <Button size="sm" variant="outline" disabled={busy === `reopen-${closing.id}`} onClick={() => reopenClosing(closing)}>
                              <RotateCcw className="mr-1 h-4 w-4" /> Reabrir
                            </Button>
                          )}
                        </span>
                      </div>
                      <div className="space-y-1">
                        {closingItems.map((item) => (
                          <div key={item.id} className="flex flex-wrap items-center gap-2 text-sm">
                            <span className="min-w-0 flex-1">
                              {partnerName(item.partner_id)} — {item.kind === "pro_labore" ? "pró-labore" : `lucro (${num(item.quota_pct).toLocaleString("pt-BR", { maximumFractionDigits: 4 })}%)`}
                              {" · "}<strong>{BRL(num(item.amount))}</strong>
                            </span>
                            <Badge variant={item.payment_status === "paid" ? "default" : "secondary"}>
                              {item.payment_status === "paid" ? "Pago via PIX" : item.payment_status === "cancelled" ? "Cancelado" : "A pagar"}
                            </Badge>
                            {canManage && closing.status === "confirmed" && item.payment_status === "pending" && (
                              <Button size="sm" disabled={busy === `pay-${item.id}`} onClick={() => payItem(item)}>
                                {busy === `pay-${item.id}` && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                                Registrar pagamento PIX
                              </Button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
                {events.length > 0 && (
                  <div className="space-y-1 border-t pt-3">
                    <p className="text-sm font-medium">Registro de alterações</p>
                    {events.slice(0, 10).map((ev) => (
                      <p key={ev.id} className="text-xs text-muted-foreground">
                        {new Date(ev.created_at).toLocaleString("pt-BR")} — {
                          ev.action === "confirmed" ? "fechamento confirmado"
                          : ev.action === "cancelled" ? "fechamento cancelado"
                          : ev.action === "reopened" ? "fechamento reaberto"
                          : "pagamento registrado"
                        }{ev.details?.partner ? ` · ${ev.details.partner}` : ""}
                        {ev.details?.amount ? ` · ${BRL(num(ev.details.amount))}` : ""}
                        {ev.details?.reason ? ` · ${ev.details.reason}` : ""}
                      </p>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </BusinessLayout>
  );
}
