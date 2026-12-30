import { useState, useEffect, useCallback } from "react";
import { useParams } from "react-router-dom";
import {
  Card, CardContent, CardHeader, CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Popover, PopoverContent, PopoverTrigger,
} from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import {
  CalendarIcon, Users, DollarSign, TrendingUp, Clock, CheckCircle,
  XCircle, AlertCircle, Activity, UserMinus, Repeat2, Star, Scissors,
  Wallet, CreditCard, Banknote, UserX, BarChart3, Settings2, Handshake,
  ListChecks, UsersRound, Trophy, Cake, Send,
} from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import { Link } from "react-router-dom";
import {
  startOfDay, endOfDay, startOfMonth, endOfMonth, subDays,
  subMonths, format,
} from "date-fns";
import { useDashboardData, DateRange } from "@/hooks/useDashboardData";
import { MetricGroup, PieDistribution, BarRanking, EmptyChart } from "@/components/business/dashboard/MetricGroup";

// ─── InconsistencyAlert (preserved) ───────────────────────────────────────────
function InconsistencyAlert({ companyId, companySlug }: { companyId: string; companySlug: string }) {
  const [items, setItems] = useState<any[]>([]);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    (async () => {
      const { data: flags } = await supabase
        .from("bookings_needing_action")
        .select("id, is_inconsistent")
        .eq("company_id", companyId);
      const ids = (flags || []).filter((r: any) => r.is_inconsistent).map((r: any) => r.id);
      if (ids.length === 0) { setItems([]); return; }
      const { data: rows } = await supabase
        .from("bookings")
        .select("id, booking_date, start_time, booking_status, client:clients(name), service:services(name), combo:service_combos(name), employee:employees(name)")
        .in("id", ids)
        .order("booking_date", { ascending: true });
      setItems(rows || []);
    })();
  }, [companyId]);

  const count = items.length;
  if (!count) return null;

  const fmtDate = (d: string) => {
    const [y, m, day] = d.split("-").map(Number);
    return new Date(y, m - 1, day).toLocaleDateString("pt-BR");
  };
  const fmtTime = (t: string) => {
    if (!t) return "";
    if (!t.includes("T")) return t.slice(0, 5);
    const d = new Date(t);
    if (isNaN(d.getTime())) return t.slice(11, 16);
    return new Intl.DateTimeFormat("pt-BR", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: "America/Sao_Paulo",
    }).format(d);
  };

  return (
    <Card className="border-destructive/40 bg-destructive/5">
      <CardContent className="p-4 space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-destructive mt-0.5" />
            <div>
              <p className="font-medium">
                {count} agendamento{count > 1 ? "s" : ""} fora da escala atual
              </p>
              <p className="text-sm text-muted-foreground">
                Profissional ficou indisponível. Realoque para liberar a agenda.
              </p>
            </div>
          </div>
          <button onClick={() => setOpen((v) => !v)} className="text-sm font-medium text-primary hover:underline shrink-0">
            {open ? "Ocultar" : "Ver detalhes"}
          </button>
        </div>
        {open && (
          <div className="space-y-2 pt-2 border-t border-destructive/20">
            {items.map((b) => (
              <div key={b.id} className="flex items-center justify-between gap-3 p-3 rounded-md bg-background/40 border border-primary/10">
                <div className="text-sm space-y-0.5 min-w-0">
                  <p className="font-medium truncate">{b.client?.name || "Cliente"} — {b.combo?.name || b.service?.name || "Serviço"}</p>
                  <p className="text-xs text-muted-foreground">{fmtDate(b.booking_date)} às {fmtTime(b.start_time)} · Prof.: {b.employee?.name || "—"}</p>
                </div>
                <Link to={`/${companySlug}/admin/agendamentos?bookingId=${b.id}`} className="text-sm font-medium text-primary hover:underline shrink-0">
                  Resolver →
                </Link>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}



async function campaignErrorMessage(e: any): Promise<string> {
  try {
    const body = await e?.context?.clone?.().json?.();
    if (body?.message) return String(body.message);
    if (body?.error && !/non-2xx/i.test(String(body.error))) return String(body.error);
  } catch { /* corpo não-JSON */ }
  const msg = String(e?.message ?? "");
  return msg && !/non-2xx/i.test(msg) ? msg : "O servidor recusou o envio sem detalhar o motivo. Confira a assinatura e o WhatsApp conectado e tente de novo.";
}

function BirthdayCard({ companyId }: { companyId: string }) {
  const { toast } = useToast();
  const [clients, setClients] = useState<any[]>([]);
  const [campaigns, setCampaigns] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const [campaignId, setCampaignId] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [sentCounts, setSentCounts] = useState<Record<string, number>>({});
  const month = Number(new Intl.DateTimeFormat("en-US", { month: "numeric", timeZone: "America/Sao_Paulo" }).format(new Date()));
  const monthName = new Intl.DateTimeFormat("pt-BR", { month: "long", timeZone: "America/Sao_Paulo" }).format(new Date());
  const loadSentCounts = useCallback(async (list: any[]) => {
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
    const { data: sends } = await supabase.from("marketing_campaign_whatsapp_sends")
      .select("client_id,phone").eq("company_id", companyId).eq("status", "sent")
      .eq("audience", "birthday_month").gte("created_at", monthStart);
    const counts: Record<string, number> = {};
    const byPhone = new Map(list.map((c: any) => [String(c.phone ?? "").replace(/\D/g, ""), c.id]));
    for (const row of sends || []) {
      const clientId = row.client_id || byPhone.get(String(row.phone ?? "").replace(/\D/g, ""));
      if (clientId) counts[clientId] = (counts[clientId] || 0) + 1;
    }
    setSentCounts(counts);
  }, [companyId]);
  const load = useCallback(async () => {
    // campaign_status não tem "completed": filtrar por ele invalida a
    // consulta inteira (22P02) e a lista vinha vazia mesmo com campanha
    // aprovada. Só valores reais do enum aqui.
    const [{ data: rows }, { data: camps, error: campsError }] = await Promise.all([
      supabase.from("clients").select("id,name,phone,birth_date,marketing_whatsapp_opt_in").eq("company_id", companyId).not("birth_date", "is", null),
      supabase.from("marketing_campaigns").select("id,name,status,placements,placement_config,start_at,end_at").eq("company_id", companyId).in("status", ["approved", "active", "scheduled", "ended"]),
    ]);
    if (campsError) console.error("[aniversariantes] campanhas:", campsError.message);
    const list = (rows || []).filter((c: any) => Number(String(c.birth_date).slice(5, 7)) === month)
      .sort((a: any, b: any) => String(a.birth_date).slice(8).localeCompare(String(b.birth_date).slice(8)));
    setClients(list);
    setSelected(list.filter((c: any) => c.marketing_whatsapp_opt_in && c.phone).map((c: any) => c.id));
    const now = Date.now();
    // Campanha aprovada aparece sempre que tiver mensagem de WhatsApp.
    // Fora do período ela fica visível, mas travada com o motivo — sumir
    // da lista fazia parecer que a aprovação não tinha funcionado.
    const ready = (camps || [])
      .filter((c: any) => (!(c.placements || []).length || (c.placements || []).includes("whatsapp"))
        && String(c.placement_config?.whatsapp?.message || "").trim())
      .map((c: any) => ({
        ...c,
        blockedReason: c.start_at && new Date(c.start_at).getTime() > now
          ? `começa em ${new Date(c.start_at).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}`
          : c.end_at && new Date(c.end_at).getTime() < now ? "período encerrado" : "",
      }));
    setCampaigns(ready);
    setCampaignId((current) => ready.some((c: any) => c.id === current && !c.blockedReason) ? current : (ready.find((c: any) => !c.blockedReason)?.id || ""));
    await loadSentCounts(list);
  }, [companyId, month, loadSentCounts]);
  useEffect(() => { load(); }, [load]);
  async function send() {
    if (!campaignId || !selected.length || sending) return;
    const chosen = campaigns.find((c: any) => c.id === campaignId);
    if (!window.confirm(`Enviar a campanha "${chosen?.name ?? "selecionada"}" para ${selected.length} aniversariante(s) com opt-in?`)) return;
    setSending(true);
    try {
      const { data, error } = await supabase.functions.invoke("whatsapp-integration", { body: { company_id: companyId, action: "broadcast", campaign_id: campaignId, audience: "birthday_month", client_ids: selected } });
      if (error) throw error;
      if (data?.error) throw new Error(data.message || data.error);
      if (!(data?.sent > 0)) throw new Error(data?.message || "Nenhuma mensagem foi enviada. Confira a assinatura, o WhatsApp conectado e a autorização dos clientes.");
      toast({ title: "Campanha de aniversário enviada", description: `Enviados: ${data?.sent ?? 0} • Falhas: ${data?.failed ?? 0} • Sem autorização: ${data?.skipped ?? 0}` });
      await loadSentCounts(clients);
    } catch (e: any) { toast({ title: "Não foi possível enviar", description: await campaignErrorMessage(e), variant: "destructive" }); }
    finally { setSending(false); }
  }
  return <>
    <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20">
      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle className="text-sm font-medium">Aniversariantes do mês</CardTitle><Cake className="h-4 w-4 text-muted-foreground" />
      </CardHeader>
      <CardContent>
        <div className="text-2xl font-bold text-gradient">{clients.length}</div>
        <p className="text-xs text-muted-foreground mt-1">clientes fazem aniversário em {monthName}</p>
        <Button className="mt-3 w-full" variant="outline" onClick={() => { setOpen(true); load(); }}>Listar aniversariantes</Button>
      </CardContent>
    </Card>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Aniversariantes de {monthName} ({clients.length})</DialogTitle></DialogHeader>
        <div className="space-y-4">
          {clients.length === 0 ? <p className="text-sm text-muted-foreground">Nenhum cliente com aniversário neste mês. Cadastre a data em Clientes, no formato DD/MM/AAAA.</p> : <>
          <p className="text-sm text-muted-foreground">{clients.filter((c: any) => c.marketing_whatsapp_opt_in && c.phone).length} de {clients.length} aniversariante(s) autorizado(s) para campanhas no WhatsApp. Quem não autorizou fica travado aqui — a autorização é marcada em Clientes, ao editar o cliente.</p>
          <div className="space-y-2">{clients.map((c: any) => {
            const eligible = Boolean(c.marketing_whatsapp_opt_in && c.phone);
            const reason = eligible ? "Autorizado para campanhas no WhatsApp" : !c.phone ? "Sem telefone/WhatsApp cadastrado — cadastre em Clientes > Editar para liberar" : "Sem autorização para campanhas no WhatsApp — marque a autorização em Clientes > Editar para liberar";
            return <label key={c.id} className={`flex items-center gap-3 rounded-lg border p-3 ${eligible ? "cursor-pointer" : "cursor-not-allowed opacity-70"}`}>
              <input type="checkbox" className="h-5 w-5 shrink-0 accent-emerald-600" disabled={!eligible} checked={selected.includes(c.id)} onChange={(e) => setSelected(e.target.checked ? [...selected, c.id] : selected.filter((id) => id !== c.id))} />
              <span className="min-w-0 flex-1"><span className="block font-medium truncate">{c.name}</span><span className="block text-xs text-muted-foreground">Aniversário {String(c.birth_date).split("-").reverse().join("/")}</span><span className={`block text-xs mt-0.5 ${eligible ? "text-emerald-600" : "text-amber-600"}`}>{reason}</span><span className="block text-xs mt-0.5 text-muted-foreground">Campanhas de aniversário enviadas neste mês: {sentCounts[c.id] || 0}</span></span>
            </label>;
          })}</div></>}
          <div>
            <p className="text-sm font-medium mb-2">Campanha para disparo</p>
            {campaigns.length === 0 ? <p className="text-sm text-muted-foreground">Nenhuma campanha de marketing configurada e aprovada para WhatsApp. Configure e aprove uma campanha em Marketing para liberar o disparo.</p> :
            <Select value={campaignId} onValueChange={setCampaignId}><SelectTrigger><SelectValue placeholder="Selecione a campanha aprovada" /></SelectTrigger><SelectContent>{campaigns.map((c: any) => <SelectItem key={c.id} value={c.id} disabled={!!c.blockedReason}>{c.name}{c.blockedReason ? ` (${c.blockedReason})` : ""}</SelectItem>)}</SelectContent></Select>}
            {campaignId && <div className="mt-2 rounded-lg border bg-muted/40 p-3"><p className="text-xs font-medium mb-1">Mensagem que será enviada</p><p className="text-sm whitespace-pre-wrap">{String(campaigns.find((c: any) => c.id === campaignId)?.placement_config?.whatsapp?.message || "")}</p></div>}
            <p className="text-xs text-muted-foreground mt-2">Só aparecem campanhas já configuradas e aprovadas, com mensagem de WhatsApp escrita. A lista atualiza ao abrir esta janela. Você pode enviar mais de uma campanha no mês para o mesmo aniversariante; o contador no card mostra quantas já foram enviadas.</p>
          </div>
        </div>
        <DialogFooter><Button variant="outline" onClick={() => setOpen(false)}>Fechar</Button><Button disabled={!campaignId || !selected.length || sending} onClick={send}><Send className="w-4 h-4 mr-2" />{sending ? "Enviando..." : selected.length ? `Enviar para ${selected.length}` : "Nenhum aniversariante autorizado"}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
const BRL = (v: number) =>
  v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

function StatCard({
  title, value, description, icon: Icon, iconColor,
}: {
  title: string; value: string | number; description?: string;
  icon?: React.ElementType; iconColor?: string;
}) {
  return (
    <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20">
      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle className="text-sm font-medium">{title}</CardTitle>
        {Icon && <Icon className={`h-4 w-4 ${iconColor ?? "text-muted-foreground"}`} />}
      </CardHeader>
      <CardContent>
        <div className="text-2xl font-bold text-gradient">{value}</div>
        {description && <p className="text-xs text-muted-foreground mt-1">{description}</p>}
        {/* TODO: comparação com período anterior */}
      </CardContent>
    </Card>
  );
}

function SectionTitle({
  children,
  icon: Icon,
  iconClassName,
}: {
  children: React.ReactNode;
  icon?: React.ComponentType<{ className?: string }>;
  iconClassName?: string;
}) {
  return (
    <h2 className="text-xl font-semibold mb-4 flex items-center gap-3">
      {Icon && (
        <span className="inline-flex items-center justify-center h-9 w-9 rounded-xl bg-primary/10 border border-primary/20 shadow-sm">
          <Icon className={`h-5 w-5 text-primary ${iconClassName ?? ""}`} />
        </span>
      )}
      <span className="text-gradient">{children}</span>
    </h2>
  );
}

function SkeletonCards({ n = 4 }: { n?: number }) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
      {Array.from({ length: n }).map((_, i) => (
        <Card key={i} className="bg-card/50 border-primary/20">
          <CardContent className="p-6 space-y-3">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-8 w-1/2" />
            <Skeleton className="h-3 w-3/4" />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

// ─── Period filter helpers ─────────────────────────────────────────────────────
type PeriodKey =
  | "today" | "yesterday" | "last7" | "last15" | "last30"
  | "thisMonth" | "lastMonth" | "custom";

function rangeForPeriod(key: PeriodKey): DateRange {
  const now = new Date();
  switch (key) {
    case "today": return { from: startOfDay(now), to: endOfDay(now) };
    case "yesterday": {
      const y = subDays(now, 1);
      return { from: startOfDay(y), to: endOfDay(y) };
    }
    case "last7": return { from: subDays(now, 6), to: now };
    case "last15": return { from: subDays(now, 14), to: now };
    case "last30": return { from: subDays(now, 29), to: now };
    case "thisMonth": return { from: startOfMonth(now), to: endOfMonth(now) };
    case "lastMonth": {
      const lm = subMonths(now, 1);
      return { from: startOfMonth(lm), to: endOfMonth(lm) };
    }
    default: return { from: startOfMonth(now), to: endOfMonth(now) };
  }
}

const PERIOD_LABELS: Record<PeriodKey, string> = {
  today: "Hoje",
  yesterday: "Ontem",
  last7: "Últimos 7 dias",
  last15: "Últimos 15 dias",
  last30: "Últimos 30 dias",
  thisMonth: "Este mês",
  lastMonth: "Mês passado",
  custom: "Personalizado",
};

// ─── Main Component ────────────────────────────────────────────────────────────
export default function BusinessDashboard() {
  const { slug } = useParams();
  const [company, setCompany] = useState<any>(null);
  const [employee, setEmployee] = useState<any>(null);
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [companyLoading, setCompanyLoading] = useState(true);

  const [period, setPeriod] = useState<PeriodKey>("thisMonth");
  const [range, setRange] = useState<DateRange>(rangeForPeriod("thisMonth"));
  const [customOpen, setCustomOpen] = useState(false);
  const [customRange, setCustomRange] = useState<{ from?: Date; to?: Date }>({});

  const handlePeriodChange = useCallback((key: PeriodKey) => {
    setPeriod(key);
    if (key !== "custom") setRange(rangeForPeriod(key));
    else setCustomOpen(true);
  }, []);

  const applyCustomRange = useCallback(() => {
    if (customRange.from && customRange.to) {
      setRange({ from: customRange.from, to: customRange.to });
      setCustomOpen(false);
    }
  }, [customRange]);

  useEffect(() => {
    (async () => {
      try {
        const { data: companyData } = await supabase
          .from("companies").select("*").eq("slug", slug).single();
        if (!companyData) return;
        setCompany(companyData);
        const { data: { user } } = await supabase.auth.getUser();
        if (user) {
          setCurrentUser(user);
          const { data: emp } = await supabase
            .from("employees").select("*")
            .eq("company_id", companyData.id).eq("user_id", user.id).maybeSingle();
          const isOwner = String(companyData.owner_email || "").trim().toLowerCase() === String(user.email || "").trim().toLowerCase();
          setEmployee(emp || (isOwner ? { id: null, role: "owner", company_id: companyData.id } : null));
        }
      } catch (e) { console.error(e); }
      finally { setCompanyLoading(false); }
    })();
  }, [slug]);

  const { data, loading } = useDashboardData(company?.id ?? null, range);

  if (companyLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-center">
          <div className="w-16 h-16 border-4 border-primary border-t-transparent rounded-full animate-spin mx-auto mb-4" />
          <p className="text-muted-foreground">Carregando dashboard...</p>
        </div>
      </div>
    );
  }

  if (!company || !employee) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-center">
          <h2 className="text-2xl font-bold text-gradient mb-4">Acesso Negado</h2>
          <p className="text-muted-foreground">Você não tem permissão para acessar este painel.</p>
        </div>
      </div>
    );
  }

  const d = data;
  const netBalance = d.revenue - d.toRepayAutonomous;

  return (
    <BusinessLayout
      companySlug={company.slug}
      companyName={company.name}
      companyId={company.id}
      userRole={employee.role}
      currentUser={currentUser}
    >
      <div className="p-6 space-y-8">
        {/* Header */}
        <div>
          <h1 className="text-3xl font-bold text-gradient mb-2">
            Bem-vindo, {employee.name}!
          </h1>
          <p className="text-muted-foreground">Painel completo de gestão do seu estabelecimento.</p>
        </div>

        <InconsistencyAlert companyId={company.id} companySlug={company.slug} />

        {/* ── GLOBAL FILTER (sticky) ── */}
        <div className="sticky top-0 z-20 -mx-6 px-6 py-3 bg-background/80 backdrop-blur-md border-b border-primary/10 flex flex-wrap gap-3 items-center">
          <span className="text-sm font-medium text-muted-foreground">Período:</span>
          <Select value={period} onValueChange={(v) => handlePeriodChange(v as PeriodKey)}>
            <SelectTrigger className="w-48 bg-card/50 border-primary/20">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(PERIOD_LABELS) as PeriodKey[]).map((k) => (
                <SelectItem key={k} value={k}>{PERIOD_LABELS[k]}</SelectItem>
              ))}
            </SelectContent>
          </Select>

          {period === "custom" && (
            <Popover open={customOpen} onOpenChange={setCustomOpen}>
              <PopoverTrigger asChild>
                <Button variant="outline" className="border-primary/20 gap-2">
                  <CalendarIcon className="h-4 w-4" />
                  {customRange.from && customRange.to
                    ? `${format(customRange.from, "dd/MM/yyyy")} – ${format(customRange.to, "dd/MM/yyyy")}`
                    : "Selecionar datas"}
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-auto max-w-[calc(100vw-2rem)] p-0" align="start">
                <Calendar
                  mode="range"
                  selected={{ from: customRange.from, to: customRange.to }}
                  onSelect={(r) => setCustomRange({ from: r?.from, to: r?.to })}
                  numberOfMonths={1}
                />
                <div className="p-3 border-t border-primary/10 flex justify-end">
                  <Button size="sm" onClick={applyCustomRange} disabled={!customRange.from || !customRange.to}>
                    Aplicar
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          )}

          <span className="text-xs text-muted-foreground w-full">Vendas e recebido contam na data em que o cliente agendou/pagou. Atendimentos, status e comparecimento contam na data do procedimento.</span>
          <span className="text-xs text-muted-foreground ml-auto">
            {format(range.from, "dd/MM/yyyy")} – {format(range.to, "dd/MM/yyyy")}
          </span>
        </div>

        {/* ══ GROUP 1 — Vendas no Período ══ */}
        <section>
          <SectionTitle icon={BarChart3}>Indicadores Principais</SectionTitle>
          {loading ? <SkeletonCards n={4} /> : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
              <StatCard title="Agendamentos Vendidos" value={d.salesCount} description="pela data em que o cliente agendou" icon={CalendarIcon} />
              <StatCard title="Receita Vendida" value={BRL(d.revenue)} description="vendido no período, procedimento pode ser depois" icon={DollarSign} />
              <StatCard title="Novos Clientes" value={d.newClients} description="cadastrados no período" icon={Users} />
              <StatCard title="Ticket Médio" value={BRL(d.avgTicket)} description="por agendamento vendido" icon={TrendingUp} />
              <BirthdayCard companyId={company.id} />
            </div>
          )}
        </section>

        {/* ══ GROUP 2 — Operação ══ */}
        <section>
          <SectionTitle icon={Settings2}>Atendimentos no Período</SectionTitle>
          {loading ? <SkeletonCards n={4} /> : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
              <StatCard title="Atendimentos Marcados" value={d.bookingsCount} description="procedimento marcado para o período" icon={CalendarIcon} />
              <StatCard title="Cancelamentos" value={d.cancellations} description="procedimento era no período" icon={XCircle} iconColor="text-destructive" />
              <StatCard title="Taxa de Comparecimento" value={`${d.attendanceRate}%`} description="concluídos / (concluídos + não compareceu)" icon={CheckCircle} iconColor="text-green-500" />
              <StatCard title="Concluídos / Não Compareceu" value={`${d.completedCount} / ${d.noShowCount}`} description="procedimento no período" icon={Users} />
              <StatCard title="Tempo Médio" value={d.avgDurationMinutes > 0 ? `${d.avgDurationMinutes} min` : "—"} description="dos atendimentos concluídos" icon={Clock} />
            </div>
          )}
        </section>

        {/* ══ GROUP 3 — Financeiro ══ */}
        {loading ? (
          <section><SectionTitle icon={CreditCard}>Financeiro — Recebido Líquido no Período</SectionTitle><SkeletonCards n={3} /></section>
        ) : (
          <MetricGroup
            title={<SectionTitle icon={CreditCard}>Financeiro — Formas de Pagamento</SectionTitle>}
            storageKey="financeiro"
            numbers={
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                <StatCard title="Recebido via Pix" value={BRL(d.receivedPix)} description="pela data do pagamento" icon={Wallet} iconColor="text-green-400" />
                <StatCard title="Recebido via Cartão" value={BRL(d.receivedCard)} description="pela data do pagamento" icon={CreditCard} iconColor="text-blue-400" />
                <StatCard title="Recebido em Dinheiro" value={BRL(d.receivedCash)} description="pela data do pagamento" icon={Banknote} iconColor="text-yellow-400" />
              </div>
            }
            chart={
              (d.receivedPix + d.receivedCard + d.receivedCash) > 0 ? (
                <PieDistribution
                  data={[
                    { name: "Pix", value: d.receivedPix },
                    { name: "Cartão", value: d.receivedCard },
                    { name: "Dinheiro", value: d.receivedCash },
                  ].filter((x) => x.value > 0)}
                  valueFormatter={BRL}
                />
              ) : <EmptyChart />
            }
          />
        )}

        {/* ══ GROUP 4 — Repasses de Autônomos ══ */}
        <section>
          <SectionTitle icon={Handshake}>Parte dos Autônomos</SectionTitle>
          {loading ? <SkeletonCards n={3} /> : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <StatCard title="Parte dos Autônomos" value={BRL(d.toRepayAutonomous)} description="das vendas do período, pela divisão do Zailom Pay" icon={DollarSign} iconColor="text-orange-400" />
              <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20">
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm font-medium">Saldo Líquido Estimado</CardTitle>
                </CardHeader>
                <CardContent className="space-y-1">
                  <div className="text-2xl font-bold text-gradient">{BRL(netBalance)}</div>
                  <div className="text-xs text-muted-foreground space-y-0.5 pt-1">
                    <div>Receita vendida: {BRL(d.revenue)}</div>
                    <div>Parte dos autônomos: − {BRL(d.toRepayAutonomous)}</div>
                    <div className="font-medium text-foreground">Saldo: {BRL(netBalance)}</div>
                  </div>
                  {/* TODO: comparação com período anterior */}
                </CardContent>
              </Card>
            </div>
          )}
        </section>

        {/* ══ GROUP 5 — Status dos Atendimentos do Período ══ */}
        {loading ? (
          <section><SectionTitle icon={ListChecks}>Status dos Agendamentos</SectionTitle><SkeletonCards n={6} /></section>
        ) : (() => {
          const statusMeta = [
            { key: "pending", label: "Pendentes", icon: AlertCircle, color: "text-yellow-400" },
            { key: "confirmed", label: "Confirmados", icon: CheckCircle, color: "text-green-400" },
            { key: "in_progress", label: "Em andamento", icon: Activity, color: "text-blue-400" },
            { key: "completed", label: "Finalizados", icon: Star, color: "text-primary" },
            { key: "cancelled", label: "Cancelados", icon: XCircle, color: "text-destructive" },
            { key: "no_show", label: "Não compareceu", icon: UserMinus, color: "text-orange-400" },
          ];
          const chartData = statusMeta
            .map((s) => ({ name: s.label, value: d.statusCounts[s.key] ?? 0 }))
            .filter((x) => x.value > 0);
          return (
            <MetricGroup
              title={<SectionTitle icon={ListChecks}>Status dos Agendamentos</SectionTitle>}
              storageKey="status"
              numbers={
                <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
                  {statusMeta.map(({ key, label, icon: Icon, color }) => (
                    <Card key={key} className="card-glow bg-card/50 backdrop-blur-sm border-primary/20">
                      <CardContent className="p-4 flex flex-col items-center gap-2 text-center">
                        <Icon className={`h-6 w-6 ${color}`} />
                        <div className="text-xl font-bold text-gradient">{d.statusCounts[key] ?? 0}</div>
                        <div className="text-xs text-muted-foreground">{label}</div>
                      </CardContent>
                    </Card>
                  ))}
                </div>
              }
              chart={chartData.length ? <BarRanking data={chartData} layout="vertical" /> : <EmptyChart />}
            />
          );
        })()}

        {/* ══ GROUP 6 — Equipe ══ */}
        {loading ? (
          <section><SectionTitle icon={UsersRound}>Equipe</SectionTitle><SkeletonCards n={4} /></section>
        ) : (
          <MetricGroup
            title={<SectionTitle icon={UsersRound}>Equipe</SectionTitle>}
            storageKey="equipe"
            numbers={
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                <StatCard
                  title="Maior Faturamento Vendido"
                  value={d.topEmployeeByRevenue?.name ?? "—"}
                  description={d.topEmployeeByRevenue ? BRL(d.topEmployeeByRevenue.value) : "sem dados"}
                  icon={TrendingUp}
                />
                <StatCard
                  title="Mais Atendimentos Marcados"
                  value={d.topEmployeeByCount?.name ?? "—"}
                  description={d.topEmployeeByCount ? `${d.topEmployeeByCount.count} atendimentos` : "sem dados"}
                  icon={Users}
                />
                <StatCard
                  title="Colaboradores Ausentes"
                  value={d.absentEmployees}
                  description="com ausência no período"
                  icon={UserX}
                  iconColor="text-orange-400"
                />
                <StatCard
                  title="Realocações"
                  value={d.reallocations}
                  description="agendamentos realocados"
                  icon={Repeat2}
                />
              </div>
            }
            chart={
              d.employeesByRevenue.length ? (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                  <div>
                    <p className="text-sm text-muted-foreground mb-2 px-1">Faturamento vendido por profissional</p>
                    <BarRanking data={d.employeesByRevenue} layout="vertical" valueFormatter={BRL} />
                  </div>
                  <div>
                    <p className="text-sm text-muted-foreground mb-2 px-1">Atendimentos marcados por profissional</p>
                    <BarRanking data={d.employeesByCount} layout="vertical" color="#10b981" />
                  </div>
                </div>
              ) : <EmptyChart />
            }
          />
        )}

        {/* ══ GROUP 7 — Serviços ══ */}
        {loading ? (
          <section><SectionTitle icon={Scissors}>Serviços</SectionTitle><SkeletonCards n={2} /></section>
        ) : (
          <MetricGroup
            title={<SectionTitle icon={Scissors}>Serviços</SectionTitle>}
            storageKey="servicos"
            numbers={
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <StatCard
                  title="Serviço Mais Vendido"
                  value={d.mostSoldService?.name ?? "—"}
                  description={d.mostSoldService ? `${d.mostSoldService.count} vendidos no período` : "sem vendas no período"}
                  icon={Scissors}
                  iconColor="text-green-400"
                />
                <StatCard
                  title="Serviço Menos Vendido"
                  value={d.leastSoldService?.name ?? "—"}
                  description={d.leastSoldService ? `${d.leastSoldService.count} vendidos no período` : "sem vendas no período"}
                  icon={Scissors}
                  iconColor="text-muted-foreground"
                />
              </div>
            }
            chart={
              d.servicesRanking.length ? (
                <BarRanking data={d.servicesRanking} layout="vertical" />
              ) : <EmptyChart />
            }
          />
        )}

        {/* ══ GROUP 8 — Clientes ══ */}
        {loading ? (
          <section><SectionTitle icon={Trophy}>Clientes</SectionTitle><SkeletonCards n={3} /></section>
        ) : (
          <MetricGroup
            title={<SectionTitle icon={Trophy}>Clientes</SectionTitle>}
            storageKey="clientes"
            numbers={
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                <StatCard
                  title="Cliente que Mais Comprou"
                  value={d.topSpender?.name ?? "—"}
                  description={d.topSpender ? `${BRL(d.topSpender.value)} em compras no período` : "sem compras no período"}
                  icon={DollarSign}
                  iconColor="text-yellow-400"
                />
                <StatCard
                  title="Cliente Mais Frequente"
                  value={d.mostFrequent?.name ?? "—"}
                  description={d.mostFrequent ? `${d.mostFrequent.count} atendimentos marcados no período` : "sem atendimentos no período"}
                  icon={Star}
                  iconColor="text-primary"
                />
                <StatCard
                  title="Clientes Inativos"
                  value={d.inactiveClients}
                  description={`sem atendimento concluído há mais de 60 dias`}
                  icon={UserX}
                  iconColor="text-destructive"
                />
              </div>
            }
            chart={
              d.clientsBySpending.length ? (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                  <div>
                    <p className="text-sm text-muted-foreground mb-2 px-1">Top compradores no período</p>
                    <BarRanking data={d.clientsBySpending} layout="vertical" valueFormatter={BRL} />
                  </div>
                  <div>
                    <p className="text-sm text-muted-foreground mb-2 px-1">Atendimentos marcados no período</p>
                    <BarRanking data={d.clientsByFrequency} layout="vertical" color="#f59e0b" />
                  </div>
                </div>
              ) : <EmptyChart />
            }
          />
        )}



        {/* ══ Ações Rápidas (preserved) ══ */}
        <section>
          <SectionTitle>⚡ Ações Rápidas</SectionTitle>
          <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20">
            <CardContent className="p-6">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                {[
                  { href: `/${company.slug}/admin/agendamentos`, icon: CalendarIcon, label: "Ver Agenda" },
                  { href: `/${company.slug}/admin/servicos`, icon: Clock, label: "Gerenciar Serviços" },
                  { href: `/${company.slug}/admin/colaboradores`, icon: Users, label: "Colaboradores" },
                  { href: `/${company.slug}/admin/configuracoes`, icon: TrendingUp, label: "Configurações" },
                ].map(({ href, icon: Icon, label }) => (
                  <a
                    key={href}
                    href={href}
                    className="flex flex-col items-center gap-2 p-4 bg-background/50 rounded-lg hover:bg-primary/10 transition-colors"
                  >
                    <Icon className="w-8 h-8 text-primary" />
                    <span className="text-sm font-medium text-center">{label}</span>
                  </a>
                ))}
              </div>
            </CardContent>
          </Card>
        </section>
      </div>
    </BusinessLayout>
  );
}
