import { User as SupabaseUser } from '@supabase/supabase-js';
import { Calendar, Gift, LayoutDashboard, LogOut, User } from 'lucide-react';
import { Sidebar, SidebarContent, SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarTrigger, useSidebar } from '../ui/sidebar';
import { CompanyLogo } from '../CompanyLogo';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { Button } from '../ui/button';
import { useToast } from '@/hooks/use-toast';
import { supabase } from "@/lib/supabaseClient";
import { defaultClientAreaTheme, type ClientAreaTheme } from "@/lib/clientAreaTheme";

const clienteMenuItems = (t: ClientAreaTheme) => [
  { title: t.texts.menu_dashboard, url: '/client/dashboard', icon: LayoutDashboard },
  { title: t.texts.menu_bookings, url: '/client/agendamentos', icon: Calendar },
  { title: t.texts.menu_rewards, url: '/client/premios', icon: Gift },
  { title: t.texts.menu_profile, url: '/client/perfil', icon: User },
];

interface ClientSidebarProps {
  companySlug: string;
  companyName: string;
  companyId: string;
  companyLogoUrl?: string | null;
  userRole?: string;
  clientId?: string;
  clientName?: string | null;
  clientAvatarUrl?: string | null;
  currentUser?: SupabaseUser | null;
  className?: string;
  theme?: ClientAreaTheme;
  themeLogoUrl?: string | null;
}

export function ClientSidebar({ className, companySlug, companyName, companyId, companyLogoUrl, userRole, clientId, clientName, clientAvatarUrl, currentUser, theme, themeLogoUrl }: ClientSidebarProps) {
  const t = theme || defaultClientAreaTheme;
  const logoSrc = themeLogoUrl || companyLogoUrl || null;
  const { state } = useSidebar();
  const location = useLocation();
  const navigate = useNavigate();
  const { toast } = useToast();

  const currentPath = location.pathname;
  const basePath = `/${companySlug}`;

  const handleLogout = async () => {
    try {
      await supabase.auth.signOut();
      toast({
        title: "Logout realizado",
        description: "Até logo!",
      });
      navigate('/login');
    } catch (error) {
      console.error('Error signing out:', error);
    }
  };

  const filteredMenuItems = clienteMenuItems(t);

  return (
    <>
      <Sidebar
        data-client-sidebar="true"
        className={className || ""}
        collapsible="icon"
      >
        <SidebarContent className="h-full border-r" style={{ backgroundColor: t.sidebar_background_color, color: t.sidebar_foreground_color, borderColor: t.card_border_color }}>
          <div className="flex justify-end px-2 py-2 border-b border-primary/10">
            <SidebarTrigger className="shrink-0 text-foreground hover:bg-primary/10" />
          </div>
          <div className="py-3 flex justify-center items-center gap-3">
            {state === "collapsed" ? (
              <div className="w-10 h-10 rounded-xl bg-gradient-primary flex items-center justify-center text-white font-black overflow-hidden">
                {logoSrc ? (
                  <img
                    src={logoSrc}
                    alt={companyName}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  (companyName || "?").charAt(0).toUpperCase()
                )}
              </div>
            ) : (
              <div className="flex flex-col items-center gap-3 min-w-0 w-full px-2">
                {logoSrc ? (
                  <img src={logoSrc} alt={companyName} style={{ height: t.logo_height }} className="max-w-full object-contain" />
                ) : (
                  <CompanyLogo
                    companySlug={companySlug}
                    showText={false}
                    className="w-44 top-0 flex flex-col object-contain"
                  />
                )}
                {t.show_company_name && (
                  <div className="flex flex-col truncate">
                    <span className="font-black text-sm tracking-tight truncate uppercase" style={{ color: t.sidebar_foreground_color }}>
                      {companyName}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>

          <SidebarGroup className="px-3 py-6">
            {t.show_menu_label && (
            <SidebarGroupLabel
              className={
                state === "collapsed"
                  ? "flex gap-2 items-center justify-center"
                  : "px-3 mb-4 text-[10px] uppercase font-black tracking-[0.2em]"
              }
              style={{ color: t.muted_foreground_color }}
            >
              {t.menu_label}
            </SidebarGroupLabel>
            )}
            <SidebarGroupContent>
              <SidebarMenu className={state === "collapsed" ? "overflow-hidden flex flex-col gap-2 items-center justify-center" : "flex flex-col gap-2"}>
                {filteredMenuItems.map((item) => (
                  <SidebarMenuItem key={item.title}>
                    <SidebarMenuButton asChild tooltip={item.title}>
                      <NavLink
                        to={`${basePath}${item.url}`}
                        className="flex items-center gap-3 px-4 py-3 transition-all duration-300 group/item"
                        style={({ isActive }) => ({
                          borderRadius: t.menu_radius,
                          backgroundColor: isActive ? t.sidebar_active_background_color : "transparent",
                          color: isActive ? t.sidebar_active_foreground_color : t.sidebar_foreground_color,
                          border: `1px solid ${isActive ? t.card_border_color : "transparent"}`,
                        })}
                      >
                        <item.icon className="w-5 h-5 flex-shrink-0 transition-transform duration-300 group-hover/item:scale-110" />
                        {state !== "collapsed" && (
                          <span className="font-bold text-sm tracking-tight">{item.title}</span>
                        )}
                      </NavLink>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>

          <div className="overflow-hidden mt-auto p-4 border-t border-primary/10 bg-primary/5">
            <Button
              variant="ghost"
              size="sm"
              onClick={handleLogout}
              className="w-full justify-start gap-3 px-4 h-12 rounded-xl hover:bg-destructive/10 hover:text-destructive transition-colors group/logout"
            >
              <LogOut className="w-5 h-5 group-hover/logout:-translate-x-1 transition-transform" />
              {state !== "collapsed" && <span className="font-bold text-sm overflow-hidden">{t.texts.logout_label}</span>}
            </Button>
          </div>
        </SidebarContent>
      </Sidebar>
    </>
  );
}