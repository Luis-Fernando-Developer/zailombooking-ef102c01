// Configurações base de RH da empresa: salários da cadeia, horas extras,
// dias de pagamento, deduções/benefícios e reservas de salário na carteira.
// Rota: /:slug/admin/recursos-humanos/folha
// A cadeia setor → categoria → cargo → função reaproveita a estrutura
// organizacional (2261); os salários vivem nela (migration 2269).
import { useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { Banknote, Briefcase, CalendarClock, Clock3, Plus, Trash2, Wallet } from "lucide-react";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { supabase } from "@/lib/supabaseClient";
import type { User } from "@supabase/supabase-js";
import { useToast } from "@/hooks/use-toast";
import { usePermissions } from "@/hooks/use-permissions";
import {
  useHrStructure,
  type HrFunction,
  type HrGroup,
  type HrPosition,
} from "@/hooks/useHrStructure";
import { effectiveBaseSalary, formatBRL, type HrChainSalary } from "@/lib/hrSalary";

interface Company {
  id: string;
  name: string;
  slug: string;
  owner_email?: string | null;
}
interface FixedEmployee {
  id: string;
  name: string;
  employee_type: string;
  is_active: boolean | null;
  termination_effective_date: string | null;
  org_group_id: string | null;
  org_position_id: string | null;
  org_function_id: string | null;
  base_salary_override: number | null;
}

/** Campo de dinheiro que salva ao sair do campo (onBlur). */
function MoneyField({
  label,
  value,
  onSave,
  disabled,
}: {
  label: string;
  value: number | null;
  onSave: (value: number | null) => Promise<void>;
  disabled?: boolean;
}) {
  const [text, setText] = useState(value === null || value === undefined ? "" : String(value));
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setText(value === null || value === undefined ? "" : String(value));
  }, [value]);
  const save = async () => {
    const parsed = text.trim() === "" ? null : Number(text.replace(",", "."));
    if (parsed !== null && (!Number.isFinite(parsed) || parsed < 0)) return;
    if (parsed === value) return;
    setSaving(true);
    await onSave(parsed);
    setSaving(false);
  };
  return (
    <div className="space-y-1">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      <Input
        type="number"
        min="0"
        step="0.01"
        inputMode="decimal"
        value={text}
        disabled={disabled || saving}
        onChange={(e) => setText(e.target.value)}
        onBlur={save}
        placeholder="—"
        className="h-8"
      />
    </div>
  );
}

const ITEM_PRESETS: Array<{
  name: string;
  kind: "deduction" | "benefit";
  calc: "percent" | "fixed";
  value: number;
  applies_to: "base" | "gross";
}> = [
  { name: "INSS", kind: "deduction", calc: "percent", value: 14, applies_to: "base" },
  { name: "Vale Transporte", kind: "deduction", calc: "percent", value: 6, applies_to: "base" },
  { name: "Vale Alimentação", kind: "benefit", calc: "fixed", value: 0, applies_to: "base" },
];

export default function HrPayrollSettings() {
  const { slug } = useParams<{ slug: string }>();
  const { toast } = useToast();
  const [company, setCompany] = useState<Company | null>(null);
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [userRole, setUserRole] = useState("employee");
  const [loading, setLoading] = useState(true);
  const [fixedEmployees, setFixedEmployees] = useState<FixedEmployee[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<{
    employees_synced: number;
    total_reserved: number;
  } | null>(null);
  const [newFunctionName, setNewFunctionName] = useState<Record<string, string>>({});
  const [newItem, setNewItem] = useState({
    name: "",
    kind: "deduction" as "deduction" | "benefit",
    calc: "percent" as "percent" | "fixed",
    value: "",
    applies_to: "base" as "base" | "gross",
  });
  // Valor editável de cada tipo já criado (ex.: Vale Alimentação nasce
  // do atalho com R$ 0,00 e precisa poder ser configurado na lista).
  const [itemValueDrafts, setItemValueDrafts] = useState<Record<string, string>>({});
  const [savingItemId, setSavingItemId] = useState<string | null>(null);
  const [settingsDraft, setSettingsDraft] = useState({
    pay_mode: "single" as "single" | "advance",
    advance_day: "",
    advance_pct: "40",
    pay_day: "5",
    monthly_hours: "220",
  });
  const [savingSettings, setSavingSettings] = useState(false);

  const hr = useHrStructure(company?.id ?? null);
  const { hasPermission, loading: permissionLoading } = usePermissions(company?.id, currentUser);
  const isAdministrator = userRole === "owner" || userRole === "admin";
  const canManage = isAdministrator || hasPermission("hr.manage_employees");
  const canView = canManage || hasPermission("hr.view");

  useEffect(() => {
    loadCompany();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);
  useEffect(() => {
    setSettingsDraft({
      pay_mode: hr.payrollSettings.pay_mode,
      advance_day:
        hr.payrollSettings.advance_day === null ? "" : String(hr.payrollSettings.advance_day),
      advance_pct: String(hr.payrollSettings.advance_pct),
      pay_day: String(hr.payrollSettings.pay_day),
      monthly_hours: String(hr.payrollSettings.monthly_hours),
    });
  }, [hr.payrollSettings]);

  const loadCompany = async () => {
    setLoading(true);
    try {
      const [{ data: companyData, error: companyError }, { data: authData }] = await Promise.all([
        supabase.from("companies").select("id,name,slug,owner_email").eq("slug", slug).single(),
        supabase.auth.getUser(),
      ]);
      if (companyError) throw companyError;
      if (!companyData || !authData.user) return;
      setCompany(companyData);
      setCurrentUser(authData.user);
      const { data: employee } = await supabase
        .from("employees")
        .select("id,role")
        .eq("company_id", companyData.id)
        .eq("user_id", authData.user.id)
        .maybeSingle();
      const isOwner =
        String(companyData.owner_email ?? "")
          .trim()
          .toLowerCase() ===
        String(authData.user.email ?? "")
          .trim()
          .toLowerCase();
      setUserRole(isOwner ? "owner" : employee?.role || "employee");
      const { data: fixed } = await supabase
        .from("employees")
        .select(
          "id,name,employee_type,is_active,termination_effective_date,org_group_id,org_position_id,org_function_id,base_salary_override",
        )
        .eq("company_id", companyData.id)
        .eq("employee_type", "fixo")
        .order("name");
      setFixedEmployees((fixed || []) as FixedEmployee[]);
    } catch (error) {
      console.error("Erro ao carregar configurações de RH:", error);
    } finally {
      setLoading(false);
    }
  };

  const chainOf = (emp: FixedEmployee): HrChainSalary => ({
    group: hr.groups.find((g) => g.id === emp.org_group_id) ?? null,
    position: hr.positions.find((p) => p.id === emp.org_position_id) ?? null,
    function: hr.functions.find((f) => f.id === emp.org_function_id) ?? null,
  });
  const monthlyTotal = useMemo(() => {
    let total = 0;
    let count = 0;
    for (const emp of fixedEmployees) {
      if (emp.is_active === false) continue;
      if (
        emp.termination_effective_date &&
        emp.termination_effective_date < new Date().toISOString().slice(0, 10)
      )
        continue;
      const base = effectiveBaseSalary(chainOf(emp), emp.base_salary_override);
      if (base !== null && base > 0) {
        total += base;
        count += 1;
      }
    }
    return { total, count };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fixedEmployees, hr.groups, hr.positions, hr.functions]);

  const saveLevelSalary = async (
    level: "group" | "position" | "function",
    id: string,
    field: "base_salary" | "salary_additional",
    value: number | null,
  ) => {
    const table =
      level === "group"
        ? "company_groups"
        : level === "position"
          ? "company_group_positions"
          : "company_group_position_functions";
    const { error } = await supabase
      .from(table)
      .update({ [field]: value })
      .eq("id", id);
    if (error) {
      toast({
        title: "Não foi possível salvar",
        description: error.message,
        variant: "destructive",
      });
    } else {
      toast({ title: "Salário salvo" });
      hr.reload();
    }
  };

  const addFunction = async (positionId: string) => {
    const name = (newFunctionName[positionId] || "").trim();
    if (!company || !name) return;
    const { error } = await supabase.from("company_group_position_functions").insert({
      company_id: company.id,
      position_id: positionId,
      name,
    });
    if (error) {
      toast({
        title: "Não foi possível criar a função",
        description: error.message,
        variant: "destructive",
      });
      return;
    }
    setNewFunctionName((prev) => ({ ...prev, [positionId]: "" }));
    toast({
      title: "Função criada",
      description: "Agora defina o salário base e o adicional dela abaixo.",
    });
    hr.reload();
  };

  const deleteFunction = async (fn: HrFunction) => {
    const { error } = await supabase
      .from("company_group_position_functions")
      .delete()
      .eq("id", fn.id);
    if (error)
      toast({
        title: "Não foi possível excluir",
        description: error.message,
        variant: "destructive",
      });
    else {
      toast({ title: "Função excluída" });
      hr.reload();
    }
  };

  const saveOvertimeRule = async (
    sectorId: string,
    patch: { allows_overtime?: boolean; pay_mode?: "money" | "bank"; rate_pct?: number },
  ) => {
    if (!company) return;
    const current = hr.overtimeRules[sectorId] || {
      allows_overtime: true,
      pay_mode: "money" as const,
      rate_pct: 50,
    };
    const next = { ...current, ...patch };
    const { error } = await supabase.from("company_overtime_rules").upsert(
      {
        company_id: company.id,
        sector_id: sectorId,
        allows_overtime: next.allows_overtime,
        pay_mode: next.pay_mode,
        rate_pct: next.rate_pct,
      },
      { onConflict: "company_id,sector_id" },
    );
    if (error)
      toast({
        title: "Não foi possível salvar a regra",
        description: error.message,
        variant: "destructive",
      });
    else hr.reload();
  };

  const savePayrollSettings = async () => {
    if (!company) return;
    setSavingSettings(true);
    const { error } = await supabase.from("company_payroll_settings").upsert(
      {
        company_id: company.id,
        pay_mode: settingsDraft.pay_mode,
        advance_day:
          settingsDraft.pay_mode === "advance" ? Number(settingsDraft.advance_day || 15) : null,
        advance_pct: Number(settingsDraft.advance_pct || 40),
        pay_day: Number(settingsDraft.pay_day || 5),
        monthly_hours: Number(settingsDraft.monthly_hours || 220),
      },
      { onConflict: "company_id" },
    );
    setSavingSettings(false);
    if (error)
      toast({
        title: "Não foi possível salvar",
        description: error.message,
        variant: "destructive",
      });
    else {
      toast({ title: "Configuração de pagamento salva" });
      hr.reload();
    }
  };

  const addItemType = async (preset?: (typeof ITEM_PRESETS)[number]) => {
    if (!company) return;
    const item = preset || {
      name: newItem.name.trim(),
      kind: newItem.kind,
      calc: newItem.calc,
      value: Number(newItem.value || 0),
      applies_to: newItem.applies_to,
    };
    if (!item.name) {
      toast({
        title: "Informe o nome",
        description: "Ex.: INSS, Vale Transporte, Vale Alimentação.",
        variant: "destructive",
      });
      return;
    }
    const { error } = await supabase.from("company_payroll_item_types").insert({
      company_id: company.id,
      name: item.name,
      kind: item.kind,
      calc: item.calc,
      value: item.value,
      applies_to: item.applies_to,
      active: true,
    });
    if (error)
      toast({
        title: "Não foi possível criar",
        description: error.message,
        variant: "destructive",
      });
    else {
      toast({ title: "Tipo criado", description: `${item.name} passa a valer para a folha.` });
      setNewItem({ name: "", kind: "deduction", calc: "percent", value: "", applies_to: "base" });
      hr.reload();
    }
  };

  const deleteItemType = async (id: string) => {
    const { error } = await supabase.from("company_payroll_item_types").delete().eq("id", id);
    if (error)
      toast({
        title: "Não foi possível excluir",
        description: error.message,
        variant: "destructive",
      });
    else hr.reload();
  };

  const toggleItemType = async (id: string, active: boolean) => {
    const { error } = await supabase
      .from("company_payroll_item_types")
      .update({ active })
      .eq("id", id);
    if (error)
      toast({
        title: "Não foi possível atualizar",
        description: error.message,
        variant: "destructive",
      });
    else hr.reload();
  };

  const saveItemValue = async (id: string, name: string) => {
    if (savingItemId) return;
    const value = Number((itemValueDrafts[id] ?? "").replace(",", "."));
    if (!Number.isFinite(value) || value < 0) {
      toast({
        title: "Valor inválido",
        description: "Informe um valor maior ou igual a zero.",
        variant: "destructive",
      });
      return;
    }
    setSavingItemId(id);
    const { error } = await supabase
      .from("company_payroll_item_types")
      .update({ value, updated_at: new Date().toISOString() })
      .eq("id", id);
    setSavingItemId(null);
    if (error)
      toast({
        title: "Não foi possível salvar o valor",
        description: error.message,
        variant: "destructive",
      });
    else {
      toast({ title: "Valor atualizado", description: `${name} passa a valer para a folha.` });
      setItemValueDrafts((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      hr.reload();
    }
  };

  const syncReserves = async () => {
    if (!company) return;
    setSyncing(true);
    const { data, error } = await supabase.rpc("hr_sync_salary_reserves", {
      p_company_id: company.id,
    });
    setSyncing(false);
    if (error) {
      toast({
        title: "Não foi possível sincronizar",
        description: error.message,
        variant: "destructive",
      });
      return;
    }
    setSyncResult({
      employees_synced: data?.employees_synced ?? 0,
      total_reserved: Number(data?.total_reserved ?? 0),
    });
    toast({
      title: "Reservas sincronizadas",
      description: `${data?.employees_synced ?? 0} salário(s) reservado(s) na carteira.`,
    });
  };

  if (loading || permissionLoading || hr.loading) {
    return (
      <BusinessLayout
        companySlug={slug || ""}
        companyName="Carregando..."
        companyId=""
        userRole="loading"
      >
        <div className="flex items-center justify-center min-h-[60vh]">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
        </div>
      </BusinessLayout>
    );
  }
  if (!company || !canView) {
    return (
      <BusinessLayout
        companySlug={slug || ""}
        companyName={company?.name || "Acesso Negado"}
        companyId={company?.id || ""}
        userRole={userRole}
        currentUser={currentUser}
      >
        <div className="p-6 flex items-center justify-center min-h-[60vh]">
          <Card className="max-w-md w-full">
            <CardHeader>
              <CardTitle>Acesso Negado</CardTitle>
              <CardDescription>
                Você não possui permissão para ver as configurações de RH.
              </CardDescription>
            </CardHeader>
          </Card>
        </div>
      </BusinessLayout>
    );
  }

  const groupsBySector = (sectorId: string) => hr.groups.filter((g) => g.sector_id === sectorId);
  const positionsOfGroup = (groupId: string) => hr.positions.filter((p) => p.group_id === groupId);
  const functionsOfPosition = (positionId: string) =>
    hr.functions.filter((f) => f.position_id === positionId);

  return (
    <BusinessLayout
      companySlug={company.slug}
      companyName={company.name}
      companyId={company.id}
      userRole={isAdministrator ? "owner" : userRole}
      currentUser={currentUser}
    >
      <div className="p-4 sm:p-6 sm:px-10 w-full space-y-6">
        <div>
          <h1 className="text-3xl font-bold text-gradient">Folha / Salários</h1>
          <p className="text-muted-foreground mt-1">
            Configurações base da empresa para salários, horas extras, pagamento e
            deduções/benefícios.
          </p>
        </div>

        {!hr.salaryReady && (
          <Card className="border-amber-500/50">
            <CardContent className="p-4 text-sm text-amber-700">
              A migration 2269 ainda não foi aplicada no banco — os salários da cadeia e as funções
              ficam indisponíveis até aplicá-la no SQL Editor do Supabase.
            </CardContent>
          </Card>
        )}

        {/* 1) Salários da cadeia */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Banknote className="w-5 h-5" />
              Salários da cadeia
            </CardTitle>
            <CardDescription>
              Piso (base) e adicional de cada nível. A base do funcionário é o piso do nível mais
              específico que tiver valor (função, senão cargo, senão categoria) + os adicionais dos
              3 níveis. Ex.: categoria R$ 1.621 + cargo R$ 200 + função R$ 127 = R$ 1.948. Setores,
              categorias e cargos são criados em Estrutura organizacional.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {hr.sectors.length === 0 && (
              <p className="text-sm text-muted-foreground">
                Nenhum setor cadastrado. Crie o primeiro em Estrutura organizacional.
              </p>
            )}
            {hr.sectors.map((sector) => (
              <div key={sector.id} className="space-y-3">
                <h3 className="font-semibold">{sector.name}</h3>
                {groupsBySector(sector.id).length === 0 && (
                  <p className="text-sm text-muted-foreground">Sem categorias neste setor.</p>
                )}
                {groupsBySector(sector.id).map((group: HrGroup) => (
                  <div key={group.id} className="rounded-lg border p-3 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-end gap-3">
                      <div className="flex-1">
                        <p className="font-medium">Categoria: {group.name}</p>
                      </div>
                      <div className="grid grid-cols-2 gap-2 w-full sm:w-auto">
                        <MoneyField
                          label="Piso da categoria (R$)"
                          value={group.base_salary}
                          disabled={!canManage}
                          onSave={(v) => saveLevelSalary("group", group.id, "base_salary", v)}
                        />
                        <MoneyField
                          label="Adicional da categoria (R$)"
                          value={group.salary_additional}
                          disabled={!canManage}
                          onSave={(v) => saveLevelSalary("group", group.id, "salary_additional", v)}
                        />
                      </div>
                    </div>
                    {positionsOfGroup(group.id).map((position: HrPosition) => (
                      <div key={position.id} className="rounded-md bg-muted/30 p-3 space-y-3">
                        <div className="flex flex-col sm:flex-row sm:items-end gap-3">
                          <div className="flex-1">
                            <p className="text-sm font-medium">Cargo: {position.name}</p>
                          </div>
                          <div className="grid grid-cols-2 gap-2 w-full sm:w-auto">
                            <MoneyField
                              label="Piso do cargo (R$)"
                              value={position.base_salary}
                              disabled={!canManage}
                              onSave={(v) =>
                                saveLevelSalary("position", position.id, "base_salary", v)
                              }
                            />
                            <MoneyField
                              label="Adicional do cargo (R$)"
                              value={position.salary_additional}
                              disabled={!canManage}
                              onSave={(v) =>
                                saveLevelSalary("position", position.id, "salary_additional", v)
                              }
                            />
                          </div>
                        </div>
                        {functionsOfPosition(position.id).map((fn: HrFunction) => (
                          <div
                            key={fn.id}
                            className="rounded-md border bg-background p-3 flex flex-col sm:flex-row sm:items-end gap-3"
                          >
                            <div className="flex-1">
                              <p className="text-sm">
                                Função: <span className="font-medium">{fn.name}</span>
                              </p>
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <MoneyField
                                label="Piso da função (R$)"
                                value={fn.base_salary}
                                disabled={!canManage}
                                onSave={(v) => saveLevelSalary("function", fn.id, "base_salary", v)}
                              />
                              <MoneyField
                                label="Adicional da função (R$)"
                                value={fn.salary_additional}
                                disabled={!canManage}
                                onSave={(v) =>
                                  saveLevelSalary("function", fn.id, "salary_additional", v)
                                }
                              />
                            </div>
                            {canManage && (
                              <Button
                                size="icon"
                                variant="ghost"
                                className="text-destructive"
                                onClick={() => deleteFunction(fn)}
                                aria-label={`Excluir ${fn.name}`}
                              >
                                <Trash2 className="w-4 h-4" />
                              </Button>
                            )}
                          </div>
                        ))}
                        {canManage && (
                          <div className="flex gap-2">
                            <Input
                              value={newFunctionName[position.id] || ""}
                              onChange={(e) =>
                                setNewFunctionName((prev) => ({
                                  ...prev,
                                  [position.id]: e.target.value,
                                }))
                              }
                              placeholder="Nova função (ex.: Cozinheiro de massas)"
                              onKeyDown={(e) => e.key === "Enter" && addFunction(position.id)}
                            />
                            <Button
                              variant="outline"
                              onClick={() => addFunction(position.id)}
                              disabled={!(newFunctionName[position.id] || "").trim()}
                            >
                              <Plus className="w-4 h-4 mr-2" />
                              Função
                            </Button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            ))}
          </CardContent>
        </Card>

        {/* 2) Horas extras */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Clock3 className="w-5 h-5" />
              Horas extras por setor
            </CardTitle>
            <CardDescription>
              Defina por setor se pode fazer hora extra e se ela é paga em dinheiro ou vai para
              banco de horas. O valor da hora extra é base ÷ jornada mensal × (1 + adicional).
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {hr.sectors.length === 0 && (
              <p className="text-sm text-muted-foreground">Nenhum setor cadastrado.</p>
            )}
            {hr.sectors.map((sector) => {
              const rule = hr.overtimeRules[sector.id] || {
                allows_overtime: true,
                pay_mode: "money" as const,
                rate_pct: 50,
              };
              return (
                <div
                  key={sector.id}
                  className="rounded-lg border p-3 flex flex-col sm:flex-row sm:items-center gap-3"
                >
                  <div className="flex-1">
                    <p className="font-medium">{sector.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {rule.allows_overtime
                        ? `Hora extra a ${100 + rule.rate_pct}% da hora normal · ${rule.pay_mode === "money" ? "paga em dinheiro" : "banco de horas"}`
                        : "Hora extra não permitida neste setor"}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="flex items-center gap-2">
                      <Switch
                        checked={rule.allows_overtime}
                        disabled={!canManage}
                        onCheckedChange={(v) => saveOvertimeRule(sector.id, { allows_overtime: v })}
                      />
                      <Label className="text-sm">Permite</Label>
                    </div>
                    <Select
                      value={rule.pay_mode}
                      disabled={!canManage || !rule.allows_overtime}
                      onValueChange={(v) =>
                        saveOvertimeRule(sector.id, { pay_mode: v as "money" | "bank" })
                      }
                    >
                      <SelectTrigger className="w-[170px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="money">Paga em dinheiro</SelectItem>
                        <SelectItem value="bank">Banco de horas</SelectItem>
                      </SelectContent>
                    </Select>
                    <div className="flex items-center gap-2">
                      <Input
                        type="number"
                        min="0"
                        max="300"
                        step="1"
                        className="w-20 h-8"
                        value={String(rule.rate_pct)}
                        disabled={!canManage || !rule.allows_overtime}
                        onChange={(e) =>
                          saveOvertimeRule(sector.id, { rate_pct: Number(e.target.value || 0) })
                        }
                      />
                      <span className="text-sm text-muted-foreground">% adicional</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>

        {/* 3) Dias de pagamento */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CalendarClock className="w-5 h-5" />
              Dias de pagamento
            </CardTitle>
            <CardDescription>
              Pagamento único no mês ou com adiantamento no meio do mês.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>Forma de pagamento</Label>
                <Select
                  value={settingsDraft.pay_mode}
                  disabled={!canManage}
                  onValueChange={(v) =>
                    setSettingsDraft((prev) => ({ ...prev, pay_mode: v as "single" | "advance" }))
                  }
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="single">Pagamento único no mês</SelectItem>
                    <SelectItem value="advance">Com adiantamento</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Dia do pagamento principal</Label>
                <Input
                  type="number"
                  min="1"
                  max="28"
                  value={settingsDraft.pay_day}
                  disabled={!canManage}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({ ...prev, pay_day: e.target.value }))
                  }
                />
              </div>
              {settingsDraft.pay_mode === "advance" && (
                <>
                  <div className="space-y-2">
                    <Label>Dia do adiantamento</Label>
                    <Input
                      type="number"
                      min="1"
                      max="28"
                      value={settingsDraft.advance_day}
                      disabled={!canManage}
                      onChange={(e) =>
                        setSettingsDraft((prev) => ({ ...prev, advance_day: e.target.value }))
                      }
                    />
                  </div>
                  <div className="space-y-2">
                    <Label>Adiantamento (% do salário)</Label>
                    <Input
                      type="number"
                      min="0"
                      max="100"
                      step="1"
                      value={settingsDraft.advance_pct}
                      disabled={!canManage}
                      onChange={(e) =>
                        setSettingsDraft((prev) => ({ ...prev, advance_pct: e.target.value }))
                      }
                    />
                  </div>
                </>
              )}
              <div className="space-y-2">
                <Label>Jornada mensal (horas, p/ hora extra)</Label>
                <Input
                  type="number"
                  min="1"
                  max="744"
                  value={settingsDraft.monthly_hours}
                  disabled={!canManage}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({ ...prev, monthly_hours: e.target.value }))
                  }
                />
                <p className="text-xs text-muted-foreground">Padrão CLT: 220h.</p>
              </div>
            </div>
            {canManage && (
              <Button onClick={savePayrollSettings} disabled={savingSettings}>
                {savingSettings ? "Salvando..." : "Salvar pagamento"}
              </Button>
            )}
          </CardContent>
        </Card>

        {/* 4) Deduções e benefícios */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Briefcase className="w-5 h-5" />
              Deduções e benefícios
            </CardTitle>
            <CardDescription>
              Tipos que a empresa aplica na folha. Percentual incide sobre o salário base ou o
              bruto; valor fixo é em reais. O cálculo automático do INSS na folha fica para o passo
              da folha de pagamento — aqui ficam os tipos configurados.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap gap-2">
              {ITEM_PRESETS.map((preset) => (
                <Button
                  key={preset.name}
                  variant="outline"
                  size="sm"
                  disabled={!canManage}
                  onClick={() => addItemType(preset)}
                >
                  <Plus className="w-4 h-4 mr-1" />
                  {preset.name}
                </Button>
              ))}
            </div>
            {hr.itemTypes.length === 0 && (
              <p className="text-sm text-muted-foreground">
                Nenhum tipo configurado. Use os atalhos acima ou crie um abaixo.
              </p>
            )}
            <div className="space-y-2">
              {hr.itemTypes.map((item) => (
                <div
                  key={item.id}
                  className="rounded-lg border p-3 flex flex-wrap items-center gap-3"
                >
                  <Badge variant={item.kind === "deduction" ? "destructive" : "secondary"}>
                    {item.kind === "deduction" ? "Desconto" : "Benefício"}
                  </Badge>
                  <span className="font-medium flex-1 min-w-[120px]">{item.name}</span>
                  {canManage ? (
                    <div className="flex items-center gap-2">
                      <Label className="text-sm text-muted-foreground">
                        {item.calc === "percent"
                          ? `% sobre ${item.applies_to === "base" ? "o base" : "o bruto"}`
                          : "R$ fixo"}
                      </Label>
                      <Input
                        type="number"
                        min="0"
                        step="0.01"
                        className="w-28"
                        value={itemValueDrafts[item.id] ?? String(item.value)}
                        onChange={(e) =>
                          setItemValueDrafts((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                        aria-label={`Valor de ${item.name}`}
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={
                          savingItemId !== null ||
                          itemValueDrafts[item.id] === undefined ||
                          Number(itemValueDrafts[item.id].replace(",", ".")) === item.value
                        }
                        onClick={() => void saveItemValue(item.id, item.name)}
                      >
                        {savingItemId === item.id ? "Salvando..." : "Salvar"}
                      </Button>
                    </div>
                  ) : (
                    <span className="text-sm text-muted-foreground">
                      {item.calc === "percent"
                        ? `${item.value}% sobre ${item.applies_to === "base" ? "o base" : "o bruto"}`
                        : `${formatBRL(item.value)} fixo`}
                    </span>
                  )}
                  <div className="flex items-center gap-2">
                    <Switch
                      checked={item.active}
                      disabled={!canManage}
                      onCheckedChange={(v) => toggleItemType(item.id, v)}
                    />
                    <Label className="text-sm">Ativo</Label>
                  </div>
                  {canManage && (
                    <Button
                      size="icon"
                      variant="ghost"
                      className="text-destructive"
                      onClick={() => deleteItemType(item.id)}
                      aria-label={`Excluir ${item.name}`}
                    >
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  )}
                </div>
              ))}
            </div>
            {canManage && (
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-6 items-end rounded-lg border p-3">
                <div className="space-y-1 lg:col-span-2">
                  <Label>Nome</Label>
                  <Input
                    value={newItem.name}
                    onChange={(e) => setNewItem((prev) => ({ ...prev, name: e.target.value }))}
                    placeholder="Ex.: Auxílio creche"
                  />
                </div>
                <div className="space-y-1">
                  <Label>Tipo</Label>
                  <Select
                    value={newItem.kind}
                    onValueChange={(v) =>
                      setNewItem((prev) => ({ ...prev, kind: v as "deduction" | "benefit" }))
                    }
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="deduction">Desconto</SelectItem>
                      <SelectItem value="benefit">Benefício</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>Cálculo</Label>
                  <Select
                    value={newItem.calc}
                    onValueChange={(v) =>
                      setNewItem((prev) => ({ ...prev, calc: v as "percent" | "fixed" }))
                    }
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="percent">Percentual (%)</SelectItem>
                      <SelectItem value="fixed">Valor fixo (R$)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>Valor</Label>
                  <Input
                    type="number"
                    min="0"
                    step="0.01"
                    value={newItem.value}
                    onChange={(e) => setNewItem((prev) => ({ ...prev, value: e.target.value }))}
                    placeholder="0"
                  />
                </div>
                <Button onClick={() => addItemType()}>
                  <Plus className="w-4 h-4 mr-2" />
                  Criar
                </Button>
              </div>
            )}
          </CardContent>
        </Card>

        {/* 5) Reservas de salário na carteira */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Wallet className="w-5 h-5" />
              Reservas de salário na carteira
            </CardTitle>
            <CardDescription>
              Os salários dos fixos viram reserva na carteira da empresa (categoria “reservado”),
              travando o valor para saque. Sincronize quando mudar salários ou o quadro de fixos.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm">
              Total mensal dos fixos ativos com salário configurado:{" "}
              <span className="font-bold">{formatBRL(monthlyTotal.total)}</span>{" "}
              <span className="text-muted-foreground">({monthlyTotal.count} colaborador(es))</span>
            </p>
            {syncResult && (
              <p className="text-sm text-muted-foreground">
                Última sincronização: {syncResult.employees_synced} salário(s), total reservado{" "}
                {formatBRL(syncResult.total_reserved)}.
              </p>
            )}
            {canManage && (
              <Button onClick={syncReserves} disabled={syncing}>
                {syncing ? "Sincronizando..." : "Sincronizar reservas na carteira"}
              </Button>
            )}
          </CardContent>
        </Card>
      </div>
    </BusinessLayout>
  );
}
