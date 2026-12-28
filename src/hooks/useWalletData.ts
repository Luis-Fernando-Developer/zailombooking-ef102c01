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
//   - Quem recebe o pagamento: caminho único — o Zailom Pay recebe do
//     cliente, divide entre empresa e autônomo e repassa para as chaves
//     PIX cadastradas. O pagamento do cliente é da carteira da empresa;
//     a parte do autônomo chega como repasse (autonomous_payouts), cujo
//     valor é sempre amount_to_employee.
//   - Percentual do acordo: company_payment_settings.autonomous_share_pct
//     (padrão 95%), o mesmo que o Zailom Pay usa na divisão e o Dashboard
//     mostra. Não há 50%/30% fixos em lugar nenhum aqui.
//   - Repasse pendente é OBRIGAÇÃO, não movimento de dinheiro: não debita
//     o disponível; aparece em "repasses a realizar" e é deduzido do
//     valor líquido.
//   - Valor líquido = disponível − repasses a realizar − taxas Zailom a
//     pagar − reservado. Disponível para saque = max(0, líquido).
//   - Taxa da Zailom: só existe se houver regra ativa em
//     wallet_zailom_fee_rules; sem regra => R$ 0.
//   - Taxa por serviço: não existe (fica para os acordos comerciais).
//   - Taxa de processamento do Zailom Pay: booking_payments não traz a
//     taxa cobrada, então não entra aqui (só a regra da Zailom acima).
// ---------------------------------------------------------------------------

export type WalletMode = "company" | "autonomous";
export type WalletCategory = "pending" | "available" | "reserved" | "blocked" | "in_transit" | "cash_on_hand" | "company_balance";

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
  /** Dinheiro em especie no caixa fisico: contagem do fim do dia. */
  cash_on_hand: number;
  /** Cartao na maquininha/Pix direto: ja esta na conta da empresa.
      Entra no saldo da empresa, mas nao saca pelo Zailom Pay. */
  company_balance: number;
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
  status: string;
  mode: string;
  scheduled_for: string | null;
  paid_at: string | null;
  created_at: string;
  /** Parte do autônomo (amount_to_employee): obrigação da empresa e recebimento do autônomo. */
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
  /** Dono da empresa: só ele saca da carteira da empresa. */
  isOwner: boolean;
  settings: any;
  sharePct: number;
  balances: WalletBalances;
  gross: number;
  grossByDay: { date: string; label: string; bruto: number }[];
  fees: { perService: number; zailom: number; zailomPeriod: number; total: number; zailomRule: any | null };
  toReceive: { pendingPayments: number; pendingPayouts: number; total: number };
  payoutsToSend: PayoutRow[];
  payoutsToReceive: PayoutRow[];
  participantsToSend: ParticipantDue[];
  participantsToReceive: ParticipantDue[];
  obligations: number;
  /** Linhas de obrigações explicadas (salários, contas, reservas...). */
  obligationLines: { key: string; label: string; amount: number }[];
  /** Pró-labore/lucro de sócios confirmado e ainda não pago (2316). */
  partnerObligations: number;
  net: number;
  withdrawable: number;
  /** Pay + banco/maquininha + especie, antes das obrigacoes. */
  totalBalance: number;
  /** Saldo total registrado menos obrigacoes (contas/folha etc.). */
  companyFreeBalance: number;
  statement: LedgerRow[];
  /** Pagamentos online confirmados sem agendamento vinculado: nao e
   *  receita nem saldo sacavel ate vincular/estornar. */
  unlinkedPayments: { count: number; total: number; refundingCount: number; refundingTotal: number };
  refresh: () => Promise<void>;
}

const CONFIRMED = ["confirmed", "paid", "free"];
// Estornado é estornado em qualquer campo: se o Pay/Z2PAY já devolveu
// (refund_status/refunded_at) mas o status local atrasou, o valor não
// pode voltar a contar como saldo, bruto ou órfão — era a dupla
// contagem que fazia a carteira divergir do painel do cliente.
const isRefunded = (p: any) =>
  String(p?.status || "").toLowerCase() === "refunded" ||
  String(p?.refund_status || "").toLowerCase() === "refunded" ||
  !!p?.refunded_at;
const isConfirmed = (p: any) => CONFIRMED.includes(String(p?.status || "").toLowerCase()) && !isRefunded(p);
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
  const [isOwner, setIsOwner] = useState(false);
  const [ledgerAvailable, setLedgerAvailable] = useState(false);
  const [balances, setBalances] = useState<WalletBalances>({ pending: 0, available: 0, reserved: 0, blocked: 0, in_transit: 0, cash_on_hand: 0, company_balance: 0 });
  const [statement, setStatement] = useState<LedgerRow[]>([]);
  const [payouts, setPayouts] = useState<PayoutRow[]>([]);
  const [feeRule, setFeeRule] = useState<any>(null);
  const [reservesTotal, setReservesTotal] = useState(0);
  const [reservesByKind, setReservesByKind] = useState<Record<string, number>>({});
  const [billsPending, setBillsPending] = useState(0);
  const [proLaboreObligation, setProLaboreObligation] = useState(0);
  const [partnerObligations, setPartnerObligations] = useState(0);
  const [allTimeGross, setAllTimeGross] = useState(0);
  const [unlinkedPayments, setUnlinkedPayments] = useState({ count: 0, total: 0, refundingCount: 0, refundingTotal: 0 });
  const [reloadKey, setReloadKey] = useState(0);

  const sharePct = num(settings?.autonomous_share_pct ?? 95);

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
          .select("id,name,employee_type,role,user_id,is_active")
          .eq("company_id", c.id)
          .eq("user_id", auth.user.id)
          .maybeSingle();
        if (!cancelled && emp) setEmployee(emp);

        const ownerByEmail =
          String(c.owner_email || "").trim().toLowerCase() ===
          String(auth.user.email || "").trim().toLowerCase();
        // Owner legado: role='owner' só vale com vínculo ativo, igual ao
        // banco (user_has_company_permission, 2328) — senão o front
        // mostra formulário que a RLS nega ao salvar.
        const isOwner = ownerByEmail || (emp?.role === "owner" && emp?.is_active !== false);
        if (!cancelled) setIsOwner(isOwner);

        if (mode === "autonomous") {
          if (!emp || emp.employee_type !== "autonomo") {
            setAllowed(false);
            setAllowedReason("Esta carteira é do profissional autônomo. Você não tem um vínculo de autônomo nesta empresa.");
            return;
          }
          setAllowed(true);
          // O repasse é executado pelo Zailom Pay — ninguém repassa na
          // mão pela carteira, então não há ação de gestão aqui.
          setCanManage(false);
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
            .select("autonomous_share_pct")
            .eq("company_id", c.id)
            .maybeSingle(),
          supabase
            .from("employees")
            .select("id,name,employee_type")
            .eq("company_id", c.id),
          supabase
            .from("booking_payments")
            .select("id,booking_id,status,method,amount,created_at,paid_at,provider,refund_status,refunded_at")
            .eq("company_id", c.id)
            .order("created_at", { ascending: false })
            .limit(2000),
          (supabase as any)
            .from("autonomous_payouts")
            .select("id,booking_id,employee_id,amount_total,amount_to_employee,status,mode,scheduled_for,paid_at,created_at")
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

        // Caminho único: o pagamento do cliente é recebido pelo Zailom
        // Pay para a empresa; a parte do autônomo chega como repasse.
        // Logo, booking_payments só alimenta a carteira da empresa.
        const mine = (_p: any) => mode === "company";

        // Bruto acumulado (sem filtro de período): base da taxa Zailom a pagar.
        const unlinked = payRows.filter(
          (p) => isConfirmed(p) && mine(p) && p.provider !== "local" && !p.booking_id
        );
        const refunding = unlinked.filter((p) =>
          ["requested", "processing"].includes(String(p.refund_status || "").toLowerCase()));
        setUnlinkedPayments({
          count: unlinked.length,
          total: unlinked.reduce((s, p) => s + num(p.amount), 0),
          refundingCount: refunding.length,
          refundingTotal: refunding.reduce((s, p) => s + num(p.amount), 0),
        });
        setAllTimeGross(
          payRows
            .filter((p) => isConfirmed(p) && mine(p) && p.provider !== "local" && p.booking_id)
            .reduce((s, p) => s + num(p.amount), 0)
        );

        const payoutRows: PayoutRow[] = ((payoutsRes.data || []) as any[]).map((p) => ({
          ...p,
          employee_name: empById.get(p.employee_id)?.name || "Autônomo",
          amount: num(p.amount_to_employee),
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
              (supabase as any).from("wallet_balances").select("pending,available,reserved,blocked,in_transit,cash_on_hand,company_balance").eq("wallet_id", walletId).maybeSingle(),
              (supabase as any)
                .from("wallet_ledger_entries")
                .select("id,entry_date,description,category,direction,amount,source_type,occurred_at,booking_id")
                .eq("wallet_id", walletId)
                .gte("entry_date", range.from)
                .lte("entry_date", range.to)
                .order("occurred_at", { ascending: false })
                .limit(100),
            ]);
            if (bal) {
              setBalances({
                pending: num(bal.pending),
                available: num(bal.available) - unlinked.reduce((sum, p) => sum + num(p.amount), 0),
                reserved: num(bal.reserved),
                blocked: num(bal.blocked),
                in_transit: num(bal.in_transit),
                cash_on_hand: num(bal.cash_on_hand),
                company_balance: num(bal.company_balance),
              });
              setStatement(((entries || []) as any[]).map((e) => ({
                id: e.id,
                date: dateOnly(e.occurred_at || e.entry_date),
                description: e.source_type === "booking_payment" && !e.booking_id ? "Pagamento sem agendamento vinculado (a conciliar)" : e.description || "",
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
            .select("amount,wallet_id,kind")
            .eq("company_id", c.id)
            .eq("active", true);
          const rows: any[] = reserves || [];
          const mine = rows.filter((r) => (mode === "company" ? true : walletId ? r.wallet_id === walletId : false));
          setReservesTotal(mine.reduce((s, r) => s + num(r.amount), 0));
          const byKind: Record<string, number> = {};
          for (const r of mine) byKind[r.kind || "other"] = (byKind[r.kind || "other"] || 0) + num(r.amount);
          setReservesByKind(byKind);
        } catch {
          setReservesTotal(0);
        }

        // Sócios (2316): fechamento confirmado e item pendente é
        // obrigação da carteira da empresa — o dono não saca esse
        // dinheiro como se estivesse livre. Antes da migration, zero.
        if (mode === "company") {
          try {
            const { data: partnerItems } = await (supabase as any)
              .from("partner_closing_items")
              .select("amount, kind, partner_profit_closings!inner(status)")
              .eq("company_id", c.id)
              .eq("payment_status", "pending")
              .eq("partner_profit_closings.status", "confirmed");
            setPartnerObligations(((partnerItems || []) as any[]).reduce((sum, i) => sum + num(i.amount), 0));
            // Contas pendentes ainda sem reserva também são obrigação:
            // livre total não pode ignorar conta só porque ninguém
            // clicou em reservar.
            const { data: bills } = await (supabase as any)
              .from("company_bills").select("amount,status")
              .eq("company_id", c.id).eq("status", "pending");
            setBillsPending(((bills || []) as any[]).reduce((sum, b) => sum + num(b.amount), 0));
            // Pró-labore do mês sem fechamento confirmado.
            const { data: partners } = await (supabase as any)
              .from("company_partners")
              .select("pro_labore_amount,works_in_operation,active")
              .eq("company_id", c.id);
            const confirmedProLabore = ((partnerItems || []) as any[])
              .filter((i) => i.kind === "pro_labore")
              .reduce((sum, i) => sum + num(i.amount), 0);
            const monthlyProLabore = ((partners || []) as any[])
              .filter((x) => x.active !== false && x.works_in_operation)
              .reduce((sum, x) => sum + num(x.pro_labore_amount), 0);
            setProLaboreObligation(Math.max(0, monthlyProLabore - confirmedProLabore));
          } catch {
            setPartnerObligations(0);
            setBillsPending(0);
            setProLaboreObligation(0);
          }
        } else {
          setPartnerObligations(0);
          setBillsPending(0);
          setProLaboreObligation(0);
        }

        // --- Fallback derivado (sem ledger): mesmos números, calculados
        // das fontes de verdade. Também alimenta o extrato derivado.
        if (!ledgerOk) {
          const confirmedMine = payRows.filter((p) => isConfirmed(p) && mine(p) && (p.provider === "local" || p.booking_id));
          const pendingMine = payRows.filter((p) => String(p.status).toLowerCase() === "pending" && mine(p));
          const receivedConfirmed = confirmedMine.filter((p) => p.provider !== "local").reduce((s, p) => s + num(p.amount), 0);
          const receivedCompanyBalance = confirmedMine
            .filter((p) => p.provider === "local" && ["pix_direct", "card_machine"].includes(p.method))
            .reduce((s, p) => s + num(p.amount), 0);
          const receivedCash = confirmedMine
            .filter((p) => p.provider === "local" && !["pix_direct", "card_machine"].includes(p.method))
            .reduce((s, p) => s + num(p.amount), 0);
          const pendingAmount = pendingMine.reduce((s, p) => s + num(p.amount), 0);

          // Repasses pagos/processando que SAÍRAM desta carteira.
          let sentPaid = 0;
          let sentProcessing = 0;
          for (const p of payoutRows) {
            // Repasse sai da obrigação da empresa (executado pelo Zailom Pay).
            if (mode !== "company") continue;
            if (p.status === "paid") sentPaid += p.amount;
            else if (p.status === "processing") sentProcessing += p.amount;
          }
          // Repasses pagos que ENTRARAM nesta carteira.
          let receivedPayouts = 0;
          for (const p of payoutRows) {
            const receives = mode === "autonomous" && p.employee_id === myEmpId;
            if (receives && p.status === "paid") receivedPayouts += p.amount;
          }
          setBalances({
            pending: pendingAmount,
            available: receivedConfirmed + receivedPayouts - sentPaid - sentProcessing,
            reserved: 0,
            blocked: 0,
            in_transit: sentProcessing,
            cash_on_hand: receivedCash,
            company_balance: receivedCompanyBalance,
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
            } else if (isConfirmed(p) && (p.provider === "local" || p.booking_id)) {
              const isLocal = p.provider === "local";
              const localCategory = ["pix_direct", "card_machine"].includes(p.method) ? "company_balance" : "cash_on_hand";
              derived.push({ id: `pay-${p.id}`, date: d, description: isLocal ? (localCategory === "company_balance" ? `Saldo da empresa (cartão/Pix direto) — ${label}` : `Caixa em espécie — ${label}`) : `Recebimento — ${label}`, category: isLocal ? localCategory : "available", direction: "in", amount: num(p.amount), source_type: "booking_payment" });
            }
          }
          for (const p of payoutRows) {
            const d = dateOnly(p.paid_at || p.created_at);
            if (d < range.from || d > range.to) continue;
            const sends = mode === "company";
            const receives = mode === "autonomous" && p.employee_id === myEmpId;
            if (p.status === "paid" && sends) {
              derived.push({ id: `out-${p.id}`, date: d, description: `Parte do autônomo creditada na carteira dele — ${p.employee_name}`, category: "available", direction: "out", amount: p.amount, source_type: "autonomous_payout" });
            }
            if (p.status === "paid" && receives) {
              derived.push({ id: `in-${p.id}`, date: d, description: `Crédito na sua carteira (divisão do Zailom Pay) — ${p.employee_name}`, category: "available", direction: "in", amount: p.amount, source_type: "autonomous_payout" });
            }
            if (p.status === "processing" && sends) {
              derived.push({ id: `tr-${p.id}`, date: d, description: `Parte do autônomo em processamento — ${p.employee_name}`, category: "in_transit", direction: "in", amount: p.amount, source_type: "autonomous_payout" });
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
    let grossPay = 0;
    const byDay = new Map<string, number>();
    for (const row of statement) {
      if (row.source_type === "booking_payment" && ["available", "cash_on_hand", "company_balance"].includes(row.category) && row.direction === "in" && !row.description.includes("sem agendamento vinculado")) {
        gross += row.amount;
        if (row.category === "available") grossPay += row.amount;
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

    // Repasses: na carteira da empresa são obrigação a realizar pelo
    // Zailom Pay; na do autônomo, valores a receber do Zailom Pay.
    const isSender = (_p: PayoutRow) => mode === "company";
    const isReceiver = (_p: PayoutRow) => mode === "autonomous";
    const actionable = (p: PayoutRow) => ["pending", "processing", "failed"].includes(p.status);
    // Na carteira do autônomo, só os repasses do próprio profissional.
    const ownPayout = (p: PayoutRow) => (mode === "autonomous" ? p.employee_id === employee?.id : true);
    const toSend = payouts.filter((p) => isSender(p) && actionable(p) && ownPayout(p));
    const toReceiveList = payouts.filter((p) => isReceiver(p) && actionable(p) && ownPayout(p));
    const toSendPending = toSend.filter((p) => p.status === "pending" || p.status === "failed");
    const toReceivePending = toReceiveList.filter((p) => p.status === "pending" || p.status === "failed");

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
    const zailomPeriod = mode === "company" ? zailomFeeFor(grossPay) : 0;
    const zailomTotal = mode === "company" ? zailomFeeFor(allTimeGross) : 0;

    const toSendTotal = toSendPending.reduce((s, p) => s + p.amount, 0);
    // Reserva efetiva: com ledger, vem da view; sem ledger, das reservas
    // lidas de wallet_reserves (o retorno do hook aplica a mesma regra).
    const effectiveReserved = ledgerAvailable ? balances.reserved : reservesTotal;
    // Fechamento de sócio já reservado está dentro de effectiveReserved:
    // só entra de novo o que passar da reserva (sem contar duas vezes).
    const partnerExtra = mode === "company"
      ? Math.max(0, partnerObligations - (reservesByKind.partner || 0)) : 0;
    const obligationLines = [
      { key: "autonomous", label: "Parte dos profissionais autônomos (carteira deles)", amount: toSendTotal },
      { key: "fees", label: "Taxas a pagar para a Zailom", amount: zailomTotal },
      { key: "salary", label: "Salários dos funcionários fixos (reservado)", amount: reservesByKind.salary || 0 },
      { key: "bills_reserved", label: "Contas da empresa reservadas", amount: reservesByKind.bill || 0 },
      { key: "bills_pending", label: "Contas da empresa pendentes (ainda sem reserva)", amount: mode === "company" ? billsPending : 0 },
      { key: "partner_reserved", label: "Pró-labore/lucro de sócios reservado", amount: reservesByKind.partner || 0 },
      { key: "partner_pending", label: "Pró-labore/lucro de sócios confirmado a pagar", amount: partnerExtra },
      { key: "pro_labore", label: "Pró-labore do mês ainda sem fechamento", amount: mode === "company" ? proLaboreObligation : 0 },
      { key: "other_reserved", label: "Outras reservas com destinação", amount: Math.max(0, effectiveReserved - (reservesByKind.salary || 0) - (reservesByKind.bill || 0) - (reservesByKind.partner || 0)) },
    ].filter((l) => l.amount > 0);
    const obligations = obligationLines.reduce((sum, l) => sum + l.amount, 0);
    const totalBalance = balances.available + (balances.company_balance || 0) + (balances.cash_on_hand || 0);
    // Valor líquido/livre total: saldo total registrado (Pay + conta
    // da empresa com Pix direto/cartão local + espécie) menos
    // obrigações. Saque pelo Pay: nunca passa do que está no Pay nem
    // do livre total — Pix/cartão local já está na conta da empresa,
    // não vira saldo sacável do Pay.
    const companyFreeBalance = totalBalance - obligations;
    const net = companyFreeBalance;
    const withdrawable = Math.min(Math.max(0, balances.available), Math.max(0, companyFreeBalance));

    return {
      gross,
      grossByDay,
      fees: {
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
      obligations,
      obligationLines,
      partnerObligations: mode === "company" ? partnerObligations : 0,
      net,
      withdrawable,
      totalBalance,
      companyFreeBalance,
    };
  }, [statement, payouts, mode, employee?.id, range.from, range.to, balances, feeRule, allTimeGross, sharePct, ledgerAvailable, reservesTotal, reservesByKind, partnerObligations, billsPending, proLaboreObligation]);


  return {
    loading,
    ledgerAvailable,
    allowed,
    allowedReason,
    company,
    employee,
    currentUser,
    canManage,
    isOwner,
    settings,
    sharePct,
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
    obligations: computed.obligations,
    obligationLines: computed.obligationLines,
    partnerObligations: computed.partnerObligations,
    net: computed.net,
    withdrawable: computed.withdrawable,
    totalBalance: computed.totalBalance,
    companyFreeBalance: computed.companyFreeBalance,
    statement,
    unlinkedPayments,
    refresh,
  };
}
