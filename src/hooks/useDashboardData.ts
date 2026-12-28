import { useState, useEffect } from "react";
import { supabase } from "@/lib/supabaseClient";
import { format } from "date-fns";

export interface DateRange {
  from: Date;
  to: Date;
}

export interface DashboardData {
  // Group 1
  bookingsCount: number;
  revenue: number;
  newClients: number;
  avgTicket: number;
  // Group 2
  cancellations: number;
  attendanceRate: number;
  avgDurationMinutes: number;
  // Group 3
  receivedPix: number;
  receivedCard: number;
  receivedCash: number;
  // Group 4
  toRepayAutonomous: number;
  // Group 5
  statusCounts: Record<string, number>;
  // Group 6
  topEmployeeByRevenue: { name: string; value: number } | null;
  topEmployeeByCount: { name: string; count: number } | null;
  employeesByRevenue: { name: string; value: number }[];
  employeesByCount: { name: string; value: number }[];
  absentEmployees: number;
  reallocations: number;
  // Group 7
  mostSoldService: { name: string; count: number } | null;
  leastSoldService: { name: string; count: number } | null;
  servicesRanking: { name: string; value: number }[];
  // Group 8
  topSpender: { name: string; value: number } | null;
  mostFrequent: { name: string; count: number } | null;
  clientsBySpending: { name: string; value: number }[];
  clientsByFrequency: { name: string; value: number }[];
  inactiveClients: number;
}

const empty: DashboardData = {
  bookingsCount: 0,
  revenue: 0,
  newClients: 0,
  avgTicket: 0,
  cancellations: 0,
  attendanceRate: 0,
  avgDurationMinutes: 0,
  receivedPix: 0,
  receivedCard: 0,
  receivedCash: 0,
  toRepayAutonomous: 0,
  statusCounts: {},
  topEmployeeByRevenue: null,
  topEmployeeByCount: null,
  employeesByRevenue: [],
  employeesByCount: [],
  absentEmployees: 0,
  reallocations: 0,
  mostSoldService: null,
  leastSoldService: null,
  servicesRanking: [],
  topSpender: null,
  mostFrequent: null,
  clientsBySpending: [],
  clientsByFrequency: [],
  inactiveClients: 0,
};

// Days without booking before considered inactive
const INACTIVE_DAYS = 60; // TODO: make this a company setting

function fmt(d: Date) {
  return format(d, "yyyy-MM-dd");
}
// Limites do dia no fuso da empresa (America/Sao_Paulo, UTC-3 sem
// horário de verão): sem o offset, o PostgREST lia meia-noite UTC e
// deslocava cadastros/pagamentos da noite para o dia seguinte.
const dayStart = (d: string) => `${d}T00:00:00-03:00`;
const dayEnd = (d: string) => `${d}T23:59:59.999-03:00`;
// Valor real do agendamento: total_price (combo/desconto), não o
// preço avulso do serviço base.
const bookingValue = (b: any) =>
  Number(b.total_price ?? b.price ?? b.service?.price ?? 0);

export function useDashboardData(companyId: string | null, range: DateRange) {
  const [data, setData] = useState<DashboardData>(empty);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!companyId) return;
    let cancelled = false;


    async function fetchAll() {
      setLoading(true);
      const from = fmt(range.from);
      const to = fmt(range.to);

      try {
        const [
          bookingsRes,
          clientsRes,
          absencesRes,
          reallocRes,
          payoutSettingsRes,
        ] = await Promise.all([
          // All bookings in range with joins
          supabase
            .from("bookings")
            .select(
              "id, booking_status, start_time, end_time, booking_date, duration_minutes, total_price, price, payment_method, local_payment_method, service:services(name, price), combo:service_combos(name), employee:employees(id, name, employee_type)"
            )
            .eq("company_id", companyId)
            .gte("booking_date", from)
            .lte("booking_date", to)
            .range(0, 9999),

          // Clients created in period
          supabase
            .from("clients")
            .select("id, created_at")
            .eq("company_id", companyId)
            .gte("created_at", dayStart(from))
            .lte("created_at", dayEnd(to)),

          // Employee absences overlapping period
          supabase
            .from("employee_absences")
            .select("id")
            .eq("company_id", companyId)
            .lte("start_date", to)
            .gte("end_date", from),

          // Reallocations
          supabase
            .from("booking_reallocations")
            .select("id")
            .eq("company_id", companyId)
            .gte("created_at", dayStart(from))
            .lte("created_at", dayEnd(to)),

          // Acordo de repasse da empresa: percentual do autônomo. É a
          // mesma fonte que o Zailom Pay usa na divisão — antes o
          // Dashboard usava 50%/30% fixos, divergindo do acordo (95%).
          supabase
            .from("company_payment_settings")
            .select("autonomous_share_pct")
            .eq("company_id", companyId)
            .maybeSingle(),
        ]);

        if (cancelled) return;

        const bookings: any[] = bookingsRes.data ?? [];
        if (bookingsRes.error) console.error("bookings error", bookingsRes.error);

        // -- Group 1 --
        const activeBookings = bookings.filter((b) =>
          ["confirmed", "completed"].includes(b.booking_status)
        );
        const revenue = activeBookings.reduce((s, b) => s + bookingValue(b), 0);
        const completedCount = bookings.filter(
          (b) => b.booking_status === "completed"
        ).length;
        const avgTicket =
          activeBookings.length > 0 ? revenue / activeBookings.length : 0;

        // -- Group 2 --
        const cancelledCount = bookings.filter(
          (b) => b.booking_status === "cancelled"
        ).length;
        const noShow = bookings.filter(
          (b) => b.booking_status === "no_show"
        ).length;
        const attendanceDenominator = completedCount + noShow;
        const attendanceRate =
          attendanceDenominator > 0
            ? Math.round((completedCount / attendanceDenominator) * 100)
            : 0;

        const completedWithTimes = bookings.filter(
          (b) => b.booking_status === "completed" && Number(b.duration_minutes) > 0
        );
        const avgDuration = completedWithTimes.length
          ? Math.round(completedWithTimes.reduce((s, b) => s + Number(b.duration_minutes), 0) / completedWithTimes.length)
          : 0;

        // -- Group 3: payment method --
        // Try booking_payments table first, then payments, then column
        let pixAmt = 0,
          cardAmt = 0,
          cashAmt = 0;

        // booking_payments real: coluna é `method` (PIX/pix_direct/
        // cash/card...), status confirmed/refunded/pending. Só conta
        // confirmado e não estornado, vinculado a agendamento (hold
        // sem booking_id não é receita), pela data do pagamento.
        const { data: pmts, error: pmtsError } = await supabase
          .from("booking_payments")
          .select("method, amount, status, refund_status, booking_id, paid_at, created_at")
          .eq("company_id", companyId)
          .not("booking_id", "is", null)
          .gte("created_at", dayStart(from))
          .lte("created_at", dayEnd(to))
          .range(0, 9999);
        if (pmtsError) console.error("booking_payments error", pmtsError);
        for (const p of (pmts ?? []) as any[]) {
          if (p.status !== "confirmed" || p.refund_status === "refunded") continue;
          const amt = Number(p.amount ?? 0);
          const m = String(p.method ?? "").toLowerCase();
          if (m.includes("pix")) pixAmt += amt;
          else if (m.includes("card") || m.includes("cartao") || m.includes("cartão")) cardAmt += amt;
          else if (m === "cash" || m.includes("dinheiro") || m.includes("especie")) cashAmt += amt;
        }

        // -- Group 4: autonomous repasses --
        // Estimativa a partir do preço dos serviços de agendamentos
        // confirmados/concluídos (não dos valores de booking_payments) —
        // usa o percentual real do acordo da empresa
        // (company_payment_settings.autonomous_share_pct, padrão 95%).
        // Caminho único: o Zailom Pay recebe do cliente e repassa a
        // parte do autônomo; a empresa não recebe repasse de autônomo.
        const sharePct = Number((payoutSettingsRes as any)?.data?.autonomous_share_pct ?? 95);
        let toRepay = 0;
        for (const b of activeBookings) {
          const emp = b.employee as any;
          if (!emp || emp.employee_type !== "autonomo") continue;
          const price = bookingValue(b);
          toRepay += (price * sharePct) / 100;
        }

        // -- Group 5: status counts --
        const statusCounts: Record<string, number> = {};
        for (const b of bookings) {
          statusCounts[b.booking_status] =
            (statusCounts[b.booking_status] ?? 0) + 1;
        }

        // -- Group 6: team --
        const empRevMap: Record<string, { name: string; value: number }> = {};
        const empCntMap: Record<string, { name: string; count: number }> = {};
        for (const b of activeBookings) {
          const emp = b.employee as any;
          if (!emp) continue;
          const id = emp.id;
          const price = bookingValue(b);
          if (!empRevMap[id]) empRevMap[id] = { name: emp.name, value: 0 };
          empRevMap[id].value += price;
          if (!empCntMap[id]) empCntMap[id] = { name: emp.name, count: 0 };
          empCntMap[id].count += 1;
        }
        const empRevSorted = Object.values(empRevMap).sort((a, b) => b.value - a.value);
        const empCntSorted = Object.values(empCntMap).sort((a, b) => b.count - a.count);
        const topByRevenue = empRevSorted[0] ?? null;
        const topByCount = empCntSorted[0] ?? null;
        const employeesByRevenue = empRevSorted.slice(0, 8).map((e) => ({ name: e.name, value: e.value }));
        const employeesByCount = empCntSorted.slice(0, 8).map((e) => ({ name: e.name, value: e.count }));

        const absentEmployees = (absencesRes as any)?.data?.length ?? 0;
        const reallocations = (reallocRes as any)?.data?.length ?? 0;

        // -- Group 7: services --
        const svcMap: Record<string, { name: string; count: number }> = {};
        for (const b of activeBookings) {
          const key = (b.combo as any)?.name || (b.service as any)?.name;
          if (!key) continue;
          if (!svcMap[key]) svcMap[key] = { name: key, count: 0 };
          svcMap[key].count += 1;
        }
        const svcArr = Object.values(svcMap).sort((a, b) => b.count - a.count);
        const mostSoldService = svcArr[0] ?? null;
        const leastSoldService = svcArr[svcArr.length - 1] ?? null;
        const servicesRanking = svcArr.slice(0, 10).map((s) => ({ name: s.name, value: s.count }));

        // -- Group 8: clients --
        // Top spender + most frequent: from bookings in range
        const clientSpend: Record<string, { name: string; value: number }> = {};
        const clientFreq: Record<string, { name: string; count: number }> = {};

        // We need client info from bookings — re-query with client join
        const { data: clientBookings } = await supabase
          .from("bookings")
          .select(
            "client_id, booking_status, total_price, price, service:services(price), client:clients(name)"
          )
          .eq("company_id", companyId)
          .gte("booking_date", from)
          .lte("booking_date", to)
          .in("booking_status", ["confirmed", "completed"]);

        for (const b of clientBookings ?? []) {
          const cid = (b as any).client_id;
          const cname = (b as any).client?.name ?? "—";
          const price = bookingValue(b);
          if (!clientSpend[cid])
            clientSpend[cid] = { name: cname, value: 0 };
          clientSpend[cid].value += price;
          if (!clientFreq[cid])
            clientFreq[cid] = { name: cname, count: 0 };
          clientFreq[cid].count += 1;
        }

        const spendSorted = Object.values(clientSpend).sort((a, b) => b.value - a.value);
        const freqSorted = Object.values(clientFreq).sort((a, b) => b.count - a.count);
        const topSpender = spendSorted[0] ?? null;
        const mostFrequent = freqSorted[0] ?? null;
        const clientsBySpending = spendSorted.slice(0, 8).map((c) => ({ name: c.name, value: c.value }));
        const clientsByFrequency = freqSorted.slice(0, 8).map((c) => ({ name: c.name, value: c.count }));

        // Inactive: clients whose last booking is > INACTIVE_DAYS ago
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - INACTIVE_DAYS);
        const cutoffStr = fmt(cutoff);
        const [{ data: allClients }, { data: recentBookings }] = await Promise.all([
          supabase.from("clients").select("id").eq("company_id", companyId).range(0, 9999),
          supabase.from("bookings").select("client_id").eq("company_id", companyId)
            .gte("booking_date", cutoffStr).range(0, 9999),
        ]);
        const recentClientIds = new Set((recentBookings ?? []).map((b: any) => b.client_id));
        const inactiveClients = (allClients ?? []).filter((c: any) => !recentClientIds.has(c.id)).length;

        if (cancelled) return;

        setData({
          bookingsCount: bookings.length,
          revenue,
          newClients: (clientsRes.data ?? []).length,
          avgTicket,
          cancellations: cancelledCount,
          attendanceRate,
          avgDurationMinutes: avgDuration,
          receivedPix: pixAmt,
          receivedCard: cardAmt,
          receivedCash: cashAmt,
          toRepayAutonomous: toRepay,
          statusCounts,
          topEmployeeByRevenue: topByRevenue,
          topEmployeeByCount: topByCount,
          employeesByRevenue,
          employeesByCount,
          absentEmployees,
          reallocations,
          mostSoldService,
          leastSoldService,
          servicesRanking,
          topSpender,
          mostFrequent,
          clientsBySpending,
          clientsByFrequency,
          inactiveClients: inactiveClients ?? 0,
        });
      } catch (err) {
        console.error("useDashboardData error", err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    fetchAll();
    return () => {
      cancelled = true;
    };
  }, [companyId, range.from, range.to]);

  // TODO: comparação com período anterior
  // const previousRange = computePreviousRange(range);
  // const previousData = useDashboardData(companyId, previousRange);

  return { data, loading };
}
