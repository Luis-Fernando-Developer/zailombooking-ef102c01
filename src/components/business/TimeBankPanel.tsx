// Banco de horas com saldo (migration 2302): extrato por funcionário,
// sincronização dos créditos do ponto, compensação registrada pelo RH
// e configuração de prazo/saldo negativo da empresa.
import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Clock, RefreshCw } from "lucide-react";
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
  TIME_BANK_KIND_LABEL, compensationError, expiryStatus, formatBankMinutes,
  timeBankBalance, type TimeBankEntry,
} from "@/lib/timeBank";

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
  const [comp, setComp] = useState({ date: todayISO(), hours: "", reason: "" });

  const load = useCallback(async () => {
    const [entriesRes, settingsRes] = await Promise.all([
      supabase.from("hr_time_bank_entries")
        .select("id,employee_id,entry_date,kind,minutes,source,source_ref,reason,expires_at,created_at")
        .eq("company_id", companyId)
        .order("entry_date", { ascending: false })
        .order("created_at", { ascending: false }),
      supabase.from("company_payroll_settings")
        .select("time_bank_compensation_months,time_bank_allow_negative")
        .eq("company_id", companyId).maybeSingle(),
    ]);
    if (entriesRes.error) {
      toast({
        title: "Banco de horas indisponível",
        description: "A migration 2302 ainda não foi aplicada no banco.",
        variant: "destructive",
      });
    }
    setEntries((entriesRes.data || []) as TimeBankEntry[]);
    if (settingsRes.data) {
      setMonths(String(settingsRes.data.time_bank_compensation_months ?? 6));
      setAllowNegative(Boolean(settingsRes.data.time_bank_allow_negative));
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
    toast({ title: "Banco de horas sincronizado", description: "Créditos do ponto atualizados sem duplicar." });
    await load();
  };

  const saveConfig = async () => {
    if (busy) return;
    const value = Number(months);
    if (!Number.isInteger(value) || value < 1 || value > 12) {
      toast({ title: "Prazo inválido", description: "Use de 1 a 12 meses (padrão do acordo individual: 6).", variant: "destructive" });
      return;
    }
    setBusy("config");
    const { error } = await supabase.from("company_payroll_settings")
      .upsert(
        { company_id: companyId, time_bank_compensation_months: value, time_bank_allow_negative: allowNegative },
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
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Clock className="h-5 w-5" /> Banco de horas</CardTitle>
          <CardDescription>
            Saldo acumulado das horas extras dos setores em banco de horas. Crédito nasce do ponto;
            compensação é registrada aqui com motivo. Saldo positivo na rescisão é pago no acerto.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-56 flex-1">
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
            <Button onClick={() => void sync()} disabled={busy !== null}>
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

          <div className="grid gap-3 rounded-md border p-3 sm:grid-cols-4">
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
                <span>
                  {fmtDate(e.entry_date)} · {TIME_BANK_KIND_LABEL[e.kind]}
                  {e.reason ? ` · ${e.reason}` : ""}
                  {e.kind === "credit" && e.expires_at ? ` · compensar até ${fmtDate(e.expires_at)}` : ""}
                </span>
                <span className={e.minutes >= 0 ? "font-medium text-emerald-600" : "font-medium text-destructive"}>
                  {e.minutes >= 0 ? "+" : ""}{formatBankMinutes(e.minutes)}
                </span>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Configuração da empresa</CardTitle>
          <CardDescription>
            Prazo para compensar (acordo individual: até 6 meses) e se a empresa aceita saldo negativo.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-end gap-4">
          <div>
            <Label>Prazo de compensação (meses)</Label>
            <Input className="w-28" inputMode="numeric" value={months}
              onChange={(e) => setMonths(e.target.value)} />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={allowNegative} onCheckedChange={setAllowNegative} />
            Permitir saldo negativo (com alerta)
          </label>
          <Button onClick={() => void saveConfig()} disabled={busy !== null}>
            {busy === "config" ? "Salvando..." : "Salvar configuração"}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
