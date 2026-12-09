import { useMemo, useState } from "react";
import {
  AlertTriangle, ArrowDownToLine, ArrowUpFromLine, Clock3, Handshake,
  Landmark, Lock, Receipt, RefreshCw, Send, Wallet,
} from "lucide-react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { format, startOfMonth, endOfMonth, subDays } from "date-fns";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { EmptyChart } from "@/components/business/dashboard/MetricGroup";
import { useToast } from "@/hooks/use-toast";
import {
  groupPayoutParticipants,
  type ParticipantDue, type WalletCategory, type WalletData, type WalletMode, type WalletRange,
} from "@/hooks/useWalletData";

const BRL = (v: number) =>
  v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

const num = (v: any) => Number(v || 0);

const CATEGORY_LABEL: Record<WalletCategory, string> = {
  pending: "Pendente",
  available: "Disponível",
  reserved: "Reservado",
  blocked: "Bloqueado",
  in_transit: "Em transferência",
};

const PAYOUT_RULE_LABEL: Record<string, string> = {
  per_service: "por serviço concluído",
  end_of_day: "no fim do dia",
  interval_days: "a cada N dias",
};

const todayISO = () => new Date().toISOString().slice(0, 10);
const monthStartISO = () => format(startOfMonth(new Date()), "yyyy-MM-dd");

type PeriodKey = "today" | "last7" | "last30" | "thisMonth" | "custom";

function rangeForPeriod(key: PeriodKey): WalletRange {
  const now = new Date();
  switch (key) {
    case "today": return { from: todayISO(), to: todayISO() };
    case "last7": return { from: format(subDays(now, 6), "yyyy-MM-dd"), to: todayISO() };
    case "last30": return { from: format(subDays(now, 29), "yyyy-MM-dd"), to: todayISO() };
    case "thisMonth": return { from: monthStartISO(), to: format(endOfMonth(now), "yyyy-MM-dd") };
    default: return { from: monthStartISO(), to: todayISO() };
  }
}

const PERIOD_LABELS: Record<PeriodKey, string> = {
  today: "Hoje",
  last7: "Últimos 7 dias",
  last30: "Últimos 30 dias",
  thisMonth: "Este mês",
  custom: "Personalizado",
};

function dueDateOf(p: { scheduled_for: string | null; created_at: string }) {
  return String(p.scheduled_for ? p.scheduled_for : p.created_at).slice(0, 10);
}

function fmtDate(iso: string | null) {
  if (!iso) return "—";
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("pt-BR");
}

interface WalletViewProps {
  mode: WalletMode;
  slug: string;
  data: WalletData;
  range: WalletRange;
  onRangeChange: (r: WalletRange) => void;
}

export function WalletView({ mode, slug, data, range, onRangeChange }: WalletViewProps) {
  const { toast } = useToast();
  const [period, setPeriod] = useState<PeriodKey>("thisMonth");
  const [repaying, setRepaying] = useState<string | null>(null);
  // Filtro dos repasses a realizar: começa no dia atual (fixo) e pode mudar.
  const [dueFrom, setDueFrom] = useState(todayISO());
  const [dueTo, setDueTo] = useState(todayISO());

  const isCompany = mode === "company";
  const title = isCompany ? "Carteira da empresa" : "Minha carteira";
  const subtitle = isCompany
    ? "Recebimentos, repasses, taxas e valor líquido da empresa — tudo derivado dos pagamentos confirmados."
    : "Seus recebimentos, repasses e valor líquido como autônomo — tudo derivado dos pagamentos confirmados.";

  const handlePeriodChange = (key: PeriodKey) => {
    setPeriod(key);
    if (key !== "custom") onRangeChange(rangeForPeriod(key));
  };

  // "A realizar" = pendente ou falhou. Repasses 'processing' já saíram do
  // disponível e estão em 'Em transferência' (não são ação pendente).
  const sendFiltered = useMemo(() => {
    const rows = data.payoutsToSend.filter((p) => {
      const d = dueDateOf(p);
      return p.status !== "processing" && d >= dueFrom && d <= dueTo;
    });
    return groupPayoutParticipants(rows);
  }, [data.payoutsToSend, dueFrom, dueTo]);

  const receiveFiltered = useMemo(() => {
    const rows = data.payoutsToReceive.filter((p) => {
      const d = dueDateOf(p);
      return p.status !== "processing" && d >= dueFrom && d <= dueTo;
    });
    return groupPayoutParticipants(rows);
  }, [data.payoutsToReceive, dueFrom, dueTo]);

  // Status dos repasses no filtro (para o botão por participante).
  const sendStatusByEmployee = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const p of data.payoutsToSend) {
      const d = dueDateOf(p);
      if (d < dueFrom || d > dueTo) continue;
      if (!map.has(p.employee_id)) map.set(p.employee_id, new Set());
      map.get(p.employee_id)!.add(p.status);
    }
    return map;
  }, [data.payoutsToSend, dueFrom, dueTo]);

  async function handleRepayParticipant(p: ParticipantDue) {
    if (!data.canManage) return;
    setRepaying(p.employee_id);
    let ok = 0;
    let fail = 0;
    let lastError = "";
    for (const bookingId of p.bookingIds) {
      const r = await data.repay(bookingId);
      if (r.ok) ok += 1;
      else {
        fail += 1;
        lastError = r.error || "";
      }
    }
    setRepaying(null);
    if (fail === 0) {
      toast({ title: "Repasse executado", description: `${ok} repasse(s) para ${p.employee_name} processado(s).` });
    } else if (ok > 0) {
      toast({ title: "Repasse parcial", description: `${ok} ok, ${fail} com falha. ${lastError}`, variant: "destructive" });
    } else {
      toast({ title: "Não foi possível repassar", description: lastError || "Verifique a configuração do gateway do remetente.", variant: "destructive" });
    }
  }

  if (data.loading || !data.company) {
    return (
      <BusinessLayout companySlug={slug} companyName="Carregando..." companyId="" userRole="loading">
        <div className="p-10 text-center">Carregando carteira...</div>
      </BusinessLayout>
    );
  }

  if (!data.allowed) {
    return (
      <BusinessLayout companySlug={data.company.slug} companyName={data.company.name} companyId={data.company.id} userRole={data.employee?.role || "employee"} currentUser={data.currentUser}>
        <div className="p-10 text-center">
          <h2 className="text-2xl font-bold text-gradient mb-2">Acesso negado</h2>
          <p className="text-muted-foreground">{data.allowedReason || "Você não tem permissão para ver esta carteira."}</p>
        </div>
      </BusinessLayout>
    );
  }

  const b = data.balances;
  const blocked = data.obligations > 0;
  const chartData = data.grossByDay.filter((d) => d.bruto > 0);

  return (
    <BusinessLayout companySlug={data.company.slug} companyName={data.company.name} companyId={data.company.id} userRole={data.employee?.role || "owner"} currentUser={data.currentUser}>
      <div className="p-4 sm:p-6 sm:px-10 space-y-6">
        <div>
          <h1 className="text-3xl font-bold text-gradient">{title}</h1>
          <p className="text-muted-foreground">{subtitle}</p>
          <p className="text-xs text-muted-foreground mt-1">
            Acordo vigente: autônomo recebe {data.sharePct}% do serviço
            {isCompany ? " (editável em Configurações → Pagamento)" : ""} · Fluxo:{" "}
            {data.payoutFlow === "via_company" ? "empresa recebe e repassa" : "autônomo recebe e repassa"} ·{" "}
            Repasse {PAYOUT_RULE_LABEL[String(data.settings?.payout_rule || "per_service")] || "por serviço concluído"}
          </p>
        </div>

        {!data.ledgerAvailable && (
          <Card className="border-yellow-500/40 bg-yellow-500/5">
            <CardContent className="pt-6 text-sm space-y-1">
              <p className="font-medium flex items-center gap-2"><AlertTriangle className="w-4 h-4 text-yellow-500" /> Ledger ainda não ativo</p>
              <p className="text-muted-foreground">
                A migration 2268 (carteira/ledger) ainda não foi aplicada no banco. Os valores abaixo foram
                calculados direto de <code>booking_payments</code> e <code>autonomous_payouts</code> e estão
                corretos, mas o histórico de lançamentos só passa a ser registrado depois de aplicar a migration.
                Veja como aplicar no relatório da entrega.
              </p>
            </CardContent>
          </Card>
        )}

        {blocked && (
          <Card className="border-destructive/40 bg-destructive/5">
            <CardContent className="pt-6 text-sm space-y-1">
              <p className="font-medium flex items-center gap-2"><Lock className="w-4 h-4 text-destructive" /> Valores com destinação travada</p>
              <p className="text-muted-foreground">
                {BRL(data.obligations)} do saldo estão destinados a repasses a realizar, taxas da Zailom e
                reservas e <strong>não podem ser sacados</strong>. Disponível para saque: {BRL(data.withdrawable)}.
                {data.net < 0 && " Atenção: o saldo disponível não cobre todas as obrigações."}
              </p>
            </CardContent>
          </Card>
        )}

        {data.manualAlert.count > 0 && (
          <Card className="border-yellow-500/40 bg-yellow-500/5">
            <CardContent className="pt-6 text-sm space-y-1">
              <p className="font-medium flex items-center gap-2"><AlertTriangle className="w-4 h-4 text-yellow-500" /> Repasses exigindo ação manual</p>
              <p className="text-muted-foreground">
                {data.manualAlert.pendingWithoutGateway > 0 && (
                  <>{data.manualAlert.pendingWithoutGateway} repasse(s) parado(s) porque o remetente não tem gateway configurado. </>
                )}
                {data.manualAlert.failed > 0 && (
                  <>{data.manualAlert.failed} repasse(s) falharam e precisam de análise manual antes de tentar de novo. </>
                )}
                Configure a chave do gateway em Configurações (empresa) ou no Perfil (autônomo), ou use o botão
                “Repassar” abaixo depois de resolver. O modo manual com fallback automático fica para a
                configuração dos acordos comerciais.
              </p>
            </CardContent>
          </Card>
        )}

        {/* Filtro de período */}
        <Card className="border-primary/20">
          <CardContent className="pt-6">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <Label>Período</Label>
                <Select value={period} onValueChange={(v) => handlePeriodChange(v as PeriodKey)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {(Object.keys(PERIOD_LABELS) as PeriodKey[]).map((k) => (
                      <SelectItem key={k} value={k}>{PERIOD_LABELS[k]}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label>Data inicial</Label>
                <Input type="date" value={range.from} onChange={(e) => { setPeriod("custom"); onRangeChange({ ...range, from: e.target.value }); }} />
              </div>
              <div>
                <Label>Data final</Label>
                <Input type="date" value={range.to} onChange={(e) => { setPeriod("custom"); onRangeChange({ ...range, to: e.target.value }); }} />
              </div>
            </div>
            <p className="text-xs text-muted-foreground mt-3">
              O período acima vale para o faturamento bruto, o extrato e as taxas. Os repasses a realizar têm
              filtro próprio abaixo (começando no dia atual).
            </p>
          </CardContent>
        </Card>

        {/* Saldos por categoria */}
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4">
          <Card><CardContent className="pt-6"><div className="flex justify-between"><span className="text-sm text-muted-foreground">Disponível</span><Wallet className="w-5 h-5 text-primary" /></div><p className="text-2xl font-bold mt-2">{BRL(b.available)}</p><p className="text-xs text-muted-foreground mt-1">Recebido e livre, antes das obrigações</p></CardContent></Card>
          <Card><CardContent className="pt-6"><div className="flex justify-between"><span className="text-sm text-muted-foreground">A receber (pendente)</span><Clock3 className="w-5 h-5 text-primary" /></div><p className="text-2xl font-bold mt-2">{BRL(b.pending)}</p><p className="text-xs text-muted-foreground mt-1">Pagamentos ainda não confirmados</p></CardContent></Card>
          <Card><CardContent className="pt-6"><div className="flex justify-between"><span className="text-sm text-muted-foreground">Reservado</span><Lock className="w-5 h-5 text-primary" /></div><p className="text-2xl font-bold mt-2">{BRL(b.reserved)}</p><p className="text-xs text-muted-foreground mt-1">Reservas futuras (ex.: salários — sem folha neste passo)</p></CardContent></Card>
          <Card><CardContent className="pt-6"><div className="flex justify-between"><span className="text-sm text-muted-foreground">Bloqueado</span><Lock className="w-5 h-5 text-destructive" /></div><p className="text-2xl font-bold mt-2">{BRL(b.blocked)}</p><p className="text-xs text-muted-foreground mt-1">Contestações e valores retidos</p></CardContent></Card>
          <Card><CardContent className="pt-6"><div className="flex justify-between"><span className="text-sm text-muted-foreground">Em transferência</span><RefreshCw className="w-5 h-5 text-primary" /></div><p className="text-2xl font-bold mt-2">{BRL(b.in_transit)}</p><p className="text-xs text-muted-foreground mt-1">Repasses em processamento</p></CardContent></Card>
        </div>

        {/* Valor líquido */}
        <Card className="border-primary/20">
          <CardHeader><CardTitle className="flex items-center gap-2"><Landmark className="w-5 h-5" /> Valor líquido</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex justify-between"><span>Disponível</span><span>{BRL(b.available)}</span></div>
            <div className="flex justify-between"><span>Repasses a realizar</span><span>− {BRL(data.participantsToSend.reduce((s, p) => s + p.total, 0))}</span></div>
            <div className="flex justify-between"><span>Taxas a pagar para a Zailom</span><span>− {BRL(data.fees.zailom)}</span></div>
            <div className="flex justify-between"><span>Reservado</span><span>− {BRL(b.reserved)}</span></div>
            <div className="flex justify-between border-t pt-2 font-bold text-base"><span>Valor líquido</span><span className={data.net < 0 ? "text-destructive" : ""}>{BRL(data.net)}</span></div>
            <div className="flex justify-between"><span>Disponível para saque</span><span className="font-semibold">{BRL(data.withdrawable)}</span></div>
            <p className="text-xs text-muted-foreground">
              O líquido deduz tudo o que já tem destinação (repasses, taxas e reservas). O “disponível para
              saque” nunca passa do líquido e trava em R$ 0 quando as obrigações consomem o saldo.
            </p>
          </CardContent>
        </Card>

        {/* Faturamento bruto com gráfico */}
        <Card>
          <CardHeader><CardTitle>Faturamento bruto no período</CardTitle></CardHeader>
          <CardContent>
            <p className="text-3xl font-bold text-gradient mb-1">{BRL(data.gross)}</p>
            <p className="text-xs text-muted-foreground mb-4">
              Soma dos pagamentos confirmados recebidos por {isCompany ? "a empresa" : "você"} no período
              (fonte: <code>booking_payments</code>).
            </p>
            {chartData.length === 0 ? (
              <EmptyChart message="Sem recebimentos confirmados no período" />
            ) : (
              <div style={{ height: 300 }}>
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={data.grossByDay} margin={{ top: 10, right: 10, bottom: 10, left: 10 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--primary) / 0.12)" />
                    <XAxis dataKey="label" tick={{ fill: "hsl(var(--muted-foreground))", fontSize: 11 }} axisLine={{ stroke: "hsl(var(--border))" }} />
                    <YAxis tick={{ fill: "hsl(var(--muted-foreground))", fontSize: 11 }} tickFormatter={(v: number) => BRL(v)} axisLine={{ stroke: "hsl(var(--border))" }} />
                    <Tooltip
                      contentStyle={{ backgroundColor: "hsl(var(--popover))", border: "1px solid hsl(var(--primary) / 0.5)", borderRadius: 8, fontSize: 12 }}
                      labelStyle={{ color: "hsl(var(--popover-foreground))", fontWeight: 600 }}
                      formatter={(v: any) => [BRL(Number(v)), "Bruto"]}
                    />
                    <Bar dataKey="bruto" radius={[6, 6, 0, 0]} fill="hsl(var(--primary))" />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Saldos a receber */}
        <Card>
          <CardHeader><CardTitle>Saldos a receber</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex justify-between"><span>Pagamentos pendentes (a confirmar)</span><span>{BRL(data.toReceive.pendingPayments)}</span></div>
            <div className="flex justify-between"><span>Repasses pendentes a receber</span><span>{BRL(data.toReceive.pendingPayouts)}</span></div>
            <div className="flex justify-between border-t pt-2 font-bold"><span>Total a receber</span><span>{BRL(data.toReceive.total)}</span></div>
            <p className="text-xs text-muted-foreground">
              {isCompany
                ? "Repasses a receber são os valores que autônomos devem repassar à empresa no fluxo direto (direct_to_autonomous)."
                : "Repasses a receber são os valores que a empresa deve repassar a você no fluxo via empresa (via_company)."}
            </p>
          </CardContent>
        </Card>

        {/* Repasses a realizar */}
        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2"><Handshake className="w-5 h-5" /> Repasses a realizar</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div><Label>Data inicial</Label><Input type="date" value={dueFrom} onChange={(e) => setDueFrom(e.target.value)} /></div>
              <div><Label>Data final</Label><Input type="date" value={dueTo} onChange={(e) => setDueTo(e.target.value)} /></div>
            </div>
            <p className="text-xs text-muted-foreground">
              O filtro começa no dia atual. A data usada é a de vencimento do repasse (<code>scheduled_for</code>)
              ou, quando não há agendamento, a data de criação.
            </p>
            {sendFiltered.length === 0 ? (
              <p className="text-sm text-muted-foreground py-4 text-center">Nenhum repasse a realizar neste filtro.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead><tr className="border-b text-left"><th className="py-3 pr-4">{isCompany ? "Participante a receber" : "Destinatário"}</th><th className="py-3 pr-4">Repasses</th><th className="py-3 pr-4">Próximo vencimento</th><th className="py-3 pr-4 text-right">Total a repassar</th><th className="py-3 text-right">Ação</th></tr></thead>
                  <tbody>
                    {sendFiltered.map((p) => {
                      const statuses = sendStatusByEmployee.get(p.employee_id) || new Set<string>();
                      const hasPending = statuses.has("pending");
                      const hasFailed = statuses.has("failed");
                      return (
                        <tr key={p.employee_id} className="border-b last:border-0">
                          <td className="py-3 pr-4 font-medium">{isCompany ? p.employee_name : "Empresa"}</td>
                          <td className="py-3 pr-4">{p.count}</td>
                          <td className="py-3 pr-4">{fmtDate(p.nextDue)}</td>
                          <td className="py-3 pr-4 text-right">{BRL(p.total)}</td>
                          <td className="py-3 text-right">
                            {hasFailed && !hasPending ? (
                              <Badge variant="destructive">Falhou — análise manual</Badge>
                            ) : (
                              <Button size="sm" disabled={!data.canManage || repaying === p.employee_id || !hasPending} onClick={() => handleRepayParticipant(p)}>
                                {repaying === p.employee_id && <RefreshCw className="w-3.5 h-3.5 mr-1 animate-spin" />}
                                <Send className="w-3.5 h-3.5 mr-1" /> Repassar
                              </Button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {!data.canManage && isCompany && (
              <p className="text-xs text-muted-foreground">Você pode ver os repasses, mas só quem tem finance.manage pode executar o repasse.</p>
            )}
            {receiveFiltered.length > 0 && (
              <div>
                <p className="text-sm font-medium mb-2">A receber neste filtro</p>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead><tr className="border-b text-left"><th className="py-3 pr-4">{isCompany ? "Autônomo que deve repassar" : "Empresa"}</th><th className="py-3 pr-4">Repasses</th><th className="py-3 pr-4 text-right">Total a receber</th></tr></thead>
                    <tbody>
                      {receiveFiltered.map((p) => (
                        <tr key={p.employee_id} className="border-b last:border-0">
                          <td className="py-3 pr-4 font-medium">{isCompany ? p.employee_name : "Empresa"}</td>
                          <td className="py-3 pr-4">{p.count}</td>
                          <td className="py-3 pr-4 text-right">{BRL(p.total)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Taxas */}
        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2"><Receipt className="w-5 h-5" /> Taxas no período</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex justify-between"><span>Taxa do gateway</span><span>{BRL(data.fees.gateway)}</span></div>
            <p className="text-xs text-muted-foreground">O gateway não informa a taxa cobrada em booking_payments; sem dado, o valor é R$ 0.</p>
            <div className="flex justify-between"><span>Taxa por serviço</span><span>{BRL(data.fees.perService)}</span></div>
            <p className="text-xs text-muted-foreground">Taxa por serviço ainda não existe — fica para a configuração dos acordos comerciais.</p>
            <div className="flex justify-between"><span>Taxa da Zailom no período</span><span>{BRL(data.fees.zailomPeriod)}</span></div>
            <p className="text-xs text-muted-foreground">
              {data.fees.zailomRule
                ? `Regra ativa: ${num(data.fees.zailomRule.fee_pct)}% + ${BRL(num(data.fees.zailomRule.fee_fixed))} por recebimento (base: ${data.fees.zailomRule.base === "company_share" ? "parte da empresa" : "bruto"}).`
                : "Sem regra da Zailom definida para a empresa — taxa R$ 0. A regra vem do Zailom Pay e será configurada nos acordos comerciais."}
            </p>
            <div className="flex justify-between border-t pt-2 font-bold"><span>Total de taxas no período</span><span>{BRL(data.fees.total)}</span></div>
          </CardContent>
        </Card>

        {/* Taxas a pagar para a Zailom */}
        <Card>
          <CardHeader><CardTitle>Taxas a pagar para a Zailom</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex justify-between"><span>Total acumulado a pagar</span><span className="font-bold">{BRL(data.fees.zailom)}</span></div>
            <p className="text-xs text-muted-foreground">
              {isCompany
                ? "Calculado sobre os recebimentos confirmados da empresa, conforme a regra do Zailom Pay para a empresa. Sem regra personalizada ou padrão, o valor é R$ 0."
                : "A taxa da Zailom é devida pela empresa, não pelo autônomo — por isso aqui é R$ 0."}
            </p>
          </CardContent>
        </Card>

        {/* Extrato */}
        <Card>
          <CardHeader><CardTitle>Extrato — recebimentos e saídas</CardTitle></CardHeader>
          <CardContent>
            {data.statement.length === 0 ? (
              <p className="text-sm text-muted-foreground py-6 text-center">Nenhum lançamento no período.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead><tr className="border-b text-left"><th className="py-3 pr-4">Data</th><th className="py-3 pr-4">Descrição</th><th className="py-3 pr-4">Categoria</th><th className="py-3 pr-4">Movimento</th><th className="py-3 text-right">Valor</th></tr></thead>
                  <tbody>
                    {data.statement.map((row) => (
                      <tr key={row.id} className="border-b last:border-0">
                        <td className="py-3 pr-4">{fmtDate(row.date)}</td>
                        <td className="py-3 pr-4">{row.description}</td>
                        <td className="py-3 pr-4"><Badge variant="secondary">{CATEGORY_LABEL[row.category]}</Badge></td>
                        <td className="py-3 pr-4">
                          <span className="inline-flex items-center gap-1">
                            {row.direction === "in" ? <ArrowDownToLine className="w-3.5 h-3.5 text-green-500" /> : <ArrowUpFromLine className="w-3.5 h-3.5 text-destructive" />}
                            {row.direction === "in" ? "Entrada" : "Saída"}
                          </span>
                        </td>
                        <td className={`py-3 text-right font-medium ${row.direction === "in" ? "text-green-500" : "text-destructive"}`}>
                          {row.direction === "in" ? "+" : "−"} {BRL(row.amount)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="text-xs text-muted-foreground mt-4">
              {data.ledgerAvailable
                ? "Extrato do ledger (migration 2268): cada linha é um lançamento com origem em booking_payments ou autonomous_payouts."
                : "Extrato derivado (ledger inativo): os lançamentos passam a ser registrados quando a migration 2268 for aplicada."}
            </p>
          </CardContent>
        </Card>
      </div>
    </BusinessLayout>
  );
}
