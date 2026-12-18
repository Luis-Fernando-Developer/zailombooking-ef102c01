// Painel de chamadas para TV/monitor (2026-12-17, migration
// 2295). Página limpa, letras grandes: só senha de atendimento,
// nome do cliente e ponto de atendimento (PA). Chamada atual em
// destaque e últimas chamadas do dia embaixo.
//
// A TV fica logada numa conta da empresa: a leitura é por RLS de
// membro da empresa, então o painel só enxerga a própria
// empresa. Atualiza sozinho por polling de 5 segundos (sem
// realtime: simples e suficiente para uma TV na recepção).
//
// Uso (coordenador): rota sugerida
//   /:slug/admin/painel-chamadas
//   element={<RequireBusinessAuth><CallPanel /></RequireBusinessAuth>}
// Sem BusinessLayout de propósito (tela cheia para a TV). A
// empresa é resolvida pelo slug da rota, como nas outras
// páginas business; companyId por prop é aceito como alternativa
// para montar o painel dentro de outra tela.

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { Armchair, Loader2, Megaphone, MonitorOff } from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import {
  callDisplayLabel,
  todayInSaoPaulo,
  type CallQueueCall,
} from "@/lib/servicePoints";

interface Props {
  companyId?: string;
}

const db = supabase as any;
const POLL_MS = 5000;

export default function CallPanel({ companyId: companyIdProp }: Props) {
  const { slug } = useParams<{ slug: string }>();
  const [company, setCompany] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [panelEnabled, setPanelEnabled] = useState<boolean | null>(null);
  const [calls, setCalls] = useState<CallQueueCall[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => new Date());
  const [flash, setFlash] = useState(false);
  const lastCallId = useRef<string | null>(null);

  const loadCompany = useCallback(async () => {
    const query = db.from("companies").select("id,name,slug");
    const { data, error: companyError } = companyIdProp
      ? await query.eq("id", companyIdProp).single()
      : await query.eq("slug", slug).single();
    if (companyError || !data) {
      setError(
        "Empresa não encontrada. Confira o endereço e faça login nesta TV com uma conta da empresa.",
      );
      return null;
    }
    setCompany(data);
    return data as { id: string; name: string };
  }, [companyIdProp, slug]);

  const loadCalls = useCallback(async (companyId: string) => {
    const [settingsRes, callsRes] = await Promise.all([
      db
        .from("company_call_panel_settings")
        .select("panel_enabled")
        .eq("company_id", companyId)
        .maybeSingle(),
      // Tabela real no banco: service_calls (senha/nome/PA vêm
      // dos joins com bookings/clients/service_points).
      db
        .from("service_calls")
        .select(
          "id,company_id,booking_id,employee_id,service_point_id,called_at,service_point:service_points(name),booking:bookings(attendance_code,client:clients(name))",
        )
        .eq("company_id", companyId)
        .gte("called_at", `${todayInSaoPaulo()}T00:00:00-03:00`)
        .order("called_at", { ascending: false })
        .limit(12),
    ]);
    setPanelEnabled(!!settingsRes.data?.panel_enabled);
    if (callsRes.error) {
      setError(
        "Não foi possível ler as chamadas. Faça login nesta TV com uma conta da empresa.",
      );
      return;
    }
    setError(null);
    const rows = (callsRes.data ?? []).map((row: any) => ({
      id: row.id,
      company_id: row.company_id,
      booking_id: row.booking_id,
      employee_id: row.employee_id,
      service_point_id: row.service_point_id,
      service_point_name: row.service_point?.name ?? "",
      client_name: row.booking?.client?.name ?? null,
      attendance_code: row.booking?.attendance_code ?? null,
      work_date: todayInSaoPaulo(),
      status: "called" as const,
      origin: "manual" as const,
      called_at: row.called_at,
    })) as CallQueueCall[];
    setCalls(rows);
    const currentId = rows[0]?.id ?? null;
    if (currentId && lastCallId.current && currentId !== lastCallId.current) {
      setFlash(true);
      setTimeout(() => setFlash(false), 4000);
    }
    lastCallId.current = currentId;
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    (async () => {
      const resolved = await loadCompany();
      if (cancelled || !resolved) return;
      await loadCalls(resolved.id);
      timer = setInterval(() => loadCalls(resolved.id), POLL_MS);
    })();
    const clock = setInterval(() => setNow(new Date()), 1000);
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
      clearInterval(clock);
    };
  }, [loadCompany, loadCalls]);

  const current = calls[0] ?? null;
  const history = calls.slice(1, 7);

  return (
    <main className="flex min-h-screen flex-col bg-zinc-950 text-zinc-50">
      <header className="flex items-center justify-between gap-4 px-8 py-5">
        <p className="text-2xl font-semibold tracking-tight">
          {company?.name ?? "Painel de chamadas"}
        </p>
        <p className="text-2xl tabular-nums text-zinc-400">
          {now.toLocaleTimeString("pt-BR", {
            hour: "2-digit",
            minute: "2-digit",
          })}
        </p>
      </header>

      {error ? (
        <section className="flex flex-1 items-center justify-center px-8">
          <p className="max-w-2xl text-center text-3xl text-zinc-300">
            {error}
          </p>
        </section>
      ) : panelEnabled === false ? (
        <section className="flex flex-1 flex-col items-center justify-center gap-4 px-8 text-center">
          <MonitorOff className="h-16 w-16 text-zinc-500" />
          <p className="max-w-3xl text-4xl font-semibold">
            Painel de chamadas desligado
          </p>
          <p className="max-w-2xl text-2xl text-zinc-400">
            Ligue o painel nas configurações de pontos de atendimento para as
            chamadas aparecerem nesta tela.
          </p>
        </section>
      ) : panelEnabled === null ? (
        <section className="flex flex-1 items-center justify-center">
          <Loader2 className="h-12 w-12 animate-spin text-zinc-500" />
        </section>
      ) : (
        <>
          <section
            className={`flex flex-1 flex-col items-center justify-center gap-6 px-8 text-center transition-colors duration-500 ${
              flash ? "bg-emerald-950" : ""
            }`}
          >
            {current ? (
              <>
                <p className="flex items-center gap-3 text-3xl font-medium uppercase tracking-widest text-emerald-400">
                  <Megaphone className="h-9 w-9" />
                  Chamando agora
                </p>
                <p className="text-[11rem] font-black leading-none tracking-tight">
                  {callDisplayLabel(current)}
                </p>
                {current.attendance_code && current.client_name && (
                  <p className="text-6xl font-semibold">{current.client_name}</p>
                )}
                <p className="flex items-center gap-3 rounded-full bg-zinc-800 px-8 py-3 text-5xl font-bold">
                  <Armchair className="h-11 w-11" />
                  {current.service_point_name}
                </p>
              </>
            ) : (
              <p className="max-w-3xl text-5xl font-semibold text-zinc-400">
                Aguardando a próxima chamada
              </p>
            )}
          </section>

          {history.length > 0 && (
            <section className="border-t border-zinc-800 px-8 py-6">
              <p className="mb-4 text-xl font-medium uppercase tracking-widest text-zinc-500">
                Últimas chamadas
              </p>
              <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {history.map((call) => (
                  <li
                    key={call.id}
                    className="flex items-center justify-between gap-4 rounded-2xl bg-zinc-900 px-6 py-4"
                  >
                    <div>
                      <p className="text-4xl font-extrabold">
                        {callDisplayLabel(call)}
                      </p>
                      {call.attendance_code && call.client_name && (
                        <p className="text-xl text-zinc-400">
                          {call.client_name}
                        </p>
                      )}
                    </div>
                    <p className="text-right text-2xl font-semibold text-zinc-300">
                      {call.service_point_name}
                    </p>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </main>
  );
}
