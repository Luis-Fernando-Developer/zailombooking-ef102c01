import { useState, useEffect } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Separator } from "@/components/ui/separator";
import { Save, Building, Globe, Clock, Bell, Palette, Wallet, FileText } from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { LandingPageCustomizer } from "@/components/business/LandingPageCustomizer";
import { PaymentSettings } from "@/components/business/PaymentSettings";
import { ServicePointsManager } from "@/components/business/ServicePointsManager";
import { usePermissions } from "@/hooks/use-permissions";
import type { User } from "@supabase/supabase-js";
import { normalizeCancellationConfig, renderPolicyTemplate, POLICY_VARIABLES, DEFAULT_CANCELLATION_TEMPLATE, DEFAULT_PRIVACY_TEMPLATE } from "@/lib/cancellationPolicy";

interface Company {
  id: string;
  name: string;
  slug: string;
  owner_name: string | null;
  owner_email: string | null;
  owner_phone: string | null;
  address: string | null;
  description: string | null;
  status: string | null;
  plan_id?: string | null;
  billing_period?: string | null;
}

interface Employee {
  id: string;
  role: string;
  company: Company;
}

export default function BusinessSettings() {
  const { slug } = useParams<{ slug: string }>();
  const navigate = useNavigate();
  const [company, setCompany] = useState<Company | null>(null);
  const [subscription, setSubscription] = useState<any>(null);
  const [plans, setPlans] = useState<any[]>([]);
  const [employee, setEmployee] = useState<Employee | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [authUser, setAuthUser] = useState<User | null>(null);
  const { hasPermission, loading: permissionsLoading } = usePermissions(company?.id, authUser);
  const { toast } = useToast();

  const [companyData, setCompanyData] = useState({
    name: "",
    address: "",
    description: "",
  });

  const [businessSettings, setBusinessSettings] = useState({
    allowOnlineBooking: true,
    requireConfirmation: true,
    sendReminders: true,
    advanceBookingDays: 30,
    cancellationPolicy: "",
    reminderOffsetsMinutes: [1440] as number[],
    localPaymentExpiryEnabled: true,
    localPaymentExpiryMinutes: 120,
    localPaymentExpiryNotifyClient: true,
  });
  const [cancelCfg, setCancelCfg] = useState(() => normalizeCancellationConfig(null));

  const REMINDER_OFFSET_OPTIONS: { value: number; label: string }[] = [
    { value: 10, label: "10 minutos antes" },
    { value: 30, label: "30 minutos antes" },
    { value: 60, label: "1 hora antes" },
    { value: 120, label: "2 horas antes" },
    { value: 360, label: "6 horas antes" },
    { value: 1440, label: "24 horas antes" },
    { value: 2880, label: "48 horas antes" },
    { value: 10080, label: "1 semana antes" },
  ];

  const toggleReminderOffset = (value: number) => {
    setBusinessSettings((prev) => {
      const set = new Set(prev.reminderOffsetsMinutes);
      if (set.has(value)) set.delete(value); else set.add(value);
      return { ...prev, reminderOffsetsMinutes: Array.from(set).sort((a, b) => a - b) };
    });
  };

  useEffect(() => {
    supabase.auth.getUser().then(({ data }) => setAuthUser(data.user));
    fetchData();
  }, [slug]);

  const fetchData = async () => {
    try {
      // Buscar dados da empresa com plano
      const { data: companyData } = await supabase
        .from('companies')
        .select(`
          *,
          company_subscriptions(
            *,
            subscription_plans(*)
          )
        `)
        .eq('slug', slug)
        .single();

      if (!companyData) return;

      setCompany(companyData);
      const activeSub = companyData.company_subscriptions?.[0];
      setSubscription(activeSub);
      
      const { data: plansData } = await supabase
        .from('subscription_plans')
        .select('*')
        .eq('is_active', true);
      if (plansData) setPlans(plansData);
      
      setCompanyData({
        name: companyData.name || "",
        address: companyData.address || "",
        description: companyData.description || "",
      });

      // Carrega configurações de agendamento persistidas
      const bs = (companyData as any).booking_settings || {};
      setBusinessSettings({
        allowOnlineBooking: bs.allow_online_booking ?? true,
        requireConfirmation: bs.require_confirmation ?? true,
        sendReminders: bs.send_reminders ?? true,
        advanceBookingDays: bs.advance_booking_days ?? 30,
        cancellationPolicy: bs.cancellation_policy ?? "",
        reminderOffsetsMinutes: Array.isArray(bs.reminder_offsets_minutes)
          ? bs.reminder_offsets_minutes.filter((v: unknown): v is number => typeof v === "number")
          : [1440],
        localPaymentExpiryEnabled: bs.local_payment_expiry_enabled ?? true,
        localPaymentExpiryMinutes: Number(bs.local_payment_expiry_minutes) >= 5 && Number(bs.local_payment_expiry_minutes) <= 1440 ? Number(bs.local_payment_expiry_minutes) : 120,
        localPaymentExpiryNotifyClient: bs.local_payment_expiry_notify_client ?? true,
      });
      setCancelCfg(normalizeCancellationConfig(bs.cancellation));

      // Buscar dados do funcionário
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;

      const { data: employeeData } = await supabase
        .from('employees')
        .select('*, company:companies(*)')
        .eq('user_id', user.id)
        .eq('company_id', companyData.id)
        .maybeSingle();
      const isOwner = String(companyData.owner_email || '').trim().toLowerCase() === String(user.email || '').trim().toLowerCase();
      if (!employeeData && !isOwner) return;
      setEmployee(employeeData || { id: '', role: 'owner', company: companyData } as Employee);
    } catch (error) {
      console.error('Error fetching data:', error);
      toast({
        title: "Erro",
        description: "Erro ao carregar dados",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  };

  const handleSaveCompanyInfo = async () => {
    if (!company) return;
    
    setSaving(true);
    try {
      const { error } = await supabase
        .from('companies')
        .update({
          name: companyData.name,
          address: companyData.address,
          description: companyData.description,
        })
        .eq('id', company.id);

      if (error) throw error;

      toast({
        title: "Sucesso",
        description: "Informações da empresa atualizadas com sucesso",
      });
    } catch (error) {
      console.error('Error updating company:', error);
      toast({
        title: "Erro",
        description: "Erro ao atualizar informações da empresa",
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveBookingSettings = async () => {
    if (!company) return;
    setSaving(true);
    try {
      const payload = {
        allow_online_booking: businessSettings.allowOnlineBooking,
        require_confirmation: businessSettings.requireConfirmation,
        send_reminders: businessSettings.sendReminders,
        advance_booking_days: businessSettings.advanceBookingDays,
        cancellation_policy: businessSettings.cancellationPolicy,
        reminder_offsets_minutes: businessSettings.reminderOffsetsMinutes,
        local_payment_expiry_enabled: businessSettings.localPaymentExpiryEnabled,
        local_payment_expiry_minutes: businessSettings.localPaymentExpiryMinutes,
        local_payment_expiry_notify_client: businessSettings.localPaymentExpiryNotifyClient,
        cancellation: { ...cancelCfg, version: new Date().toISOString() },
      };
      const { error } = await supabase
        .from('companies')
        .update({ booking_settings: payload } as any)
        .eq('id', company.id);
      if (error) throw error;
      toast({ title: "Configurações salvas" });
    } catch (error: any) {
      console.error('Error saving booking settings:', error);
      toast({ title: "Erro", description: error.message || "Erro ao salvar configurações", variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <BusinessLayout
        companySlug={slug || ""}
        companyName="Carregando..."
        companyId=""
        userRole="loading"
      >
        <div className="flex items-center justify-center h-64">
          <div className="text-center">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary mx-auto"></div>
            <p className="mt-4 text-muted-foreground">Carregando...</p>
          </div>
        </div>
      </BusinessLayout>
    );
  }

  if (!company || !employee) {
    return (
      <BusinessLayout
        companySlug={slug || ""}
        companyName="Acesso Negado"
        companyId=""
        userRole="unauthorized"
      >
        <div className="flex items-center justify-center h-64">
          <div className="text-center">
            <h2 className="text-2xl font-bold text-destructive">Acesso Negado</h2>
            <p className="text-muted-foreground">Você não tem permissão para acessar esta página.</p>
          </div>
        </div>
      </BusinessLayout>
    );
  }

  const canManageSettings =
    ['owner', 'admin'].includes(employee.role) || hasPermission('settings.manage');

  const canViewCompanyInfo = hasPermission('settings.view_company_info');
  const canViewBooking = hasPermission('settings.view_booking');
  const canViewLandingPage = hasPermission('settings.view_landing_page');
  const canViewPayments = hasPermission('settings.view_payments');
  const canViewAutonomousShare = hasPermission('settings.view_payout_flow');
  const canViewPaymentMethods = hasPermission('settings.view_payment_methods');
  const canViewPlan = hasPermission('settings.view_plan');
  const canManagePlan =
    ['owner', 'admin'].includes(employee.role) || hasPermission('subscription.manage');

  return (
    <BusinessLayout
      companySlug={company.slug}
      companyName={company.name}
      companyId={company.id}
      userRole={employee.role}
    >
      <div className="p-6 space-y-6 w-full  px-10">
        <div className="w-full">
          <h1 className="text-3xl font-bold text-gradient">Configurações</h1>
          <p className="text-muted-foreground">Gerencie as configurações da sua empresa</p>
        </div>

        {canViewCompanyInfo && (
          <Card className="flex w-full flex-col">
            <CardHeader>
              <CardTitle className="flex items-center gap-2"><Building className="w-5 h-5" />Informações da Empresa</CardTitle>
              <CardDescription>Dados básicos da sua empresa</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-2"><Label htmlFor="name">Nome da Empresa</Label><Input id="name" value={companyData.name} onChange={(e) => setCompanyData(prev => ({...prev, name: e.target.value}))} disabled={!canManageSettings} /></div>
                <div className="space-y-2"><Label htmlFor="address">Endereço</Label><Input id="address" value={companyData.address} onChange={(e) => setCompanyData(prev => ({...prev, address: e.target.value}))} disabled={!canManageSettings} /></div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="description">Descrição da Empresa (Sobre)</Label>
                <Textarea id="description" value={companyData.description} onChange={(e) => setCompanyData(prev => ({...prev, description: e.target.value}))} placeholder="Digite a descrição da sua empresa que será exibida na landing page..." disabled={!canManageSettings} rows={4} />
                <p className="text-xs text-muted-foreground">Esta descrição será exibida na seção 'Sobre a Empresa' da landing page</p>
              </div>
              {canManageSettings && <Button onClick={handleSaveCompanyInfo} disabled={saving} className="gap-2"><Save className="w-4 h-4" />{saving ? "Salvando..." : "Salvar Informações"}</Button>}
            </CardContent>
          </Card>
        )}


        {canViewBooking && (
          <Card className="flex w-full flex-col">
            <CardHeader>
              <CardTitle className="flex items-center gap-2"><Clock className="w-5 h-5" />Configurações de Agendamento</CardTitle>
              <CardDescription>Configure como os agendamentos funcionam</CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="flex items-center justify-between"><div className="space-y-0.5"><Label>Permitir Agendamento Online</Label><p className="text-sm text-muted-foreground">Permite que clientes façam agendamentos através do site</p></div><Switch checked={businessSettings.allowOnlineBooking} onCheckedChange={(checked) => setBusinessSettings(prev => ({...prev, allowOnlineBooking: checked}))} disabled={!canManageSettings} /></div>
              <Separator />
              <div className="flex items-center justify-between"><div className="space-y-0.5"><Label>Requer Confirmação</Label><p className="text-sm text-muted-foreground">Agendamentos precisam ser confirmados antes de serem válidos</p></div><Switch checked={businessSettings.requireConfirmation} onCheckedChange={(checked) => setBusinessSettings(prev => ({...prev, requireConfirmation: checked}))} disabled={!canManageSettings} /></div>
              <Separator />
              <div className="flex items-center justify-between"><div className="space-y-0.5"><Label>Enviar Lembretes</Label><p className="text-sm text-muted-foreground">Envia lembretes automáticos via WhatsApp (usa o template "Lembrete de agendamento").</p></div><Switch checked={businessSettings.sendReminders} onCheckedChange={(checked) => setBusinessSettings(prev => ({...prev, sendReminders: checked}))} disabled={!canManageSettings} /></div>
              {businessSettings.sendReminders && (
                <div className="space-y-2 rounded-md border border-border p-4">
                  <Label>Quando enviar os lembretes</Label><p className="text-sm text-muted-foreground">Selecione um ou mais momentos antes do horário do agendamento.</p>
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-2 pt-2">
                    {REMINDER_OFFSET_OPTIONS.map((opt) => {
                      const active = businessSettings.reminderOffsetsMinutes.includes(opt.value);
                      return <button key={opt.value} type="button" onClick={() => canManageSettings && toggleReminderOffset(opt.value)} disabled={!canManageSettings} className={`text-sm rounded-md border px-3 py-2 transition-colors ${active ? "border-primary bg-primary/10 text-foreground" : "border-border bg-background text-muted-foreground hover:border-primary/50"} ${!canManageSettings ? "opacity-60 cursor-not-allowed" : ""}`}>{opt.label}</button>;
                    })}
                  </div>
                  {businessSettings.reminderOffsetsMinutes.length === 0 && <p className="text-xs text-destructive pt-1">Selecione ao menos um horário ou desative os lembretes.</p>}
                </div>
              )}
              <Separator />
              <div className="flex items-center justify-between">
                <div className="space-y-0.5">
                  <Label>Expirar pedidos com pagamento no local</Label>
                  <p className="text-sm text-muted-foreground">Cancela automaticamente solicitações pendentes vencidas e libera o horário.</p>
                </div>
                <Switch checked={businessSettings.localPaymentExpiryEnabled} onCheckedChange={(checked) => setBusinessSettings(prev => ({ ...prev, localPaymentExpiryEnabled: checked }))} disabled={!canManageSettings} />
              </div>
              {businessSettings.localPaymentExpiryEnabled && (
                <div className="space-y-3 rounded-md border border-border p-4">
                  <div className="space-y-2">
                    <Label htmlFor="localPaymentExpiryMinutes">Prazo para confirmação (minutos)</Label>
                    <Input id="localPaymentExpiryMinutes" type="number" min={5} max={1440} step={5} value={businessSettings.localPaymentExpiryMinutes} onChange={(e) => setBusinessSettings(prev => ({ ...prev, localPaymentExpiryMinutes: Math.max(5, Math.min(1440, Number.parseInt(e.target.value, 10) || 120)) }))} disabled={!canManageSettings} />
                    <p className="text-xs text-muted-foreground">Padrão: 120 minutos (2 horas). Limite: 5 a 1.440 minutos.</p>
                  </div>
                  <div className="flex items-center justify-between">
                    <div className="space-y-0.5">
                      <Label>Avisar o cliente pelo WhatsApp</Label>
                      <p className="text-sm text-muted-foreground">Envia opções quando o prazo expirar.</p>
                    </div>
                    <Switch checked={businessSettings.localPaymentExpiryNotifyClient} onCheckedChange={(checked) => setBusinessSettings(prev => ({ ...prev, localPaymentExpiryNotifyClient: checked }))} disabled={!canManageSettings} />
                  </div>
                </div>
              )}
              <div className="space-y-2"><Label htmlFor="advanceDays">Antecedência Máxima (dias)</Label><Input id="advanceDays" type="number" value={businessSettings.advanceBookingDays} onChange={(e) => setBusinessSettings(prev => ({...prev, advanceBookingDays: parseInt(e.target.value) || 30}))} disabled={!canManageSettings} /></div>
              <Separator />
              <div className="space-y-4 rounded-md border border-border p-4">
                <div className="flex items-center justify-between">
                  <div className="space-y-0.5"><Label>Política de cancelamento e falta</Label>
                  <p className="text-sm text-muted-foreground">Vale para site, API e agendamento manual. O cliente aceita antes de confirmar; mudar aqui não altera agendamentos já feitos.</p></div>
                  <Switch checked={cancelCfg.enabled} onCheckedChange={(v) => setCancelCfg(prev => ({...prev, enabled: v}))} disabled={!canManageSettings} />
                </div>
                {cancelCfg.enabled && (<>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-2"><Label>Cancelar sem taxa até (minutos antes)</Label>
                    <Input type="number" min={0} max={43200} value={cancelCfg.free_cancel_minutes} onChange={(e)=>setCancelCfg(prev=>({...prev,free_cancel_minutes:Math.max(0,Math.min(43200,parseInt(e.target.value)||0))}))} disabled={!canManageSettings} />
                    <p className="text-xs text-muted-foreground">Ex.: 120 = cancelar até 2h antes entra na retenção dentro do prazo (padrão sem taxa).</p></div>
                  <div className="space-y-2"><Label>Agendamento de última hora (minutos)</Label>
                    <Input type="number" min={0} max={10080} value={cancelCfg.short_window_minutes} onChange={(e)=>setCancelCfg(prev=>({...prev,short_window_minutes:Math.max(0,Math.min(10080,parseInt(e.target.value)||0))}))} disabled={!canManageSettings} />
                    <p className="text-xs text-muted-foreground">Agendou faltando até isso p/ o procedimento: cancela sem taxa até o horário.</p></div>
                  <div className="space-y-2"><Label>Retenção dentro do prazo</Label>
                    <div className="flex gap-2">
                      <select aria-label="Tipo da taxa: Retenção dentro do prazo" className="h-10 rounded-md border border-input bg-background px-2 text-sm" value={cancelCfg.early_fee_mode} disabled={!canManageSettings} onChange={(e)=>setCancelCfg(prev=>({...prev,early_fee_mode:e.target.value as "percent"|"fixed"}))}>
                        <option value="percent">Percentual (%)</option><option value="fixed">Valor fixo (R$)</option>
                      </select>
                      {cancelCfg.early_fee_mode === "percent"
                        ? <Input type="number" min={0} max={100} step="0.01" value={cancelCfg.early_fee_percent} onChange={(e)=>setCancelCfg(prev=>({...prev,early_fee_percent:Math.max(0,Math.min(100,Number(e.target.value)||0))}))} disabled={!canManageSettings} />
                        : <Input type="number" min={0} step="0.01" value={cancelCfg.early_fee_fixed_amount} onChange={(e)=>setCancelCfg(prev=>({...prev,early_fee_fixed_amount:Math.max(0,Number(e.target.value)||0)}))} disabled={!canManageSettings} />}
                    </div>
                    <p className="text-xs text-muted-foreground">Cancelou com a antecedência mínima acima. Padrão R$ 0,00 = sem taxa; ex.: R$ 10,00 fixos ou 10%.</p></div>
                  <div className="space-y-2"><Label>Retenção cancelamento em cima da hora</Label>
                    <div className="flex gap-2">
                      <select aria-label="Tipo da taxa: Retenção cancelamento em cima da hora" className="h-10 rounded-md border border-input bg-background px-2 text-sm" value={cancelCfg.late_fee_mode} disabled={!canManageSettings} onChange={(e)=>setCancelCfg(prev=>({...prev,late_fee_mode:e.target.value as "percent"|"fixed"}))}>
                        <option value="percent">Percentual (%)</option><option value="fixed">Valor fixo (R$)</option>
                      </select>
                      {cancelCfg.late_fee_mode === "percent"
                        ? <Input type="number" min={0} max={100} step="0.01" value={cancelCfg.late_fee_percent} onChange={(e)=>setCancelCfg(prev=>({...prev,late_fee_percent:Math.max(0,Math.min(100,Number(e.target.value)||0))}))} disabled={!canManageSettings} />
                        : <Input type="number" min={0} step="0.01" value={cancelCfg.late_fee_fixed_amount} onChange={(e)=>setCancelCfg(prev=>({...prev,late_fee_fixed_amount:Math.max(0,Number(e.target.value)||0)}))} disabled={!canManageSettings} />}
                    </div>
                    <p className="text-xs text-muted-foreground">Cancelou faltando menos que o prazo (e não é agendamento de última hora). Ex.: 50% ou R$ 25,00 fixos.</p></div>
                  <div className="space-y-2"><Label>Retenção falta / não compareceu</Label>
                    <div className="flex gap-2">
                      <select aria-label="Tipo da taxa: Retenção falta / não compareceu" className="h-10 rounded-md border border-input bg-background px-2 text-sm" value={cancelCfg.no_show_fee_mode} disabled={!canManageSettings} onChange={(e)=>setCancelCfg(prev=>({...prev,no_show_fee_mode:e.target.value as "percent"|"fixed"}))}>
                        <option value="percent">Percentual (%)</option><option value="fixed">Valor fixo (R$)</option>
                      </select>
                      {cancelCfg.no_show_fee_mode === "percent"
                        ? <Input type="number" min={0} max={100} step="0.01" value={cancelCfg.no_show_fee_percent} onChange={(e)=>setCancelCfg(prev=>({...prev,no_show_fee_percent:Math.max(0,Math.min(100,Number(e.target.value)||0))}))} disabled={!canManageSettings} />
                        : <Input type="number" min={0} step="0.01" value={cancelCfg.no_show_fee_fixed_amount} onChange={(e)=>setCancelCfg(prev=>({...prev,no_show_fee_fixed_amount:Math.max(0,Number(e.target.value)||0)}))} disabled={!canManageSettings} />}
                    </div>
                    <p className="text-xs text-muted-foreground">Não compareceu e não cancelou. Ex.: 100% ou R$ 40,00 fixos. Valor fixo nunca passa do total pago.</p></div>
                </div>
                <p className="text-xs text-muted-foreground">Variáveis dinâmicas (preenchidas automaticamente no contrato do cliente): {POLICY_VARIABLES.map(v=>`${v.key} = ${v.label}`).join(" · ")}</p>
                <div className="space-y-2"><Label>Contrato / Política de Cancelamento (editável)</Label>
                  <Textarea rows={10} value={cancelCfg.cancellation_template} onChange={(e)=>setCancelCfg(prev=>({...prev,cancellation_template:e.target.value}))} disabled={!canManageSettings} />
                  <Button type="button" variant="outline" size="sm" disabled={!canManageSettings} onClick={()=>setCancelCfg(prev=>({...prev,cancellation_template:DEFAULT_CANCELLATION_TEMPLATE}))}>Restaurar modelo padrão</Button></div>
                <div className="space-y-2"><Label>Política de Privacidade / LGPD (editável)</Label>
                  <Textarea rows={8} value={cancelCfg.privacy_template} onChange={(e)=>setCancelCfg(prev=>({...prev,privacy_template:e.target.value}))} disabled={!canManageSettings} />
                  <Button type="button" variant="outline" size="sm" disabled={!canManageSettings} onClick={()=>setCancelCfg(prev=>({...prev,privacy_template:DEFAULT_PRIVACY_TEMPLATE}))}>Restaurar modelo padrão</Button></div>
                <div className="space-y-2"><Label>Prévia como o cliente vê</Label>
                  <div className="rounded-md bg-muted p-3 text-sm whitespace-pre-wrap max-h-64 overflow-auto">{renderPolicyTemplate(cancelCfg.cancellation_template, cancelCfg, companyData.name || company?.name || "Sua empresa", company?.owner_email)}</div></div>
                </>)}
              </div>
              {canManageSettings && <Button onClick={handleSaveBookingSettings} disabled={saving} className="gap-2"><Save className="w-4 h-4" />{saving ? "Salvando..." : "Salvar Configurações"}</Button>}
            </CardContent>
          </Card>
        )}

        {canViewLandingPage && (
          <LandingPageCustomizer
            companyId={company.id}
            companyPlan={company.plan_id ? (plans?.find(p => p.id === company.plan_id)?.name?.toLowerCase() || subscription?.subscription_plans?.name?.toLowerCase() || "starter") : (subscription?.subscription_plans?.name?.toLowerCase() || "starter")}
            canEdit={canManageSettings}
            className="flex w-full flex-col"
          />
        )}

        {canViewPayments && (
          <Card className="flex w-full flex-col">
            <CardHeader><CardTitle className="flex items-center gap-2"><Wallet className="w-5 h-5" />Pagamentos online</CardTitle><CardDescription>Configure como receber pagamentos dos clientes finais</CardDescription></CardHeader>
            <CardContent>
              <PaymentSettings companyId={company.id} companyName={company.name} ownerEmail={company.owner_email} ownerPhone={company.owner_phone} canManage={canManageSettings} showOnlinePayment showAutonomousShare={false} showPaymentMethods={false} />
            </CardContent>
          </Card>
        )}

        {canViewAutonomousShare && (
          <Card className="flex w-full flex-col">
            <CardHeader><CardTitle>Percentual do autônomo</CardTitle><CardDescription>Quando um cliente paga um agendamento, o Zailom Pay recebe, divide por este percentual e credita a parte da empresa na carteira da empresa e a do autônomo na carteira dele. PIX é só a saída: cada um saca o disponível quando quiser.</CardDescription></CardHeader>
            <CardContent><PaymentSettings companyId={company.id} companyName={company.name} canManage={canManageSettings} showOnlinePayment={false} showAutonomousShare showPaymentMethods={false} /></CardContent>
          </Card>
        )}

        {canViewPaymentMethods && (
          <Card className="flex w-full flex-col">
            <CardHeader><CardTitle>Métodos aceitos</CardTitle><CardDescription>Habilite as formas de pagamento aceitas pelos clientes.</CardDescription></CardHeader>
            <CardContent><PaymentSettings companyId={company.id} companyName={company.name} canManage={canManageSettings} showOnlinePayment={false} showAutonomousShare={false} showPaymentMethods /></CardContent>
          </Card>
        )}

        <div className="flex w-full flex-col">
          <ServicePointsManager companyId={company.id} />
        </div>

        {canViewPlan && (
          <Card className="flex w-full flex-col">
            <CardHeader><CardTitle className="flex items-center gap-2"><Globe className="w-5 h-5" />Plano Atual</CardTitle></CardHeader>
            <CardContent>
              <div className="flex items-center justify-between">
                <div><h3 className="font-semibold capitalize">{company.plan_id ? (plans?.find(p => p.id === company.plan_id)?.name || subscription?.subscription_plans?.name || "Sem Plano") : (subscription?.subscription_plans?.name || "Sem Plano")}</h3><p className="text-sm text-muted-foreground">Status: {subscription?.status || 'Inativo'}</p></div>
                {canManagePlan && <Button variant="outline" onClick={() => navigate(`/${slug}/admin/billing`)}>Gerenciar Plano</Button>}
              </div>
            </CardContent>
          </Card>
        )}
      </div>
    </BusinessLayout>
  );
}
