// Banco de horas com saldo (migration 2302): extrato por funcionário,
// sincronização dos créditos do ponto, compensação registrada pelo RH
// e configuração de prazo/saldo negativo da empresa.
import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Clock, Info, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import {
  compensationError, expiryStatus, formatBankMinutes, timeBankBalance,
  timeBankEntryLabel, type TimeBankEntry,
} from "@/lib/timeBank";
import {
  competenceLabel, cycleExamples, cycleLegalWarning,
} from "@/lib/timeBankCycle";
import {
  Popover, PopoverContent, PopoverTrigger,
} from "@/components/ui/popover";

interface EmployeeOption { id: string; name: string; is_active: boolean | null }

const todayISO = () => new Date().toLocaleDateString("en-CA");
const fmtDate = (iso?: string | null) =>
  iso ? new Date(`${iso.slice(0, 10)}T00:00:00`).toLocaleDateString("pt-BR") : "—";

export function TimeBankPanel({
  companyId,
  employees,
}: {
  companyId: string;
  employees: EmployeeOption[];
}) {
  const { toast } = useToast();
  const [entries, setEntries] = useState<TimeBankEntry[]>([]);
  const [employeeId, setEmployeeId] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [months, setMonths] = useState("6");
  const [allowNegative, setAllowNegative] = useState(false);
  // Ciclo (2303): mesmo corte da apuração da folha + defasagem.
  const [cutDay, setCutDay] = useState<string>("closed");
  const [lag, setLag] = useState("1");
  const [cycleMissing, setCycleMissing] = useState(false);
  const [comp, setComp] = useState({ date: todayISO(), hours: "", reason: "" });

  const load = useCallback(async () => {
    const entriesQuery = (cols: string) => supabase.from("hr_time_bank_entries")
      .select(cols)
      .eq("company_id", companyId)
      .order("entry_date", { ascending: false })
      .order("created_at", { ascending: false });
    let entriesRes = await entriesQuery(
      "id,employee_id,entry_date,kind,minutes,source,source_ref,reason,expires_at,created_at," +
      "apuration_year,apuration_month,target_year,target_month",
    );
    if (entriesRes.error) {
      // Sem a 2303, lê o extrato antigo e avisa; sem a 2302, indisponível.
      const retry = await entriesQuery(
        "id,employee_id,entry_date,kind,minutes,source,source_ref,reason,expires_at,created_at",
      );
      if (retry.error) {
        toast({
          title: "Banco de horas indisponível",
          description: "A migration 2302 ainda não foi aplicada no banco.",
          variant: "destructive",
        });
        setCycleMissing(true);
      } else {
        entriesRes = retry;
        setCycleMissing(true);
      }
    } else {
      setCycleMissing(false);
    }
    const settingsRes = await supabase.from("company_payroll_settings")
      .select("*")
      .eq("company_id", companyId).maybeSingle();
    setEntries((entriesRes.data || []) as unknown as TimeBankEntry[]);
    if (settingsRes.data) {
      const d = settingsRes.data as Record<string, unknown>;
      setMonths(String(d.time_bank_compensation_months ?? 6));
      setAllowNegative(Boolean(d.time_bank_allow_negative));
      setCutDay(d.apuration_cut_day ? String(d.apuration_cut_day) : "closed");
      setLag(String(Math.min(2, Math.max(0, Number(d.time_bank_lag_months ?? 1)))));
      if (!("time_bank_lag_months" in d)) setCycleMissing(true);
    }
  }, [companyId, toast]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!employeeId && employees.length > 0) setEmployeeId(employees[0].id);
  }, [employees, employeeId]);

  const mine = useMemo(
    () => entries.filter((e) => e.employee_id === employeeId),
    [entries, employeeId],
  );
  const balance = timeBankBalance(mine);
  const expiry = expiryStatus(mine, todayISO());

  const sync = async () => {
    if (busy) return;
    setBusy("sync");
    const to = todayISO();
    const fromDate = new Date();
    fromDate.setMonth(fromDate.getMonth() - 13);
    const { error } = await supabase.rpc("hr_time_bank_sync", {
      p_company_id: companyId,
      p_from: fromDate.toLocaleDateString("en-CA"),
      p_to: to,
    });
    setBusy(null);
    if (error) {
      toast({ title: "Não foi possível sincronizar", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: "Banco de horas sincronizado", description: "Créditos e débitos de intervalo excedente do ponto atualizados sem duplicar." });
    await load();
  };

  const saveConfig = async () => {
    if (busy) return;
    const value = Number(months);
    if (!Number.isInteger(value) || value < 1 || value > 12) {
      toast({ title: "Prazo inválido", description: "Use de 1 a 12 meses (padrão do acordo individual: 6).", variant: "destructive" });
      return;
    }
    const warning = cycleLegalWarning(Number(lag), value);
    if (warning && Number(lag) >= value) {
      toast({ title: "Ciclo inválido", description: warning, variant: "destructive" });
      return;
    }
    setBusy("config");
    const { error } = await supabase.from("company_payroll_settings")
      .upsert(
        {
          company_id: companyId,
          time_bank_compensation_months: value,
          time_bank_allow_negative: allowNegative,
          apuration_cut_day: cutDay === "closed" ? null : Number(cutDay),
          time_bank_lag_months: Number(lag),
        },
        { onConflict: "company_id" },
      );
    setBusy(null);
    if (error) {
      toast({ title: "Não foi possível salvar", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: "Configuração do banco de horas salva" });
    await load();
  };

  const compensate = async () => {
    if (busy || !employeeId) return;
    const minutes = Math.round(Number(comp.hours.replace(",", ".")) * 60);
    const err = compensationError(balance, minutes, allowNegative);
    if (err) {
      toast({ title: "Compensação não registrada", description: err, variant: "destructive" });
      return;
    }
    if (!comp.reason.trim()) {
      toast({ title: "Informe o motivo", description: "Ex.: folga compensada, saída antecipada combinada.", variant: "destructive" });
      return;
    }
    setBusy("compensate");
    const { error } = await supabase.rpc("hr_time_bank_compensate", {
      p_company_id: companyId,
      p_employee_id: employeeId,
      p_entry_date: comp.date,
      p_minutes: minutes,
      p_reason: comp.reason.trim(),
    });
    setBusy(null);
    if (error) {
      toast({ title: "Não foi possível compensar", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: "Compensação registrada", description: `${formatBankMinutes(minutes)} abatidas do saldo.` });
    setComp({ date: todayISO(), hours: "", reason: "" });
    await load();
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="px-4 sm:px-6">
          <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0"><Clock className="h-5 w-5" /> Banco de horas</CardTitle>
          <CardDescription>
            Saldo acumulado das horas extras dos setores em banco de horas. Crédito nasce do ponto;
            retorno de intervalo além do devido debita do saldo (intervalo excedente, pode ficar
            devendo); compensação é registrada aqui com motivo. Saldo positivo na rescisão é pago no acerto.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-4 sm:px-6 space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-0 flex-1 basis-56">
              <Label>Funcionário</Label>
              <Select value={employeeId} onValueChange={setEmployeeId}>
                <SelectTrigger><SelectValue placeholder="Selecione" /></SelectTrigger>
                <SelectContent>
                  {employees.map((e) => (
                    <SelectItem key={e.id} value={e.id}>
                      {e.name}{e.is_active === false ? " (desligado)" : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button className="h-auto min-h-10 max-w-full whitespace-normal text-left" onClick={() => void sync()} disabled={busy !== null}>
              <RefreshCw className="mr-2 h-4 w-4" />
              {busy === "sync" ? "Sincronizando..." : "Sincronizar créditos do ponto"}
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={balance < 0 ? "destructive" : "secondary"} className="text-sm">
              Saldo: {formatBankMinutes(balance)}
            </Badge>
            {expiry.expiredMinutes > 0 && (
              <Badge variant="destructive">
                <AlertTriangle className="mr-1 h-3 w-3" />
                {formatBankMinutes(expiry.expiredMinutes)} vencidas — devem ser pagas
              </Badge>
            )}
            {expiry.expiringSoonMinutes > 0 && (
              <Badge variant="outline">
                {formatBankMinutes(expiry.expiringSoonMinutes)} vencem até {fmtDate(expiry.nextExpiry)}
              </Badge>
            )}
            {balance < 0 && (
              <span className="text-sm text-destructive">
                Saldo negativo: não desconta sozinho na rescisão; o RH decide e registra.
              </span>
            )}
          </div>

          <div className="grid gap-3 rounded-md border p-2.5 [&>*]:min-w-0 sm:grid-cols-4 sm:p-3">
            <div>
              <Label>Data da compensação</Label>
              <Input type="date" value={comp.date}
                onChange={(e) => setComp({ ...comp, date: e.target.value })} />
            </div>
            <div>
              <Label>Horas compensadas</Label>
              <Input inputMode="decimal" placeholder="Ex.: 8 ou 2,5" value={comp.hours}
                onChange={(e) => setComp({ ...comp, hours: e.target.value })} />
            </div>
            <div className="sm:col-span-2">
              <Label>Motivo</Label>
              <Input placeholder="Folga compensada, saída antecipada..." value={comp.reason}
                onChange={(e) => setComp({ ...comp, reason: e.target.value })} />
            </div>
            <Button onClick={() => void compensate()} disabled={busy !== null || !employeeId}>
              {busy === "compensate" ? "Registrando..." : "Registrar compensação"}
            </Button>
          </div>

          <div className="space-y-2">
            <p className="text-sm font-medium">Extrato</p>
            {mine.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Nenhum lançamento. Sincronize os créditos do ponto para trazer as horas extras em banco.
              </p>
            ) : mine.map((e) => (
              <div key={e.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm">
                <span className="min-w-0 break-words">
                  {fmtDate(e.entry_date)} · {timeBankEntryLabel(e)}
                  {e.reason ? ` · ${e.reason}` : ""}
                  {e.kind === "credit" && e.expires_at ? ` · compensar até ${fmtDate(e.expires_at)}` : ""}
                  {(e.kind === "credit" || e.kind === "debit") && e.target_year && e.target_month
                    ? ` · folha-alvo ${competenceLabel({ year: e.target_year, month: e.target_month })}`
                    : ""}
                </span>
                <span className={`shrink-0 whitespace-nowrap ${e.minutes >= 0 ? "font-medium text-emerald-600" : "font-medium text-destructive"}`}>
                  {e.minutes >= 0 ? "+" : ""}{formatBankMinutes(e.minutes)}
                </span>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="px-4 sm:px-6">
          <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
            Configuração da empresa e ciclo do saldo
            <Popover>
              <PopoverTrigger asChild>
                <button type="button" aria-label="Como funciona o ciclo do saldo"
                  className="text-muted-foreground hover:text-foreground">
                  <Info className="h-4 w-4" />
                </button>
              </PopoverTrigger>
              <PopoverContent className="max-w-[calc(100vw-2rem)] text-sm sm:max-w-sm">
                O saldo usa o mesmo corte de apuração da folha — não existe um
                segundo calendário. Exemplo: corte dia 15 e defasagem de 1 mês:
                horas de 01/12 a 15/12 apuram em dezembro e entram na folha de
                janeiro; horas de 16/12 a 31/12 apuram em janeiro e entram na
                folha de fevereiro. Cada crédito guarda a folha-alvo dele:
                mudar a configuração depois não move crédito já apurado, e o
                saldo de uma folha não entra de novo na seguinte. Hora extra
                paga em dinheiro cai na mesma folha-alvo.
              </PopoverContent>
            </Popover>
          </CardTitle>
          <CardDescription>
            Prazo para compensar (acordo individual: até 6 meses), saldo negativo,
            corte de apuração (o mesmo da folha) e defasagem até a folha em que
            o saldo fica disponível para compensar ou pagar.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-4 sm:px-6 space-y-4">
          {cycleMissing && (
            <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
              A migration 2303 (ciclo do saldo) ainda não foi aplicada no banco:
              o extrato funciona, mas corte/defasagem só valem depois da aplicação.
            </p>
          )}
          <div className="flex flex-wrap items-end gap-4">
            <div className="max-w-full">
              <Label>Prazo de compensação (meses)</Label>
              <Input className="w-28 max-w-full" inputMode="numeric" value={months}
                onChange={(e) => setMonths(e.target.value)} />
            </div>
            <div className="max-w-full">
              <Label>Corte de apuração do ponto</Label>
              <Select value={cutDay} onValueChange={setCutDay}>
                <SelectTrigger className="w-56 max-w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="closed">Mês fechado (1º ao último dia)</SelectItem>
                  {Array.from({ length: 28 }, (_, i) => i + 1).map((day) => (
                    <SelectItem key={day} value={String(day)}>
                      Corte no dia {day} (ciclo {day + 1 > 28 ? 1 : day + 1} a {day})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="max-w-full">
              <Label>Defasagem até a folha-alvo</Label>
              <Select value={lag} onValueChange={setLag}>
                <SelectTrigger className="w-52 max-w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="0">Sem defasagem (folha da apuração)</SelectItem>
                  <SelectItem value="1">1 mês depois</SelectItem>
                  <SelectItem value="2">2 meses depois</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <label className="flex max-w-full items-center gap-2 text-sm [&>button]:shrink-0">
              <Switch checked={allowNegative} onCheckedChange={setAllowNegative} />
              Permitir saldo negativo na compensação manual (com alerta)
            </label>
            <Button onClick={() => void saveConfig()} disabled={busy !== null}>
              {busy === "config" ? "Salvando..." : "Salvar configuração"}
            </Button>
          </div>
          {(() => {
            const examples = cycleExamples(
              todayISO(), cutDay === "closed" ? null : Number(cutDay), Number(lag),
            );
            const warning = cycleLegalWarning(Number(lag), Number(months) || 6);
            return (
              <div className="space-y-2 rounded-md border p-3 text-sm">
                <p className="font-medium">Simulador do ciclo (datas reais)</p>
                {examples.map((ex) => (
                  <p key={ex.windowStart} className="text-muted-foreground">
                    Horas de {fmtDate(ex.windowStart)} a {fmtDate(ex.windowEnd)} apuram na
                    competência {competenceLabel(ex.apuration)} e entram para compensar/pagar
                    na folha de <strong>{competenceLabel(ex.target)}</strong>.
                  </p>
                ))}
                {warning && (
                  <p className="flex items-start gap-2 text-destructive">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {warning}
                  </p>
                )}
              </div>
            );
          })()}
        </CardContent>
      </Card>
    </div>
  );
}
