import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Plus } from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { usePlanLimits } from "@/hooks/usePlanLimits";
import { composeFullName, sanitizeNoSpaces, validateNoSpaces } from "@/lib/employeeName";
import {
  EMPTY_HR_CHAIN,
  HrChainSelector,
  type HrChainValue,
} from "@/components/business/HrChainSelector";

function parseMoneyInput(text: string): number | null {
  if (!text.trim()) return null;
  const n = Number(text.replace(",", "."));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

interface Service {
  id: string;
  name: string;
}

interface SystemProfile { id: string; code: string; name: string; }
interface BaseOccupation { id: string; name: string; company_id: string | null; }
interface Permission {
  id: string;
  code: string;
  name: string;
  description: string | null;
  module: string;
  sort_order: number;
}
interface PermissionPreset {
  id: string;
  code: string;
  name: string;
  description: string | null;
  sort_order: number;
}

const PROFILE_OCCUPATION_MAP: Record<string, string[] | "*"> = {
  OWNER: "*",
  GERENTE: "*",
  ENCARREGADO: "*",
  RH: ["Analista de RH", "Auxiliar Administrativo", "Gerente Administrativo"],
  FINANCEIRO: ["Contador", "Auxiliar Administrativo"],
  MARKETING: ["Consultor", "Auxiliar Administrativo"],
  RECEPCIONISTA: ["Recepcionista", "Secretária"],
  FAXINEIRO: ["Auxiliar de Limpeza"],
  PROFISSIONAL: [
    "Barbeiro","Cabeleireiro","Manicure","Pedicure","Designer de Sobrancelhas",
    "Esteticista","Massoterapeuta","Médico","Dentista","Psicólogo",
    "Nutricionista","Fisioterapeuta","Advogado","Contador","Consultor",
    "Mentor","Veterinário","Banhista/Tosador","Técnico de Manutenção","Professor",
  ],
  SEGURANCA: [],
  FISCAL: [],
  DESIGNER_GRAFICO: [],
};

const MODULE_LABELS: Record<string, string> = {
  employees: "Funcionários",
  services: "Serviços",
  bookings: "Agendamentos",
  clients: "Clientes",
  reports: "Relatórios",
  dashboard: "Dashboard",
  settings: "Configurações",
  subscription: "Assinatura",
  reallocation: "Realocação",
  chat: "Chat",
  marketing: "Marketing",
  chatbot: "Chatbot",
  whatsapp: "WhatsApp",
  finance: "Financeiro",
  coupons: "Cupons promocionais",
};

interface AddEmployeeDialogProps {
  companyId: string;
  onEmployeeAdded: () => void;
}

export function AddEmployeeDialog({ companyId, onEmployeeAdded }: AddEmployeeDialogProps) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [services, setServices] = useState<Service[]>([]);
  const [systemProfiles, setSystemProfiles] = useState<SystemProfile[]>([]);
  const [occupations, setOccupations] = useState<BaseOccupation[]>([]);
  const [permissionsCatalog, setPermissionsCatalog] = useState<Permission[]>([]);
  const [permissionPresets, setPermissionPresets] = useState<PermissionPreset[]>([]);
  const [selectedPermissions, setSelectedPermissions] = useState<string[]>([]);
  const [selectedPreset, setSelectedPreset] = useState("");
  const [hrChain, setHrChain] = useState<HrChainValue>(EMPTY_HR_CHAIN);
  const { toast } = useToast();
  const { guard } = usePlanLimits(companyId);
  
  const [formData, setFormData] = useState({
    first_name: "",
    second_name: "",
    last_name: "",
    nickname: "",
    email: "",
    phone: "",
    password: "",
    role: "employee" as const,
    employee_type: "fixo" as "fixo" | "autonomo",
    is_active: true,
    services: [] as string[],
    system_profile_id: "",
    base_occupation_id: "",
    internal_job_title: "",
    admission_date: "",
    dependents_count: "0",
    uses_transport_voucher: true,
    fgts_balance_reported: "",
  });

  useEffect(() => {
    if (open) {
      fetchServices();
      fetchSystemProfiles();
      fetchOccupations();
      fetchPermissions();
    }
  }, [open, companyId]);

  const fetchSystemProfiles = async () => {
    const { data } = await supabase
      .from('system_profiles')
      .select('id, code, name')
      .eq('is_active', true)
      .order('sort_order');
    setSystemProfiles(data || []);
  };

  const fetchOccupations = async () => {
    const { data } = await supabase
      .from('base_occupations')
      .select('id, name, company_id')
      .eq('is_active', true)
      .or(`company_id.is.null,company_id.eq.${companyId}`)
      .order('name');
    setOccupations(data || []);
  };

  const fetchServices = async () => {
    try {
      const { data } = await supabase
        .from('services')
        .select('id, name')
        .eq('company_id', companyId)
        .eq('is_active', true);
      
      setServices(data || []);
    } catch (error) {
      console.error('Error fetching services:', error);
    }
  };

  const fetchPermissions = async () => {
    try {
      const [{ data: permissions, error: permissionsError }, { data: presets, error: presetsError }] = await Promise.all([
        supabase
          .from('permissions')
          .select('id, code, name, description, module, sort_order')
          .eq('is_active', true)
          .order('module')
          .order('sort_order'),
        supabase
          .from('permission_presets')
          .select('id, code, name, description, sort_order')
          .eq('is_active', true)
          .order('sort_order'),
      ]);

      if (permissionsError) throw permissionsError;
      if (presetsError) throw presetsError;

      setPermissionsCatalog(permissions || []);
      setPermissionPresets(presets || []);
    } catch (error) {
      console.error('Error fetching permission catalog:', error);
      toast({
        title: "Erro ao carregar permissões",
        description: "Não foi possível carregar o catálogo de permissões.",
        variant: "destructive",
      });
    }
  };

  const handlePresetChange = async (presetId: string) => {
    setSelectedPreset(presetId);

    if (!presetId) {
      setSelectedPermissions([]);
      return;
    }

    const { data, error } = await supabase
      .from('permission_preset_items')
      .select('permission_id')
      .eq('preset_id', presetId);

    if (error) {
      console.error('Error fetching preset permissions:', error);
      toast({
        title: "Erro ao carregar preset",
        description: "Não foi possível carregar as permissões do preset.",
        variant: "destructive",
      });
      return;
    }

    setSelectedPermissions((data || []).map(item => item.permission_id));
  };

  const togglePermission = (permissionId: string, checked: boolean) => {
    setSelectedPermissions(prev =>
      checked
        ? prev.includes(permissionId) ? prev : [...prev, permissionId]
        : prev.filter(id => id !== permissionId)
    );
    setSelectedPreset("");
  };

  const groupedPermissions = permissionsCatalog.reduce<Record<string, Permission[]>>((groups, permission) => {
    if (!groups[permission.module]) groups[permission.module] = [];
    groups[permission.module].push(permission);
    return groups;
  }, {});

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    for (const [field, label] of [
      ["first_name", "Primeiro nome"],
      ["second_name", "Segundo nome"],
      ["last_name", "Sobrenome"],
    ] as const) {
      if (!validateNoSpaces((formData as any)[field])) {
        toast({
          title: `${label} inválido`,
          description: `${label} não pode conter espaços. Use apenas uma palavra.`,
          variant: "destructive",
        });
        return;
      }
    }

    if (permissionsCatalog.length === 0) {
      toast({ title: "Permissões não carregadas", description: "O catálogo de permissões não foi carregado. Feche e abra novamente o convite antes de continuar.", variant: "destructive" });
      return;
    }

    if (selectedPermissions.length === 0) {
      toast({ title: "Selecione as permissões", description: "Escolha um preset ou marque ao menos uma permissão para este colaborador.", variant: "destructive" });
      return;
    }

    const fullName = composeFullName(formData);
    if (!fullName) {
      toast({ title: "Nome obrigatório", description: "Informe ao menos o primeiro nome.", variant: "destructive" });
      return;
    }

    if (formData.is_active && !(await guard("employees"))) return;
    setLoading(true);

    // Overrides de salário/hora extra: só valem para fixo; autônomo usa repasse.
    const baseOverride =
      formData.employee_type === "fixo" ? parseMoneyInput(hrChain.baseSalaryOverride) : null;
    const overtimeOverride =
      formData.employee_type === "fixo" ? parseMoneyInput(hrChain.overtimeHourValueOverride) : null;

    try {
      const normalizedEmail = formData.email.trim().toLowerCase();
      const { data: identityData, error: identityError } = await supabase.functions.invoke(
        "create-employee-identity",
        { body: { email: normalizedEmail, company_id: companyId, name: fullName, phone: formData.phone } }
      );
      if (identityError) throw identityError;
      if (!identityData?.success || !identityData?.user_id) {
        throw new Error(identityData?.error || "Não foi possível localizar ou criar a identidade global.");
      }
      const authUserId = identityData.user_id as string;

      const { data: employeeData, error: employeeError } = await supabase
        .from('employees')
        .upsert([{
          company_id: companyId,
          user_id: authUserId,
          name: fullName,
          first_name: formData.first_name || null,
          second_name: formData.second_name || null,
          last_name: formData.last_name || null,
          nickname: formData.nickname || null,
          email: normalizedEmail,
          phone: formData.phone,
          role: formData.role,
          employee_type: formData.employee_type,
          is_active: formData.is_active,
          system_profile_id: formData.system_profile_id || null,
          base_occupation_id: formData.base_occupation_id || null,
          internal_job_title: formData.internal_job_title || null,
          // Cadeia de RH (setor → categoria → cargo → função) + salário.
          org_group_id: hrChain.groupId || null,
          org_position_id: hrChain.positionId || null,
          org_function_id: hrChain.functionId || null,
          base_salary_override: baseOverride,
          overtime_hour_value_override: overtimeOverride,
          // Admissão vazia de funcionário fixo grava a data do cadastro
          // (hoje); preenchida manualmente, vale a data informada.
          admission_date: formData.employee_type === "fixo"
            ? formData.admission_date || new Date().toLocaleDateString("en-CA")
            : null,
          dependents_count: Number(formData.dependents_count) || 0,
          uses_transport_voucher: formData.uses_transport_voucher,
          fgts_balance_reported: formData.fgts_balance_reported ? Number(formData.fgts_balance_reported) : null,
        }], { onConflict: 'company_id,email' })
        .select();

      if (employeeError) throw employeeError;

      const employeeId = employeeData?.[0]?.id;
      if (!employeeId) throw new Error('Funcionário criado sem ID.');

      const { data: credentialResult, error: credentialError } = await supabase.rpc(
        "set_employee_company_password",
        { p_employee_id: employeeId, p_password: formData.password }
      );
      if (credentialError) throw credentialError;
      if (!credentialResult?.success) throw new Error(credentialResult?.error || "Não foi possível configurar a senha desta empresa.");

      const { data: permissionResult, error: permissionsError } = await supabase.rpc(
        "assign_employee_permissions_for_company",
        {
          p_company_id: companyId,
          p_employee_id: employeeId,
          p_permission_ids: selectedPermissions,
        }
      );
      if (permissionsError) throw permissionsError;
      if (!permissionResult?.success) {
        throw new Error(permissionResult?.error || "Não foi possível salvar as permissões do colaborador.");
      }

      if (formData.services.length > 0) {
        // Evita duplicar vínculos de serviço ao repetir uma tentativa após falha parcial.
        const serviceInserts = formData.services.map(serviceId => ({
          employee_id: employeeId,
          service_id: serviceId
        }));

        const { data: existingServices, error: existingServicesError } = await supabase
          .from('employee_services')
          .select('service_id')
          .eq('employee_id', employeeId);
        if (existingServicesError) throw existingServicesError;
        const existingServiceIds = new Set((existingServices || []).map(item => item.service_id));
        const missingServiceInserts = serviceInserts.filter(item => !existingServiceIds.has(item.service_id));
        if (missingServiceInserts.length > 0) {
          const { error: servicesError } = await supabase
            .from('employee_services')
            .insert(missingServiceInserts);
          if (servicesError) throw servicesError;
        }
      }

      // Identidades já existentes recebem o convite da nova empresa pelo Resend.
      // Identidades novas já receberam o convite nativo do Supabase Auth.
      let invitationSent = Boolean(identityData.invitation_sent);
      let invitationProvider = identityData.email_provider || (identityData.existing ? "resend" : "supabase");
      if (identityData.existing) {
        const { data: invitationData, error: invitationError } = await supabase.functions.invoke(
          "send-employee-invitation",
          { body: { company_id: companyId, employee_id: employeeId } }
        );
        if (invitationError) throw invitationError;
        if (!invitationData?.success || !invitationData?.email_sent) {
          throw new Error(invitationData?.error || "Não foi possível enviar o convite por e-mail.");
        }
        invitationSent = true;
        invitationProvider = "resend";
      }

      toast({
        title: "Colaborador adicionado",
        description: invitationSent
          ? `Acesso configurado e convite enviado por ${invitationProvider === "supabase" ? "Supabase" : "Resend"} para ${normalizedEmail}.`
          : "O acesso foi configurado, mas o envio do convite não foi confirmado.",
      });

      setFormData({
        first_name: "",
        second_name: "",
        last_name: "",
        nickname: "",
        email: "",
        phone: "",
        password: "",
        role: "employee",
        employee_type: "fixo",
        is_active: true,
        services: [],
        system_profile_id: "",
        base_occupation_id: "",
        internal_job_title: "",
        admission_date: "",
        dependents_count: "0",
        uses_transport_voucher: true,
        fgts_balance_reported: "",
      });
      setSelectedPermissions([]);
      setSelectedPreset("");
      setHrChain(EMPTY_HR_CHAIN);

      setOpen(false);
      onEmployeeAdded();
    } catch (error: any) {
      console.error('Error creating employee:', error);
      
      if (error?.code === '23505') {
        toast({
          title: "Email já cadastrado",
          description: "Este email já está cadastrado no sistema.",
          variant: "destructive",
        });
      } else {
        toast({
          title: "Erro ao adicionar colaborador",
          description: error?.message || "Não foi possível concluir o cadastro. Os dados já salvos poderão ser reutilizados ao tentar novamente.",
          variant: "destructive",
        });
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild className=''>
        <Button className="gap-2">
          <Plus className="w-4 h-4" />
          Convidar Colaborador
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-[380px] sm:min-w-[425px] max-h-[80vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Convidar Colaborador</DialogTitle>
          <DialogDescription>
            Adicione um novo colaborador à sua equipe
          </DialogDescription>
        </DialogHeader>
        
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div className="space-y-2">
              <Label htmlFor="first_name">Primeiro nome *</Label>
              <Input
                id="first_name"
                value={formData.first_name}
                onChange={(e) => setFormData(prev => ({ ...prev, first_name: sanitizeNoSpaces(e.target.value) }))}
                placeholder="João"
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="second_name">Segundo nome</Label>
              <Input
                id="second_name"
                value={formData.second_name}
                onChange={(e) => setFormData(prev => ({ ...prev, second_name: sanitizeNoSpaces(e.target.value) }))}
                placeholder="Pedro"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="last_name">Sobrenome</Label>
              <Input
                id="last_name"
                value={formData.last_name}
                onChange={(e) => setFormData(prev => ({ ...prev, last_name: sanitizeNoSpaces(e.target.value) }))}
                placeholder="Silva"
              />
            </div>
          </div>
          <p className="text-xs text-muted-foreground -mt-2">Cada campo aceita apenas uma palavra (sem espaços).</p>

          <div className="space-y-2">
            <Label htmlFor="nickname">Apelido</Label>
            <Input
              id="nickname"
              value={formData.nickname}
              onChange={(e) => setFormData(prev => ({ ...prev, nickname: e.target.value }))}
              placeholder="Ex: Jão"
            />
            <p className="text-xs text-muted-foreground">Usado em exportações de escala quando você escolher "Apelido".</p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="email">Email *</Label>
            <Input
              id="email"
              type="email"
              value={formData.email}
              onChange={(e) => setFormData(prev => ({ ...prev, email: e.target.value }))}
              placeholder="joao@exemplo.com"
              required
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="phone">Telefone</Label>
            <Input
              id="phone"
              value={formData.phone}
              onChange={(e) => setFormData(prev => ({ ...prev, phone: e.target.value }))}
              placeholder="(11) 99999-9999"
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="password">Senha de acesso nesta empresa *</Label>
            <PasswordInput
              id="password"
              showLeftIcon={false}
              value={formData.password}
              onChange={(e) => setFormData(prev => ({ ...prev, password: e.target.value }))}
              placeholder="••••••••"
              required
              minLength={6}
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="employee_type">Tipo de Colaborador *</Label>
            <Select value={formData.employee_type} onValueChange={(value: "fixo" | "autonomo") => setFormData(prev => ({ ...prev, employee_type: value }))}>
              <SelectTrigger>
                <SelectValue placeholder="Selecione o tipo" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="fixo">Funcionário Fixo</SelectItem>
                <SelectItem value="autonomo">Prestador de Serviço (Autônomo)</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              Fixos têm jornada definida pela empresa. Autônomos definem sua própria disponibilidade.
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="role">Função *</Label>
            <Select value={formData.role} onValueChange={(value: any) => setFormData(prev => ({ ...prev, role: value }))}>
              <SelectTrigger>
                <SelectValue placeholder="Selecione a função" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="employee">Colaborador</SelectItem>
                <SelectItem value="receptionist">Recepcionista</SelectItem>
                <SelectItem value="supervisor">Encarregado</SelectItem>
                <SelectItem value="manager">Gerente</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">A função é apenas um rótulo. As permissões abaixo definem o acesso.</p>
          </div>

          <HrChainSelector
            companyId={companyId}
            value={hrChain}
            onChange={setHrChain}
            employeeType={formData.employee_type}
          />

          {formData.employee_type === "fixo" && (
            <div className="grid gap-3 rounded-lg border p-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label>Data de admissão</Label>
                <Input type="date" value={formData.admission_date}
                  onChange={(e) => setFormData((prev) => ({ ...prev, admission_date: e.target.value }))} />
                <p className="text-xs text-muted-foreground">Usada em folha, férias e 13º. Se deixar vazia, vale a data do cadastro.</p>
              </div>
              <div className="space-y-1">
                <Label>Dependentes (Imposto de Renda)</Label>
                <Input type="number" min="0" max="30" value={formData.dependents_count}
                  onChange={(e) => setFormData((prev) => ({ ...prev, dependents_count: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label>Saldo de FGTS informado (R$)</Label>
                <Input type="number" min="0" step="0.01" value={formData.fgts_balance_reported}
                  onChange={(e) => setFormData((prev) => ({ ...prev, fgts_balance_reported: e.target.value }))}
                  placeholder="Para a multa rescisória" />
              </div>
              <label className="flex items-center gap-2 text-sm">
                <Switch checked={formData.uses_transport_voucher}
                  onCheckedChange={(v) => setFormData((prev) => ({ ...prev, uses_transport_voucher: v }))} />
                Usa Vale Transporte (desconto de até 6% da base)
              </label>
            </div>
          )}


          <div className="space-y-2 rounded-lg border p-3">
            <Label htmlFor="permission_preset">Preset de Permissões</Label>
            <Select value={selectedPreset} onValueChange={handlePresetChange}>
              <SelectTrigger id="permission_preset">
                <SelectValue placeholder="Selecione um preset (opcional)" />
              </SelectTrigger>
              <SelectContent>
                {permissionPresets.map((preset) => (
                  <SelectItem key={preset.id} value={preset.id}>{preset.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              O preset apenas preenche as permissões. Você pode ajustar qualquer item manualmente.
            </p>
            <div className="flex items-center justify-between rounded-md bg-muted px-2 py-1.5 text-xs">
              <span>Permissões selecionadas</span>
              <span className="font-semibold">{selectedPermissions.length}</span>
            </div>

            <div className="space-y-4 pt-2">
              {Object.entries(groupedPermissions).map(([module, permissions]) => (
                <div key={module} className="space-y-2">
                  <p className="text-sm font-medium">{MODULE_LABELS[module] || module}</p>
                  <div className="space-y-2 rounded-md bg-muted/30 p-2">
                    {permissions.map((permission) => (
                      <div key={permission.id} className="flex items-start gap-2">
                        <Checkbox
                          id={`permission-${permission.id}`}
                          checked={selectedPermissions.includes(permission.id)}
                          onCheckedChange={(checked) => togglePermission(permission.id, checked === true)}
                        />
                        <div className="grid gap-0.5">
                          <Label htmlFor={`permission-${permission.id}`} className="text-sm font-normal cursor-pointer">
                            {permission.name}
                          </Label>
                          {permission.description && (
                            <span className="text-xs text-muted-foreground">{permission.description}</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
              {permissionsCatalog.length === 0 && (
                <p className="text-sm text-destructive">Nenhuma permissão carregada. Não será possível enviar o convite até que o catálogo esteja disponível.</p>
              )}
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="system_profile">Perfil do Sistema</Label>
            <Select
              value={formData.system_profile_id}
              onValueChange={(v) => {
                const profile = systemProfiles.find(p => p.id === v);
                const allowed = profile ? PROFILE_OCCUPATION_MAP[profile.code] : undefined;
                const currentOcc = occupations.find(o => o.id === formData.base_occupation_id);
                let keepOcc = formData.base_occupation_id;
                if (currentOcc && allowed && allowed !== "*") {
                  if (!allowed.includes(currentOcc.name)) keepOcc = "";
                }
                setFormData(prev => ({ ...prev, system_profile_id: v, base_occupation_id: keepOcc }));
              }}
            >
              <SelectTrigger id="system_profile">
                <SelectValue placeholder="Selecione o perfil" />
              </SelectTrigger>
              <SelectContent>
                {systemProfiles.map((sp) => (
                  <SelectItem key={sp.id} value={sp.id}>{sp.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">Perfil organizacional legado. Não define as permissões.</p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="base_occupation">Ocupação Base</Label>
            <Select
              value={formData.base_occupation_id}
              onValueChange={(v) => setFormData(prev => ({ ...prev, base_occupation_id: v }))}
            >
              <SelectTrigger id="base_occupation">
                <SelectValue placeholder="Selecione a ocupação" />
              </SelectTrigger>
              <SelectContent>
                {(() => {
                  const profile = systemProfiles.find(p => p.id === formData.system_profile_id);
                  const allowed = profile ? PROFILE_OCCUPATION_MAP[profile.code] : undefined;
                  const filtered = !allowed || allowed === "*"
                    ? occupations
                    : occupations.filter(o => allowed.includes(o.name) || o.company_id !== null);
                  if (filtered.length === 0) {
                    return <div className="px-2 py-1.5 text-sm text-muted-foreground">Nenhuma ocupação para este perfil</div>;
                  }
                  return filtered.map((o) => (
                    <SelectItem key={o.id} value={o.id}>
                      {o.name}{o.company_id === null ? "" : " (personalizada)"}
                    </SelectItem>
                  ));
                })()}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">Profissão ou ocupação principal.</p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="internal_job_title">Cargo Interno</Label>
            <Input
              id="internal_job_title"
              value={formData.internal_job_title}
              onChange={(e) => setFormData(prev => ({ ...prev, internal_job_title: e.target.value }))}
              placeholder="Ex: Barbeiro Master, Gerente Unidade Centro"
            />
            <p className="text-xs text-muted-foreground">Campo livre — apenas organizacional/visual.</p>
          </div>

          <div className="space-y-3">
            <Label>Serviços Vinculados</Label>
            <div className="space-y-2 max-h-40 overflow-y-auto">
              {services.map((service) => (
                <div key={service.id} className="flex items-center space-x-2">
                  <Checkbox
                    id={service.id}
                    checked={formData.services.includes(service.id)}
                    onCheckedChange={(checked) => {
                      if (checked) {
                        setFormData(prev => ({ 
                          ...prev, 
                          services: [...prev.services, service.id] 
                        }));
                      } else {
                        setFormData(prev => ({ 
                          ...prev, 
                          services: prev.services.filter(s => s !== service.id) 
                        }));
                      }
                    }}
                  />
                  <Label htmlFor={service.id} className="text-sm font-normal">
                    {service.name}
                  </Label>
                </div>
              ))}
              {services.length === 0 && (
                <p className="text-sm text-muted-foreground">Nenhum serviço cadastrado</p>
              )}
            </div>
          </div>

          <div className="flex items-center space-x-2">
            <Switch
              id="is_active"
              checked={formData.is_active}
              onCheckedChange={(checked) => setFormData(prev => ({ ...prev, is_active: checked }))}
            />
            <Label htmlFor="is_active">Colaborador ativo</Label>
          </div>

          <div className="flex gap-4 pt-4">
            <Button
              type="button"
              variant="outline"
              onClick={() => setOpen(false)}
              className="flex-1"
            >
              Cancelar
            </Button>
            <Button
              type="submit"
              disabled={loading || permissionsCatalog.length === 0 || selectedPermissions.length === 0}
              className="flex-1"
            >
              {loading ? "Enviando..." : "Enviar Convite"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
