import { useMemo, useState } from "react";
import {
  AlertTriangle, ArrowDownToLine, ArrowUpFromLine, Clock3, Handshake,
  Landmark, Lock, Receipt, RefreshCw, Wallet,
} from "lucide-react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { format, startOfMonth, endOfMonth, subDays } from "date-fns";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { EmptyChart } from "@/components/business/dashboard/MetricGroup";
import { ZailomPayRecipientPanel } from "@/components/business/ZailomPayRecipientPanel";
import {
  groupPayoutParticipants,
  type WalletCategory, type WalletData, type WalletMode, type WalletRange,
} from "@/hooks/useWalletData";

const BRL = (v: number) =>
  v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

const num = (v: any) => Number(v || 0);

const CATEGORY_LABEL: Record<WalletCategory, string> = {
  pending: "Pendente",
  available: "Disponível",
  reserved: "Reservado",
  blocked: "Bloqueado",
  cash_on_hand: "Caixa em espécie",
  company_balance: "Saldo da empresa",
  in_transit: "Em transferência",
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
  const [period, setPeriod] = useState<PeriodKey>("thisMonth");
  // Filtro dos repasses a realizar: começa no dia atual (fixo) e pode mudar.
  const [dueFrom, setDueFrom] = useState(todayISO());
  const [dueTo, setDueTo] = useState(todayISO());

  const isCompany = mode === "company";
  const title = isCompany ? "Carteira da empresa" : "Minha carteira";
  const subtitle = isCompany
    ? "Online, o cliente paga pelo Zailom Pay, que divide entre empresa e autônomo. No local, cartão na maquininha e Pix direto entram no saldo da empresa; dinheiro fica no caixa em espécie para a contagem do fim do dia."
    : "Sua parte dos atendimentos é creditada nesta carteira pela divisão do Zailom Pay. Você saca o disponível via PIX quando quiser.";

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
            {isCompany ? " (editável em Configurações → Pagamento)" : ""} · Funcionário fixo não
            tem carteira: o salário dele sai desta carteira via PIX nas datas de pagamento
            configuradas, e fica reservado até lá.
          </p>
        </div>

        {!data.ledgerAvailable && (
          <Card className="border-yellow-500/40 bg-yellow-500/5">
            <CardContent className="pt-6 text-sm space-y-1">
              <p className="font-medium flex items-center gap-2"><AlertTriangle className="w-4 h-4 text-yellow-500" /> Extrato em atualização</p>
              <p className="text-muted-foreground">
                Os valores abaixo vêm dos pagamentos confirmados. O histórico detalhado de
                lançamentos aparece aqui assim que a atualização da carteira for concluída no sistema.
              </p>
            </CardContent>
          </Card>
        )}

        {isCompany && data.unlinkedPayments.count > 0 && (
          <Card className="border-yellow-500/40 bg-yellow-500/5">
            <CardContent className="pt-6 text-sm space-y-1">
              <p className="font-medium flex items-center gap-2"><AlertTriangle className="w-4 h-4 text-yellow-500" /> Pagamentos sem agendamento vinculado: {BRL(data.unlinkedPayments.total)} ({data.unlinkedPayments.count})</p>
              <p className="text-muted-foreground">
                Esse valor foi recebido online, mas o agendamento não foi concluído.
                Não são os agendamentos cancelados já estornados — esses já saíram daqui.
                Ele <strong>não entra</strong> no saldo sacável, no faturamento nem nos
                relatórios. Após 24h sem virar agendamento, o sistema estorna
                automaticamente ao cliente pelo mesmo meio, com tentativas espaçadas;
                {data.unlinkedPayments.refundingCount > 0
                  ? ` ${BRL(data.unlinkedPayments.refundingTotal)} (${data.unlinkedPayments.refundingCount}) já está com o estorno em andamento e some daqui assim que o Pay confirmar.`
                  : " o registro fica guardado como prova até o estorno ser confirmado."}
              </p>
            </CardContent>
          </Card>
        )}

        {blocked && (
          <Card className="border-destructive/40 bg-destructive/5">
            <CardContent className="pt-6 text-sm space-y-1">
              <p className="font-medium flex items-center gap-2"><Lock className="w-4 h-4 text-destructive" /> Valores com destinação travada</p>
              <p className="text-muted-foreground">
                {BRL(data.obligations)} do saldo já têm destinação conhecida — salários,
                despesas, pró-labore/lucro, parte dos autônomos e taxas — e <strong>não podem
                ser sacados</strong>. Disponível para saque: {BRL(data.withdrawable)}.
                {data.netIsPartial && " Ainda há obrigações do mês aberto a calcular (veja o valor líquido parcial abaixo)."}
                {data.net < 0 && " Atenção: o saldo disponível não cobre todas as obrigações."}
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
              O período acima vale para o faturamento bruto, o extrato e as taxas. Os saldos dos cartões abaixo são acumulados desde o início, por isso não batem com a receita de um período só. Os créditos aos
              autônomos têm filtro próprio abaixo (começando no dia atual).
            </p>
          </CardContent>
        </Card>

        {/* Saldos por categoria */}
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
          <Card><CardContent className="pt-6"><div className="flex justify-between"><span className="text-sm text-muted-foreground">Disponível no Zailom Pay</span><Wallet className="w-5 h-5 text-primary" /></div><p className="text-2xl font-bold mt-2">{BRL(b.available)}</p><p className="text-xs text-muted-foreground mt-1">Saldo acumulado (não é do período), antes das obrigações</p></CardContent></Card>
          <Card><CardContent className="pt-6"><div className="flex justify-between"><span className="text-sm text-muted-foreground">Caixa em espécie</span><Wallet className="w-5 h-5 text-primary" /></div><p className="text-2xl font-bold mt-2">{BRL(b.cash_on_hand ?? 0)}</p><p className="text-xs text-muted-foreground mt-1">Dinheiro no caixa físico, para a contagem do fim do dia</p></CardContent></Card>
          <Card><CardContent className="pt-6"><div className="flex justify-between"><span className="text-sm text-muted-foreground">Pix direto/cartão local (já na conta da empresa)</span><Wallet className="w-5 h-5 text-primary" /></div><p className="text-2xl font-bold mt-2">{BRL(b.company_balance ?? 0)}</p><p className="text-xs text-muted-foreground mt-1">Já entrou no saldo total da empresa; não é espécie nem saldo sacável do Pay, porque o dinheiro já está na conta/maquininha da empresa</p></CardContent></Card>
          <Card><CardContent className="pt-6"><div className="flex justify-between"><span className="text-sm text-muted-foreground">A receber (pendente)</span><Clock3 className="w-5 h-5 text-primary" /></div><p className="text-2xl font-bold mt-2">{BRL(b.pending)}</p><p className="text-xs text-muted-foreground mt-1">Pagamentos ainda não confirmados</p></CardContent></Card>
          <Card><CardContent className="pt-6"><div className="flex justify-between"><span className="text-sm text-muted-foreground">Reservado</span><Lock className="w-5 h-5 text-primary" /></div><p className="text-2xl font-bold mt-2">{BRL(b.reserved)}</p><p className="text-xs text-muted-foreground mt-1">Salários dos fixos e custos reservados — não saca</p></CardContent></Card>
          <Card><CardContent className="pt-6"><div className="flex justify-between"><span className="text-sm text-muted-foreground">Bloqueado</span><Lock className="w-5 h-5 text-destructive" /></div><p className="text-2xl font-bold mt-2">{BRL(b.blocked)}</p><p className="text-xs text-muted-foreground mt-1">Contestações e valores retidos</p></CardContent></Card>
          <Card><CardContent className="pt-6"><div className="flex justify-between"><span className="text-sm text-muted-foreground">Em transferência</span><RefreshCw className="w-5 h-5 text-primary" /></div><p className="text-2xl font-bold mt-2">{BRL(b.in_transit)}</p><p className="text-xs text-muted-foreground mt-1">Saques e créditos em processamento</p></CardContent></Card>
        </div>

        {/* Valor líquido */}
        <Card className="border-primary/20">
          <CardHeader><CardTitle className="flex items-center gap-2"><Landmark className="w-5 h-5" /> Valor líquido{data.netIsPartial ? " (parcial)" : ""}</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex justify-between"><span>Disponível no Zailom Pay</span><span>{BRL(b.available)}</span></div>
            <div className="flex justify-between"><span>Pix direto/cartão local (já na conta da empresa)</span><span>{BRL(b.company_balance ?? 0)}</span></div>
            <div className="flex justify-between"><span>Caixa em espécie</span><span>{BRL(b.cash_on_hand ?? 0)}</span></div>
            <div className="flex justify-between font-medium"><span>Saldo total registrado</span><span>{BRL(data.totalBalance)}</span></div>
            {data.obligationLines.map((line) => (
              <div key={line.key} className="flex justify-between gap-3 text-muted-foreground">
                <span>{line.label}{line.note && line.status === "calculated" ? <span className="block text-xs">({line.note})</span> : null}</span>
                {line.amount === null
                  ? <span className="shrink-0 font-medium text-yellow-600">a calcular — fechar o mês</span>
                  : <span className="shrink-0">− {BRL(line.amount)}</span>}
              </div>
            ))}
            {(data.obligations > 0 || data.netIsPartial) && (
              <div className="flex justify-between font-medium"><span>Total de obrigações{data.netIsPartial ? " conhecidas" : ""}</span><span>− {BRL(data.obligations)}</span></div>
            )}
            <div className="flex justify-between border-t pt-2 font-bold text-base"><span>Valor líquido{data.netIsPartial ? " parcial" : ""}</span><span className={data.net < 0 ? "text-destructive" : ""}>{BRL(data.net)}</span></div>
            <div className="flex justify-between"><span>Disponível para saque pelo Pay</span><span className="font-semibold">{BRL(data.withdrawable)}</span></div>
            <p className="text-xs text-muted-foreground">
              Saldo total = Zailom Pay + Pix direto/cartão local já na conta da empresa +
              caixa em espécie. Valor líquido é esse saldo menos as obrigações com valor
              conhecido acima (fixo já entra calculado).
              {data.netIsPartial
                ? " As linhas “a calcular” dependem do fechamento do mês e ainda não entram no número — por isso o líquido é parcial, não o final."
                : ""}
              {" "}O saque pelo Pay nunca passa do livre conhecido nem do saldo que
              está no Pay; Pix/cartão local não vira saque do Pay porque já está com a empresa.
            </p>
          </CardContent>
        </Card>

        {/* Saque via PIX: só o disponível, já descontadas as reservas */}
        <Card className="border-primary/20">
          <CardHeader><CardTitle>Saque via PIX</CardTitle></CardHeader>
          <CardContent>
            <ZailomPayRecipientPanel
              scope={isCompany ? "company" : "autonomous"}
              companyId={data.company.id}
              employeeId={isCompany ? undefined : data.employee?.id}
              canManage={isCompany ? data.canManage : true}
              canWithdraw={isCompany ? data.isOwner : true}
              maxWithdrawAmount={data.withdrawable}
              showRegistration={isCompany}
            />
            <p className="text-xs text-muted-foreground mt-3">
              {isCompany
                ? "Cadastro, verificação e o código identificador ficam aqui na Carteira da empresa. Cole o código em Configurações → Pagamentos online. O saque é ato do dono, só sobre o disponível não reservado."
                : "Cadastro e verificação ficam no seu perfil, em Meu recebimento pelo Zailom Pay."}
            </p>
          </CardContent>
        </Card>

        {/* Faturamento bruto com gráfico */}
        <Card>
          <CardHeader><CardTitle>Faturamento bruto no período</CardTitle></CardHeader>
          <CardContent>
            <p className="text-3xl font-bold text-gradient mb-1">{BRL(data.gross)}</p>
            <p className="text-xs text-muted-foreground mb-4">
              Soma dos pagamentos de clientes confirmados no período, antes da divisão entre
              empresa e autônomo.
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
            <div className="flex justify-between"><span>Créditos pendentes na carteira</span><span>{BRL(data.toReceive.pendingPayouts)}</span></div>
            <div className="flex justify-between border-t pt-2 font-bold"><span>Total a receber</span><span>{BRL(data.toReceive.total)}</span></div>
            <p className="text-xs text-muted-foreground">
              {isCompany
                ? "A parte do autônomo não passa pela carteira da empresa: a divisão credita direto a carteira dele, e ele saca via PIX quando quiser."
                : "Créditos pendentes são a sua parte de atendimentos ainda em confirmação; ao confirmar, o valor entra no disponível da sua carteira."}
            </p>
          </CardContent>
        </Card>

        {/* Repasses a realizar */}
        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2"><Handshake className="w-5 h-5" /> {isCompany ? "Parte dos autônomos (crédito na carteira deles)" : "Créditos na minha carteira"}</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div><Label>Data inicial</Label><Input type="date" value={dueFrom} onChange={(e) => setDueFrom(e.target.value)} /></div>
              <div><Label>Data final</Label><Input type="date" value={dueTo} onChange={(e) => setDueTo(e.target.value)} /></div>
            </div>
            <p className="text-xs text-muted-foreground">
              O filtro começa no dia atual e usa a data prevista do crédito. A divisão do Zailom
              Pay credita a carteira de cada autônomo; o saque via PIX é pedido por ele, quando
              quiser, sobre o disponível dele.
            </p>
            {isCompany && sendFiltered.length === 0 && (
              <p className="text-sm text-muted-foreground py-4 text-center">Nenhum crédito a autônomo neste filtro.</p>
            )}
            {isCompany && sendFiltered.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead><tr className="border-b text-left"><th className="py-3 pr-4">Autônomo</th><th className="py-3 pr-4">Créditos</th><th className="py-3 pr-4">Próxima data</th><th className="py-3 text-right">Total na carteira dele</th></tr></thead>
                  <tbody>
                    {sendFiltered.map((p) => (
                      <tr key={p.employee_id} className="border-b last:border-0">
                        <td className="py-3 pr-4 font-medium">{p.employee_name}</td>
                        <td className="py-3 pr-4">{p.count}</td>
                        <td className="py-3 pr-4">{fmtDate(p.nextDue)}</td>
                        <td className="py-3 text-right">{BRL(p.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {!isCompany && receiveFiltered.length === 0 && (
              <p className="text-sm text-muted-foreground py-4 text-center">Nenhum crédito pendente neste filtro.</p>
            )}
            {receiveFiltered.length > 0 && (
              <div>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead><tr className="border-b text-left"><th className="py-3 pr-4">Origem</th><th className="py-3 pr-4">Créditos</th><th className="py-3 pr-4 text-right">Total a creditar</th></tr></thead>
                    <tbody>
                      {receiveFiltered.map((p) => (
                        <tr key={p.employee_id} className="border-b last:border-0">
                          <td className="py-3 pr-4 font-medium">Zailom Pay</td>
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
              Cada linha é um movimento desta carteira: crédito da divisão, reserva, taxa ou saída.
            </p>
          </CardContent>
        </Card>
      </div>
    </BusinessLayout>
  );
}
