// Seletor em cadeia da estrutura de RH: setor → categoria → cargo → função,
// com base da categoria, adicionais nomeados, bruto e hora extra calculados.
// A cadeia reaproveita a estrutura organizacional (2261); a função é o
// 4º nível (migration 2269). Só mostra as opções válidas para a escolha
// anterior. Usado no cadastro e na edição de colaboradores.
import { useEffect, useMemo } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { overtimeRuleForSector, useHrStructure } from "@/hooks/useHrStructure";
import {
  ADDITIONAL_SCOPE_LABEL,
  additionalsForEmployee,
  formatBRL,
  grossSalary,
  overtimeHourValue,
  salaryBreakdown,
  type HrChainValue,
} from "@/lib/hrSalary";

export type { HrChainValue } from "@/lib/hrSalary";
export { EMPTY_HR_CHAIN } from "@/lib/hrSalary";

interface HrChainSelectorProps {
  companyId: string;
  value: HrChainValue;
  onChange: (value: HrChainValue) => void;
  employeeType: "fixo" | "autonomo";
}

function parseMoney(text: string): number | null {
  if (!text.trim()) return null;
  const n = Number(text.replace(",", "."));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function HrChainSelector({
  companyId,
  value,
  onChange,
  employeeType,
}: HrChainSelectorProps) {
  const {
    sectors,
    groups,
    positions,
    functions,
    overtimeRules,
    payrollSettings,
    salaryReady,
    additionalsReady,
    additionals,
    loading,
  } = useHrStructure(companyId);

  const groupsOfSector = useMemo(
    () => groups.filter((g) => g.sector_id === value.sectorId),
    [groups, value.sectorId],
  );
  const positionsOfGroup = useMemo(
    () => positions.filter((p) => p.group_id === value.groupId),
    [positions, value.groupId],
  );
  const functionsOfPosition = useMemo(
    () => functions.filter((f) => f.position_id === value.positionId),
    [functions, value.positionId],
  );

  const selectedGroup = groups.find((g) => g.id === value.groupId) ?? null;
  // Adicionais da cadeia escolhida (categoria/cargo/função). Os
  // individuais do funcionário são configurados na Folha e somam por
  // cima deste valor.
  const chainAdditionals = useMemo(
    () =>
      additionalsForEmployee(additionals, {
        id: "",
        org_group_id: value.groupId || null,
        org_position_id: value.positionId || null,
        org_function_id: value.functionId || null,
      }),
    [additionals, value.groupId, value.positionId, value.functionId],
  );

  // Ao abrir uma edição com a cadeia já salva, o setor vem vazio: deriva
  // ele do grupo carregado, para os selects em cascata ficarem certos.
  const groupSectorId = groups.find((g) => g.id === value.groupId)?.sector_id;
  useEffect(() => {
    if (value.groupId && groupSectorId && value.sectorId !== groupSectorId) {
      onChange({ ...value, sectorId: groupSectorId });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value.groupId, groupSectorId]);

  const categoryBase = selectedGroup?.base_salary ?? null;
  const override = parseMoney(value.baseSalaryOverride);
  const breakdown = salaryBreakdown({
    categoryBase,
    baseSalaryOverride: override,
    additionals: chainAdditionals,
  });
  const effectiveGross = grossSalary({
    categoryBase,
    baseSalaryOverride: override,
    additionals: chainAdditionals,
  });
  const overtimeRule = overtimeRuleForSector(overtimeRules, value.sectorId);
  const overtimeDefault = overtimeRule.allows_overtime
    ? overtimeHourValue(effectiveGross, payrollSettings.monthly_hours, overtimeRule.rate_pct)
    : null;
  const overtimeOverride = parseMoney(value.overtimeHourValueOverride);
  const effectiveOvertime = overtimeOverride ?? overtimeDefault;
  const isFixed = employeeType === "fixo";

  const set = (patch: Partial<HrChainValue>) => onChange({ ...value, ...patch });

  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div>
        <Label>Estrutura — setor, categoria, cargo e função</Label>
        <p className="text-xs text-muted-foreground mt-1">
          Escolha em cadeia: cada passo só mostra as opções do passo anterior. Setores, categorias e
          cargos são gerenciados em Estrutura organizacional.
        </p>
      </div>

      <div className="space-y-2">
        <Label htmlFor="hr-sector">Setor</Label>
        <Select
          value={value.sectorId || undefined}
          onValueChange={(v) => set({ sectorId: v, groupId: "", positionId: "", functionId: "" })}
        >
          <SelectTrigger id="hr-sector">
            <SelectValue placeholder="Selecione o setor" />
          </SelectTrigger>
          <SelectContent>
            {sectors.map((s) => (
              <SelectItem key={s.id} value={s.id}>
                {s.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {sectors.length === 0 && !loading && (
          <p className="text-xs text-muted-foreground">
            Nenhum setor cadastrado. Crie um em Estrutura organizacional.
          </p>
        )}
      </div>

      <div className="space-y-2">
        <Label htmlFor="hr-group">Categoria</Label>
        <Select
          value={value.groupId || undefined}
          onValueChange={(v) => set({ groupId: v, positionId: "", functionId: "" })}
          disabled={!value.sectorId}
        >
          <SelectTrigger id="hr-group">
            <SelectValue
              placeholder={value.sectorId ? "Selecione a categoria" : "Escolha o setor primeiro"}
            />
          </SelectTrigger>
          <SelectContent>
            {groupsOfSector.map((g) => (
              <SelectItem key={g.id} value={g.id}>
                {g.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-2">
        <Label htmlFor="hr-position">Cargo</Label>
        <Select
          value={value.positionId || undefined}
          onValueChange={(v) => set({ positionId: v, functionId: "" })}
          disabled={!value.groupId}
        >
          <SelectTrigger id="hr-position">
            <SelectValue
              placeholder={value.groupId ? "Selecione o cargo" : "Escolha a categoria primeiro"}
            />
          </SelectTrigger>
          <SelectContent>
            {positionsOfGroup.map((p) => (
              <SelectItem key={p.id} value={p.id}>
                {p.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-2">
        <Label htmlFor="hr-function">Função específica</Label>
        <Select
          value={value.functionId || undefined}
          onValueChange={(v) => set({ functionId: v })}
          disabled={!value.positionId}
        >
          <SelectTrigger id="hr-function">
            <SelectValue
              placeholder={value.positionId ? "Selecione a função" : "Escolha o cargo primeiro"}
            />
          </SelectTrigger>
          <SelectContent>
            {functionsOfPosition.map((f) => (
              <SelectItem key={f.id} value={f.id}>
                {f.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {value.positionId && functionsOfPosition.length === 0 && (
          <p className="text-xs text-muted-foreground">
            Nenhuma função cadastrada para este cargo. Cadastre em Estrutura organizacional ou em RH → Folha / Salários.
          </p>
        )}
      </div>

      {isFixed && (
        <div className="space-y-3 rounded-md bg-muted/40 p-3">
          <p className="text-sm font-medium">Salário</p>
          {!salaryReady && (
            <p className="text-xs text-amber-600">
              Os salários da cadeia ainda não estão ativos (aplique a migration 2269). Você pode
              cadastrar o colaborador e ajustar o salário depois.
            </p>
          )}
          {salaryReady && !additionalsReady && (
            <p className="text-xs text-amber-600">
              Os adicionais nomeados ainda não estão ativos (aplique a migration 2276). Por
              enquanto a conta mostra só a base da categoria.
            </p>
          )}
          <div className="space-y-1 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">
                {breakdown.baseSource === "override"
                  ? "Base própria do funcionário"
                  : "Base da categoria"}
              </span>
              <span className="font-medium">{formatBRL(breakdown.base)}</span>
            </div>
            {breakdown.additionals.map((additional) => (
              <div key={additional.id} className="flex justify-between text-xs">
                <span className="text-muted-foreground">
                  + {additional.name} ({ADDITIONAL_SCOPE_LABEL[additional.scope]})
                </span>
                <span>{formatBRL(additional.value)}</span>
              </div>
            ))}
            <div className="flex justify-between border-t pt-2">
              <span className="font-medium">Salário bruto</span>
              <span className="font-bold">{formatBRL(effectiveGross)}</span>
            </div>
            <p className="text-xs text-muted-foreground">
              Bruto = base + adicionais da categoria, do cargo e da função, sem descontar
              deduções. Adicionais individuais, se houver, são configurados em Folha / Salários e
              somam por cima.
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="hr-base-override">Base própria do funcionário (opcional)</Label>
            <Input
              id="hr-base-override"
              type="number"
              min="0"
              step="0.01"
              inputMode="decimal"
              value={value.baseSalaryOverride}
              onChange={(e) => set({ baseSalaryOverride: e.target.value })}
              placeholder={
                categoryBase !== null
                  ? `Base da categoria: ${categoryBase.toFixed(2)}`
                  : "Categoria sem base definida"
              }
            />
            <p className="text-xs text-muted-foreground">
              {override !== null
                ? "Valor próprio deste funcionário — substitui só a base da categoria; os adicionais continuam somando por cima."
                : "Deixe em branco para usar a base da categoria."}
            </p>
          </div>

          <div className="space-y-1 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Hora extra</span>
              <span className="font-medium">
                {!overtimeRule.allows_overtime
                  ? "Não permitida neste setor"
                  : `${formatBRL(effectiveOvertime)}/hora · ${overtimeRule.pay_mode === "money" ? "paga em dinheiro" : "banco de horas"} (${overtimeRule.rate_pct}% sobre a hora normal)`}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              Jornada mensal considerada: {payrollSettings.monthly_hours}h.
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="hr-overtime-override">Valor da hora extra próprio (opcional)</Label>
            <Input
              id="hr-overtime-override"
              type="number"
              min="0"
              step="0.01"
              inputMode="decimal"
              value={value.overtimeHourValueOverride}
              onChange={(e) => set({ overtimeHourValueOverride: e.target.value })}
              placeholder={
                overtimeDefault !== null
                  ? `Padrão: ${overtimeDefault.toFixed(2)}`
                  : "Sem valor calculado"
              }
              disabled={!overtimeRule.allows_overtime}
            />
          </div>
        </div>
      )}

      {!isFixed && (
        <p className="text-xs text-muted-foreground">
          Autônomos recebem a parte deles na própria carteira, não por salário — por isso o salário e a hora
          extra não aparecem aqui. A cadeia (setor, categoria, cargo e função) continua valendo para
          organizar o colaborador.
        </p>
      )}
    </div>
  );
}
