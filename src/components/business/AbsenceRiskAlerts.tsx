import { useCallback, useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { supabase } from "@/lib/supabaseClient";

// Profissional escalado sem ponto de entrada: agendamentos de hoje em risco.
// Nada é cancelado automaticamente — o gestor realoca, remarca ou cancela
// (com aviso ao cliente) pelo ReallocateDialog.
export function AbsenceRiskAlerts({ companyId, bookings, onAction }: {
  companyId: string;
  bookings: any[];
  onAction: (booking: any, mode: "swap" | "reschedule" | "cancel") => void;
}) {
  const [risks, setRisks] = useState<any[]>([]);
  const load = useCallback(async () => {
    const { data } = await supabase.rpc("hr_absence_risks", { p_company: companyId });
    setRisks(Array.isArray(data) ? data : []);
  }, [companyId]);
  useEffect(() => {
    load();
    const t = setInterval(load, 60000);
    return () => clearInterval(t);
  }, [load]);
  if (!risks.length) return null;
  return (
    <Card className="w-full border-destructive/50">
      <CardHeader className="px-4 sm:px-6">
        <CardTitle className="flex items-center gap-2 text-destructive">
          <AlertTriangle className="h-5 w-5" /> Profissional sem ponto de entrada
        </CardTitle>
        <CardDescription>
          Agendamentos de hoje em risco. Nada foi cancelado automaticamente:
          realoque para outro profissional, remarque ou cancele avisando o cliente.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 px-4 sm:px-6">
        {risks.map((r) => (
          <div key={r.employee_id} className="space-y-2">
            <p className="font-medium">
              {r.employee_name} — entrada às {String(r.shift_start).slice(0, 5)},
              {" "}{r.minutes_late} min sem registro
            </p>
            {(r.bookings ?? []).length === 0 && (
              <p className="text-sm text-muted-foreground">Sem agendamentos restantes hoje.</p>
            )}
            {(r.bookings ?? []).map((b: any) => {
              const full = bookings.find((x) => x.id === b.id) ?? b;
              return (
                <div key={b.id} className="flex flex-wrap items-center gap-2 rounded-md border p-2">
                  <span className="min-w-0 flex-1 text-sm">
                    {String(b.booking_time).slice(0, 5)} · {b.client_name ?? "Cliente"}
                    {b.service_name ? ` · ${b.service_name}` : ""}
                  </span>
                  <Button size="sm" variant="outline" onClick={() => onAction(full, "swap")}>Realocar</Button>
                  <Button size="sm" variant="outline" onClick={() => onAction(full, "reschedule")}>Remarcar</Button>
                  <Button size="sm" variant="destructive" onClick={() => onAction(full, "cancel")}>Cancelar</Button>
                </div>
              );
            })}
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
