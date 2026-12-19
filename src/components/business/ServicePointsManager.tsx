// Pontos de atendimento (PA) + liga/desliga do painel de
// chamadas — tela do gestor (2026-12-17, migration 2295).
// A empresa cadastra quantos PA tiver, com nome livre
// (cadeira 1, guichê 2, sala 3), ativa/desativa e exclui
// (excluir é travado no banco se o PA estiver ocupado hoje).
// Painel desligado = chama no grito e nada trava.
//
// Uso (coordenador): <ServicePointsManager companyId={company.id} />
// Sugerido montar em Configurações ou na Estrutura
// Organizacional; a escrita é protegida por RLS/RPC de gestor.

import { useCallback, useEffect, useState } from "react";
import {
  Armchair,
  Loader2,
  MonitorSpeaker,
  PauseCircle,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  todayInSaoPaulo,
  type ServicePoint,
  type ServicePointAssignment,
  type TemporaryPause,
} from "@/lib/servicePoints";

interface Props {
  companyId: string;
}

const db = supabase as any;

export function ServicePointsManager({ companyId }: Props) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [points, setPoints] = useState<ServicePoint[]>([]);
  const [assignments, setAssignments] = useState<ServicePointAssignment[]>([]);
  const [pauses, setPauses] = useState<TemporaryPause[]>([]);
  const [panelEnabled, setPanelEnabled] = useState(false);
  const [newName, setNewName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const today = todayInSaoPaulo();
    const [pointsRes, settingsRes, assignmentsRes, pausesRes] =
      await Promise.all([
        db
          .from("service_points")
          .select("id,company_id,name,is_active,sort_order")
          .eq("company_id", companyId)
          .order("sort_order", { ascending: true })
          .order("name", { ascending: true }),
        db
          .from("company_call_panel_settings")
          .select("panel_enabled")
          .eq("company_id", companyId)
          .maybeSingle(),
        // Tabela real no banco: service_point_employees (só a
        // ocupação atual; histórico/status vêm da migration 2297).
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
      ]);
    if (pointsRes.error) {
      toast({
        title: "Erro ao carregar pontos de atendimento",
        description: pointsRes.error.message,
        variant: "destructive",
      });
    }
    setPoints(pointsRes.data ?? []);
    setPanelEnabled(!!settingsRes.data?.panel_enabled);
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
    setLoading(false);
  }, [companyId, toast]);

  useEffect(() => {
    load();
    // Ocupação muda com o ponto dos funcionários: recarrega de
    // tempos em tempos para o gestor ver quem está onde.
    const timer = setInterval(load, 30000);
    return () => clearInterval(timer);
  }, [load]);

  async function run(key: string, action: () => Promise<void>) {
    if (busy) return;
    setBusy(key);
    try {
      await action();
      await load();
    } catch (error: any) {
      toast({
        title: "Não foi possível concluir",
        description: error?.message ?? String(error),
        variant: "destructive",
      });
    } finally {
      setBusy(null);
    }
  }

  function addPoint() {
    const name = newName.trim();
    if (!name) return;
    run("add", async () => {
      const { error } = await db.from("service_points").insert({
        company_id: companyId,
        name,
        sort_order: points.length,
      });
      if (error) throw error;
      setNewName("");
      toast({ title: `Ponto "${name}" cadastrado` });
    });
  }

  function renamePoint(point: ServicePoint) {
    const name = editingName.trim();
    if (!name || name === point.name) {
      setEditingId(null);
      return;
    }
    run(`rename-${point.id}`, async () => {
      const { error } = await db
        .from("service_points")
        .update({ name, updated_at: new Date().toISOString() })
        .eq("id", point.id);
      if (error) throw error;
      setEditingId(null);
    });
  }

  function togglePoint(point: ServicePoint, isActive: boolean) {
    run(`toggle-${point.id}`, async () => {
      const { error } = await db
        .from("service_points")
        .update({ is_active: isActive, updated_at: new Date().toISOString() })
        .eq("id", point.id);
      if (error) throw error;
    });
  }

  function deletePoint(point: ServicePoint) {
    run(`delete-${point.id}`, async () => {
      const { error } = await db.rpc("service_point_delete", {
        p_company: companyId,
        p_id: point.id,
      });
      if (error) throw error;
      toast({ title: `Ponto "${point.name}" excluído` });
    });
  }

  function releaseAssignment(assignment: ServicePointAssignment) {
    run(`release-${assignment.id}`, async () => {
      const { error } = await db.rpc("service_point_release", {
        p_company_id: companyId,
        p_employee_id: assignment.employee_id,
      });
      if (error) throw error;
    });
  }

  function togglePanel(enabled: boolean) {
    run("panel", async () => {
      const { error } = await db
        .from("company_call_panel_settings")
        .upsert(
          {
            company_id: companyId,
            panel_enabled: enabled,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "company_id" },
        );
      if (error) throw error;
      setPanelEnabled(enabled);
      toast({
        title: enabled
          ? "Painel de chamadas ligado"
          : "Painel de chamadas desligado",
        description: enabled
          ? "Ao finalizar um atendimento, o próximo cliente da fila é chamado na tela."
          : "Sem tela: a chamada volta a ser no grito e nada trava.",
      });
    });
  }

  const occupationOf = (pointId: string) =>
    assignments.find((a) => a.service_point_id === pointId) ?? null;
  const pauseOf = (employeeId: string) =>
    pauses.find((p) => p.employee_id === employeeId) ?? null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Armchair className="h-5 w-5" />
          Pontos de atendimento
        </CardTitle>
        <CardDescription>
          Cadastre os lugares onde o cliente é atendido (cadeira 1, guichê 2,
          sala 3...). Cada funcionário escolhe o ponto dele no dia, depois de
          bater o ponto de entrada; no intervalo e na saída o ponto libera
          sozinho.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="flex items-center justify-between gap-4 rounded-lg border p-4">
          <div className="space-y-0.5">
            <Label className="flex items-center gap-2">
              <MonitorSpeaker className="h-4 w-4" />
              Painel de chamadas (TV/monitor)
            </Label>
            <p className="text-sm text-muted-foreground">
              Ligado, ao finalizar um atendimento o próximo cliente da fila é
              chamado na tela para o ponto do funcionário. Desligado, chama no
              grito e nada trava.
            </p>
          </div>
          <Switch
            checked={panelEnabled}
            disabled={loading || busy === "panel"}
            onCheckedChange={togglePanel}
          />
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-56 flex-1 space-y-1">
            <Label htmlFor="new-service-point">Novo ponto de atendimento</Label>
            <Input
              id="new-service-point"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") addPoint();
              }}
              placeholder="Ex.: Cadeira 1"
              maxLength={80}
            />
          </div>
          <Button onClick={addPoint} disabled={!newName.trim() || busy === "add"}>
            {busy === "add" ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Plus className="mr-2 h-4 w-4" />
            )}
            Adicionar
          </Button>
        </div>

        {loading ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Carregando...
          </p>
        ) : points.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nenhum ponto cadastrado ainda. Cadastre o primeiro acima.
          </p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {points.map((point) => {
              const occupation = occupationOf(point.id);
              const pause = occupation ? pauseOf(occupation.employee_id) : null;
              return (
                <li
                  key={point.id}
                  className="flex flex-wrap items-center gap-3 p-3"
                >
                  <div className="min-w-48 flex-1">
                    {editingId === point.id ? (
                      <div className="flex items-center gap-2">
                        <Input
                          value={editingName}
                          onChange={(event) => setEditingName(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") renamePoint(point);
                            if (event.key === "Escape") setEditingId(null);
                          }}
                          maxLength={80}
                          autoFocus
                        />
                        <Button
                          size="sm"
                          onClick={() => renamePoint(point)}
                          disabled={busy === `rename-${point.id}`}
                        >
                          Salvar
                        </Button>
                      </div>
                    ) : (
                      <p className="font-medium">
                        {point.name}
                        {!point.is_active && (
                          <Badge variant="secondary" className="ml-2">
                            Desativado
                          </Badge>
                        )}
                      </p>
                    )}
                    <p className="text-sm text-muted-foreground">
                      {occupation
                        ? `Hoje com ${occupation.employee_name ?? "funcionário"}`
                        : "Livre hoje"}
                      {pause && (
                        <span className="ml-2 inline-flex items-center gap-1 text-amber-600">
                          <PauseCircle className="h-3.5 w-3.5" />
                          em pausa temporária
                        </span>
                      )}
                    </p>
                  </div>

                  {occupation && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => releaseAssignment(occupation)}
                      disabled={busy === `release-${occupation.id}`}
                    >
                      Liberar
                    </Button>
                  )}
                  <div className="flex items-center gap-2">
                    <Label className="text-sm text-muted-foreground">
                      Ativo
                    </Label>
                    <Switch
                      checked={point.is_active}
                      disabled={busy === `toggle-${point.id}`}
                      onCheckedChange={(checked) => togglePoint(point, checked)}
                    />
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Renomear ${point.name}`}
                    onClick={() => {
                      setEditingId(point.id);
                      setEditingName(point.name);
                    }}
                  >
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Excluir ${point.name}`}
                    onClick={() => deletePoint(point)}
                    disabled={busy === `delete-${point.id}`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
