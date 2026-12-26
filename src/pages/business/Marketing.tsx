import { useEffect, useState } from "react";
import { useParams, Navigate } from "react-router-dom";
import type { User } from "@supabase/supabase-js";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { supabase } from "@/lib/supabaseClient";
import { Image, Megaphone, CheckSquare, History, Users } from "lucide-react";
import { MaterialsTab } from "@/components/business/marketing/MaterialsTab";
import { CampaignsTab } from "@/components/business/marketing/CampaignsTab";
import { ApprovalsTab } from "@/components/business/marketing/ApprovalsTab";
import { LeadsTab } from "@/components/business/marketing/LeadsTab";
import { HistoryTab } from "@/components/business/marketing/HistoryTab";
import { usePermissions } from "@/hooks/use-permissions";


export default function BusinessMarketing() {
  const { slug } = useParams<{ slug: string }>(); const wantsLeads=window.location.pathname.endsWith("/marketing/leads");
  const [loading, setLoading] = useState(true);
  const [company, setCompany] = useState<{ id: string; name: string; slug: string } | null>(null);
  const [role, setRole] = useState<string>('guest');
  const [authUser, setAuthUser] = useState<User | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const { data: { user } } = await supabase.auth.getUser();
        setAuthUser(user);

        const { data: c } = await supabase.from('companies').select('id,name,slug,owner_email').eq('slug', slug).single();
        if (!c) return;
        setCompany({ id: c.id, name: c.name, slug: c.slug });
        if (user && c.owner_email?.toLowerCase() === user.email?.toLowerCase()) {
          setRole('owner');
        } else if (user) {
          const { data: emp } = await supabase.from('employees').select('role').eq('company_id', c.id).eq('user_id', user.id).maybeSingle();
          setRole(emp?.role || 'employee');
        }
      } finally { setLoading(false); }
    })();
  }, [slug]);

  const { hasPermission, loading: permissionsLoading } = usePermissions(company?.id, authUser);

  if (loading || permissionsLoading) {
    return <div className="flex items-center justify-center min-h-screen"><div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-primary" /></div>;
  }

  if (!company) return <Navigate to="/" replace />;

  const canEdit = hasPermission('marketing.create') || hasPermission('marketing.edit');
  const canApprove = hasPermission('marketing.approve');

  const canSeeLeads = role==='owner' || hasPermission('marketing.view');
  const canSeeMaterials = hasPermission('marketing.view_materials');
  const canSeeCampaigns = hasPermission('marketing.view_campaigns');
  const canSeeApprovals = hasPermission('marketing.view_approvals');
  const canSeeHistory = hasPermission('marketing.view_history');
  const visibleTabs = [canSeeLeads,canSeeMaterials, canSeeCampaigns, canSeeApprovals, canSeeHistory].filter(Boolean).length;

  if (visibleTabs === 0) {
    return (
      <BusinessLayout companySlug={company.slug} companyName={company.name} companyId={company.id} userRole={role}>
        <div className="flex items-center justify-center min-h-[60vh]">
          <div className="text-center">
            <h2 className="text-2xl font-bold text-destructive">Acesso Negado</h2>
            <p className="text-muted-foreground mt-2">Você não possui nenhuma permissão de acesso às abas de Marketing.</p>
          </div>
        </div>
      </BusinessLayout>
    );
  }

  const defaultTab = wantsLeads&&canSeeLeads?'leads':canSeeMaterials
    ? 'materials'
    : canSeeCampaigns
    ? 'campaigns'
    : canSeeApprovals
    ? 'approvals'
    : 'history';

  return (
    <BusinessLayout companySlug={company.slug} companyName={company.name} companyId={company.id} userRole={role}>
      <div className="space-y-6 px-4 sm:px-10 w-full min-w-0 py-8">
        <div>
          <h1 className="text-3xl font-bold text-gradient">Marketing</h1>
          <p className="text-muted-foreground mt-2">Biblioteca de materiais, campanhas, aprovações e auditoria.</p>
        </div>

        <Tabs defaultValue={defaultTab} className="w-full">
          <TabsList className="grid h-auto w-full grid-cols-3 gap-1 sm:grid-cols-5">
            {canSeeLeads && <TabsTrigger value="leads" className="min-w-0 gap-1 px-1 text-xs sm:gap-2 sm:px-3 sm:text-sm [&>svg]:hidden sm:[&>svg]:block"><Users className="w-4 h-4" />Leads</TabsTrigger>}
            {canSeeMaterials && <TabsTrigger value="materials" className="min-w-0 gap-1 px-1 text-xs sm:gap-2 sm:px-3 sm:text-sm [&>svg]:hidden sm:[&>svg]:block"><Image className="w-4 h-4" />Materiais</TabsTrigger>}
            {canSeeCampaigns && <TabsTrigger value="campaigns" className="min-w-0 gap-1 px-1 text-xs sm:gap-2 sm:px-3 sm:text-sm [&>svg]:hidden sm:[&>svg]:block"><Megaphone className="w-4 h-4" />Campanhas</TabsTrigger>}
            {canSeeApprovals && <TabsTrigger value="approvals" className="min-w-0 gap-1 px-1 text-xs sm:gap-2 sm:px-3 sm:text-sm [&>svg]:hidden sm:[&>svg]:block"><CheckSquare className="w-4 h-4" />Aprovações</TabsTrigger>}
            {canSeeHistory && <TabsTrigger value="history" className="min-w-0 gap-1 px-1 text-xs sm:gap-2 sm:px-3 sm:text-sm [&>svg]:hidden sm:[&>svg]:block"><History className="w-4 h-4" />Histórico</TabsTrigger>}
          </TabsList>

          {canSeeLeads && <TabsContent value="leads" className="mt-6"><LeadsTab companyId={company.id} /></TabsContent>}
          {canSeeMaterials && <TabsContent value="materials" className="mt-6"><MaterialsTab companyId={company.id} canEdit={canEdit} /></TabsContent>}
          {canSeeCampaigns && <TabsContent value="campaigns" className="mt-6"><CampaignsTab companyId={company.id} canEdit={canEdit} /></TabsContent>}
          {canSeeApprovals && <TabsContent value="approvals" className="mt-6"><ApprovalsTab companyId={company.id} role={role} canApprove={canApprove} /></TabsContent>}
          {canSeeHistory && <TabsContent value="history" className="mt-6"><HistoryTab companyId={company.id} /></TabsContent>}
        </Tabs>
      </div>
    </BusinessLayout>
  );
}
