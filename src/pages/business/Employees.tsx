import { useState, useEffect } from "react";
import { useParams } from "react-router-dom";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Edit, Trash2, Mail, Phone, UserCheck, UserX, Send } from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { AddEmployeeDialog } from "@/components/business/AddEmployeeDialog";
import { EditEmployeeDialog } from "@/components/business/EditEmployeeDialog";
import { SelfEditEmployeeDialog } from "@/components/business/SelfEditEmployeeDialog";
import { useHrStructure } from "@/hooks/useHrStructure";
import { additionalsForEmployee, formatBRL, formatRegistration, grossSalary } from "@/lib/hrSalary";
import {
  findPartnerForEmployee,
  partnerCompensationSummary,
  shouldShowFixedSalary,
  type PartnerIdentityLike,
} from "@/lib/peopleRoles";

interface Employee {
  id: string; name: string; email: string | null; phone?: string | null; role: string | null; is_active: boolean | null; created_at: string; invite_accepted?: boolean | null; employee_type?: string; avatar_url?: string;
  org_group_id?: string | null;
  org_position_id?: string | null;
  org_function_id?: string | null;
  base_salary_override?: number | null; overtime_hour_value_override?: number | null;
  registration_number?: number | null;
  user_id?: string | null;
  performs_client_service?: boolean | null;
}
interface Company { id: string; name: string; slug: string; }
interface CurrentEmployee { id: string; role: string; company: Company; }

export default function BusinessEmployees() {
  const { slug } = useParams<{ slug: string }>();
  const [company, setCompany] = useState<Company | null>(null);
  const [currentEmployee, setCurrentEmployee] = useState<CurrentEmployee | null>(null);
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [partners, setPartners] = useState<PartnerIdentityLike[]>([]);
  const [loading, setLoading] = useState(true);
  const [editingEmployee, setEditingEmployee] = useState<Employee | null>(null);
  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [selfDialogOpen, setSelfDialogOpen] = useState(false);
  const [canManagePermissions, setCanManagePermissions] = useState(false);
  const [ownership, setOwnership] = useState<any>(null);
  const [realOwner, setRealOwner] = useState({ name: "", email: "", document: "" });
  const [linkingOwner, setLinkingOwner] = useState(false);
  const [resendingInviteId, setResendingInviteId] = useState<string | null>(null);
  const { toast } = useToast();
  const hr = useHrStructure(company?.id ?? null);

  /** Cadeia (setor › categoria › cargo › função) e bruto do fixo.
   * Dono/sócio/investidor não entra aqui: realizar serviço não o
   * transforma em funcionário fixo nem cria salário de folha. */
  const hrInfo = (employee: Employee, partner: PartnerIdentityLike | null) => {
    const group = hr.groups.find((g) => g.id === employee.org_group_id);
    const position = hr.positions.find((p) => p.id === employee.org_position_id);
    const fn = hr.functions.find((f) => f.id === employee.org_function_id);
    const sector = group ? hr.sectors.find((s) => s.id === group.sector_id) : undefined;
    const chain = [sector?.name, group?.name, position?.name, fn?.name]
      .filter(Boolean)
      .join(" › ");
    const gross =
      shouldShowFixedSalary(employee, partner)
        ? grossSalary({
            categoryBase: group?.base_salary,
            baseSalaryOverride: employee.base_salary_override,
            additionals: additionalsForEmployee(hr.additionals, employee),
          })
        : null;
    return {
      chain,
      gross,
      hasOverride:
        employee.base_salary_override !== null &&
        employee.base_salary_override !== undefined,
    };
  };

  useEffect(() => { fetchData(); }, [slug]);

  const fetchData = async () => {
    try {
      const { data: companyData } = await supabase.from('companies').select('*').eq('slug', slug).single();
      if (!companyData) return;
      setCompany(companyData);
      const { data: claim } = await (supabase as any).from('company_ownership_claims').select('*').eq('company_id', companyData.id).maybeSingle();
      setOwnership(claim ?? null);
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;
      setCurrentUser(user);
      const { data: currentEmployeeData } = await supabase.from('employees').select('*, company:companies(*)').eq('user_id', user.id).eq('company_id', companyData.id).maybeSingle();
      const isOwner = String(companyData.owner_email || '').trim().toLowerCase() === String(user.email || '').trim().toLowerCase();
      const effectiveEmployee = currentEmployeeData || (isOwner ? { id: '', role: 'owner', company: companyData } : null);
      if (!effectiveEmployee) return;
      setCurrentEmployee(effectiveEmployee as CurrentEmployee);

      if (isOwner || ['owner', 'admin'].includes(effectiveEmployee.role)) {
        setCanManagePermissions(true);
      } else {
        const { data: permissionRows } = await supabase.from('employee_permissions').select('permission_id, permissions!inner(code, is_active)').eq('employee_id', currentEmployeeData.id);
        const allowed = (permissionRows || []).some((row: any) => {
          const p = Array.isArray(row.permissions) ? row.permissions[0] : row.permissions;
          return p?.code === 'employees.manage_permissions' && p?.is_active !== false;
        });
        setCanManagePermissions(allowed);
      }

      const [{ data: employeesData }, { data: partnersData }] = await Promise.all([
        supabase.from('employees').select('*').eq('company_id', companyData.id).order('created_at'),
        (supabase as any)
          .from('company_partners')
          .select('id,employee_id,user_id,email,partner_kind,quota_pct,works_in_operation,pro_labore_amount,available_for_service,active')
          .eq('company_id', companyData.id),
      ]);
      setPartners(partnersData || []);
      const { data: inviteStatus } = await supabase.rpc('get_employees_invite_status', { _company_id: companyData.id });
      const statusMap = new Map<string, boolean>((inviteStatus || []).map((s: any) => [s.employee_id, !!s.invite_accepted]));
      setEmployees((employeesData || []).map((emp) => ({ ...emp, invite_accepted: statusMap.has(emp.id) ? statusMap.get(emp.id) : null })));
    } catch (error) {
      console.error('Error fetching data:', error);
      toast({ title: "Erro", description: "Erro ao carregar dados", variant: "destructive" });
    } finally { setLoading(false); }
  };

  const linkRealOwner = async () => {
    if (!company || linkingOwner) return;
    setLinkingOwner(true);
    try {
      const { data, error } = await supabase.functions.invoke("company-ownership", {
        body: { action: "link_real_owner", company_id: company.id, ...realOwner },
      });
      if (error || !data?.success) throw new Error(data?.error || "Não foi possível vincular o proprietário.");
      toast({ title: data.permanent ? "Proprietário permanente vinculado" : "Convite enviado ao proprietário real",
        description: data.permanent ? "Os menus da empresa foram liberados." : "Ele tem 24 horas para confirmar pelo e-mail e criar a senha dele." });
      await fetchData();
    } catch (e: any) {
      toast({ title: "Não foi possível vincular", description: e.message, variant: "destructive" });
    } finally { setLinkingOwner(false); }
  };

  const getRoleBadge = (role: string) => {
    const roleNames = {
      owner: { label: "Proprietário", variant: "default" as const },
      admin: { label: "Administrador", variant: "secondary" as const },
      manager: { label: "Gerente", variant: "outline" as const },
      receptionist: { label: "Recepcionista", variant: "outline" as const },
      employee: { label: "Funcionário", variant: "outline" as const },
    };
    const roleInfo = roleNames[role as keyof typeof roleNames] || { label: role, variant: "outline" as const };
    return <Badge variant={roleInfo.variant}>{roleInfo.label}</Badge>;
  };

  const getInitials = (name: string) => name.split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2);

  const handleEditEmployee = (employee: Employee) => {
    if (employee.id === currentEmployee?.id) {
      setSelfDialogOpen(true);
      return;
    }
    if (!canManagePermissions) {
      toast({ title: "Acesso negado", description: "Você não possui permissão para editar outros colaboradores.", variant: "destructive" });
      return;
    }
    setEditingEmployee(employee);
    setEditDialogOpen(true);
  };

  const handleResendInvitation = async (employee: Employee) => {
    if (!company || !employee.email) return;
    setResendingInviteId(employee.id);
    try {
      const { data, error } = await supabase.functions.invoke("send-employee-invitation", {
        body: { company_id: company.id, employee_id: employee.id },
      });
      if (error) throw error;
      if (!data?.success || !data?.email_sent) {
        throw new Error(data?.error || "O e-mail não foi enviado.");
      }
      toast({ title: "Convite reenviado", description: `Enviamos novamente o acesso para ${employee.email}.` });
    } catch (error) {
      console.error("Erro ao reenviar convite:", error);
      toast({ title: "Falha no envio", description: error instanceof Error ? error.message : "Não foi possível reenviar o convite.", variant: "destructive" });
    } finally {
      setResendingInviteId(null);
    }
  };

  const handleDeleteEmployee = async (employeeId: string) => {
    try {
      const { error: servicesError } = await supabase.from('employee_services').delete().eq('employee_id', employeeId);
      if (servicesError) throw servicesError;
      const { error: employeeError } = await supabase.from('employees').delete().eq('id', employeeId);
      if (employeeError) throw employeeError;
      toast({ title: "Colaborador removido", description: "O colaborador foi removido com sucesso." });
      fetchData();
    } catch (error) {
      console.error('Error deleting employee:', error);
      toast({ title: "Erro", description: "Não foi possível remover o colaborador.", variant: "destructive" });
    }
  };

  if (loading) return <BusinessLayout companySlug={slug || ""} companyName="Carregando..." companyId="" userRole="loading"><div className="flex items-center justify-center h-64"><div className="text-center"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary mx-auto"></div><p className="mt-4 text-muted-foreground">Carregando...</p></div></div></BusinessLayout>;
  if (!company || !currentEmployee) return <BusinessLayout companySlug={slug || ""} companyName="Acesso Negado" companyId="" userRole="unauthorized"><div className="flex items-center justify-center h-64"><div className="text-center"><h2 className="text-2xl font-bold text-destructive">Acesso Negado</h2><p className="text-muted-foreground">Você não tem permissão para acessar esta página.</p></div></div></BusinessLayout>;

  const isSelf = (employee: Employee) => employee.id === currentEmployee.id;
  const canEditOtherEmployees = canManagePermissions;
  const canAddEmployees = ['owner', 'admin'].includes(currentEmployee.role);

  return (
    <BusinessLayout companySlug={company.slug} companyName={company.name} companyId={company.id} userRole={currentEmployee.role} currentUser={currentUser}>
      <div className="p-4 sm:p-6 sm:px-10 w-full">
        <div className="flex flex-col space-y-2 mb-6 sm:flex sm:items-start sm:space-y-2 md:flex-row md:items-center md:space-y-0 justify-between">
          <div><h1 className="text-3xl font-bold text-gradient">{(ownership?.status === 'temporary' || ownership?.status === 'awaiting_real_owner') ? "Cadastrar proprietário" : "Colaboradores"}</h1><p className="text-muted-foreground">{(ownership?.status === 'temporary' || ownership?.status === 'awaiting_real_owner') ? "Cadastre o proprietário real para liberar os menus da empresa" : "Gerencie a equipe da sua empresa"}</p></div>
          {canAddEmployees && ownership?.status !== 'temporary' && ownership?.status !== 'awaiting_real_owner' && <AddEmployeeDialog companyId={company.id} onEmployeeAdded={fetchData} />}
        </div>
        {(ownership?.status === 'temporary' || ownership?.status === 'awaiting_real_owner') && (
          <Card className="mb-6 border-amber-500/60">
            <CardHeader><CardTitle>Você é o proprietário temporário desta empresa</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              <p className="text-sm text-muted-foreground">
                {ownership.status === 'temporary'
                  ? <>Os outros menus ficam bloqueados até você cadastrar o proprietário real aqui em Cadastrar proprietário. Prazo: <strong>{ownership.link_deadline_at ? new Date(ownership.link_deadline_at).toLocaleString("pt-BR") : "24 horas"}</strong>. Se for você mesmo, use o mesmo e-mail da posse inicial e vira permanente na hora.</>
                  : <>Proprietário real vinculado ({ownership.real_owner_email}). Ele tem até <strong>{ownership.activation_deadline_at ? new Date(ownership.activation_deadline_at).toLocaleString("pt-BR") : "24 horas"}</strong> para confirmar pelo e-mail e criar a senha dele. Se não confirmar, o cadastro é encerrado e o valor pago é reembolsado.</>}
              </p>
              {ownership.status === 'temporary' && (
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1"><Label htmlFor="real-owner-name">Nome do proprietário real</Label>
                    <Input id="real-owner-name" value={realOwner.name} onChange={(e) => setRealOwner({ ...realOwner, name: e.target.value })} /></div>
                  <div className="space-y-1"><Label htmlFor="real-owner-email">E-mail do proprietário real</Label>
                    <Input id="real-owner-email" type="email" value={realOwner.email} onChange={(e) => setRealOwner({ ...realOwner, email: e.target.value })} /></div>
                  <div className="space-y-1"><Label htmlFor="real-owner-document">CPF do proprietário real</Label>
                    <Input id="real-owner-document" value={realOwner.document} onChange={(e) => setRealOwner({ ...realOwner, document: e.target.value })} /></div>
                  <p className="text-xs text-muted-foreground sm:col-span-3">Sem opções de permissão nesta etapa: as permissões de proprietário são liberadas automaticamente pelo vínculo do e-mail com o CPF. Depois de vinculado e confirmado, ao cadastrar colaboradores as opções de permissão voltam a aparecer normalmente.</p>
                  <Button onClick={linkRealOwner} disabled={linkingOwner || !realOwner.name.trim() || !realOwner.email.includes("@") || realOwner.document.replace(/\D/g, "").length !== 11}>
                    {linkingOwner ? "Vinculando..." : "Vincular proprietário real"}
                  </Button>
                </div>
              )}
            </CardContent>
          </Card>
        )}
        {ownership?.status !== 'temporary' && ownership?.status !== 'awaiting_real_owner' && (
        <div className="grid gap-6">
          {employees.map((employee) => (
            <Card key={employee.id}>
              <CardHeader><div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-4"><Avatar className="w-12 h-12">{employee.avatar_url && <AvatarImage src={employee.avatar_url} alt={employee.name} />}<AvatarFallback>{getInitials(employee.name)}</AvatarFallback></Avatar><div>
                  <CardTitle className="flex items-center gap-2">{employee.name}{employee.is_active ? <UserCheck className="w-4 h-4 text-green-500" /> : <UserX className="w-4 h-4 text-red-500" />}</CardTitle>
                  <div className="flex items-center gap-2 mt-1 flex-wrap">{formatRegistration(employee.registration_number) && <Badge variant="outline">Matrícula {formatRegistration(employee.registration_number)}</Badge>}{getRoleBadge(employee.role || 'employee')}{(() => { const partner = findPartnerForEmployee(employee, partners); if (!partner) return null; const summary = partnerCompensationSummary(partner); return <>{employee.role !== 'owner' && <Badge variant="secondary">{summary.kindLabel}</Badge>}{(summary.availableForService || employee.performs_client_service) && <Badge variant="outline">realiza serviços</Badge>}</>; })()}{employee.role !== 'owner' && employee.invite_accepted === true && <Badge variant="secondary" className="bg-green-100 text-green-700 hover:bg-green-100">Convite aceito</Badge>}{employee.role !== 'owner' && employee.invite_accepted === false && <Badge variant="secondary" className="bg-yellow-100 text-yellow-800 hover:bg-yellow-100">Convite pendente</Badge>}{employee.admission_status === 'pending_admission' && <Badge variant="secondary" className="bg-amber-100 text-amber-800 hover:bg-amber-100">Em admissão</Badge>}{!employee.is_active && <Badge variant="destructive">Inativo</Badge>}</div>
                </div></div>
                {(isSelf(employee) || canEditOtherEmployees) && employee.role !== 'owner' && <div className="flex gap-1">{!isSelf(employee) && canEditOtherEmployees && employee.invite_accepted === false && <Button variant="outline" size="sm" onClick={() => handleResendInvitation(employee)} disabled={resendingInviteId === employee.id}><Send className="w-4 h-4 mr-1" />{resendingInviteId === employee.id ? "Enviando..." : "Reenviar convite"}</Button>}<Button variant="ghost" size="sm" onClick={() => handleEditEmployee(employee)}><Edit className="w-4 h-4" /></Button>{!isSelf(employee) && canEditOtherEmployees && <AlertDialog><AlertDialogTrigger asChild><Button variant="ghost" size="sm" className="text-destructive hover:text-destructive"><Trash2 className="w-4 h-4" /></Button></AlertDialogTrigger><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Confirmar exclusão</AlertDialogTitle><AlertDialogDescription>Tem certeza que deseja remover o colaborador {employee.name}? Esta ação não pode ser desfeita.</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>Cancelar</AlertDialogCancel><AlertDialogAction onClick={() => handleDeleteEmployee(employee.id)} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">Excluir</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>}</div>}
              </div></CardHeader>
              <CardContent>
                <div className="grid gap-3 md:grid-cols-2"><div className="flex items-center gap-2 text-sm"><Mail className="w-4 h-4 text-primary" /><span>{employee.email}</span></div>{employee.phone && <div className="flex items-center gap-2 text-sm"><Phone className="w-4 h-4 text-primary" /><span>{employee.phone}</span></div>}</div>
                {(() => {
                  const partner = findPartnerForEmployee(employee, partners);
                  const info = hrInfo(employee, partner);
                  const isPartnerPerson = Boolean(partner) || employee.role === 'owner';
                  if (!isPartnerPerson && !info.chain && info.gross === null) return null;
                  const summary = partner ? partnerCompensationSummary(partner) : null;
                  return (
                    <div className="mt-3 space-y-1 border-t pt-3 text-sm">
                      {summary ? (
                        <>
                          <p>
                            Papel na empresa: <span className="font-medium">{summary.kindLabel}</span>
                            {" · "}Cota de lucro:{" "}
                            <span className="font-medium">
                              {summary.quotaPct.toLocaleString("pt-BR", { maximumFractionDigits: 4 })}%
                            </span>
                          </p>
                          <p className="text-muted-foreground">
                            {summary.kind === 'investor'
                              ? "Sem pró-labore e sem atendimento: recebe só a parte do lucro pela cota, fora da folha."
                              : summary.worksInOperation
                                ? summary.proLaboreMonthly > 0
                                  ? <>Pró-labore: <span className="font-medium text-foreground">{formatBRL(summary.proLaboreMonthly)}/mês</span> (valor fixo mensal definido em Sócios, fora da folha; não é porcentagem nem salário).</>
                                  : "Trabalha na operação, mas o pró-labore ainda não foi definido em Sócios (valor fixo mensal em R$, fora da folha)."
                                : "Sem pró-labore: não trabalha na operação; recebe o lucro pela cota, fora da folha."}
                            {(summary.availableForService || employee.performs_client_service) &&
                              " Realiza serviços como profissional agendável, sem virar funcionário fixo."}
                          </p>
                        </>
                      ) : isPartnerPerson ? (
                        <p className="text-muted-foreground">
                          Proprietário fora da folha: defina cota de lucro e pró-labore em{" "}
                          <span className="font-medium text-foreground">Sócios</span>. Realizar serviços
                          não cria salário de funcionário fixo.
                        </p>
                      ) : (
                        info.chain && <p className="text-muted-foreground">{info.chain}</p>
                      )}
                      {info.gross !== null && (
                        <p>
                          Salário bruto:{" "}
                          <span className="font-medium">{formatBRL(info.gross)}</span>
                          {info.hasOverride && (
                            <Badge variant="outline" className="ml-2">
                              base própria
                            </Badge>
                          )}
                          {employee.overtime_hour_value_override !== null &&
                            employee.overtime_hour_value_override !== undefined && (
                              <span className="text-muted-foreground">
                                {" "}
                                · HE {formatBRL(employee.overtime_hour_value_override)}/h
                              </span>
                            )}
                        </p>
                      )}
                    </div>
                  );
                })()}
              </CardContent>
            </Card>
          ))}
        </div>
        )}
        <SelfEditEmployeeDialog employee={currentEmployee as any} open={selfDialogOpen} onOpenChange={setSelfDialogOpen} onEmployeeUpdated={fetchData} />
        <EditEmployeeDialog employee={editingEmployee ? { ...editingEmployee, email: editingEmployee.email || "", role: editingEmployee.role || "employee", employee_type: editingEmployee.employee_type || "fixo", is_active: editingEmployee.is_active ?? true } as any : null} companyId={company.id} open={editDialogOpen} onOpenChange={setEditDialogOpen} onEmployeeUpdated={fetchData} />
      </div>
    </BusinessLayout>
  );
}
