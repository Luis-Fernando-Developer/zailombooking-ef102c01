// Configurações base de RH da empresa: salários da cadeia, horas extras,
// dias de pagamento, deduções/benefícios, lista de funcionários com a
// conta do salário e reservas de salário na carteira.
// Rota: /:slug/admin/recursos-humanos/folha
// Modelo (migration 2276): bruto = base da categoria + adicionais
// nomeados da categoria, do cargo, da função e individuais. Cargo e
// função não têm piso próprio. A cadeia setor → categoria → cargo →
// função reaproveita a estrutura organizacional (2261).
import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  Banknote,
  Briefcase,
  CalendarClock,
  ChevronDown,
  ChevronUp,
  Clock3,
  Plus,
  Trash2,
  Users,
  Wallet,
} from "lucide-react";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { HrTabs } from "@/components/business/HrTabs";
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
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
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
import {
  ADDITIONAL_SCOPE_LABEL,
  additionalsForEmployee,
  currentInssBrackets,
  formatBRL,
  formatRegistration,
  inssProgressive,
  payrollItemAmount,
  roundMoney,
  salaryBreakdown,
  type HrAdditionalScope,
  type HrInssBracket,
  type HrInssResult,
  type HrSalaryAdditional,
} from "@/lib/hrSalary";
import { summarizeCommissions, type CommissionEntry } from "@/lib/serviceCommission";
import { findPartnerForEmployee, shouldShowFixedSalary, type PartnerIdentityLike } from "@/lib/peopleRoles";

interface Company {
  id: string;
  name: string;
  slug: string;
  owner_email?: string | null;
}
interface PayrollEmployee {
  id: string;
  name: string;
  role?: string | null;
  employee_type: string;
  is_active: boolean | null;
  termination_effective_date: string | null;
  org_group_id: string | null;
  org_position_id: string | null;
  org_function_id: string | null;
  base_salary_override: number | null;
  avatar_url: string | null;
  registration_number: number | null;
  email?: string | null;
  user_id?: string | null;
}

/** Campo de dinheiro que salva ao sair do campo (onBlur), travando enquanto salva. */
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
    if (saving) return;
    const parsed = text.trim() === "" ? null : Number(text.replace(",", "."));
    if (parsed !== null && (!Number.isFinite(parsed) || parsed < 0)) return;
    if (parsed === value) return;
    setSaving(true);
    await onSave(parsed);
    setSaving(false);
  };
  return (
    <div className="max-w-full space-y-1">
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
        className="h-9"
      />
    </div>
  );
}

const SCOPE_NOUN: Record<HrAdditionalScope, string> = {
  group: "da categoria",
  position: "do cargo",
  function: "da função",
  employee: "individual",
};

/**
 * Editor dos adicionais nomeados de um nível (categoria/cargo/função)
 * ou de um funcionário: lista com valor editável, ativar/desativar,
 * excluir com confirmação e formulário para adicionar outro.
 */
function AdditionalsEditor({
  companyId,
  scope,
  scopeId,
  additionals,
  canManage,
  onChanged,
}: {
  companyId: string;
  scope: HrAdditionalScope;
  scopeId: string;
  additionals: HrSalaryAdditional[];
  canManage: boolean;
  onChanged: () => void;
}) {
  const { toast } = useToast();
  const [newName, setNewName] = useState("");
  const [newValue, setNewValue] = useState("");
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<HrSalaryAdditional | null>(null);
  const [deleting, setDeleting] = useState(false);

  const mine = additionals
    .filter((a) => a.scope === scope && a.scope_id === scopeId)
    .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));

  const add = async () => {
    if (adding) return;
    const name = newName.trim();
    const value = Number(newValue.replace(",", "."));
    if (!name || !Number.isFinite(value) || value < 0) {
      toast({
        title: "Informe nome e valor do adicional",
        description: "Ex.: Adicional de função, R$ 257,00.",
        variant: "destructive",
      });
      return;
    }
    setAdding(true);
    const { error } = await supabase.from("hr_salary_additionals").insert({
      company_id: companyId,
      scope,
      scope_id: scopeId,
      name,
      value,
      active: true,
      position: mine.length,
    });
    setAdding(false);
    if (error) {
      toast({
        title: "Não foi possível adicionar",
        description: error.message,
        variant: "destructive",
      });
      return;
    }
    setNewName("");
    setNewValue("");
    toast({ title: "Adicional criado", description: `${name} entra na conta do salário.` });
    onChanged();
  };

  const saveValue = async (additional: HrSalaryAdditional, value: number | null) => {
    if (value === null) {
      toast({
        title: "Valor inválido",
        description: "Informe um valor maior ou igual a zero, ou exclua o adicional.",
        variant: "destructive",
      });
      onChanged();
      return;
    }
    const { error } = await supabase
      .from("hr_salary_additionals")
      .update({ value, updated_at: new Date().toISOString() })
      .eq("id", additional.id);
    if (error)
      toast({
        title: "Não foi possível salvar o valor",
        description: error.message,
        variant: "destructive",
      });
    else {
      toast({ title: "Adicional atualizado" });
      onChanged();
    }
  };

  const toggle = async (additional: HrSalaryAdditional, active: boolean) => {
    if (busyId) return;
    setBusyId(additional.id);
    const { error } = await supabase
      .from("hr_salary_additionals")
      .update({ active, updated_at: new Date().toISOString() })
      .eq("id", additional.id);
    setBusyId(null);
    if (error)
      toast({
        title: "Não foi possível atualizar",
        description: error.message,
        variant: "destructive",
      });
    else onChanged();
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    const { error } = await supabase
      .from("hr_salary_additionals")
      .delete()
      .eq("id", deleteTarget.id);
    setDeleting(false);
    if (error) {
      toast({
        title: "Não foi possível excluir",
        description: error.message,
        variant: "destructive",
      });
      return;
    }
    toast({ title: `Adicional "${deleteTarget.name}" excluído` });
    setDeleteTarget(null);
    onChanged();
  };

  return (
    <div className="space-y-2">
      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        Adicionais {SCOPE_NOUN[scope]}
        {mine.length > 0 && (
          <span className="normal-case font-normal">
            {" "}
            · total ativo {formatBRL(mine.filter((a) => a.active).reduce((s, a) => s + a.value, 0))}
          </span>
        )}
      </p>
      {mine.length === 0 && (
        <p className="text-sm text-muted-foreground">Nenhum adicional {SCOPE_NOUN[scope]}.</p>
      )}
      {mine.map((additional) => (
        <div
          key={additional.id}
          className="rounded-md border bg-background p-2 flex flex-wrap items-end gap-2"
        >
          <div className="min-w-0 flex-1 basis-[140px]">
            <p className="text-sm font-medium">{additional.name}</p>
            {!additional.active && <p className="text-xs text-muted-foreground">desativado</p>}
          </div>
          {canManage ? (
            <div className="w-28 max-w-full sm:w-32">
              <MoneyField
                label="Valor (R$)"
                value={additional.value}
                onSave={(v) => saveValue(additional, v)}
              />
            </div>
          ) : (
            <span className="text-sm">{formatBRL(additional.value)}</span>
          )}
          {canManage && (
            <>
              <div className="flex items-center gap-2 pb-1 [&>button]:shrink-0">
                <Switch
                  checked={additional.active}
                  disabled={busyId !== null}
                  onCheckedChange={(v) => void toggle(additional, v)}
                  aria-label={`Ativar ${additional.name}`}
                />
                <Label className="text-sm">Ativo</Label>
              </div>
              <Button
                size="icon"
                variant="ghost"
                className="text-destructive"
                disabled={busyId !== null || deleting}
                onClick={() => setDeleteTarget(additional)}
                aria-label={`Excluir adicional ${additional.name}`}
              >
                <Trash2 className="w-4 h-4" />
              </Button>
            </>
          )}
        </div>
      ))}
      {canManage && (
        <div className="flex flex-wrap gap-2 items-end">
          <div className="space-y-1 min-w-0 flex-1 basis-[160px]">
            <Label className="text-xs text-muted-foreground">Nome do novo adicional</Label>
            <Input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Ex.: Adicional de função"
              onKeyDown={(e) => e.key === "Enter" && void add()}
            />
          </div>
          <div className="w-28 max-w-full space-y-1 sm:w-32">
            <Label className="text-xs text-muted-foreground">Valor (R$)</Label>
            <Input
              type="number"
              min="0"
              step="0.01"
              inputMode="decimal"
              value={newValue}
              onChange={(e) => setNewValue(e.target.value)}
              placeholder="0,00"
              onKeyDown={(e) => e.key === "Enter" && void add()}
            />
          </div>
          <Button
            variant="outline"
            onClick={() => void add()}
            disabled={adding || !newName.trim() || newValue.trim() === ""}
          >
            <Plus className="w-4 h-4 mr-2" />
            {adding ? "Adicionando..." : "Adicionar"}
          </Button>
        </div>
      )}
      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir o adicional "{deleteTarget?.name}"?</AlertDialogTitle>
            <AlertDialogDescription>
              Ele sai da conta do salário de todos os colaboradores deste nível
              {scope === "employee" ? " (só deste funcionário)" : ""} e da reserva na carteira na
              próxima sincronização. Essa exclusão não pode ser desfeita.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleting}
              onClick={(e) => {
                e.preventDefault();
                void confirmDelete();
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleting ? "Excluindo..." : "Excluir"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

const ITEM_PRESETS: Array<{
  name: string;
  kind: "deduction" | "benefit";
  calc: "percent" | "fixed" | "inss";
  value: number;
  applies_to: "base" | "gross";
}> = [
  // INSS não é percentual fixo: é a tabela progressiva do governo
  // sobre o bruto, calculada por funcionário (migration 2277).
  { name: "INSS", kind: "deduction", calc: "inss", value: 0, applies_to: "gross" },
  { name: "Vale Transporte", kind: "deduction", calc: "percent", value: 6, applies_to: "base" },
  { name: "Vale Alimentação", kind: "benefit", calc: "fixed", value: 0, applies_to: "base" },
];

const initials = (name: string) =>
  name
    .split(" ")
    .map((n) => n[0])
    .filter(Boolean)
    .join("")
    .toUpperCase()
    .slice(0, 2);

export default function HrPayrollSettings() {
  const { slug } = useParams<{ slug: string }>();
  const { toast } = useToast();
  const [company, setCompany] = useState<Company | null>(null);
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [userRole, setUserRole] = useState("employee");
  const [loading, setLoading] = useState(true);
  const [employees, setEmployees] = useState<PayrollEmployee[]>([]);
  const [partners, setPartners] = useState<PartnerIdentityLike[]>([]);
  const [monthCommissions, setMonthCommissions] = useState<CommissionEntry[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<{
    employees_synced: number;
    total_reserved: number;
  } | null>(null);
  const [newFunctionName, setNewFunctionName] = useState<Record<string, string>>({});
  const [addingFunctionId, setAddingFunctionId] = useState<string | null>(null);
  const [deleteFunctionTarget, setDeleteFunctionTarget] = useState<{
    fn: HrFunction;
    blockedReason: string | null;
  } | null>(null);
  const [deletingFunction, setDeletingFunction] = useState(false);
  const [expandedEmployees, setExpandedEmployees] = useState<Set<string>>(new Set());
  const [newItem, setNewItem] = useState({
    name: "",
    kind: "deduction" as "deduction" | "benefit",
    calc: "percent" as "percent" | "fixed" | "inss",
    value: "",
    applies_to: "base" as "base" | "gross",
  });
  // Valor editável de cada tipo já criado (ex.: Vale Alimentação nasce
  // do atalho com R$ 0,00 e precisa poder ser configurado na lista).
  const [itemValueDrafts, setItemValueDrafts] = useState<Record<string, string>>({});
  const [savingItemId, setSavingItemId] = useState<string | null>(null);
  const [addingItemKey, setAddingItemKey] = useState<string | null>(null);
  const [togglingItemId, setTogglingItemId] = useState<string | null>(null);
  const [deleteItemTarget, setDeleteItemTarget] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [deletingItem, setDeletingItem] = useState(false);
  // Editor da tabela do INSS: ano em edição e rascunho das faixas.
  const [inssYear, setInssYear] = useState<number | null>(null);
  const [inssDraft, setInssDraft] = useState<Array<{
    salary_from: string;
    salary_to: string;
    rate: string;
  }> | null>(null);
  const [newInssYear, setNewInssYear] = useState("");
  const [savingInss, setSavingInss] = useState(false);
  const [confirmInssSave, setConfirmInssSave] = useState(false);
  const [seedingInss, setSeedingInss] = useState(false);
  const [busySectorId, setBusySectorId] = useState<string | null>(null);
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

  const loadEmployees = async (companyId: string) => {
    const now = new Date();
    const monthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
    await supabase.rpc("completion_process_due", { p_company: companyId });
    const { data: commissionRows } = await supabase
      .from("hr_service_commissions")
      .select("employee_id,service_date,amount,status,mode,rule_value")
      .eq("company_id", companyId).eq("status", "active")
      .gte("service_date", monthStart);
    setMonthCommissions(((commissionRows || []) as CommissionEntry[]).map((c) => ({
      ...c, amount: Number(c.amount), rule_value: c.rule_value == null ? null : Number(c.rule_value),
    })));
    const partnersRes = await (supabase as any)
      .from("company_partners")
      .select("id,employee_id,user_id,email,partner_kind,active")
      .eq("company_id", companyId)
      .eq("active", true);
    setPartners(partnersRes.error ? [] : ((partnersRes.data || []) as PartnerIdentityLike[]));
    const baseColumns =
      "id,name,role,employee_type,is_active,termination_effective_date,org_group_id,org_position_id,org_function_id,base_salary_override,avatar_url,email,user_id";
    // Matrícula só existe depois da migration 2276; sem ela, carrega
    // sem o número em vez de quebrar a tela.
    const full = await supabase
      .from("employees")
      .select(`${baseColumns},registration_number`)
      .eq("company_id", companyId)
      .order("name");
    if (!full.error) {
      setEmployees((full.data || []) as PayrollEmployee[]);
      return;
    }
    const lite = await supabase
      .from("employees")
      .select(baseColumns)
      .eq("company_id", companyId)
      .order("name");
    setEmployees(
      ((lite.data || []) as Array<Omit<PayrollEmployee, "registration_number">>).map((e) => ({
        ...e,
        registration_number: null,
      })),
    );
  };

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
      await loadEmployees(companyData.id);
    } catch (error) {
      console.error("Erro ao carregar configurações de RH:", error);
    } finally {
      setLoading(false);
    }
  };

  const reloadAll = () => {
    hr.reload();
    if (company) void loadEmployees(company.id);
  };

  // Conta de cada colaborador ativo: mesma elegibilidade e fórmula do
  // hr_sync_salary_reserves (fixo ativo, sem desligamento vencido,
  // reserva = bruto). Autônomos aparecem separados e não entram.
  const employeeRows = useMemo(() => {
    const today = new Date().toISOString().slice(0, 10);
    return employees
      .filter((emp) => emp.is_active !== false)
      .filter((emp) => !emp.termination_effective_date || emp.termination_effective_date >= today)
      .map((emp) => {
        const group = hr.groups.find((g) => g.id === emp.org_group_id) ?? null;
        const position = hr.positions.find((p) => p.id === emp.org_position_id) ?? null;
        const fn = hr.functions.find((f) => f.id === emp.org_function_id) ?? null;
        const breakdown = salaryBreakdown({
          categoryBase: group?.base_salary,
          baseSalaryOverride: emp.base_salary_override,
          additionals: additionalsForEmployee(hr.additionals, emp),
        });
        const itemLines: Array<{
          item: (typeof hr.itemTypes)[number];
          amount: number | null;
          inss: HrInssResult | null;
        }> =
          breakdown.gross !== null && breakdown.base !== null
            ? hr.itemTypes
                .filter((item) => item.active)
                .map((item) => {
                  if (item.calc === "inss") {
                    const inss = inssProgressive(
                      breakdown.gross,
                      currentInssBrackets(hr.inssBrackets),
                    );
                    return { item, amount: inss ? inss.amount : null, inss };
                  }
                  return {
                    item,
                    amount: payrollItemAmount(
                      item.calc,
                      item.value,
                      item.applies_to === "base" ? breakdown.base! : breakdown.gross!,
                    ),
                    inss: null,
                  };
                })
            : [];
        // Sem a tabela do INSS carregada, o líquido fica sem número:
        // mostrar aviso é melhor que desconto errado.
        const netBlockedByInss = itemLines.some((line) => line.amount === null);
        const netEstimate =
          breakdown.gross !== null && !netBlockedByInss
            ? roundMoney(
                breakdown.gross +
                  itemLines.reduce(
                    (sum, line) =>
                      sum +
                      (line.item.kind === "benefit" ? line.amount! : -line.amount!),
                    0,
                  ),
              )
            : null;
        const noReserveReason =
          breakdown.gross !== null && breakdown.gross > 0
            ? null
            : breakdown.baseSource === "none"
              ? group
                ? `a categoria "${group.name}" está sem base salarial definida`
                : "sem categoria vinculada e sem valor próprio"
              : "a base está zerada";
        const commission = summarizeCommissions(
          monthCommissions.filter((c) => c.employee_id === emp.id),
        );
        return {
          commission,
          employee: emp,
          group,
          position,
          fn,
          breakdown,
          itemLines,
          netEstimate,
          netBlockedByInss,
          noReserveReason,
        };
      });
  }, [
    employees,
    hr.groups,
    hr.positions,
    hr.functions,
    hr.additionals,
    hr.itemTypes,
    hr.inssBrackets,
    monthCommissions,
  ]);

  // Dono/socio/investidor nao entra na reserva nem na folha de fixos
  // (mesma regra do hr_sync_salary_reserves, migration 2327).
  const fixedRows = employeeRows.filter((row) =>
    shouldShowFixedSalary(row.employee, findPartnerForEmployee(row.employee, partners)),
  );
  const autonomousRows = employeeRows.filter(
    (row) =>
      row.employee.employee_type !== "fixo" &&
      !findPartnerForEmployee(row.employee, partners),
  );
  const monthlyTotal = useMemo(() => {
    let total = 0;
    let count = 0;
    for (const row of fixedRows) {
      const gross = row.breakdown.gross;
      if (gross !== null && gross > 0) {
        total += gross;
        count += 1;
      }
    }
    return { total: roundMoney(total), count };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [employeeRows]);

  const saveCategoryBase = async (groupId: string, value: number | null) => {
    const { error } = await supabase
      .from("company_groups")
      .update({ base_salary: value })
      .eq("id", groupId);
    if (error) {
      toast({
        title: "Não foi possível salvar",
        description: error.message,
        variant: "destructive",
      });
    } else {
      toast({ title: "Base da categoria salva" });
      hr.reload();
    }
  };

  const addFunction = async (positionId: string) => {
    const name = (newFunctionName[positionId] || "").trim();
    if (!company || !name || addingFunctionId) return;
    setAddingFunctionId(positionId);
    const { error } = await supabase.from("company_group_position_functions").insert({
      company_id: company.id,
      position_id: positionId,
      name,
    });
    setAddingFunctionId(null);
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
      description: "Ela já aparece na Estrutura Organizacional. Defina os adicionais dela abaixo.",
    });
    hr.reload();
  };

  const askDeleteFunction = (fn: HrFunction) => {
    const employeeCount = employees.filter((e) => e.org_function_id === fn.id).length;
    setDeleteFunctionTarget({
      fn,
      blockedReason:
        employeeCount > 0
          ? `A função "${fn.name}" ainda tem ${employeeCount} colaborador(es) vinculado(s). Mova os colaboradores para outra função ou desvincule em Colaboradores/Estrutura Organizacional antes de excluir.`
          : null,
    });
  };

  const confirmDeleteFunction = async () => {
    if (!company || !deleteFunctionTarget || deleteFunctionTarget.blockedReason) return;
    if (deletingFunction) return;
    setDeletingFunction(true);
    const { error } = await supabase.rpc("org_delete_group_position_function", {
      _company_id: company.id,
      _function_id: deleteFunctionTarget.fn.id,
    });
    setDeletingFunction(false);
    if (error) {
      toast({
        title: "Não foi possível excluir a função",
        description: error.message,
        variant: "destructive",
      });
      return;
    }
    toast({ title: `Função "${deleteFunctionTarget.fn.name}" excluída` });
    setDeleteFunctionTarget(null);
    reloadAll();
  };

  const saveOvertimeRule = async (
    sectorId: string,
    patch: { allows_overtime?: boolean; pay_mode?: "money" | "bank"; rate_pct?: number },
  ) => {
    if (!company || busySectorId) return;
    const current = hr.overtimeRules[sectorId] || {
      allows_overtime: true,
      pay_mode: "money" as const,
      rate_pct: 50,
    };
    const next = { ...current, ...patch };
    setBusySectorId(sectorId);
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
    setBusySectorId(null);
    if (error)
      toast({
        title: "Não foi possível salvar a regra",
        description: error.message,
        variant: "destructive",
      });
    else hr.reload();
  };

  const savePayrollSettings = async () => {
    if (!company || savingSettings) return;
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
    if (!company || addingItemKey) return;
    const key = preset ? preset.name : "new";
    const item = preset || {
      name: newItem.name.trim(),
      kind: newItem.kind,
      calc: newItem.calc,
      // INSS progressivo não tem valor próprio: a conta vem das faixas.
      value: newItem.calc === "inss" ? 0 : Number(newItem.value || 0),
      applies_to: newItem.calc === "inss" ? ("gross" as const) : newItem.applies_to,
    };
    if (!item.name) {
      toast({
        title: "Informe o nome",
        description: "Ex.: INSS, Vale Transporte, Vale Alimentação.",
        variant: "destructive",
      });
      return;
    }
    setAddingItemKey(key);
    const { error } = await supabase.from("company_payroll_item_types").insert({
      company_id: company.id,
      name: item.name,
      kind: item.kind,
      calc: item.calc,
      value: item.value,
      applies_to: item.applies_to,
      active: true,
    });
    setAddingItemKey(null);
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

  const confirmDeleteItemType = async () => {
    if (!deleteItemTarget || deletingItem) return;
    setDeletingItem(true);
    const { error } = await supabase
      .from("company_payroll_item_types")
      .delete()
      .eq("id", deleteItemTarget.id);
    setDeletingItem(false);
    if (error)
      toast({
        title: "Não foi possível excluir",
        description: error.message,
        variant: "destructive",
      });
    else {
      toast({ title: `"${deleteItemTarget.name}" excluído` });
      setDeleteItemTarget(null);
      hr.reload();
    }
  };

  const toggleItemType = async (id: string, active: boolean) => {
    if (togglingItemId) return;
    setTogglingItemId(id);
    const { error } = await supabase
      .from("company_payroll_item_types")
      .update({ active })
      .eq("id", id);
    setTogglingItemId(null);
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


  // ---- Tabela progressiva do INSS (faixas no banco, migration 2277) ----
  const INSS_2026_TEMPLATE: HrInssBracket[] = [
    { competence_year: 2026, bracket_order: 1, salary_from: 0, salary_to: 1621.0, rate: 7.5 },
    { competence_year: 2026, bracket_order: 2, salary_from: 1621.01, salary_to: 2902.84, rate: 9 },
    { competence_year: 2026, bracket_order: 3, salary_from: 2902.85, salary_to: 4354.27, rate: 12 },
    { competence_year: 2026, bracket_order: 4, salary_from: 4354.28, salary_to: 8475.55, rate: 14 },
  ];

  const inssYears = Array.from(new Set(hr.inssBrackets.map((b) => b.competence_year))).sort(
    (a, b) => b - a,
  );
  const inssCurrent = currentInssBrackets(hr.inssBrackets);
  const inssCurrentYear = inssCurrent[0]?.competence_year ?? null;
  // Aviso de virada de ano dentro do próprio painel: o governo
  // atualiza as faixas todo ano em janeiro; sem tabela do ano
  // corrente, o dono vê o alerta e cadastra ele mesmo.
  const inssCalendarYear = new Date().getFullYear();
  const inssMissingCurrentYear =
    hr.inssReady && hr.inssBrackets.length > 0 && !inssYears.includes(inssCalendarYear);
  const inssUsingPreviousYear =
    inssCurrentYear !== null && inssCurrentYear < inssCalendarYear;
  const scrollToInssEditor = () => {
    document
      .getElementById("inss-brackets-editor")
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const startInssCurrentYear = () => {
    const base = inssCurrent.length > 0 ? inssCurrent : INSS_2026_TEMPLATE;
    setInssYear(inssCalendarYear);
    setInssDraft(
      base.map((b) => ({
        salary_from: String(b.salary_from),
        salary_to: String(b.salary_to),
        rate: String(b.rate),
      })),
    );
    scrollToInssEditor();
  };
  const inssEditingYear = inssYear ?? inssCurrentYear ?? inssYears[0] ?? null;
  const inssRows =
    inssDraft ??
    hr.inssBrackets
      .filter((b) => b.competence_year === inssEditingYear)
      .sort((a, b) => a.bracket_order - b.bracket_order)
      .map((b) => ({
        salary_from: String(b.salary_from),
        salary_to: String(b.salary_to),
        rate: String(b.rate),
      }));

  const seedInss2026 = async () => {
    if (!company || seedingInss) return;
    setSeedingInss(true);
    const { error } = await supabase.from("hr_inss_brackets").upsert(INSS_2026_TEMPLATE, {
      onConflict: "competence_year,bracket_order",
      ignoreDuplicates: true,
    });
    setSeedingInss(false);
    if (error) {
      toast({
        title: "Não foi possível cadastrar a tabela do INSS",
        description: error.message,
        variant: "destructive",
      });
      return;
    }
    toast({ title: "Tabela do INSS de 2026 cadastrada" });
    hr.reload();
  };

  const startNewInssYear = () => {
    const year = Number(newInssYear);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      toast({ title: "Informe o ano da nova tabela", variant: "destructive" });
      return;
    }
    if (inssYears.includes(year)) {
      toast({
        title: `A tabela de ${year} já existe`,
        description: "Selecione o ano acima para editar as faixas dele.",
        variant: "destructive",
      });
      return;
    }
    const base = inssCurrent.length > 0 ? inssCurrent : INSS_2026_TEMPLATE;
    setInssYear(year);
    setInssDraft(
      base.map((b) => ({
        salary_from: String(b.salary_from),
        salary_to: String(b.salary_to),
        rate: String(b.rate),
      })),
    );
    setNewInssYear("");
    toast({
      title: `Nova tabela de ${year}`,
      description: "Ajuste as faixas copiadas e salve. Ela só vale a partir desse ano.",
    });
  };

  const parseInssDraft = () => {
    const rows = inssRows.map((row, index) => ({
      bracket_order: index + 1,
      salary_from: Number(row.salary_from.replace(",", ".")),
      salary_to: Number(row.salary_to.replace(",", ".")),
      rate: Number(row.rate.replace(",", ".")),
    }));
    const invalid =
      rows.length === 0 ||
      rows.some(
        (row, index) =>
          !Number.isFinite(row.salary_from) ||
          !Number.isFinite(row.salary_to) ||
          !Number.isFinite(row.rate) ||
          row.salary_from < 0 ||
          row.salary_to <= row.salary_from ||
          row.rate < 0 ||
          row.rate > 100 ||
          (index > 0 && row.salary_to <= rows[index - 1].salary_to),
      );
    return invalid ? null : rows;
  };

  const saveInssBrackets = async () => {
    if (!company || savingInss || inssEditingYear === null) return;
    const rows = parseInssDraft();
    if (!rows) {
      toast({
        title: "Faixas inválidas",
        description:
          "Confira os valores: cada faixa precisa de teto maior que o início, tetos em ordem crescente e alíquota entre 0% e 100%.",
        variant: "destructive",
      });
      setConfirmInssSave(false);
      return;
    }
    setSavingInss(true);
    const { error } = await supabase.from("hr_inss_brackets").upsert(
      rows.map((row) => ({
        competence_year: inssEditingYear,
        ...row,
        updated_at: new Date().toISOString(),
      })),
      { onConflict: "competence_year,bracket_order" },
    );
    // Faixas removidas no editor saem do banco também.
    const { error: deleteError } = error
      ? { error: null }
      : await supabase
          .from("hr_inss_brackets")
          .delete()
          .eq("competence_year", inssEditingYear)
          .gt("bracket_order", rows.length);
    setSavingInss(false);
    setConfirmInssSave(false);
    const finalError = error || deleteError;
    if (finalError) {
      toast({
        title: "Não foi possível salvar a tabela do INSS",
        description: finalError.message,
        variant: "destructive",
      });
      return;
    }
    toast({
      title: `Tabela do INSS de ${inssEditingYear} salva`,
      description: "O líquido estimado já usa as faixas novas.",
    });
    setInssDraft(null);
    hr.reload();
  };


  const inssYearAlert = inssMissingCurrentYear ? (
    <div className="rounded-lg border border-amber-500/60 bg-amber-500/10 p-2.5 sm:p-3 space-y-2">
      <p className="text-sm font-medium text-amber-700">
        A tabela do INSS de {inssCalendarYear} ainda não foi cadastrada.
      </p>
      <p className="text-sm text-muted-foreground">
        O governo atualiza as faixas todo ano, em janeiro. Enquanto a tabela de{" "}
        {inssCalendarYear} não for cadastrada, o desconto continua usando a tabela de{" "}
        {inssCurrentYear ?? "ano anterior"} e o líquido pode ficar diferente do desconto real.
        Confira os valores na{" "}
        <a
          href="https://www.gov.br/inss/pt-br/direitos-e-deveres/inscricao-e-contribuicao/tabela-de-contribuicao-mensal"
          target="_blank"
          rel="noreferrer"
          className="underline font-medium"
        >
          tabela oficial do INSS
        </a>{" "}
        e cadastre as faixas novas aqui mesmo. A tabela é única para todas as empresas:
        atualizar uma vez vale para todas.
      </p>
      {canManage && (
        <Button size="sm" variant="outline" onClick={startInssCurrentYear}>
          Cadastrar tabela de {inssCalendarYear}
        </Button>
      )}
    </div>
  ) : null;

  const syncReserves = async () => {
    if (!company || syncing) return;
    setSyncing(true);
    const { data, error } = await supabase.rpc("hr_sync_salary_reserves", {
      p_company_id: company.id,
    });
    // Ferias acumuladas entram na mesma sincronizacao (2405).
    if (!error) {
      await (supabase as any).rpc("hr_sync_vacation_reserves", { p_company_id: company.id });
    }
    setSyncing(false);
    if (error) {
      console.error("hr_sync_salary_reserves:", error);
      toast({
        title: "Não foi possível sincronizar",
        description: /permission|permiss/i.test(error.message)
          ? "Sem permissão para sincronizar as reservas de salário."
          : "A sincronização das reservas falhou no servidor. Tente de novo; se continuar, avise o suporte.",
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
            <CardHeader className="px-4 sm:px-6">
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
  const toggleExpanded = (employeeId: string) =>
    setExpandedEmployees((prev) => {
      const next = new Set(prev);
      if (next.has(employeeId)) next.delete(employeeId);
      else next.add(employeeId);
      return next;
    });

  return (
    <BusinessLayout
      companySlug={company.slug}
      companyName={company.name}
      companyId={company.id}
      userRole={isAdministrator ? "owner" : userRole}
      currentUser={currentUser}
    >
      <div className="p-4 sm:p-6 lg:px-10 w-full space-y-6">
        <HrTabs companySlug={company.slug} companyId={company.id} currentUser={currentUser} isAdministrator={isAdministrator} />
        <div>
          <h1 className="text-2xl font-bold text-gradient sm:text-3xl">Folha / Salários</h1>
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
        {hr.salaryReady && !hr.additionalsReady && (
          <Card className="border-amber-500/50">
            <CardContent className="p-4 text-sm text-amber-700">
              A migration 2276 ainda não foi aplicada no banco — os adicionais nomeados e a
              matrícula ficam indisponíveis até aplicá-la no SQL Editor do Supabase. Por enquanto a
              conta mostra só a base da categoria.
            </CardContent>
          </Card>
        )}

        {/* 1) Salários da cadeia */}
        <Card>
          <CardHeader className="px-4 sm:px-6">
            <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
              <Banknote className="w-5 h-5" />
              Salários da cadeia
            </CardTitle>
            <CardDescription>
              A categoria tem o salário base; cargo e função só complementam com adicionais
              nomeados. Bruto = base da categoria + adicionais da categoria, do cargo, da função e
              individuais do funcionário. Ex.: categoria R$ 1.800 + cargo R$ 200 + função R$ 500 =
              R$ 2.500. Setores, categorias e cargos são criados em Estrutura organizacional;
              função criada aqui aparece lá, e vice-versa.
            </CardDescription>
          </CardHeader>
          <CardContent className="px-4 sm:px-6 space-y-6">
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
                  <div key={group.id} className="rounded-lg border p-2.5 sm:p-3 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-end gap-3">
                      <div className="flex-1">
                        <p className="font-medium">Categoria: {group.name}</p>
                        <p className="text-xs text-muted-foreground">
                          Todos desta categoria partem desta base.
                        </p>
                      </div>
                      <div className="w-full sm:w-44">
                        <MoneyField
                          label="Base da categoria (R$)"
                          value={group.base_salary}
                          disabled={!canManage}
                          onSave={(v) => saveCategoryBase(group.id, v)}
                        />
                      </div>
                    </div>
                    <AdditionalsEditor
                      companyId={company.id}
                      scope="group"
                      scopeId={group.id}
                      additionals={hr.additionals}
                      canManage={canManage && hr.additionalsReady}
                      onChanged={hr.reload}
                    />
                    {positionsOfGroup(group.id).map((position: HrPosition) => (
                      <div key={position.id} className="rounded-md bg-muted/30 p-2.5 sm:p-3 space-y-3">
                        <p className="text-sm font-medium">Cargo: {position.name}</p>
                        <AdditionalsEditor
                          companyId={company.id}
                          scope="position"
                          scopeId={position.id}
                          additionals={hr.additionals}
                          canManage={canManage && hr.additionalsReady}
                          onChanged={hr.reload}
                        />
                        {functionsOfPosition(position.id).map((fn: HrFunction) => (
                          <div key={fn.id} className="rounded-md border bg-background p-2.5 sm:p-3 space-y-3">
                            <div className="flex items-center justify-between gap-2">
                              <p className="min-w-0 break-words text-sm">
                                Função: <span className="font-medium">{fn.name}</span>
                              </p>
                              {canManage && (
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  className="text-destructive shrink-0"
                                  disabled={deletingFunction}
                                  onClick={() => askDeleteFunction(fn)}
                                  aria-label={`Excluir função ${fn.name}`}
                                >
                                  <Trash2 className="w-4 h-4" />
                                </Button>
                              )}
                            </div>
                            <AdditionalsEditor
                              companyId={company.id}
                              scope="function"
                              scopeId={fn.id}
                              additionals={hr.additionals}
                              canManage={canManage && hr.additionalsReady}
                              onChanged={hr.reload}
                            />
                          </div>
                        ))}
                        {canManage && (
                          <div className="flex gap-2 [&>button]:shrink-0">
                            <Input
                              value={newFunctionName[position.id] || ""}
                              onChange={(e) =>
                                setNewFunctionName((prev) => ({
                                  ...prev,
                                  [position.id]: e.target.value,
                                }))
                              }
                              className="min-w-0 flex-1"
                              placeholder="Nova função (ex.: Cozinheiro de massas)"
                              onKeyDown={(e) => e.key === "Enter" && void addFunction(position.id)}
                            />
                            <Button
                              variant="outline"
                              onClick={() => void addFunction(position.id)}
                              disabled={
                                addingFunctionId !== null ||
                                !(newFunctionName[position.id] || "").trim()
                              }
                            >
                              <Plus className="w-4 h-4 mr-2" />
                              {addingFunctionId === position.id ? "Criando..." : "Função"}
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
          <CardHeader className="px-4 sm:px-6">
            <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
              <Clock3 className="w-5 h-5" />
              Horas extras por setor
            </CardTitle>
            <CardDescription>
              Defina por setor se pode fazer hora extra e se ela é paga em dinheiro ou vai para
              banco de horas. O valor da hora extra é bruto ÷ jornada mensal × (1 + adicional).
            </CardDescription>
          </CardHeader>
          <CardContent className="px-4 sm:px-6 space-y-4">
            {hr.sectors.length === 0 && (
              <p className="text-sm text-muted-foreground">Nenhum setor cadastrado.</p>
            )}
            {hr.sectors.map((sector) => {
              const rule = hr.overtimeRules[sector.id] || {
                allows_overtime: true,
                pay_mode: "money" as const,
                rate_pct: 50,
              };
              const busy = busySectorId === sector.id;
              return (
                <div
                  key={sector.id}
                  className="rounded-lg border p-2.5 sm:p-3 flex flex-col sm:flex-row sm:items-center gap-3"
                >
                  <div className="flex-1">
                    <p className="font-medium">{sector.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {rule.allows_overtime
                        ? `Hora extra a ${100 + rule.rate_pct}% da hora normal · ${rule.pay_mode === "money" ? "paga em dinheiro" : "banco de horas"}`
                        : "Hora extra não permitida neste setor"}
                    </p>
                  </div>
                  <div className="flex max-w-full flex-wrap items-center gap-3">
                    <div className="flex items-center gap-2 [&>button]:shrink-0">
                      <Switch
                        checked={rule.allows_overtime}
                        disabled={!canManage || busySectorId !== null}
                        onCheckedChange={(v) =>
                          void saveOvertimeRule(sector.id, { allows_overtime: v })
                        }
                      />
                      <Label className="text-sm">Permite</Label>
                    </div>
                    <Select
                      value={rule.pay_mode}
                      disabled={!canManage || !rule.allows_overtime || busySectorId !== null}
                      onValueChange={(v) =>
                        void saveOvertimeRule(sector.id, { pay_mode: v as "money" | "bank" })
                      }
                    >
                      <SelectTrigger className="w-[170px] max-w-full">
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
                        className="w-20 h-9"
                        defaultValue={String(rule.rate_pct)}
                        key={`${sector.id}-${rule.rate_pct}`}
                        disabled={!canManage || !rule.allows_overtime || busy}
                        onBlur={(e) => {
                          const rate = Number(e.target.value || 0);
                          if (rate !== rule.rate_pct)
                            void saveOvertimeRule(sector.id, { rate_pct: rate });
                        }}
                        aria-label={`Percentual de hora extra de ${sector.name}`}
                      />
                      <span className="text-sm text-muted-foreground">% adicional</span>
                    </div>
                    {busy && <span className="text-xs text-muted-foreground">Salvando...</span>}
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>

        {/* 3) Dias de pagamento */}
        <Card>
          <CardHeader className="px-4 sm:px-6">
            <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
              <CalendarClock className="w-5 h-5" />
              Dias de pagamento
            </CardTitle>
            <CardDescription>
              Pagamento único no mês ou com adiantamento no meio do mês.
            </CardDescription>
          </CardHeader>
          <CardContent className="px-4 sm:px-6 space-y-4">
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
              <Button onClick={() => void savePayrollSettings()} disabled={savingSettings}>
                {savingSettings ? "Salvando..." : "Salvar pagamento"}
              </Button>
            )}
          </CardContent>
        </Card>

        {/* 4) Deduções e benefícios */}
        <Card>
          <CardHeader className="px-4 sm:px-6">
            <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
              <Briefcase className="w-5 h-5" />
              Deduções e benefícios
            </CardTitle>
            <CardDescription>
              Tipos que a empresa aplica na folha. Percentual incide sobre a base ou o bruto;
              valor fixo é em reais. O INSS é calculado automaticamente pela tabela progressiva
              do governo sobre o bruto de cada funcionário — as faixas ficam logo abaixo e são
              atualizadas quando o governo publicar tabela nova.
            </CardDescription>
          </CardHeader>
          <CardContent className="px-4 sm:px-6 space-y-4">
            {inssYearAlert}
            <div className="flex flex-wrap gap-2">
              {ITEM_PRESETS.map((preset) => (
                <Button
                  key={preset.name}
                  variant="outline"
                  size="sm"
                  disabled={!canManage || addingItemKey !== null}
                  onClick={() => void addItemType(preset)}
                >
                  <Plus className="w-4 h-4 mr-1" />
                  {addingItemKey === preset.name ? "Criando..." : preset.name}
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
                  className="rounded-lg border p-2.5 sm:p-3 flex flex-wrap items-center gap-3"
                >
                  <Badge variant={item.kind === "deduction" ? "destructive" : "secondary"}>
                    {item.kind === "deduction" ? "Desconto" : "Benefício"}
                  </Badge>
                  <span className="font-medium min-w-0 flex-1 basis-[120px]">{item.name}</span>
                  {item.calc === "inss" ? (
                    <span className="text-sm text-muted-foreground">
                      Tabela progressiva do governo · sobre o bruto
                      {inssCurrentYear ? ` · tabela de ${inssCurrentYear}` : ""}
                    </span>
                  ) : canManage ? (
                    <div className="flex max-w-full flex-wrap items-center gap-2">
                      <Label className="text-sm text-muted-foreground">
                        {item.calc === "percent"
                          ? `% sobre ${item.applies_to === "base" ? "a base" : "o bruto"}`
                          : "R$ fixo"}
                      </Label>
                      <Input
                        type="number"
                        min="0"
                        step="0.01"
                        className="w-28 max-w-full"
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
                        ? `${item.value}% sobre ${item.applies_to === "base" ? "a base" : "o bruto"}`
                        : `${formatBRL(item.value)} fixo`}
                    </span>
                  )}
                  <div className="flex items-center gap-2 [&>button]:shrink-0">
                    <Switch
                      checked={item.active}
                      disabled={!canManage || togglingItemId !== null}
                      onCheckedChange={(v) => void toggleItemType(item.id, v)}
                    />
                    <Label className="text-sm">Ativo</Label>
                  </div>
                  {canManage && (
                    <Button
                      size="icon"
                      variant="ghost"
                      className="text-destructive"
                      disabled={deletingItem}
                      onClick={() => setDeleteItemTarget({ id: item.id, name: item.name })}
                      aria-label={`Excluir ${item.name}`}
                    >
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  )}
                </div>
              ))}
            </div>
            {canManage && (
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-6 items-end rounded-lg border p-2.5 sm:p-3">
                <div className="space-y-1 lg:col-span-2">
                  <Label>Nome</Label>
                  <Input
                    value={newItem.name}
                    onChange={(e) => setNewItem((prev) => ({ ...prev, name: e.target.value }))}
                    placeholder="Ex.: Auxílio creche"
                  />
                </div>
                <div className="max-w-full space-y-1">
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
                <div className="max-w-full space-y-1">
                  <Label>Cálculo</Label>
                  <Select
                    value={newItem.calc}
                    onValueChange={(v) =>
                      setNewItem((prev) => ({
                        ...prev,
                        calc: v as "percent" | "fixed" | "inss",
                      }))
                    }
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="percent">Percentual (%)</SelectItem>
                      <SelectItem value="fixed">Valor fixo (R$)</SelectItem>
                      <SelectItem value="inss">INSS progressivo (tabela do governo)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="max-w-full space-y-1">
                  <Label>Valor</Label>
                  <Input
                    type="number"
                    min="0"
                    step="0.01"
                    value={newItem.calc === "inss" ? "" : newItem.value}
                    disabled={newItem.calc === "inss"}
                    onChange={(e) => setNewItem((prev) => ({ ...prev, value: e.target.value }))}
                    placeholder={newItem.calc === "inss" ? "automático" : "0"}
                  />
                </div>
                <Button
                  onClick={() => void addItemType()}
                  disabled={addingItemKey !== null || !newItem.name.trim()}
                >
                  <Plus className="w-4 h-4 mr-2" />
                  {addingItemKey === "new" ? "Criando..." : "Criar"}
                </Button>
              </div>
            )}

            {/* Tabela progressiva do INSS: faixas no banco, por ano */}
            <div id="inss-brackets-editor" className="rounded-lg border p-2.5 sm:p-3 space-y-3 scroll-mt-24">
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-medium min-w-0 flex-1 basis-[160px]">Tabela do INSS (progressiva)</p>
                {inssCurrentYear && (
                  <Badge variant="secondary">vigente: {inssCurrentYear}</Badge>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                Cada alíquota incide só sobre a fatia do bruto dentro da faixa; acima do teto da
                última faixa o desconto trava. Esta tabela é única para todas as empresas — a
                regra do governo é a mesma para todo mundo, então atualizar uma vez vale para
                todas. Quando o governo publicar tabela nova, em janeiro, cadastre o ano novo
                aqui — o cálculo passa a usar as faixas novas automaticamente a partir daquele
                ano.
              </p>
              {!hr.inssReady ? (
                <p className="text-sm text-amber-700">
                  A tabela do INSS ainda não está disponível no banco. Enquanto isso, o líquido
                  estimado fica sem número quando o INSS está ativo, para não mostrar desconto
                  errado.
                </p>
              ) : hr.inssBrackets.length === 0 && inssDraft === null ? (
                <div className="space-y-2">
                  <p className="text-sm text-amber-700">
                    Nenhuma faixa cadastrada ainda.
                  </p>
                  {canManage && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-auto min-h-9 max-w-full whitespace-normal text-left"
                      disabled={seedingInss}
                      onClick={() => void seedInss2026()}
                    >
                      {seedingInss ? "Cadastrando..." : "Cadastrar tabela de 2026 do governo"}
                    </Button>
                  )}
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-end gap-2">
                    <div className="max-w-full space-y-1">
                      <Label>Ano da tabela</Label>
                      <Select
                        value={inssEditingYear ? String(inssEditingYear) : undefined}
                        onValueChange={(v) => {
                          setInssYear(Number(v));
                          setInssDraft(null);
                        }}
                      >
                        <SelectTrigger className="w-32 max-w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {Array.from(
                            new Set([
                              ...inssYears,
                              ...(inssEditingYear ? [inssEditingYear] : []),
                            ]),
                          )
                            .sort((a, b) => b - a)
                            .map((year) => (
                              <SelectItem key={year} value={String(year)}>
                                {year}
                                {year === inssCurrentYear ? " (vigente)" : ""}
                              </SelectItem>
                            ))}
                        </SelectContent>
                      </Select>
                    </div>
                    {canManage && (
                      <div className="flex flex-wrap items-end gap-2">
                        <div className="max-w-full space-y-1">
                          <Label>Novo ano</Label>
                          <Input
                            type="number"
                            min="2000"
                            max="2100"
                            className="w-28 max-w-full"
                            value={newInssYear}
                            onChange={(e) => setNewInssYear(e.target.value)}
                            placeholder="2027"
                          />
                        </div>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!newInssYear || savingInss}
                          onClick={startNewInssYear}
                        >
                          <Plus className="w-4 h-4 mr-1" />
                          Cadastrar ano
                        </Button>
                      </div>
                    )}
                  </div>
                  <div className="space-y-2">
                    {inssRows.map((row, index) => (
                      <div
                        key={index}
                        className="grid grid-cols-2 items-end gap-2 [&>*]:min-w-0 sm:grid-cols-4"
                      >
                        <div className="max-w-full space-y-1">
                          <Label>Faixa {index + 1} · de (R$)</Label>
                          <Input
                            type="number"
                            min="0"
                            step="0.01"
                            disabled={!canManage || savingInss}
                            value={row.salary_from}
                            onChange={(e) =>
                              setInssDraft(
                                inssRows.map((r, i) =>
                                  i === index ? { ...r, salary_from: e.target.value } : r,
                                ),
                              )
                            }
                          />
                        </div>
                        <div className="max-w-full space-y-1">
                          <Label>até (R$)</Label>
                          <Input
                            type="number"
                            min="0"
                            step="0.01"
                            disabled={!canManage || savingInss}
                            value={row.salary_to}
                            onChange={(e) =>
                              setInssDraft(
                                inssRows.map((r, i) =>
                                  i === index ? { ...r, salary_to: e.target.value } : r,
                                ),
                              )
                            }
                          />
                        </div>
                        <div className="max-w-full space-y-1">
                          <Label>Alíquota (%)</Label>
                          <Input
                            type="number"
                            min="0"
                            max="100"
                            step="0.1"
                            disabled={!canManage || savingInss}
                            value={row.rate}
                            onChange={(e) =>
                              setInssDraft(
                                inssRows.map((r, i) =>
                                  i === index ? { ...r, rate: e.target.value } : r,
                                ),
                              )
                            }
                          />
                        </div>
                        {canManage && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-destructive justify-self-start"
                            disabled={savingInss || inssRows.length <= 1}
                            onClick={() =>
                              setInssDraft(inssRows.filter((_, i) => i !== index))
                            }
                            aria-label={`Remover faixa ${index + 1}`}
                          >
                            <Trash2 className="w-4 h-4 mr-1" />
                            Remover
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                  {canManage && (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={savingInss}
                        onClick={() =>
                          setInssDraft([
                            ...inssRows,
                            { salary_from: "", salary_to: "", rate: "" },
                          ])
                        }
                      >
                        <Plus className="w-4 h-4 mr-1" />
                        Adicionar faixa
                      </Button>
                      <Button
                        size="sm"
                        disabled={savingInss || inssDraft === null}
                        onClick={() => setConfirmInssSave(true)}
                      >
                        {savingInss
                          ? "Salvando..."
                          : `Salvar tabela de ${inssEditingYear ?? ""}`}
                      </Button>
                      {inssDraft !== null && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={savingInss}
                          onClick={() => setInssDraft(null)}
                        >
                          Descartar alterações
                        </Button>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </CardContent>
        </Card>

        {/* 5) Funcionários e salários */}
        <Card>
          <CardHeader className="px-4 sm:px-6">
            <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
              <Users className="w-5 h-5" />
              Funcionários e salários
            </CardTitle>
            <CardDescription>
              Bruto e líquido estimado de cada fixo ativo, com a conta aberta. O INSS já entra
              pela tabela progressiva do governo; o líquido continua estimativa porque IRRF e
              demais regras entram na folha processada. Autônomos não entram na reserva de
              salário.
            </CardDescription>
          </CardHeader>
          <CardContent className="px-4 sm:px-6 space-y-3">
            {inssYearAlert}
            {fixedRows.length === 0 && (
              <p className="text-sm text-muted-foreground">Nenhum colaborador fixo ativo.</p>
            )}
            {fixedRows.map(({ employee, group, position, fn, breakdown, itemLines, netEstimate, netBlockedByInss, noReserveReason, commission }) => {
              const expanded = expandedEmployees.has(employee.id);
              const registration = formatRegistration(employee.registration_number);
              const chain = [group?.name, position?.name, fn?.name].filter(Boolean).join(" › ");
              const hasGross = breakdown.gross !== null && breakdown.gross > 0;
              return (
                <div key={employee.id} className="rounded-lg border p-2.5 sm:p-3 space-y-2">
                  <div className="flex flex-wrap items-center gap-3">
                    <Avatar className="w-11 h-11 shrink-0">
                      {employee.avatar_url && (
                        <AvatarImage src={employee.avatar_url} alt={employee.name} />
                      )}
                      <AvatarFallback>{initials(employee.name)}</AvatarFallback>
                    </Avatar>
                    <div className="min-w-0 flex-1 basis-[160px]">
                      <p className="font-medium">
                        {employee.name}
                        {registration && (
                          <span className="text-muted-foreground font-normal">
                            {" "}
                            · matrícula {registration}
                          </span>
                        )}
                      </p>
                      <p className="break-words text-xs text-muted-foreground">
                        {chain || "Sem categoria, cargo ou função vinculados"}
                      </p>
                    </div>
                    <div className="min-w-0 max-w-full text-left sm:text-right">
                      {hasGross ? (
                        <>
                          <p className="font-bold">Bruto {formatBRL(breakdown.gross)}</p>
                          {commission.total > 0 && (
                            <p className="text-sm text-emerald-600">
                              + Comissão do mês {formatBRL(commission.total)} ({commission.reference})
                            </p>
                          )}
                          {netBlockedByInss ? (
                            <p className="text-sm text-amber-700">
                              Líquido indisponível — tabela do INSS não carregada
                            </p>
                          ) : (
                            <p className="text-sm text-muted-foreground">
                              Líquido {formatBRL(netEstimate)}{" "}
                              <Badge variant="outline" className="ml-1">
                                estimativa
                              </Badge>
                            </p>
                          )}
                          {inssUsingPreviousYear &&
                            itemLines.some((line) => line.item.calc === "inss") && (
                              <p className="text-xs text-amber-700">
                                INSS pela tabela de {inssCurrentYear} — falta cadastrar{" "}
                                {inssCalendarYear}
                              </p>
                            )}
                        </>
                      ) : (
                        <Badge variant="outline" className="text-amber-700 border-amber-500/50">
                          sem reserva
                        </Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => toggleExpanded(employee.id)}
                        aria-expanded={expanded}
                      >
                        {expanded ? (
                          <ChevronUp className="w-4 h-4 mr-1" />
                        ) : (
                          <ChevronDown className="w-4 h-4 mr-1" />
                        )}
                        Conta
                      </Button>
                      <Button size="sm" variant="ghost" asChild>
                        <Link to={`/${company.slug}/admin/colaboradores`}>Ver colaborador</Link>
                      </Button>
                    </div>
                  </div>
                  {!hasGross && (
                    <p className="text-sm text-amber-700">
                      sem reserva — {noReserveReason}. Defina a base da categoria ou um valor
                      próprio no cadastro do colaborador
                      {breakdown.additionalsTotal > 0 &&
                        ` (há ${formatBRL(breakdown.additionalsTotal)} em adicionais, mas adicional sem base não entra sozinho)`}
                      .
                    </p>
                  )}
                  {expanded && (
                    <div className="border-t pt-3 space-y-3 text-sm">
                      {breakdown.base !== null ? (
                        <div className="max-w-full space-y-1">
                          <div className="flex justify-between gap-2 [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                            <span>
                              {breakdown.baseSource === "override"
                                ? "Base própria do funcionário (substitui a base da categoria)"
                                : `Base da categoria${group ? ` "${group.name}"` : ""}`}
                            </span>
                            <span className="font-medium">{formatBRL(breakdown.base)}</span>
                          </div>
                          {breakdown.additionals.map((additional) => (
                            <div key={additional.id} className="flex justify-between gap-2 [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                              <span className="text-muted-foreground">
                                + {additional.name}{" "}
                                <span className="text-xs">
                                  ({ADDITIONAL_SCOPE_LABEL[additional.scope]})
                                </span>
                              </span>
                              <span>{formatBRL(additional.value)}</span>
                            </div>
                          ))}
                          {breakdown.additionals.length === 0 && (
                            <p className="text-muted-foreground">Sem adicionais.</p>
                          )}
                          {commission.total > 0 && (
                            <div className="flex justify-between gap-2 [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                              <span className="text-muted-foreground">
                                + Comissão por serviços do mês ({commission.reference}; entra na folha mensal, não na reserva)
                              </span>
                              <span>{formatBRL(commission.total)}</span>
                            </div>
                          )}
                          <div className="flex justify-between gap-2 border-t pt-1 font-medium [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                            <span>Salário bruto (entra na reserva)</span>
                            <span>{formatBRL(breakdown.gross)}</span>
                          </div>
                          {itemLines.map(({ item, amount, inss }) => (
                            <div key={item.id} className="flex justify-between gap-2 [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                              <span className="text-muted-foreground">
                                {item.kind === "benefit" ? "+" : "−"} {item.name}
                                {item.calc === "percent" &&
                                  ` (${item.value}% sobre ${item.applies_to === "base" ? "a base" : "o bruto"})`}
                                {item.calc === "inss" &&
                                  (inss
                                    ? ` (tabela progressiva ${inss.competenceYear}${inss.competenceYear < inssCalendarYear ? ` — ano anterior, falta cadastrar ${inssCalendarYear}` : ""}, faixa de ${String(inss.bracketRate).replace(".", ",")}%, alíquota efetiva de ${String(inss.effectiveRate).replace(".", ",")}%${inss.capped ? ", no teto" : ""})`
                                    : " (tabela do governo não carregada)")}
                              </span>
                              <span>{amount === null ? "—" : formatBRL(amount)}</span>
                            </div>
                          ))}
                          <div className="flex justify-between gap-2 border-t pt-1 font-medium [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:shrink-0 [&>span:last-child]:whitespace-nowrap">
                            <span>
                              Líquido estimado{" "}
                              <Badge variant="outline" className="ml-1">
                                estimativa
                              </Badge>
                            </span>
                            <span>
                              {netBlockedByInss ? "indisponível" : formatBRL(netEstimate)}
                            </span>
                          </div>
                          <p className="text-xs text-muted-foreground">
                            Estimativa com os tipos configurados e o INSS progressivo da tabela do
                            governo; IRRF e demais regras entram na folha processada.
                          </p>
                        </div>
                      ) : (
                        <p className="text-muted-foreground">
                          Sem base configurada, a conta não fecha. Adicionais que valeriam para
                          ele:{" "}
                          {breakdown.additionals.length > 0
                            ? breakdown.additionals
                                .map((a) => `${a.name} ${formatBRL(a.value)}`)
                                .join(", ")
                            : "nenhum"}
                          .
                        </p>
                      )}
                      <AdditionalsEditor
                        companyId={company.id}
                        scope="employee"
                        scopeId={employee.id}
                        additionals={hr.additionals}
                        canManage={canManage && hr.additionalsReady}
                        onChanged={hr.reload}
                      />
                    </div>
                  )}
                </div>
              );
            })}
            {autonomousRows.length > 0 && (
              <div className="space-y-2 pt-2">
                <p className="text-sm font-medium">
                  Autônomos <span className="text-muted-foreground font-normal">(não entram na reserva de salário)</span>
                </p>
                {autonomousRows.map(({ employee, group, position, fn }) => {
                  const registration = formatRegistration(employee.registration_number);
                  const chain = [group?.name, position?.name, fn?.name].filter(Boolean).join(" › ");
                  return (
                    <div
                      key={employee.id}
                      className="rounded-lg border p-2.5 sm:p-3 flex flex-wrap items-center gap-3"
                    >
                      <Avatar className="w-10 h-10 shrink-0">
                        {employee.avatar_url && (
                          <AvatarImage src={employee.avatar_url} alt={employee.name} />
                        )}
                        <AvatarFallback>{initials(employee.name)}</AvatarFallback>
                      </Avatar>
                      <div className="min-w-0 flex-1 basis-[160px]">
                        <p className="font-medium">
                          {employee.name}
                          {registration && (
                            <span className="text-muted-foreground font-normal">
                              {" "}
                              · matrícula {registration}
                            </span>
                          )}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {chain || "Sem categoria, cargo ou função vinculados"}
                        </p>
                      </div>
                      <Badge variant="secondary">Autônomo</Badge>
                      <Button size="sm" variant="ghost" asChild>
                        <Link to={`/${company.slug}/admin/colaboradores`}>Ver colaborador</Link>
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>

        {/* 6) Reservas de salário na carteira */}
        <Card>
          <CardHeader className="px-4 sm:px-6">
            <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
              <Wallet className="w-5 h-5" />
              Reservas de salário na carteira
            </CardTitle>
            <CardDescription>
              O bruto de cada fixo ativo (base + adicionais) vira reserva na carteira da empresa
              (categoria “reservado”), travando o valor para saque. Sincronize quando mudar
              salários ou o quadro de fixos.
            </CardDescription>
          </CardHeader>
          <CardContent className="px-4 sm:px-6 space-y-3">
            <p className="text-sm">
              Total mensal dos fixos ativos com salário configurado:{" "}
              <span className="font-bold">{formatBRL(monthlyTotal.total)}</span>{" "}
              <span className="text-muted-foreground">({monthlyTotal.count} colaborador(es))</span>
            </p>
            {fixedRows.some((row) => row.noReserveReason) && (
              <p className="text-sm text-amber-700">
                {fixedRows.filter((row) => row.noReserveReason).length} fixo(s) sem reserva — veja o
                motivo na lista de funcionários acima.
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              A reserva é o salário bruto: descontos e benefícios (INSS, Vale Transporte, Vale
              Alimentação) não mudam o valor reservado — eles aparecem no líquido estimado da lista
              acima. E adicional de categoria, cargo ou função sem nenhum colaborador vinculado não
              entra: só conta quem está vinculado a ele.
            </p>
            {syncResult && (
              <p className="text-sm text-muted-foreground">
                Última sincronização: {syncResult.employees_synced} salário(s), total reservado{" "}
                {formatBRL(syncResult.total_reserved)}.
              </p>
            )}
            {canManage && (
              <Button className="h-auto min-h-10 max-w-full whitespace-normal text-left" onClick={() => void syncReserves()} disabled={syncing}>
                {syncing ? "Sincronizando..." : "Sincronizar reservas na carteira"}
              </Button>
            )}
          </CardContent>
        </Card>
      </div>

      <AlertDialog
        open={deleteFunctionTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deletingFunction) setDeleteFunctionTarget(null);
        }}
      >
        <AlertDialogContent className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleteFunctionTarget?.blockedReason
                ? "Não dá para excluir esta função ainda"
                : `Excluir a função "${deleteFunctionTarget?.fn.name}"?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteFunctionTarget?.blockedReason ??
                "Essa exclusão não pode ser desfeita. Os adicionais nomeados desta função são apagados junto; nenhum colaborador está vinculado, então nada mais é afetado."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            {deleteFunctionTarget?.blockedReason ? (
              <AlertDialogAction onClick={() => setDeleteFunctionTarget(null)}>
                Entendi
              </AlertDialogAction>
            ) : (
              <>
                <AlertDialogCancel disabled={deletingFunction}>Cancelar</AlertDialogCancel>
                <AlertDialogAction
                  disabled={deletingFunction}
                  onClick={(e) => {
                    e.preventDefault();
                    void confirmDeleteFunction();
                  }}
                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                >
                  {deletingFunction ? "Excluindo..." : "Excluir"}
                </AlertDialogAction>
              </>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={deleteItemTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deletingItem) setDeleteItemTarget(null);
        }}
      >
        <AlertDialogContent className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir "{deleteItemTarget?.name}"?</AlertDialogTitle>
            <AlertDialogDescription>
              Esse tipo de desconto/benefício sai da estimativa de líquido de todos os
              colaboradores. Essa exclusão não pode ser desfeita.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deletingItem}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={deletingItem}
              onClick={(e) => {
                e.preventDefault();
                void confirmDeleteItemType();
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deletingItem ? "Excluindo..." : "Excluir"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={confirmInssSave}
        onOpenChange={(open) => {
          if (!open && !savingInss) setConfirmInssSave(false);
        }}
      >
        <AlertDialogContent className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>Salvar a tabela do INSS de {inssEditingYear}?</AlertDialogTitle>
            <AlertDialogDescription>
              As faixas salvas passam a valer para o desconto de INSS de todos os colaboradores
              de todas as empresas no líquido estimado
              {inssEditingYear === inssCurrentYear
                ? " imediatamente, porque é o ano vigente."
                : ` a partir de ${inssEditingYear}.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={savingInss}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={savingInss}
              onClick={(e) => {
                e.preventDefault();
                void saveInssBrackets();
              }}
            >
              {savingInss ? "Salvando..." : "Salvar tabela"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </BusinessLayout>
  );
}
