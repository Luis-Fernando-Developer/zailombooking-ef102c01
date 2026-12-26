import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import {
  LayoutDashboard,
  Calendar,
  Users,
  Briefcase,
  Settings,
  Bot,
  Clock,
  ChevronDown,
  Plug,
  MessageSquare,
  Inbox,
  Bell,
  Megaphone,
  Plug2,
  Mail,
  Smartphone,
  Zap,
  Send,
  CalendarClock,
  ArrowRightLeft,
  CalendarOff,
  KeyRound,
  User,
  UserRoundCog,
  Network,
  Banknote,
  BarChart3,
  Wallet,
  WalletCards,
  Landmark,
  MonitorSpeaker,
  TrendingUp,
  Handshake,
  Receipt,
  Ticket,
  LogOut,
  Lock,
} from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { NavLink, useLocation, useNavigate, useParams } from "react-router-dom";
import { BookingLogo } from "@/components/BookingLogo";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { User as SupabaseUser } from '@supabase/supabase-js';
import { useSidebarBadges, type BadgeInfo } from "@/hooks/use-sidebar-badges";
import { usePermissions } from "@/hooks/use-permissions";
import { cn } from "@/lib/utils";
import { annotateMenuAccess } from "@/lib/sidebarMenuAccess";
import { useEffect, useState } from "react";

type PermissionCode = string;
type SubItem = { title: string; url: string; icon: typeof LayoutDashboard; permission?: PermissionCode };
type MenuItem = { title: string; url: string; icon: typeof LayoutDashboard; permission?: PermissionCode; children?: SubItem[] };

const menuItems: MenuItem[] = [
  { title: "Dashboard", url: "/admin/dashboard", icon: LayoutDashboard, permission: "dashboard.view" },
  { title: "Agendamentos", url: "/admin/agendamentos", icon: Calendar, permission: "bookings.view" },
  { title: "Painel de chamadas", url: "/admin/painel-chamadas", icon: MonitorSpeaker, permission: "queue.view_panel" },
  { title: "Clientes", url: "/admin/clientes", icon: Users, permission: "clients.view" },
  { title: "Realocação", url: "/admin/realocacao", icon: ArrowRightLeft, permission: "reallocation.view" },
  { title: "Horários", url: "/admin/horarios", icon: Clock, permission: "schedules.view_establishment" },
  { title: "Serviços", url: "/admin/servicos", icon: Briefcase, permission: "services.view_services" },
  { title: "Cupons promocionais", url: "/admin/cupons", icon: Ticket, permission: "coupons.view" },
  { title: "Colaboradores", url: "/admin/colaboradores", icon: Users, permission: "employees.view" },
  { title: "Estrutura organizacional", url: "/admin/estrutura-organizacional", icon: Network, permission: "employees.view" },
  { title: "Recursos Humanos", url: "/admin/recursos-humanos", icon: UserRoundCog, permission: "hr.view" },
  {
    title: "Meus Holerites",
    url: "/admin/meus-holerites",
    icon: Banknote,
    permission: "payslips.own",
  },
  { title: "Solicitações", url: "/admin/solicitacoes", icon: Inbox, permission: "reallocation.view" },
  { title: "Notificações", url: "/admin/notificacoes", icon: Bell, permission: "dashboard.view" },
  { title: "Bate-papo", url: "/admin/bate-papo", icon: MessageSquare, permission: "chat.view" },
  { title: "Marketing", url: "/admin/marketing", icon: Megaphone, permission: "marketing.view", children:[{title:"Visão geral",url:"/admin/marketing",icon:Megaphone,permission:"marketing.view"},{title:"Leads",url:"/admin/marketing/leads",icon:Users,permission:"marketing.view"}] },
  {
    title: "Automações",
    url: "/admin/automacoes/disparos",
    icon: Zap,
    permission: "chatbot.view",
    children: [
      { title: "Chatbot - Zailom Flow", url: "/admin/automacoes/chatbot/zailom-flow", icon: Bot, permission: "chatbot.view" },
      { title: "Disparos WhatsApp", url: "/admin/automacoes/disparos", icon: Send, permission: "whatsapp.manage" },
      { title: "E-mail Marketing", url: "/admin/automacoes/email-marketing", icon: Mail, permission: "marketing.view" },
      { title: "Gatilhos / Agenda", url: "/admin/automacoes/gatilhos", icon: CalendarClock, permission: "bookings.view" },
    ],
  },
  {
    title: "Integrações",
    url: "/admin/integracoes/whatsapp",
    icon: Plug2,
    permission: "whatsapp.view",
    children: [
      { title: "Chatbot", url: "/admin/integracao/chatbot", icon: Plug, permission: "chatbot.view" },
      { title: "WhatsApp", url: "/admin/integracoes/whatsapp", icon: Smartphone, permission: "whatsapp.view" },
      { title: "E-mail", url: "/admin/integracoes/email", icon: Mail, permission: "settings.view" },
      { title: "API REST", url: "/admin/integracoes/api", icon: KeyRound, permission: "settings.view" },
    ],
  },
  { title: "Relatórios", url: "/admin/relatorios", icon: BarChart3, permission: "reports.view_basic" },
  { title: "Financeiro", url: "/admin/financeiro", icon: Landmark, permission: "finance.view" },
  { title: "Carteira da empresa", url: "/admin/carteira", icon: Wallet, permission: "wallet.company_view" },
  { title: "Sócios", url: "/admin/socios", icon: Handshake, permission: "partners.view" },
  { title: "Contas da empresa", url: "/admin/contas", icon: Receipt, permission: "expenses.view" },
  { title: "Minha Carteira", url: "/admin/minha-carteira", icon: WalletCards, permission: "wallet.own" },
  { title: "Meu investimento", url: "/admin/meu-investimento", icon: TrendingUp, permission: "partner.own" },
  { title: "Configurações", url: "/admin/configuracoes", icon: Settings, permission: "settings.view" },
];

interface BusinessSidebarProps {
  companySlug: string;
  companyName: string;
  companyId?: string;
  userRole: string;
  currentUser?: SupabaseUser | null;
  // Embed do Flow: esconde o trilho colapsado (só ícones). A sidebar só
  // aparece expandida, aberta pelo botão único "Menus" do BusinessLayout;
  // ao fechar, volta a ficar escondida em vez de virar trilho sobre o Flow.
  hideCollapsedRail?: boolean;
}

export function BusinessSidebar({ companySlug, companyName, companyId, userRole, currentUser, hideCollapsedRail = false }: BusinessSidebarProps) {
  const { state, isMobile, setOpenMobile } = useSidebar();
  // "collapsed" é estado do desktop. No celular a sidebar abre em Sheet e
  // precisa vir expandida: antes, na tela do Flow (embed, sidebar nasce
  // colapsada) o menu mobile mostrava só ícones e o submenu nem era
  // renderizado, então clicar no pai não abria as opções.
  const collapsed = state === "collapsed" && !isMobile;
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const closeMobileMenu = () => { if (isMobile) setOpenMobile(false); };
  const location = useLocation();
  const navigate = useNavigate();
  const { toast } = useToast();
  const [resolvedUser, setResolvedUser] = useState<SupabaseUser | null>(null);

  useEffect(() => {
    if (currentUser !== undefined) {
      setResolvedUser(currentUser);
      return;
    }

    let cancelled = false;
    supabase.auth.getUser().then(({ data }) => {
      if (!cancelled) setResolvedUser(data.user ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [currentUser]);

  const sidebarUser = currentUser !== undefined ? currentUser : resolvedUser;
  const { hasPermission, permissionCodes, loading: permissionsLoading, userRole: permissionUserRole } = usePermissions(companyId, sidebarUser);

  // "Minha Carteira" só aparece para quem é autônomo nesta empresa — não é
  // uma permissão finance.*, porque o autônomo vê só a própria carteira.
  const [isAutonomous, setIsAutonomous] = useState(false);
  const [isPartner, setIsPartner] = useState(false);
  const [isEmployee, setIsEmployee] = useState(false);
  const [ownershipStatus, setOwnershipStatus] = useState<string | null>(null);
  useEffect(() => {
    if (!companyId || !sidebarUser?.id) {
      setIsAutonomous(false);
      return;
    }
    let cancelled = false;
    // Sócio/investidor vê o painel dele (Meu investimento) pelo vínculo
    // de login ou e-mail cadastrado em Sócios — sem permissão finance.*.
    (supabase as any)
      .from("company_partners")
      .select("id,email,user_id")
      .eq("company_id", companyId)
      .eq("active", true)
      .then(({ data }: any) => {
        if (cancelled) return;
        const email = String(sidebarUser?.email || "").trim().toLowerCase();
        setIsPartner((data || []).some((p: any) =>
          p.user_id === sidebarUser?.id ||
          (p.email && String(p.email).trim().toLowerCase() === email)));
      });
    // Posse temporária: só Colaboradores até vincular o proprietário real.
    (supabase as any)
      .from("company_ownership_claims")
      .select("status")
      .eq("company_id", companyId)
      .maybeSingle()
      .then(({ data }: any) => { if (!cancelled) setOwnershipStatus(data?.status ?? null); });
    supabase
      .from("employees")
      .select("employee_type")
      .eq("company_id", companyId)
      .eq("user_id", sidebarUser.id)
      .maybeSingle()
      .then(({ data }) => {
        if (!cancelled) {
          setIsAutonomous((data as any)?.employee_type === "autonomo");
          setIsEmployee(Boolean(data));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [companyId, sidebarUser?.id]);

  const effectiveUserRole =
    userRole === 'owner' || userRole === 'admin'
      ? userRole
      : permissionUserRole || userRole;

  const currentPath = location.pathname;
  const { slug: routeSlug } = useParams<{ slug: string }>();
  const basePath = `/${routeSlug || companySlug}`;

  const isActive = (path: string) => {
    const full = `${basePath}${path}`;
    return currentPath === full || currentPath.startsWith(`${full}/`);
  };

  const getNavCls = (active: boolean) =>
    active
      ? "!bg-primary/20 !text-primary border-l-4 !border-l-primary font-semibold shadow-[inset_0_0_12px_rgba(0,200,255,0.08)]"
      : "border-l-4 border-l-transparent hover:bg-primary/10 hover:text-primary";

  const badges = useSidebarBadges(companyId, sidebarUser?.id);
  const renderBadge = (info?: BadgeInfo) => {
    if (!info || info.count <= 0) return null;
    const color = info.severity === "red" ? "bg-destructive text-destructive-foreground" : "bg-yellow-500 text-black";
    return (
      <span className={cn("ml-auto min-w-[20px] h-5 px-1.5 rounded-full text-[10px] font-bold flex items-center justify-center", color)}>
        {info.count > 99 ? "99+" : info.count}
      </span>
    );
  };

  const collapsedBadgeDot = (info?: BadgeInfo) => {
    if (!info || info.count <= 0) return null;
    const color = info.severity === "red" ? "bg-destructive" : "bg-yellow-500";
    return <span className={cn("absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full ring-2 ring-card", color)} />;
  };

  const handleLogout = async () => {
    try {
      await supabase.auth.signOut();
      toast({ title: "Logout realizado", description: "Até logo!" });
      navigate('/login');
    } catch (error) {
      console.error('Error signing out:', error);
    }
  };

  const canAccessPermission = (permission?: PermissionCode) => {
    if (!permission) return false;
    if (permission === 'wallet.own') return isAutonomous;
    if (permission === 'partner.own') return isPartner;
    if (permission === 'payslips.own') return isEmployee;
    if (effectiveUserRole === 'owner' || permissionCodes.has('*')) return true;

    // Configurações e Cupons ficam visíveis se o colaborador tiver alguma
    // permissão do respectivo módulo, sem exigir permissão de administração.
    // Menus agrupadores devem aparecer quando qualquer permissão interna
    // do módulo estiver liberada, e não apenas a permissão da primeira aba.
    if (permission === 'queue.view_panel') {
      return ['queue.view_panel','queue.call_next','bookings.view'].some(hasPermission);
    }
    if (permission === 'wallet.company_view') {
      return ['wallet.company_view','wallet.company_withdraw','wallet.company_configure','finance.view'].some(hasPermission);
    }
    if (permission === 'partners.view') {
      return ['partners.view','partners.manage','finance.view'].some(hasPermission);
    }
    if (permission === 'expenses.view') {
      return ['expenses.view','expenses.create','expenses.pay','finance.view'].some(hasPermission);
    }
    if (permission === 'settings.view') {
      return Array.from(permissionCodes).some((code) => code.startsWith('settings.'));
    }
    if (permission === 'coupons.view') {
      return Array.from(permissionCodes).some((code) => code.startsWith('coupons.'));
    }
    if (permission === 'schedules.view_establishment') {
      return Array.from(permissionCodes).some((code) => code.startsWith('schedules.'));
    }
    if (permission === 'services.view_services') {
      return Array.from(permissionCodes).some((code) => code.startsWith('services.'));
    }
    if (permission === 'hr.view') {
      return Array.from(permissionCodes).some((code) => code.startsWith('hr.'));
    }
    if (permission === 'schedules.view_establishment') {
      return Array.from(permissionCodes).some((code) => code.startsWith('schedules.'));
    }
    if (permission === 'services.view_services') {
      return Array.from(permissionCodes).some((code) => code.startsWith('services.'));
    }
    if (permission === 'hr.view') {
      return Array.from(permissionCodes).some((code) => code.startsWith('hr.'));
    }
    // Group headings are visible when at least one child capability is granted.
    if (permission === 'chatbot.view') {
      return ['chatbot.view', 'whatsapp.manage', 'marketing.view', 'bookings.view'].some(hasPermission);
    }
    if (permission === 'whatsapp.view') {
      return ['whatsapp.view', 'chatbot.view', ...Array.from(permissionCodes).filter((code) => code.startsWith('settings.'))].some(hasPermission);
    }

    return hasPermission(permission);
  };

  const temporaryOwnership = ownershipStatus === 'temporary' || ownershipStatus === 'awaiting_real_owner';
  // Menu sem permissão aparece com cadeado (pedido do Luis), em vez
  // de sumir: a pessoa sabe que existe e pede liberação ao gestor.
  // Quem decide é o servidor: as permissões vêm da RPC
  // get_my_company_permissions e cada tela/tabela tem RLS — destravar
  // o desenho no F12 não libera dado nenhum. Permissão parcial
  // (ex.: só visualizar agendamentos) libera o menu e as ações
  // continuam travadas na tela e no banco. Enquanto carrega, nada
  // de cadeado piscando para quem tem acesso.
  const permissionsPending = permissionsLoading && effectiveUserRole !== 'owner' && effectiveUserRole !== 'admin';
  const allowedMenuItems = temporaryOwnership
    ? menuItems.filter((item) => item.url === '/admin/colaboradores').map((item) => ({ ...item, title: 'Cadastrar proprietário', access: 'allowed' as const }))
    : permissionsPending
    ? []
    : annotateMenuAccess(menuItems, canAccessPermission);
  const lockedTitle = "Sem permissão — peça a liberação ao gestor da empresa";

  // Embed do Flow com a sidebar fechada/colapsada: nada de trilho de
  // ícones sobreposto ao menu do Flow — fica só o botão "Menus". No
  // celular `collapsed` é false e quem manda é a Sheet (fechada = fora
  // da tela); expandida, a sidebar aparece normalmente nos dois casos.
  if (hideCollapsedRail && collapsed) {
    return null;
  }

  return (
    <Sidebar collapsible="icon" collapsedWidth="4.5rem" className="border-r border-primary/20 h-screen sticky top-0 transition-all duration-700 ease-[cubic-bezier(0.4,0,0.2,1)]">
      <SidebarContent className="bg-card/30 backdrop-blur-sm border-r border-primary/20 min-h-0 overflow-hidden flex  transition-all duration-700 ease-[cubic-bezier(0.4,0,0.2,1)]">
        <div className="relative p-4 border-b border-primary/20 flex flex-col items-center justify-center h-14 max-[648px]:h-auto max-[648px]:min-h-14 flex-col shrink-0">
          <div className="absolute top-auto right-2 bottom-2 min-[649px]:top-2 min-[649px]:bottom-auto z-20">
            <SidebarTrigger className="h-7 w-7 text-foreground hover:bg-primary/10" />
          </div>
          {!collapsed ? (
            <div className="w-full pr-9 transition-all duration-500 opacity-100 scale-100">
              <BookingLogo showText={false} className="mb-2" />
              <h2 className="font-semibold text-gradient truncate">{companyName}</h2>
              <p className="text-sm text-muted-foreground capitalize">{effectiveUserRole}</p>
            </div>
          ) : (
            <div className="flex justify-center transition-all duration-500 opacity-100 scale-110"><BookingLogo showText={false} /></div>
          )}
        </div>

        <div className="overflow-y-auto flex-1 min-h-0 scrollbar-none">
          <SidebarGroup>
            <SidebarGroupLabel className={collapsed ? "sr-only" : "transition-opacity duration-500"}>Menu Principal</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu className={collapsed ? "flex flex-col items-center" : ""}>
                {permissionsPending && !temporaryOwnership && (
                  <p className="px-3 py-2 text-sm text-muted-foreground">{collapsed ? "…" : "Carregando permissões..."}</p>
                )}
                {allowedMenuItems.map((item) => {
                  const parentBadge = badges[item.title];
                  if (item.access === "locked") {
                    return (
                      <SidebarMenuItem key={item.title} className={collapsed ? "flex justify-center w-full" : ""}>
                        <SidebarMenuButton type="button" disabled aria-disabled="true" title={`${item.title} — ${lockedTitle}`} className={cn("relative flex items-center gap-3 px-3 py-2 rounded-lg border-l-4 border-l-transparent opacity-55 cursor-not-allowed", collapsed ? "justify-center group-data-[collapsible=icon]:!size-10 group-data-[collapsible=icon]:!p-0" : "w-full")}>
                          <span className="relative"><item.icon className="w-5 h-5 flex-shrink-0" />{collapsed && <Lock className="absolute -bottom-1 -right-1 w-3 h-3" />}</span>
                          {!collapsed && <><span className="flex-1 text-left">{item.title}</span><Lock className="w-4 h-4 flex-shrink-0" aria-label={lockedTitle} /></>}
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    );
                  }
                  if (item.children && item.children.length > 0) {
                    const childActive = item.children.some((c) => isActive(c.url));
                    const childrenBadgeTotal = item.children.reduce((sum, c) => sum + (badges[c.title]?.count ?? 0), parentBadge?.count ?? 0);
                    const childrenWorstSev = item.children.some((c) => badges[c.title]?.severity === "red") || parentBadge?.severity === "red" ? "red" : "yellow";
                    const groupBadge: BadgeInfo | undefined = childrenBadgeTotal > 0 ? { count: childrenBadgeTotal, severity: childrenWorstSev as "red" | "yellow" } : undefined;
                    return (
                      <Collapsible key={item.title} open={openGroups[item.title] ?? childActive} onOpenChange={(open) => setOpenGroups((prev) => ({ ...prev, [item.title]: open }))} className="w-full">
                        <SidebarMenuItem className={collapsed ? "flex justify-center w-full" : ""}>
                          <CollapsibleTrigger asChild>
                            <SidebarMenuButton isActive={childActive} className={cn("relative flex items-center gap-3 px-3 py-2 rounded-lg transition-all duration-300", collapsed ? "justify-center group-data-[collapsible=icon]:!size-10 group-data-[collapsible=icon]:!p-0" : "w-full", getNavCls(childActive))}>
                              <span className="relative"><item.icon className="w-5 h-5 flex-shrink-0" />{collapsed && collapsedBadgeDot(groupBadge)}</span>
                              {!collapsed && <><span className="flex-1 text-left transition-opacity duration-500">{item.title}</span>{renderBadge(groupBadge)}<ChevronDown className={cn("w-4 h-4 ml-1 transition-transform duration-300", (openGroups[item.title] ?? childActive) && "rotate-180")} /></>}
                            </SidebarMenuButton>
                          </CollapsibleTrigger>
                          {!collapsed && (
                            <CollapsibleContent className="w-full">
                              <div className="ml-6 mt-1 flex flex-col gap-1 border-l border-primary/20 pl-2">
                                {item.children.map((child) => {
                                  const childBadge = badges[child.title];
                                  if (child.access === "locked") {
                                    return (
                                      <span key={child.title} aria-disabled="true" title={`${child.title} — ${lockedTitle}`} className="flex items-center gap-2 px-3 py-1.5 rounded-md text-sm opacity-55 cursor-not-allowed border-l-4 border-l-transparent">
                                        <child.icon className="w-4 h-4" /><span className="flex-1">{child.title}</span><Lock className="w-3.5 h-3.5 flex-shrink-0" aria-label={lockedTitle} />
                                      </span>
                                    );
                                  }
                                  return (
                                    <NavLink key={child.title} onClick={closeMobileMenu} to={`${basePath}${child.url}`} className={({ isActive: navActive }) => `flex items-center gap-2 px-3 py-1.5 rounded-md text-sm transition-colors ${getNavCls(navActive || isActive(child.url))}`}>
                                      <child.icon className="w-4 h-4" /><span className="flex-1">{child.title}</span>{renderBadge(childBadge)}
                                    </NavLink>
                                  );
                                })}
                              </div>
                            </CollapsibleContent>
                          )}
                        </SidebarMenuItem>
                      </Collapsible>
                    );
                  }
                  const itemActive = isActive(item.url);
                  return (
                    <SidebarMenuItem key={item.title} className={collapsed ? "flex justify-center w-full" : ""}>
                      <SidebarMenuButton asChild isActive={itemActive} className={cn("relative flex items-center gap-3 px-3 py-2 rounded-lg transition-all duration-300", collapsed ? "justify-center group-data-[collapsible=icon]:!size-10 group-data-[collapsible=icon]:!p-0" : "w-full", getNavCls(itemActive))}>
                        <NavLink onClick={closeMobileMenu} to={`${basePath}${item.url}`}>
                          <span className="relative"><item.icon className="w-5 h-5 flex-shrink-0" />{collapsed && collapsedBadgeDot(parentBadge)}</span>
                          {!collapsed && <><span className="flex-1 transition-opacity duration-500">{item.title}</span>{renderBadge(parentBadge)}</>}
                        </NavLink>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </div>

        {/* No embed, o botão fixo "Menus" fica no canto inferior esquerdo
            por cima da sidebar expandida; o respiro extra embaixo evita
            que ele cubra Meu Perfil/Sair. */}
        <div className={`shrink-0 border-t border-primary/20 pt-2 ${hideCollapsedRail ? "pb-20" : "pb-2"}`}>
          <SidebarGroup>
            <SidebarGroupContent>
              <SidebarMenu>
                <SidebarMenuItem className={collapsed ? "flex justify-center w-full" : ""}>
                  <SidebarMenuButton asChild isActive={isActive("/admin/perfil")} className={cn("relative flex items-center gap-3 px-3 py-2 rounded-lg transition-all duration-300", collapsed ? "justify-center group-data-[collapsible=icon]:!size-10 group-data-[collapsible=icon]:!p-0" : "w-full", getNavCls(isActive("/admin/perfil")))}>
                    <NavLink onClick={closeMobileMenu} to={`${basePath}/admin/perfil`}>
                      <User className="w-5 h-5 flex-shrink-0" />
                      {!collapsed && <span className="flex-1">Meu Perfil</span>}
                    </NavLink>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem className={collapsed ? "flex justify-center w-full" : ""}>
                  <SidebarMenuButton
                    type="button"
                    onClick={handleLogout}
                    className={cn(
                      "relative flex items-center gap-3 px-3 py-2 rounded-lg transition-all duration-300 border-l-4 border-l-transparent hover:bg-destructive/10 hover:text-destructive",
                      collapsed ? "justify-center group-data-[collapsible=icon]:!size-10 group-data-[collapsible=icon]:!p-0" : "w-full"
                    )}
                  >
                    <LogOut className="w-5 h-5 flex-shrink-0" />
                    {!collapsed && <span className="flex-1 text-left">Sair</span>}
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </div>
      </SidebarContent>
    </Sidebar>
  );
}
