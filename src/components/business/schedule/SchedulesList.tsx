import { useEffect, useState } from "react";
import { format, parseISO } from "date-fns";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { Trash2, Edit3, Download, Undo2 } from "lucide-react";
import {
  fetchSchedules, deleteSchedule, revokeSchedule,
  ScheduleRow, SCHEDULE_STATUS_LABEL,
} from "@/lib/api/schedules";
import { ScheduleMatrixEditor } from "./ScheduleMatrixEditor";
import { ExportScheduleDialog } from "./ExportScheduleDialog";

interface Props { tenantId: string; canManage: boolean; currentEmployeeId?: string | null; }

export function SchedulesList({ tenantId, canManage, currentEmployeeId }: Props) {
  const { toast } = useToast();
  const [items, setItems] = useState<ScheduleRow[]>([]);
  const [editing, setEditing] = useState<ScheduleRow | null>(null);
  const [exporting, setExporting] = useState<ScheduleRow | null>(null);

  const load = () => fetchSchedules(tenantId).then(setItems).catch(() => {});
  useEffect(() => { load(); }, [tenantId]);

  const handleDelete = async (id: string) => {
    if (!confirm("Excluir esta escala?")) return;
    try { await deleteSchedule(id); await load(); }
    catch (e: any) { toast({ title: "Erro", description: e.message, variant: "destructive" }); }
  };

  const handleRevoke = async (s: ScheduleRow) => {
    const msg =
      "Revogar esta escala irá retorná-la ao estado de RASCUNHO, " +
      "permitindo edição completa. Agendamentos existentes NÃO são " +
      "cancelados, mas a disponibilidade futura passará a respeitar " +
      "as novas alterações após nova aprovação.\n\nDeseja continuar?";
    if (!confirm(msg)) return;
    try {
      await revokeSchedule(s.id, tenantId);
      toast({ title: "Escala revogada", description: "Voltou para rascunho. Edite e reenvie para aprovação." });
      await load();
    } catch (e: any) {
      toast({ title: "Erro ao revogar", description: e.message, variant: "destructive" });
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="min-w-0">
          <CardTitle className="text-base">Escalas geradas</CardTitle>
          <CardDescription className="break-words">
            Escalas nascem da prévia por setor acima (5x2 / 12x36). Aqui você confere,
            ajusta o rascunho e envia para aprovação — não existe mais criar escala
            manual selecionando colaboradores.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {items.length === 0 && (
          <p className="text-sm text-muted-foreground text-center py-6 break-words">
            Nenhuma escala gerada ainda. Configure o setor acima e gere a prévia.
          </p>
        )}

        <div className="space-y-2">
          {items.map((s) => (
            <div key={s.id} className="flex flex-col gap-3 border border-border rounded-md p-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="font-medium text-sm break-words">{s.name}</p>
                <p className="text-xs text-muted-foreground">
                  {format(parseISO(s.period_start), "dd/MM/yy")} → {format(parseISO(s.period_end), "dd/MM/yy")} ·{" "}
                  <span className="px-1.5 py-0.5 rounded bg-muted">{SCHEDULE_STATUS_LABEL[s.status]}</span>
                </p>
              </div>
              <div className="flex gap-2 flex-wrap sm:justify-end">
                <Button variant="outline" size="sm" onClick={() => setExporting(s)}>
                  <Download className="w-4 h-4 mr-1" /> Baixar
                </Button>
                <Button variant="outline" size="sm" onClick={() => setEditing(s)}>
                  <Edit3 className="w-4 h-4 mr-1" />
                  {canManage ? "Editar" : "Ver"}
                </Button>
                {canManage && (s.status === "approved" || s.status === "partially_approved" || s.status === "pending_approval") && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="text-destructive hover:text-destructive"
                    onClick={() => handleRevoke(s)}
                  >
                    <Undo2 className="w-4 h-4 mr-1" /> Revogar
                  </Button>
                )}
                {canManage && (s.status === "draft" || s.status === "revision_requested") && (
                  <Button variant="ghost" size="sm" onClick={() => handleDelete(s.id)}>
                    <Trash2 className="w-4 h-4" />
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>

        <Dialog open={!!editing} onOpenChange={(o) => !o && setEditing(null)}>
          <DialogContent className="max-w-[95vw] w-[95vw] h-[90vh] p-0 flex flex-col overflow-hidden gap-0">
            <DialogHeader className="px-4 py-3 border-b border-border shrink-0">
              <DialogTitle>Escala</DialogTitle>
            </DialogHeader>
            {editing && (
              <ScheduleMatrixEditor
                schedule={editing}
                tenantId={tenantId}
                readOnly={!canManage}
                currentEmployeeId={currentEmployeeId}
                onChanged={load}
                onClose={() => setEditing(null)}
              />
            )}

          </DialogContent>
        </Dialog>

        <ExportScheduleDialog
          open={!!exporting}
          onOpenChange={(o) => !o && setExporting(null)}
          schedule={exporting}
          tenantId={tenantId}
        />
      </CardContent>
    </Card>
  );
}
