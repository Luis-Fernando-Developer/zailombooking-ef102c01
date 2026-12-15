import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Plus, GripVertical, Building2, Users, Pencil, Trash2, ArrowRightLeft } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";

type Sector = { id: string; name: string; description: string | null };
type Group = { id: string; sector_id: string; name: string; description: string | null };
type Employee = { id: string; name: string; role: string | null; is_active: boolean | null; termination_effective_date: string | null; org_group_id: string | null; org_position_id: string | null };
type OrgPosition = { id: string; group_id: string; name: string; max_members: number | null };
type OrgFunction = { id: string; position_id: string };
type DeleteTarget = { kind: "sector" | "group" | "position"; id: string; name: string; blockedReason: string | null; warning: string | null };
type MoveTarget = { kind: "group" | "position"; id: string; name: string; currentParentId: string };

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
  const [overtimeSectorIds, setOvertimeSectorIds] = useState<string[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [moveTarget, setMoveTarget] = useState<MoveTarget | null>(null);
  const [moveDestination, setMoveDestination] = useState("");
  const [moving, setMoving] = useState(false);
  const [newPositions, setNewPositions] = useState<Record<string, string>>({});
  const [newSector, setNewSector] = useState("");
  const [newGroups, setNewGroups] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const isAdmin = ["owner", "admin"].includes(String(currentEmployee?.role || "").toLowerCase());

  async function load() {
    setLoading(true);
    try {
      const { data: companyData, error: companyError } = await supabase.from("companies").select("id,name,slug").eq("slug", slug).single();
      if (companyError) throw companyError;
      setCompany(companyData);
      const { data: auth } = await supabase.auth.getUser();
      if (!auth.user) throw new Error("Sessão não encontrada.");
      const { data: employeeData, error: employeeError } = await supabase.from("employees").select("id,role").eq("company_id", companyData.id).eq("user_id", auth.user.id).maybeSingle();
      if (employeeError) throw employeeError;
      setCurrentEmployee(employeeData);
      const [sectorResult, groupResult, employeeResult, positionResult, functionResult, overtimeResult] = await Promise.all([
        supabase.from("company_sectors").select("id,name,description").eq("company_id", companyData.id).order("position").order("name"),
        supabase.from("company_groups").select("id,sector_id,name,description").eq("company_id", companyData.id).order("position").order("name"),
        supabase.from("employees").select("id,name,role,is_active,termination_effective_date,org_group_id,org_position_id").eq("company_id", companyData.id).order("name"),
        supabase.from("company_group_positions").select("id,group_id,name,max_members").eq("company_id", companyData.id).order("position").order("name"),
        supabase.from("company_group_position_functions").select("id,position_id").eq("company_id", companyData.id),
        supabase.from("company_overtime_rules").select("sector_id").eq("company_id", companyData.id),
      ]);
      if (sectorResult.error) throw sectorResult.error;
      if (groupResult.error) throw groupResult.error;
      if (employeeResult.error) throw employeeResult.error;
      if (positionResult.error) throw positionResult.error;
      // Funções (4º nível) só servem para a trava de exclusão do cargo;
      // se a consulta falhar, o servidor continua barrando com o motivo.
      setOrgFunctions(functionResult.error ? [] : functionResult.data || []);
      // Regra de hora extra por setor: só serve para avisar na
      // confirmação de exclusão do setor que ela é apagada junto.
      setOvertimeSectorIds(overtimeResult.error ? [] : (overtimeResult.data || []).map((r: { sector_id: string }) => r.sector_id));
      setSectors(sectorResult.data || []);
      setGroups(groupResult.data || []);
      setPositions(positionResult.data || []);
      setEmployees((employeeResult.data || []).filter((e: Employee) => e.is_active !== false || (e.termination_effective_date && e.termination_effective_date > new Date().toISOString().slice(0, 10))));
    } catch (error: any) {
      toast({ title: "Erro ao carregar estrutura", description: error.message, variant: "destructive" });
    } finally { setLoading(false); }
  }

  useEffect(() => { load(); }, [slug]);

  async function createSector() {
    if (!company || !newSector.trim()) return;
    setSaving(true);
    const { error } = await supabase.rpc("org_upsert_sector", { _company_id: company.id, _sector_id: null, _name: newSector.trim(), _description: null });
    setSaving(false);
    if (error) return toast({ title: "Não foi possível criar o setor", description: error.message, variant: "destructive" });
    setNewSector(""); await load();
  }

  async function createGroup(sectorId: string) {
    const name = (newGroups[sectorId] || "").trim();
    if (!company || !name) return;
    setSaving(true);
    const { error } = await supabase.rpc("org_upsert_group", { _company_id: company.id, _sector_id: sectorId, _group_id: null, _name: name, _description: null });
    setSaving(false);
    if (error) return toast({ title: "Não foi possível criar o grupo", description: error.message, variant: "destructive" });
    setNewGroups(prev => ({ ...prev, [sectorId]: "" })); await load();
  }

  async function renameSector(sector: Sector) {
    const name = window.prompt("Nome do setor", sector.name);
    if (!name?.trim() || !company) return;
    const { error } = await supabase.rpc("org_upsert_sector", { _company_id: company.id, _sector_id: sector.id, _name: name.trim(), _description: sector.description });
    if (error) toast({ title: "Erro ao renomear setor", description: error.message, variant: "destructive" });
    else await load();
  }

  async function renameGroup(group: Group) {
    const name = window.prompt("Nome do grupo", group.name);
    if (!name?.trim() || !company) return;
    const { error } = await supabase.rpc("org_upsert_group", { _company_id: company.id, _sector_id: group.sector_id, _group_id: group.id, _name: name.trim(), _description: group.description });
    if (error) toast({ title: "Erro ao renomear grupo", description: error.message, variant: "destructive" });
    else await load();
  }

  async function createPosition(groupId: string) {
    const name = (newPositions[groupId] || "").trim();
    if (!company || !name) return;
    const { error } = await supabase.rpc("org_upsert_group_position", { _company_id: company.id, _group_id: groupId, _position_id: null, _name: name, _max_members: null });
    if (error) return toast({ title: "Erro ao criar cargo", description: error.message, variant: "destructive" });
    setNewPositions(prev => ({ ...prev, [groupId]: "" }));
    await load();
  }

  function askDeleteSector(sector: Sector) {
    const groupCount = groups.filter(g => g.sector_id === sector.id).length;
    const blockedReason = groupCount > 0
      ? `O setor "${sector.name}" ainda tem ${groupCount} grupo(s) dentro. Mova ou exclua os grupos antes de excluir o setor.`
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
      ? `O grupo "${group.name}" ainda tem ${positionCount} cargo(s) dentro. Mova ou exclua os cargos antes de excluir o grupo.`
      : employeeCount > 0
        ? `O grupo "${group.name}" ainda tem ${employeeCount} colaborador(es) vinculado(s). Mova os colaboradores para outro grupo antes de excluir.`
        : null;
    setDeleteTarget({ kind: "group", id: group.id, name: group.name, blockedReason, warning: null });
  }

  function askDeletePosition(position: OrgPosition) {
    const functionCount = orgFunctions.filter(f => f.position_id === position.id).length;
    const employeeCount = employees.filter(e => e.org_position_id === position.id).length;
    const blockedReason = functionCount > 0
      ? `O cargo "${position.name}" ainda tem ${functionCount} função(ões) cadastrada(s). Exclua as funções antes de excluir o cargo.`
      : employeeCount > 0
        ? `O cargo "${position.name}" ainda tem ${employeeCount} colaborador(es) vinculado(s). Mova os colaboradores para outro cargo antes de excluir.`
        : null;
    setDeleteTarget({ kind: "position", id: position.id, name: position.name, blockedReason, warning: null });
  }

  async function confirmDelete() {
    if (!company || !deleteTarget || deleteTarget.blockedReason || deleting) return;
    setDeleting(true);
    try {
      const { error } = deleteTarget.kind === "sector"
        ? await supabase.rpc("org_delete_sector", { _company_id: company.id, _sector_id: deleteTarget.id })
        : deleteTarget.kind === "group"
          ? await supabase.rpc("org_delete_group", { _company_id: company.id, _group_id: deleteTarget.id })
          : await supabase.rpc("org_delete_group_position", { _company_id: company.id, _position_id: deleteTarget.id });
      if (error) {
        toast({
          title: deleteTarget.kind === "sector" ? "Não foi possível excluir o setor" : deleteTarget.kind === "group" ? "Não foi possível excluir o grupo" : "Não foi possível excluir o cargo",
          description: error.message,
          variant: "destructive",
        });
        return;
      }
      toast({ title: deleteTarget.kind === "sector" ? `Setor "${deleteTarget.name}" excluído` : deleteTarget.kind === "group" ? `Grupo "${deleteTarget.name}" excluído` : `Cargo "${deleteTarget.name}" excluído` });
      setDeleteTarget(null);
      await load();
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
          title: moveTarget.kind === "group" ? "Não foi possível mover o grupo" : "Não foi possível mover o cargo",
          description: error.message,
          variant: "destructive",
        });
        return;
      }
      toast({ title: moveTarget.kind === "group" ? `Grupo "${moveTarget.name}" movido` : `Cargo "${moveTarget.name}" movido` });
      setMoveTarget(null);
      await load();
    } finally {
      setMoving(false);
    }
  }

  async function moveEmployee(employeeId: string, groupId: string, positionId: string | null = null) {
    if (!company) return;
    const employee = employees.find(e => e.id === employeeId);
    if (!employee || (employee.org_group_id === (groupId || null) && employee.org_position_id === positionId)) return;
    setSaving(true);
    const { error } = await supabase.rpc("org_move_employee", {
      _company_id: company.id, _employee_id: employeeId,
      _target_group_id: groupId || null, _target_position_id: positionId,
      _reason: "Movimentação pela estrutura organizacional",
    });
    setSaving(false);
    if (error) {
      toast({ title: "Movimentação não permitida", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: "Colaborador movimentado" });
    await load();
  }

  const groupedEmployees = (groupId: string) => employees.filter(e => e.org_group_id === groupId);
  const unassigned = employees.filter(e => !e.org_group_id);

  if (loading || !company) return <BusinessLayout companySlug={slug || ""} companyName={company?.name || "Carregando..."} companyId={company?.id} userRole={currentEmployee?.role || "loading"}><div className="p-8 text-muted-foreground">Carregando estrutura organizacional...</div></BusinessLayout>;

  return (
    <BusinessLayout companySlug={company.slug} companyName={company.name} companyId={company.id} userRole={currentEmployee?.role || "employee"}>
      <div className="p-4 sm:p-8 space-y-6">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
          <div><h1 className="text-3xl font-bold">Estrutura organizacional</h1><p className="text-muted-foreground mt-1">Organize setores, grupos e colaboradores visualmente.</p></div>
          {isAdmin && <div className="flex gap-2 w-full md:w-auto"><Input value={newSector} onChange={e => setNewSector(e.target.value)} placeholder="Nome do novo setor" onKeyDown={e => e.key === "Enter" && createSector()} /><Button onClick={createSector} disabled={saving || !newSector.trim()}><Plus className="w-4 h-4 mr-2" />Criar setor</Button></div>}
        </div>
        <div className="flex gap-3 overflow-x-auto pb-4 items-start">
          {sectors.map(sector => (
            <Card key={sector.id} className="w-[340px] min-w-[340px] border-primary/20">
              <CardHeader className="pb-3">
                <div className="flex items-center justify-between gap-2"><CardTitle className="text-base flex items-center gap-2"><Building2 className="w-4 h-4 text-primary" />{sector.name}</CardTitle>{isAdmin && <div className="flex items-center"><Button size="icon" variant="ghost" onClick={() => renameSector(sector)} aria-label="Renomear setor"><Pencil className="w-4 h-4" /></Button><Button size="icon" variant="ghost" onClick={() => askDeleteSector(sector)} aria-label={`Excluir setor ${sector.name}`}><Trash2 className="w-4 h-4 text-destructive" /></Button></div>}</div>
                <Badge variant="secondary" className="w-fit">{groups.filter(g => g.sector_id === sector.id).length} grupos</Badge>
              </CardHeader>
              <CardContent className="space-y-3">
                {groups.filter(g => g.sector_id === sector.id).map(group => (
                  <div key={group.id} className="rounded-xl border bg-muted/30 p-3 space-y-2" onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); const id = e.dataTransfer.getData("text/employee-id"); if (id) moveEmployee(id, group.id); }}>
                    <div className="flex items-center justify-between"><h3 className="font-semibold text-sm">{group.name}</h3>{isAdmin && <div className="flex items-center"><Button size="icon" variant="ghost" onClick={() => renameGroup(group)} aria-label="Renomear grupo"><Pencil className="w-3.5 h-3.5" /></Button>{sectors.length > 1 && <Button size="icon" variant="ghost" onClick={() => askMoveGroup(group)} aria-label={`Mover grupo ${group.name} para outro setor`} title="Mover para outro setor"><ArrowRightLeft className="w-3.5 h-3.5" /></Button>}<Button size="icon" variant="ghost" onClick={() => askDeleteGroup(group)} aria-label={`Excluir grupo ${group.name}`}><Trash2 className="w-3.5 h-3.5 text-destructive" /></Button></div>}</div>
                    <div className="space-y-2 min-h-10">
                      {groupedEmployees(group.id).map(employee => (
                        <div key={employee.id} draggable onDragStart={e => e.dataTransfer.setData("text/employee-id", employee.id)} className="rounded-lg bg-background border p-2 flex items-center gap-2 cursor-grab active:cursor-grabbing">
                          <GripVertical className="w-4 h-4 text-muted-foreground shrink-0" />
                          <div className="min-w-0 flex-1"><p className="text-sm font-medium truncate">{employee.name}</p><p className="text-xs text-muted-foreground">{employee.role || "Colaborador"}</p></div>
                          <select aria-label={`Cargo organizacional de ${employee.name}`} className="max-w-[105px] rounded-md border bg-background px-1 py-1 text-xs" value={employee.org_position_id || ""} onChange={e => moveEmployee(employee.id, group.id, e.target.value || null)}>
                            <option value="">Sem cargo</option>
                            {positions.filter(p => p.group_id === group.id).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                          </select>
                        </div>
                      ))}
                      {groupedEmployees(group.id).length === 0 && <p className="text-xs text-muted-foreground py-2">Arraste colaboradores para este grupo.</p>}
                    </div>
                    <div className="border-t pt-3 space-y-2">
                      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Cargos</p>
                      {positions.filter(p => p.group_id === group.id).map(position => (
                        <div key={position.id} className="rounded-md border bg-background p-2">
                          <div className="flex items-center justify-between gap-2">
                            <p className="text-sm font-medium">{position.name}</p>
                            {isAdmin && <div className="flex items-center">{groups.length > 1 && <Button size="icon" variant="ghost" onClick={() => askMovePosition(position)} aria-label={`Mover cargo ${position.name} para outro grupo`} title="Mover para outro grupo"><ArrowRightLeft className="w-3.5 h-3.5" /></Button>}<Button size="icon" variant="ghost" onClick={() => askDeletePosition(position)} aria-label={`Excluir cargo ${position.name}`}><Trash2 className="w-3.5 h-3.5 text-destructive" /></Button></div>}
                          </div>
                        </div>
                      ))}
                      {isAdmin && <div className="flex gap-2"><Input value={newPositions[group.id] || ""} onChange={e => setNewPositions(prev => ({ ...prev, [group.id]: e.target.value }))} placeholder="Novo cargo (ex.: Líder)" onKeyDown={e => e.key === "Enter" && createPosition(group.id)} /><Button size="icon" variant="outline" onClick={() => createPosition(group.id)} disabled={!((newPositions[group.id] || "").trim())}><Plus className="w-4 h-4" /></Button></div>}
                    </div>
                  </div>
                ))}
                {isAdmin && <div className="flex gap-2"><Input value={newGroups[sector.id] || ""} onChange={e => setNewGroups(prev => ({ ...prev, [sector.id]: e.target.value }))} placeholder="Novo grupo" onKeyDown={e => e.key === "Enter" && createGroup(sector.id)} /><Button size="icon" variant="outline" disabled={saving || !(newGroups[sector.id] || "").trim()} onClick={() => createGroup(sector.id)}><Plus className="w-4 h-4" /></Button></div>}
              </CardContent>
            </Card>
          ))}
          {sectors.length === 0 && <Card className="w-full"><CardContent className="p-8 text-center text-muted-foreground">Nenhum setor cadastrado. Crie o primeiro setor para começar.</CardContent></Card>}
        </div>
        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2"><Users className="w-5 h-5" />Colaboradores sem grupo <Badge variant="secondary">{unassigned.length}</Badge></CardTitle></CardHeader>
          <CardContent><div className="flex flex-wrap gap-2 min-h-12" onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); const id = e.dataTransfer.getData("text/employee-id"); if (id && isAdmin) moveEmployee(id, ""); }}>
            {unassigned.map(employee => <div key={employee.id} draggable onDragStart={e => e.dataTransfer.setData("text/employee-id", employee.id)} className="rounded-lg border bg-background px-3 py-2 flex items-center gap-2 cursor-grab"><GripVertical className="w-4 h-4 text-muted-foreground" /><span className="text-sm">{employee.name}</span></div>)}
            {unassigned.length === 0 && <p className="text-sm text-muted-foreground">Todos os colaboradores ativos estão vinculados a um grupo.</p>}
          </div></CardContent>
        </Card>
        {saving && <p className="text-xs text-muted-foreground">Salvando alteração...</p>}
        <p className="text-xs text-muted-foreground">As permissões de cada colaborador são configuradas em Colaboradores, na aba Permissões.</p>
      </div>
      <AlertDialog open={deleteTarget !== null} onOpenChange={open => { if (!open && !deleting) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleteTarget?.blockedReason
                ? deleteTarget.kind === "sector" ? "Não dá para excluir este setor ainda" : deleteTarget.kind === "group" ? "Não dá para excluir este grupo ainda" : "Não dá para excluir este cargo ainda"
                : deleteTarget?.kind === "sector" ? `Excluir o setor "${deleteTarget.name}"?` : deleteTarget?.kind === "group" ? `Excluir o grupo "${deleteTarget.name}"?` : `Excluir o cargo "${deleteTarget?.name}"?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget?.blockedReason
                ?? `Essa exclusão não pode ser desfeita. Nenhum colaborador está vinculado, então nada mais é afetado.${deleteTarget?.warning ? ` ${deleteTarget.warning}` : ""}`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            {deleteTarget?.blockedReason ? (
              <AlertDialogAction onClick={() => setDeleteTarget(null)}>Entendi</AlertDialogAction>
            ) : (
              <>
                <AlertDialogCancel disabled={deleting}>Cancelar</AlertDialogCancel>
                <AlertDialogAction
                  disabled={deleting}
                  onClick={e => { e.preventDefault(); void confirmDelete(); }}
                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                >
                  {deleting ? "Excluindo..." : "Excluir"}
                </AlertDialogAction>
              </>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={moveTarget !== null} onOpenChange={open => { if (!open && !moving) setMoveTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {moveTarget?.kind === "group" ? `Mover o grupo "${moveTarget.name}"` : `Mover o cargo "${moveTarget?.name}"`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {moveTarget?.kind === "group"
                ? "Os cargos e colaboradores do grupo acompanham. A partir da mudança, valem a regra de hora extra e o adicional salarial do setor de destino."
                : "As funções do cargo e os colaboradores vinculados a ele acompanham para o grupo de destino."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <select
            aria-label={moveTarget?.kind === "group" ? "Setor de destino" : "Grupo de destino"}
            className="w-full rounded-md border bg-background px-2 py-2 text-sm"
            value={moveDestination}
            onChange={e => setMoveDestination(e.target.value)}
            disabled={moving}
          >
            <option value="">{moveTarget?.kind === "group" ? "Escolha o setor de destino" : "Escolha o grupo de destino"}</option>
            {moveTarget?.kind === "group"
              ? sectors.filter(s => s.id !== moveTarget.currentParentId).map(s => <option key={s.id} value={s.id}>{s.name}</option>)
              : groups.filter(g => g.id !== moveTarget?.currentParentId).map(g => (
                  <option key={g.id} value={g.id}>{g.name} — {sectors.find(s => s.id === g.sector_id)?.name || "setor"}</option>
                ))}
          </select>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={moving}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={moving || !moveDestination}
              onClick={e => { e.preventDefault(); void confirmMove(); }}
            >
              {moving ? "Movendo..." : "Mover"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </BusinessLayout>
  );
}
