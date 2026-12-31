import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Routes, Route } from "react-router-dom";
import { AuthProvider } from "@/contexts/AuthContext";
import { RequireBusinessAuth } from "@/components/business/RequireBusinessAuth";
import { RequireRole } from "@/components/business/RequireRole";
import { RequireSuperAdmin } from "@/components/admin/RequireSuperAdmin";
import LandingPage from "./pages/LandingPage";
import Policies from "./pages/Policies";
import EmailUnsubscribe from "./pages/EmailUnsubscribe";
import ApiDocs, { ENDPOINTS as API_ENDPOINTS } from "./pages/ApiDocs";
import ApiDocsSwagger from "./pages/ApiDocsSwagger";
import ApiAiIntegration from "./pages/ApiAiIntegration";
import ApiAiMarkdown from "./pages/ApiAiMarkdown";
import AdminLogin from "./pages/admin/Login";
import SuperAdminDashboard from "./pages/admin/SuperAdminDashboard";
import SuperAdminInstances from "./pages/super-admin/Instances";
import SuperAdminPlans from "./pages/super-admin/Plans";
import SubscriptionCoupons from "./pages/super-admin/SubscriptionCoupons";
import SuperAdminSettings from "./pages/super-admin/Settings";
import SuperAdminFeatureRegistry from "./pages/super-admin/FeatureRegistry";
import SuperAdminReleaseNotes from "./pages/super-admin/ReleaseNotes";
import SuperAdminGateways from "./pages/super-admin/Gateways";
import CreateCompany from "./pages/admin/CreateCompany";
import SignUp from "./pages/SignUp";
import SignupPending from "./pages/SignupPending";
import BusinessLogin from "./pages/business/Login";
import CompanyLoginEntry from "./pages/business/CompanyLoginEntry";
import ResetPassword from "./pages/ResetPassword";
import ResetOwnerPassword from "./pages/ResetOwnerPassword";
import ActivateOwner from "./pages/ActivateOwner";
import CompanyLandingPage from "./pages/company/[slug]";
import BusinessDashboard from "./pages/business/Dashboard";
import BusinessBookings from "./pages/business/Bookings";
import BusinessServices from "./pages/business/Services";
import BusinessCoupons from "./pages/business/Coupons";
import BusinessEmployees from "./pages/business/Employees";
import OrganizationalStructure from "./pages/business/OrganizationalStructure";
import BusinessClients from "./pages/business/Clients";
import BusinessReports from "./pages/business/Reports";
import BusinessFinance from "./pages/business/Finance";
import BusinessCompanyWallet from "./pages/business/CompanyWallet";
import BusinessPartners from "./pages/business/Partners";
import BusinessCompanyBills from "./pages/business/CompanyBills";
import BusinessPartnerWallet from "./pages/business/PartnerWallet";
import BusinessAutonomousWallet from "./pages/business/AutonomousWallet";
import BusinessSettings from "./pages/business/Settings";
import BillingManagement from "./pages/business/BillingManagement";
import BusinessProfile from "./pages/business/Profile";
import ChatbotIntegracao from "./pages/business/chatbot/Integracao";
import ChatbotZailomFlow from "./pages/business/chatbot/ZailomFlow";
import IntegracaoWhatsApp from "./pages/business/integracoes/WhatsApp";
import IntegracaoEmail from "./pages/business/integracoes/Email";
import IntegracaoApiKeys from "./pages/business/integracoes/ApiKeys";
import AutomacoesDisparos from "./pages/business/automacoes/Disparos";
import AutomacoesEmailMarketing from "./pages/business/automacoes/EmailMarketing";
import AutomacoesGatilhos from "./pages/business/automacoes/Gatilhos";
import BusinessSchedule from "./pages/business/Schedule";
import BusinessRealocacao from "./pages/business/Realocacao";
import BusinessSolicitacoes from "./pages/business/Solicitacoes";
import BusinessNotifications from "./pages/business/Notifications";
import BusinessChat from "./pages/business/Chat";
import BusinessMarketing from "./pages/business/Marketing";
import HumanResources from "./pages/business/HumanResources";
import HrPayrollSettings from "./pages/business/HrPayrollSettings";
import HrTimeClock from "./pages/business/HrTimeClock";
import HrPayrollRuns from "./pages/business/HrPayrollRuns";
import HrEsocial from "./pages/business/HrEsocial";
import MyPayslips from "./pages/business/MyPayslips";
import TimeClockKiosk from "./pages/business/TimeClockKiosk";
import HrDocuments from "./pages/business/HrDocuments";
import HrEvaluations from "./pages/business/HrEvaluations";
import HrHistory from "./pages/business/HrHistory";
import ClientBooking from "./pages/client/Booking";
import ClientLogin from "./pages/client/Login";
import ClientSignup from "./pages/client/Signup";
import ClientBookings from "./pages/client/Bookings";
import ClientProfile from "./pages/client/Profile";
import ClientDashboard from "./pages/client/Dashboard";
import ClientRewards from "./pages/client/Rewards";
import ConfirmLink from "./pages/client/ConfirmLink";
import ConfirmProcedure from "./pages/client/ConfirmProcedure";
import CallPanel from "./pages/business/CallPanel";
import SetPassword from "./pages/client/SetPassword";
import ConfirmOwnerCompany from "./pages/business/ConfirmOwnerCompany";
import NotFound from "./pages/NotFound";
import { CompanyAwareRouter } from "@/components/CompanyAwareRouter";

// Voltar de outra janela/site NÃO recarrega informações da página.
// Tempo real fica só nos badges (sino, Agendamentos, Solicitações,
// Notificações e Bate-papo), via subscriptions próprias deles.
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      gcTime: 10 * 60_000,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  },
});

const App = () => (
  <QueryClientProvider client={queryClient}>
    <AuthProvider>
      <TooltipProvider>
        <Toaster />
        <Sonner />
        <CompanyAwareRouter>
          <Routes>
            <Route path="/" element={<LandingPage />} />
            <Route path="/api-docs" element={<ApiDocs />} />
            <Route path="/api-docs/introduction" element={<ApiDocs />} />
            <Route path="/api-docs/endpoint/*" element={<ApiDocs />} />
            <Route path="/api-docs/ai-integration" element={<ApiAiIntegration />} />
            <Route path="/api-docs/ai-integration/markdown" element={<ApiAiMarkdown />} />
            <Route path="/api-docs/swagger" element={<ApiDocsSwagger endpoints={API_ENDPOINTS} />} />
            <Route path="/api-reference" element={<ApiDocs />} />
            <Route path="/politicas/:type" element={<Policies />} />
            <Route path="/descadastro-email" element={<EmailUnsubscribe />} />
            <Route path="/signup" element={<SignUp />} />
            <Route path="/signup/aguardando/:companyId" element={<SignupPending />} />
            <Route path="/login" element={<CompanyLoginEntry />} />
            <Route path="/reset-password" element={<ResetPassword />} />
            <Route path="/reset-owner-password" element={<ResetOwnerPassword />} />
            <Route path="/ativar-proprietario" element={<ActivateOwner />} />
            <Route path="/:slug/admin/login" element={<BusinessLogin />} />
            <Route path="/:slug/login" element={<BusinessLogin />} />
            <Route path="/super-admin/login" element={<AdminLogin />} />
            <Route path="/super-admin/painel" element={<RequireSuperAdmin><SuperAdminDashboard /></RequireSuperAdmin>} />
            <Route path="/super-admin/empresas" element={<RequireSuperAdmin><SuperAdminDashboard /></RequireSuperAdmin>} />
            <Route path="/super-admin/instancias" element={<RequireSuperAdmin><SuperAdminInstances /></RequireSuperAdmin>} />
            <Route path="/super-admin/planos" element={<RequireSuperAdmin><SuperAdminPlans /></RequireSuperAdmin>} />
            <Route path="/super-admin/cupons" element={<RequireSuperAdmin><SubscriptionCoupons /></RequireSuperAdmin>} />
            <Route path="/super-admin/configuracoes" element={<RequireSuperAdmin><SuperAdminSettings /></RequireSuperAdmin>} />
            <Route path="/super-admin/features" element={<RequireSuperAdmin><SuperAdminFeatureRegistry /></RequireSuperAdmin>} />
            <Route path="/super-admin/release-notes" element={<RequireSuperAdmin><SuperAdminReleaseNotes /></RequireSuperAdmin>} />
            <Route path="/super-admin/gateways" element={<RequireSuperAdmin><SuperAdminGateways /></RequireSuperAdmin>} />
            <Route path="/super-admin/add-company" element={<RequireSuperAdmin><CreateCompany /></RequireSuperAdmin>} />
            <Route path="/:slug/admin/dashboard" element={<RequireBusinessAuth><BusinessDashboard /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/agendamentos" element={<RequireBusinessAuth><BusinessBookings /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/painel-chamadas" element={<RequireBusinessAuth><CallPanel /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/clientes" element={<RequireBusinessAuth><BusinessClients /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/relatorios" element={<RequireBusinessAuth><BusinessReports /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/financeiro" element={<RequireBusinessAuth><BusinessFinance /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/carteira" element={<RequireBusinessAuth><BusinessCompanyWallet /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/contas" element={<RequireBusinessAuth><BusinessCompanyBills /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/socios" element={<RequireBusinessAuth><BusinessPartners /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/meu-investimento" element={<RequireBusinessAuth><BusinessPartnerWallet /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/minha-carteira" element={<RequireBusinessAuth><BusinessAutonomousWallet /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/realocacao" element={<RequireBusinessAuth><RequireRole allow={['owner','manager','supervisor']}><BusinessRealocacao /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/servicos" element={<RequireBusinessAuth><BusinessServices /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/cupons" element={<RequireBusinessAuth><BusinessCoupons /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/colaboradores" element={<RequireBusinessAuth><RequireRole allow={['owner','manager','supervisor']}><BusinessEmployees /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/estrutura-organizacional" element={<RequireBusinessAuth><OrganizationalStructure /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/recursos-humanos" element={<RequireBusinessAuth><HumanResources /></RequireBusinessAuth>} />
            <Route
              path="/:slug/admin/recursos-humanos/folha"
              element={
                <RequireBusinessAuth>
                  <HrPayrollSettings />
                </RequireBusinessAuth>
              }
            />
            <Route path="/:slug/admin/recursos-humanos/documentos" element={<RequireBusinessAuth><HrDocuments /></RequireBusinessAuth>} />
            <Route
              path="/:slug/admin/recursos-humanos/ponto"
              element={
                <RequireBusinessAuth>
                  <HrTimeClock />
                </RequireBusinessAuth>
              }
            />
            <Route path="/:slug/admin/recursos-humanos/holerites" element={<RequireBusinessAuth><HrPayrollRuns /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/recursos-humanos/esocial" element={<RequireBusinessAuth><HrEsocial /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/meus-holerites" element={<RequireBusinessAuth><MyPayslips /></RequireBusinessAuth>} />
            <Route path="/:slug/ponto" element={<TimeClockKiosk />} />
            <Route path="/:slug/admin/recursos-humanos/avaliacoes" element={<RequireBusinessAuth><HrEvaluations /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/recursos-humanos/historico" element={<RequireBusinessAuth><HrHistory /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/configuracoes" element={<RequireBusinessAuth><RequireRole allow={['owner','manager']}><BusinessSettings /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/billing" element={<RequireBusinessAuth><BillingManagement /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/perfil" element={<RequireBusinessAuth><BusinessProfile /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/chatbot" element={<RequireBusinessAuth><RequireRole allow={['owner','manager']}><ChatbotIntegracao /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/chatbot/integracao" element={<RequireBusinessAuth><RequireRole allow={['owner','manager']}><ChatbotIntegracao /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/integracao/chatbot" element={<RequireBusinessAuth><RequireRole allow={['owner','manager']}><ChatbotIntegracao /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/chatbot/talkmap" element={<RequireBusinessAuth><RequireRole allow={['owner','manager']}><ChatbotZailomFlow /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/chatbot/talkmap/*" element={<RequireBusinessAuth><RequireRole allow={['owner','manager']}><ChatbotZailomFlow /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/automacoes/chatbot/zailom-flow" element={<RequireBusinessAuth><RequireRole allow={['owner','manager']}><ChatbotZailomFlow /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/automacoes/chatbot/zailom-flow/*" element={<RequireBusinessAuth><RequireRole allow={['owner','manager']}><ChatbotZailomFlow /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/integracoes/whatsapp" element={<RequireBusinessAuth><RequireRole allow={['owner','manager']}><IntegracaoWhatsApp /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/integracoes/email" element={<RequireBusinessAuth><RequireRole allow={['owner','manager']}><IntegracaoEmail /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/integracoes/api" element={<RequireBusinessAuth><RequireRole allow={['owner','manager']}><IntegracaoApiKeys /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/automacoes/disparos" element={<RequireBusinessAuth><RequireRole allow={['owner','manager']}><AutomacoesDisparos /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/automacoes/email-marketing" element={<RequireBusinessAuth><RequireRole allow={['owner','manager']}><AutomacoesEmailMarketing /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/automacoes/gatilhos" element={<RequireBusinessAuth><RequireRole allow={['owner','manager']}><AutomacoesGatilhos /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/horarios" element={<RequireBusinessAuth><BusinessSchedule /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/solicitacoes" element={<RequireBusinessAuth><BusinessSolicitacoes /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/notificacoes" element={<RequireBusinessAuth><BusinessNotifications /></RequireBusinessAuth>} />
            <Route path="/:slug/admin/bate-papo" element={<RequireBusinessAuth><RequireRole allow={['owner','manager','supervisor','rh','marketing']}><BusinessChat /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/marketing/leads" element={<RequireBusinessAuth><RequireRole allow={['owner','manager','rh','marketing','designer']}><BusinessMarketing /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug/admin/marketing" element={<RequireBusinessAuth><RequireRole allow={['owner','manager','rh','marketing','designer']}><BusinessMarketing /></RequireRole></RequireBusinessAuth>} />
            <Route path="/:slug" element={<CompanyLandingPage />} />
            <Route path="/:slug/politicas/:type" element={<Policies />} />
            <Route path="/:slug/agendar" element={<ClientBooking />} />
            <Route path="/:slug/entrar" element={<ClientLogin />} />
            <Route path="/:slug/cadastro" element={<ClientSignup />} />
            <Route path="/:slug/agendamentos" element={<ClientBookings />} />
            <Route path="/confirmar-vincular" element={<ConfirmLink />} />
            <Route path="/:slug/confirmar-procedimento/:token" element={<ConfirmProcedure />} />
            <Route path="/confirmar-empresa" element={<ConfirmOwnerCompany />} />
            <Route path="/:slug/criar-senha" element={<SetPassword />} />
            <Route path="/:slug/client/dashboard" element={<ClientDashboard />} />
            <Route path="/:slug/client/premios" element={<ClientRewards />} />
            <Route path="/:slug/client/perfil" element={<ClientProfile />} />
            <Route path="/:slug/client/agendamentos" element={<ClientBookings />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </CompanyAwareRouter>
      </TooltipProvider>
    </AuthProvider>
  </QueryClientProvider>
);

export default App;
