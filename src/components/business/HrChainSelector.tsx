// Seletor em cadeia da estrutura de RH: setor → categoria → cargo → função,
// com salário base, valor da hora extra e salário bruto calculados.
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
  chainBaseSalary,
  effectiveBaseSalary,
  formatBRL,
  overtimeHourValue,
  type HrChainSalary,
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

  const chain: HrChainSalary = useMemo(
    () => ({
      group: groups.find((g) => g.id === value.groupId) ?? null,
      position: positions.find((p) => p.id === value.positionId) ?? null,
      function: functions.find((f) => f.id === value.functionId) ?? null,
    }),
    [groups, positions, functions, value.groupId, value.positionId, value.functionId],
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

  const chainBase = chainBaseSalary(chain);
  const override = parseMoney(value.baseSalaryOverride);
  const effectiveBase = effectiveBaseSalary(chain, override);
  const overtimeRule = overtimeRuleForSector(overtimeRules, value.sectorId);
  const overtimeDefault = overtimeRule.allows_overtime
    ? overtimeHourValue(effectiveBase, payrollSettings.monthly_hours, overtimeRule.rate_pct)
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
            Nenhuma função cadastrada para este cargo. Cadastre em RH → Folha / Salários.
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
          <div className="space-y-1 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Base da cadeia</span>
              <span className="font-medium">{formatBRL(chainBase)}</span>
            </div>
            {chain.group?.salary_additional ||
            chain.position?.salary_additional ||
            chain.function?.salary_additional ? (
              <p className="text-xs text-muted-foreground">
                Piso{" "}
                {formatBRL(
                  chain.function?.base_salary ??
                    chain.position?.base_salary ??
                    chain.group?.base_salary,
                )}
                {chain.group?.salary_additional
                  ? ` + categoria ${formatBRL(chain.group.salary_additional)}`
                  : ""}
                {chain.position?.salary_additional
                  ? ` + cargo ${formatBRL(chain.position.salary_additional)}`
                  : ""}
                {chain.function?.salary_additional
                  ? ` + função ${formatBRL(chain.function.salary_additional)}`
                  : ""}
              </p>
            ) : null}
            <div className="flex justify-between border-t pt-2">
              <span className="font-medium">Salário bruto</span>
              <span className="font-bold">{formatBRL(effectiveBase)}</span>
            </div>
            <p className="text-xs text-muted-foreground">
              Bruto = base + adicionais da cadeia, sem descontar deduções.
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="hr-base-override">Salário base próprio (opcional)</Label>
            <Input
              id="hr-base-override"
              type="number"
              min="0"
              step="0.01"
              inputMode="decimal"
              value={value.baseSalaryOverride}
              onChange={(e) => set({ baseSalaryOverride: e.target.value })}
              placeholder={
                chainBase !== null
                  ? `Padrão da cadeia: ${chainBase.toFixed(2)}`
                  : "Sem base na cadeia"
              }
            />
            <p className="text-xs text-muted-foreground">
              {override !== null
                ? "Valor próprio deste funcionário — substitui o valor da cadeia."
                : "Deixe em branco para usar o valor da cadeia."}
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
          Autônomos recebem por repasse de serviços, não por salário — por isso o salário e a hora
          extra não aparecem aqui. A cadeia (setor, categoria, cargo e função) continua valendo para
          organizar o colaborador.
        </p>
      )}
    </div>
  );
}
