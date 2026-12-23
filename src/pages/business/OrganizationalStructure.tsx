import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Plus, GripVertical, Building2, Users, Pencil, Trash2, ArrowRightLeft, Info } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { COMMISSION_MODE_LABEL, type CommissionMode } from "@/lib/serviceCommission";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { supabase } from "@/lib/supabaseClient";
import { queueJourneyEvents } from "@/lib/esocialJourneyQueue";
import {
  transitionEffectiveDate, transitionNotice, type SectorTransitionMode,
} from "@/lib/sectorTransition";
import { useToast } from "@/hooks/use-toast";
import {
  formatBRL, formatRegistration, moveSalaryResult,
  IRREDUCIBILITY_ADDITIONAL_NAME, type MoveSalaryResult,
} from "@/lib/hrSalary";
import { applyIrreducibilityComplement } from "@/lib/hrIrreducibility";
import { specialFor, type SpecialShift } from "@/lib/specialShift";
import { loadSpecialShifts } from "@/lib/specialShiftDb";

// Estrutura organizacional em árvore: setor > categoria (grupo) >
// cargo > função > funcionários. Funcionário aparece em um lugar só:
// dentro da função dele; sem função, direto sob o cargo; sem cargo,
// sob a categoria como "sem cargo"; sem categoria, no card final.
// Mover funcionário é por botão "Mover" com seletor de destino
// (funciona no celular); arrastar-e-soltar continua como atalho no
// computador. Função é a mesma tabela da Folha/Salários
// (company_group_position_functions): criar aqui reflete lá e
// vice-versa. Valores de salário aparecem só para leitura — quem
// configura é a Folha.
type Sector = { id: string; name: string; description: string | null };
type Group = { id: string; sector_id: string; name: string; description: string | null; base_salary: number | null };
type Employee = {
  id: string; name: string; role: string | null; is_active: boolean | null;
  termination_effective_date: string | null;
  org_group_id: string | null; org_position_id: string | null; org_function_id: string | null;
  avatar_url: string | null; registration_number: number | null;
  base_salary_override?: number | null;
};
type OrgPosition = { id: string; group_id: string; name: string; max_members: number | null };
type OrgFunction = { id: string; position_id: string; name: string };
type AdditionalTotal = { id?: string; scope: string; scope_id: string; name?: string; value: number; active: boolean };
type CommissionRuleRow = { sector_id: string; enabled: boolean; mode: CommissionMode; value: number };
type DeleteTarget = { kind: "sector" | "group" | "position" | "function"; id: string; name: string; blockedReason: string | null; warning: string | null };
type MoveTarget = { kind: "group" | "position"; id: string; name: string; currentParentId: string };

const initials = (name: string) =>
  name.split(" ").map((n) => n[0]).filter(Boolean).join("").toUpperCase().slice(0, 2);

export default function OrganizationalStructure() {
  const { slug } = useParams<{ slug: string }>();
  const { toast } = useToast();
  const [company, setCompany] = useState<any>(null);
  const [currentEmployee, setCurrentEmployee] = useState<any>(null);
  const [sectors, setSectors] = useState<Sector[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [positions, setPositions] = useState<OrgPosition[]>([]);
  const [orgFunctions, setOrgFunctions] = useState<OrgFunction[]>([]);
  const [additionals, setAdditionals] = useState<AdditionalTotal[]>([]);
  const [benefitNames, setBenefitNames] = useState<string[]>([]);
  const [overtimeSectorIds, setOvertimeSectorIds] = useState<string[]>([]);
  const [commissionRules, setCommissionRules] = useState<Record<string, CommissionRuleRow>>({});
  const [commissionDrafts, setCommissionDrafts] = useState<Record<string, { mode: CommissionMode; value: string }>>({});
  const [commissionInfoOpen, setCommissionInfoOpen] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [moveTarget, setMoveTarget] = useState<MoveTarget | null>(null);
  const [moveDestination, setMoveDestination] = useState("");
  const [moving, setMoving] = useState(false);
  const [moveEmployeeTarget, setMoveEmployeeTarget] = useState<Employee | null>(null);
  const [destGroupId, setDestGroupId] = useState("");
  const [destPositionId, setDestPositionId] = useState("");
  const [destFunctionId, setDestFunctionId] = useState("");
  const [movingEmployee, setMovingEmployee] = useState(false);
  // Troca de setor x escala: padrão termina o ciclo vigente; o RH pode
  // escolher mudar já a partir de hoje no diálogo de mover.
  const [scheduleMoveMode, setScheduleMoveMode] = useState<SectorTransitionMode>("cycle_end");
  // Horário especial permanente (2309): na troca de setor, manter ou
  // voltar ao padrão do setor novo — nunca carregar em silêncio.
  const [specialShifts, setSpecialShifts] = useState<SpecialShift[]>([]);
  const [specialMoveChoice, setSpecialMoveChoice] = useState<"keep" | "reset">("reset");
  const [newPositions, setNewPositions] = useState<Record<string, string>>({});
  const [newFunctions, setNewFunctions] = useState<Record<string, string>>({});
  const [newSector, setNewSector] = useState("");
  const [newGroups, setNewGroups] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const isAdmin = ["owner", "admin"].includes(String(currentEmployee?.role || "").toLowerCase());

  async function loadEmployees(companyId: string): Promise<Employee[]> {
    const baseColumns =
      "id,name,role,is_active,termination_effective_date,org_group_id,org_position_id,org_function_id,avatar_url";
    // Matrícula só existe depois da migration 2276; sem ela, a árvore
    // carrega sem o número em vez de quebrar.
    const full = await supabase
      .from("employees")
      .select(`${baseColumns},registration_number,base_salary_override`)
      .eq("company_id", companyId)
      .order("name");
    if (!full.error) return (full.data || []) as Employee[];
    const lite = await supabase
      .from("employees")
      .select(baseColumns)
      .eq("company_id", companyId)
      .order("name");
    if (lite.error) throw lite.error;
    return ((lite.data || []) as Array<Omit<Employee, "registration_number">>).map((e) => ({
      ...e,
      registration_number: null,
    }));
  }

  async function loadGroups(companyId: string): Promise<Group[]> {
    const full = await supabase
      .from("company_groups")
      .select("id,sector_id,name,description,base_salary")
      .eq("company_id", companyId)
      .order("position")
      .order("name");
    if (!full.error) return (full.data || []) as Group[];
    const lite = await supabase
      .from("company_groups")
      .select("id,sector_id,name,description")
      .eq("company_id", companyId)
      .order("position")
      .order("name");
    if (lite.error) throw lite.error;
    return ((lite.data || []) as Array<Omit<Group, "base_salary">>).map((g) => ({
      ...g,
      base_salary: null,
    }));
  }

  // background: recarregamento depois de adicionar/editar/excluir/mover.
  // Não troca a lista pela tela de carregamento (isso desabava a altura
  // da página e jogava a rolagem pro topo); atualiza os dados mantendo
  // a estrutura visível e a posição onde a pessoa está.
  async function load(options?: { background?: boolean }) {
    const background = options?.background === true;
    if (!background) setLoading(true);
    try {
      const { data: companyData, error: companyError } = await supabase.from("companies").select("id,name,slug").eq("slug", slug).single();
      if (companyError) throw companyError;
      setCompany(companyData);
      const { data: auth } = await supabase.auth.getUser();
      if (!auth.user) throw new Error("Sessão não encontrada.");
      const { data: employeeData, error: employeeError } = await supabase.from("employees").select("id,role").eq("company_id", companyData.id).eq("user_id", auth.user.id).maybeSingle();
      if (employeeError) throw employeeError;
      setCurrentEmployee(employeeData);
      const [sectorResult, groupData, employeeData2, positionResult, functionResult, additionalsResult, overtimeResult, commissionResult, benefitResult] = await Promise.all([
        supabase.from("company_sectors").select("id,name,description").eq("company_id", companyData.id).order("position").order("name"),
        loadGroups(companyData.id),
        loadEmployees(companyData.id),
        supabase.from("company_group_positions").select("id,group_id,name,max_members").eq("company_id", companyData.id).order("position").order("name"),
        supabase.from("company_group_position_functions").select("id,position_id,name").eq("company_id", companyData.id).order("position").order("name"),
        supabase.from("hr_salary_additionals").select("id,scope,scope_id,name,value,active").eq("company_id", companyData.id),
        supabase.from("company_overtime_rules").select("sector_id").eq("company_id", companyData.id),
        supabase.from("company_sector_commission_rules").select("sector_id,enabled,mode,value").eq("company_id", companyData.id),
        supabase.from("company_payroll_item_types").select("name,kind,active").eq("company_id", companyData.id),
      ]);
      if (sectorResult.error) throw sectorResult.error;
      if (positionResult.error) throw positionResult.error;
      // Funções e adicionais: se a consulta falhar (migration ainda
      // não aplicada), a árvore continua e o servidor barra o que
      // precisar com o motivo.
      setOrgFunctions(functionResult.error ? [] : functionResult.data || []);
      setAdditionals(
        additionalsResult.error
          ? []
          : (additionalsResult.data || []).map((a: AdditionalTotal) => ({ ...a, value: Number(a.value ?? 0) })),
      );
      // Regra de hora extra por setor: só serve para avisar na
      // confirmação de exclusão do setor que ela é apagada junto.
      setOvertimeSectorIds(overtimeResult.error ? [] : (overtimeResult.data || []).map((r: { sector_id: string }) => r.sector_id));
      const rules: Record<string, CommissionRuleRow> = {};
      if (!commissionResult.error) {
        for (const r of commissionResult.data || []) {
          rules[r.sector_id] = { sector_id: r.sector_id, enabled: !!r.enabled, mode: r.mode, value: Number(r.value ?? 0) };
        }
      }
      setCommissionRules(rules);
      setCommissionDrafts(Object.fromEntries(Object.values(rules).map((r) => [r.sector_id, { mode: r.mode, value: String(r.value).replace(".", ",") }])));
      setBenefitNames(benefitResult.error ? [] : ((benefitResult.data || []) as any[])
        .filter((b) => b.kind === "benefit" && b.active !== false).map((b) => b.name));
      const specials = await loadSpecialShifts(companyData.id);
      setSpecialShifts(specials.shifts);
      setSectors(sectorResult.data || []);
      setGroups(groupData);
      setPositions(positionResult.data || []);
      setEmployees(employeeData2.filter((e) => e.is_active !== false || (e.termination_effective_date && e.termination_effective_date > new Date().toISOString().slice(0, 10))));
    } catch (error: any) {
      toast({ title: "Erro ao carregar estrutura", description: error.message, variant: "destructive" });
    } finally { if (!background) setLoading(false); }
  }

  useEffect(() => { load(); }, [slug]);

  async function saveCommissionRule(sectorId: string, patch: Partial<CommissionRuleRow>) {
    if (!company || busyKey) return;
    const current = commissionRules[sectorId] || { sector_id: sectorId, enabled: false, mode: "fixed" as CommissionMode, value: 0 };
    const next = { ...current, ...patch };
    setBusyKey(`commission-${sectorId}`);
    const { error } = await supabase.from("company_sector_commission_rules").upsert(
      { company_id: company.id, sector_id: sectorId, enabled: next.enabled, mode: next.mode, value: next.value, updated_at: new Date().toISOString() },
      { onConflict: "company_id,sector_id" },
    );
    setBusyKey(null);
    if (error) {
      toast({ title: "Não foi possível salvar a comissão do setor", description: error.message, variant: "destructive" });
      return;
    }
    setCommissionRules((prev) => ({ ...prev, [sectorId]: next }));
    toast({ title: next.enabled ? "Comissão por serviço ligada neste setor" : "Comissão por serviço desligada neste setor" });
  }

  async function createSector() {
    if (!company || !newSector.trim() || busyKey) return;
    setBusyKey("sector");
    const { error } = await supabase.rpc("org_upsert_sector", { _company_id: company.id, _sector_id: null, _name: newSector.trim(), _description: null });
    setBusyKey(null);
    if (error) return toast({ title: "Não foi possível criar o setor", description: error.message, variant: "destructive" });
    setNewSector(""); await load({ background: true });
  }

  async function createGroup(sectorId: string) {
    const name = (newGroups[sectorId] || "").trim();
    if (!company || !name || busyKey) return;
    setBusyKey(`group-${sectorId}`);
    const { error } = await supabase.rpc("org_upsert_group", { _company_id: company.id, _sector_id: sectorId, _group_id: null, _name: name, _description: null });
    setBusyKey(null);
    if (error) return toast({ title: "Não foi possível criar a categoria", description: error.message, variant: "destructive" });
    setNewGroups(prev => ({ ...prev, [sectorId]: "" })); await load({ background: true });
  }

  async function renameSector(sector: Sector) {
    if (busyKey) return;
    const name = window.prompt("Nome do setor", sector.name);
    if (!name?.trim() || !company) return;
    setBusyKey(`rename-sector-${sector.id}`);
    const { error } = await supabase.rpc("org_upsert_sector", { _company_id: company.id, _sector_id: sector.id, _name: name.trim(), _description: sector.description });
    setBusyKey(null);
    if (error) toast({ title: "Erro ao renomear setor", description: error.message, variant: "destructive" });
    else await load({ background: true });
  }

  async function renameGroup(group: Group) {
    if (busyKey) return;
    const name = window.prompt("Nome da categoria", group.name);
    if (!name?.trim() || !company) return;
    setBusyKey(`rename-group-${group.id}`);
    const { error } = await supabase.rpc("org_upsert_group", { _company_id: company.id, _sector_id: group.sector_id, _group_id: group.id, _name: name.trim(), _description: group.description });
    setBusyKey(null);
    if (error) toast({ title: "Erro ao renomear categoria", description: error.message, variant: "destructive" });
    else await load({ background: true });
  }

  async function createPosition(groupId: string) {
    const name = (newPositions[groupId] || "").trim();
    if (!company || !name || busyKey) return;
    setBusyKey(`position-${groupId}`);
    const { error } = await supabase.rpc("org_upsert_group_position", { _company_id: company.id, _group_id: groupId, _position_id: null, _name: name, _max_members: null });
    setBusyKey(null);
    if (error) return toast({ title: "Erro ao criar cargo", description: error.message, variant: "destructive" });
    setNewPositions(prev => ({ ...prev, [groupId]: "" }));
    await load({ background: true });
  }

  async function createFunction(positionId: string) {
    const name = (newFunctions[positionId] || "").trim();
    if (!company || !name || busyKey) return;
    setBusyKey(`function-${positionId}`);
    const { error } = await supabase.from("company_group_position_functions").insert({
      company_id: company.id,
      position_id: positionId,
      name,
    });
    setBusyKey(null);
    if (error) return toast({ title: "Não foi possível criar a função", description: error.message, variant: "destructive" });
    setNewFunctions(prev => ({ ...prev, [positionId]: "" }));
    toast({ title: "Função criada", description: "Ela já aparece em Folha / Salários, onde ficam os adicionais dela." });
    await load({ background: true });
  }

  async function renameFunction(fn: OrgFunction) {
    if (busyKey) return;
    const name = window.prompt("Nome da função", fn.name);
    if (!name?.trim() || !company) return;
    setBusyKey(`rename-function-${fn.id}`);
    const { error } = await supabase
      .from("company_group_position_functions")
      .update({ name: name.trim(), updated_at: new Date().toISOString() })
      .eq("id", fn.id)
      .eq("company_id", company.id);
    setBusyKey(null);
    if (error) toast({ title: "Erro ao renomear função", description: error.message, variant: "destructive" });
    else await load({ background: true });
  }

  function askDeleteSector(sector: Sector) {
    const groupCount = groups.filter(g => g.sector_id === sector.id).length;
    const blockedReason = groupCount > 0
      ? `O setor "${sector.name}" ainda tem ${groupCount} categoria(s) dentro. Mova ou exclua as categorias antes de excluir o setor.`
      : null;
    const warning = !blockedReason && overtimeSectorIds.includes(sector.id)
      ? "A regra de hora extra configurada para este setor também será apagada."
      : null;
    setDeleteTarget({ kind: "sector", id: sector.id, name: sector.name, blockedReason, warning });
  }

  function askDeleteGroup(group: Group) {
    const positionCount = positions.filter(p => p.group_id === group.id).length;
    const employeeCount = employees.filter(e => e.org_group_id === group.id).length;
    const blockedReason = positionCount > 0
      ? `A categoria "${group.name}" ainda tem ${positionCount} cargo(s) dentro. Mova ou exclua os cargos antes de excluir a categoria.`
      : employeeCount > 0
        ? `A categoria "${group.name}" ainda tem ${employeeCount} colaborador(es) vinculado(s). Mova os colaboradores para outra categoria antes de excluir.`
        : null;
    const warning = !blockedReason
      ? "A base salarial e os adicionais nomeados desta categoria são apagados junto."
      : null;
    setDeleteTarget({ kind: "group", id: group.id, name: group.name, blockedReason, warning });
  }

  function askDeletePosition(position: OrgPosition) {
    const functionCount = orgFunctions.filter(f => f.position_id === position.id).length;
    const employeeCount = employees.filter(e => e.org_position_id === position.id).length;
    const blockedReason = functionCount > 0
      ? `O cargo "${position.name}" ainda tem ${functionCount} função(ões) cadastrada(s). Exclua as funções antes de excluir o cargo.`
      : employeeCount > 0
        ? `O cargo "${position.name}" ainda tem ${employeeCount} colaborador(es) vinculado(s). Mova os colaboradores para outro cargo antes de excluir.`
        : null;
    const warning = !blockedReason
      ? "Os adicionais nomeados deste cargo são apagados junto."
      : null;
    setDeleteTarget({ kind: "position", id: position.id, name: position.name, blockedReason, warning });
  }

  function askDeleteFunction(fn: OrgFunction) {
    const employeeCount = employees.filter(e => e.org_function_id === fn.id).length;
    const blockedReason = employeeCount > 0
      ? `A função "${fn.name}" ainda tem ${employeeCount} colaborador(es) vinculado(s). Toque em Mover no colaborador para colocá-lo em outra função ou deixar sem função, e depois exclua.`
      : null;
    const warning = !blockedReason
      ? "Os adicionais nomeados desta função são apagados junto."
      : null;
    setDeleteTarget({ kind: "function", id: fn.id, name: fn.name, blockedReason, warning });
  }

  const DELETE_LABEL: Record<DeleteTarget["kind"], string> = {
    sector: "setor",
    group: "categoria",
    position: "cargo",
    function: "função",
  };

  async function confirmDelete() {
    if (!company || !deleteTarget || deleteTarget.blockedReason || deleting) return;
    setDeleting(true);
    try {
      const { error } = deleteTarget.kind === "sector"
        ? await supabase.rpc("org_delete_sector", { _company_id: company.id, _sector_id: deleteTarget.id })
        : deleteTarget.kind === "group"
          ? await supabase.rpc("org_delete_group", { _company_id: company.id, _group_id: deleteTarget.id })
          : deleteTarget.kind === "position"
            ? await supabase.rpc("org_delete_group_position", { _company_id: company.id, _position_id: deleteTarget.id })
            : await supabase.rpc("org_delete_group_position_function", { _company_id: company.id, _function_id: deleteTarget.id });
      if (error) {
        toast({
          title: `Não foi possível excluir ${deleteTarget.kind === "group" ? "a" : "o"} ${DELETE_LABEL[deleteTarget.kind]}`,
          description: error.message,
          variant: "destructive",
        });
        return;
      }
      toast({ title: `${DELETE_LABEL[deleteTarget.kind] === "categoria" ? "Categoria" : DELETE_LABEL[deleteTarget.kind] === "função" ? "Função" : deleteTarget.kind === "sector" ? "Setor" : "Cargo"} "${deleteTarget.name}" excluído(a)` });
      setDeleteTarget(null);
      await load({ background: true });
    } finally {
      setDeleting(false);
    }
  }

  function askMoveGroup(group: Group) {
    setMoveDestination("");
    setMoveTarget({ kind: "group", id: group.id, name: group.name, currentParentId: group.sector_id });
  }

  function askMovePosition(position: OrgPosition) {
    setMoveDestination("");
    setMoveTarget({ kind: "position", id: position.id, name: position.name, currentParentId: position.group_id });
  }

  async function confirmMove() {
    if (!company || !moveTarget || !moveDestination || moving) return;
    setMoving(true);
    try {
      const { error } = moveTarget.kind === "group"
        ? await supabase.rpc("org_move_group", { _company_id: company.id, _group_id: moveTarget.id, _target_sector_id: moveDestination })
        : await supabase.rpc("org_move_group_position", { _company_id: company.id, _position_id: moveTarget.id, _target_group_id: moveDestination });
      if (error) {
        toast({
          title: moveTarget.kind === "group" ? "Não foi possível mover a categoria" : "Não foi possível mover o cargo",
          description: error.message,
          variant: "destructive",
        });
        return;
      }
      toast({ title: moveTarget.kind === "group" ? `Categoria "${moveTarget.name}" movida` : `Cargo "${moveTarget.name}" movido` });
      setMoveTarget(null);
      await load({ background: true });
    } finally {
      setMoving(false);
    }
  }

  // Irredutibilidade: bruto atual x bruto do novo encaixe (sem o
  // complemento). Null quando falta base dos dois lados (sem salário
  // configurado não há o que manter).
  function moveSalaryPreview(
    employee: Employee,
    destGroupId: string | null,
    destPositionId: string | null,
    destFunctionId: string | null,
  ): (MoveSalaryResult & { newBase: number | null }) | null {
    const grossFor = (
      groupId: string | null, positionId: string | null, functionId: string | null,
      includeComplement: boolean,
    ): { gross: number | null; base: number | null } => {
      const group = groups.find(g => g.id === groupId);
      const base = employee.base_salary_override != null
        ? Number(employee.base_salary_override)
        : group?.base_salary != null ? Number(group.base_salary) : null;
      if (base === null) return { gross: null, base: null };
      const extras = additionals
        .filter(a => a.active)
        .filter(a => includeComplement || a.name !== IRREDUCIBILITY_ADDITIONAL_NAME)
        .filter(a =>
          (a.scope === "group" && a.scope_id === groupId)
          || (a.scope === "position" && a.scope_id === positionId)
          || (a.scope === "function" && a.scope_id === functionId)
          || (a.scope === "employee" && a.scope_id === employee.id))
        .reduce((sum, a) => sum + Number(a.value ?? 0), 0);
      return { gross: Math.round((base + extras) * 100) / 100, base };
    };
    const current = grossFor(employee.org_group_id, employee.org_position_id, employee.org_function_id, true);
    const next = grossFor(destGroupId, destPositionId, destFunctionId, false);
    if (current.gross === null || next.gross === null) return null;
    return { ...moveSalaryResult(current.gross, next.gross), newBase: next.base };
  }

  const sectorOfGroup = (groupId: string | null) =>
    groupId ? groups.find(g => g.id === groupId)?.sector_id ?? null : null;

  async function moveEmployee(
    employeeId: string,
    groupId: string | null,
    positionId: string | null,
    functionId: string | null,
    mode: SectorTransitionMode = "cycle_end",
    specialChoice: "keep" | "reset" = "reset",
  ): Promise<boolean> {
    if (!company) return false;
    const employee = employees.find(e => e.id === employeeId);
    const fromSectorId = sectorOfGroup(employee?.org_group_id ?? null);
    const toSectorId = sectorOfGroup(groupId);
    const salaryMove = employee
      ? moveSalaryPreview(employee, groupId, positionId, functionId)
      : null;
    const { error } = await supabase.rpc("org_move_employee", {
      _company_id: company.id, _employee_id: employeeId,
      _target_group_id: groupId, _target_position_id: positionId,
      _target_function_id: functionId,
      _reason: salaryMove
        ? `Movimentação pela estrutura organizacional. Salário bruto ${formatBRL(salaryMove.currentGross)} -> ${formatBRL(salaryMove.finalGross)}`
          + (salaryMove.complement > 0
            ? ` (novo encaixe ${formatBRL(salaryMove.newGrossWithoutComplement)} + complemento por irredutibilidade ${formatBRL(salaryMove.complement)})`
            : " (sem complemento; complemento anterior absorvido se havia)")
          + (benefitNames.length ? `. Benefícios mantidos: ${benefitNames.join(", ")}` : "")
        : "Movimentação pela estrutura organizacional",
    });
    if (error) {
      toast({ title: "Movimentação não permitida", description: error.message, variant: "destructive" });
      return false;
    }
    // Irredutibilidade: grava/recalcula o complemento pessoal para o
    // bruto não cair. Ele é adicional individual nomeado, então entra
    // no holerite como verba própria e na reserva da carteira pela
    // mesma fórmula do bruto. Benefícios da empresa não são tocados.
    if (employee && salaryMove) {
      const { error: complementError } = await applyIrreducibilityComplement(
        company.id, employeeId, salaryMove);
      if (complementError) {
        toast({
          title: "Movido, mas o complemento salarial não foi gravado",
          description: `Sem ele o bruto cairia para ${formatBRL(salaryMove.newGrossWithoutComplement)}. Lance o adicional "${IRREDUCIBILITY_ADDITIONAL_NAME}" de ${formatBRL(salaryMove.complement)} em Folha / Salários.`,
          variant: "destructive",
        });
      } else if (salaryMove.complement > 0) {
        toast({
          title: "Salário mantido",
          description: `Novo encaixe ${formatBRL(salaryMove.newGrossWithoutComplement)} + complemento por irredutibilidade ${formatBRL(salaryMove.complement)} = mantém ${formatBRL(salaryMove.finalGross)}.`,
        });
      } else if (salaryMove.finalGross !== salaryMove.currentGross) {
        toast({
          title: "Salário atualizado",
          description: `Bruto ${formatBRL(salaryMove.currentGross)} -> ${formatBRL(salaryMove.finalGross)}; complemento anterior absorvido.`,
        });
      }
    }
    // Mudou de setor: registra a vigência na escala. Padrão termina o
    // ciclo vigente (folga de domingo já programada não quebra); "já a
    // partir de hoje" encerra a escala antiga dele de hoje em diante,
    // sem apagar dias passados nem batidas.
    if (employee && fromSectorId !== toSectorId && toSectorId) {
      const today = new Date().toISOString().slice(0, 10);
      let cycleEnd: string | null = null;
      const { data: futureEntries } = await supabase
        .from("schedule_entries").select("schedule_id,entry_date")
        .eq("employee_id", employeeId).gte("entry_date", today);
      const scheduleIds = [...new Set(((futureEntries ?? []) as any[]).map(r => r.schedule_id))];
      if (scheduleIds.length) {
        const { data: activeSchedules } = await supabase
          .from("schedules").select("id,period_end,status,sector_id")
          .in("id", scheduleIds)
          .in("status", ["approved", "partially_approved"]);
        for (const sch of (activeSchedules ?? []) as any[]) {
          const end = String(sch.period_end).slice(0, 10);
          if (!cycleEnd || end > cycleEnd) cycleEnd = end;
        }
        if (mode === "immediate") {
          const oldScheduleIds = ((activeSchedules ?? []) as any[])
            .filter(sch => !sch.sector_id || sch.sector_id === fromSectorId)
            .map(sch => sch.id);
          // Também rascunhos do setor antigo: não geram dia duplicado.
          const { data: draftSchedules } = await supabase
            .from("schedules").select("id,sector_id")
            .in("id", scheduleIds).eq("status", "draft");
          for (const sch of (draftSchedules ?? []) as any[]) {
            if (!sch.sector_id || sch.sector_id === fromSectorId) oldScheduleIds.push(sch.id);
          }
          if (oldScheduleIds.length) {
            await supabase.from("schedule_entries").delete()
              .eq("employee_id", employeeId)
              .in("schedule_id", [...new Set(oldScheduleIds)])
              .gte("entry_date", today);
          }
          await supabase.from("schedule_employee_assignments")
            .update({ valid_to: new Date(Date.now() - 86400000).toISOString().slice(0, 10) })
            .eq("company_id", company.id).eq("employee_id", employeeId)
            .eq("sector_id", fromSectorId).is("valid_to", null);
        }
      }
      const effectiveDate = transitionEffectiveDate(mode, today, cycleEnd);
      const { error: transitionError } = await supabase
        .from("schedule_sector_transitions").insert({
          company_id: company.id,
          employee_id: employeeId,
          from_sector_id: fromSectorId,
          to_sector_id: toSectorId,
          effective_date: effectiveDate,
          mode,
        });
      const toSectorName = sectors.find(sec => sec.id === toSectorId)?.name ?? "novo setor";
      if (transitionError) {
        toast({
          title: "Funcionário movido, mas a vigência da escala não foi registrada",
          description: "A tabela de troca de setor ainda não está no banco (migration 2306). Gere a escala do novo setor só a partir do próximo ciclo para não duplicar dias.",
          variant: "destructive",
        });
      } else {
        toast({
          title: "Escala do novo setor",
          description: transitionNotice(employee.name, toSectorName, effectiveDate, today),
        });
      }
    }
    // Horário especial é do vínculo com o setor: manter grava o mesmo
    // horário no setor novo; voltar ao padrão apaga o do setor antigo.
    // Sem escolha explícita (arrastar), o padrão é voltar ao setor novo.
    if (employee && fromSectorId !== toSectorId && fromSectorId) {
      const special = specialFor(specialShifts, employeeId, fromSectorId);
      if (special) {
        if (specialChoice === "keep" && toSectorId) {
          const { error: keepError } = await supabase.from("employee_special_shifts").upsert({
            company_id: company.id, employee_id: employeeId,
            sector_id: toSectorId, shift_start: special.start, shift_end: special.end,
          }, { onConflict: "company_id,employee_id,sector_id" });
          if (!keepError) {
            await supabase.from("employee_special_shifts").delete()
              .eq("company_id", company.id).eq("employee_id", employeeId)
              .eq("sector_id", fromSectorId);
            toast({ title: "Horário especial mantido", description: `${employee.name} continua ${special.start}–${special.end} no novo setor.` });
          }
        } else {
          await supabase.from("employee_special_shifts").delete()
            .eq("company_id", company.id).eq("employee_id", employeeId)
            .eq("sector_id", fromSectorId);
          toast({ title: "Horário especial encerrado", description: `${employee.name} volta ao horário padrão do novo setor nas próximas gerações.` });
        }
      }
    }
    // Mudou de setor/escala: S-2206 na fila se código/horas mudarem.
    const queued = await queueJourneyEvents({
      companyId: company.id, userId: null,
      changeDate: new Date().toISOString().slice(0, 10),
      description: "Mudança de setor/categoria do funcionário",
      employeeIds: [employeeId],
    }).catch(() => null);
    if (queued?.queued) {
      toast({
        title: "Jornada atualizada no eSocial",
        description: "S-2206 gerado na fila de eventos para conferir e transmitir.",
      });
    }
    return true;
  }

  function askMoveEmployee(employee: Employee) {
    setDestGroupId(employee.org_group_id || "");
    setDestPositionId(employee.org_position_id || "");
    setDestFunctionId(employee.org_function_id || "");
    setScheduleMoveMode("cycle_end");
    setSpecialMoveChoice("reset");
    setMoveEmployeeTarget(employee);
  }

  async function confirmMoveEmployee() {
    if (!moveEmployeeTarget || movingEmployee) return;
    setMovingEmployee(true);
    const ok = await moveEmployee(
      moveEmployeeTarget.id,
      destGroupId || null,
      destGroupId ? destPositionId || null : null,
      destGroupId && destPositionId ? destFunctionId || null : null,
      scheduleMoveMode,
      specialMoveChoice,
    );
    setMovingEmployee(false);
    if (!ok) return;
    toast({ title: `${moveEmployeeTarget.name} movimentado(a)`, description: "A mudança ficou registrada no histórico do colaborador." });
    setMoveEmployeeTarget(null);
    await load({ background: true });
  }

  async function dropEmployee(
    e: React.DragEvent,
    groupId: string | null,
    positionId: string | null,
    functionId: string | null,
  ) {
    e.preventDefault();
    e.stopPropagation();
    if (!isAdmin || busyKey) return;
    const id = e.dataTransfer.getData("text/employee-id");
    if (!id) return;
    const employee = employees.find(emp => emp.id === id);
    if (!employee) return;
    if (
      employee.org_group_id === groupId &&
      employee.org_position_id === positionId &&
      employee.org_function_id === functionId
    ) return;
    const fromSectorId = sectorOfGroup(employee.org_group_id);
    const toSectorId = sectorOfGroup(groupId);
    if (fromSectorId && fromSectorId !== toSectorId
      && specialFor(specialShifts, id, fromSectorId)) {
      // Tem horário especial: pergunta manter ou voltar ao padrão.
      setDestGroupId(groupId || "");
      setDestPositionId(positionId || "");
      setDestFunctionId(functionId || "");
      setScheduleMoveMode("cycle_end");
      setSpecialMoveChoice("reset");
      setMoveEmployeeTarget(employee);
      return;
    }
    setBusyKey(`move-employee-${id}`);
    const ok = await moveEmployee(id, groupId, positionId, functionId);
    setBusyKey(null);
    if (ok) {
      toast({ title: "Colaborador movimentado" });
      await load({ background: true });
    }
  }

  const additionalsTotal = (scope: string, scopeId: string) =>
    additionals
      .filter(a => a.scope === scope && a.scope_id === scopeId && a.active)
      .reduce((sum, a) => sum + a.value, 0);

  const chainLabel = (groupId: string | null, positionId: string | null, functionId: string | null) => {
    const group = groups.find(g => g.id === groupId);
    const position = positions.find(p => p.id === positionId);
    const fn = orgFunctions.find(f => f.id === functionId);
    if (!group) return "sem categoria";
    return [group.name, position?.name || "sem cargo", fn?.name].filter(Boolean).join(" › ");
  };

  const employeeChip = (employee: Employee) => {
    const registration = formatRegistration(employee.registration_number);
    return (
      <div
        key={employee.id}
        draggable={isAdmin}
        onDragStart={e => e.dataTransfer.setData("text/employee-id", employee.id)}
        className="rounded-lg bg-background border p-2 flex items-center gap-2"
      >
        {isAdmin && <GripVertical className="w-4 h-4 text-muted-foreground shrink-0 hidden sm:block" />}
        <Avatar className="w-9 h-9 shrink-0">
          {employee.avatar_url && <AvatarImage src={employee.avatar_url} alt={employee.name} />}
          <AvatarFallback>{initials(employee.name)}</AvatarFallback>
        </Avatar>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium truncate">{employee.name}</p>
          <p className="text-xs text-muted-foreground">
            {registration ? `Matrícula ${registration}` : employee.role || "Colaborador"}
          </p>
        </div>
        {isAdmin && (
          <Button
            size="sm"
            variant="outline"
            className="shrink-0 min-h-[40px]"
            disabled={busyKey !== null || movingEmployee}
            onClick={() => askMoveEmployee(employee)}
            aria-label={`Mover ${employee.name} para outra categoria, cargo ou função`}
          >
            <ArrowRightLeft className="w-4 h-4 mr-1" />
            Mover
          </Button>
        )}
      </div>
    );
  };

  const unassigned = employees.filter(e => !e.org_group_id);
  const destPositions = positions.filter(p => p.group_id === destGroupId);
  const destFunctions = orgFunctions.filter(f => f.position_id === destPositionId);
  const moveEmployeeUnchanged =
    moveEmployeeTarget !== null &&
    (moveEmployeeTarget.org_group_id || "") === destGroupId &&
    (destGroupId ? moveEmployeeTarget.org_position_id || "" : "") === (destGroupId ? destPositionId : "") &&
    (destGroupId && destPositionId ? moveEmployeeTarget.org_function_id || "" : "") ===
      (destGroupId && destPositionId ? destFunctionId : "");

  if (loading || !company) return <BusinessLayout companySlug={slug || ""} companyName={company?.name || "Carregando..."} companyId={company?.id} userRole={currentEmployee?.role || "loading"}><div className="p-8 text-muted-foreground">Carregando estrutura organizacional...</div></BusinessLayout>;

  return (
    <BusinessLayout companySlug={company.slug} companyName={company.name} companyId={company.id} userRole={currentEmployee?.role || "employee"}>
      <div className="p-4 sm:p-8 space-y-6">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold">Estrutura organizacional</h1>
            <p className="text-muted-foreground mt-1">
              Setor › categoria › cargo › função › funcionários. Toque em <strong>Mover</strong> no
              funcionário para trocar categoria, cargo ou função. Salários (base da categoria e
              adicionais) são configurados em Folha / Salários; aqui aparecem só para leitura.
            </p>
          </div>
          {isAdmin && (
            <div className="flex flex-col sm:flex-row gap-2 w-full md:w-auto min-w-0">
              <Input value={newSector} onChange={e => setNewSector(e.target.value)} placeholder="Nome do novo setor" onKeyDown={e => e.key === "Enter" && createSector()} />
              <Button onClick={createSector} disabled={busyKey !== null || !newSector.trim()} className="shrink-0 min-h-[40px]">
                <Plus className="w-4 h-4 mr-2" />{busyKey === "sector" ? "Criando..." : "Criar setor"}
              </Button>
            </div>
          )}
        </div>
        <div className="flex flex-col lg:flex-row gap-4 lg:overflow-x-auto pb-4 items-start">
          {sectors.map(sector => (
            <Card key={sector.id} className="w-full min-w-0 lg:w-[380px] lg:min-w-[380px] border-primary/20">
              <CardHeader className="pb-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-xs text-muted-foreground">Setor</p>
                    <CardTitle className="text-base flex items-center gap-2 min-w-0">
                      <Building2 className="w-4 h-4 text-primary shrink-0" />
                      <span className="truncate">{sector.name}</span>
                    </CardTitle>
                  </div>
                  {isAdmin && (
                    <div className="flex items-center shrink-0">
                      <Button size="icon" variant="ghost" disabled={busyKey !== null} onClick={() => renameSector(sector)} aria-label="Renomear setor"><Pencil className="w-4 h-4" /></Button>
                      <Button size="icon" variant="ghost" disabled={busyKey !== null} onClick={() => askDeleteSector(sector)} aria-label={`Excluir setor ${sector.name}`}><Trash2 className="w-4 h-4 text-destructive" /></Button>
                    </div>
                  )}
                </div>
                <Badge variant="secondary" className="w-fit">{groups.filter(g => g.sector_id === sector.id).length} categoria(s)</Badge>
              </CardHeader>
              <CardContent className="space-y-3">
                {(() => {
                  const rule = commissionRules[sector.id] || { sector_id: sector.id, enabled: false, mode: "fixed" as CommissionMode, value: 0 };
                  const draft = commissionDrafts[sector.id] || { mode: rule.mode, value: String(rule.value || "").replace(".", ",") };
                  const busy = busyKey === `commission-${sector.id}`;
                  return (
                    <div className="rounded-xl border bg-muted/20 p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-medium flex items-center gap-1">
                          Receber extra por serviço prestado
                          <Popover open={commissionInfoOpen === sector.id} onOpenChange={(open) => setCommissionInfoOpen(open ? sector.id : null)}>
                            <PopoverTrigger asChild>
                              <button type="button" aria-label="Como funciona a comissão por serviço" className="min-h-[32px] min-w-[32px] inline-flex items-center justify-center"
                                onMouseEnter={() => setCommissionInfoOpen(sector.id)} onMouseLeave={() => setCommissionInfoOpen(null)}>
                                <Info className="w-4 h-4 text-muted-foreground" />
                              </button>
                            </PopoverTrigger>
                            <PopoverContent align="start" className="w-[min(92vw,360px)] max-h-[70dvh] overflow-y-auto text-sm space-y-2"
                              onMouseEnter={() => setCommissionInfoOpen(sector.id)} onMouseLeave={() => setCommissionInfoOpen(null)}>
                              <p><strong>Comissão por serviço (só funcionário fixo).</strong> Cada serviço concluído e confirmado pelo cliente (código, link ou área do cliente), pelo gestor ou automaticamente depois do prazo gera o extra e entra no holerite. Sem confirmação, não gera; contestado vai para o gestor decidir. Autônomo continua recebendo a parte dele na própria carteira, fora daqui.</p>
                              <p><strong>Valor fixo:</strong> ex. R$ 2,00 por cliente. Barbeiro fixo com 20 clientes/dia ganha R$ 40/dia, cerca de R$ 600 no mês, equilibrando com quem não atende o público e ganha banco de horas ficando até 2h a mais.</p>
                              <p><strong>% sobre o serviço:</strong> ex. 10% de um corte de R$ 50 = R$ 5,00 por cliente.</p>
                              <p><strong>% sobre a base da categoria:</strong> ex. 0,1% de uma base de R$ 1.800 = R$ 1,80 por cliente.</p>
                              <p>Setor sem comissão segue com banco de horas ou hora extra conforme a regra já configurada. A comissão entra na base de INSS/IRRF/FGTS e a média compõe férias e 13º.</p>
                            </PopoverContent>
                          </Popover>
                        </span>
                        <Switch checked={rule.enabled} disabled={!isAdmin || busy}
                          onCheckedChange={(v) => void saveCommissionRule(sector.id, { enabled: v })}
                          aria-label={`Ligar comissão por serviço no setor ${sector.name}`} />
                      </div>
                      {rule.enabled && (
                        <div className="flex flex-wrap gap-2 items-center">
                          <select aria-label="Modo de cálculo da comissão" value={draft.mode} disabled={!isAdmin || busy}
                            className="min-h-[44px] rounded-md border bg-background px-2 text-sm flex-1 min-w-[180px]"
                            onChange={(e) => setCommissionDrafts((prev) => ({ ...prev, [sector.id]: { ...draft, mode: e.target.value as CommissionMode } }))}>
                            {(Object.keys(COMMISSION_MODE_LABEL) as CommissionMode[]).map((m) => (
                              <option key={m} value={m}>{COMMISSION_MODE_LABEL[m]}</option>
                            ))}
                          </select>
                          <Input aria-label="Valor da comissão" inputMode="decimal" className="w-28 min-h-[44px]"
                            placeholder={draft.mode === "fixed" ? "R$ 2,00" : "%"}
                            value={draft.value} disabled={!isAdmin || busy}
                            onChange={(e) => setCommissionDrafts((prev) => ({ ...prev, [sector.id]: { ...draft, value: e.target.value } }))} />
                          <Button size="sm" className="min-h-[44px]" disabled={!isAdmin || busy}
                            onClick={() => void saveCommissionRule(sector.id, { mode: draft.mode, value: Number(draft.value.replace(",", ".")) || 0 })}>
                            {busy ? "Salvando..." : "Salvar"}
                          </Button>
                        </div>
                      )}
                      <p className="text-xs text-muted-foreground">
                        {rule.enabled
                          ? `Valendo: ${COMMISSION_MODE_LABEL[rule.mode]}${rule.mode === "fixed" ? ` de ${formatBRL(rule.value)}` : ` de ${rule.value}%`} por serviço concluído de fixo deste setor.`
                          : "Desligado: este setor segue com banco de horas ou hora extra, sem comissão."}
                      </p>
                    </div>
                  );
                })()}
                {groups.filter(g => g.sector_id === sector.id).map(group => {
                  const groupPositions = positions.filter(p => p.group_id === group.id);
                  const withoutPosition = employees.filter(e => e.org_group_id === group.id && !e.org_position_id);
                  const groupAdditionals = additionalsTotal("group", group.id);
                  return (
                    <div
                      key={group.id}
                      className="rounded-xl border bg-muted/30 p-3 space-y-3"
                      onDragOver={e => e.preventDefault()}
                      onDrop={e => void dropEmployee(e, group.id, null, null)}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <h3 className="font-semibold text-sm">{group.name}</h3>
                          <p className="text-xs text-muted-foreground">
                            Categoria
                            {group.base_salary !== null && ` · base ${formatBRL(group.base_salary)}`}
                            {groupAdditionals > 0 && ` · adicionais ${formatBRL(groupAdditionals)}`}
                          </p>
                        </div>
                        {isAdmin && (
                          <div className="flex items-center shrink-0">
                            <Button size="icon" variant="ghost" disabled={busyKey !== null} onClick={() => renameGroup(group)} aria-label="Renomear categoria"><Pencil className="w-4 h-4" /></Button>
                            {sectors.length > 1 && <Button size="icon" variant="ghost" disabled={busyKey !== null} onClick={() => askMoveGroup(group)} aria-label={`Mover categoria ${group.name} para outro setor`} title="Mover para outro setor"><ArrowRightLeft className="w-4 h-4" /></Button>}
                            <Button size="icon" variant="ghost" disabled={busyKey !== null} onClick={() => askDeleteGroup(group)} aria-label={`Excluir categoria ${group.name}`}><Trash2 className="w-4 h-4 text-destructive" /></Button>
                          </div>
                        )}
                      </div>

                      {groupPositions.map(position => {
                        const positionFunctions = orgFunctions.filter(f => f.position_id === position.id);
                        const withoutFunction = employees.filter(e => e.org_position_id === position.id && !e.org_function_id);
                        const positionAdditionals = additionalsTotal("position", position.id);
                        return (
                          <div
                            key={position.id}
                            className="rounded-lg border bg-background/60 p-2 space-y-2 ml-2 sm:ml-4"
                            onDragOver={e => e.preventDefault()}
                            onDrop={e => void dropEmployee(e, group.id, position.id, null)}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <p className="text-sm font-medium">{position.name}</p>
                                <p className="text-xs text-muted-foreground">
                                  Cargo{positionAdditionals > 0 && ` · adicionais ${formatBRL(positionAdditionals)}`}
                                </p>
                              </div>
                              {isAdmin && (
                                <div className="flex items-center shrink-0">
                                  {groups.length > 1 && <Button size="icon" variant="ghost" disabled={busyKey !== null} onClick={() => askMovePosition(position)} aria-label={`Mover cargo ${position.name} para outra categoria`} title="Mover para outra categoria"><ArrowRightLeft className="w-4 h-4" /></Button>}
                                  <Button size="icon" variant="ghost" disabled={busyKey !== null} onClick={() => askDeletePosition(position)} aria-label={`Excluir cargo ${position.name}`}><Trash2 className="w-4 h-4 text-destructive" /></Button>
                                </div>
                              )}
                            </div>

                            {positionFunctions.map(fn => {
                              const functionEmployees = employees.filter(e => e.org_function_id === fn.id);
                              const functionAdditionals = additionalsTotal("function", fn.id);
                              return (
                                <div
                                  key={fn.id}
                                  className="rounded-md border bg-background p-2 space-y-2 ml-2 sm:ml-4"
                                  onDragOver={e => e.preventDefault()}
                                  onDrop={e => void dropEmployee(e, group.id, position.id, fn.id)}
                                >
                                  <div className="flex items-start justify-between gap-2">
                                    <div className="min-w-0">
                                      <p className="text-sm font-medium">{fn.name}</p>
                                      <p className="text-xs text-muted-foreground">
                                        Função{functionAdditionals > 0 && ` · adicionais ${formatBRL(functionAdditionals)}`}
                                      </p>
                                    </div>
                                    {isAdmin && (
                                      <div className="flex items-center shrink-0">
                                        <Button size="icon" variant="ghost" disabled={busyKey !== null} onClick={() => renameFunction(fn)} aria-label={`Renomear função ${fn.name}`}><Pencil className="w-4 h-4" /></Button>
                                        <Button size="icon" variant="ghost" disabled={busyKey !== null} onClick={() => askDeleteFunction(fn)} aria-label={`Excluir função ${fn.name}`}><Trash2 className="w-4 h-4 text-destructive" /></Button>
                                      </div>
                                    )}
                                  </div>
                                  <div className="space-y-2">
                                    {functionEmployees.map(employeeChip)}
                                    {functionEmployees.length === 0 && (
                                      <p className="text-xs text-muted-foreground">Nenhum funcionário nesta função.</p>
                                    )}
                                  </div>
                                </div>
                              );
                            })}

                            {withoutFunction.length > 0 && (
                              <div className="space-y-2 ml-2 sm:ml-4">
                                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Sem função</p>
                                {withoutFunction.map(employeeChip)}
                              </div>
                            )}
                            {positionFunctions.length === 0 && withoutFunction.length === 0 && (
                              <p className="text-xs text-muted-foreground ml-2 sm:ml-4">Nenhuma função nem funcionário neste cargo.</p>
                            )}

                            {isAdmin && (
                              <div className="flex flex-wrap gap-2 ml-2 sm:ml-4 min-w-0">
                                <Input
                                  value={newFunctions[position.id] || ""}
                                  onChange={e => setNewFunctions(prev => ({ ...prev, [position.id]: e.target.value }))}
                                  placeholder="Nova função (ex.: Líder)"
                                  onKeyDown={e => e.key === "Enter" && createFunction(position.id)}
                                />
                                <Button
                                  size="icon"
                                  variant="outline"
                                  className="shrink-0"
                                  disabled={busyKey !== null || !((newFunctions[position.id] || "").trim())}
                                  onClick={() => createFunction(position.id)}
                                  aria-label={`Criar função no cargo ${position.name}`}
                                >
                                  <Plus className="w-4 h-4" />
                                </Button>
                              </div>
                            )}
                            {busyKey === `function-${position.id}` && (
                              <p className="text-xs text-muted-foreground ml-2 sm:ml-4">Criando função...</p>
                            )}
                          </div>
                        );
                      })}

                      {withoutPosition.length > 0 && (
                        <div className="space-y-2 ml-2 sm:ml-4">
                          <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Sem cargo</p>
                          {withoutPosition.map(employeeChip)}
                        </div>
                      )}
                      {groupPositions.length === 0 && withoutPosition.length === 0 && (
                        <p className="text-xs text-muted-foreground">Nenhum cargo nem funcionário nesta categoria.</p>
                      )}

                      {isAdmin && (
                        <div className="flex gap-2">
                          <Input value={newPositions[group.id] || ""} onChange={e => setNewPositions(prev => ({ ...prev, [group.id]: e.target.value }))} placeholder="Novo cargo (ex.: Líder)" onKeyDown={e => e.key === "Enter" && createPosition(group.id)} />
                          <Button size="icon" variant="outline" className="shrink-0" onClick={() => createPosition(group.id)} disabled={busyKey !== null || !((newPositions[group.id] || "").trim())} aria-label={`Criar cargo na categoria ${group.name}`}><Plus className="w-4 h-4" /></Button>
                        </div>
                      )}
                      {busyKey === `position-${group.id}` && (
                        <p className="text-xs text-muted-foreground">Criando cargo...</p>
                      )}
                    </div>
                  );
                })}
                {isAdmin && (
                  <div className="flex gap-2">
                    <Input value={newGroups[sector.id] || ""} onChange={e => setNewGroups(prev => ({ ...prev, [sector.id]: e.target.value }))} placeholder="Nova categoria" onKeyDown={e => e.key === "Enter" && createGroup(sector.id)} />
                    <Button size="icon" variant="outline" className="shrink-0" disabled={busyKey !== null || !(newGroups[sector.id] || "").trim()} onClick={() => createGroup(sector.id)} aria-label={`Criar categoria no setor ${sector.name}`}><Plus className="w-4 h-4" /></Button>
                  </div>
                )}
                {busyKey === `group-${sector.id}` && (
                  <p className="text-xs text-muted-foreground">Criando categoria...</p>
                )}
              </CardContent>
            </Card>
          ))}
          {sectors.length === 0 && <Card className="w-full"><CardContent className="p-8 text-center text-muted-foreground">Nenhum setor cadastrado. Crie o primeiro setor para começar.</CardContent></Card>}
        </div>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Users className="w-5 h-5" />Funcionários sem categoria <Badge variant="secondary">{unassigned.length}</Badge>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div
              className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 min-h-12"
              onDragOver={e => e.preventDefault()}
              onDrop={e => void dropEmployee(e, null, null, null)}
            >
              {unassigned.map(employeeChip)}
              {unassigned.length === 0 && <p className="text-sm text-muted-foreground">Todos os colaboradores ativos estão vinculados a uma categoria.</p>}
            </div>
          </CardContent>
        </Card>
        {busyKey?.startsWith("move-employee-") && <p className="text-xs text-muted-foreground">Movendo colaborador...</p>}
        <p className="text-xs text-muted-foreground">As permissões de cada colaborador são configuradas em Colaboradores, na aba Permissões.</p>
      </div>

      <AlertDialog open={deleteTarget !== null} onOpenChange={open => { if (!open && !deleting) setDeleteTarget(null); }}>
        <AlertDialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleteTarget?.blockedReason
                ? `Não dá para excluir ${deleteTarget.kind === "group" ? "esta categoria" : deleteTarget.kind === "function" ? "esta função" : `este ${DELETE_LABEL[deleteTarget.kind]}`} ainda`
                : `Excluir ${deleteTarget?.kind === "group" ? "a categoria" : deleteTarget?.kind === "function" ? "a função" : `o ${deleteTarget ? DELETE_LABEL[deleteTarget.kind] : ""}`} "${deleteTarget?.name}"?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget?.blockedReason
                ?? `Essa exclusão não pode ser desfeita. Nenhum colaborador está vinculado, então ninguém é afetado.${deleteTarget?.warning ? ` ${deleteTarget.warning}` : ""}`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            {deleteTarget?.blockedReason ? (
              <AlertDialogAction onClick={() => setDeleteTarget(null)} className="min-h-[44px]">Entendi</AlertDialogAction>
            ) : (
              <>
                <AlertDialogCancel disabled={deleting} className="min-h-[44px]">Cancelar</AlertDialogCancel>
                <AlertDialogAction
                  disabled={deleting}
                  onClick={e => { e.preventDefault(); void confirmDelete(); }}
                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90 min-h-[44px]"
                >
                  {deleting ? "Excluindo..." : "Excluir"}
                </AlertDialogAction>
              </>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={moveTarget !== null} onOpenChange={open => { if (!open && !moving) setMoveTarget(null); }}>
        <AlertDialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {moveTarget?.kind === "group" ? `Mover a categoria "${moveTarget.name}"` : `Mover o cargo "${moveTarget?.name}"`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {moveTarget?.kind === "group"
                ? "Os cargos e colaboradores da categoria acompanham. A partir da mudança, vale a regra de hora extra do setor de destino."
                : "As funções do cargo e os colaboradores vinculados a ele acompanham para a categoria de destino, e passam a valer a base e os adicionais dela."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <select
            aria-label={moveTarget?.kind === "group" ? "Setor de destino" : "Categoria de destino"}
            className="w-full min-h-[48px] rounded-md border bg-background px-3 py-2 text-base"
            value={moveDestination}
            onChange={e => setMoveDestination(e.target.value)}
            disabled={moving}
          >
            <option value="">{moveTarget?.kind === "group" ? "Escolha o setor de destino" : "Escolha a categoria de destino"}</option>
            {moveTarget?.kind === "group"
              ? sectors.filter(s => s.id !== moveTarget.currentParentId).map(s => <option key={s.id} value={s.id}>{s.name}</option>)
              : groups.filter(g => g.id !== moveTarget?.currentParentId).map(g => (
                  <option key={g.id} value={g.id}>{g.name} — {sectors.find(s => s.id === g.sector_id)?.name || "setor"}</option>
                ))}
          </select>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={moving} className="min-h-[44px]">Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={moving || !moveDestination}
              onClick={e => { e.preventDefault(); void confirmMove(); }}
              className="min-h-[44px]"
            >
              {moving ? "Movendo..." : "Mover"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={moveEmployeeTarget !== null} onOpenChange={open => { if (!open && !movingEmployee) setMoveEmployeeTarget(null); }}>
        <AlertDialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto">
          <AlertDialogHeader>
            <AlertDialogTitle>Mover {moveEmployeeTarget?.name}</AlertDialogTitle>
            <AlertDialogDescription>
              Escolha a categoria, o cargo e a função de destino. A movimentação fica registrada
              no histórico do colaborador.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <label htmlFor="move-employee-group" className="text-sm font-medium">Categoria</label>
              <select
                id="move-employee-group"
                className="w-full min-h-[48px] rounded-md border bg-background px-3 py-2 text-base"
                value={destGroupId}
                disabled={movingEmployee}
                onChange={e => {
                  setDestGroupId(e.target.value);
                  setDestPositionId("");
                  setDestFunctionId("");
                }}
              >
                <option value="">Sem categoria</option>
                {sectors.map(sector => (
                  <optgroup key={sector.id} label={sector.name}>
                    {groups.filter(g => g.sector_id === sector.id).map(g => (
                      <option key={g.id} value={g.id}>{g.name}</option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="move-employee-position" className="text-sm font-medium">Cargo</label>
              <select
                id="move-employee-position"
                className="w-full min-h-[48px] rounded-md border bg-background px-3 py-2 text-base disabled:opacity-50"
                value={destPositionId}
                disabled={movingEmployee || !destGroupId}
                onChange={e => {
                  setDestPositionId(e.target.value);
                  setDestFunctionId("");
                }}
              >
                <option value="">{destGroupId ? "Sem cargo" : "Escolha a categoria primeiro"}</option>
                {destPositions.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="move-employee-function" className="text-sm font-medium">Função</label>
              <select
                id="move-employee-function"
                className="w-full min-h-[48px] rounded-md border bg-background px-3 py-2 text-base disabled:opacity-50"
                value={destFunctionId}
                disabled={movingEmployee || !destPositionId}
                onChange={e => setDestFunctionId(e.target.value)}
              >
                <option value="">{destPositionId ? "Sem função" : "Escolha o cargo primeiro"}</option>
                {destFunctions.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
              </select>
            </div>
            {moveEmployeeTarget && (() => {
              const preview = moveSalaryPreview(
                moveEmployeeTarget, destGroupId || null,
                destGroupId ? destPositionId || null : null,
                destGroupId && destPositionId ? destFunctionId || null : null,
              );
              if (!preview || moveEmployeeUnchanged) return null;
              return (
                <div className="rounded-md border p-3 space-y-1 text-sm break-words min-w-0">
                  <p className="font-medium">Salário na troca (nunca cai dentro da empresa)</p>
                  {preview.complement > 0 ? (
                    <p>Novo encaixe {formatBRL(preview.newGrossWithoutComplement)}
                      {" "}+ complemento por irredutibilidade {formatBRL(preview.complement)}
                      {" "}= <strong>mantém {formatBRL(preview.finalGross)}</strong>.</p>
                  ) : (
                    <p>Bruto {formatBRL(preview.currentGross)} →{" "}
                      <strong>{formatBRL(preview.finalGross)}</strong>
                      {preview.finalGross > preview.currentGross ? " (sobe)" : " (igual)"},
                      sem complemento.</p>
                  )}
                  <p className="text-muted-foreground">
                    {benefitNames.length
                      ? `Benefícios da empresa continuam: ${benefitNames.join(", ")}. Nenhum benefício é removido nesta troca.`
                      : "Nenhum benefício é removido nesta troca."}
                  </p>
                </div>
              );
            })()}
            {moveEmployeeTarget && sectorOfGroup(moveEmployeeTarget.org_group_id) !== sectorOfGroup(destGroupId || null) && destGroupId && (
              <fieldset className="space-y-2 rounded-md border p-3 min-w-0">
                <legend className="text-sm font-medium px-1">Escala na troca de setor</legend>
                <label className="flex items-start gap-2 text-sm break-words">
                  <input type="radio" name="schedule-move-mode" className="mt-1 shrink-0"
                    checked={scheduleMoveMode === "cycle_end"}
                    disabled={movingEmployee}
                    onChange={() => setScheduleMoveMode("cycle_end")} />
                  <span><strong>Terminar o ciclo atual</strong> (recomendado): segue a escala
                  vigente até o fim do período já programado e entra no novo setor no
                  próximo ciclo. A folga de domingo já marcada não muda.</span>
                </label>
                <label className="flex items-start gap-2 text-sm break-words">
                  <input type="radio" name="schedule-move-mode" className="mt-1 shrink-0"
                    checked={scheduleMoveMode === "immediate"}
                    disabled={movingEmployee}
                    onChange={() => setScheduleMoveMode("immediate")} />
                  <span><strong>Mudar já a partir de hoje</strong>: encerra a escala antiga
                  dele de hoje em diante (dias passados e batidas ficam) e ele passa a
                  entrar na geração do novo setor.</span>
                </label>
              </fieldset>
            )}
            {moveEmployeeTarget && (() => {
              const fromSectorId = sectorOfGroup(moveEmployeeTarget.org_group_id);
              const toSectorId = sectorOfGroup(destGroupId || null);
              const special = fromSectorId
                ? specialFor(specialShifts, moveEmployeeTarget.id, fromSectorId) : null;
              if (!special || !fromSectorId || fromSectorId === toSectorId) return null;
              const toName = sectors.find(sec => sec.id === toSectorId)?.name ?? "novo setor";
              return (
                <fieldset className="space-y-2 rounded-md border p-3 min-w-0">
                  <legend className="text-sm font-medium px-1">Horário especial permanente</legend>
                  <p className="text-sm break-words">
                    Ele tem horário especial <strong>{special.start}–{special.end}</strong> no
                    setor atual. O que fazer em {toName}?
                  </p>
                  <label className="flex items-start gap-2 text-sm break-words">
                    <input type="radio" name="special-move-choice" className="mt-1 shrink-0"
                      checked={specialMoveChoice === "keep"}
                      disabled={movingEmployee || !toSectorId}
                      onChange={() => setSpecialMoveChoice("keep")} />
                    <span><strong>Manter {special.start}–{special.end}</strong> no novo setor.</span>
                  </label>
                  <label className="flex items-start gap-2 text-sm break-words">
                    <input type="radio" name="special-move-choice" className="mt-1 shrink-0"
                      checked={specialMoveChoice === "reset"}
                      disabled={movingEmployee}
                      onChange={() => setSpecialMoveChoice("reset")} />
                    <span><strong>Voltar ao horário padrão</strong> do novo setor (recomendado
                    quando o turno do setor novo é outro).</span>
                  </label>
                </fieldset>
              );
            })()}
            {moveEmployeeTarget && (
              <p className="text-sm rounded-md bg-muted/50 p-3 break-words">
                De: <strong>{chainLabel(moveEmployeeTarget.org_group_id, moveEmployeeTarget.org_position_id, moveEmployeeTarget.org_function_id)}</strong>
                <br />
                Para: <strong>{chainLabel(destGroupId || null, destGroupId ? destPositionId || null : null, destGroupId && destPositionId ? destFunctionId || null : null)}</strong>
              </p>
            )}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={movingEmployee} className="min-h-[44px]">Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={movingEmployee || moveEmployeeUnchanged}
              onClick={e => { e.preventDefault(); void confirmMoveEmployee(); }}
              className="min-h-[44px]"
            >
              {movingEmployee ? "Movendo..." : "Confirmar mudança"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </BusinessLayout>
  );
}
