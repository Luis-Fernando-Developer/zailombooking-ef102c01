import { useState } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { CompanyLogo } from "@/components/CompanyLogo";
import { User, Mail, Lock, Phone, ArrowLeft, CreditCard } from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import { PhoneInput } from "@/components/ui/phone-input";
import { useToast } from "@/hooks/use-toast";
import { useSearchParams } from "react-router-dom";
import { z } from "zod";
import { formatCPF, cleanCPF, validateCPF } from "@/lib/cpfValidation";
import { PolicyAcceptance } from "@/components/legal/PolicyAcceptance";
import { POLICY_VERSION } from "@/lib/policies";

const signupSchema = z.object({
  firstName: z.string().trim().min(1, "Nome é obrigatório").max(50, "Nome deve ter no máximo 50 caracteres"),
  lastName: z.string().trim().min(1, "Sobrenome é obrigatório").max(50, "Sobrenome deve ter no máximo 50 caracteres"),
  email: z.string().trim().email("Email inválido").max(255, "Email deve ter no máximo 255 caracteres"),
  phone: z.string().trim().min(10, "Telefone deve ter no mínimo 10 dígitos").max(15, "Telefone deve ter no máximo 15 dígitos"),
  cpf: z.string().trim().min(11, "CPF é obrigatório").refine((val) => validateCPF(val), "CPF inválido"),
});

export default function ClientSignup() {
  const { slug } = useParams();
  const navigate = useNavigate();
  const { toast } = useToast();
  const [searchParams] = useSearchParams();
  const returnTo = searchParams.get('returnTo');

  const [formData, setFormData] = useState({
    firstName: "",
    lastName: "",
    email: searchParams.get("email") || "",
    phone: "",
    cpf: "",
    whatsapp_marketing: false,
    email_transactional: false,
    email_marketing: false,
  });

  const [isLoading, setIsLoading] = useState(false);
  const [acceptedPolicies,setAcceptedPolicies]=useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;

    if (name === 'cpf') {
      setFormData(prev => ({ ...prev, cpf: formatCPF(value) }));
    } else {
      setFormData(prev => ({ ...prev, [name]: value }));
    }

    if (errors[name]) {
      setErrors(prev => ({ ...prev, [name]: "" }));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setErrors({});

    try {
      const { whatsapp_marketing, email_transactional, email_marketing, ...restForm } = formData;
      const validatedData = signupSchema.parse({ ...restForm, cpf: cleanCPF(formData.cpf) });
      if(!acceptedPolicies) throw new Error("Aceite as políticas para continuar.");

      // Buscar a empresa atual
      const { data: companyData, error: companyError } = await supabase
        .from("companies")
        .select("id, name")
        .eq("slug", slug)
        .single();

      if (companyError || !companyData) {
        toast({
          title: "Erro",
          description: "Empresa não encontrada ou inativa.",
          variant: "destructive",
        });
        return;
      }

      const {error:policyError}=await supabase.rpc("record_policy_acceptance",{p_audience:"client",p_company_id:companyData.id,p_email:validatedData.email,p_version:POLICY_VERSION}); if(policyError) throw policyError;
      await (supabase as any).rpc("record_client_communication_preferences",{p_company_id:companyData.id,p_email:validatedData.email,p_phone:validatedData.phone,p_whatsapp_marketing:whatsapp_marketing,p_email_transactional:email_transactional,p_email_marketing:email_marketing});
      await (supabase as any).rpc("record_company_policy_acceptance",{p_company_id:companyData.id,p_email:validatedData.email,p_context:"signup",p_source:"landing"});
      const cleanedCpf = cleanCPF(validatedData.cpf || "");
      const fullName = `${validatedData.firstName} ${validatedData.lastName}`;

      const returnUrl =
        returnTo === "agendar"
          ? `/${slug}/agendar?restore=true`
          : `/${slug}/login`;

      const redirectTo = `${window.location.origin}${returnUrl}`;

      // 1. Verificar PRIMEIRO se o usuário já existe no nosso banco
      const { data: userIdData } = await supabase.rpc('get_user_id_by_email', { 
        _email: validatedData.email 
      });

      if (userIdData) {
        // Usuário existente: solicita vínculo via Resend/WhatsApp (fluxo original)
        try {
          const { data: funcData, error: funcError } = await supabase.functions.invoke("send-client-confirmation", {
            body: {
              signup_flow: false,
              user_id: userIdData,
              company_id: companyData.id,
              name: fullName,
              email: validatedData.email,
              phone: validatedData.phone,
              cpf: cleanedCpf,
              redirectTo: `${window.location.origin}/confirmar-vincular?slug=${slug}&type=link`,
              returnTo: returnTo
            }
          });

          if (funcError) throw funcError;

          const msg = funcData?.whatsapp_sent 
            ? `Enviamos um link de confirmação para seu WhatsApp (${validatedData.phone}) para ativar sua conta na empresa ${companyData.name}.`
            : `Um link de confirmação foi enviado para seu e-mail para validar seu acesso à empresa ${companyData.name}.`;

          toast({ title: "Confirmação enviada", description: msg });
          navigate(`/${slug}/entrar`);
          return;
        } catch (error) {
          console.error("Erro ao vincular conta existente:", error);
          toast({
            title: "Erro ao processar vínculo",
            description: "Tente novamente mais tarde.",
            variant: "destructive",
          });
          return;
        }
      }

      // 2. Usuário NOVO (não existe no banco): usa fluxo de confirmação via token
      // (não usa supabase.auth.signUp para evitar email automático + sessão automática do Supabase)
      try {
        const { data: funcData, error: funcError } = await supabase.functions.invoke("send-client-confirmation", {
          body: {
            signup_flow: true,
            company_id: companyData.id,
            name: fullName,
            email: validatedData.email,
            phone: validatedData.phone,
            cpf: cleanedCpf,
            redirectTo: `${window.location.origin}/confirmar-vincular?slug=${slug}&type=signup`,
            returnTo: returnTo,
          }
        });

        if (funcError) throw funcError;

        const msg = funcData?.whatsapp_sent 
          ? `Enviamos um link de confirmação para seu WhatsApp (${validatedData.phone}) para ativar sua conta na empresa ${companyData.name}.`
          : `Um link de confirmação foi enviado para seu e-mail para validar seu acesso à empresa ${companyData.name}.`;

        toast({ title: "Cadastro iniciado", description: msg });
        navigate(`/${slug}/entrar`);
        return;
      } catch (error) {
        console.error("Erro no cadastro de novo usuário:", error);
        toast({
          title: "Erro no cadastro",
          description: "Ocorreu um erro ao processar seu cadastro. Tente novamente.",
          variant: "destructive",
        });
        return;
      }

    } catch (error) {
      if (error instanceof z.ZodError) {
        const newErrors: Record<string, string> = {};

        error.errors.forEach((err) => {
          if (err.path[0]) {
            newErrors[err.path[0] as string] = err.message;
          }
        });

        setErrors(newErrors);
      } else {
        console.error("Unexpected error:", error);

        toast({
          title: "Erro inesperado",
          description: "Ocorreu um erro inesperado. Tente novamente.",
          variant: "destructive",
        });
      }
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-hero p-4">

      {/* Background Effects */}
      <div className="absolute inset-0">
        <div className="absolute top-20 left-20 w-72 h-72 bg-neon-violet/10 rounded-full blur-3xl animate-pulse-glow"></div>
        <div className="absolute bottom-20 right-20 w-96 h-96 bg-neon-pink/10 rounded-full blur-3xl animate-float"></div>
      </div>

      <Card className="w-full max-w-md card-glow bg-card/50 backdrop-blur-sm border-primary/30 relative z-10">

        <CardHeader className="text-center">

          <div className="flex justify-center mb-6">
            <CompanyLogo companySlug={slug || ''} />
          </div>

          <CardTitle className="text-2xl text-gradient">
            Criar conta
          </CardTitle>

          <CardDescription>
            Cadastre-se para receber seu link de acesso exclusivo
          </CardDescription>

        </CardHeader>

        <CardContent>

          <form onSubmit={handleSubmit} className="space-y-4">

            <div className="grid grid-cols-2 gap-4">

              <div className="space-y-2">

                <Label htmlFor="firstName">
                  Nome
                </Label>

                <div className="relative">

                  <User className="absolute left-3 top-1/2 transform -translate-y-1/2 text-muted-foreground w-4 h-4" />

                  <Input
                    id="firstName"
                    name="firstName"
                    type="text"
                    placeholder="João"
                    value={formData.firstName}
                    onChange={handleInputChange}
                    className="pl-10 bg-background/50 border-primary/30 focus:border-primary"
                  />

                </div>

                {errors.firstName && (
                  <p className="text-sm text-red-500">
                    {errors.firstName}
                  </p>
                )}

              </div>

              <div className="space-y-2">

                <Label htmlFor="lastName">
                  Sobrenome
                </Label>

                <div className="relative">

                  <User className="absolute left-3 top-1/2 transform -translate-y-1/2 text-muted-foreground w-4 h-4" />

                  <Input
                    id="lastName"
                    name="lastName"
                    type="text"
                    placeholder="Silva"
                    value={formData.lastName}
                    onChange={handleInputChange}
                    className="pl-10 bg-background/50 border-primary/30 focus:border-primary"
                  />

                </div>

                {errors.lastName && (
                  <p className="text-sm text-red-500">
                    {errors.lastName}
                  </p>
                )}

              </div>

            </div>

            <div className="space-y-2">

              <Label htmlFor="email">
                Email
              </Label>

              <div className="relative">

                <Mail className="absolute left-3 top-1/2 transform -translate-y-1/2 text-muted-foreground w-4 h-4" />

                <Input
                  id="email"
                  name="email"
                  type="email"
                  placeholder="seu@email.com"
                  value={formData.email}
                  onChange={handleInputChange}
                  className="pl-10 bg-background/50 border-primary/30 focus:border-primary"
                />

              </div>

              {errors.email && (
                <p className="text-sm text-red-500">
                  {errors.email}
                </p>
              )}

            </div>

            <div className="space-y-2">

              <Label htmlFor="phone">
                Telefone (WhatsApp)
              </Label>

              <PhoneInput
                id="phone"
                value={formData.phone}
                onChange={(v) => {
                  setFormData(prev => ({ ...prev, phone: v }));

                  if (errors.phone) {
                    setErrors(prev => ({
                      ...prev,
                      phone: ""
                    }));
                  }
                }}
              />

              {errors.phone && (
                <p className="text-sm text-red-500">
                  {errors.phone}
                </p>
              )}

            </div>

            <div className="space-y-2">

              <Label htmlFor="cpf">
                CPF *
              </Label>

              <div className="relative">

                <CreditCard className="absolute left-3 top-1/2 transform -translate-y-1/2 text-muted-foreground w-4 h-4" />

                <Input
                  id="cpf"
                  name="cpf"
                  type="text"
                  placeholder="000.000.000-00"
                  value={formData.cpf}
                  onChange={handleInputChange}
                  maxLength={14}
                  className="pl-10 bg-background/50 border-primary/30 focus:border-primary"
                />

              </div>

              {errors.cpf && (
                <p className="text-sm text-red-500">
                  {errors.cpf}
                </p>
              )}

            </div>


            <div className="space-y-3 rounded-lg border p-4">
              <p className="text-sm font-medium">Como você quer receber comunicações?</p>
              <p className="text-xs text-muted-foreground">Avisos do agendamento no WhatsApp são obrigatórios. Marketing e e-mail são opcionais, com aceites separados.</p>
              {([["whatsapp_marketing","Campanhas e ofertas no WhatsApp"],["email_transactional","E-mail de confirmação e lembrete do agendamento"],["email_marketing","Campanhas e ofertas por e-mail"]] as const).map(([k,label]) => (
                <label key={k} className="flex items-start gap-3 cursor-pointer">
                  <input type="checkbox" className="mt-0.5 h-5 w-5 accent-emerald-600" checked={(formData as any)[k]}
                    onChange={(e)=>setFormData(prev=>({...prev,[k]:e.target.checked}))} />
                  <span className="text-sm">{label}</span>
                </label>
              ))}
            </div>
            <PolicyAcceptance checked={acceptedPolicies} onChange={setAcceptedPolicies} audience="cliente" slug={slug} />
            <Button
              type="submit"
              variant="neon"
              className="w-full"
              disabled={isLoading}
              size="lg"
            >
              {isLoading ? "Criando conta..." : "Criar conta"}
            </Button>

          </form>

          <div className="mt-6 pt-6 border-t border-primary/20 text-center">

            <p className="text-sm text-muted-foreground">

              Já tem uma conta?{" "}

              <Link
                to={`/${slug}/entrar${returnTo ? `?returnTo=${returnTo}` : ''}`}
                className="text-primary hover:text-primary-glow transition-colors"
              >
                Entre aqui
              </Link>

            </p>

            <p className="text-sm text-muted-foreground mt-2">

              <Link
                to={`/${slug}`}
                className="text-primary hover:text-primary-glow transition-colors inline-flex items-center gap-1"
              >
                <ArrowLeft className="w-4 h-4" />
                Voltar à página inicial
              </Link>

            </p>

          </div>

        </CardContent>

      </Card>

    </div>
  );
}
