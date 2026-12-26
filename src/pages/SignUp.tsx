import { useState, useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { BookingLogo } from "@/components/BookingLogo";
import { PhoneInput } from "@/components/ui/phone-input";
import { Building2, User, Mail, FileText, Check, X, CreditCard, Zap, Crown, Rocket, Gem } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/lib/supabaseClient";
import { PolicyAcceptance } from "@/components/legal/PolicyAcceptance";
import { POLICY_VERSION } from "@/lib/policies";

function validateCpfCnpj(value: string): { valid: boolean; kind: "CPF" | "CNPJ" } {
  const digits = value.replace(/\D/g, "");
  if (digits.length === 11) {
    if (/^(\d)\1{10}$/.test(digits)) return { valid: false, kind: "CPF" };
    const nums = digits.split("").map(Number);
    const check = (length: number, start: number) => {
      const sum = nums.slice(0, length).reduce((total, n, i) => total + n * (start - i), 0);
      const rest = (sum * 10) % 11;
      return rest === 10 ? 0 : rest;
    };
    return { valid: check(9, 10) === nums[9] && check(10, 11) === nums[10], kind: "CPF" };
  }
  if (digits.length === 14) {
    if (/^(\d)\1{13}$/.test(digits)) return { valid: false, kind: "CNPJ" };
    const nums = digits.split("").map(Number);
    const weights1 = [5,4,3,2,9,8,7,6,5,4,3,2];
    const sum1 = nums.slice(0, 12).reduce((total, n, i) => total + n * weights1[i], 0);
    const r1 = sum1 % 11;
    const d1 = r1 < 2 ? 0 : 11 - r1;
    const weights2 = [6,5,4,3,2,9,8,7,6,5,4,3,2];
    const sum2 = [...nums.slice(0, 12), d1].reduce((total, n, i) => total + n * weights2[i], 0);
    const r2 = sum2 % 11;
    const d2 = r2 < 2 ? 0 : 11 - r2;
    return { valid: d1 === nums[12] && d2 === nums[13], kind: "CNPJ" };
  }
  return { valid: false, kind: digits.length > 11 ? "CNPJ" : "CPF" };
}


import { syncBuilderPlan } from "@/lib/syncBuilderPlan";

// Mapeamento plano Flow-Appoint → plano builder-flow-api
const PLAN_TO_BUILDER: Record<string, string> = {
  Prata: "starter",
  Ouro: "pro",
  Diamante: "business",
};

interface Plan {
  id: string;
  name: string;
  monthly_price: number;
  quarterly_price: number;
  annual_price: number;
  features: string[];
  is_active: boolean;
}

const iconMap: Record<string, any> = {
  Prata: Zap,
  Ouro: Crown,
  Diamante: Rocket,
  Ruby: Gem,
};

export default function SignUp() {
  const [searchParams] = useSearchParams();
  const preselectedPlanId = searchParams.get("plan");
  const periodParam = searchParams.get("period") || "monthly";

  const [plans, setPlans] = useState<Plan[]>([]);
  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(preselectedPlanId);
  const [billingPeriod, setBillingPeriod] = useState<"monthly" | "quarterly" | "annual">(
    periodParam as any
  );
  const [billingType, setBillingType] = useState<"PIX" | "BOLETO" | "CREDIT_CARD">("PIX");
  const [couponCode, setCouponCode] = useState("");
  const [couponPreview, setCouponPreview] = useState<any>(null);
  const [isApplyingCoupon, setIsApplyingCoupon] = useState(false);
  const [segments, setSegments] = useState<{ id: string; slug: string; name: string }[]>([]);
  const [segmentsLoading, setSegmentsLoading] = useState(false);
  const [segmentsError, setSegmentsError] = useState(false);
  const [niches, setNiches] = useState<{ id: string; slug: string; name: string; segment_id: string }[]>([]);
  const [formData, setFormData] = useState({
    companyName: "",
    customUrl: "",
    ownerName: "",
    ownerCpf: "",
    ownerMail: "",
    companySlogan: "",
    companyEmail: "",
    possessionEmail: "",
    ownerPhone: "",
    companyCnpj: "",
    companySegment: "",
    companyNiche: "",
    cardHolder: "",
    cardNumber: "",
    cardExpMonth: "",
    cardExpYear: "",
    cardCcv: "",
    cardZip: "",
    cardAddrNumber: "",
  });
  const [bookingUrlType, setBookingUrlType] = useState<"path" | "subdomain" | "custom_domain">("path");
  const [customDomain, setCustomDomain] = useState("");
  const [bookingSubdomain, setBookingSubdomain] = useState("");
  const [urlAvailable, setUrlAvailable] = useState<boolean | null>(null);
  const [isCheckingUrl, setIsCheckingUrl] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [acceptedPolicies,setAcceptedPolicies]=useState(false);
  const { toast } = useToast();

  useEffect(() => {
    fetchPlans();
    fetchSegmentsAndNiches();
  }, []);

  const fetchSegmentsAndNiches = async () => {
    setSegmentsLoading(true);
    setSegmentsError(false);
    try {
      const [segRes, nicheRes] = await Promise.all([
        supabase.from("company_segments").select("id,slug,name").eq("is_active", true).order("sort_order"),
        supabase.from("company_niches").select("id,slug,name,segment_id").eq("is_active", true).order("sort_order"),
      ]);
      if (segRes.error) throw new Error(`Segmentos: ${segRes.error.message}`);
      if (nicheRes.error) throw new Error(`Nichos: ${nicheRes.error.message}`);
      setSegments(segRes.data || []);
      setNiches(nicheRes.data || []);
      if (!(segRes.data || []).length) {
        setSegmentsError(true);
        console.error("O catálogo de segmentos retornou vazio.");
      }
    } catch (err) {
      console.error("Erro ao buscar segmentos/nichos:", err);
      setSegments([]);
      setNiches([]);
      setSegmentsError(true);
      toast({
        title: "Não foi possível carregar os segmentos",
        description: "O catálogo da empresa está indisponível. Tente novamente em instantes.",
        variant: "destructive",
      });
    } finally {
      setSegmentsLoading(false);
    }
  };


  const fetchPlans = async () => {
    try {
      const { data, error } = await supabase
        .from("subscription_plans")
        .select("*")
        .eq("is_active", true)
        .order("monthly_price");
      if (error) throw error;
      const parsed = (data || []).map((p) => ({
        ...p,
        features: Array.isArray(p.features)
          ? p.features
          : JSON.parse((p.features as string) || "[]"),
      }));
      setPlans(parsed);
    } catch (err) {
      console.error("Erro ao buscar planos:", err);
    }
  };

  const selectedPlan = plans.find((p) => p.id === selectedPlanId) || null;
  const ownerCpfDigits = formData.ownerCpf.replace(/\D/g, "");
  const companyCnpjDigits = formData.companyCnpj.replace(/\D/g, "");
  const ownerCpfValidation = ownerCpfDigits.length === 11 ? validateCpfCnpj(formData.ownerCpf) : null;
  const companyCnpjValidation = companyCnpjDigits.length === 14 ? validateCpfCnpj(formData.companyCnpj) : null;

  const getPrice = (plan: Plan) => {
    if (billingPeriod === "quarterly") return plan.quarterly_price;
    if (billingPeriod === "annual") return plan.annual_price;
    return plan.monthly_price;
  };

  const getPeriodLabel = () => {
    if (billingPeriod === "quarterly") return "/trimestre";
    if (billingPeriod === "annual") return "/ano";
    return "/mês";
  };

  const handleInputChange = (field: string, value: string) => {
    setFormData((prev) => ({ ...prev, [field]: value }));
    if (field === "customUrl") setUrlAvailable(null);
  };

  const checkUrlAvailability = async () => {
    const value = bookingUrlType === "path" ? formData.customUrl : bookingUrlType === "subdomain" ? bookingSubdomain : customDomain;
    if (!value.trim()) return;
    setIsCheckingUrl(true);
    try {
      const column = bookingUrlType === "path" ? "slug" : bookingUrlType === "subdomain" ? "booking_subdomain" : "custom_domain";
      const normalized = value.trim().toLowerCase();
      const { data, error } = await supabase.from("companies").select("id").eq(column, normalized).maybeSingle();
      if (error) throw error;
      setUrlAvailable(!data);
    } catch {
      setUrlAvailable(false);
    } finally {
      setIsCheckingUrl(false);
    }
  };

  const formatCpf = (value: string) =>
    value
      .replace(/\D/g, "")
      .replace(/(\d{3})(\d)/, "$1.$2")
      .replace(/(\d{3})(\d)/, "$1.$2")
      .replace(/(\d{3})(\d{1,2})/, "$1-$2")
      .replace(/(-\d{2})\d+?$/, "$1");

  const formatCnpj = (value: string) =>
    value
      .replace(/\D/g, "")
      .replace(/(\d{2})(\d)/, "$1.$2")
      .replace(/(\d{3})(\d)/, "$1.$2")
      .replace(/(\d{3})(\d)/, "$1/$2")
      .replace(/(\d{4})(\d{1,2})/, "$1-$2")
      .replace(/(-\d{2})\d+?$/, "$1");

  const formatPrice = (price: number) =>
    new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(price);

  const applyCoupon = async () => {
    if (!couponCode.trim() || !selectedPlan) {
      toast({ title: "Cupom e plano obrigatórios", description: "Informe o cupom e selecione o plano.", variant: "destructive" });
      return;
    }
    setIsApplyingCoupon(true);
    setCouponPreview(null);
    try {
      const { data, error } = await supabase.functions.invoke("validate-subscription-coupon", {
        body: { code: couponCode.trim().toUpperCase(), plan_id: selectedPlan.id, billing_period: billingPeriod, original_amount: getPrice(selectedPlan) },
      });
      if (error || !data?.valid) throw new Error(data?.error || error?.message || "Não foi possível validar o cupom.");
      setCouponPreview(data);
      toast({ title: "Cupom aplicado", description: "O desconto será validado novamente no servidor durante a contratação." });
    } catch (error) {
      setCouponPreview(null);
      toast({ title: "Cupom não aplicado", description: error instanceof Error ? error.message : "Cupom inválido.", variant: "destructive" });
    } finally {
      setIsApplyingCoupon(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if(!acceptedPolicies){toast({title:"Aceite as políticas",description:"Leia e aceite Termos, Privacidade/LGPD e Cancelamento para continuar.",variant:"destructive"});return;}
    setIsLoading(true);
    if (couponCode.trim() && !couponPreview) {
      toast({ title: "Valide seu cupom", description: "Clique em Aplicar para confirmar o desconto antes de continuar.", variant: "destructive" });
      setIsLoading(false);
      return;
    }

    try {
      const selectedAddress = bookingUrlType === "path" ? formData.customUrl : bookingUrlType === "subdomain" ? bookingSubdomain : customDomain;
      if (!selectedAddress.trim() || !urlAvailable) {
        toast({ title: "Endereço indisponível", description: "Preencha e verifique o endereço escolhido.", variant: "destructive" });
        setIsLoading(false);
        return;
      }
      if (!selectedPlan) {
        toast({ title: "Selecione um plano", description: "Escolha um plano antes de continuar.", variant: "destructive" });
        setIsLoading(false);
        return;
      }
      if (selectedPlan.name === "Ruby") {
        toast({ title: "Plano Ruby", description: "Entre em contato para uma solução personalizada.", variant: "default" });
        setIsLoading(false);
        return;
      }
      const documentToValidate = formData.companyCnpj?.trim() ? formData.companyCnpj : formData.ownerCpf;
      const documentCheck = validateCpfCnpj(documentToValidate || "");
      if (!documentToValidate?.trim()) {
        toast({ title: "CPF/CNPJ obrigatório", description: "Informe o CPF do empresário ou o CNPJ da empresa.", variant: "destructive" });
        setIsLoading(false);
        return;
      }
      if (!documentCheck.valid) {
        toast({
          title: documentCheck.kind === "CNPJ" ? "CNPJ inválido" : "CPF inválido",
          description: documentCheck.kind === "CNPJ"
            ? "Confira os 14 dígitos e os dígitos verificadores do CNPJ."
            : "Confira os 11 dígitos e os dígitos verificadores do CPF.",
          variant: "destructive",
        });
        setIsLoading(false);
        return;
      }
      if (!formData.companySegment) {
        toast({ title: "Segmento obrigatório", description: "Selecione o segmento da empresa.", variant: "destructive" });
        setIsLoading(false);
        return;
      }
      if (!formData.companyNiche) {
        toast({ title: "Nicho obrigatório", description: "Selecione o nicho da empresa.", variant: "destructive" });
        setIsLoading(false);
        return;
      }

      const cpfCnpj = (formData.companyCnpj || formData.ownerCpf).replace(/\D/g, "");

      const payload: any = {
        company: {
          name: formData.companyName,
          slug: bookingUrlType === "path" ? formData.customUrl : formData.companyName.toLowerCase().normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
          booking_url_type: bookingUrlType,
          booking_subdomain: bookingUrlType === "subdomain" ? bookingSubdomain.trim().toLowerCase() : null,
          custom_domain: bookingUrlType === "custom_domain" ? customDomain.trim().toLowerCase() : null,
          owner_name: formData.ownerName,
          owner_email: formData.possessionEmail || formData.ownerMail,
          possession_email: formData.possessionEmail || formData.ownerMail,
          company_email: formData.companyEmail || null,
          slogan: formData.companySlogan || null,
          owner_phone: formData.ownerPhone || null,
          cpf_cnpj: cpfCnpj,
          cnpj: formData.companyCnpj || null,
          company_segment: formData.companySegment,
          company_niche: formData.companyNiche,
          plan_id: selectedPlan.id,
          billing_period: billingPeriod,
        },
        plan_id: selectedPlan.id,
        billing_period: billingPeriod,
        billing_type: billingType,
        coupon_code: couponCode.trim().toUpperCase(),
      };


      if (billingType === "CREDIT_CARD") {
        if (!formData.cardNumber || !formData.cardCcv || !formData.cardExpMonth || !formData.cardExpYear) {
          toast({ title: "Cartão incompleto", description: "Preencha todos os dados do cartão.", variant: "destructive" });
          setIsLoading(false);
          return;
        }
        payload.credit_card = {
          holderName: formData.cardHolder || formData.ownerName,
          number: formData.cardNumber.replace(/\s/g, ""),
          expiryMonth: formData.cardExpMonth,
          expiryYear: formData.cardExpYear,
          ccv: formData.cardCcv,
        };
        payload.credit_card_holder_info = {
          name: formData.ownerName,
          email: formData.ownerMail,
          cpfCnpj,
          postalCode: formData.cardZip,
          addressNumber: formData.cardAddrNumber || "S/N",
          phone: (formData.ownerPhone || "").replace(/\D/g, ""),
        };
      }

      const { data: result, error: invokeError } = await supabase.functions.invoke('signup-with-payment', {
        method: "POST",
        body: payload,
      });

      // supabase.functions.invoke não expõe o body em non-2xx — extrai manualmente.
      let serverError: string | null = null;
      if (invokeError && (invokeError as any).context?.response) {
        try {
          const r = await (invokeError as any).context.response.clone().json();
          serverError = r?.error || r?.message || null;
        } catch { /* ignore */ }
      }

      if (invokeError || !result?.ok || !result?.charge) {
        throw new Error(serverError || result?.error || invokeError?.message || "Não foi possível gerar a cobrança. Nenhum pagamento foi confirmado.");
      }

      // Garante persistência do segmento/nicho mesmo que a edge function
      // ainda não trate esses campos (fallback idempotente).
      if (result.company_id) {
        await supabase
          .from("companies")
          .update({
            company_segment: formData.companySegment,
            company_niche: formData.companyNiche,
          })
          .eq("id", result.company_id);
      }


      if(result.company_id) await supabase.rpc("record_policy_acceptance",{p_audience:"company",p_company_id:result.company_id,p_email:formData.ownerMail,p_version:POLICY_VERSION});
      toast({ title: "Cadastro criado!", description: "Conclua o pagamento para liberar o acesso." });
      // Redirect to pending payment page
      window.location.href = `/signup/aguardando/${result.company_id}`;
    } catch (error: any) {
      console.error("❌ Erro ao cadastrar:", error);
      toast({ title: "Erro ao cadastrar empresa", description: error?.message || "Tente novamente.", variant: "destructive" });
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-gradient-hero p-4">
      <div className="absolute inset-0">
        <div className="absolute top-20 left-20 w-72 h-72 bg-neon-violet/10 rounded-full blur-3xl animate-pulse-glow"></div>
        <div className="absolute bottom-20 right-20 w-96 h-96 bg-neon-pink/10 rounded-full blur-3xl animate-float"></div>
      </div>

      <div className="relative z-10 max-w-4xl mx-auto">
        <div className="text-center mb-8">
          <BookingLogo className="justify-center mb-6" />
          <h1 className="text-3xl font-bold text-gradient mb-2">Cadastre seu Estabelecimento</h1>
          <p className="text-muted-foreground">Comece sua transformação digital hoje mesmo</p>
        </div>

        {/* ── Plan Selection ── */}
        <div className="mb-8">
          <h2 className="text-xl font-semibold text-center mb-2">Escolha seu Plano</h2>

          {/* Billing period toggle */}
          <div className="flex justify-center gap-2 mb-6">
            {(["monthly", "quarterly", "annual"] as const).map((p) => (
              <Button
                key={p}
                type="button"
                size="sm"
                variant={billingPeriod === p ? "neon" : "outline"}
                onClick={() => { setBillingPeriod(p); setCouponPreview(null); }}
              >
                {p === "monthly" ? "Mensal" : p === "quarterly" ? "Trimestral (-10%)" : "Anual (-20%)"}
              </Button>
            ))}
          </div>

          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {plans.map((plan) => {
              const Icon = iconMap[plan.name] || Zap;
              const isSelected = selectedPlanId === plan.id;
              const isRuby = plan.name === "Ruby";
              const price = getPrice(plan);

              return (
                <Card
                  key={plan.id}
                  className={`cursor-pointer transition-all duration-200 ${
                    isSelected
                      ? "border-primary ring-2 ring-primary/50 bg-primary/10"
                      : "border-primary/20 bg-card/50 hover:border-primary/50"
                  }`}
                  onClick={() => { setSelectedPlanId(plan.id); setCouponPreview(null); }}
                >
                  <CardHeader className="text-center pb-2">
                    <div className="w-12 h-12 bg-gradient-primary rounded-lg flex items-center justify-center mx-auto mb-2">
                      <Icon className="w-6 h-6 text-white" />
                    </div>
                    <CardTitle className="text-lg">{plan.name}</CardTitle>
                    <div className="pt-1">
                      {isRuby ? (
                        <span className="text-sm text-muted-foreground">Sob consulta</span>
                      ) : (
                        <>
                          <span className="text-2xl font-bold text-gradient">{formatPrice(price)}</span>
                          <span className="text-xs text-muted-foreground">{getPeriodLabel()}</span>
                        </>
                      )}
                    </div>
                  </CardHeader>
                  <CardContent className="pt-0">
                    <ul className="space-y-1">
                      {plan.features.map((f, i) => (
                        <li key={i} className="flex items-start gap-2 text-xs">
                          <Check className="w-3 h-3 text-primary mt-0.5 shrink-0" />
                          <span>{f}</span>
                        </li>
                      ))}
                    </ul>
                    {isSelected && (
                      <div className="mt-3 text-center">
                        <span className="text-xs font-medium text-primary">✓ Selecionado</span>
                      </div>
                    )}
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </div>

        {/* ── Registration Form ── */}
        <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/30">
          <CardHeader>
            <CardTitle className="text-2xl text-center">Dados do Estabelecimento</CardTitle>
            <CardDescription className="text-center">Preencha as informações para criar sua conta</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="space-y-6">
              {/* Company Name */}
              <div className="space-y-2">
                <Label htmlFor="companyName">Nome da Empresa *</Label>
                <div className="relative">
                  <Building2 className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground w-4 h-4" />
                  <Input id="companyName" placeholder="Ex: Viking Barbearia" value={formData.companyName} onChange={(e) => handleInputChange("companyName", e.target.value)} className="pl-10 bg-background/50 border-primary/30 focus:border-primary" required />
                </div>
              </div>

              {/* Modelo de endereço */}
              <div className="space-y-3">
                <Label htmlFor="bookingUrlType">Tipo de endereço *</Label>
                <Select value={bookingUrlType} onValueChange={(value: "path" | "subdomain" | "custom_domain") => { setBookingUrlType(value); setUrlAvailable(null); }}>
                  <SelectTrigger id="bookingUrlType" className="bg-background/50 border-primary/30"><SelectValue placeholder="Selecione o tipo de endereço" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="custom_domain">URL própria</SelectItem>
                    <SelectItem value="subdomain">Subdomínio</SelectItem>
                    <SelectItem value="path">Path</SelectItem>
                  </SelectContent>
                </Select>
                {bookingUrlType === "path" && <div className="space-y-2">
                  <Label htmlFor="customUrl">URL Personalizada *</Label>
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-muted-foreground whitespace-nowrap">booking.zailom.com/</span>
                    <Input id="customUrl" placeholder="viking-barbearia" value={formData.customUrl} onChange={(e) => handleInputChange("customUrl", e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))} className="bg-background/50 border-primary/30" required />
                  </div>
                </div>}
                {bookingUrlType === "subdomain" && <div className="space-y-2">
                  <Label htmlFor="bookingSubdomain">Subdomínio *</Label>
                  <div className="flex items-center gap-2">
                    <Input id="bookingSubdomain" placeholder="viking-barbearia" value={bookingSubdomain} onChange={(e) => { setBookingSubdomain(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "")); setUrlAvailable(null); }} className="bg-background/50 border-primary/30" required />
                    <span className="text-sm text-muted-foreground whitespace-nowrap">.zailom.com</span>
                  </div>
                </div>}
                {bookingUrlType === "custom_domain" && <div className="space-y-2">
                  <Label htmlFor="customDomain">Digite seu domínio *</Label>
                  <Input id="customDomain" placeholder="agenda.suaempresa.com.br" value={customDomain} onChange={(e) => { setCustomDomain(e.target.value.toLowerCase().trim()); setUrlAvailable(null); }} className="bg-background/50 border-primary/30" required />
                </div>}
                <div className="flex items-center gap-2">
                  <Button type="button" variant="outline" onClick={checkUrlAvailability} disabled={isCheckingUrl || !(bookingUrlType === "path" ? formData.customUrl : bookingUrlType === "subdomain" ? bookingSubdomain : customDomain).trim()} size="sm">Verificar</Button>
                  {isCheckingUrl && <span className="text-xs text-muted-foreground">Verificando...</span>}
                  {urlAvailable === false && <span className="text-sm text-red-500">Endereço não disponível.</span>}
                  {urlAvailable === true && <span className="text-sm text-green-500">Endereço disponível!</span>}
                </div>
              </div>

              {/* Owner Name */}
              <div className="space-y-2">
                <Label htmlFor="ownerName">Nome do Empresário *</Label>
                <div className="relative">
                  <User className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground w-4 h-4" />
                  <Input id="ownerName" placeholder="João Silva" value={formData.ownerName} onChange={(e) => handleInputChange("ownerName", e.target.value)} className="pl-10 bg-background/50 border-primary/30 focus:border-primary" required />
                </div>
              </div>

              {/* CPF */}
              <div className="space-y-2">
                <Label htmlFor="ownerCpf">CPF do Empresário *</Label>
                <div className="relative">
                  <FileText className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground w-4 h-4" />
                  <Input id="ownerCpf" placeholder="000.000.000-00" value={formData.ownerCpf} onChange={(e) => handleInputChange("ownerCpf", formatCpf(e.target.value))} className="pl-10 bg-background/50 border-primary/30 focus:border-primary" maxLength={14} aria-invalid={ownerCpfValidation ? !ownerCpfValidation.valid : undefined} required />
                </div>
                {ownerCpfValidation && !ownerCpfValidation.valid && (
                  <p className="text-xs text-destructive">CPF inválido. Confira os dígitos informados.</p>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="companySlogan">Slogan da Empresa</Label>
                <Input id="companySlogan" placeholder="Ex: Seu estilo, nosso cuidado" value={formData.companySlogan} onChange={(e) => handleInputChange("companySlogan", e.target.value)} className="bg-background/50 border-primary/30 focus:border-primary" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="companyEmail">E-mail da Empresa</Label>
                <Input id="companyEmail" type="email" placeholder="contato@empresa.com" value={formData.companyEmail} onChange={(e) => handleInputChange("companyEmail", e.target.value)} className="bg-background/50 border-primary/30 focus:border-primary" />
                <p className="text-xs text-muted-foreground">Dados da empresa ficam separados dos dados de quem terá a posse inicial. Quem cadastrar recebe a posse temporária por e-mail e terá 24 horas, após confirmar a criação, para vincular o proprietário real.</p>
              </div>

              {/* Email */}
              <div className="space-y-2">
                <Label htmlFor="ownerMail">E-mail de quem terá a posse inicial da empresa *</Label>
                <div className="relative">
                  <Mail className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground w-4 h-4" />
                  <Input id="ownerMail" type="email" placeholder="empresa@exemplo.com" value={formData.ownerMail} onChange={(e) => { handleInputChange("ownerMail", e.target.value); handleInputChange("possessionEmail", e.target.value); }} className="pl-10 bg-background/50 border-primary/30 focus:border-primary" required />
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="companyCnpj">CNPJ da Empresa (opcional)</Label>
                <div className="relative">
                  <Building2 className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground w-4 h-4" />
                  <Input id="companyCnpj" placeholder="00.000.000/0000-00" value={formData.companyCnpj} onChange={(e) => handleInputChange("companyCnpj", formatCnpj(e.target.value))} className="pl-10 bg-background/50 border-primary/30 focus:border-primary" maxLength={18} aria-invalid={companyCnpjValidation ? !companyCnpjValidation.valid : undefined} />
                </div>
                {companyCnpjDigits.length > 0 && companyCnpjDigits.length < 14 && (
                  <p className="text-xs text-muted-foreground">Digite os 14 dígitos do CNPJ.</p>
                )}
                {companyCnpjValidation && !companyCnpjValidation.valid && (
                  <p className="text-xs text-destructive">CNPJ inválido. Confira os dígitos informados.</p>
                )}
              </div>

              {/* Segmento da Empresa */}
              <div className="space-y-2">
                <Label htmlFor="companySegment">Segmento da Empresa *</Label>
                <Select
                  value={formData.companySegment}
                  onValueChange={(v) => {
                    setFormData((prev) => ({ ...prev, companySegment: v, companyNiche: "" }));
                  }}
                >
                  <SelectTrigger id="companySegment" className="bg-background/50 border-primary/30">
                    <SelectValue placeholder="Selecione o segmento" />
                  </SelectTrigger>
                  <SelectContent>
                    {segments.map((s) => (
                      <SelectItem key={s.id} value={s.slug}>{s.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {segmentsError && (
                  <div className="flex items-center justify-between gap-3 text-xs text-destructive">
                    <span>Não foi possível carregar as opções de segmento.</span>
                    <Button type="button" variant="outline" size="sm" onClick={fetchSegmentsAndNiches} disabled={segmentsLoading}>
                      {segmentsLoading ? "Carregando..." : "Tentar novamente"}
                    </Button>
                  </div>
                )}
              </div>

              {/* Nicho da Empresa */}
              {formData.companySegment && (
                <div className="space-y-2">
                  <Label htmlFor="companyNiche">Nicho da Empresa *</Label>
                  <Select
                    value={formData.companyNiche}
                    onValueChange={(v) => setFormData((prev) => ({ ...prev, companyNiche: v }))}
                  >
                    <SelectTrigger id="companyNiche" className="bg-background/50 border-primary/30">
                      <SelectValue placeholder="Selecione o nicho" />
                    </SelectTrigger>
                    <SelectContent>
                      {niches
                        .filter((n) => {
                          const seg = segments.find((s) => s.slug === formData.companySegment);
                          return seg && n.segment_id === seg.id;
                        })
                        .map((n) => (
                          <SelectItem key={n.id} value={n.slug}>{n.name}</SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    Usaremos isso para sugerir ocupações e modelos de negócio adequados ao seu nicho.
                  </p>
                </div>
              )}



              {/* Phone */}
              <div className="space-y-2">
                <Label htmlFor="ownerPhone">Telefone (WhatsApp) *</Label>
                <PhoneInput
                  id="ownerPhone"
                  value={formData.ownerPhone}
                  onChange={(v) => handleInputChange("ownerPhone", v)}
                  required
                />
              </div>

              {/* Forma de pagamento */}
              <div className="space-y-2">
                <Label>Forma de pagamento *</Label>
                <div className="grid grid-cols-3 gap-2">
                  {([
                    { v: "PIX", label: "PIX", hint: "Confirmação imediata" },
                    { v: "CREDIT_CARD", label: "Cartão", hint: "Débito recorrente" },
                    { v: "BOLETO", label: "Boleto", hint: "Até 3 dias úteis" },
                  ] as const).map((opt) => (
                    <button
                      key={opt.v}
                      type="button"
                      onClick={() => setBillingType(opt.v)}
                      className={`p-3 rounded-md border text-center transition-all ${
                        billingType === opt.v
                          ? "border-primary bg-primary/10 ring-2 ring-primary/40"
                          : "border-primary/20 hover:border-primary/50"
                      }`}
                    >
                      <p className="font-semibold text-sm">{opt.label}</p>
                      <p className="text-[10px] text-muted-foreground">{opt.hint}</p>
                    </button>
                  ))}
                </div>
              </div>

              {/* Cartão (somente quando CREDIT_CARD) */}
              {billingType === "CREDIT_CARD" && (
                <div className="space-y-3 p-4 rounded-md border border-primary/20 bg-background/30">
                  <p className="text-sm font-semibold">Dados do cartão</p>
                  <Input placeholder="Nome impresso no cartão" value={formData.cardHolder} onChange={(e) => handleInputChange("cardHolder", e.target.value)} className="bg-background/50" required />
                  <Input placeholder="Número do cartão" value={formData.cardNumber} onChange={(e) => handleInputChange("cardNumber", e.target.value.replace(/[^\d ]/g, ""))} maxLength={19} className="bg-background/50" required />
                  <div className="grid grid-cols-3 gap-2">
                    <Input placeholder="MM" value={formData.cardExpMonth} onChange={(e) => handleInputChange("cardExpMonth", e.target.value.replace(/\D/g, ""))} maxLength={2} className="bg-background/50" required />
                    <Input placeholder="AAAA" value={formData.cardExpYear} onChange={(e) => handleInputChange("cardExpYear", e.target.value.replace(/\D/g, ""))} maxLength={4} className="bg-background/50" required />
                    <Input placeholder="CVV" value={formData.cardCcv} onChange={(e) => handleInputChange("cardCcv", e.target.value.replace(/\D/g, ""))} maxLength={4} className="bg-background/50" required />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <Input placeholder="CEP" value={formData.cardZip} onChange={(e) => handleInputChange("cardZip", e.target.value.replace(/\D/g, ""))} maxLength={8} className="bg-background/50" required />
                    <Input placeholder="Número endereço" value={formData.cardAddrNumber} onChange={(e) => handleInputChange("cardAddrNumber", e.target.value)} className="bg-background/50" required />
                  </div>
                </div>
              )}

              <div className="space-y-2 rounded-lg border border-primary/20 p-4">
                <Label htmlFor="acquisition-coupon">Cupom de desconto (opcional)</Label>
                <div className="flex gap-2">
                  <Input id="acquisition-coupon" value={couponCode} onChange={(e) => { setCouponCode(e.target.value.toUpperCase().replace(/\s+/g, "")); setCouponPreview(null); }} placeholder="Digite seu cupom" maxLength={40} className="bg-background/50" />
                  <Button type="button" variant="outline" onClick={applyCoupon} disabled={isApplyingCoupon || !couponCode.trim() || !selectedPlan}>{isApplyingCoupon ? "Validando..." : "Aplicar"}</Button>
                </div>
                <p className="text-xs text-muted-foreground">O cupom será validado para o plano e período escolhidos. Descontos não são acumulativos.</p>
                {couponPreview && <p className="text-sm text-green-600">Desconto de {formatPrice(Number(couponPreview.discount_amount))} aplicado. Total inicial: <strong>{formatPrice(Number(couponPreview.discounted_amount))}</strong>{couponPreview.duration_cycles > 1 ? ` por ${couponPreview.duration_cycles} cobranças` : " na primeira cobrança"}.</p>}
              </div>

              {selectedPlan && selectedPlan.name !== "Ruby" && (
                <Card className="bg-gradient-to-r from-primary/20 to-primary/5 border-primary/30">
                  <CardContent className="py-4">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-3">
                        <CreditCard className="w-5 h-5 text-primary" />
                        <div>
                          <p className="font-semibold">Plano {selectedPlan.name}</p>
                          <p className="text-xs text-muted-foreground">
                            {billingPeriod === "quarterly" ? "Trimestral" : billingPeriod === "annual" ? "Anual" : "Mensal"}
                          </p>
                        </div>
                      </div>
                      <div className="text-right">{couponPreview ? <><p className="text-xs text-muted-foreground line-through">{formatPrice(getPrice(selectedPlan))}</p><p className="text-xl font-bold text-gradient">{formatPrice(Number(couponPreview.discounted_amount))}</p></> : <p className="text-xl font-bold text-gradient">{formatPrice(getPrice(selectedPlan))}</p>}</div>
                    </div>
                  </CardContent>
                </Card>
              )}

              <PolicyAcceptance checked={acceptedPolicies} onChange={setAcceptedPolicies} audience="empresa" />
              <Button type="submit" variant="neon" className="w-full" disabled={isLoading || !urlAvailable || !selectedPlanId} size="lg">
                {isLoading ? "Cadastrando..." : "Cadastrar Estabelecimento"}
              </Button>
            </form>

            <div className="mt-6 pt-6 border-t border-primary/20 text-center">
              <p className="text-sm text-muted-foreground">
                Já tem uma conta?{" "}
                <a href="/Login" className="text-primary hover:text-primary-glow transition-colors">Faça login aqui</a>
              </p>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
