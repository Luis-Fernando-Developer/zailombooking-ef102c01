// Meu ponto de atendimento + pausa temporária + chamar próximo
// — painel do funcionário (2026-12-17, migration 2295).
//
// Regras (validadas de novo no banco pelas RPCs):
//   - Só escolhe o PA depois de bater o ponto de entrada; quem
//     chegou primeiro escolhe primeiro. Intervalo e saída
//     liberam o PA sozinhos; ao voltar do intervalo, escolhe um
//     PA novo entre os livres.
//   - Pausa temporária é separada do intervalo: NÃO libera o PA
//     nem chama o próximo; só marca o funcionário como em pausa
//     temporária e impede a chamada automática enquanto ativa.
//   - "Chamar próximo" e "chamar este cliente" são manuais e
//     pessoa autorizada (profissional, recepção, dono/gestor)
//     pode chamar por qualquer profissional. O próximo de cada
//     profissional só libera depois que o cliente atual dele
//     registra a saída na recepção; rechamar o atual pode.
//
// Uso (coordenador):
//   <EmployeeServicePointPicker companyId={company.id}
//                               employeeId={employee.id} />
// Sugerido montar na tela inicial/agendamentos do funcionário
// logado (não no quiosque de ponto, que continua só
// entrada/intervalo/saída). Autorizado vê a fila da empresa.

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Armchair,
  ExternalLink,
  Loader2,
  Megaphone,
  PauseCircle,
  PlayCircle,
} from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  activeAssignmentForEmployee,
  activeAssignmentForPoint,
  activeTemporaryPause,
  canClaimServicePoint,
  queueForCompany,
  queueForEmployee,
  todayInSaoPaulo,
  CLOCK_STATE_LABEL,
  type ClockState,
  type QueueBooking,
  type ServicePoint,
  type ServicePointAssignment,
  type TemporaryPause,
} from "@/lib/servicePoints";

interface Props {
  companyId: string;
  companySlug?: string;
  employeeId: string;
  // Recepção/dono/gestor: enxerga e chama a fila de todos.
  canManageQueue?: boolean;
}

interface QueueRow extends QueueBooking {
  attendance_code: string | null;
  client_name: string | null;
  employee_name: string | null;
}

const db = supabase as any;

export function EmployeeServicePointPicker({ companyId, companySlug, employeeId, canManageQueue = false }: Props) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [clockState, setClockState] = useState<ClockState>("not_arrived");
  const [points, setPoints] = useState<ServicePoint[]>([]);
  const [assignments, setAssignments] = useState<ServicePointAssignment[]>([]);
  const [pauses, setPauses] = useState<TemporaryPause[]>([]);
  const [queueRows, setQueueRows] = useState<QueueRow[]>([]);
  const [calledIds, setCalledIds] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [isAutonomous, setIsAutonomous] = useState(false);

  const load = useCallback(async () => {
    const today = todayInSaoPaulo();
    const [stateRes, pointsRes, assignmentsRes, pausesRes, bookingsRes, empRes, callsRes] =
      await Promise.all([
        db.rpc("service_point_clock_state", {
          p_employee: employeeId,
          p_work_date: today,
        }),
        db
          .from("service_points")
          .select("id,company_id,name,is_active,sort_order")
          .eq("company_id", companyId)
          .order("sort_order", { ascending: true })
          .order("name", { ascending: true }),
        db
          .from("service_point_employees")
          .select(
            "company_id,employee_id,service_point_id,work_date,status,employee:employees(name)",
          )
          .eq("company_id", companyId)
          .eq("work_date", today)
          .eq("status", "active"),
        db
          .from("employee_temporary_pauses")
          .select(
            "id,company_id,employee_id,work_date,started_at,ended_at,reason,employee:employees(name)",
          )
          .eq("company_id", companyId)
          .eq("work_date", today)
          .is("ended_at", null),
        (() => {
          let q = db
            .from("bookings")
            .select(
              "id,employee_id,booking_date,booking_time,booking_status,checked_in_at,checked_out_at,attendance_code,client:clients(name),employee:employees(name)",
            )
            .eq("company_id", companyId)
            .eq("booking_date", today)
            .not("checked_in_at", "is", null)
            .is("checked_out_at", null)
            .in("booking_status", ["pending", "confirmed"]);
          if (!canManageQueue) q = q.eq("employee_id", employeeId);
          return q;
        })(),
        db
          .from("employees")
          .select("employee_type")
          .eq("id", employeeId)
          .maybeSingle(),
        db
          .from("service_calls")
          .select("booking_id")
          .eq("company_id", companyId)
          .gte("called_at", `${today}T00:00:00-03:00`),
      ]);
    if (!stateRes.error && stateRes.data) {
      setClockState(stateRes.data as ClockState);
    }
    setIsAutonomous(empRes.data?.employee_type === "autonomo");
    setPoints(pointsRes.data ?? []);
    const pointName = new Map(
      (pointsRes.data ?? []).map((point: any) => [point.id, point.name]),
    );
    setAssignments(
      (assignmentsRes.data ?? []).map((row: any) => ({
        id: `${row.employee_id}:${row.service_point_id}`,
        company_id: row.company_id,
        employee_id: row.employee_id,
        service_point_id: row.service_point_id,
        service_point_name: pointName.get(row.service_point_id) ?? "",
        work_date: row.work_date,
        status: row.status,
        claimed_at: "",
        released_at: null,
        release_reason: null,
        employee_name: row.employee?.name ?? null,
      })),
    );
    setPauses(
      (pausesRes.data ?? []).map((row: any) => ({
        ...row,
        employee_name: row.employee?.name ?? null,
      })),
    );
    setQueueRows(
      (bookingsRes.data ?? []).map((row: any) => ({
        ...row,
        client_name: row.client?.name ?? null,
        employee_name: row.employee?.name ?? null,
      })),
    );
    setCalledIds((callsRes.data ?? []).map((row: any) => row.booking_id));
    setLoading(false);
  }, [companyId, employeeId, canManageQueue]);

  useEffect(() => {
    load();
    // Outro funcionário pode pegar um PA, o ponto pode liberar o
    // meu no intervalo: recarrega de tempos em tempos.
    const timer = setInterval(load, 15000);
    return () => clearInterval(timer);
  }, [load]);

  async function run(key: string, action: () => Promise<string | void>) {
    if (busy) return;
    setBusy(key);
    try {
      const message = await action();
      if (message) toast({ title: message });
      await load();
    } catch (error: any) {
      toast({
        title: "Não foi possível concluir",
        description: error?.message ?? String(error),
        variant: "destructive",
      });
      await load();
    } finally {
      setBusy(null);
    }
  }

  const today = todayInSaoPaulo();
  const myAssignment = activeAssignmentForEmployee(assignments, employeeId, today);
  const myPause = activeTemporaryPause(pauses, employeeId, today);
  const queue = useMemo(
    () =>
      canManageQueue
        ? queueForCompany(queueRows, {
            workDate: today,
            calledBookingIds: calledIds,
          })
        : queueForEmployee(queueRows, {
            employeeId,
            workDate: today,
            calledBookingIds: calledIds,
          }),
    [queueRows, employeeId, today, calledIds, canManageQueue],
  );
  // Já chamado e ainda aguardando (sem saída): continua visível
  // para rechamar, em vez de sumir da fila.
  const calledWaiting = useMemo(() => {
    const called = new Set(calledIds);
    return queueRows.filter(
      (b) =>
        called.has(b.id) &&
        !b.checked_out_at &&
        ["pending", "confirmed"].includes(
          String(b.booking_status ?? "").toLowerCase(),
        ),
    );
  }, [queueRows, calledIds]);
  const assignmentByEmployee = useMemo(
    () => new Map(assignments.map((a) => [a.employee_id, a])),
    [assignments],
  );
  // Cliente atual de cada profissional: já chamado, ainda sem
  // saída registrada na recepção. Enquanto ele existir, o
  // próximo daquele profissional fica travado (só rechamar o
  // atual); outro profissional livre continua chamável.
  const currentByEmployee = useMemo(() => {
    const map = new Map<string, QueueRow>();
    for (const b of calledWaiting) {
      if (b.employee_id && !map.has(b.employee_id)) map.set(b.employee_id, b);
    }
    return map;
  }, [calledWaiting]);
  const nextCallable =
    queue.find(
      (b) =>
        b.employee_id &&
        assignmentByEmployee.has(b.employee_id) &&
        !currentByEmployee.has(b.employee_id),
    ) ?? null;
  const anyCurrentBlocking = queue.some(
    (b) => b.employee_id && currentByEmployee.has(b.employee_id),
  );
  const visiblePoints = points.filter(
    (point) => point.is_active || point.id === myAssignment?.service_point_id,
  );

  function claim(point: ServicePoint) {
    run(`claim-${point.id}`, async () => {
      const { error } = await db.rpc("service_point_claim", {
        p_service_point_id: point.id,
        p_employee_id: employeeId,
      });
      if (error) throw error;
      return `Você está no ponto "${point.name}" hoje.`;
    });
  }

  function release() {
    run("release", async () => {
      const { error } = await db.rpc("service_point_release", {
        p_company_id: companyId,
        p_employee_id: employeeId,
      });
      if (error) throw error;
      return "Ponto de atendimento liberado.";
    });
  }

  function togglePause() {
    run("pause", async () => {
      const { error } = myPause
        ? await db.rpc("temporary_pause_end", {
            p_company_id: companyId,
            p_employee_id: employeeId,
          })
        : await db.rpc("temporary_pause_start", {
            p_company_id: companyId,
            p_employee_id: employeeId,
          });
      if (error) throw error;
      return myPause
        ? "Pausa encerrada. Escolha um ponto livre para voltar a atender."
        : isAutonomous
          ? "Pausa iniciada e ponto liberado."
          : "Pausa temporária iniciada. Seu ponto continua reservado.";
    });
  }

  function callNext() {
    run("call-next", async () => {
      const { data, error } = await db.rpc("call_panel_call_next", {
        p_company_id: companyId,
        p_employee_id: nextCallable?.employee_id ?? employeeId,
      });
      if (error) throw error;
      const code = data?.attendance_code;
      const name = data?.client_name;
      return code
        ? `Chamando senha ${code}${name ? ` (${name})` : ""}.`
        : `Chamando ${name ?? "o próximo cliente"}.`;
    });
  }

  function callBooking(booking: QueueRow) {
    run(`call-${booking.id}`, async () => {
      const { error } = await db.rpc("call_panel_call_booking", {
        p_booking_id: booking.id,
      });
      if (error) throw error;
      return booking.attendance_code
        ? `Chamando senha ${booking.attendance_code}.`
        : `Chamando ${booking.client_name ?? "cliente"}.`;
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Armchair className="h-5 w-5" />
          Meu ponto de atendimento
        </CardTitle>
        <CardDescription>
          {isAutonomous
            ? "Você é autônomo e não bate ponto: escolha onde atende ao chegar — a escolha é a sua presença. Na pausa e no fim do dia, libere o ponto; ao voltar, escolha um livre."
            : "Escolha onde você atende hoje, depois de bater o ponto de entrada. No intervalo e na saída o ponto libera sozinho; ao voltar do intervalo, escolha um ponto livre."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {loading ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Carregando...
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              {isAutonomous ? (
                <Badge variant={myAssignment ? "default" : "secondary"}>
                  {myAssignment ? "Presente (ponto escolhido)" : "Autônomo — ainda não escolheu o ponto"}
                </Badge>
              ) : (
                <Badge variant={clockState === "working" ? "default" : "secondary"}>
                  {CLOCK_STATE_LABEL[clockState]}
                </Badge>
              )}
              {myAssignment ? (
                <Badge variant="outline">
                  Hoje: {myAssignment.service_point_name}
                </Badge>
              ) : (
                <span className="text-muted-foreground">
                  Nenhum ponto escolhido hoje.
                </span>
              )}
              {myPause && (
                <Badge className="bg-amber-500 text-white hover:bg-amber-500">
                  Em pausa temporária desde{" "}
                  {new Date(myPause.started_at).toLocaleTimeString("pt-BR", {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </Badge>
              )}
            </div>

            {!isAutonomous && clockState === "not_arrived" && (
              <p className="rounded-lg border border-dashed p-3 text-sm text-muted-foreground">
                Bata o ponto de entrada para poder escolher seu ponto de
                atendimento. Quem chega primeiro, escolhe primeiro.
              </p>
            )}
            {!isAutonomous && clockState === "on_break" && (
              <p className="rounded-lg border border-dashed p-3 text-sm text-muted-foreground">
                Você está em intervalo e seu ponto foi liberado. Ao bater o
                retorno, escolha um ponto livre.
              </p>
            )}

            {visiblePoints.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                A empresa ainda não cadastrou pontos de atendimento.
              </p>
            ) : (
              <ul className="grid gap-2 sm:grid-cols-2">
                {visiblePoints.map((point) => {
                  const occupation = activeAssignmentForPoint(
                    assignments,
                    point.id,
                    today,
                  );
                  const mine = occupation?.employee_id === employeeId;
                  const pause = occupation
                    ? activeTemporaryPause(pauses, occupation.employee_id, today)
                    : null;
                  const check = canClaimServicePoint({
                    clockState,
                    isAutonomous,
                    point,
                    occupiedByEmployeeId: occupation?.employee_id ?? null,
                    employeeId,
                  });
                  return (
                    <li
                      key={point.id}
                      className={`flex items-center justify-between gap-3 rounded-lg border p-3 ${
                        mine ? "border-primary bg-primary/5" : ""
                      }`}
                    >
                      <div>
                        <p className="font-medium">{point.name}</p>
                        <p className="text-sm text-muted-foreground">
                          {mine
                            ? "Seu ponto de hoje"
                            : occupation
                              ? `Com ${occupation.employee_name ?? "outro funcionário"}`
                              : "Livre"}
                          {pause && (
                            <span className="ml-2 inline-flex items-center gap-1 text-amber-600">
                              <PauseCircle className="h-3.5 w-3.5" />
                              pausa temporária
                            </span>
                          )}
                        </p>
                      </div>
                      {mine ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={release}
                          disabled={busy === "release"}
                        >
                          Liberar
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          onClick={() => claim(point)}
                          disabled={!check.ok || busy === `claim-${point.id}`}
                          title={check.reason ?? undefined}
                        >
                          {busy === `claim-${point.id}` && (
                            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          )}
                          Escolher
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4">
              <div className="max-w-md space-y-0.5">
                <p className="font-medium">Pausa temporária</p>
                <p className="text-sm text-muted-foreground">
                  {isAutonomous
                    ? "Ao pausar, seu ponto é liberado para outra pessoa usar. Ao voltar, escolha um ponto livre de novo."
                    : "Para uma pausa rápida sem bater intervalo: seu ponto continua reservado, o cliente atual continua com você e nenhum próximo é chamado automaticamente enquanto a pausa estiver ativa."}
                </p>
              </div>
              <Button
                variant={myPause ? "default" : "outline"}
                onClick={togglePause}
                disabled={(!isAutonomous && clockState !== "working") || busy === "pause"}
              >
                {busy === "pause" ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : myPause ? (
                  <PlayCircle className="mr-2 h-4 w-4" />
                ) : (
                  <PauseCircle className="mr-2 h-4 w-4" />
                )}
                {myPause ? "Voltar da pausa" : "Iniciar pausa temporária"}
              </Button>
            </div>

            {isAutonomous && myAssignment && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4">
                <div className="max-w-md space-y-0.5">
                  <p className="font-medium">Fim do dia</p>
                  <p className="text-sm text-muted-foreground">
                    Ao encerrar, seu ponto é liberado. Amanhã você escolhe de novo ao chegar.
                  </p>
                </div>
                <Button variant="outline" onClick={release} disabled={busy === "release"}>
                  Encerrar o dia e liberar o ponto
                </Button>
              </div>
            )}

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-medium">
                  Fila de hoje ({queue.length} aguardando)
                  {canManageQueue ? " · todos os profissionais" : ""}
                </p>
                <div className="flex flex-wrap gap-2">
                {companySlug && (
                  <Button variant="outline" asChild>
                    <a
                      href={`/${companySlug}/admin/painel-chamadas`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <ExternalLink className="mr-2 h-4 w-4" />
                      Abrir painel de chamadas
                    </a>
                  </Button>
                )}
                <Button
                  onClick={callNext}
                  disabled={!nextCallable || busy === "call-next"}
                  title={
                    queue.length > 0 && !nextCallable && anyCurrentBlocking
                      ? "O próximo só libera depois que o cliente atual registrar a saída na recepção."
                      : queue.length > 0 && !nextCallable
                        ? "O profissional do próximo cliente ainda não escolheu um ponto de atendimento hoje."
                        : undefined
                  }
                >
                  {busy === "call-next" ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <Megaphone className="mr-2 h-4 w-4" />
                  )}
                  Chamar próximo
                </Button>
                </div>
              </div>
              {queue.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  Nenhum cliente com chegada registrada aguardando.
                </p>
              ) : (
                <ul className="divide-y rounded-lg border">
                  {queue.map((booking) => (
                    <li
                      key={booking.id}
                      className="flex flex-wrap items-center gap-3 p-3"
                    >
                      <div className="min-w-40 flex-1">
                        <p className="font-medium">
                          {booking.attendance_code
                            ? `Senha ${booking.attendance_code} · `
                            : ""}
                          {booking.client_name ?? "Cliente"}
                        </p>
                        <p className="text-sm text-muted-foreground">
                          {booking.employee_name
                            ? `Com ${booking.employee_name} · `
                            : ""}
                          Horário {booking.booking_time?.slice(0, 5) ?? "--:--"}
                          {booking.employee_id &&
                          assignmentByEmployee.get(booking.employee_id)
                            ? ` · ${assignmentByEmployee.get(booking.employee_id)?.service_point_name}`
                            : " · sem ponto escolhido"}
                          {booking.checked_in_at &&
                            ` · chegou às ${new Date(
                              booking.checked_in_at,
                            ).toLocaleTimeString("pt-BR", {
                              hour: "2-digit",
                              minute: "2-digit",
                            })}`}
                        </p>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => callBooking(booking)}
                        disabled={
                          !booking.employee_id ||
                          currentByEmployee.has(booking.employee_id) ||
                          !assignmentByEmployee.has(booking.employee_id) ||
                          busy === `call-${booking.id}`
                        }
                        title={
                          booking.employee_id &&
                          currentByEmployee.has(booking.employee_id)
                            ? "Aguardando a saída do cliente atual deste profissional na recepção."
                            : undefined
                        }
                      >
                        <Megaphone className="mr-2 h-4 w-4" />
                        Chamar este cliente
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              {anyCurrentBlocking && (
                <p className="text-sm text-muted-foreground">
                  O próximo de cada profissional só fica liberado depois
                  que o cliente atual dele registrar a saída na recepção.
                </p>
              )}
              {calledWaiting.length > 0 && (
                <div className="space-y-2 pt-2">
                  <p className="text-sm font-medium">
                    Já chamado, aguardando saída ({calledWaiting.length})
                  </p>
                  <ul className="divide-y rounded-lg border">
                    {calledWaiting.map((booking) => (
                      <li
                        key={booking.id}
                        className="flex flex-wrap items-center gap-3 p-3"
                      >
                        <div className="min-w-40 flex-1">
                          <p className="font-medium">
                            {booking.attendance_code
                              ? `Senha ${booking.attendance_code} · `
                              : ""}
                            {booking.client_name ?? "Cliente"}
                          </p>
                          <p className="text-sm text-muted-foreground">
                            {booking.employee_name
                              ? `Com ${booking.employee_name} · `
                              : ""}
                            Horário {booking.booking_time?.slice(0, 5) ?? "--:--"}
                          </p>
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => callBooking(booking)}
                          disabled={
                            !booking.employee_id ||
                            !assignmentByEmployee.has(booking.employee_id) ||
                            busy === `call-${booking.id}`
                          }
                        >
                          <Megaphone className="mr-2 h-4 w-4" />
                          Chamar de novo
                        </Button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
