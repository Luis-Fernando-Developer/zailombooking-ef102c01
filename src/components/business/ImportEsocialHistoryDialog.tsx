import { useState } from "react";
import * as XLSX from "xlsx";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { Download, FileSpreadsheet, Upload } from "lucide-react";

const COLUMNS = ["cpf","evento","competencia","recibo","protocolo","data_transmissao","id_evento","observacao"] as const;
const EXAMPLE = ["123.456.789-09","S-2200","","1.2.202401.0000000000000000001","1.2.202401.000000","2024-03-01","","Admissão transmitida pelo sistema anterior"];
type RowError = { linha: number; evento: string; erros: string[] };
type Result = { ok: boolean; total: number; validos: number; erros: RowError[]; importados: number };
const norm = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim().replace(/\s+/g, "_");

function normalizeRow(raw: Record<string, unknown>) {
  const byKey: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) byKey[norm(k)] = String(v ?? "").trim();
  const row: Record<string, string> = {};
  for (const col of COLUMNS) row[col] = byKey[col] ?? "";
  row.evento = row.evento.toUpperCase();
  const comp = row.competencia.match(/^(\d{2})\/(\d{4})$/);
  if (comp) row.competencia = `${comp[2]}-${comp[1]}`;
  const d = row.data_transmissao.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (d) row.data_transmissao = `${d[3]}-${d[2]}-${d[1]}`;
  return row;
}
function download(name: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a"); a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
}

export function ImportEsocialHistoryDialog({ companyId, onImported }: { companyId: string; onImported: () => void }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Record<string, string>[]>([]);
  const [fileName, setFileName] = useState("");
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();

  const run = async (data: Record<string, string>[], dryRun: boolean) => {
    setBusy(true);
    try {
      const { data: res, error } = await (supabase as any).rpc("import_esocial_history", {
        p_company: companyId, p_rows: data, p_dry_run: dryRun,
      });
      if (error) throw error;
      setResult(res as Result);
      if (!dryRun && res?.ok) {
        toast({ title: "Histórico importado", description: `${res.importados} evento(s) registrado(s) como transmitido(s). Nada será reenviado.` });
        onImported();
      }
    } catch (e) {
      toast({ title: "Falha na importação", description: e instanceof Error ? e.message : "Tente novamente.", variant: "destructive" });
    } finally { setBusy(false); }
  };
  const onFile = async (file: File) => {
    setResult(null); setFileName(file.name);
    try {
      const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
      const raw = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: "" });
      const parsed = raw.map(normalizeRow).filter((r) => r.evento || r.cpf);
      if (!parsed.length) throw new Error("Nenhuma linha encontrada. Confira se usou o modelo.");
      setRows(parsed); await run(parsed, true);
    } catch (e) {
      toast({ title: "Não consegui ler o arquivo", description: e instanceof Error ? e.message : "Arquivo inválido.", variant: "destructive" });
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline"><FileSpreadsheet className="mr-2 h-4 w-4" />Importar histórico eSocial</Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Importar recibos e protocolos do sistema anterior</DialogTitle>
          <DialogDescription>
            Uma linha por evento já transmitido (S-2200, S-2206, S-2230, S-1200, S-1210…),
            com recibo e/ou protocolo do lote. Entra como transmitido e importado —
            o Booking nunca reenvia nem gera de novo. Importe os funcionários antes,
            para o CPF ser encontrado. Se qualquer linha tiver erro, nada é gravado.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={() => download("modelo-historico-esocial.csv", "\uFEFF" + COLUMNS.join(";") + "\n" + EXAMPLE.join(";") + "\n")}>
            <Download className="mr-2 h-4 w-4" />Modelo CSV</Button>
          <Button type="button" variant="outline" onClick={() => {
            const ws = XLSX.utils.aoa_to_sheet([[...COLUMNS], EXAMPLE]);
            const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "eSocial");
            XLSX.writeFile(wb, "modelo-historico-esocial.xlsx");
          }}><Download className="mr-2 h-4 w-4" />Modelo XLSX</Button>
          <label className="inline-flex cursor-pointer items-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground">
            <Upload className="mr-2 h-4 w-4" />{fileName || "Enviar arquivo"}
            <input type="file" accept=".csv,.xlsx,.xls" className="hidden" disabled={busy}
              onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ""; }} />
          </label>
        </div>
        <p className="text-xs text-muted-foreground">
          Colunas: cpf (vazio só em evento da empresa, ex.: S-1000), evento, competencia
          (AAAA-MM, obrigatória em S-1200/S-1210), recibo, protocolo, data_transmissao,
          id_evento e observacao.
        </p>
        {result && (
          <div className="space-y-3">
            <p className="text-sm font-medium">
              {result.importados > 0 ? `${result.importados} de ${result.total} importado(s).`
                : `Prévia: ${result.validos} de ${result.total} linha(s) válida(s).`}
            </p>
            {result.erros.length > 0 && (
              <div className="max-h-56 overflow-y-auto rounded-md border p-3 text-sm">
                {result.erros.map((e) => (
                  <p key={e.linha} className="py-1"><strong>Linha {e.linha}{e.evento ? ` — ${e.evento}` : ""}:</strong> {e.erros.join(" ")}</p>
                ))}
              </div>
            )}
          </div>
        )}
        <Button type="button" disabled={busy || !rows.length || !result?.ok || result.importados > 0}
          onClick={() => run(rows, false)}>
          {busy ? "Importando…" : `Importar ${rows.length || ""} evento(s) sem reenviar`}
        </Button>
      </DialogContent>
    </Dialog>
  );
}
