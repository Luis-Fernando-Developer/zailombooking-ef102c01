import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { supabase } from "@/lib/supabaseClient";
import { useAuth } from "@/contexts/AuthContext";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { loadCompanyBySlug } from "@/lib/companyEmail";
import { CalendarClock } from "lucide-react";

const TRIGGERS = [
  ["confirmation", "Confirmacao de agendamento", "Transacional"],
  ["reminder", "Lembrete antes do horario", "Transacional"],
  ["post_service", "Pos-atendimento (dia seguinte)", "Transacional"],
  ["birthday", "Aniversario do cliente", "Marketing (so opt-in)"],
  ["return", "Retorno de quem sumiu", "Marketing (so opt-in)"],
] as const;

export default function AutomacoesGatilhos() {
  const { slug } = useParams(); const { user } = useAuth(); const { toast } = useToast();
  const [company, setCompany] = useState<any>(null);
  const [rows, setRows] = useState<Record<string, any>>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => { loadCompanyBySlug(slug).then(setCompany); }, [slug]);
  useEffect(() => { if (!company) return;
    supabase.from("email_triggers").select("*").eq("company_id", company.id).then(({ data }) => {
      const map: Record<string, any> = {};
      for (const [key] of TRIGGERS) map[key] = { trigger_key: key, enabled: true, hours_before: 24, days_after: 30, subject: "", body: "" };
      for (const r of data ?? []) map[r.trigger_key] = r;
      setRows(map);
    });
  }, [company]);
  const save = async () => { if (!company || busy) return; setBusy(true);
    const payload = Object.values(rows).map((r) => ({ ...r, company_id: company.id }));
    const { error } = await supabase.from("email_triggers").upsert(payload, { onConflict: "company_id,trigger_key" });
    setBusy(false);
    toast(error ? { title: "Nao salvou", description: error.message, variant: "destructive" } : { title: "Gatilhos salvos" });
  };
  return (
    <BusinessLayout companySlug={slug!} companyName={company?.name ?? ""} companyId={company?.id} userRole="owner" currentUser={user}>
      <div className="p-4 sm:p-6 space-y-4 max-w-3xl">
        <h1 className="text-2xl font-bold flex items-center gap-2"><CalendarClock className="h-6 w-6" /> Gatilhos de e-mail</h1>
        <p className="text-muted-foreground">Confirmacao, lembrete e pos-atendimento contam na cota transacional. Aniversario e retorno, na de marketing.</p>
        {TRIGGERS.map(([key, label, kind]) => { const r = rows[key] ?? {}; return (
          <Card key={key}><CardHeader className="flex-row items-center justify-between space-y-0">
            <CardTitle className="text-base">{label} <span className="text-xs font-normal text-muted-foreground">· {kind}</span></CardTitle>
            <Switch checked={!!r.enabled} onCheckedChange={(c) => setRows({ ...rows, [key]: { ...r, enabled: c } })} />
          </CardHeader>
          {r.enabled && <CardContent className="space-y-3">
            {key === "reminder" && <div><Label>Horas antes</Label>
              <Input type="number" min={1} value={r.hours_before ?? 24} onChange={(e) => setRows({ ...rows, [key]: { ...r, hours_before: Number(e.target.value) } })} /></div>}
            {key === "return" && <div><Label>Dias sem voltar</Label>
              <Input type="number" min={1} value={r.days_after ?? 30} onChange={(e) => setRows({ ...rows, [key]: { ...r, days_after: Number(e.target.value) } })} /></div>}
            <div><Label>Assunto (vazio = padrao)</Label>
              <Input value={r.subject ?? ""} onChange={(e) => setRows({ ...rows, [key]: { ...r, subject: e.target.value } })} /></div>
            <div><Label>Mensagem</Label>
              <Textarea value={r.body ?? ""} onChange={(e) => setRows({ ...rows, [key]: { ...r, body: e.target.value } })} /></div>
          </CardContent>}
          </Card>); })}
        <Button onClick={save} disabled={busy}>{busy ? "Salvando..." : "Salvar gatilhos"}</Button>
      </div>
    </BusinessLayout>
  );
}
