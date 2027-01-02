import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Card, CardContent } from "@/components/ui/card";
import { supabase } from "@/lib/supabaseClient";
import { syncBuilderPlan } from "@/lib/syncBuilderPlan";
import { useToast } from "@/hooks/use-toast";
import { Calculator, Percent, AlertTriangle, X, ArrowRightCircle, CalendarClock, MessageSquare } from "lucide-react";
import { calculateSubscriptionChange, type BillingPeriod, formatBRL, periodLabel, planPricesFromRow } from "@/lib/proration";
import { CompanyCreditsPanel } from "./CompanyCreditsPanel";
import { CompanyInvoiceManagement } from "./CompanyInvoiceManagement";
import { getEdgeFunctionUrl } from "@/lib/supabaseHelpers";


// Aligned with database schema - companies table
interface Company {
  id: string;
  name: string;
  owner_name: string | null;
  owner_email: string | null;
  owner_phone: string | null;
  status: string | null;
  slug: string;
  address: string | null;
  manual_resource_release_until?: string | null;
  force_early_renewal_once?: boolean;
  plan_id?: string | null;
  billing_period?: string | null;
  extra_whatsapp_instances?: number;
}

interface Plan {
  id: string;
  name: string;
  monthly_price: number;
  quarterly_price: number;
  annual_price: number;
}

interface Subscription {
  id: string;
  plan_id: string;
  billing_period: string;
  original_price: number;
  discount_percentage: number;
  discount_cycles_remaining: number;
  pending_plan_change: any;
  starts_at: string | null;
  next_billing_date: string | null;
  paid_until?: string | null;
  grace_until?: string | null;
  billing_status?: string | null;
  status?: string | null;
  next_invoice_at?: string | null;
  last_paid_at?: string | null;
  cancel_at_period_end?: boolean | null;
  trial_ends_at?: string | null;
  trial_converted_at?: string | null;
  is_free_override?: boolean | null;
  free_cycles_remaining?: number | null;
  created_at?: string | null;
}

interface EditCompanyDialogProps {
  company: Company | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
}

export function EditCompanyDialog({ company, open, onOpenChange, onSuccess }: EditCompanyDialogProps) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(false);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [descontoEspecial, setDescontoEspecial] = useState(false);
  const [selectedPlanId, setSelectedPlanId] = useState<string>("");
  const [billingPeriod, setBillingPeriod] = useState<string>("monthly");
  const [availableCredits, setAvailableCredits] = useState(0);
  const [creditsRefreshKey, setCreditsRefreshKey] = useState(0);
  const [nextInvoice, setNextInvoice] = useState<any>(null);
  const [limitUsage, setLimitUsage] = useState<any[]>([]);
  
  const [formData, setFormData] = useState({
    name: "",
    owner_name: "",
    owner_email: "",
    owner_phone: "",
    address: "",
    status: "pending_payment",
    slug: "",
    manual_resource_release_until: null as string | null,
    manual_release_days: "7",
    force_early_renewal_once: false,
    plan_id: null as string | null,
    billing_period: "monthly" as string,
    extra_whatsapp_instances: 0,
  });

  const [discountData, setDiscountData] = useState({
    percentage: 0,
    cycles: 1,
  });

  // Fetch plans and subscription on open
  useEffect(() => {
    if (open && company) {
      fetchPlans();
      fetchSubscription();
      fetchAvailableCredits();
    }
  }, [open, company, creditsRefreshKey]);

  // Update form data when company changes
  useEffect(() => {
    if (company) {
      setFormData({
        name: company.name || "",
        owner_name: company.owner_name || "",
        owner_email: company.owner_email || "",
        owner_phone: company.owner_phone || "",
        address: company.address || "",
        status: company.status || "pending_payment",
        slug: company.slug || "",
        manual_resource_release_until: company.manual_resource_release_until || null,
        manual_release_days: "7",
        force_early_renewal_once: company.force_early_renewal_once || false,
        plan_id: company.plan_id || null,
        billing_period: company.billing_period || "monthly",
        extra_whatsapp_instances: company.extra_whatsapp_instances || 0,
      });
      if (company.plan_id) setSelectedPlanId(company.plan_id);
      if (company.billing_period) setBillingPeriod(company.billing_period);
    }
  }, [company]);

  const fetchPlans = async () => {
    const dummyPlans: Plan[] = [
      { id: 'starter', name: 'Starter', monthly_price: 79, quarterly_price: 213, annual_price: 708 },
      { id: 'professional', name: 'Professional', monthly_price: 149, quarterly_price: 402, annual_price: 1308 },
      { id: 'enterprise', name: 'Enterprise', monthly_price: 249, quarterly_price: 672, annual_price: 2268 },
    ];

    const { data } = await supabase
      .from('subscription_plans')
      .select('id, name, monthly_price, quarterly_price, annual_price')
      .eq('is_active', true);
    
    if (data && data.length > 0) {
      // Fonte canônica é subscription_plans; os valores locais só
      // preenchem preço ausente/zerado no banco, nunca sobrescrevem.
      const updatedPlans = data.map(dbPlan => {
        const dummy = dummyPlans.find(d => d.name.toLowerCase() === dbPlan.name.toLowerCase());
        if (dummy) {
          return {
            ...dbPlan,
            monthly_price: Number(dbPlan.monthly_price) > 0 ? dbPlan.monthly_price : dummy.monthly_price,
            quarterly_price: Number(dbPlan.quarterly_price) > 0 ? dbPlan.quarterly_price : dummy.quarterly_price,
            annual_price: Number(dbPlan.annual_price) > 0 ? dbPlan.annual_price : dummy.annual_price,
            id: dbPlan.id
          };
        }
        return dbPlan;
      });
      setPlans(updatedPlans);
    } else {
      console.warn("Nenhum plano encontrado na tabela subscription_plans. Usando dados locais temporários.");
      setPlans(dummyPlans);
    }
  };

  const fetchAvailableCredits = async () => {
    if (!company) return;
    // Lazy expiration
    await supabase
      .from("company_credits")
      .update({ status: "expired" })
      .eq("company_id", company.id)
      .eq("status", "active")
      .lt("expires_at", new Date().toISOString());
    const { data } = await supabase
      .from("company_credits")
      .select("amount")
      .eq("company_id", company.id)
      .eq("status", "active");
    const total = (data || []).reduce((s: number, r: any) => s + Number(r.amount || 0), 0);
    setAvailableCredits(total);
  };

  const fetchSubscription = async () => {
    if (!company) return;
    
    try {
      const { data, error } = await supabase
        .from('company_subscriptions')
        .select('*')
        .eq('company_id', company.id)
        .maybeSingle();
      
      if (error) {
        console.error('Error fetching subscription:', error);
        return;
      }

      if (data) {
        setSubscription(data as Subscription);
        fetchBillingDetails();
        setSelectedPlanId(data.plan_id);
        setBillingPeriod(data.billing_period || "monthly");
        // Also update the form state so it's consistent
        setFormData(prev => ({
          ...prev,
          plan_id: data.plan_id,
          billing_period: data.billing_period || "monthly"
        }));
        if (data.discount_percentage > 0) {
          setDescontoEspecial(true);
          setDiscountData({
            percentage: data.discount_percentage,
            cycles: data.discount_cycles_remaining,
          });
        }
      }
    } catch (err) {
      console.error('Unexpected error fetching subscription:', err);
    }
  };

  const fetchBillingDetails = async () => {
    if (!company) return;
    const { data: inv } = await supabase.from('company_invoices')
      .select('amount,status,due_date,cycle_start_at,cycle_end_at,description')
      .eq('company_id', company.id).in('status', ['pending','overdue'])
      .order('due_date', { ascending: true }).limit(1).maybeSingle();
    setNextInvoice(inv ?? null);
    const resources: [string,string][] = [
      ['employees','Profissionais'],['services','Serviços/combos'],
      ['bookings_month','Agendamentos (ciclo)'],['chatbots','Bots'],
      ['whatsapp_instances','Instâncias WhatsApp'],['integrations','Integrações'],
      ['chatbot_messages','Mensagens (mês)']];
    const rows = await Promise.all(resources.map(async ([resource,label]) => {
      const { data } = await supabase.rpc('check_plan_limit_v2',
        { _company_id: company.id, _resource: resource });
      return { resource, label, ...(data as any ?? {}) };
    }));
    setLimitUsage(rows);
  };

  const getSelectedPlan = () => {
    return plans.find(p => p.id === selectedPlanId);
  };

  const getCurrentPlanPrice = () => {
    const plan = getSelectedPlan();
    if (!plan) return 0;

    switch (billingPeriod) {
      case 'quarterly':
        return plan.quarterly_price;
      case 'annual':
        return plan.annual_price;
      default:
        return plan.monthly_price;
    }
  };

  const calculateDiscountedPrice = () => {
    const originalPrice = getCurrentPlanPrice();
    const discount = discountData.percentage / 100;
    return originalPrice * (1 - discount);
  };

  const formatPrice = (price: number) => {
    return new Intl.NumberFormat('pt-BR', {
      style: 'currency',
      currency: 'BRL'
    }).format(price);
  };

  const getPeriodLabel = (period: string) => {
    switch (period) {
      case 'quarterly':
        return 'Trimestral';
      case 'annual':
        return 'Anual';
      default:
        return 'Mensal';
    }
  };

  // Cálculo de alteração de assinatura
  const proration = (() => {
    if (!subscription || !selectedPlanId) return null;
    const planChanged = subscription.plan_id !== selectedPlanId || subscription.billing_period !== billingPeriod;
    if (!planChanged) return null;
    
    const nextBillingDate = subscription.next_billing_date ? new Date(subscription.next_billing_date) : new Date(Date.now() + 30 * 86400000);

    // calculateSubscriptionChange espera o nome do plano
    // (starter/professional/enterprise), não o UUID: com UUID o
    // nível caía em 0 e a prévia mostrava sempre R$ 0.
    const currentPlan = plans.find(p => p.id === subscription.plan_id);
    const newPlan = plans.find(p => p.id === selectedPlanId);
    return calculateSubscriptionChange(
      currentPlan?.name.toLowerCase() || "",
      (subscription.billing_period as BillingPeriod) || "monthly",
      nextBillingDate,
      newPlan?.name.toLowerCase() || "",
      billingPeriod as BillingPeriod,
      new Date(),
      {
        current: planPricesFromRow(currentPlan),
        new: planPricesFromRow(newPlan),
      }
    );
  })();


  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!company) return;

    setLoading(true);
    try {
      // Update company (only fields that exist in schema)
      const { error: companyError } = await supabase
        .from('companies')
        .update({
          name: formData.name,
          owner_name: formData.owner_name,
          owner_email: formData.owner_email,
          owner_phone: formData.owner_phone,
          address: formData.address,
          status: formData.status,
          slug: formData.slug,
          manual_resource_release_until: formData.manual_resource_release_until,
          force_early_renewal_once: formData.force_early_renewal_once,
          // Plano/ciclo atuais so mudam na vigencia (pending_plan_change);
          // nao gravar divergente em companies antes disso.
          plan_id: subscription?.plan_id ?? selectedPlanId ?? null,
          billing_period: subscription?.billing_period ?? billingPeriod ?? 'monthly',
          extra_whatsapp_instances: Math.max(0, Number(formData.extra_whatsapp_instances || 0)),
        })
        .eq('id', company.id);

      if (companyError) throw companyError;

      // Handle subscription/discount
      if (selectedPlanId) {
        // Validar se o ID é um UUID válido (evita enviar 'starter', 'professional', etc)
        const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(selectedPlanId);
        
        if (!isUUID) {
          console.error('Tentativa de salvar com ID de plano inválido:', selectedPlanId);
          throw new Error("ID de plano inválido. Por favor, recarregue a página e tente novamente.");
        }

        const originalPrice = getCurrentPlanPrice();
        const hasDiscount = descontoEspecial;
        const discountPercentage = hasDiscount ? discountData.percentage : 0;
        const discountCycles = hasDiscount ? discountData.cycles : 0;

        if (subscription) {
          const planChanged = subscription.plan_id !== selectedPlanId ||
            (subscription.billing_period || 'monthly') !== billingPeriod;
          const updateData: any = {
            discount_percentage: discountPercentage,
            discount_cycles_remaining: discountCycles,
            updated_at: new Date().toISOString(),
          };
          if (planChanged) {
            // Agenda p/ fim do ciclo pago; relogio de billing aplica e
            // gera a fatura do novo ciclo. Nao forca active nem apaga
            // pendente existente sem mudanca.
            updateData.pending_plan_change = {
              plan_id: selectedPlanId,
              billing_period: billingPeriod,
              price: originalPrice,
              effective_at: subscription.paid_until || subscription.next_billing_date ||
                new Date().toISOString(),
              requested_at: new Date().toISOString(),
              source: 'super_admin',
            };
          }
          const { error: subError } = await supabase
            .from('company_subscriptions').update(updateData).eq('id', subscription.id);
          if (subError) throw subError;
        } else {
          const insertData: any = {
            company_id: company.id, plan_id: selectedPlanId,
            billing_period: billingPeriod, original_price: originalPrice,
            discount_percentage: discountPercentage,
            discount_cycles_remaining: discountCycles,
            status: 'pending', billing_status: 'pending_payment',
          };
          const { error: subError } = await supabase
            .from('company_subscriptions').insert([insertData]);
          if (subError) throw subError;
        }

        // No novo modelo temporal, não geramos nem consumimos créditos financeiros.
        if (proration) {
          console.log("Alteração de plano realizada com crédito temporal:", proration);
        }
      }


      toast({
        title: "Empresa atualizada",
        description: "Os dados da empresa foram atualizados com sucesso.",
      });

      // Sincronizar tier do plano com o builder (status/plano podem ter mudado)
      const selectedPlan = getSelectedPlan();
      
      // Chamar syncBuilderPlan mas também a nossa nova função de override
      syncBuilderPlan(company.id, selectedPlan?.name);
      
      const { data: session } = await supabase.auth.getSession();
      if (session?.session?.access_token) {
        await fetch(getEdgeFunctionUrl("manual-resource-override"), {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${session.session.access_token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ 
            companyId: company.id, 
            days: formData.manual_resource_release_until ? 
              Math.ceil((new Date(formData.manual_resource_release_until).getTime() - Date.now()) / 86400000) : 0,
            forceEarlyRenewal: formData.force_early_renewal_once
          }),
        });
      }

      onSuccess();
      onOpenChange(false);
    } catch (error) {
      console.error('Error updating company:', error);
      toast({
        title: "Erro",
        description: "Erro ao atualizar dados da empresa.",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      const t = setTimeout(() => {
        (document.activeElement as HTMLElement | null)?.blur();
      }, 50);
      return () => clearTimeout(t);
    }
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onOpenAutoFocus={(e) => e.preventDefault()} className="max-w-2xl max-h-[90vh] overflow-y-auto bg-card">
        <DialogHeader>
          <DialogTitle>Editar Empresa</DialogTitle>
          <DialogDescription>
            Edite as informações da empresa abaixo.
          </DialogDescription>
        </DialogHeader>
        
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="name">Nome da Empresa</Label>
              <Input
                id="name"
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="slug">Slug (URL)</Label>
              <Input
                id="slug"
                value={formData.slug}
                onChange={(e) => setFormData({ ...formData, slug: e.target.value })}
                required
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="owner_name">Nome do Proprietário</Label>
              <Input
                id="owner_name"
                value={formData.owner_name}
                onChange={(e) => setFormData({ ...formData, owner_name: e.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="owner_email">Email do Proprietário</Label>
              <Input
                id="owner_email"
                type="email"
                value={formData.owner_email}
                onChange={(e) => setFormData({ ...formData, owner_email: e.target.value })}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="owner_phone">Telefone do Proprietário</Label>
              <Input
                id="owner_phone"
                value={formData.owner_phone}
                onChange={(e) => setFormData({ ...formData, owner_phone: e.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="status">Status</Label>
              <Select value={formData.status} onValueChange={(value) => setFormData({ ...formData, status: value })}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="bg-card border-primary/20">
                  <SelectItem value="pending_payment">Ativação — pagamento pendente</SelectItem>
                  <SelectItem value="active">Ativa</SelectItem>
                  <SelectItem value="past_due">Atrasada — carência</SelectItem>
                  <SelectItem value="paused">Pausada</SelectItem>
                  <SelectItem value="suspended">Suspensa</SelectItem>
                  <SelectItem value="cancelled">Cancelada</SelectItem>
                  <SelectItem value="blocked">Bloqueada</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 border-t border-primary/10 pt-4">
            <div className="space-y-4 p-4 border rounded-lg bg-primary/5">
              <div className="flex items-center justify-between">
                <div className="space-y-0.5">
                  <Label className="text-sm font-semibold">Liberação Manual</Label>
                  <p className="text-xs text-muted-foreground">Ignora a suspensão por falta de pagamento temporariamente.</p>
                </div>
                <Switch 
                  checked={!!formData.manual_resource_release_until && new Date(formData.manual_resource_release_until) > new Date()}
                  onCheckedChange={(checked) => {
                    if (checked) {
                      const days = parseInt(formData.manual_release_days) || 7;
                      const until = new Date(Date.now() + days * 86400000).toISOString();
                      setFormData({ ...formData, manual_resource_release_until: until });
                    } else {
                      setFormData({ ...formData, manual_resource_release_until: null });
                    }
                  }}
                />
              </div>
              
              {!!formData.manual_resource_release_until && new Date(formData.manual_resource_release_until) > new Date() && (
                <div className="space-y-2 animate-in fade-in slide-in-from-top-2">
                  <Label htmlFor="manual_days" className="text-xs">Dias de liberação</Label>
                  <div className="flex items-center gap-2">
                    <Input
                      id="manual_days"
                      type="number"
                      min="1"
                      max="90"
                      value={formData.manual_release_days}
                      onChange={(e) => {
                        const days = e.target.value;
                        const until = new Date(Date.now() + (parseInt(days) || 0) * 86400000).toISOString();
                        setFormData({ ...formData, manual_release_days: days, manual_resource_release_until: until });
                      }}
                      className="w-24 bg-background"
                    />
                    <span className="text-xs text-muted-foreground">
                      Expira em: {new Date(formData.manual_resource_release_until).toLocaleDateString('pt-BR')}
                    </span>
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between p-4 border rounded-lg bg-primary/5">
              <div className="space-y-0.5">
                <Label className="text-sm font-semibold">Renovação Antecipada</Label>
                <p className="text-xs text-muted-foreground">Força o reset imediato de limites e agendamentos no próximo ciclo.</p>
              </div>
              <Switch 
                checked={formData.force_early_renewal_once}
                onCheckedChange={(checked) => setFormData({ ...formData, force_early_renewal_once: checked })}
              />
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="address">Endereço</Label>
            <Textarea
              id="address"
              value={formData.address}
              onChange={(e) => setFormData({ ...formData, address: e.target.value })}
              rows={2}
            />
          </div>

          {/* Plan & Billing Period */}
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="plan">Plano</Label>
              <Select value={selectedPlanId} onValueChange={(val) => {
                setSelectedPlanId(val);
                setFormData(prev => ({ ...prev, plan_id: val }));
              }}>
                <SelectTrigger>
                  <SelectValue placeholder="Selecione um plano" />
                </SelectTrigger>
                <SelectContent className="bg-card border-primary/20">
                  {plans.map(plan => (
                    <SelectItem key={plan.id} value={plan.id}>{plan.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Período de Cobrança</Label>
              <Select value={billingPeriod} onValueChange={(val) => {
                setBillingPeriod(val);
                setFormData(prev => ({ ...prev, billing_period: val }));
              }}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="bg-card border-primary/20">
                  <SelectItem value="monthly">Mensal</SelectItem>
                  <SelectItem value="quarterly">Trimestral</SelectItem>
                  <SelectItem value="annual">Anual</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          {selectedPlanId && (
            <p className="text-xs text-muted-foreground -mt-2">
              Valor base ({getPeriodLabel(billingPeriod)}): {formatPrice(getCurrentPlanPrice())}. Upgrade vale já; redução de plano/ciclo vale na renovação.
            </p>
          )}

          {/* Prévia da troca com a conta aberta */}
          {proration && (
            <Card className="border-primary/20 bg-primary/5">
              <CardContent className="pt-4 space-y-3 text-sm">
                <div className="flex items-center gap-2 font-semibold text-primary">
                  <ArrowRightCircle className="w-4 h-4" />
                  {proration.changeKind === "same_cycle_upgrade" && "Upgrade no mesmo ciclo (imediato)"}
                  {proration.changeKind === "cycle_upgrade" && "Ciclo maior (imediato, com crédito)"}
                  {proration.changeKind === "scheduled_downgrade" && "Troca agendada para a renovação"}
                  {proration.changeKind === "none" && "Sem alteração"}
                </div>

                <div className="space-y-1.5 text-xs">
                  <div className="flex justify-between gap-2">
                    <span className="text-muted-foreground">Preço do novo plano ({getPeriodLabel(billingPeriod)}):</span>
                    <span className="font-medium">{formatBRL(proration.newPrice)}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-muted-foreground">Dias do ciclo atual:</span>
                    <span className="font-medium">{proration.usedDays} usados / {proration.remainingDays} restantes</span>
                  </div>
                  {proration.changeKind === "cycle_upgrade" && (
                    <div className="flex justify-between gap-2">
                      <span className="text-muted-foreground">Crédito dos dias não usados:</span>
                      <span className="font-medium text-green-600">− {formatBRL(proration.creditAmount)}</span>
                    </div>
                  )}
                  {proration.changeKind === "same_cycle_upgrade" && (
                    <div className="flex justify-between gap-2">
                      <span className="text-muted-foreground">Diferença proporcional aos dias restantes:</span>
                      <span className="font-medium">{formatBRL(proration.amountDue)}</span>
                    </div>
                  )}
                  <div className="flex justify-between gap-2 border-t border-primary/10 pt-1.5">
                    <span className="text-muted-foreground font-semibold">Total a pagar agora:</span>
                    <span className="font-bold text-green-600">{formatBRL(proration.amountDue)}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-muted-foreground">
                      {proration.changeKind === "scheduled_downgrade" ? "Vale na renovação em:" : "Novo vencimento:"}
                    </span>
                    <span className="font-medium">{new Date(proration.newNextBillingDate).toLocaleDateString("pt-BR")}</span>
                  </div>
                </div>

                <div className="pt-2 border-t border-primary/10">
                  <p className="text-xs text-muted-foreground">
                    {proration.changeKind === "scheduled_downgrade"
                      ? "A troca só vale na renovação: até lá o plano atual continua, sem devolução do que já foi pago e sem corte de acesso."
                      : proration.changeKind === "cycle_upgrade"
                        ? "O ciclo novo começa hoje já com o crédito abatido; o próximo vencimento é o indicado acima."
                        : "O upgrade vale já e o vencimento continua o mesmo; paga-se só a diferença dos dias restantes."}
                  </p>
                </div>
              </CardContent>
            </Card>
          )}


          {/* Pending Plan Change (downgrade/upgrade scheduled) */}
          {subscription?.pending_plan_change && (
            <Card className="border-amber-500/40 bg-amber-500/5">
              <CardContent className="pt-4 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-500 mt-0.5" />
                    <div className="space-y-1">
                      <p className="font-semibold text-sm">Mudança de plano agendada</p>
                      <p className="text-xs text-muted-foreground">
                        Novo plano:{" "}
                        <span className="font-medium text-foreground">
                          {plans.find(p => p.id === subscription.pending_plan_change?.plan_id)?.name ?? subscription.pending_plan_change?.plan_id}
                        </span>
                        {subscription.pending_plan_change?.billing_period && (
                          <> · {getPeriodLabel(subscription.pending_plan_change.billing_period)}</>
                        )}
                      </p>
                      {subscription.pending_plan_change?.effective_date && (
                        <p className="text-xs text-muted-foreground">
                          Vigência: {new Date(subscription.pending_plan_change.effective_date).toLocaleDateString('pt-BR')}
                        </p>
                      )}
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={async () => {
                      const { error } = await supabase
                        .from('company_subscriptions')
                        .update({ pending_plan_change: null })
                        .eq('id', subscription.id);
                      if (error) {
                        toast({ title: "Erro", description: "Não foi possível cancelar.", variant: "destructive" });
                      } else {
                        toast({ title: "Mudança de plano cancelada" });
                        setSubscription({ ...subscription, pending_plan_change: null });
                      }
                    }}
                  >
                    <X className="w-3 h-3 mr-1" /> Cancelar mudança
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}


          {/* Detalhes ciclo/cobrança/limites */}
          {subscription && (
            <Card className="border-primary/20 bg-card/50">
              <CardContent className="pt-4 space-y-3 text-sm">
                <div className="flex items-center gap-2 font-semibold">
                  <CalendarClock className="w-4 h-4 text-primary" /> Ciclo, cobrança e limites
                </div>
                <div className="grid grid-cols-2 gap-3">
                  {[
                    ['Plano atual', `${plans.find(p=>p.id===subscription.plan_id)?.name ?? '—'} · ${getPeriodLabel(subscription.billing_period||'monthly')}`],
                    ['Status cobrança', ({active:'Ativa',past_due:'Atrasada — carência',suspended:'Suspensa',paused:'Pausada',blocked:'Bloqueada',cancelled:'Cancelada',pending_payment:'Ativação — pagamento pendente'} as any)[subscription.billing_status||''] ?? subscription.billing_status ?? '—'],
                    ['Valor base', formatPrice(Number(subscription.original_price||getCurrentPlanPrice()))],
                    ['Desconto', subscription.discount_percentage>0 ? `${subscription.discount_percentage}% · ${subscription.discount_cycles_remaining} ciclo(s) restante(s)` : 'Sem desconto'],
                    ['Valor próxima fatura', nextInvoice ? formatPrice(Number(nextInvoice.amount||0)) : formatPrice(calculateDiscountedPrice())],
                    ['Ciclo pago até', subscription.paid_until ? new Date(subscription.paid_until).toLocaleDateString('pt-BR') : 'Sem ciclo pago'],
                    ['Renovação', subscription.next_billing_date ? new Date(subscription.next_billing_date).toLocaleDateString('pt-BR') : (subscription.paid_until ? new Date(subscription.paid_until).toLocaleDateString('pt-BR') : '—')],
                    ['Carência até', subscription.grace_until ? new Date(subscription.grace_until).toLocaleDateString('pt-BR') : '—'],
                    ['Próxima fatura', nextInvoice ? `${nextInvoice.status==='overdue'?'Vencida':'Pendente'} · vence ${new Date(nextInvoice.due_date+'T12:00:00').toLocaleDateString('pt-BR')}` : (subscription.next_invoice_at ? `Gera em ${new Date(subscription.next_invoice_at).toLocaleDateString('pt-BR')}` : 'Nenhuma aberta')],
                    ['Último pagamento', subscription.last_paid_at ? new Date(subscription.last_paid_at).toLocaleDateString('pt-BR') : '—'],
                    ['Mudança agendada', subscription.pending_plan_change ? `${plans.find(p=>p.id===subscription.pending_plan_change?.plan_id)?.name ?? ''} · ${getPeriodLabel(subscription.pending_plan_change?.billing_period||'monthly')} · vigência ${subscription.pending_plan_change?.effective_at||subscription.pending_plan_change?.effective_date ? new Date(subscription.pending_plan_change.effective_at||subscription.pending_plan_change.effective_date).toLocaleDateString('pt-BR') : '—'}` : 'Nenhuma'],
                    ['Cancelamento', subscription.cancel_at_period_end ? 'Agendado p/ fim do ciclo' : 'Não'],
                  ].map(([label,value]) => (
                    <div key={label as string} className="space-y-0.5">
                      <p className="text-[10px] uppercase text-muted-foreground font-bold">{label}</p>
                      <p className="font-medium break-words">{value}</p>
                    </div>
                  ))}
                </div>
                {limitUsage.length>0 && (
                  <div className="pt-2 border-t border-primary/10 space-y-2">
                    <p className="text-[10px] uppercase text-muted-foreground font-bold">Uso dos limites</p>
                    {limitUsage.map((r:any)=>(
                      <div key={r.resource} className="space-y-1">
                        <div className="flex justify-between text-xs">
                          <span>{r.label}</span>
                          <span className="text-muted-foreground">{r.current ?? 0} / {r.unlimited||r.limit==null?'Ilimitado':r.limit}</span>
                        </div>
                        {!r.unlimited && r.limit>0 && (
                          <div className="h-1.5 rounded bg-primary/10 overflow-hidden">
                            <div className={`h-full ${(r.current/r.limit)>=1?'bg-red-500':(r.current/r.limit)>=0.8?'bg-amber-500':'bg-primary'}`}
                              style={{width:`${Math.min(100,(r.current/r.limit)*100)}%`}} />
                          </div>)}
                      </div>))}
                  </div>)}
              </CardContent>
            </Card>
          )}

          {/* Credit Card Instances Section */}
          <Card className="border-primary/20 bg-card/50">
            <CardContent className="pt-4 space-y-4">
              <div className="flex items-center gap-2">
                <MessageSquare className="w-4 h-4 text-primary" />
                <Label>Instâncias WhatsApp Extras</Label>
              </div>
              <div className="flex items-center gap-4">
                <div className="flex-1 space-y-2">
                  <Label className="text-xs">Quantidade total permitida</Label>
                  <Input
                    type="number"
                    min="0"
                    placeholder="Ex: 5"
                    value={formData.extra_whatsapp_instances}
                    onChange={(e) => setFormData({ ...formData, extra_whatsapp_instances: Math.max(0, parseInt(e.target.value) || 0) })}
                  />
                </div>
                <div className="text-xs text-muted-foreground pt-6">
                  Sobrescreve o limite base do plano.
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Cobranças e histórico financeiro da empresa — operações protegidas no servidor */}
          {company && <CompanyInvoiceManagement companyId={company.id} companyName={company.name} />}

          {/* Discount Special Section */}
          <Card className="border-primary/20 bg-card/50">
            <CardContent className="pt-4 space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Percent className="w-4 h-4 text-primary" />
                  <Label>Aplicar Desconto Especial</Label>
                </div>
                <Switch
                  checked={descontoEspecial}
                  onCheckedChange={setDescontoEspecial}
                />
              </div>

              {descontoEspecial && selectedPlanId && (
                <div className="space-y-4 pt-4 border-t border-primary/10">
                  <div className="bg-primary/5 p-3 rounded-lg">
                    <p className="text-sm text-muted-foreground">Plano Selecionado</p>
                    <p className="font-semibold text-lg">{getSelectedPlan()?.name}</p>
                    <p className="text-sm text-muted-foreground">
                      Valor Base ({getPeriodLabel(billingPeriod)}): {formatPrice(getCurrentPlanPrice())}
                    </p>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    {/* Discount Percentage */}
                    <div className="space-y-2">
                      <Label>Percentual de Desconto (%)</Label>
                      <Input
                        type="number"
                        min="0"
                        max="100"
                        value={discountData.percentage}
                        onChange={(e) => setDiscountData({ ...discountData, percentage: parseFloat(e.target.value) || 0 })}
                      />
                    </div>

                    {/* Discount Cycles */}
                    <div className="space-y-2">
                      <Label>Número de Ciclos</Label>
                      <Input
                        type="number"
                        min="0"
                        value={discountData.cycles}
                        onChange={(e) => setDiscountData({ ...discountData, cycles: Math.max(0, parseInt(e.target.value) || 0) })}
                      />
                      <p className="text-xs text-muted-foreground">
                        Próximas {discountData.cycles} {discountData.cycles === 1 ? 'fatura' : 'faturas'} com desconto
                      </p>
                    </div>
                  </div>

                  {/* Calculated Price */}
                  <div className="bg-gradient-to-r from-primary/10 to-primary/5 p-4 rounded-lg">
                    <div className="flex items-center gap-2 mb-2">
                      <Calculator className="w-4 h-4 text-primary" />
                      <span className="text-sm font-medium">Valor Calculado</span>
                    </div>
                    <div className="flex items-baseline gap-2">
                      <span className="text-2xl font-bold text-primary">
                        {formatPrice(calculateDiscountedPrice())}
                      </span>
                      {discountData.percentage > 0 && (
                        <span className="text-sm text-muted-foreground line-through">
                          {formatPrice(getCurrentPlanPrice())}
                        </span>
                      )}
                    </div>
                    {discountData.percentage > 0 && (
                      <p className="text-xs text-green-500 mt-1">
                        Economia de {formatPrice(getCurrentPlanPrice() - calculateDiscountedPrice())} ({discountData.percentage}% OFF)
                      </p>
                    )}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancelar
            </Button>
            <Button type="submit" disabled={loading}>
              {loading ? "Salvando..." : "Salvar"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
