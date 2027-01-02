import { useState, useEffect } from "react";
import type { User } from "@supabase/supabase-js";
import { useParams, useNavigate, useSearchParams } from "react-router-dom";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  ArrowLeft,
  CreditCard,
  FileText,
  Package,
  Loader2,
  Download,
  ExternalLink,
  Check,
  MessageSquare,
  CalendarClock,
  QrCode,
  Copy,
} from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import { PixQrCode } from "@/components/booking/PixQrCode";
import { EmailAddonCard } from "@/components/business/EmailAddonCard";
import { usePermissions } from "@/hooks/use-permissions";
import { useToast } from "@/hooks/use-toast";
import {
  calculateSubscriptionChange,
  formatBRL,
  periodLabel,
  planPricesFromRow,
  type BillingPeriod,
} from "@/lib/proration";
import {
  fetchPlanQuotaUsage,
  type PlanQuotaUsage,
} from "@/hooks/usePlanLimits";

/** Preço do plano no ciclo, direto da linha de subscription_plans. */
function priceOfPlan(plan: Plan | undefined, period: string): number {
  if (!plan) return 0;
  if (period === "annual") return Number(plan.annual_price) || 0;
  if (period === "quarterly") return Number(plan.quarterly_price) || 0;
  return Number(plan.monthly_price) || 0;
}

type Plan = {
  id: string;
  name: string;
  monthly_price: number;
  quarterly_price: number;
  annual_price: number;
  builder_tier: string;
  features: any;
};

type Subscription = {
  id: string;
  company_id: string;
  plan_id: string;
  billing_period: string;
  status: string;
  billing_status?: string | null;
  paid_until?: string | null;
  original_price: number;
  next_billing_date: string | null;
  pending_plan_change: any;
  current_payment_method_id: string | null;
  asaas_subscription_id: string | null;
  subscription_plans: Plan;
};

type PaymentMethod = {
  id: string;
  type: string;
  brand: string | null;
  last_digits: string | null;
  display_label: string | null;
  is_default: boolean;
  is_active: boolean;
};

type Invoice = {
  id: string;
  amount: number;
  status: string;
  billing_type: string | null;
  due_date: string;
  paid_at: string | null;
  invoice_url: string | null;
  bank_slip_url: string | null;
  description: string | null;
  pix_payload?: string | null;
  pix_qr_code?: string | null;
  kind?: string | null;
};

type Limits = {
  max_employees: number | null;
  max_services: number | null;
  max_bookings_month: number | null;
  max_chatbots: number | null;
  max_chatbot_messages: number | null;
  max_integrations: number | null;
  max_whatsapp_instances: number | null;
  features: any;
};

export default function BillingManagement() {
  const { slug } = useParams<{ slug: string }>();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get("tab") || "plan";
  const { toast } = useToast();

  const [loading, setLoading] = useState(true);
  const [company, setCompany] = useState<any>(null);
  const [subscription, setSubscription] =
    useState<Subscription | null>(null);
  const [allPlans, setAllPlans] = useState<Plan[]>([]);
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [limits, setLimits] = useState<Limits | null>(null);
  // Cotas de todos os recursos numa chamada só (plan_quota_usage).
  // null = RPC ausente/falhou: os cards caem no caminho antigo.
  const [quotaUsage, setQuotaUsage] = useState<PlanQuotaUsage[] | null>(null);

  const [changePlanOpen, setChangePlanOpen] = useState(false);
  const [selectedPlan, setSelectedPlan] = useState<string>("");
  const [selectedPeriod, setSelectedPeriod] =
    useState<string>("monthly");
  const [busy, setBusy] = useState(false);
  const [authUser, setAuthUser] = useState<User | null>(null);
  const { hasPermission, userRole, loading: permissionsLoading } = usePermissions(company?.id, authUser);
  const canManageSubscription = userRole === "owner" || hasPermission("subscription.manage");

  const [pixInvoice, setPixInvoice] =
    useState<Invoice | null>(null);

  const [docPrompt, setDocPrompt] = useState<{
    invoice: Invoice;
    billingType: "PIX" | "BOLETO";
  } | null>(null);

  const [docValue, setDocValue] = useState("");

  const [addCardOpen, setAddCardOpen] = useState(false);

  const [card, setCard] = useState({
    holderName: "",
    number: "",
    expiryMonth: "",
    expiryYear: "",
    ccv: "",
    cpfCnpj: "",
    postalCode: "",
    addressNumber: "",
    phone: "",
    email: "",
  });

  useEffect(() => {
    fetchAll();
  }, [slug]);

  // "Regularizar pagamento" abre direto a fatura vencida pagavel.
  useEffect(() => {
    if (searchParams.get("regularize") !== "1" || loading) return;
    const open = [...invoices]
      .filter((i) => ["pending", "overdue"].includes(String(i.status).toLowerCase()))
      .sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)))[0];
    if (open?.pix_payload) setPixInvoice(open);
    const next = new URLSearchParams(searchParams);
    next.delete("regularize");
    // Sem PIX pronto, mostra a fatura na lista (botao Gerar cobranca).
    if (open && !open.pix_payload) next.set("tab", "invoices");
    setSearchParams(next, { replace: true });
  }, [invoices, loading]);

  /**
   * Somente estes estados representam uma invoice
   * que ainda pode ser paga.
   */
  function isInvoicePayable(status: string) {
    return ["pending", "overdue", "processing"].includes(
      String(status || "").toLowerCase()
    );
  }

  async function fetchAll() {
    setLoading(true);

    try {
      const {
        data: { user },
        error: authError,
      } = await supabase.auth.getUser();

      if (authError) throw authError;
      if (!user) throw new Error("Usuário não autenticado.");

      setAuthUser(user);

      const { data: comp } = await supabase
        .from("companies")
        .select("*")
        .eq("slug", slug)
        .single();

      if (!comp) return;

      setCompany(comp);

      // Webhook perdido nao esconde fatura vencida: concilia com o
      // Asaas (e cria a do ciclo vencido se faltar) antes de listar.
      // invoke nao lanca em erro HTTP: sem checar o retorno, a falha
      // some e a fatura vencida simplesmente nao aparece.
      try {
        const { data: syncData, error: syncError } =
          await supabase.functions.invoke("asaas-change-plan", {
            body: { action: "sync_invoices", company_id: comp.id },
          });
        const syncFail =
          syncError?.message ||
          (syncData as any)?.error ||
          ((syncData as any)?.sync_errors?.length
            ? (syncData as any).sync_errors.join("; ")
            : null);
        if (syncFail) {
          console.error("[BillingManagement] sync_invoices:", syncFail);
          toast({
            title: "Não foi possível sincronizar a fatura",
            description:
              "A fatura vencida pode não aparecer. Tente recarregar; se continuar, avise o suporte.",
            variant: "destructive",
          });
        }
      } catch (e: any) {
        console.error("[BillingManagement] sync_invoices:", e);
        toast({
          title: "Não foi possível sincronizar a fatura",
          description:
            "A fatura vencida pode não aparecer. Tente recarregar; se continuar, avise o suporte.",
          variant: "destructive",
        });
      }

      const [
        { data: sub },
        { data: plans },
        { data: pm },
        { data: inv },
        quotas,
      ] = await Promise.all([
        supabase
          .from("company_subscriptions")
          .select("*, subscription_plans(*)")
          .eq("company_id", comp.id)
          .maybeSingle(),

        supabase
          .from("subscription_plans")
          .select("*")
          .eq("is_active", true)
          .order("monthly_price"),

        supabase
          .from("company_payment_methods")
          .select("*")
          .eq("company_id", comp.id)
          .eq("is_active", true),

        supabase
          .from("company_invoices")
          .select("*")
          .eq("company_id", comp.id)
          .order("due_date", { ascending: false })
          .limit(50),

        fetchPlanQuotaUsage(comp.id),
      ]);

      setQuotaUsage(quotas);

      setSubscription(sub as any);
      setAllPlans((plans as any) || []);
      setMethods((pm as any) || []);
      setInvoices((inv as any) || []);

      const currentPlanName =
        sub?.subscription_plans?.name?.toLowerCase() ||
        "starter";

      const planResourceLimits: Record<string, Limits> = {
        starter: {
          max_bookings_month: 200,
          max_employees: 1,
          max_services: 5,
          max_chatbots: 1,
          max_whatsapp_instances: 1,
          max_chatbot_messages: 700,
          max_integrations: 1,
          features: {
            support: "Email",
          },
        },

        professional: {
          max_bookings_month: 700,
          max_employees: 5,
          max_services: 12,
          max_chatbots: 3,
          max_whatsapp_instances: 3,
          max_chatbot_messages: 5000,
          max_integrations: 1,
          features: {
            support: "Prioritário",
            reports: "Avançados",
          },
        },

        enterprise: {
          max_bookings_month: -1,
          max_employees: -1,
          max_services: -1,
          max_chatbots: -1,
          max_whatsapp_instances: -1,
          max_chatbot_messages: -1,
          max_integrations: -1,
          features: {
            support: "Suporte prioritário",
            api: "Completa",
          },
        },
      };

      setLimits(
        planResourceLimits[currentPlanName] ||
          planResourceLimits.starter
      );

      if (sub) {
        setSelectedPlan(sub.plan_id);
        setSelectedPeriod(
          sub.billing_period || "monthly"
        );
      }
    } catch (e: any) {
      console.error(e);

      toast({
        title: "Erro ao carregar dados",
        description: e.message,
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  }

  async function callFn(name: string, body: any) {
    const { data, error } =
      await supabase.functions.invoke(name, {
        body,
      });

    if (error) {
      throw new Error(error.message);
    }

    if ((data as any)?.error) {
      throw new Error((data as any).error);
    }

    return data;
  }

  /**
   * Notificação específica de assinatura.
   *
   * IMPORTANTE:
   * Não utiliza notify-booking-event.
   *
   * Essa função é best-effort:
   * se o WhatsApp falhar, a cobrança continua normalmente.
   */
  async function notifySubscriptionEvent(
    invoiceId: string
  ) {
    if (!invoiceId) return;

    try {
      const { data, error } =
        await supabase.functions.invoke(
          "notify-subscription-event",
          {
            body: {
              invoice_id: invoiceId,
              event_key:
                "subscription_invoice_pending",
            },
          }
        );

      if (error) {
        console.warn(
          "[BillingManagement] Falha ao enviar notificação da assinatura:",
          error
        );

        return;
      }

      if ((data as any)?.error) {
        console.warn(
          "[BillingManagement] Notificação da assinatura retornou erro:",
          data
        );
      }
    } catch (error) {
      console.warn(
        "[BillingManagement] Erro ao notificar invoice de assinatura:",
        error
      );
    }
  }

  /**
   * Gera ou reaproveita a cobrança da fatura
   * de assinatura no Asaas.
   */
  async function handleGenerateCharge(
    invoice: Invoice,
    billingType: "PIX" | "BOLETO" = "PIX",
    cpfCnpj?: string
  ) {
    if (!isInvoicePayable(invoice.status)) {
      toast({
        title: "Fatura não disponível para pagamento",
        description:
          "Esta fatura não está mais pendente de pagamento.",
        variant: "destructive",
      });

      return;
    }

    setBusy(true);

    try {
      const { data, error } =
        await supabase.functions.invoke(
          "subscription-create-charge",
          {
            body: {
              invoice_id: invoice.id,
              billing_type: billingType,
              ...(cpfCnpj
                ? {
                    cpf_cnpj:
                      cpfCnpj.replace(/\D/g, ""),
                  }
                : {}),
            },
          }
        );

      if (error) {
        throw new Error(error.message);
      }

      const result: any = data;

      if (result?.code === "cpf_required") {
        setDocValue("");

        setDocPrompt({
          invoice,
          billingType,
        });

        return;
      }

      if (result?.error) {
        throw new Error(result.error);
      }

      setDocPrompt(null);

      const notificationInvoiceId =
        result?.invoice_id || invoice.id;

      /*
       * A cobrança foi criada/reaproveitada com sucesso.
       * A notificação não pode quebrar o fluxo.
       */
      await notifySubscriptionEvent(
        notificationInvoiceId
      );

      await fetchAll();

      if (
        billingType === "PIX" &&
        result?.pix_payload
      ) {
        setPixInvoice({
          ...invoice,
          id: notificationInvoiceId,
          pix_payload: result.pix_payload,
          pix_qr_code: result.pix_qr_code,
        });
      } else if (result?.invoice_url) {
        window.open(
          result.invoice_url,
          "_blank",
          "noopener,noreferrer"
        );
      }

      toast({
        title: "Cobrança gerada",
        description:
          "A fatura já pode ser paga.",
      });
    } catch (e: any) {
      toast({
        title: "Erro ao gerar cobrança",
        description: e.message,
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleCancelSubscription() {
    if (!canManageSubscription || !subscription || busy) return;
    if (!window.confirm("Cancelar a assinatura? Você continua usando até o fim do período já pago e não haverá nova cobrança.")) return;
    setBusy(true);
    try {
      const result: any = await callFn("asaas-change-plan", {
        company_id: subscription.company_id, action: "cancel",
      });
      toast({ title: "Assinatura cancelada",
        description: result?.access_until ? `Acesso até ${formatDate(result.access_until)}.` : "Sem novas cobranças." });
      await fetchAll();
    } catch (e: any) {
      toast({ title: "Erro ao cancelar", description: e.message, variant: "destructive" });
    } finally { setBusy(false); }
  }

  async function handleChangePlan() {
    if (!canManageSubscription) return;
    if (!subscription || !selectedPlan) return;

    setBusy(true);

    try {
      const result: any = await callFn(
        "asaas-change-plan",
        {
          company_id:
            subscription.company_id,
          new_plan_id: selectedPlan,
          billing_period: selectedPeriod,
        }
      );

      const nextDate = formatDate(
        result.next_billing_date
      );
      const changeAmount = Number(
        result.amount_due ?? result.proration_amount ?? result.amount ?? 0
      );

      if (
        result?.immediate &&
        result?.applied
      ) {
        toast({
          title: "Upgrade aplicado",
          description:
            changeAmount > 0
              ? `Valor da troca de plano de ${formatBRL(
                  changeAmount
                )} confirmado no cartão. Novo plano já está ativo.`
              : "Novo plano já está ativo, sem valor a pagar agora.",
        });
      } else if (
        result?.immediate &&
        result?.pix_payload
      ) {
        const invoiceId =
          result.invoice_id;

        setPixInvoice({
          id: invoiceId,
          amount: changeAmount,
          status: "pending",
          billing_type: "PIX",
          due_date:
            new Date().toISOString(),
          paid_at: null,
          invoice_url:
            result.invoice_url ?? null,
          bank_slip_url: null,
          description:
            "Valor da troca de plano",
          pix_payload:
            result.pix_payload,
          pix_qr_code:
            result.pix_qr_code,
        });

        if (invoiceId) {
          await notifySubscriptionEvent(
            invoiceId
          );
        }

        toast({
          title:
            "Pague o valor da troca para ativar",
          description: `A troca de plano é liberada assim que o PIX de ${formatBRL(
            changeAmount
          )} for confirmado.`,
        });
      } else {
        toast({
          title: "Alteração agendada",
          description: `Sem cobrança agora e sem devolução: o novo plano vale na renovação, em ${nextDate}. Até lá, o plano atual continua.`,
        });
      }

      setChangePlanOpen(false);

      await fetchAll();
    } catch (e: any) {
      toast({
        title: "Erro",
        description: e.message,
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleSetMethodPix() {
    if (!canManageSubscription) return;
    if (!company) return;

    setBusy(true);

    try {
      await callFn(
        "asaas-set-payment-method",
        {
          company_id: company.id,
          type: "pix",
        }
      );

      toast({
        title:
          "PIX definido como método padrão",
      });

      await fetchAll();
    } catch (e: any) {
      toast({
        title: "Erro",
        description: e.message,
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleAddCard() {
    if (!company) return;

    setBusy(true);

    try {
      await callFn(
        "asaas-set-payment-method",
        {
          company_id: company.id,
          type: "credit_card",

          credit_card: {
            holderName:
              card.holderName,
            number:
              card.number.replace(
                /\s/g,
                ""
              ),
            expiryMonth:
              card.expiryMonth,
            expiryYear:
              card.expiryYear,
            ccv: card.ccv,
          },

          credit_card_holder_info: {
            name: card.holderName,
            email:
              card.email ||
              company.owner_email,
            cpfCnpj:
              card.cpfCnpj,
            postalCode:
              card.postalCode,
            addressNumber:
              card.addressNumber,
            phone:
              card.phone ||
              company.owner_phone,
          },
        }
      );

      toast({
        title: "Cartão adicionado",
      });

      setAddCardOpen(false);

      await fetchAll();
    } catch (e: any) {
      toast({
        title: "Erro",
        description: e.message,
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  }

  if (loading || permissionsLoading) {
    return (
      <BusinessLayout companySlug={slug || ""} companyName="Carregando..." companyId="" userRole="loading">
        <div className="flex items-center justify-center h-64">Carregando...</div>
      </BusinessLayout>
    );
  }

  if (userRole !== "owner" && !hasPermission("subscription.view") && !canManageSubscription) {
    return (
      <BusinessLayout companySlug={slug || ""} companyName={company?.name || "Acesso Negado"} companyId={company?.id || ""} userRole="unauthorized">
        <div className="flex items-center justify-center h-64 text-center">
          <div><h2 className="text-2xl font-bold text-destructive">Acesso Negado</h2><p className="text-muted-foreground">Você não tem permissão para acessar o gerenciamento do plano.</p></div>
        </div>
      </BusinessLayout>
    );
  }
  const plan =
    subscription?.subscription_plans;

  const pending =
    subscription?.pending_plan_change as any;

  // Fatura futura de ciclo seguinte nao e divida atual: o Asaas gera as
  // proximas cobrancas com antecedencia e a sincronizacao importava todas
  // (ex.: vencida de dezembro + pendentes de janeiro e fevereiro). So a
  // fatura aberta mais antiga aparece; a seguinte entra no vencimento dela
  // (ou 5 dias antes, se nao houver fatura aberta anterior).
  const visibleInvoices = (() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const inFiveDays = new Date(today.getTime() + 5 * 86400000);
    const openSubscription = invoices
      .filter((inv) => (inv.kind ?? "subscription") === "subscription" && ["pending", "overdue"].includes(inv.status))
      .sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)));
    const earliestOpenId = openSubscription[0]?.id;
    return invoices.filter((inv) => {
      if (inv.status !== "pending" || (inv.kind ?? "subscription") !== "subscription") return true;
      const due = new Date(`${String(inv.due_date).slice(0, 10)}T00:00:00`);
      if (due > inFiveDays) return false;
      if (due > today && earliestOpenId && inv.id !== earliestOpenId) return false;
      const hasPaidSameDay = invoices.some((other) => other.status === "paid" && other.due_date === inv.due_date);
      return !hasPaidSameDay;
    });
  })();

  return (
    <BusinessLayout
      companySlug={
        company?.slug || ""
      }
      companyName={
        company?.name || ""
      }
      companyId={
        company?.id || ""
      }
      userRole="owner"
    >
      <div className="p-4 sm:p-6 space-y-6 sm:px-10">
        <div className="flex items-center gap-3">
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              navigate(
                `/${slug}/admin/configuracoes`
              )
            }
          >
            <ArrowLeft className="w-4 h-4 mr-1" />
            Voltar
          </Button>

          <div>
            <h1 className="text-3xl font-bold text-gradient">
              Gerenciar Plano
            </h1>

            <p className="text-muted-foreground">
              Plano, métodos de pagamento e
              faturas
            </p>
          </div>
        </div>

        <Tabs
          value={activeTab}
          onValueChange={(v) =>
            setSearchParams(
              {
                tab: v,
              },
              {
                replace: true,
              }
            )
          }
        >
          <TabsList>
            <TabsTrigger value="plan">
              <Package className="w-4 h-4 mr-1" />
              Plano Atual
            </TabsTrigger>

            <TabsTrigger value="methods">
              <CreditCard className="w-4 h-4 mr-1" />
              Métodos
            </TabsTrigger>

            <TabsTrigger value="invoices">
              <FileText className="w-4 h-4 mr-1" />
              Faturas
            </TabsTrigger>
          </TabsList>

          <TabsContent
            value="plan"
            className="space-y-4"
          >
            <Card>
              <CardHeader>
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="min-w-0">
                    <CardTitle>
                      {plan?.name ||
                        "Sem plano ativo"}
                    </CardTitle>

                    <CardDescription>
                      {subscription ? (
                        <div className="flex flex-col">
                          <span>
                            {formatBRL(
                              subscription.original_price
                            )}{" "}
                            /{" "}
                            {periodLabel(
                              subscription.billing_period
                            )}
                          </span>

                          <span className="text-xs text-muted-foreground">
                            Modelo Profissional de
                            Gerenciamento
                          </span>
                        </div>
                      ) : (
                        "Nenhuma assinatura encontrada"
                      )}
                    </CardDescription>
                  </div>

                  {/* <Badge
                    variant={
                      effectiveSubStatus(
                        subscription
                      ) === "active"
                        ? "default"
                        : "destructive"
                    }
                    className="self-start"
                  >
                    {labelSubStatus(
                      effectiveSubStatus(
                        subscription
                      )
                    )}
                  </Badge> */}
                  <Badge
                    variant={
                      effectiveSubStatus(subscription, invoices) === "active"
                        ? "default"
                        : "destructive"
                    }
                    className="self-start"
                  >
                    {labelSubStatus(
                      effectiveSubStatus(subscription, invoices)
                    )}
                  </Badge>
                </div>
              </CardHeader>

              <CardContent className="space-y-4">
                <div className="grid grid-cols-2 gap-4 text-sm">
                  <div>
                    <span className="text-muted-foreground">
                      Próxima cobrança:
                    </span>

                    <div className="font-medium">
                      {formatDate(
                        subscription?.next_billing_date
                      )}
                    </div>
                  </div>

                  <div>
                    <span className="text-muted-foreground">
                      Tier no builder:
                    </span>

                    <div className="font-medium capitalize">
                      {plan?.name || "—"}
                    </div>
                  </div>
                </div>

                {pending && (
                  <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-4 space-y-2">
                    <div className="flex items-center gap-2 text-amber-600 font-semibold">
                      <CalendarClock className="w-4 h-4" />
                      Alteração Agendada
                    </div>

                    <p className="text-sm">
                      Seu plano mudará para{" "}
                      <strong>
                        {allPlans.find(
                          (p) =>
                            p.id ===
                            pending.plan_id
                        )?.name ||
                          pending.plan_id}{" "}
                        (
                        {periodLabel(
                          pending.billing_period
                        )}
                        )
                      </strong>{" "}
                      em{" "}
                      <strong>
                        {formatDate(
                          pending.effective_at ||
                            subscription?.next_billing_date
                        )}
                      </strong>
                      .
                    </p>

                    <p className="text-xs text-muted-foreground">
                      Até lá, você continua com
                      acesso total aos recursos do
                      plano {plan?.name}.
                    </p>
                  </div>
                )}

                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider">
                      Limites do Plano
                    </h3>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                    {(() => {
                      // Uma chamada (plan_quota_usage) alimenta todos os
                      // cards; sem a RPC, cada card busca o uso antigo.
                      const quotaFor = (resource: string) =>
                        quotaUsage?.find((q) => q.resource === resource) ??
                        (resource === "services"
                          ? quotaUsage?.find((q) => q.resource === "combos")
                          : undefined);
                      const cards: {
                        label: string;
                        resource: string;
                        fallbackLimit: number | null;
                      }[] = [
                        { label: "Mensagens do chatbot", resource: "chatbot_messages", fallbackLimit: limits?.max_chatbot_messages ?? null },
                        { label: "Funcionários", resource: "employees", fallbackLimit: limits?.max_employees ?? null },
                        { label: "Serviços/combos", resource: "services", fallbackLimit: limits?.max_services ?? null },
                        { label: "Chatbots", resource: "chatbots", fallbackLimit: limits?.max_chatbots ?? null },
                        { label: "Instâncias WhatsApp", resource: "whatsapp_instances", fallbackLimit: limits?.max_whatsapp_instances ?? null },
                        { label: "Agendamentos/mês", resource: "bookings_month", fallbackLimit: limits?.max_bookings_month ?? null },
                        { label: "Integrações", resource: "integrations", fallbackLimit: limits?.max_integrations ?? null },
                      ];
                      // E-mail só aparece com a cota vinda da RPC.
                      if (quotaFor("email_transactional")) {
                        cards.push({ label: "E-mail transacional", resource: "email_transactional", fallbackLimit: null });
                      }
                      if (quotaFor("email_marketing")) {
                        cards.push({ label: "E-mail marketing", resource: "email_marketing", fallbackLimit: null });
                      }
                      if (
                        quotaFor("email") &&
                        !quotaFor("email_transactional") &&
                        !quotaFor("email_marketing")
                      ) {
                        cards.push({ label: "E-mail", resource: "email", fallbackLimit: null });
                      }
                      return cards.map((card) => {
                        const quota = quotaFor(card.resource);
                        return (
                          <LimitCard
                            key={card.resource}
                            label={card.label}
                            value={quota ? quota.limit : card.fallbackLimit}
                            usage={quota ? quota.usage : null}
                            percent={quota ? quota.percent : null}
                            resetsAt={quota?.resetsAt ?? null}
                            fallbackResource={quotaUsage === null ? card.resource : null}
                            icon={
                              card.resource === "chatbot_messages" ? (
                                <MessageSquare className="w-4 h-4 text-green-500" />
                              ) : (
                                <Check className="w-4 h-4 text-green-500" />
                              )
                            }
                            companyId={company?.id}
                          />
                        );
                      });
                    })()}
                  </div>
                </div>

                <div className="pt-4"><EmailAddonCard companyId={company?.id} /></div>
                <div className="flex gap-2 pt-2">
                  <Button
                    onClick={() =>
                      setChangePlanOpen(
                        true
                      )
                    }
                  >
                    Mudar de plano
                  </Button>
                  {!(subscription as any)?.cancel_at_period_end && (
                    <Button variant="outline" disabled={busy || !canManageSubscription}
                      onClick={handleCancelSubscription}>
                      Cancelar assinatura
                    </Button>
                  )}
                </div>
                {(subscription as any)?.cancel_at_period_end && (
                  <p className="text-sm text-muted-foreground pt-2">
                    Assinatura cancelada: acesso até o fim do período pago, sem nova cobrança.
                  </p>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent
            value="methods"
            className="space-y-4"
          >
            <Card>
              <CardHeader>
                <CardTitle>
                  Métodos de pagamento
                </CardTitle>

                <CardDescription>
                  O último método utilizado vira
                  padrão automaticamente.
                </CardDescription>
              </CardHeader>

              <CardContent className="space-y-3">
                {methods.length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    Nenhum método cadastrado.
                    Adicione um cartão ou use
                    PIX.
                  </p>
                )}

                {methods.map((m) => (
                  <div
                    key={m.id}
                    className="flex flex-col sm:flex-row sm:items-center justify-between border rounded-md p-3 gap-2"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <CreditCard className="w-5 h-5 shrink-0" />

                      <div className="min-w-0">
                        <div className="font-medium truncate">
                          {m.display_label ||
                            m.type}
                        </div>

                        <div className="text-xs text-muted-foreground capitalize">
                          {m.type.replace(
                            "_",
                            " "
                          )}
                        </div>
                      </div>
                    </div>

                    {m.is_default && (
                      <Badge className="self-start sm:self-auto">
                        <Check className="w-3 h-3 mr-1" />
                        Padrão
                      </Badge>
                    )}
                  </div>
                ))}

                <div className="flex flex-col sm:flex-row gap-2 pt-2">
                  <Button
                    onClick={() =>
                      setAddCardOpen(
                        true
                      )
                    }
                    className="w-full sm:w-auto"
                  >
                    Adicionar cartão
                  </Button>

                  <Button
                    variant="outline"
                    onClick={
                      handleSetMethodPix
                    }
                    disabled={busy}
                    className="w-full sm:w-auto"
                  >
                    Usar PIX
                  </Button>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="invoices">
            <Card>
              <CardHeader>
                <CardTitle>
                  Histórico de faturas
                </CardTitle>

                <CardDescription>
                  Faturas pagas, pendentes e
                  vencidas.
                </CardDescription>
              </CardHeader>

              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>
                        Vencimento
                      </TableHead>

                      <TableHead className="hidden md:table-cell">
                        Descrição
                      </TableHead>

                      <TableHead>
                        Valor
                      </TableHead>

                      <TableHead>
                        Status
                      </TableHead>

                      <TableHead className="text-right">
                        Ações
                      </TableHead>
                    </TableRow>
                  </TableHeader>

                  <TableBody>
                    {visibleInvoices.length === 0 && (
                      <TableRow>
                        <TableCell
                          colSpan={5}
                          className="text-center text-muted-foreground"
                        >
                          Nenhuma fatura
                        </TableCell>
                      </TableRow>
                    )}

                    {visibleInvoices
                      .map((i) => {
                        const payable =
                          isInvoicePayable(
                            i.status
                          );

                        return (
                          <TableRow
                            key={i.id}
                          >
                            <TableCell className="px-2 sm:px-4 whitespace-nowrap">
                              {formatDate(
                                i.due_date
                              )}
                              <span className="block md:hidden text-xs text-muted-foreground whitespace-normal">
                                {translateInvoiceDescription(
                                  i.description
                                )}
                              </span>
                            </TableCell>

                            <TableCell className="hidden md:table-cell">
                              {translateInvoiceDescription(
                                i.description
                              )}
                            </TableCell>

                            <TableCell className="px-2 sm:px-4 whitespace-nowrap">
                              R${" "}
                              {Number(
                                i.amount
                              ).toFixed(
                                2
                              )}
                            </TableCell>

                            <TableCell className="px-2 sm:px-4 whitespace-nowrap">
                              <Badge
                                className="whitespace-nowrap"
                                variant={statusVariant(
                                  i.status
                                )}
                              >
                                {labelStatus(
                                  i.status
                                )}
                              </Badge>
                            </TableCell>

                            <TableCell className="px-2 sm:px-4 text-right">
                              <div className="flex flex-wrap justify-end gap-2">
                                {payable &&
                                  i.pix_payload && (
                                    <Button
                                      size="sm"
                                      onClick={() =>
                                        setPixInvoice(
                                          i
                                        )
                                      }
                                    >
                                      <QrCode className="w-3 h-3 mr-1" />
                                      PIX
                                    </Button>
                                  )}

                                {payable &&
                                  i.bank_slip_url && (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      asChild
                                    >
                                      <a
                                        href={
                                          i.bank_slip_url
                                        }
                                        target="_blank"
                                        rel="noreferrer"
                                      >
                                        <FileText className="w-3 h-3 mr-1" />
                                        Boleto
                                      </a>
                                    </Button>
                                  )}

                                {i.status ===
                                  "paid" &&
                                  i.invoice_url && (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      asChild
                                    >
                                      <a
                                        href={
                                          i.invoice_url
                                        }
                                        target="_blank"
                                        rel="noreferrer"
                                      >
                                        <Download className="w-3 h-3 mr-1" />
                                        Recibo
                                      </a>
                                    </Button>
                                  )}

                                {payable &&
                                  i.invoice_url && (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      asChild
                                    >
                                      <a
                                        href={
                                          i.invoice_url
                                        }
                                        target="_blank"
                                        rel="noreferrer"
                                      >
                                        <ExternalLink className="w-3 h-3 mr-1" />
                                        Pagar
                                      </a>
                                    </Button>
                                  )}

                                {payable &&
                                  !i.invoice_url &&
                                  !i.pix_payload &&
                                  !i.bank_slip_url && (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      disabled={
                                        busy
                                      }
                                      onClick={() =>
                                        handleGenerateCharge(
                                          i,
                                          "PIX"
                                        )
                                      }
                                    >
                                      <CreditCard className="w-3 h-3 mr-1" />
                                      Gerar cobrança
                                    </Button>
                                  )}
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>

      {/* DIALOGO CPF/CNPJ */}
      <Dialog
        open={!!docPrompt}
        onOpenChange={(o) =>
          !o &&
          setDocPrompt(null)
        }
      >
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>
              Informe o CPF ou CNPJ
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              O gateway de pagamento exige o
              documento do responsável para emitir
              a cobrança. Ele fica salvo para as
              próximas faturas.
            </p>

            <div className="space-y-1.5">
              <Label htmlFor="billing-doc">
                CPF ou CNPJ
              </Label>

              <Input
                id="billing-doc"
                inputMode="numeric"
                placeholder="000.000.000-00"
                value={docValue}
                onChange={(e) =>
                  setDocValue(
                    e.target.value
                  )
                }
              />
            </div>
          </div>

          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              variant="outline"
              onClick={() =>
                setDocPrompt(null)
              }
              disabled={busy}
            >
              Cancelar
            </Button>

            <Button
              disabled={
                busy ||
                ![11, 14].includes(
                  docValue.replace(
                    /\D/g,
                    ""
                  ).length
                )
              }
              onClick={() => {
                if (!docPrompt) return;

                handleGenerateCharge(
                  docPrompt.invoice,
                  docPrompt.billingType,
                  docValue
                );
              }}
            >
              {busy && (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              )}

              Gerar cobrança
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* DIALOGO PIX */}
      <Dialog
        open={!!pixInvoice}
        onOpenChange={(o) =>
          !o &&
          setPixInvoice(null)
        }
      >
        <DialogContent className="sm:max-w-[380px]">
          <DialogHeader>
            <DialogTitle>
              Pagar com PIX
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-3 text-center">
            {(pixInvoice?.pix_payload || pixInvoice?.pix_qr_code) && (
              <PixQrCode payload={pixInvoice?.pix_payload} qrCode={pixInvoice?.pix_qr_code} size={176} />
            )}

            <p className="text-sm text-muted-foreground">
              Valor: R${" "}
              {Number(
                pixInvoice?.amount ||
                  0
              ).toFixed(2)}
            </p>

            <Button
              className="w-full"
              onClick={async () => {
                if (
                  !pixInvoice?.pix_payload
                ) {
                  return;
                }

                await navigator.clipboard.writeText(
                  pixInvoice.pix_payload
                );

                toast({
                  title:
                    "Código PIX copiado",
                });
              }}
            >
              <Copy className="w-4 h-4 mr-2" />
              Copiar código PIX
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* DIALOGO MUDAR PLANO */}
      <Dialog
        open={changePlanOpen}
        onOpenChange={
          setChangePlanOpen
        }
      >
        <DialogContent className="sm:max-w-[450px] max-h-[85vh] overflow-y-auto">
          <DialogHeader className="pb-2">
            <DialogTitle>
              Mudar de plano
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>Novo Plano</Label>

              <Select
                value={selectedPlan}
                onValueChange={(val) => {
                  setSelectedPlan(
                    val
                  );
                }}
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Selecione um plano" />
                </SelectTrigger>

                <SelectContent>
                  {allPlans.map((p) => (
                    <SelectItem
                      key={p.id}
                      value={p.id}
                    >
                      {p.name} —{" "}
                      {formatBRL(priceOfPlan(p, selectedPeriod))}
                      /
                      {periodLabel(selectedPeriod)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label>
                Periodicidade
              </Label>

              <Select
                value={selectedPeriod}
                onValueChange={
                  setSelectedPeriod
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>

                <SelectContent>
                  <SelectItem value="monthly">
                    Mensal
                  </SelectItem>

                  <SelectItem value="quarterly">
                    Trimestral (10% OFF)
                  </SelectItem>

                  <SelectItem value="annual">
                    Anual (20% OFF)
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            {subscription &&
              selectedPlan && (
                <div className="bg-muted/50 rounded-lg p-3 space-y-2">
                  {(() => {
                    const newPlan = allPlans.find(
                      (p) => p.id === selectedPlan
                    );
                    const change = calculateSubscriptionChange(
                      subscription.subscription_plans.name.toLowerCase(),
                      subscription.billing_period as BillingPeriod,
                      new Date(
                        subscription.next_billing_date || new Date()
                      ),
                      newPlan?.name.toLowerCase() || "",
                      selectedPeriod as BillingPeriod,
                      new Date(),
                      {
                        current: planPricesFromRow(
                          subscription.subscription_plans
                        ),
                        new: planPricesFromRow(newPlan),
                      }
                    );
                    const scheduled =
                      change.changeKind === "scheduled_downgrade";

                    return (
                      <>
                        <h4 className="text-sm font-semibold flex items-center gap-2">
                          {change.isImmediate ? (
                            <Check className="w-4 h-4 text-green-500" />
                          ) : (
                            <Package className="w-4 h-4 text-amber-500" />
                          )}
                          {change.changeKind === "same_cycle_upgrade" &&
                            "Upgrade no mesmo ciclo"}
                          {change.changeKind === "cycle_upgrade" &&
                            "Ciclo maior, com crédito dos dias não usados"}
                          {scheduled && "Troca agendada para a renovação"}
                          {change.changeKind === "none" &&
                            "Você já está neste plano e ciclo"}
                        </h4>

                        <div className="space-y-1.5 text-xs">
                          <div className="flex justify-between gap-2">
                            <span className="text-muted-foreground">
                              Novo plano ({periodLabel(selectedPeriod)}):
                            </span>
                            <span className="font-medium text-right">
                              {newPlan?.name} — {formatBRL(change.newPrice)}
                            </span>
                          </div>

                          <div className="flex justify-between gap-2">
                            <span className="text-muted-foreground">
                              Ciclo atual ({periodLabel(subscription.billing_period)}):
                            </span>
                            <span className="font-medium text-right">
                              {change.usedDays} dias usados /{" "}
                              {change.remainingDays} dias restantes
                            </span>
                          </div>

                          {change.changeKind === "cycle_upgrade" && (
                            <>
                              <div className="flex justify-between gap-2">
                                <span className="text-muted-foreground">
                                  Preço do ciclo novo:
                                </span>
                                <span className="font-medium">
                                  {formatBRL(change.newPrice)}
                                </span>
                              </div>
                              <div className="flex justify-between gap-2">
                                <span className="text-muted-foreground">
                                  Crédito dos {change.remainingDays} dias não
                                  usados do ciclo atual:
                                </span>
                                <span className="font-medium text-green-600">
                                  − {formatBRL(change.creditAmount)}
                                </span>
                              </div>
                            </>
                          )}

                          {change.changeKind === "same_cycle_upgrade" && (
                            <div className="flex justify-between gap-2">
                              <span className="text-muted-foreground">
                                Diferença proporcional aos{" "}
                                {change.remainingDays} dias restantes:
                              </span>
                              <span className="font-medium">
                                {formatBRL(change.amountDue)}
                              </span>
                            </div>
                          )}

                          <div className="flex justify-between gap-2 border-t border-border/50 pt-2">
                            <span className="text-muted-foreground font-semibold">
                              Total a pagar agora:
                            </span>
                            <span className="font-bold text-green-600">
                              {formatBRL(change.amountDue)}
                            </span>
                          </div>

                          <div className="flex justify-between gap-2">
                            <span className="text-muted-foreground">
                              {scheduled
                                ? "A troca vale na renovação em:"
                                : change.changeKind === "cycle_upgrade"
                                  ? "Novo vencimento (ciclo novo a partir de hoje):"
                                  : "Vencimento (continua o mesmo):"}
                            </span>
                            <span className="font-medium">
                              {formatDate(
                                change.newNextBillingDate.toISOString()
                              )}
                            </span>
                          </div>
                        </div>

                        <div className="pt-2 border-t border-border/50 text-[11px] text-muted-foreground leading-tight">
                          {scheduled
                            ? "Sem cobrança agora: o plano atual continua até a renovação, sem devolução do que já foi pago e sem corte de acesso. Na renovação, passa a valer o novo plano/ciclo."
                            : change.changeKind === "cycle_upgrade"
                              ? "O ciclo novo começa hoje: você paga o preço dele já com o crédito dos dias não usados abatido, e o próximo vencimento é o indicado acima."
                              : change.changeKind === "same_cycle_upgrade"
                                ? "O upgrade vale já após a confirmação do pagamento; você paga só a diferença dos dias restantes e o vencimento não muda."
                                : "Nenhuma cobrança e nenhuma mudança de vencimento."}
                        </div>
                      </>
                    );
                  })()}
                </div>
              )}
          </div>

          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              variant="ghost"
              onClick={() =>
                setChangePlanOpen(
                  false
                )
              }
            >
              Cancelar
            </Button>

            <Button
              onClick={
                handleChangePlan
              }
              disabled={busy}
              className="bg-green-600 hover:bg-green-700 text-white"
            >
              {busy ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              ) : (
                <Check className="w-4 h-4 mr-2" />
              )}

              Confirmar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* DIALOGO ADICIONAR CARTÃO */}
      <Dialog
        open={addCardOpen}
        onOpenChange={
          setAddCardOpen
        }
      >
        <DialogContent className="max-w-lg max-h-[95vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              Adicionar cartão
            </DialogTitle>
          </DialogHeader>

          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <Label>
                Nome impresso
              </Label>

              <Input
                value={
                  card.holderName
                }
                onChange={(e) =>
                  setCard({
                    ...card,
                    holderName:
                      e.target.value,
                  })
                }
              />
            </div>

            <div className="col-span-2">
              <Label>Número</Label>

              <Input
                value={card.number}
                onChange={(e) =>
                  setCard({
                    ...card,
                    number:
                      e.target.value,
                  })
                }
              />
            </div>

            <div>
              <Label>Mês</Label>

              <Input
                maxLength={2}
                value={
                  card.expiryMonth
                }
                onChange={(e) =>
                  setCard({
                    ...card,
                    expiryMonth:
                      e.target.value,
                  })
                }
              />
            </div>

            <div>
              <Label>Ano</Label>

              <Input
                maxLength={4}
                value={
                  card.expiryYear
                }
                onChange={(e) =>
                  setCard({
                    ...card,
                    expiryYear:
                      e.target.value,
                  })
                }
              />
            </div>

            <div>
              <Label>CCV</Label>

              <Input
                maxLength={4}
                value={card.ccv}
                onChange={(e) =>
                  setCard({
                    ...card,
                    ccv:
                      e.target.value,
                  })
                }
              />
            </div>

            <div>
              <Label>
                CPF/CNPJ
              </Label>

              <Input
                value={
                  card.cpfCnpj
                }
                onChange={(e) =>
                  setCard({
                    ...card,
                    cpfCnpj:
                      e.target.value,
                  })
                }
              />
            </div>

            <div>
              <Label>CEP</Label>

              <Input
                value={
                  card.postalCode
                }
                onChange={(e) =>
                  setCard({
                    ...card,
                    postalCode:
                      e.target.value,
                  })
                }
              />
            </div>

            <div>
              <Label>
                Número endereço
              </Label>

              <Input
                value={
                  card.addressNumber
                }
                onChange={(e) =>
                  setCard({
                    ...card,
                    addressNumber:
                      e.target.value,
                  })
                }
              />
            </div>

            <div>
              <Label>
                Telefone
              </Label>

              <Input
                value={card.phone}
                onChange={(e) =>
                  setCard({
                    ...card,
                    phone:
                      e.target.value,
                  })
                }
              />
            </div>

            <div className="col-span-2">
              <Label>Email</Label>

              <Input
                value={card.email}
                onChange={(e) =>
                  setCard({
                    ...card,
                    email:
                      e.target.value,
                  })
                }
              />
            </div>
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              onClick={() =>
                setAddCardOpen(
                  false
                )
              }
            >
              Cancelar
            </Button>

            <Button
              onClick={
                handleAddCard
              }
              disabled={busy}
            >
              {busy && (
                <Loader2 className="w-4 h-4 mr-1 animate-spin" />
              )}

              Salvar cartão
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </BusinessLayout>
  );
}

function LimitCard({
  label,
  value,
  icon,
  companyId,
  usage: usageProp = null,
  percent: percentProp = null,
  resetsAt = null,
  fallbackResource = null,
}: {
  label: string;
  /** Limite do plano; null/-1 = ilimitado. */
  value: number | null;
  icon?: React.ReactNode;
  companyId?: string;
  /** Uso vindo da cota única (plan_quota_usage), quando houver. */
  usage?: number | null;
  percent?: number | null;
  resetsAt?: string | null;
  /**
   * Recurso para buscar o uso no caminho antigo (check_plan_limit),
   * só quando a RPC de cotas não respondeu. null = não buscar.
   */
  fallbackResource?: string | null;
}) {
  const [fetchedUsage, setFetchedUsage] = useState<number | null>(null);

  useEffect(() => {
    if (!companyId || !fallbackResource) return;
    let active = true;
    (async () => {
      try {
        const { data, error } = await supabase.rpc("check_plan_limit", {
          _company_id: companyId,
          _resource: fallbackResource,
        });
        if (active && !error && data) {
          setFetchedUsage(Number((data as any).current ?? 0));
        }
      } catch (e) {
        console.error(`Error fetching usage for ${label}:`, e);
      }
    })();
    return () => {
      active = false;
    };
  }, [label, companyId, fallbackResource]);

  const usage = usageProp ?? fetchedUsage;
  const unlimited = value === null || value === -1 || value >= 999999;
  const limit = unlimited ? null : value;
  const percent =
    percentProp ??
    (usage !== null && limit !== null && limit > 0
      ? (usage / limit) * 100
      : null);
  const barColor =
    percent !== null && percent >= 100
      ? "bg-destructive"
      : percent !== null && percent >= 80
        ? "bg-amber-500"
        : "bg-green-500";
  const percentColor =
    percent !== null && percent >= 100
      ? "text-destructive"
      : percent !== null && percent >= 80
        ? "text-amber-600"
        : "text-muted-foreground";

  return (
    <div className="flex items-start gap-3 rounded-lg border bg-card p-4 shadow-sm transition-all hover:border-green-500/50">
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-green-500/10">
        {icon}
      </div>

      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2 mb-1">
          <p className="text-sm font-medium text-muted-foreground truncate">
            {label}
          </p>
          {percent !== null && (
            <span className={`text-xs font-bold ${percentColor}`}>
              {Math.round(percent)}%
            </span>
          )}
        </div>

        <p className="text-xl font-bold">
          {unlimited ? "Ilimitado" : limit}
        </p>

        {usage !== null && (
          <p className="text-xs text-muted-foreground mt-0.5">
            {unlimited
              ? `${usage} em uso`
              : `${usage} de ${limit} usados`}
            {resetsAt ? ` · cota renova em ${formatDate(resetsAt)}` : ""}
          </p>
        )}

        {!unlimited && percent !== null && (
          <div
            className="mt-2 h-2 w-full overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-valuenow={Math.round(percent)}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={`${label}: ${Math.round(percent)}% do limite`}
          >
            <div
              className={`h-full rounded-full transition-all ${barColor}`}
              style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
            />
          </div>
        )}
      </div>
    </div>
  );
}

function formatDate(
  d?: string | null
) {
  if (!d) return "—";

  const [y, m, day] = d
    .split("T")[0]
    .split("-")
    .map(Number);

  return new Date(
    y,
    m - 1,
    day
  ).toLocaleDateString(
    "pt-BR"
  );
}

function labelPeriod(
  p: string
) {
  return p === "annual"
    ? "ano"
    : p === "quarterly"
    ? "trimestre"
    : "mês";
}

function translateInvoiceDescription(
  desc?: string | null
) {
  if (!desc) return "—";

  return desc
    .replace(
      /\bmonthly\b/gi,
      "mensal"
    )
    .replace(
      /\bquarterly\b/gi,
      "trimestral"
    )
    .replace(
      /\bannual\b|\byearly\b/gi,
      "anual"
    )
    .replace(
      /\bSubscription\b/g,
      "Assinatura"
    )
    .replace(
      /\bcycle\b/gi,
      "ciclo"
    )
    .replace(
      /\bto\b/g,
      "a"
    );
}

function labelStatus(
  s: string
) {
  return (
    {
      paid: "Paga",
      pending: "Pendente",
      overdue: "Vencida",
      refunded: "Estornada",
      cancelled: "Cancelada",
      processing:
        "Processando",
    } as any
  )[s] || s;
}

function statusVariant(
  s: string
): any {
  if (s === "paid")
    return "default";

  if (s === "overdue")
    return "destructive";

  return "secondary";
}

/**
 * O status financeiro real vive em billing_status.
 */
// function effectiveSubStatus(
//   sub: {
//     status?: string;
//     billing_status?:
//       | string
//       | null;
//   } | null
// ): string {
//   if (!sub)
//     return "inativo";

//   const billing = (
//     sub.billing_status ||
//     ""
//   ).toLowerCase();

//   if (
//     billing &&
//     billing !== "active"
//   ) {
//     return billing;
//   }

//   return (
//     sub.status ||
//     "inativo"
//   ).toLowerCase();
// }
function effectiveSubStatus(
  sub: {
    status?: string;
    billing_status?: string | null;
  } | null,
  invoices: Invoice[] = []
): string {
  if (!sub) return "inativo";

  const billing = (
    sub.billing_status || ""
  ).toLowerCase();

  /*
   * "past_due" só deve aparecer como "Em atraso"
   * quando realmente existe uma cobrança financeira
   * pendente, vencida ou em processamento.
   *
   * Isso evita mostrar "Em atraso" quando o banco
   * deixou billing_status=past_due, mas não existe
   * nenhuma fatura correspondente em company_invoices.
   */
  if (billing === "past_due") {
    const hasOpenInvoice = invoices.some((invoice) =>
      ["pending", "overdue", "processing"].includes(
        String(invoice.status || "").toLowerCase()
      )
    );

    if (!hasOpenInvoice) {
      return "active";
    }
  }

  if (billing && billing !== "active") {
    return billing;
  }

  return (
    sub.status || "inativo"
  ).toLowerCase();
}

function labelSubStatus(
  s: string
) {
  return (
    {
      active: "Ativa",
      inativo: "Inativa",
      inactive: "Inativa",
      suspended: "Suspensa",
      blocked: "Bloqueada",
      paused: "Pausada",
      past_due:
        "Em atraso",
      cancelled:
        "Cancelada",
      canceled:
        "Cancelada",
      trialing:
        "Em teste",
    } as Record<
      string,
      string
    >
  )[s] || s;
}
