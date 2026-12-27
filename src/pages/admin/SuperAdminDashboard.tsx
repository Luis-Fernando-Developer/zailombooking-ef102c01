import { useState, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { BookingLogo } from "@/components/BookingLogo";
import { EditCompanyDialog } from "@/components/admin/EditCompanyDialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { 
  Users, 
  Building2, 
  TrendingUp, 
  DollarSign, 
  Calendar,
  MoreHorizontal,
  Plus,
  Edit,
  Trash2,
  Pause,
  Play,
  Ban
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { supabase } from "@/lib/supabaseClient";
import { syncBuilderPlan } from "@/lib/syncBuilderPlan";
import { useToast } from "@/hooks/use-toast";
import { SidebarProvider, SidebarInset, SidebarTrigger } from "@/components/ui/sidebar";
import { SuperAdminSidebar } from "@/components/admin/SuperAdminSidebar";

interface Company {
  id: string;
  name: string;
  owner_name: string | null;
  owner_email: string | null;
  owner_phone: string | null;
  status: string | null;
  slug: string;
  created_at: string;
  address: string | null;
  revenue?: number;
  manual_active?: boolean | null;
  manual_until?: string | null;
  manual_resource_release_until?: string | null;
  company_subscriptions?: {
    status: string;
    billing_status?: string | null;
    billing_period?: string | null;
    paid_until?: string | null;
    grace_until?: string | null;
    pending_plan_change?: any;
    trial_ends_at?: string | null;
    trial_converted_at?: string | null;
    is_free_override?: boolean | null;
    free_cycles_remaining?: number | null;
    cancel_at_period_end?: boolean | null;
    next_billing_date?: string | null;
    next_invoice_at?: string | null;
    discount_percentage?: number | null;
    discount_cycles_remaining?: number | null;
    subscription_plans: { name: string };
  }[];
  derived_status?: string;
  has_overdue_invoice?: boolean;
  next_invoice?: any;
}

const getStatusBadge = (status: string | null) => {
  const variants = {
    active: { variant: "default" as const, label: "Ativa", color: "bg-green-500" },
    pending_payment: { variant: "secondary" as const, label: "Ativação — pagamento pendente", color: "bg-amber-500" },
    paused: { variant: "secondary" as const, label: "Pausada", color: "bg-yellow-500" },
    past_due: { variant: "secondary" as const, label: "Atrasada — carência", color: "bg-amber-500" },
    cancelled: { variant: "secondary" as const, label: "Cancelada", color: "bg-gray-500" },
    suspended: { variant: "secondary" as const, label: "Suspensa", color: "bg-yellow-500" },
    blocked: { variant: "destructive" as const, label: "Bloqueada", color: "bg-red-500" }
  };
  
  const config = variants[status as keyof typeof variants] ?? variants.pending_payment;
  return (
    <Badge variant={config.variant} className="gap-1">
      <div className={`w-2 h-2 rounded-full ${config.color}`}></div>
      {config.label}
    </Badge>
  );
};


// Status derivado de fatura/ciclo (nunca so companies.status gravado).
const deriveStatus = (c: Company): string => {
  const s = c.company_subscriptions?.[0];
  const now = Date.now();
  if (!s) return c.status ?? 'pending_payment';
  if (s.billing_status === 'paused' || s.billing_status === 'blocked') return s.billing_status;
  const paidUntil = s.paid_until ? new Date(s.paid_until).getTime() : null;
  if (s.cancel_at_period_end && paidUntil && now >= paidUntil) return 'cancelled';
  if ((c.manual_resource_release_until && new Date(c.manual_resource_release_until).getTime() > now) ||
      (c.manual_active && (!c.manual_until || new Date(c.manual_until).getTime() > now))) return 'active';
  if (s.trial_ends_at && !s.trial_converted_at && new Date(s.trial_ends_at).getTime() > now) return 'active';
  if (s.is_free_override && (s.free_cycles_remaining ?? 0) > 0) return 'active';
  if (paidUntil && now < paidUntil) return 'active';
  const grace = s.grace_until ? new Date(s.grace_until).getTime()
    : paidUntil ? paidUntil + 24 * 3600000 : null;
  if (grace && now < grace) return 'past_due';
  if (paidUntil) return 'suspended';
  return c.status ?? 'pending_payment';
};
const periodLabel = (p?: string | null) =>
  p === 'annual' ? 'Anual' : p === 'quarterly' ? 'Trimestral' : 'Mensal';

export default function SuperAdminDashboard() {
  const navigate = useNavigate();
  const { toast } = useToast();
  const [companies, setCompanies] = useState<Company[]>([]);
  const [loading, setLoading] = useState(true);
  const [editingCompany, setEditingCompany] = useState<Company | null>(null);
  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [companyToDelete, setCompanyToDelete] = useState<Company | null>(null);
  const [statusAction, setStatusAction] = useState<{company: Company; action: 'activate'|'pause'|'block'} | null>(null);
  const [manualDays, setManualDays] = useState(7);
  const [applyingStatus, setApplyingStatus] = useState(false);
  const [stats, setStats] = useState({
    totalCompanies: 0,
    activeCompanies: 0,
    totalRevenue: 0,
    totalBookings: 0
  });

  useEffect(() => {
    fetchData();
  }, []);

  const fetchData = async () => {
    try {
      // Buscar empresas com seus planos
      const { data: companiesData } = await supabase
        .from('companies')
        .select(`
          *,
          company_subscriptions(
            status, billing_status, billing_period, paid_until, grace_until,
            pending_plan_change, trial_ends_at, trial_converted_at,
            is_free_override, free_cycles_remaining, cancel_at_period_end, next_billing_date, next_invoice_at, discount_percentage, discount_cycles_remaining,
            subscription_plans(name)
          )
        `)
        .order('created_at', { ascending: false });

      if (companiesData) {
        // Calcular receita total real somando faturas pagas
        const { data: invoices } = await supabase
          .from('company_invoices')
          .select('company_id, amount, status, due_date')
          .in('status', ['paid', 'pending', 'overdue']);

        const revenueMap: Record<string, number> = {};
        const overdueSet = new Set<string>();
        const nextInvoiceMap: Record<string, any> = {};
        invoices?.forEach(inv => {
          if (inv.status === 'paid') {
            revenueMap[inv.company_id] = (revenueMap[inv.company_id] || 0) + Number(inv.amount || 0);
          } else if (inv.status === 'overdue' ||
                     (inv.due_date && new Date(inv.due_date).getTime() < Date.now())) {
            overdueSet.add(inv.company_id);
            if (!nextInvoiceMap[inv.company_id] || String(inv.due_date) < String(nextInvoiceMap[inv.company_id].due_date)) nextInvoiceMap[inv.company_id] = inv;
          } else if (inv.status === 'pending') {
            if (!nextInvoiceMap[inv.company_id] || String(inv.due_date) < String(nextInvoiceMap[inv.company_id].due_date)) nextInvoiceMap[inv.company_id] = inv;
          }
        });

        const totalRevenue = Object.values(revenueMap).reduce((a, b) => a + b, 0);

        setCompanies(companiesData.map(c => ({
          ...c,
          revenue: revenueMap[c.id] || 0,
          has_overdue_invoice: overdueSet.has(c.id),
          next_invoice: nextInvoiceMap[c.id] ?? null,
          derived_status: deriveStatus(c as any),
        })) as any);

        const totalCompanies = companiesData.length;
        const activeCompanies = companiesData.filter(c =>
          deriveStatus(c as any) === 'active'
        ).length;

        setStats({
          totalCompanies,
          activeCompanies,
          totalRevenue,
          totalBookings: 0 
        });
      }
    } catch (error) {
      console.error('Error fetching data:', error);
      toast({
        title: "Erro",
        description: "Erro ao carregar dados do dashboard.",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  };

  const confirmStatusAction = async () => {
    if (!statusAction || applyingStatus) return;
    const { company, action } = statusAction;
    const expected = action === 'activate' ? 'active' : action === 'pause' ? 'paused' : 'blocked';
    setApplyingStatus(true);
    try {
      const { data, error } = await supabase.rpc('admin_set_company_status', {
        _company_id: company.id, _action: action, _manual_days: manualDays,
      });
      if (error) throw error;
      if (!data?.ok || data.status !== expected) {
        throw new Error(`O servidor não confirmou a ação (status: ${data?.status ?? 'sem resposta'}).`);
      }
      syncBuilderPlan(company.id);
      await fetchData();
      setStatusAction(null);
      toast({
        title: action === 'activate' ? "Empresa ativada" : action === 'pause' ? "Empresa pausada" : "Empresa bloqueada",
        description: data.manual_until
          ? `Liberação manual até ${new Date(data.manual_until).toLocaleDateString('pt-BR')}. A fatura vencida continua em aberto.`
          : "Status confirmado pelo servidor.",
      });
    } catch (error: any) {
      toast({ title: "Não foi possível aplicar", description: error?.message || "Erro ao atualizar status.", variant: "destructive" });
    } finally { setApplyingStatus(false); }
  };

  const handleEditCompany = (company: Company) => {
    setEditingCompany(company);
    setEditDialogOpen(true);
  };

  const handleDeleteCompany = (company: Company) => {
    setCompanyToDelete(company);
    setDeleteDialogOpen(true);
  };

  const confirmDeleteCompany = async () => {
    if (!companyToDelete) return;

    try {
      console.log('Iniciando exclusão da empresa:', companyToDelete.id);
      
      const { data, error, status } = await supabase
        .from('companies')
        .delete()
        .eq('id', companyToDelete.id)
        .select();

      console.log('Status da resposta Supabase:', status);
      console.log('Dados retornados após delete:', data);

      if (error) {
        console.error('Erro detalhado do Supabase ao excluir:', error);
        throw error;
      }

      if (!data || data.length === 0) {
        throw new Error("A exclusão foi processada, mas o registro não foi removido. Verifique as políticas de RLS no seu banco de dados externo ou se o ID está correto.");
      }

      toast({
        title: "Empresa excluída",
        description: "A empresa foi excluída com sucesso do banco de dados.",
      });

      await fetchData();
      setDeleteDialogOpen(false);
      setCompanyToDelete(null);
    } catch (error: any) {
      console.error('Error deleting company:', error);
      toast({
        title: "Erro ao excluir",
        description: error.message || "Verifique se existem registros vinculados que impedem a exclusão ou se as permissões (RLS) estão corretas no banco externo.",
        variant: "destructive",
      });
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-gradient-hero flex items-center justify-center px-4">
        <div className="text-center">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary mx-auto mb-4"></div>
          <p className="text-muted-foreground">Carregando dashboard...</p>
        </div>
      </div>
    );
  }

  return (
    <SidebarProvider>
      <div className="min-h-screen flex w-full bg-gradient-hero">
        <SuperAdminSidebar />
        <SidebarInset className="flex-1 bg-transparent">
          {/* Header Mobile / Trigger */}
          <header className="border-b border-primary/20 bg-card/30 backdrop-blur-sm sticky top-0 z-10">
            <div className="flex items-center justify-between px-4 h-16">
              <div className="flex items-center gap-4">
                <SidebarTrigger />
                <div className="flex items-center gap-2 lg:hidden">
                  <BookingLogo showText={false} className="h-8 w-8" />
                  <span className="font-bold text-gradient">Super Admin</span>
                </div>
              </div>
              <div className="flex items-center gap-4">
                <Button variant="outline" size="sm" onClick={() => supabase.auth.signOut()}>
                  Sair
                </Button>
              </div>
            </div>
          </header>

          <main className="p-4 lg:p-8">
            {/* Page Title */}
            <div className="mb-8">
              <h1 className="text-3xl font-bold text-gradient mb-2">Dashboard Super Admin</h1>
              <p className="text-muted-foreground">Gerencie todas as empresas e monitore o sistema</p>
            </div>

            {/* Stats Cards */}
            <div className="grid md:grid-cols-2 lg:grid-cols-4 gap-6 mb-8">
              <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20">
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <CardTitle className="text-sm font-medium">Total de Empresas</CardTitle>
                  <Building2 className="h-4 w-4 text-muted-foreground" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold text-gradient">{stats.totalCompanies}</div>
                  <p className="text-xs text-muted-foreground">
                    {stats.activeCompanies} ativas
                  </p>
                </CardContent>
              </Card>

              <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20">
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <CardTitle className="text-sm font-medium">Receita Mensal</CardTitle>
                  <DollarSign className="h-4 w-4 text-muted-foreground" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold text-gradient">{new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(stats.totalRevenue)}</div>
                  <p className="text-xs text-muted-foreground">
                    +12% vs mês anterior
                  </p>
                </CardContent>
              </Card>

              <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20">
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <CardTitle className="text-sm font-medium">Agendamentos</CardTitle>
                  <Calendar className="h-4 w-4 text-muted-foreground" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold text-gradient">{stats.totalBookings}</div>
                  <p className="text-xs text-muted-foreground">
                    Este mês
                  </p>
                </CardContent>
              </Card>

              <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20">
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <CardTitle className="text-sm font-medium">Taxa de Crescimento</CardTitle>
                  <TrendingUp className="h-4 w-4 text-muted-foreground" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold text-gradient">
                    {stats.totalCompanies > 0 ? `+${Math.round((stats.activeCompanies / stats.totalCompanies) * 100)}%` : "0%"}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Empresas ativas
                  </p>
                </CardContent>
              </Card>
            </div>

            {/* Companies Table */}
            <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20">
              <CardHeader>
                <div className="flex flex-col lg:flex-row items-start gap-4 justify-between">
                  <div>
                    <CardTitle>Empresas Cadastradas</CardTitle>
                    <CardDescription>
                      Gerencie todas as empresas do sistema
                    </CardDescription>
                  </div>
                  <Button className="w-full lg:static" variant="neon" onClick={() => navigate("/super-admin/add-company")}>
                    <Plus className="w-4 h-4 mr-2" />
                    Adicionar Empresa
                  </Button>
                </div>
              </CardHeader>
              <CardContent>
                <div className="space-y-4">
                  {companies.map((company) => (
                    <div key={company.id} className="flex min-w-0 flex-col relative gap-4 items-stretch lg:flex-row justify-between p-4 pt-10 border border-primary/20 rounded-lg bg-background/30 overflow-hidden">
                      <div className="flex min-w-0 items-start gap-3 sm:items-center sm:gap-4">
                        <div className="w-12 h-12 shrink-0 bg-gradient-primary rounded-lg flex items-center justify-center">
                          <Building2 className="w-6 h-6 text-white" />
                        </div>
                        <div className="flex min-w-0 flex-1 flex-col">
                          <h3 className="font-semibold break-words pr-8">{company.name} </h3>
                          <p className="text-sm text-muted-foreground break-words">{company.owner_name}</p>
                          <p className="text-sm text-muted-foreground break-all">{company.owner_email}</p>
                        </div>
                      </div>

                      <div className="grid w-full min-w-0 grid-cols-1 gap-3 border-t border-primary/10 pt-3 sm:grid-cols-3 sm:gap-4 lg:w-auto lg:min-w-[34rem] lg:border-t-0 lg:pt-0">
                        <div className="min-w-0 text-left sm:text-center">
                          <p className="text-sm font-medium">Plano</p>
                          <p className="text-xs text-muted-foreground">
                            {company.company_subscriptions?.[0]?.subscription_plans?.name || "Sem Plano"} · {periodLabel(company.company_subscriptions?.[0]?.billing_period)}{company.company_subscriptions?.[0]?.pending_plan_change ? ` → ${periodLabel(company.company_subscriptions[0].pending_plan_change.billing_period)} agendado` : ''}
                          </p>
                          <div className="mt-1 space-y-0.5 text-[11px] leading-snug text-muted-foreground">
                            <p>{company.company_subscriptions?.[0]?.paid_until ? `Pago até ${new Date(company.company_subscriptions[0].paid_until).toLocaleDateString('pt-BR')}` : 'Sem ciclo pago'}</p>
                            <p>{company.next_invoice ? `Fatura ${company.next_invoice.status==='overdue'?'vencida':'pendente'} ${new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(Number(company.next_invoice.amount||0))} (${new Date(company.next_invoice.due_date+'T12:00:00').toLocaleDateString('pt-BR')})` : 'Sem fatura aberta'}</p>
                            {(company.company_subscriptions?.[0]?.discount_percentage??0)>0 ? <p>{`Desconto ${company.company_subscriptions?.[0]?.discount_percentage}% (${company.company_subscriptions?.[0]?.discount_cycles_remaining??0} ciclo(s))`}</p> : null}
                          </div>
                        </div>
                        <div className="flex min-w-0 items-center justify-between gap-3 text-left sm:block sm:text-center">
                          <p className="text-sm font-medium">Status</p>
                          {getStatusBadge(company.derived_status ?? deriveStatus(company))}
                        </div>
                        <div className="flex min-w-0 items-center justify-between gap-3 text-left sm:block sm:text-center">
                          <p className="text-sm font-medium">Receita</p>
                          <p className="text-xs text-muted-foreground">{new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(company.revenue || 0)}</p>
                        </div>

                        <DropdownMenu>
                          <DropdownMenuTrigger asChild className=" absolute top-1 right-3 w-8 h-8">
                            <Button variant="ghost" className="h-8 w-8 p-0 ">
                              <MoreHorizontal className="h-4 w-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="border-primary/20">
                            <DropdownMenuLabel>Ações</DropdownMenuLabel>
                            <DropdownMenuSeparator />
                            
                            <DropdownMenuItem onClick={() => handleEditCompany(company)}>
                              <Edit className="mr-2 h-4 w-4" />
                              Editar
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => { setManualDays(7); setStatusAction({ company, action: 'activate' }); }}>
                              <Play className="mr-2 h-4 w-4" />
                              Ativar
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => { setManualDays(7); setStatusAction({ company, action: 'pause' }); }}>
                              <Pause className="mr-2 h-4 w-4" />
                              Pausar
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => { setManualDays(7); setStatusAction({ company, action: 'block' }); }}>
                              <Ban className="mr-2 h-4 w-4" />
                              Bloquear
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem className="text-destructive" onClick={() => handleDeleteCompany(company)}>
                              <Trash2 className="mr-2 h-4 w-4" />
                              Excluir
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          </main>
        </SidebarInset>

        {/* Edit Company Dialog */}
        <EditCompanyDialog
          company={editingCompany ? {
            ...editingCompany,
            owner_name: editingCompany.owner_name || "",
            owner_email: editingCompany.owner_email || "",
            owner_phone: editingCompany.owner_phone || "",
            status: editingCompany.status || "pending_payment",
            address: editingCompany.address || "",
            plan_id: (editingCompany as any).plan_id,
            billing_period: (editingCompany as any).billing_period
          } : null}
          open={editDialogOpen}
          onOpenChange={setEditDialogOpen}
          onSuccess={fetchData}
        />

        <AlertDialog open={!!statusAction} onOpenChange={(o) => { if (!o && !applyingStatus) setStatusAction(null); }}>
          <AlertDialogContent className="bg-card border-primary/20">
            <AlertDialogHeader>
              <AlertDialogTitle>
                {statusAction?.action === 'activate' ? 'Ativar' : statusAction?.action === 'pause' ? 'Pausar' : 'Bloquear'} "{statusAction?.company.name}"?
              </AlertDialogTitle>
              <AlertDialogDescription>
                {statusAction?.action === 'activate'
                  ? 'Se houver fatura vencida, ela continua em aberto: a ativação vira liberação manual temporária pelo prazo abaixo.'
                  : statusAction?.action === 'pause'
                    ? 'A empresa para de operar (agendamentos e envios) até ser reativada. Faturas e dados são preservados.'
                    : 'Bloqueio administrativo: a empresa para de operar até ser reativada. Faturas e dados são preservados.'}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {statusAction?.action === 'activate' && (
              <label className="flex items-center gap-2 text-sm">
                Liberação manual por
                <select className="bg-background border rounded px-2 py-1" value={manualDays}
                  onChange={(e) => setManualDays(Number(e.target.value))}>
                  {[3,7,15,30].map(d => <option key={d} value={d}>{d} dias</option>)}
                </select>
              </label>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={applyingStatus}>Cancelar</AlertDialogCancel>
              <AlertDialogAction disabled={applyingStatus}
                onClick={(e) => { e.preventDefault(); confirmStatusAction(); }}>
                {applyingStatus ? 'Aplicando…' : 'Confirmar'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* Delete Confirmation Dialog */}
        <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
          <AlertDialogContent className="bg-card border-primary/20">
            <AlertDialogHeader>
              <AlertDialogTitle>Confirmar Exclusão</AlertDialogTitle>
              <AlertDialogDescription>
                Tem certeza que deseja excluir a empresa "{companyToDelete?.name}"? 
                Esta ação não pode ser desfeita e todos os dados relacionados serão perdidos.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancelar</AlertDialogCancel>
              <AlertDialogAction onClick={confirmDeleteCompany} className="bg-destructive hover:bg-destructive/90">
                Excluir
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </SidebarProvider>
  );
}