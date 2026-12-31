import { useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { CalendarDays, CheckCircle2, Clock3, DollarSign } from "lucide-react";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { usePermissions } from "@/hooks/use-permissions";

const money = (value: number) => value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
// Hoje no fuso da empresa, não em UTC (à noite o UTC já virou o dia).
const todaySP = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
const dayOf = (iso: string) =>
  iso ? new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date(iso)) : "";
const valueOf = (b: any) => Number(b.total_price ?? b.price ?? 0);
const nameOf = (b: any) => b.combo?.name || b.service?.name || "Sem serviço";
const STATUS_PT: Record<string, string> = {
  confirmed: "Confirmado", completed: "Concluído", pending: "Pendente",
  cancelled: "Cancelado", no_show: "Não compareceu", in_progress: "Em atendimento",
  rejected: "Recusado",
};

export default function BusinessReports() {
  const { slug } = useParams<{ slug: string }>();
  const { toast } = useToast();
  const [company, setCompany] = useState<any>(null);
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [bookings, setBookings] = useState<any[]>([]);
  const [payments, setPayments] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [from, setFrom] = useState(() => `${todaySP().slice(0, 8)}01`);
  const [to, setTo] = useState(todaySP);

  useEffect(() => { load(); }, [slug]);

  async function load() {
    setLoading(true);
    try {
      const [{ data: auth }, { data: c, error: ce }] = await Promise.all([
        supabase.auth.getUser(),
        supabase.from("companies").select("id,name,slug").eq("slug", slug).single(),
      ]);
      if (!auth.user) throw new Error("Usuário não autenticado.");
      if (ce || !c) throw ce || new Error("Empresa não encontrada.");
      setCurrentUser(auth.user); setCompany(c);
      const [bk, pay] = await Promise.all([
        supabase
          .from("bookings")
          .select("id,booking_date,created_at,booking_status,payment_status,price,total_price,client:clients(name),service:services(name),combo:service_combos(name),employee:employees(name)")
          .eq("company_id", c.id)
          .order("booking_date", { ascending: false })
          .range(0, 9999),
        supabase
          .from("booking_payments")
          .select("method,amount,status,refund_status,refund_amount,retained_amount,booking_id,paid_at,created_at")
          .eq("company_id", c.id)
          .not("booking_id", "is", null)
          .range(0, 9999),
      ]);
      if (bk.error) throw bk.error;
      setBookings(bk.data || []);
      setPayments(pay.data || []);
    } catch (error: any) {
      toast({ title: "Erro ao carregar relatório", description: error.message, variant: "destructive" });
    } finally { setLoading(false); }
  }

  const { hasPermission, loading: permissionLoading, userRole } = usePermissions(company?.id, currentUser);
  const isAdmin = userRole === "owner" || userRole === "admin";
  const allowed = isAdmin || hasPermission("reports.view_basic");

  // Mesmas bases do Dashboard: venda conta no dia em que o cliente
  // agendou, recebido no dia do pagamento e atendimento/status no dia
  // do procedimento. Antes tudo era pela data do procedimento e pelo
  // preço do serviço base, divergindo do Dashboard e da carteira.
  const stats = useMemo(() => {
    const inPeriod = (d: string) => (!from || d >= from) && (!to || d <= to);
    const sales = bookings.filter((b) => inPeriod(dayOf(b.created_at)));
    const activeSales = sales.filter((b) => ["confirmed", "in_progress", "completed"].includes(b.booking_status));
    const procedure = bookings.filter((b) => inPeriod(b.booking_date || ""));
    const revenue = activeSales.reduce((sum, b) => sum + valueOf(b), 0);
    const received = payments
      .filter((p) => p.status === "confirmed" && p.refund_status !== "refunded" && inPeriod(dayOf(p.paid_at || p.created_at)))
      .reduce((sum, p) => sum + Number(p.amount || 0) - (p.refund_status === "partially_refunded" ? Number(p.refund_amount || 0) : 0), 0);
    return {
      sales: activeSales.length,
      revenue,
      received,
      ticket: activeSales.length ? revenue / activeSales.length : 0,
      procedureTotal: procedure.length,
      confirmed: procedure.filter((b) => ["confirmed", "in_progress", "completed"].includes(b.booking_status)).length,
      pending: procedure.filter((b) => b.booking_status === "pending").length,
      cancelled: procedure.filter((b) => b.booking_status === "cancelled").length,
      noShow: procedure.filter((b) => b.booking_status === "no_show").length,
      procedure,
      activeSales,
    };
  }, [bookings, payments, from, to]);

  const byService = useMemo(() => {
    const map = new Map<string, { name: string; count: number; revenue: number }>();
    stats.activeSales.forEach((b) => {
      const name = nameOf(b);
      const row = map.get(name) || { name, count: 0, revenue: 0 };
      row.count += 1; row.revenue += valueOf(b); map.set(name, row);
    });
    return Array.from(map.values()).sort((a, b) => b.count - a.count).slice(0, 10);
  }, [stats]);

  if (loading || permissionLoading || !company) return <BusinessLayout companySlug={slug || ""} companyName="Carregando..." companyId="" userRole="loading"><div className="p-10 text-center">Carregando relatório...</div></BusinessLayout>;
  if (!allowed) return <BusinessLayout companySlug={company.slug} companyName={company.name} companyId={company.id} userRole={userRole} currentUser={currentUser}><div className="p-10 text-center">Acesso negado.</div></BusinessLayout>;

  return <BusinessLayout companySlug={company.slug} companyName={company.name} companyId={company.id} userRole={userRole} currentUser={currentUser}>
    <div className="p-4 sm:p-6 sm:px-10 space-y-6">
      <div><h1 className="text-3xl font-bold text-gradient">Relatórios</h1><p className="text-muted-foreground">Vendas contam no dia em que o cliente agendou, recebido no dia do pagamento e atendimentos no dia do procedimento — igual ao Dashboard. O saldo da carteira é acumulado desde o início, por isso não bate com um período só.</p></div>
      <Card className="border-primary/20"><CardContent className="pt-6"><div className="grid grid-cols-1 sm:grid-cols-2 gap-4"><div><Label>Data inicial</Label><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div><div><Label>Data final</Label><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div></div></CardContent></Card>
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <Card><CardContent className="pt-6"><div className="flex items-center justify-between"><span className="text-sm text-muted-foreground">Vendas no período</span><CalendarDays className="w-5 h-5 text-primary" /></div><p className="text-2xl font-bold mt-2">{stats.sales}</p><p className="text-xs text-muted-foreground mt-1">pela data em que o cliente agendou</p></CardContent></Card>
        <Card><CardContent className="pt-6"><div className="flex items-center justify-between"><span className="text-sm text-muted-foreground">Receita vendida</span><DollarSign className="w-5 h-5 text-primary" /></div><p className="text-2xl font-bold mt-2">{money(stats.revenue)}</p><p className="text-xs text-muted-foreground mt-1">vendido no período, procedimento pode ser depois</p></CardContent></Card>
        <Card><CardContent className="pt-6"><div className="flex items-center justify-between"><span className="text-sm text-muted-foreground">Recebido no período</span><CheckCircle2 className="w-5 h-5 text-primary" /></div><p className="text-2xl font-bold mt-2">{money(stats.received)}</p><p className="text-xs text-muted-foreground mt-1">pela data do pagamento, líquido de estornos</p></CardContent></Card>
        <Card><CardContent className="pt-6"><div className="flex items-center justify-between"><span className="text-sm text-muted-foreground">Atendimentos no período</span><Clock3 className="w-5 h-5 text-primary" /></div><p className="text-2xl font-bold mt-2">{stats.procedureTotal}</p><p className="text-xs text-muted-foreground mt-1">pela data do procedimento</p></CardContent></Card>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card><CardHeader><CardTitle>Resumo do período</CardTitle></CardHeader><CardContent className="space-y-3">
          <div className="flex justify-between"><span>Confirmados/concluídos (procedimento)</span><strong>{stats.confirmed}</strong></div>
          <div className="flex justify-between"><span>Pendentes (procedimento)</span><strong>{stats.pending}</strong></div>
          <div className="flex justify-between"><span>Cancelados (procedimento)</span><Badge variant="destructive">{stats.cancelled}</Badge></div>
          <div className="flex justify-between"><span>Ticket médio das vendas</span><strong>{money(stats.ticket)}</strong></div>
        </CardContent></Card>
        <Card><CardHeader><CardTitle>Serviços mais vendidos</CardTitle></CardHeader><CardContent>{byService.length === 0 ? <p className="py-8 text-center text-muted-foreground">Sem vendas no período.</p> : <div className="space-y-3">{byService.map((row) => <div key={row.name} className="flex items-center justify-between border-b pb-2 last:border-0"><div><p className="font-medium">{row.name}</p><p className="text-sm text-muted-foreground">{row.count} venda(s)</p></div><strong>{money(row.revenue)}</strong></div>)}</div>}</CardContent></Card>
      </div>
      <Card><CardHeader><CardTitle>Atendimentos do período (data do procedimento)</CardTitle></CardHeader><CardContent>{stats.procedure.length === 0 ? <div className="py-10 text-center text-muted-foreground">Nenhum atendimento marcado para o período.</div> : <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b text-left"><th className="py-3 pr-4">Data</th><th className="py-3 pr-4">Cliente</th><th className="py-3 pr-4">Serviço</th><th className="py-3 pr-4">Profissional</th><th className="py-3 pr-4">Status</th><th className="py-3 text-right">Valor</th></tr></thead><tbody>{stats.procedure.slice(0, 100).map((b) => <tr key={b.id} className="border-b last:border-0"><td className="py-3 pr-4">{b.booking_date ? new Date(`${b.booking_date}T00:00:00`).toLocaleDateString("pt-BR") : "-"}</td><td className="py-3 pr-4">{b.client?.name || "-"}</td><td className="py-3 pr-4">{nameOf(b)}</td><td className="py-3 pr-4">{b.employee?.name || "-"}</td><td className="py-3 pr-4">{STATUS_PT[b.booking_status] || b.booking_status || "-"}</td><td className="py-3 text-right">{money(valueOf(b))}</td></tr>)}</tbody></table></div>}</CardContent></Card>
      <p className="text-xs text-muted-foreground">{stats.procedure.length > 100 ? "Exibindo os 100 atendimentos mais recentes do filtro." : `${stats.procedure.length} atendimento(s) no período.`}</p>
    </div>
  </BusinessLayout>;
}
