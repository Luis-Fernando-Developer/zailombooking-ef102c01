import { Link, useLocation } from "react-router-dom";
import { Banknote, CalendarClock, Landmark, LayoutGrid, ReceiptText } from "lucide-react";
import { usePermissions } from "@/hooks/use-permissions";
import { cn } from "@/lib/utils";

// Abas de Recursos Humanos (21/12/2026): Folha/Salários, Holerites,
// eSocial e Ponto saíram da sidebar e vivem aqui dentro. As rotas
// continuam as mesmas; cada página renderiza esta barra com a aba
// certa ativa. Aba só aparece para quem tem acesso à área (mesma
// regra de canView/canManage de cada página); owner/admin vê tudo.
interface HrTabsProps {
  companySlug: string;
  companyId?: string;
  currentUser?: unknown;
  isAdministrator?: boolean;
}

export function HrTabs({ companySlug, companyId, currentUser, isAdministrator }: HrTabsProps) {
  const location = useLocation();
  const { hasPermission, loading } = usePermissions(companyId, currentUser as never);
  const base = `/${companySlug}/admin/recursos-humanos`;

  const tabs = [
    {
      title: "Visão geral",
      path: base,
      icon: LayoutGrid,
      visible: isAdministrator || hasPermission("hr.view"),
    },
    {
      title: "Folha / Salários",
      path: `${base}/folha`,
      icon: Banknote,
      visible:
        isAdministrator || hasPermission("hr.manage_employees") || hasPermission("hr.view"),
    },
    {
      title: "Holerites",
      path: `${base}/holerites`,
      icon: ReceiptText,
      visible:
        isAdministrator ||
        hasPermission("hr.manage_payslips") ||
        hasPermission("hr.manage_employees") ||
        hasPermission("hr.view"),
    },
    {
      title: "eSocial",
      path: `${base}/esocial`,
      icon: Landmark,
      visible:
        isAdministrator ||
        hasPermission("hr.manage_payslips") ||
        hasPermission("hr.manage_employees"),
    },
    {
      title: "Ponto",
      path: `${base}/ponto`,
      icon: CalendarClock,
      visible:
        isAdministrator || hasPermission("hr.view") || hasPermission("hr.manage_attendance"),
    },
  ].filter((tab) => tab.visible);

  if (loading && !isAdministrator) return null;
  if (tabs.length <= 1) return null;

  const isActive = (path: string) =>
    path === base
      ? location.pathname === base
      : location.pathname === path || location.pathname.startsWith(`${path}/`);

  return (
    <nav
      aria-label="Áreas de Recursos Humanos"
      className="-mx-1 flex max-w-full gap-1 overflow-x-auto px-1 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {tabs.map((tab) => {
        const active = isActive(tab.path);
        return (
          <Link
            key={tab.path}
            to={tab.path}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-3.5 py-2 text-sm transition-colors",
              active
                ? "border-primary bg-primary/15 font-semibold text-primary"
                : "border-border text-muted-foreground hover:border-primary/50 hover:text-foreground",
            )}
          >
            <tab.icon className="h-4 w-4 shrink-0" />
            {tab.title}
          </Link>
        );
      })}
    </nav>
  );
}
