import { useState, useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { composeFullName, sanitizeNoSpaces, splitFullName, validateNoSpaces } from "@/lib/employeeName";
import { BriefcaseBusiness, Contact, Handshake, InfoIcon, Package2Icon, Plug, ShieldCheck, User2 } from "lucide-react";
import { EmployeeTerminationSection } from "@/components/business/EmployeeTerminationSection";
import { EmployeeAdmissionPhoto } from "@/components/business/EmployeeAdmissionPhoto";
import { formatBRL, IRREDUCIBILITY_ADDITIONAL_NAME } from "@/lib/hrSalary";
import {
  applyIrreducibilityComplement, loadSalaryData, salaryMovePreview,
  type SalaryData,
} from "@/lib/hrIrreducibility";
import { EmployeeWhatsappNoticeFields, EMPTY_EMPLOYEE_WHATSAPP, type EmployeeWhatsappNoticeValue } from "@/components/business/EmployeeWhatsappNoticeFields";
import { DEFAULT_EMPLOYEE_WHATSAPP_PREFS, normalizeWhatsappPhone, whatsappPhoneError } from "@/lib/employeeWhatsapp";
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
function moneyInput(value: number | null | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

interface Service { id: string; name: string; }
interface Permission { id: string; code: string; name: string; description: string | null; module: string; sort_order: number; }
interface PermissionPreset { id: string; code: string; name: string; description: string | null; sort_order: number; }
interface Employee {
  id: string; name: string; first_name?: string | null; second_name?: string | null; last_name?: string | null; nickname?: string | null;
  email: string; phone?: string; role: string; employee_type: string; is_active: boolean; avatar_url?: string;
  system_profile_id?: string | null; base_occupation_id?: string | null; internal_job_title?: string | null;
  termination_effective_date?: string | null; termination_reason?: string | null;
  performs_client_service?: boolean | null;
  org_group_id?: string | null;
  org_position_id?: string | null;
  org_function_id?: string | null;
  base_salary_override?: number | null; overtime_hour_value_override?: number | null;
  admission_date?: string | null; admission_status?: string | null; contract_type?: string | null; contract_end_date?: string | null; contract_duration_months?: number | null; registration_number?: number | null; dependents_count?: number | null;
  uses_transport_voucher?: boolean | null; fgts_balance_reported?: number | null;
  whatsapp_notice_phone?: string | null; whatsapp_notice_opt_in_at?: string | null;
  whatsapp_notice_prefs?: Record<string, boolean> | null;
}
interface SystemProfile { id: string; code: string; name: string; }

const MODULE_LABELS: Record<string, string> = {
  employees: "Funcionários", services: "Serviços", bookings: "Agendamentos", clients: "Clientes", reports: "Relatórios",
  dashboard: "Dashboard", settings: "Configurações", subscription: "Assinatura", reallocation: "Realocação", chat: "Chat",
  marketing: "Marketing", chatbot: "Chatbot", whatsapp: "WhatsApp", finance: "Financeiro", schedules: "Horários", coupons: "Cupons promocionais",
};

interface EditEmployeeDialogProps { employee: Employee | null; companyId: string; open: boolean; onOpenChange: (open: boolean) => void; onEmployeeUpdated: () => void; }

export function EditEmployeeDialog({ employee, companyId, open, onOpenChange, onEmployeeUpdated }: EditEmployeeDialogProps) {
  const [loading, setLoading] = useState(false);
  const [services, setServices] = useState<Service[]>([]);
  const [employeeServices, setEmployeeServices] = useState<string[]>([]);
  const [systemProfiles, setSystemProfiles] = useState<SystemProfile[]>([]);
  const [permissionsCatalog, setPermissionsCatalog] = useState<Permission[]>([]);
  const [permissionPresets, setPermissionPresets] = useState<PermissionPreset[]>([]);
  const [selectedPermissions, setSelectedPermissions] = useState<string[]>([]);
  const initialPermissionsRef = useRef<string[]>([]);
  const [selectedPreset, setSelectedPreset] = useState("");
  const { toast } = useToast();
  const [hrChain, setHrChain] = useState<HrChainValue>(EMPTY_HR_CHAIN);
  const [whatsappNotice, setWhatsappNotice] = useState<EmployeeWhatsappNoticeValue>(EMPTY_EMPLOYEE_WHATSAPP);
  const [salaryData, setSalaryData] = useState<SalaryData | null>(null);
  const [formData, setFormData] = useState({ first_name: "", second_name: "", last_name: "", nickname: "", email: "", phone: "", role: "employee" as string, employee_type: "fixo" as string, is_active: true, services: [] as string[], system_profile_id: "", performs_client_service: true, admission_date: "", contract_type: "indeterminate", contract_end_date: "", contract_duration_months: "", dependents_count: "0", uses_transport_voucher: true, fgts_balance_reported: "" });

  // Inicializa só ao abrir (ou trocar de colaborador). A página passa um
  // objeto employee novo a cada render; sem esta trava o efeito rodava de
  // novo e apagava o que foi digitado e ainda não salvo (ex.: WhatsApp
  // para avisos e a autorização voltavam vazios/desligados após um erro).
  const initializedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open) { initializedForRef.current = null; return; }
    if (open && employee && initializedForRef.current !== employee.id) {
      initializedForRef.current = employee.id;
      const fallback = splitFullName(employee.name || "");
      setSelectedPermissions([]); setSelectedPreset("");
      setHrChain({
        sectorId: "",
        groupId: employee.org_group_id || "",
        positionId: employee.org_position_id || "",
        functionId: employee.org_function_id || "",
        baseSalaryOverride: moneyInput(employee.base_salary_override),
        overtimeHourValueOverride: moneyInput(employee.overtime_hour_value_override),
      });
      setWhatsappNotice({ phone: employee.whatsapp_notice_phone || "", optIn: !!employee.whatsapp_notice_opt_in_at, prefs: { ...DEFAULT_EMPLOYEE_WHATSAPP_PREFS, ...(employee.whatsapp_notice_prefs ?? {}) } });
      setFormData({ first_name: employee.first_name ?? fallback.first_name, second_name: employee.second_name ?? fallback.second_name, last_name: employee.last_name ?? fallback.last_name, nickname: employee.nickname ?? "", email: employee.email, phone: employee.phone || "", role: employee.role as any, employee_type: employee.employee_type as any, is_active: employee.is_active, services: [], system_profile_id: employee.system_profile_id || "", performs_client_service: employee.performs_client_service ?? true, admission_date: employee.admission_date || "", contract_type: employee.contract_type || "indeterminate", contract_end_date: employee.contract_end_date || "", contract_duration_months: employee.contract_duration_months ? String(employee.contract_duration_months) : "", dependents_count: String(employee.dependents_count ?? 0), uses_transport_voucher: employee.uses_transport_voucher ?? true, fgts_balance_reported: employee.fgts_balance_reported != null ? String(employee.fgts_balance_reported) : "" });
      fetchServices(); fetchEmployeeServices(); fetchSystemProfiles(); fetchPermissions(); fetchEmployeePermissions();
      loadSalaryData(companyId).then(setSalaryData).catch(() => setSalaryData(null));
    }
  }, [open, employee, companyId]);

  const fetchSystemProfiles = async () => { const { data } = await supabase.from('system_profiles').select('id, code, name').eq('is_active', true).order('sort_order'); setSystemProfiles(data || []); };
  const fetchServices = async () => { try { const { data } = await supabase.from('services').select('id, name').eq('company_id', companyId).eq('is_active', true); setServices(data || []); } catch (error) { console.error('Error fetching services:', error); } };
  const fetchEmployeeServices = async () => { if (!employee) return; try { const { data } = await supabase.from('employee_services').select('service_id').eq('employee_id', employee.id); const serviceIds = data?.map(es => es.service_id) || []; setEmployeeServices(serviceIds); setFormData(prev => ({ ...prev, services: serviceIds })); } catch (error) { console.error('Error fetching employee services:', error); } };
  const fetchPermissions = async () => {
    try {
      const [{ data: permissions, error: permissionsError }, { data: presets, error: presetsError }] = await Promise.all([
        supabase.from('permissions').select('id, code, name, description, module, sort_order').eq('is_active', true).order('module').order('sort_order'),
        supabase.from('permission_presets').select('id, code, name, description, sort_order').eq('is_active', true).order('sort_order'),
      ]);
      if (permissionsError) throw permissionsError; if (presetsError) throw presetsError;
      setPermissionsCatalog(permissions || []); setPermissionPresets(presets || []);
    } catch (error) { console.error('Error fetching permission catalog:', error); toast({ title: "Erro ao carregar permissões", description: "Não foi possível carregar o catálogo de permissões.", variant: "destructive" }); }
  };
  const fetchEmployeePermissions = async () => { if (!employee) return; try { const { data, error } = await supabase.from('employee_permissions').select('permission_id').eq('employee_id', employee.id); if (error) throw error; const ids = (data || []).map(item => item.permission_id); initialPermissionsRef.current = ids; setSelectedPermissions(ids); } catch (error) { console.error('Error fetching employee permissions:', error); toast({ title: "Erro ao carregar permissões", description: "Não foi possível carregar as permissões atuais do colaborador.", variant: "destructive" }); } };
  const handlePresetChange = async (presetId: string) => { setSelectedPreset(presetId); if (!presetId) { setSelectedPermissions([]); return; } const { data, error } = await supabase.from('permission_preset_items').select('permission_id').eq('preset_id', presetId); if (error) { console.error('Error fetching preset permissions:', error); toast({ title: "Erro ao carregar preset", description: "Não foi possível carregar as permissões do preset.", variant: "destructive" }); return; } setSelectedPermissions((data || []).map(item => item.permission_id)); };
  const togglePermission = (permissionId: string, checked: boolean) => { setSelectedPermissions(prev => checked ? (prev.includes(permissionId) ? prev : [...prev, permissionId]) : prev.filter(id => id !== permissionId)); setSelectedPreset(""); };
  const groupedPermissions = permissionsCatalog.reduce<Record<string, Permission[]>>((groups, permission) => { if (!groups[permission.module]) groups[permission.module] = []; groups[permission.module].push(permission); return groups; }, {});
  const getModuleState = (permissions: Permission[]): boolean | "indeterminate" => { const selectedCount = permissions.filter(permission => selectedPermissions.includes(permission.id)).length; if (selectedCount === 0) return false; if (selectedCount === permissions.length) return true; return "indeterminate"; };
  const toggleModulePermissions = (permissions: Permission[]) => { const moduleState = getModuleState(permissions); const shouldSelectAll = moduleState !== true; setSelectedPermissions(prev => { const moduleIds = new Set(permissions.map(permission => permission.id)); if (shouldSelectAll) return [...prev.filter(id => !moduleIds.has(id)), ...permissions.map(permission => permission.id)]; return prev.filter(id => !moduleIds.has(id)); }); setSelectedPreset(""); };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault(); if (!employee) return;
    for (const [field, label] of [["first_name", "Primeiro nome"], ["second_name", "Segundo nome"], ["last_name", "Sobrenome"]] as const) { if (!validateNoSpaces((formData as any)[field])) { toast({ title: `${label} inválido`, description: `${label} não pode conter espaços. Use apenas uma palavra.`, variant: "destructive" }); return; } }
    const fullName = composeFullName(formData); if (!fullName) { toast({ title: "Nome obrigatório", description: "Informe ao menos o primeiro nome.", variant: "destructive" }); return; }
    const whatsappErrorEarly = whatsappPhoneError(whatsappNotice.phone);
    if (whatsappErrorEarly) { toast({ title: "WhatsApp para avisos inválido", description: whatsappErrorEarly, variant: "destructive" }); return; }
    setLoading(true);
    // Overrides de salário/hora extra: só valem para fixo; autônomo usa repasse.
    const baseOverride =
      formData.employee_type === "fixo" ? parseMoneyInput(hrChain.baseSalaryOverride) : null;
    const overtimeOverride =
      formData.employee_type === "fixo" ? parseMoneyInput(hrChain.overtimeHourValueOverride) : null;
    // Irredutibilidade: conta antes de gravar; bruto nunca cai em
    // troca interna (a trava definitiva é o trigger da 2307).
    const salaryMove = employee && salaryData && formData.employee_type === "fixo"
      ? salaryMovePreview(salaryData, employee.id,
          { groupId: employee.org_group_id || null, positionId: employee.org_position_id || null,
            functionId: employee.org_function_id || null,
            baseSalaryOverride: employee.base_salary_override ?? null },
          { groupId: hrChain.groupId || null, positionId: hrChain.positionId || null,
            functionId: hrChain.functionId || null, baseSalaryOverride: baseOverride })
      : null;
    try {
      const { error: employeeError } = await supabase
        .from("employees")
        .update({
          name: fullName,
          first_name: formData.first_name || null,
          second_name: formData.second_name || null,
          last_name: formData.last_name || null,
          nickname: formData.nickname || null,
          email: formData.email,
          phone: formData.phone,
          whatsapp_notice_phone: normalizeWhatsappPhone(whatsappNotice.phone),
          whatsapp_notice_opt_in_at: whatsappNotice.optIn && normalizeWhatsappPhone(whatsappNotice.phone)
            ? (employee.whatsapp_notice_opt_in_at || new Date().toISOString()) : null,
          whatsapp_notice_prefs: whatsappNotice.prefs,
          role: formData.role,
          employee_type: formData.employee_type,
          // is_active não é mais editado aqui: ativo/desligado é
          // consequência do fluxo de desligamento (seção Contrato).
          performs_client_service: formData.performs_client_service,
          // Admissão vazia de funcionário fixo grava a data do cadastro
          // (hoje); preenchida manualmente, vale a data informada.
          admission_date: formData.employee_type === "fixo"
            ? formData.admission_date || new Date().toLocaleDateString("en-CA")
            : null,
          contract_type: formData.employee_type === "fixo" ? formData.contract_type : null,
          contract_end_date: formData.contract_end_date || null,
          contract_duration_months: formData.contract_duration_months ? Number(formData.contract_duration_months) : null,
          dependents_count: Number(formData.dependents_count) || 0,
          uses_transport_voucher: formData.uses_transport_voucher,
          fgts_balance_reported: formData.fgts_balance_reported ? Number(formData.fgts_balance_reported) : null,
          // Cadeia de RH (setor → categoria → cargo → função) + salário.
          org_group_id: hrChain.groupId || null,
          org_position_id: hrChain.positionId || null,
          org_function_id: hrChain.functionId || null,
          base_salary_override: baseOverride,
          overtime_hour_value_override: overtimeOverride,
        })
        .eq("id", employee.id);
      if (employeeError) throw employeeError;
      if (salaryMove) {
        const { error: complementError } = await applyIrreducibilityComplement(companyId, employee.id, salaryMove);
        if (complementError) {
          toast({ title: "Salvo, mas o complemento salarial não foi gravado",
            description: `Sem ele o bruto cairia para ${formatBRL(salaryMove.newGrossWithoutComplement)}. Lance "${IRREDUCIBILITY_ADDITIONAL_NAME}" de ${formatBRL(salaryMove.complement)} em Folha / Salários.`,
            variant: "destructive" });
        } else if (salaryMove.complement > 0) {
          toast({ title: "Salário mantido",
            description: `Novo encaixe ${formatBRL(salaryMove.newGrossWithoutComplement)} + complemento por irredutibilidade ${formatBRL(salaryMove.complement)} = mantém ${formatBRL(salaryMove.finalGross)}.` });
        }
      }
      const { error: deleteError } = await supabase.from('employee_services').delete().eq('employee_id', employee.id);
      if (deleteError) throw new Error(`Dados salvos, mas os serviços vinculados não foram atualizados: ${deleteError.message}`);
      if (formData.services.length > 0) { const serviceInserts = formData.services.map(serviceId => ({ employee_id: employee.id, service_id: serviceId })); const { error: servicesError } = await supabase.from('employee_services').insert(serviceInserts); if (servicesError) throw new Error(`Dados salvos, mas os serviços vinculados não foram atualizados: ${servicesError.message}`); }
      // Permissões só são regravadas se mudaram. Antes a RPC era chamada
      // sempre e recusava editar a si mesmo ("Employees cannot change
      // their own permissions"), derrubando o salvamento inteiro com erro
      // genérico mesmo sem tocar em permissão nenhuma.
      const permissionsChanged =
        [...selectedPermissions].sort().join(",") !== [...initialPermissionsRef.current].sort().join(",");
      if (permissionsChanged) {
        const { error: permissionsError } = await supabase.rpc('update_employee_permissions', {
          p_target_employee_id: employee.id,
          p_permission_ids: selectedPermissions,
        });
        if (permissionsError) {
          const msg = permissionsError.message || "";
          throw new Error(msg.includes("own permissions")
            ? "Dados salvos, mas as permissões não foram alteradas: ninguém pode alterar as próprias permissões. Peça para outro administrador ajustar."
            : msg.includes("Permission denied")
              ? "Dados salvos, mas as permissões não foram alteradas: seu acesso não permite gerenciar permissões."
              : `Dados salvos, mas as permissões não foram alteradas: ${msg}`);
        }
        initialPermissionsRef.current = [...selectedPermissions];
      }
      toast({ title: "Colaborador atualizado", description: "Os dados do colaborador foram atualizados com sucesso." }); onOpenChange(false); onEmployeeUpdated();
    } catch (error: any) {
      console.error('Error updating employee:', error);
      const raw = String(error?.message ?? "");
      const description = raw.startsWith("Dados salvos")
        ? raw
        : /duplicate|unique/i.test(raw)
          ? "Já existe um colaborador com este e-mail ou documento nesta empresa."
          : /row-level security|permission denied/i.test(raw)
            ? "Seu acesso não permite editar este colaborador."
            : raw
              ? `Não foi possível salvar: ${raw}`
              : "Não foi possível salvar o colaborador. Tente de novo.";
      toast({ title: "Erro ao salvar", description, variant: "destructive" });
      onEmployeeUpdated();
    } finally { setLoading(false); }
  };

  if (!employee) return null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[425px] max-h-[90%] flex flex-col overflow-hidden p-0">
        {/* <div className='overflow-y-auto h-full '> */}

          <DialogHeader className="sticky left-0 px-6  h-44 top-0 py-6 bg-background border-b">
            <DialogTitle>Editar Colaborador</DialogTitle>
            <DialogDescription>Edite as informações do colaborador</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSubmit} className="!m-0 flex p-0 border-none overflow-y-auto">
           <div className='overflow-y-auto pl-6 pr-4 py-6 gap-3 flex flex-col h-full'>

            <div className="flex space-x-2 items-center">
              <User2 className="w-6 h-6 text-muted-foreground" />
              <p className="text-lg font-semibold uppercase">Perfil</p>
            </div>
            <div className="space-y-3 border border-border rounded-md p-3 bg-slate-400/10">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div className="space-y-2">
                  <Label htmlFor="first_name">Primeiro nome *</Label>
                  <Input
                    id="first_name"
                    value={formData.first_name}
                    onChange={(e) =>
                      setFormData((prev) => ({
                        ...prev,
                        first_name: sanitizeNoSpaces(e.target.value),
                      }))
                    }
                    placeholder="João"
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="second_name">Segundo nome</Label>
                  <Input
                    id="second_name"
                    value={formData.second_name}
                    onChange={(e) =>
                      setFormData((prev) => ({
                        ...prev,
                        second_name: sanitizeNoSpaces(e.target.value),
                      }))
                    }
                    placeholder="Pedro"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="last_name">Sobrenome</Label>
                  <Input
                    id="last_name"
                    value={formData.last_name}
                    onChange={(e) =>
                      setFormData((prev) => ({
                        ...prev,
                        last_name: sanitizeNoSpaces(e.target.value),
                      }))
                    }
                    placeholder="Silva"
                  />
                </div>
              </div>
              <div className="flex items-center space-x-2 text-muted-foreground text-sm">
                <InfoIcon className="w-5 h-5 text-muted-foreground" />
                <p className="text-xs text-muted-foreground ">
                  Cada campo aceita apenas uma palavra (sem espaços).
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="nickname">Apelido</Label>
                <Input
                  id="nickname"
                  value={formData.nickname}
                  onChange={(e) => setFormData((prev) => ({ ...prev, nickname: e.target.value }))}
                  placeholder="Como prefere ser chamado"
                />
              </div>
            </div>
            {employee && formData.employee_type === "fixo" && (<>
              <EmployeeAdmissionPhoto
                employeeId={employee.id}
                employeeName={employee.name}
                companyId={companyId}
                nickname={employee.nickname}
                registrationNumber={employee.registration_number}
                admissionDate={formData.admission_date || employee.admission_date}
              />
              {employee.admission_status === "pending_admission" ? (
                <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
                  <p className="font-medium">Em admissão — ainda não contratado</p>
                  <p className="text-muted-foreground">Não entra em escala, ponto nem agendamento até finalizar. Exige CPF válido, foto aprovada, data e contrato salvos.</p>
                  <Button type="button" className="mt-2" disabled={loading} onClick={async () => {
                    const { data, error } = await supabase.rpc("hr_finalize_employee_admission", { p_employee_id: employee.id });
                    if (error || !data?.ok) {
                      toast({ title: "Admissão incompleta", description: data?.missing?.length ? `Falta: ${data.missing.join(", ")}. Salve as alterações e tente de novo.` : (error?.message || "Confira CPF, foto e contrato."), variant: "destructive" });
                      return;
                    }
                    toast({ title: "Admissão finalizada", description: "Colaborador liberado para escala, ponto e agendamento." });
                    onEmployeeUpdated(); onOpenChange(false);
                  }}>Finalizar admissão</Button>
                </div>
              ) : (
                <p className="rounded-lg border p-3 text-sm">Admissão finalizada: liberado para escala, ponto e agendamento.</p>
              )}</>
            )}
            <div className="flex space-x-2 items-center">
              <Contact className="w-6 h-6 text-muted-foreground" />
              <p className="text-lg font-semibold uppercase">Contato</p>
            </div>
            <div className="space-y-3 border border-border rounded-md p-3 bg-slate-400/10">
              <div className="space-y-2">
                <Label htmlFor="email">E-mail *</Label>
                <Input
                  id="email"
                  type="email"
                  value={formData.email}
                  onChange={(e) => setFormData((prev) => ({ ...prev, email: e.target.value }))}
                  required
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="phone">Telefone</Label>
                <Input
                  id="phone"
                  value={formData.phone}
                  onChange={(e) => setFormData((prev) => ({ ...prev, phone: e.target.value }))}
                  placeholder="(00) 00000-0000"
                />
              </div>
            </div>
            <EmployeeWhatsappNoticeFields employeeId={employee.id} value={whatsappNotice} onChange={setWhatsappNotice} />
            <div className="flex space-x-2 items-center">
              <BriefcaseBusiness className="w-6 h-6 text-muted-foreground" />
              <p className="text-lg font-semibold uppercase">Vínculo e acesso</p>
            </div>
            <div className="space-y-3 border border-border rounded-md p-3 bg-slate-400/10">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="employee_type">Tipo de colaborador</Label>
                  <Select
                    value={formData.employee_type}
                    onValueChange={(v) => setFormData((prev) => ({ ...prev, employee_type: v }))}
                  >
                    <SelectTrigger id="employee_type">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="fixo">Fixo</SelectItem>
                      <SelectItem value="autonomo">Autônomo</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <HrChainSelector
                companyId={companyId}
                value={hrChain}
                onChange={setHrChain}
                employeeType={formData.employee_type as "fixo" | "autonomo"}
              />
              {(() => {
                if (!employee || !salaryData || formData.employee_type !== "fixo") return null;
                const preview = salaryMovePreview(salaryData, employee.id,
                  { groupId: employee.org_group_id || null, positionId: employee.org_position_id || null,
                    functionId: employee.org_function_id || null,
                    baseSalaryOverride: employee.base_salary_override ?? null },
                  { groupId: hrChain.groupId || null, positionId: hrChain.positionId || null,
                    functionId: hrChain.functionId || null,
                    baseSalaryOverride: parseMoneyInput(hrChain.baseSalaryOverride) });
                if (!preview || preview.currentGross === preview.finalGross && preview.complement === 0) return null;
                return (
                  <p className="rounded-md border border-border bg-muted/40 p-2 text-xs">
                    Salário bruto {formatBRL(preview.currentGross)} → {formatBRL(preview.finalGross)}
                    {preview.complement > 0
                      ? ` (novo encaixe ${formatBRL(preview.newGrossWithoutComplement)} + complemento por irredutibilidade ${formatBRL(preview.complement)}; salário não diminui em troca interna)`
                      : " (complemento anterior absorvido, se havia)"}
                  </p>
                );
              })()}

          {formData.employee_type === "fixo" && (
            <div className="grid gap-3 rounded-lg border p-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label>Data de admissão</Label>
                <Input type="date" value={formData.admission_date}
                  onChange={(e) => setFormData((prev) => ({ ...prev, admission_date: e.target.value }))} />
                <p className="text-xs text-muted-foreground">Usada em folha, férias e 13º. Cadastro não é contratação: só trabalha após finalizar a admissão.</p>
              </div>
              <div className="space-y-1">
                <Label>Tipo de contrato *</Label>
                <Select value={formData.contract_type} onValueChange={(v) => setFormData((p) => ({ ...p, contract_type: v }))}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="indeterminate">Prazo indeterminado</SelectItem>
                    <SelectItem value="fixed_term">Prazo determinado</SelectItem>
                    <SelectItem value="temporary">Temporário</SelectItem>
                    <SelectItem value="apprentice">Aprendiz</SelectItem>
                    <SelectItem value="internship">Estágio</SelectItem>
                    <SelectItem value="intermittent">Intermitente</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {formData.contract_type !== "indeterminate" && formData.contract_type !== "intermittent" && (
                <>
                  <div className="space-y-1">
                    <Label>Duração (meses)</Label>
                    <Input type="number" min="1" value={formData.contract_duration_months}
                      onChange={(e) => setFormData((p) => ({ ...p, contract_duration_months: e.target.value }))} />
                  </div>
                  <div className="space-y-1">
                    <Label>Data de término</Label>
                    <Input type="date" value={formData.contract_end_date}
                      onChange={(e) => setFormData((p) => ({ ...p, contract_end_date: e.target.value }))} />
                    <p className="text-xs text-muted-foreground">Informe meses ou término; ao finalizar, um completa o outro.</p>
                  </div>
                </>
              )}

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

            </div>

            <div className="flex space-x-2 items-center">
              <ShieldCheck className="w-6 h-6 text-muted-foreground" />
              <p className="text-lg font-semibold uppercase">Permissões</p>
            </div>
            <div className="space-y-3 border border-border rounded-md p-3 bg-slate-400/10">
              <div>
                <Label>Permissões de Acesso</Label>
                <p className="text-xs text-muted-foreground mt-1">
                  Defina manualmente o que este colaborador pode acessar. A função não altera estas
                  permissões automaticamente.
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="permission_preset">Preset de permissões</Label>
                <Select value={selectedPreset} onValueChange={handlePresetChange}>
                  <SelectTrigger id="permission_preset">
                    <SelectValue placeholder="Selecione um preset" />
                  </SelectTrigger>
                  <SelectContent>
                    {permissionPresets.map((preset) => (
                      <SelectItem key={preset.id} value={preset.id}>
                        {preset.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-3 max-h-64 overflow-y-auto rounded-md border p-3">
                {Object.entries(groupedPermissions).map(([module, permissions]) => {
                  const moduleState = getModuleState(permissions);
                  return (
                    <div key={module} className="space-y-2">
                      <div className="flex items-center space-x-2">
                        <Checkbox
                          id={`edit-module-${module}`}
                          checked={moduleState}
                          onCheckedChange={() => toggleModulePermissions(permissions)}
                          aria-label={`Selecionar todas as permissões de ${MODULE_LABELS[module] || module}`}
                        />
                        <Label
                          htmlFor={`edit-module-${module}`}
                          className="text-sm font-medium leading-tight cursor-pointer"
                        >
                          {MODULE_LABELS[module] || module}
                        </Label>
                      </div>
                      <div className="space-y-2 pl-6">
                        {permissions.map((permission) => (
                          <div key={permission.id} className="flex items-start space-x-2">
                            <Checkbox
                              id={`edit-permission-${permission.id}`}
                              checked={selectedPermissions.includes(permission.id)}
                              onCheckedChange={(checked) =>
                                togglePermission(permission.id, checked === true)
                              }
                            />
                            <Label
                              htmlFor={`edit-permission-${permission.id}`}
                              className="text-sm font-normal leading-tight cursor-pointer"
                            >
                              {permission.name}
                              {permission.description && (
                                <span className="block text-xs text-muted-foreground mt-0.5">
                                  {permission.description}
                                </span>
                              )}
                            </Label>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
                {permissionsCatalog.length === 0 && (
                  <p className="text-sm text-muted-foreground">Nenhuma permissão cadastrada.</p>
                )}
              </div>
            </div>

            <div className="flex space-x-2 items-center">
              <Plug className="w-6 h-6 text-muted-foreground" />
              <p className="text-lg font-semibold uppercase">Vinculos</p>
            </div>
            <div className="space-y-3 border border-border rounded-md p-3 bg-slate-400/10">
              <div className="space-y-2 rounded-md border p-3">
                <div className="flex items-center space-x-2">
                  <Switch
                    id="performs_client_service"
                    checked={formData.performs_client_service}
                    onCheckedChange={(checked) =>
                      setFormData((prev) => ({ ...prev, performs_client_service: checked }))
                    }
                  />
                  <Label htmlFor="performs_client_service">Realiza atendimento ao cliente</Label>
                </div>
                <p className="text-xs text-muted-foreground">
                  Ligado: o colaborador realiza procedimentos de atendimento (faz a barba, corta o
                  cabelo do cliente etc.) e aparece como opção de agendamento nos serviços
                  vinculados abaixo. Desligado: ele trabalha na empresa, mas não atende cliente e
                  não aparece para agendamento. Isto não é o mesmo que estar ativo ou desligado —
                  isso fica na seção Contrato, pelo fluxo de desligamento.
                </p>
              </div>
              <div className="space-y-3">
                <Label>Serviços Vinculados</Label>
                <div className="space-y-2 max-h-32 overflow-y-auto">
                  {services.map((service) => (
                    <div key={service.id} className="flex items-center space-x-2">
                      <Checkbox
                        id={service.id}
                        checked={formData.services.includes(service.id)}
                        onCheckedChange={(checked) => {
                          if (checked)
                            setFormData((prev) => ({
                              ...prev,
                              services: [...prev.services, service.id],
                            }));
                          else
                            setFormData((prev) => ({
                              ...prev,
                              services: prev.services.filter((s) => s !== service.id),
                            }));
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
            </div>
            <div className="flex space-x-2 items-center">
              <Handshake className="w-6 h-6 text-muted-foreground" />
              <p className="text-lg font-semibold uppercase">Contrato</p>
            </div>

            <div className="space-y-3 flex flex-col gap-3 border border-border rounded-md p-3 bg-slate-400/10">
              <EmployeeTerminationSection
                employeeId={employee.id}
                companyId={companyId}
                admissionDate={employee.admission_date}
                onChanged={onEmployeeUpdated}
              />
            </div>
            <div className="flex gap-4 pt-4 items-center">
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
                className="flex-1"
              >
                Cancelar
              </Button>
              <Button type="submit" disabled={loading} className="flex-1">
                {loading ? "Salvando..." : "Salvar Alterações"}
              </Button>
            </div>
           </div>
          </form>
        {/* </div> */}
      </DialogContent>
    </Dialog>
  );
}
