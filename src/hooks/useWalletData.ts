import { useCallback, useEffect, useMemo, useState } from "react";
import { supabase } from "@/lib/supabaseClient";

// ---------------------------------------------------------------------------
// useWalletData — dados da carteira da empresa OU do autônomo.
//
// Fontes (nesta ordem de preferência):
//   1. Ledger (wallets / wallet_ledger_entries / wallet_balances, migration
//      2268): saldos por categoria e extrato. O ledger é derivado de
//      booking_payments + autonomous_payouts por refresh_wallet_ledger().
//   2. Derivação direta (fallback enquanto a migration 2268 não foi
//      aplicada): os mesmos números calculados de booking_payments +
//      autonomous_payouts + company_payment_settings. A tela avisa que o
//      ledger ainda não está ativo (ledgerAvailable = false).
//
// Regras de cálculo (iguais nos dois caminhos):
//   - Fonte de verdade do recebido: booking_payments confirmados
//     (status confirmed/paid/free). NUNCA services.price.
//   - Quem recebe o pagamento: fluxo resolvido como no motor de repasse
//     (override do funcionário > fluxo da empresa): direct_to_autonomous
//     + employee_type='autonomo' => carteira do autônomo; senão, empresa.
//   - Percentual do acordo: company_payment_settings.autonomous_share_pct
//     (padrão 95%), o mesmo do motor de repasse e do Dashboard. Não há
//     50%/30% fixos em lugar nenhum aqui.
//   - Repasse pendente é OBRIGAÇÃO, não movimento de dinheiro: não debita
//     o disponível; aparece em "repasses a realizar" e é deduzido do
//     valor líquido.
//   - Valor líquido = disponível − repasses a realizar − taxas Zailom a
//     pagar − reservado. Disponível para saque = max(0, líquido).
//   - Taxa da Zailom: só existe se houver regra ativa em
//     wallet_zailom_fee_rules; sem regra => R$ 0.
//   - Taxa por serviço: não existe (fica para os acordos comerciais).
//   - Taxa do gateway: booking_payments não traz a taxa cobrada pelo
//     gateway, então é R$ 0 com aviso.
// ---------------------------------------------------------------------------

export type WalletMode = "company" | "autonomous";
export type WalletCategory = "pending" | "available" | "reserved" | "blocked" | "in_transit";

export interface WalletRange {
  from: string; // yyyy-MM-dd
  to: string; // yyyy-MM-dd
}

export interface WalletBalances {
  pending: number;
  available: number;
  reserved: number;
  blocked: number;
  in_transit: number;
}

export interface LedgerRow {
  id: string;
  date: string;
  description: string;
  category: WalletCategory;
  direction: "in" | "out";
  amount: number;
  source_type: string;
}

export interface PayoutRow {
  id: string;
  booking_id: string | null;
  employee_id: string;
  employee_name: string;
  amount_total: number;
  amount_to_employee: number;
  amount_to_company: number;
  status: string;
  mode: string;
  scheduled_for: string | null;
  paid_at: string | null;
  created_at: string;
  payout_flow: string;
  /** Valor que esta carteira envia (toSend) ou recebe (toReceive). */
  amount: number;
}

export interface ParticipantDue {
  employee_id: string;
  employee_name: string;
  count: number;
  total: number;
  nextDue: string | null;
  bookingIds: string[];
}

export interface WalletData {
  loading: boolean;
  ledgerAvailable: boolean;
  allowed: boolean;
  allowedReason: string | null;
  company: any;
  employee: any | null;
  currentUser: any | null;
  canManage: boolean;
  settings: any;
  sharePct: number;
  payoutFlow: string;
  balances: WalletBalances;
  gross: number;
  grossByDay: { date: string; label: string; bruto: number }[];
  fees: { gateway: number; perService: number; zailom: number; zailomPeriod: number; total: number; zailomRule: any | null };
  toReceive: { pendingPayments: number; pendingPayouts: number; total: number };
  payoutsToSend: PayoutRow[];
  payoutsToReceive: PayoutRow[];
  participantsToSend: ParticipantDue[];
  participantsToReceive: ParticipantDue[];
  manualAlert: { count: number; pendingWithoutGateway: number; failed: number };
  obligations: number;
  net: number;
  withdrawable: number;
  statement: LedgerRow[];
  refresh: () => Promise<void>;
  repay: (bookingId: string) => Promise<{ ok: boolean; message?: string; error?: string }>;
}

const CONFIRMED = ["confirmed", "paid", "free"];
const num = (v: any) => Number(v || 0);
const dateOnly = (v: any) => String(v || "").slice(0, 10);

export function groupPayoutParticipants(rows: PayoutRow[]): ParticipantDue[] {
  const map = new Map<string, ParticipantDue>();
  for (const p of rows) {
    const key = p.employee_id;
    const cur = map.get(key) || {
      employee_id: key,
      employee_name: p.employee_name,
      count: 0,
      total: 0,
      nextDue: null as string | null,
      bookingIds: [] as string[],
    };
    cur.count += 1;
    cur.total += p.amount;
    const due = p.scheduled_for ? dateOnly(p.scheduled_for) : dateOnly(p.created_at);
    if (!cur.nextDue || due < cur.nextDue) cur.nextDue = due;
    if (p.booking_id) cur.bookingIds.push(p.booking_id);
    map.set(key, cur);
  }
  return Array.from(map.values()).sort((a, b) => b.total - a.total);
}

export function useWalletData(slug: string, mode: WalletMode, range: WalletRange): WalletData {
  const [loading, setLoading] = useState(true);
  const [company, setCompany] = useState<any>(null);
  const [employee, setEmployee] = useState<any>(null);
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [settings, setSettings] = useState<any>(null);
  const [allowed, setAllowed] = useState(false);
  const [allowedReason, setAllowedReason] = useState<string | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [ledgerAvailable, setLedgerAvailable] = useState(false);
  const [balances, setBalances] = useState<WalletBalances>({ pending: 0, available: 0, reserved: 0, blocked: 0, in_transit: 0 });
  const [statement, setStatement] = useState<LedgerRow[]>([]);
  const [payouts, setPayouts] = useState<PayoutRow[]>([]);
  const [feeRule, setFeeRule] = useState<any>(null);
  const [reservesTotal, setReservesTotal] = useState(0);
  const [allTimeGross, setAllTimeGross] = useState(0);
  const [reloadKey, setReloadKey] = useState(0);

  const sharePct = num(settings?.autonomous_share_pct ?? 95);
  const payoutFlow = String(settings?.payout_flow || "via_company");

  const refresh = useCallback(async () => {
    setReloadKey((k) => k + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const [{ data: auth }, { data: c, error: ce }] = await Promise.all([
          supabase.auth.getUser(),
          supabase.from("companies").select("id,name,slug,owner_email").eq("slug", slug).single(),
        ]);
        if (cancelled) return;
        if (!auth.user) {
          setAllowed(false);
          setAllowedReason("Usuário não autenticado.");
          return;
        }
        if (ce || !c) throw ce || new Error("Empresa não encontrada.");
        setCurrentUser(auth.user);
        setCompany(c);

        // Funcionário logado (para a carteira do autônomo e para permissão).
        const { data: emp } = await supabase
          .from("employees")
          .select("id,name,employee_type,role,payout_flow_override,user_id")
          .eq("company_id", c.id)
          .eq("user_id", auth.user.id)
          .maybeSingle();
        if (!cancelled && emp) setEmployee(emp);

        const isOwner =
          String(c.owner_email || "").trim().toLowerCase() ===
          String(auth.user.email || "").trim().toLowerCase();

        if (mode === "autonomous") {
          if (!emp || emp.employee_type !== "autonomo") {
            setAllowed(false);
            setAllowedReason("Esta carteira é do profissional autônomo. Você não tem um vínculo de autônomo nesta empresa.");
            return;
          }
          setAllowed(true);
          // O autônomo pode executar os repasses que ELE deve à empresa
          // (fluxo direct_to_autonomous): são os próprios repasses dele,
          // e o motor é idempotente por booking_id. Não vê nem toca na
          // carteira da empresa.
          setCanManage(true);
        } else {
          // Carteira da empresa: owner/admin ou finance.view (mesma regra do Financeiro).
          if (isOwner) {
            setAllowed(true);
            setCanManage(true);
          } else {
            const { data: perm } = await (supabase as any).rpc("get_my_company_permissions", { p_company_id: c.id });
            const codes: string[] = (perm as any)?.permissions || [];
            const role = (perm as any)?.role as string | undefined;
            const okView = (perm as any)?.success && (codes.includes("finance.view") || codes.includes("finance.manage") || codes.includes("*"));
            const okManage = codes.includes("finance.manage") || codes.includes("*");
            setAllowed(okView || role === "owner" || role === "admin");
            setCanManage(okManage || role === "owner" || role === "admin");
            if (!okView && role !== "owner" && role !== "admin") {
              setAllowedReason("Você não tem permissão para ver a carteira da empresa (finance.view).");
              return;
            }
          }
        }

        const [settingsRes, employeesRes, paymentsRes, payoutsRes] = await Promise.all([
          (supabase as any)
            .from("company_payment_settings")
            .select("autonomous_share_pct,payout_flow,payout_rule,payout_interval_days")
            .eq("company_id", c.id)
            .maybeSingle(),
          supabase
            .from("employees")
            .select("id,name,employee_type,payout_flow_override")
            .eq("company_id", c.id),
          supabase
            .from("booking_payments")
            .select("id,booking_id,status,method,amount,created_at,paid_at")
            .eq("company_id", c.id)
            .order("created_at", { ascending: false })
            .limit(2000),
          (supabase as any)
            .from("autonomous_payouts")
            .select("id,booking_id,employee_id,amount_total,amount_to_employee,amount_to_company,status,mode,scheduled_for,paid_at,created_at,payout_flow")
            .eq("company_id", c.id)
            .order("created_at", { ascending: false }),
        ]);
        if (cancelled) return;
        setSettings(settingsRes.data || null);

        const employees: any[] = employeesRes.data || [];
        const empById = new Map(employees.map((e) => [e.id, e]));
        const myEmpId = mode === "autonomous" ? emp?.id : null;

        const payRows: any[] = paymentsRes.data || [];

        // Nomes de cliente/serviço para o extrato.
        const bookingIds = Array.from(new Set(payRows.map((p) => p.booking_id).filter(Boolean)));
        let bookingsById = new Map<string, any>();
        if (bookingIds.length > 0) {
          const { data: bk } = await supabase
            .from("bookings")
            .select("id,booking_date,client_id,service_id,employee_id")
            .eq("company_id", c.id)
            .in("id", bookingIds);
          const bks: any[] = bk || [];
          const clientIds = Array.from(new Set(bks.map((b) => b.client_id).filter(Boolean)));
          const serviceIds = Array.from(new Set(bks.map((b) => b.service_id).filter(Boolean)));
          const [clRes, svRes] = await Promise.all([
            clientIds.length ? supabase.from("clients").select("id,name").eq("company_id", c.id).in("id", clientIds) : Promise.resolve({ data: [] as any[] }),
            serviceIds.length ? supabase.from("services").select("id,name").eq("company_id", c.id).in("id", serviceIds) : Promise.resolve({ data: [] as any[] }),
          ]);
          const clientsById = new Map(((clRes as any).data || []).map((x: any) => [x.id, x]));
          const servicesById = new Map(((svRes as any).data || []).map((x: any) => [x.id, x]));
          bookingsById = new Map(
            bks.map((b) => [b.id, {
              ...b,
              client: clientsById.get(b.client_id) || null,
              service: servicesById.get(b.service_id) || null,
            }])
          );
        }

        // Quem recebe cada pagamento (mesma resolução do motor de repasse:
        // override do funcionário > fluxo da empresa; só autônomo em
        // direct_to_autonomous recebe na própria carteira).
        const settingsData = settingsRes.data || {};
        const flow0 = String(settingsData.payout_flow || "via_company");
        const receiverOf = (p: any): string | null => {
          const b = bookingsById.get(p.booking_id);
          const e = b?.employee_id ? empById.get(b.employee_id) : null;
          const resolved = e?.payout_flow_override || flow0;
          if (e?.employee_type === "autonomo" && resolved === "direct_to_autonomous") return e.id as string;
          return null; // empresa
        };
        const mine = (p: any) => {
          const r = receiverOf(p);
          return mode === "company" ? r === null : r === myEmpId;
        };

        // Bruto acumulado (sem filtro de período): base da taxa Zailom a pagar.
        setAllTimeGross(
          payRows
            .filter((p) => CONFIRMED.includes(String(p.status).toLowerCase()) && mine(p))
            .reduce((s, p) => s + num(p.amount), 0)
        );

        const payoutRows: PayoutRow[] = ((payoutsRes.data || []) as any[]).map((p) => ({
          ...p,
          employee_name: empById.get(p.employee_id)?.name || "Autônomo",
          amount: p.payout_flow === "via_company" ? num(p.amount_to_employee) : num(p.amount_to_company),
        }));
        setPayouts(payoutRows);

        // --- Ledger (migration 2268): tenta sincronizar e ler; se a
        // migration ainda não foi aplicada, cai no cálculo derivado.
        let ledgerOk = false;
        let walletId: string | null = null;
        try {
          await (supabase as any).rpc("refresh_wallet_ledger", { p_company_id: c.id });
          // PostgREST: comparação com NULL usa .is(), não .eq(null).
          let walletQuery = (supabase as any)
            .from("wallets")
            .select("id")
            .eq("company_id", c.id)
            .eq("owner_type", mode === "company" ? "company" : "autonomous");
          walletQuery = mode === "company"
            ? walletQuery.is("employee_id", null)
            : walletQuery.eq("employee_id", myEmpId);
          const { data: walletRow } = await walletQuery.maybeSingle();
          walletId = walletRow?.id || null;
          if (walletId) {
            const [{ data: bal }, { data: entries }] = await Promise.all([
              (supabase as any).from("wallet_balances").select("pending,available,reserved,blocked,in_transit").eq("wallet_id", walletId).maybeSingle(),
              (supabase as any)
                .from("wallet_ledger_entries")
                .select("id,entry_date,description,category,direction,amount,source_type,occurred_at")
                .eq("wallet_id", walletId)
                .gte("entry_date", range.from)
                .lte("entry_date", range.to)
                .order("occurred_at", { ascending: false })
                .limit(100),
            ]);
            if (bal) {
              setBalances({
                pending: num(bal.pending),
                available: num(bal.available),
                reserved: num(bal.reserved),
                blocked: num(bal.blocked),
                in_transit: num(bal.in_transit),
              });
              setStatement(((entries || []) as any[]).map((e) => ({
                id: e.id,
                date: dateOnly(e.occurred_at || e.entry_date),
                description: e.description || "",
                category: e.category as WalletCategory,
                direction: e.direction as "in" | "out",
                amount: num(e.amount),
                source_type: e.source_type,
              })));
              ledgerOk = true;
            }
          }
        } catch {
          ledgerOk = false;
        }
        setLedgerAvailable(ledgerOk);

        // Regra da taxa Zailom + reservas (não dependem do ledger).
        try {
          const { data: rule } = await (supabase as any)
            .from("wallet_zailom_fee_rules")
            .select("fee_pct,fee_fixed,base,active")
            .eq("company_id", c.id)
            .maybeSingle();
          setFeeRule(rule && rule.active ? rule : null);
        } catch {
          setFeeRule(null);
        }
        try {
          const { data: reserves } = await (supabase as any)
            .from("wallet_reserves")
            .select("amount,wallet_id")
            .eq("company_id", c.id)
            .eq("active", true);
          const rows: any[] = reserves || [];
          setReservesTotal(
            rows
              .filter((r) => (mode === "company" ? true : walletId ? r.wallet_id === walletId : false))
              .reduce((s, r) => s + num(r.amount), 0)
          );
        } catch {
          setReservesTotal(0);
        }

        // --- Fallback derivado (sem ledger): mesmos números, calculados
        // das fontes de verdade. Também alimenta o extrato derivado.
        if (!ledgerOk) {
          const confirmedMine = payRows.filter((p) => CONFIRMED.includes(String(p.status).toLowerCase()) && mine(p));
          const pendingMine = payRows.filter((p) => String(p.status).toLowerCase() === "pending" && mine(p));
          const receivedConfirmed = confirmedMine.reduce((s, p) => s + num(p.amount), 0);
          const pendingAmount = pendingMine.reduce((s, p) => s + num(p.amount), 0);

          // Repasses pagos/processando que SAÍRAM desta carteira.
          let sentPaid = 0;
          let sentProcessing = 0;
          for (const p of payoutRows) {
            const sends = mode === "company"
              ? p.payout_flow === "via_company"
              : p.payout_flow === "direct_to_autonomous" && p.employee_id === myEmpId;
            if (!sends) continue;
            if (p.status === "paid") sentPaid += p.amount;
            else if (p.status === "processing") sentProcessing += p.amount;
          }
          // Repasses pagos que ENTRARAM nesta carteira.
          let receivedPayouts = 0;
          for (const p of payoutRows) {
            const receives = mode === "company"
              ? p.payout_flow === "direct_to_autonomous"
              : p.payout_flow === "via_company" && p.employee_id === myEmpId;
            if (receives && p.status === "paid") receivedPayouts += p.amount;
          }
          setBalances({
            pending: pendingAmount,
            available: receivedConfirmed + receivedPayouts - sentPaid - sentProcessing,
            reserved: 0,
            blocked: 0,
            in_transit: sentProcessing,
          });

          // Extrato derivado (mesmo formato do ledger).
          const derived: LedgerRow[] = [];
          for (const p of payRows) {
            if (!mine(p)) continue;
            const b = bookingsById.get(p.booking_id);
            const label = [b?.client?.name, b?.service?.name].filter(Boolean).join(" · ") || "Agendamento";
            const d = dateOnly(p.created_at);
            if (d < range.from || d > range.to) continue;
            if (String(p.status).toLowerCase() === "pending") {
              derived.push({ id: `pay-${p.id}`, date: d, description: `Pagamento a receber — ${label}`, category: "pending", direction: "in", amount: num(p.amount), source_type: "booking_payment" });
            } else if (CONFIRMED.includes(String(p.status).toLowerCase())) {
              derived.push({ id: `pay-${p.id}`, date: d, description: `Recebimento — ${label}`, category: "available", direction: "in", amount: num(p.amount), source_type: "booking_payment" });
            }
          }
          for (const p of payoutRows) {
            const d = dateOnly(p.paid_at || p.created_at);
            if (d < range.from || d > range.to) continue;
            const sends = mode === "company"
              ? p.payout_flow === "via_company"
              : p.payout_flow === "direct_to_autonomous" && p.employee_id === myEmpId;
            const receives = mode === "company"
              ? p.payout_flow === "direct_to_autonomous"
              : p.payout_flow === "via_company" && p.employee_id === myEmpId;
            if (p.status === "paid" && sends) {
              derived.push({ id: `out-${p.id}`, date: d, description: `Repasse enviado — ${p.employee_name}`, category: "available", direction: "out", amount: p.amount, source_type: "autonomous_payout" });
            }
            if (p.status === "paid" && receives) {
              derived.push({ id: `in-${p.id}`, date: d, description: `Repasse recebido — ${p.employee_name}`, category: "available", direction: "in", amount: p.amount, source_type: "autonomous_payout" });
            }
            if (p.status === "processing" && sends) {
              derived.push({ id: `tr-${p.id}`, date: d, description: `Repasse em transferência — ${p.employee_name}`, category: "in_transit", direction: "in", amount: p.amount, source_type: "autonomous_payout" });
            }
          }
          derived.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
          setStatement(derived.slice(0, 100));
        }
      } catch (e: any) {
        if (!cancelled) {
          setAllowed(false);
          setAllowedReason(e?.message || "Erro ao carregar carteira.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, mode, range.from, range.to, reloadKey]);

  // --- Cálculos (iguais com ledger ou com fallback derivado) -------------
  const computed = useMemo(() => {
    // Faturamento bruto no período: pagamentos confirmados recebidos por
    // esta carteira (fonte: booking_payments.amount). O extrato (ledger
    // ou derivado) já vem filtrado por carteira e período, então o bruto
    // é a soma dos créditos 'available' de origem booking_payment.
    let gross = 0;
    const byDay = new Map<string, number>();
    for (const row of statement) {
      if (row.source_type === "booking_payment" && row.category === "available" && row.direction === "in") {
        gross += row.amount;
        byDay.set(row.date, (byDay.get(row.date) || 0) + row.amount);
      }
    }
    // Série diária do gráfico (todos os dias do período, mesmo zerados).
    const grossByDay: { date: string; label: string; bruto: number }[] = [];
    {
      const start = new Date(`${range.from}T12:00:00`);
      const end = new Date(`${range.to}T12:00:00`);
      for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
        const iso = d.toISOString().slice(0, 10);
        grossByDay.push({
          date: iso,
          label: `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`,
          bruto: Math.round(((byDay.get(iso) || 0) + Number.EPSILON) * 100) / 100,
        });
      }
    }

    // Repasses: a enviar (esta carteira é a remetente) e a receber.
    const isSender = (p: PayoutRow) =>
      mode === "company"
        ? p.payout_flow === "via_company"
        : p.payout_flow === "direct_to_autonomous";
    const isReceiver = (p: PayoutRow) =>
      mode === "company"
        ? p.payout_flow === "direct_to_autonomous"
        : p.payout_flow === "via_company";
    const actionable = (p: PayoutRow) => ["pending", "processing", "failed"].includes(p.status);
    // Na carteira do autônomo, só os repasses do próprio profissional.
    const ownPayout = (p: PayoutRow) => (mode === "autonomous" ? p.employee_id === employee?.id : true);
    const toSend = payouts.filter((p) => isSender(p) && actionable(p) && ownPayout(p));
    const toReceiveList = payouts.filter((p) => isReceiver(p) && actionable(p) && ownPayout(p));
    const toSendPending = toSend.filter((p) => p.status === "pending" || p.status === "failed");
    const toReceivePending = toReceiveList.filter((p) => p.status === "pending" || p.status === "failed");

    // Alerta de configuração manual: repasse pendente sem gateway do
    // remetente (mode='pending' no motor) ou repasse que falhou. Não há
    // valor 'manual' em payout_rule hoje; o alerta é guiado pelo estado
    // real dos repasses, não por um campo inexistente.
    const pendingWithoutGateway = toSend.filter((p) => p.status === "pending" && p.mode === "pending").length;
    const failed = toSend.filter((p) => p.status === "failed").length;

    // Saldos a receber: pagamentos pendentes desta carteira + repasses
    // pendentes a receber.
    const pendingPayoutsAmount = toReceivePending.reduce((s, p) => s + p.amount, 0);

    // Taxa da Zailom: regra ativa em wallet_zailom_fee_rules; sem regra => 0.
    // Base 'gross': % sobre o bruto recebido pela empresa. Base
    // 'company_share': % sobre a parte que fica com a empresa
    // (bruto x (100 - autonomous_share_pct)%). A taxa do período usa o
    // bruto do período; o total a pagar usa o bruto acumulado.
    const zailomFeeFor = (baseAmount: number) => {
      if (!feeRule) return 0;
      const pct = num(feeRule.fee_pct);
      const fixed = num(feeRule.fee_fixed);
      const base = feeRule.base === "company_share" ? baseAmount * (1 - sharePct / 100) : baseAmount;
      return Math.round((base * (pct / 100) + fixed) * 100) / 100;
    };
    // Na carteira do autônomo a taxa é da empresa — mostra 0 e informa.
    const zailomPeriod = mode === "company" ? zailomFeeFor(gross) : 0;
    const zailomTotal = mode === "company" ? zailomFeeFor(allTimeGross) : 0;

    const toSendTotal = toSendPending.reduce((s, p) => s + p.amount, 0);
    // Reserva efetiva: com ledger, vem da view; sem ledger, das reservas
    // lidas de wallet_reserves (o retorno do hook aplica a mesma regra).
    const effectiveReserved = ledgerAvailable ? balances.reserved : reservesTotal;
    const obligations = toSendTotal + zailomTotal + effectiveReserved;
    const net = balances.available - obligations;
    const withdrawable = Math.max(0, net);

    return {
      gross,
      grossByDay,
      fees: {
        gateway: 0,
        perService: 0,
        zailom: zailomTotal,
        zailomPeriod,
        total: zailomPeriod,
        zailomRule: feeRule,
      },
      toReceive: {
        pendingPayments: balances.pending,
        pendingPayouts: pendingPayoutsAmount,
        total: balances.pending + pendingPayoutsAmount,
      },
      payoutsToSend: toSend,
      payoutsToReceive: toReceiveList,
      participantsToSend: groupPayoutParticipants(toSendPending),
      participantsToReceive: groupPayoutParticipants(toReceivePending),
      manualAlert: {
        count: pendingWithoutGateway + failed,
        pendingWithoutGateway,
        failed,
      },
      obligations,
      net,
      withdrawable,
    };
  }, [statement, payouts, mode, employee?.id, range.from, range.to, balances, feeRule, allTimeGross, sharePct, ledgerAvailable, reservesTotal]);

  const repay = useCallback(
    async (bookingId: string) => {
      try {
        const { data, error } = await supabase.functions.invoke("process-autonomous-payout", {
          body: { booking_id: bookingId },
        });
        if (error) throw error;
        const d: any = data || {};
        if (d.error) return { ok: false, error: String(d.error) };
        await refresh();
        return { ok: true, message: String(d.message || "Repasse processado.") };
      } catch (e: any) {
        return { ok: false, error: e?.message || "Falha ao repassar." };
      }
    },
    [refresh]
  );

  return {
    loading,
    ledgerAvailable,
    allowed,
    allowedReason,
    company,
    employee,
    currentUser,
    canManage,
    settings,
    sharePct,
    payoutFlow,
    balances: {
      ...balances,
      // Reservas lidas de wallet_reserves somam no 'reserved' mesmo
      // quando o ledger ainda não existe (fallback derivado zera o campo).
      reserved: ledgerAvailable ? balances.reserved : reservesTotal,
    },
    gross: computed.gross,
    grossByDay: computed.grossByDay,
    fees: computed.fees,
    toReceive: computed.toReceive,
    payoutsToSend: computed.payoutsToSend,
    payoutsToReceive: computed.payoutsToReceive,
    participantsToSend: computed.participantsToSend,
    participantsToReceive: computed.participantsToReceive,
    manualAlert: computed.manualAlert,
    obligations: computed.obligations,
    net: computed.net,
    withdrawable: computed.withdrawable,
    statement,
    refresh,
    repay,
  };
}
