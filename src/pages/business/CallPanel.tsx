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
import { Armchair, Loader2, Megaphone, MonitorOff, Volume2, VolumeX } from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import {
  callDisplayLabel,
  todayInSaoPaulo,
  type CallQueueCall,
} from "@/lib/servicePoints";
import {
  announcementText,
  beepPeakGain,
  CALL_PANEL_ANNOUNCE_REPEATS,
  CALL_PANEL_VOLUME_MAX,
  CALL_PANEL_VOLUME_MIN,
  clampCallPanelVolume,
} from "@/lib/callPanelSound";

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
  const [soundOn, setSoundOn] = useState(
    () => localStorage.getItem("call-panel-sound") === "on",
  );
  const soundRef = useRef(soundOn);
  soundRef.current = soundOn;
  // Reforço do apito (50–200%), salvo no aparelho da TV. A voz
  // já sai no volume máximo que o navegador permite; acima do
  // máximo do aparelho nenhum site consegue passar.
  const [volume, setVolume] = useState(() =>
    clampCallPanelVolume(localStorage.getItem("call-panel-volume")),
  );
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const audioRef = useRef<AudioContext | null>(null);
  const announceSeq = useRef(0);

  // Apito forte sem estourar: dois tons com harmônico passando
  // por compressor/limitador antes da saída.
  const beep = useCallback((tones = 2) => {
    try {
      audioRef.current ??= new AudioContext();
      const ctx = audioRef.current;
      void ctx.resume();
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -18;
      compressor.knee.value = 12;
      compressor.ratio.value = 12;
      compressor.attack.value = 0.003;
      compressor.release.value = 0.25;
      const master = ctx.createGain();
      master.gain.value = 0.95;
      compressor.connect(master).connect(ctx.destination);
      const peak = beepPeakGain(volumeRef.current);
      for (let i = 0; i < tones; i += 1) {
        const start = ctx.currentTime + i * 0.38;
        [880, 1320].forEach((freq, harmonic) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = "sine";
          osc.frequency.value = freq;
          const level = harmonic === 0 ? peak : peak * 0.45;
          gain.gain.setValueAtTime(0.001, start);
          gain.gain.exponentialRampToValueAtTime(level, start + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.001, start + 0.34);
          osc.connect(gain).connect(compressor);
          osc.start(start);
          osc.stop(start + 0.36);
        });
      }
    } catch { /* sem áudio: a tela continua chamando */ }
  }, []);

  // Apito + voz repetidos: navegador só libera som após toque
  // na tela, por isso o botão "Ativar som" na TV.
  const announce = useCallback((call: CallQueueCall) => {
    if (!soundRef.current) return;
    const seq = ++announceSeq.current;
    const text = announcementText(call);
    const speakOnce = (repeat: number) => {
      if (seq !== announceSeq.current || !soundRef.current) return;
      beep(repeat === 0 ? 2 : 1);
      if (!text) return;
      try {
        const utter = new SpeechSynthesisUtterance(text);
        utter.lang = "pt-BR";
        utter.volume = 1; // máximo que o navegador permite
        utter.rate = 0.92;
        const voice = speechSynthesis
          .getVoices()
          .find((v) => v.lang?.toLowerCase().startsWith("pt"));
        if (voice) utter.voice = voice;
        let advanced = false;
        const next = () => {
          if (advanced) return;
          advanced = true;
          if (repeat + 1 < CALL_PANEL_ANNOUNCE_REPEATS) {
            setTimeout(() => speakOnce(repeat + 1), 700);
          }
        };
        utter.onend = next;
        utter.onerror = next;
        // Alguns aparelhos não disparam onend: não trava a fila.
        setTimeout(next, 4000 + text.length * 140);
        setTimeout(() => {
          if (seq !== announceSeq.current) return;
          speechSynthesis.cancel();
          speechSynthesis.speak(utter);
        }, repeat === 0 ? 850 : 450);
      } catch { /* voz indisponível neste aparelho */ }
    };
    speakOnce(0);
  }, [beep]);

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
      if (rows[0]) announce(rows[0]);
    }
    lastCallId.current = currentId;
  }, [announce]);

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
    <main className="flex min-h-[100dvh] flex-col overflow-hidden bg-zinc-950 text-zinc-50">
      <header className="flex items-center justify-between gap-[2vw] px-[4vw] py-[2vh]">
        <p className="min-w-0 truncate text-[clamp(1rem,3.2vw,2.5rem)] font-semibold tracking-tight">
          {company?.name ?? "Painel de chamadas"}
        </p>
        <div className="flex shrink-0 items-center gap-[1.5vw]">
          <button type="button" onClick={() => {
              const next = !soundOn; setSoundOn(next);
              localStorage.setItem("call-panel-sound", next ? "on" : "off");
              if (next && current) { soundRef.current = true; announce(current); }
            }} className="flex shrink-0 items-center gap-2 rounded-full bg-zinc-800 px-[2vw] py-[1vh] text-[clamp(0.8rem,2vw,1.5rem)] font-semibold">
              {soundOn ? <Volume2 className="h-[1.2em] w-[1.2em]" /> : <VolumeX className="h-[1.2em] w-[1.2em]" />}
              {soundOn ? "Som ligado" : "Ativar som"}
            </button>
          {soundOn && (
            <label className="flex items-center gap-2 text-[clamp(0.75rem,1.8vw,1.3rem)] font-semibold text-zinc-300">
              Volume
              <input
                type="range"
                min={CALL_PANEL_VOLUME_MIN}
                max={CALL_PANEL_VOLUME_MAX}
                step={25}
                value={volume}
                aria-label="Volume do apito de chamada"
                onChange={(e) => {
                  const next = clampCallPanelVolume(e.target.value);
                  setVolume(next);
                  volumeRef.current = next;
                  localStorage.setItem("call-panel-volume", String(next));
                }}
                onPointerUp={() => beep(1)}
                className="w-[clamp(5rem,14vw,12rem)] accent-emerald-400"
              />
              <span className="tabular-nums">{volume}%</span>
            </label>
          )}
        </div>
        <p className="shrink-0 text-[clamp(1rem,3.2vw,2.5rem)] tabular-nums text-zinc-400">
          {now.toLocaleTimeString("pt-BR", {
            hour: "2-digit",
            minute: "2-digit",
          })}
        </p>
      </header>

      {error ? (
        <section className="flex flex-1 items-center justify-center px-8">
          <p className="max-w-[90vw] text-center text-[clamp(1.1rem,4vw,3rem)] text-zinc-300">
            {error}
          </p>
        </section>
      ) : panelEnabled === false ? (
        <section className="flex flex-1 flex-col items-center justify-center gap-4 px-8 text-center">
          <MonitorOff className="h-16 w-16 text-zinc-500" />
          <p className="max-w-[90vw] text-[clamp(1.4rem,5vw,4rem)] font-semibold">
            Painel de chamadas desligado
          </p>
          <p className="max-w-[90vw] text-[clamp(1rem,3.2vw,2.5rem)] text-zinc-400">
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
            className={`flex flex-1 flex-col items-center justify-center gap-[2.5vh] px-[4vw] text-center transition-colors duration-500 ${
              flash ? "bg-emerald-950" : ""
            }`}
          >
            {current ? (
              <>
                <p className="flex items-center gap-[1vw] text-[clamp(1rem,4.5vw,3.5rem)] font-medium uppercase tracking-widest text-emerald-400">
                  <Megaphone className="h-[1.1em] w-[1.1em]" />
                  Chamando agora
                </p>
                <p className="max-w-full break-all text-[clamp(3.5rem,19vw,22rem)] font-black leading-none tracking-tight">
                  {callDisplayLabel(current)}
                </p>
                {current.attendance_code && current.client_name && (
                  <p className="max-w-full break-words text-[clamp(1.6rem,7.5vw,7rem)] font-semibold leading-tight">{current.client_name}</p>
                )}
                <p className="flex items-center max-w-full gap-[1vw] rounded-full bg-zinc-800 px-[4vw] py-[1.5vh] text-[clamp(1.3rem,6vw,5.5rem)] font-bold">
                  <Armchair className="h-[1em] w-[1em] shrink-0" />
                  {current.service_point_name}
                </p>
              </>
            ) : (
              <p className="max-w-[90vw] text-[clamp(1.6rem,6vw,5rem)] font-semibold text-zinc-400">
                Aguardando a próxima chamada
              </p>
            )}
          </section>

          {history.length > 0 && (
            <section className="border-t border-zinc-800 px-[4vw] py-[2.5vh]">
              <p className="mb-[1.5vh] text-[clamp(0.8rem,2vw,1.6rem)] font-medium uppercase tracking-widest text-zinc-500">
                Últimas chamadas
              </p>
              <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {history.map((call) => (
                  <li
                    key={call.id}
                    className="flex items-center justify-between gap-4 min-w-0 rounded-2xl bg-zinc-900 px-[2vw] py-[1.5vh]"
                  >
                    <div>
                      <p className="break-all text-[clamp(1.2rem,3.6vw,3.5rem)] font-extrabold">
                        {callDisplayLabel(call)}
                      </p>
                      {call.attendance_code && call.client_name && (
                        <p className="break-words text-[clamp(0.85rem,2vw,1.6rem)] text-zinc-400">
                          {call.client_name}
                        </p>
                      )}
                    </div>
                    <p className="shrink-0 text-right text-[clamp(0.95rem,2.6vw,2.4rem)] font-semibold text-zinc-300">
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
