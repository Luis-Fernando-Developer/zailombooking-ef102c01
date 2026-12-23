import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { BookingLogo } from "@/components/BookingLogo";
import { ArrowLeft, Building2, Percent, MessageSquare, Bot } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/lib/supabaseClient";
import { syncBuilderPlan } from "@/lib/syncBuilderPlan";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Card as UiCard, CardContent as UiCardContent } from "@/components/ui/card";

interface CompanyForm {
  name: string;
  slug: string;
  owner_name: string;
  owner_email: string;
  owner_phone: string;
  owner_cpf: string;
  address: string;
  plan_id: string;
  billing_period: "monthly" | "quarterly" | "annual";
  extra_whatsapp_instances: number;
  provision_flow: boolean;
  trial_enabled: boolean;
  trial_days: number;
  discount_enabled: boolean;
  discount_percentage: number;
  discount_cycles: number;
  coupon_code: string;
}

export default function CreateCompany() {
  const navigate = useNavigate();
  const { toast } = useToast();
  const [isLoading, setIsLoading] = useState(false);
  const [formData, setFormData] = useState<CompanyForm>({
    name: "",
    slug: "",
    owner_name: "",
    owner_email: "",
    owner_phone: "",
    owner_cpf: "",
    address: "",
    plan_id: "",
    billing_period: "monthly",
    extra_whatsapp_instances: 0,
    provision_flow: true,
    trial_enabled: false,
    trial_days: 7,
    discount_enabled: false,
    discount_percentage: 0,
    discount_cycles: 1,
    coupon_code: "",
  });
  const [plans, setPlans] = useState<any[]>([]);
  const [plansLoading, setPlansLoading] = useState(true);
  const [couponPreview, setCouponPreview] = useState<any>(null);
  const [couponLoading, setCouponLoading] = useState(false);

  useEffect(() => {
    const loadPlans = async () => {
      const { data } = await supabase.from("subscription_plans").select("id,name,monthly_price,quarterly_price,annual_price").eq("is_active", true);
      const rows = data || [];
      setPlans(rows);
      const starter = rows.find((p: any) => String(p.name).toLowerCase() === "starter");
      if (starter) setFormData(prev => ({ ...prev, plan_id: prev.plan_id || starter.id }));
      setPlansLoading(false);
    };
    loadPlans();
  }, []);

  const selectedPlan = plans.find((p: any) => p.id === formData.plan_id);
  const basePrice = selectedPlan
    ? formData.billing_period === "annual" ? Number(selectedPlan.annual_price) : formData.billing_period === "quarterly" ? Number(selectedPlan.quarterly_price) : Number(selectedPlan.monthly_price)
    : 0;
  const discountValue = formData.discount_enabled ? Math.min(100, Math.max(0, formData.discount_percentage)) : 0;
  const firstChargeValue = formData.coupon_code.trim() && couponPreview ? Number(couponPreview.discounted_amount) : Number((basePrice * (1 - discountValue / 100)).toFixed(2));

  const applyCoupon = async () => {
    if (!formData.coupon_code.trim() || !selectedPlan) {
      toast({ title: "Cupom e plano obrigatórios", description: "Informe o cupom e selecione o plano.", variant: "destructive" });
      return;
    }
    setCouponLoading(true);
    setCouponPreview(null);
    try {
      const { data, error } = await supabase.functions.invoke("validate-subscription-coupon", {
        body: { code: formData.coupon_code.trim().toUpperCase(), plan_id: selectedPlan.id, billing_period: formData.billing_period, original_amount: basePrice },
      });
      if (error || !data?.valid) throw new Error(data?.error || error?.message || "Cupom inválido.");
      setCouponPreview(data);
      toast({ title: "Cupom válido", description: "O desconto será validado novamente ao criar a assinatura." });
    } catch (error) {
      setCouponPreview(null);
      toast({ title: "Cupom não aplicado", description: error instanceof Error ? error.message : "Cupom inválido.", variant: "destructive" });
    } finally {
      setCouponLoading(false);
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const { name, value } = e.target;
    setFormData(prev => ({
      ...prev,
      [name]: value
    }));

    // Auto-generate slug from company name
    if (name === 'name') {
      const slug = value
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "") // Remove accents
        .replace(/[^a-z0-9\s-]/g, "") // Remove special chars
        .replace(/\s+/g, "-") // Replace spaces with hyphens
        .replace(/-+/g, "-") // Replace multiple hyphens with single
        .trim();
      
      setFormData(prev => ({
        ...prev,
        slug
      }));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    if (formData.coupon_code.trim() && !couponPreview) {
      toast({ title: "Valide o cupom", description: "Clique em Validar para confirmar o desconto antes de criar a empresa.", variant: "destructive" });
      setIsLoading(false);
      return;
    }

    try {
      // 1. Verificar se o slug já existe
      const { data: existingCompany } = await supabase
        .from('companies')
        .select('id')
        .eq('slug', formData.slug)
        .maybeSingle();

      if (existingCompany) {
        toast({
          title: "URL já existe",
          description: "Esta URL personalizada já está em uso. Escolha outra.",
          variant: "destructive",
        });
        setIsLoading(false);
        return;
      }

      // 2. A identidade Auth é resolvida no backend.
      // O mesmo proprietário pode ter várias empresas e reutilizamos a identidade global.
      // 3. Primeiro criar a empresa diretamente (only use fields that exist in schema)
      const { data: companyData, error: companyError } = await supabase
        .from('companies')
        .insert([{
          name: formData.name,
          slug: formData.slug,
          owner_name: formData.owner_name,
          owner_email: formData.owner_email,
          owner_phone: formData.owner_phone,
          owner_cpf: formData.owner_cpf.replace(/\D/g, ""),
          address: formData.address,
          plan_id: formData.plan_id,
          billing_period: formData.billing_period,
          extra_whatsapp_instances: formData.extra_whatsapp_instances,
          status: 'pending_payment'
        }])
        .select()
        .single();

      if (companyError) throw companyError;
      
      // 4. Criar usuário no Supabase Auth via Edge Function (Admin) para evitar limites de email
      console.log("Invocando create-admin-user...");
      const { data: authData, error: authError } = await supabase.functions.invoke('create-admin-user', {
        body: {
          email: formData.owner_email,
          metadata: {
            owner_name: formData.owner_name,
            owner_cpf: formData.owner_cpf.replace(/\D/g, ""),
            owner_phone: formData.owner_phone,
            company_id: companyData.id,
            plan_id: formData.plan_id,
            billing_period: formData.billing_period,
            discount_percentage: discountValue,
            discount_cycles: formData.discount_enabled ? Math.max(1, formData.discount_cycles) : 0,
            coupon_code: formData.coupon_code.trim().toUpperCase(),
            extra_whatsapp_instances: formData.extra_whatsapp_instances,
            provision_flow: formData.provision_flow,
            trial_enabled: formData.trial_enabled,
            trial_days: formData.trial_days,
            company_name: formData.name
          }
        }
      });

      if (authError || !authData?.user) {
        // FunctionsHttpError exibe apenas uma mensagem genérica. A Edge Function
        // devolve o motivo real no corpo da resposta, então lemos esse corpo antes
        // de apresentar o erro ao Super Admin.
        let backendError = authError?.message || "Erro desconhecido na Edge Function";

        if (authError && "context" in authError) {
          try {
            const response = (authError as any).context;
            if (response && typeof response.json === "function") {
              const body = await response.json();
              backendError = body?.error || body?.message || backendError;
            }
          } catch {
            // A resposta pode já ter sido consumida ou não ser JSON.
          }
        }

        console.error("Erro no Auth via Edge Function:", {
          message: authError?.message,
          backendError,
          authError,
        });

        // Se falhar o Auth, removemos a empresa para evitar dados órfãos
        // e slug bloqueado.
        await supabase.from('companies').delete().eq('id', companyData.id);

        throw new Error(`Erro ao criar usuário: ${backendError}`);
      }


      // O backend já criou o vínculo owner e devolve seu ID.
      // Não consultamos employees pelo navegador porque essa tabela possui RLS por empresa.
      if (!authData?.owner_employee_id) {
        await supabase.from('companies').delete().eq('id', companyData.id);
        throw new Error("A credencial foi criada, mas o vínculo do proprietário não foi confirmado pelo backend.");
      }

      // A criação do usuário pelo Super Admin também provisiona a assinatura
      // recorrente do plano Starter mensal no Asaas. O retorno fica em
      // authData.billing; não criamos uma cobrança avulsa aqui.
      if (formData.trial_enabled) {
        if (!authData?.trial?.success) {
          await supabase.from('companies').delete().eq('id', companyData.id);
          throw new Error(authData?.trial?.error || "Não foi possível iniciar o período de teste.");
        }
        console.log("✅ Trial iniciado:", authData.trial);
      } else {
        if (authData?.billing?.error || !authData?.billing?.subscription_id) {
          await supabase.from('companies').delete().eq('id', companyData.id);
          throw new Error(authData?.billing?.error || "Não foi possível criar a assinatura Asaas. A empresa não foi concluída.");
        }
        console.log("✅ Assinatura Asaas provisionada:", authData.billing);
      }

      // Registrar a integração Flow de forma confiável. A ativação da senha
      // depende deste registro para disparar o provisionamento do workspace.
      if (formData.provision_flow) {
        const { data: existingIntegration, error: lookupError } = await supabase
          .from('chatbot_integration')
          .select('id')
          .eq('company_id', companyData.id)
          .maybeSingle();

        if (lookupError) {
          throw new Error(`Empresa criada, mas não foi possível verificar a integração Flow: ${lookupError.message}`);
        }

        if (!existingIntegration) {
          const { error: integrationError } = await supabase
            .from('chatbot_integration')
            .insert([{
              company_id: companyData.id,
              builder_base_url: 'https://fwoescubnnagdvwasbjl.supabase.co',
              builder_workspace_slug: companyData.slug,
              is_active: false,
              talkmap_provisioned: false,
            }]);

          if (integrationError) {
            throw new Error(`Empresa criada, mas não foi possível registrar a integração Flow: ${integrationError.message}`);
          }
        }
      }

      // Sincronizar tier do plano com o builder
      if (formData.provision_flow) {
        syncBuilderPlan(companyData.id, selectedPlan?.name, { chatbots: 1, messages: 700, integrations: 1 });
      }

      toast({
        title: "Cadastro empresarial criado",
        description: formData.trial_enabled
          ? `Trial de ${formData.trial_days} dias iniciado. O proprietário receberá o link para criar a senha.`
          : "A empresa ficará pendente até o pagamento e a criação da senha pelo link enviado por e-mail.",
      });

      navigate("/super-admin/painel");
    } catch (error) {
      console.error("Erro ao criar empresa:", error);
      toast({
        title: "Erro ao criar empresa",
        description: error instanceof Error ? error.message : "Ocorreu um erro ao cadastrar a empresa. Tente novamente.",
        variant: "destructive",
      });
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-gradient-hero">
      {/* Header */}
      <header className="border-b border-primary/20 bg-card/30 backdrop-blur-sm">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4">
          <div className="flex items-center justify-between">
            <BookingLogo />
            <Button variant="outline" onClick={() => navigate("/super-admin/painel")}>
              <ArrowLeft className="w-4 h-4 mr-2" />
              Voltar
            </Button>
          </div>
        </div>
      </header>

      <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20">
          <CardHeader>
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 bg-gradient-primary rounded-lg flex items-center justify-center">
                <Building2 className="w-6 h-6 text-white" />
              </div>
              <div>
                <CardTitle className="text-2xl text-gradient">Adicionar Nova Empresa</CardTitle>
                <CardDescription>
                  Cadastre uma nova empresa no sistema
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="space-y-6">
              <div className="grid md:grid-cols-2 gap-6">
                <div className="space-y-2">
                  <Label htmlFor="name">Nome da Empresa *</Label>
                  <Input
                    id="name"
                    name="name"
                    value={formData.name}
                    onChange={handleInputChange}
                    placeholder="Ex: Barbearia do João"
                    required
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="slug">URL Personalizada *</Label>
                  <Input
                    id="slug"
                    name="slug"
                    value={formData.slug}
                    onChange={handleInputChange}
                    placeholder="barbearia-do-joao"
                    required
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="owner_name">Nome de quem terá a posse inicial *</Label>
                  <Input
                    id="owner_name"
                    name="owner_name"
                    value={formData.owner_name}
                    onChange={handleInputChange}
                    placeholder="João Silva"
                    required
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="owner_email">E-mail de quem terá a posse inicial da empresa *</Label>
                  <Input
                    id="owner_email"
                    name="owner_email"
                    type="email"
                    value={formData.owner_email}
                    onChange={handleInputChange}
                    placeholder="joao@exemplo.com"
                    required
                  />
                  <p className="text-xs text-muted-foreground">
                    Essa pessoa recebe o e-mail de confirmação como proprietária temporária e, após confirmar,
                    tem 24 horas para vincular o proprietário real da empresa.
                  </p>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="owner_phone">Telefone de quem terá a posse inicial</Label>
                  <Input
                    id="owner_phone"
                    name="owner_phone"
                    value={formData.owner_phone}
                    onChange={handleInputChange}
                    placeholder="(11) 99999-9999"
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="owner_cpf">CPF/CNPJ de quem terá a posse inicial *</Label>
                  <Input
                    id="owner_cpf"
                    name="owner_cpf"
                    value={formData.owner_cpf}
                    onChange={handleInputChange}
                    placeholder="000.000.000-00 ou 00.000.000/0000-00"
                    required
                  />
                </div>
              </div>

              <UiCard className="md:col-span-2 border-primary/20 bg-primary/5">
                <UiCardContent className="pt-5 space-y-5">
                  <div className="flex items-center gap-2">
                    <Building2 className="w-4 h-4 text-primary" />
                    <h3 className="font-semibold">Plano e cobrança</h3>
                  </div>
                  <div className="grid md:grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label>Plano *</Label>
                      <Select value={formData.plan_id} onValueChange={(v) => { setFormData(prev => ({ ...prev, plan_id: v })); setCouponPreview(null); }}>
                        <SelectTrigger><SelectValue placeholder={plansLoading ? "Carregando planos..." : "Selecione o plano"} /></SelectTrigger>
                        <SelectContent>
                          {plans.map((plan: any) => <SelectItem key={plan.id} value={plan.id}>{plan.name}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-2">
                      <Label>Período de cobrança *</Label>
                      <Select value={formData.billing_period} onValueChange={(v: any) => { setFormData(prev => ({ ...prev, billing_period: v })); setCouponPreview(null); }}>
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="monthly">Mensal</SelectItem>
                          <SelectItem value="quarterly">Trimestral</SelectItem>
                          <SelectItem value="annual">Anual</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-4 space-y-3">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <Label>Ativar período de teste (trial)</Label>
                        <p className="text-xs text-muted-foreground">Disponível somente no cadastro manual. Não cria cobrança no Asaas.</p>
                      </div>
                      <Switch checked={formData.trial_enabled} onCheckedChange={(v) => setFormData(prev => ({ ...prev, trial_enabled: v, discount_enabled: v ? false : prev.discount_enabled, coupon_code: v ? "" : prev.coupon_code }))} />
                    </div>
                    {formData.trial_enabled && (
                      <div className="space-y-2 max-w-xs">
                        <Label>Duração do teste</Label>
                        <Select value={String(formData.trial_days)} onValueChange={(v) => setFormData(prev => ({ ...prev, trial_days: Number(v) as 7 | 14 | 30 }))}>
                          <SelectTrigger><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="7">7 dias</SelectItem>
                            <SelectItem value="14">14 dias</SelectItem>
                            <SelectItem value="30">30 dias</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    )}
                  </div>
                  <div className="grid md:grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label>Instâncias WhatsApp extras</Label>
                      <Input type="number" min="0" value={formData.extra_whatsapp_instances} onChange={(e) => setFormData(prev => ({ ...prev, extra_whatsapp_instances: Math.max(0, parseInt(e.target.value) || 0) }))} />
                      <p className="text-xs text-muted-foreground">Somadas ao limite normal do plano.</p>
                    </div>
                    <div className="flex items-center justify-between rounded-lg border border-primary/20 p-3">
                      <div className="flex items-center gap-2">
                        <Bot className="w-4 h-4 text-primary" />
                        <div><Label>Provisionar Zailom Flow</Label><p className="text-xs text-muted-foreground">Herdará o nível do plano Booking.</p></div>
                      </div>
                      <Switch checked={formData.provision_flow} onCheckedChange={(v) => setFormData(prev => ({ ...prev, provision_flow: v }))} />
                    </div>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="acquisition-coupon-code">Cupom de aquisição (opcional)</Label>
                    <div className="flex gap-2">
                      <Input id="acquisition-coupon-code" disabled={formData.trial_enabled} value={formData.coupon_code} onChange={(e) => { setFormData(prev => ({ ...prev, coupon_code: e.target.value.toUpperCase().replace(/\s+/g, ""), discount_enabled: e.target.value.trim() ? false : prev.discount_enabled })); setCouponPreview(null); }} placeholder="Ex.: ZAILOM20" maxLength={40} />
                      <Button type="button" variant="outline" onClick={applyCoupon} disabled={couponLoading || !formData.coupon_code.trim() || !selectedPlan}>{couponLoading ? "Validando..." : "Validar"}</Button>
                    </div>
                    {couponPreview && <p className="text-xs text-green-600">Cupom válido: desconto de R$ {Number(couponPreview.discount_amount).toFixed(2).replace(".", ",")}. Total inicial: <strong>R$ {Number(couponPreview.discounted_amount).toFixed(2).replace(".", ",")}</strong>.</p>}
                    <p className="text-xs text-muted-foreground">Cupom válido para o plano/período selecionado. Não acumula com desconto especial manual.</p>
                  </div>
                  <div className="rounded-lg border border-primary/20 p-4 space-y-4">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2"><Percent className="w-4 h-4 text-primary" /><Label>Aplicar Desconto Especial</Label></div>
                      <Switch checked={formData.discount_enabled} disabled={formData.trial_enabled || !!formData.coupon_code.trim()} onCheckedChange={(v) => setFormData(prev => ({ ...prev, discount_enabled: v, coupon_code: v ? "" : prev.coupon_code, discount_cycles: v ? Math.max(1, prev.discount_cycles) : prev.discount_cycles }))} />
                    </div>
                    {formData.discount_enabled && (
                      <div className="grid md:grid-cols-2 gap-4">
                        <div className="space-y-2">
                          <Label>Percentual de desconto (%)</Label>
                          <Input type="number" min="0" max="100" value={formData.discount_percentage} onChange={(e) => setFormData(prev => ({ ...prev, discount_percentage: Math.min(100, Math.max(0, Number(e.target.value) || 0)) }))} />
                        </div>
                        <div className="space-y-2">
                          <Label>Número de ciclos</Label>
                          <Input type="number" min="1" value={formData.discount_cycles} onChange={(e) => setFormData(prev => ({ ...prev, discount_cycles: Math.max(1, parseInt(e.target.value) || 1) }))} />
                          <p className="text-xs text-muted-foreground">Quantidade de cobranças com desconto. Mínimo de 1 ciclo.</p>
                        </div>
                      </div>
                    )}
                    {selectedPlan && <div className="text-sm">
                      <span>Plano {selectedPlan.name} · {formData.billing_period === "annual" ? "Anual" : formData.billing_period === "quarterly" ? "Trimestral" : "Mensal"}: </span>
                      <strong>R$ {basePrice.toFixed(2).replace(".", ",")}</strong>
                      {formData.discount_enabled && <span> → cobrança inicial: <strong>R$ {firstChargeValue.toFixed(2).replace(".", ",")}</strong></span>}
                    </div>}
                  </div>
                </UiCardContent>
              </UiCard>

              <div className="space-y-2">
                <Label htmlFor="address">Endereço</Label>
                <Textarea
                  id="address"
                  name="address"
                  value={formData.address}
                  onChange={handleInputChange}
                  placeholder="Rua das Flores, 123 - Centro, São Paulo - SP"
                  rows={3}
                />
              </div>

              <div className="flex gap-4 pt-6">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => navigate("/super-admin/painel")}
                  className="flex-1"
                >
                  Cancelar
                </Button>
                <Button
                  type="submit"
                  variant="neon"
                  disabled={isLoading || plansLoading || !formData.plan_id}
                  className="flex-1"
                >
                  {isLoading ? "Criando..." : "Criar Empresa"}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
