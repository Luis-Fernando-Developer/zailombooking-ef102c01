import { useState } from "react";
import * as XLSX from "xlsx";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { Download, FileSpreadsheet, Upload, Undo2 } from "lucide-react";

const COLUMNS = ["nome","cpf","email","telefone","papel","categoria","salario","admissao","escala","entrada","saida","intervalo_inicio","intervalo_fim","contrato","contrato_fim","dependentes","fgts","pis","nascimento","ferias_gozadas_ate","esocial_admissao_enviada","esocial_recibo","esocial_protocolo","esocial_data_transmissao"] as const;
const EXAMPLE = ["Maria Silva","123.456.789-09","maria@empresa.com","11999990000","fixo","Barbeiro","2500,00","2024-03-01","5x2","08:00","17:00","12:00","13:00","indeterminado","","0","15000,00","12345678901","1990-05-10","2025-03-31","sim","1.2.202403.0000000000000000001","1.2.202403.000000","2024-03-01"];

type RowError = { linha: number; nome: string; erros: string[] };
type Result = { ok: boolean; total: number; validos: number; erros: RowError[]; importados: number; batch_id: string | null };

const norm = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim().replace(/\s+/g, "_");

function normalizeRow(raw: Record<string, unknown>) {
  const byKey: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) byKey[norm(k)] = String(v ?? "").trim();
  const row: Record<string, string> = {};
  for (const col of COLUMNS) row[col] = byKey[col] ?? "";
  // salário brasileiro 2.500,00 -> 2500.00 ; data dd/mm/aaaa -> ISO
  for (const m of ["salario","fgts"] as const) if (row[m]) row[m] = row[m].replace(/[R$\s.]/g, "").replace(",", ".");
  for (const f of ["admissao","contrato_fim","nascimento","ferias_gozadas_ate","esocial_data_transmissao"] as const) {
    const d = row[f].match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (d) row[f] = `${d[3]}-${d[2]}-${d[1]}`;
  }
  for (const t of ["entrada","saida","intervalo_inicio","intervalo_fim"] as const) {
    const m = row[t].match(/^(\d{1,2}):(\d{2})/);
    if (m) row[t] = `${m[1].padStart(2, "0")}:${m[2]}`;
  }
  return row;
}

function download(name: string, content: BlobPart, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement("a");
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
}

export function ImportEmployeesDialog({ companyId, onImported }: { companyId: string; onImported: () => void }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Record<string, string>[]>([]);
  const [fileName, setFileName] = useState("");
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const [lastBatch, setLastBatch] = useState<string | null>(null);
  const { toast } = useToast();

  const templateCsv = () => download("modelo-funcionarios.csv",
    "\uFEFF" + COLUMNS.join(";") + "\n" + EXAMPLE.join(";") + "\n", "text/csv;charset=utf-8");
  const templateXlsx = () => {
    const ws = XLSX.utils.aoa_to_sheet([[...COLUMNS], EXAMPLE]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Funcionários");
    XLSX.writeFile(wb, "modelo-funcionarios.xlsx");
  };

  const onFile = async (file: File) => {
    setResult(null); setFileName(file.name);
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: "array" });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      const raw = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "" });
      const parsed = raw.map(normalizeRow).filter((r) => r.nome || r.cpf || r.email);
      if (!parsed.length) throw new Error("Nenhuma linha encontrada. Confira se usou o modelo.");
      setRows(parsed);
      await run(parsed, true);
    } catch (e) {
      toast({ title: "Não consegui ler o arquivo", description: e instanceof Error ? e.message : "Arquivo inválido.", variant: "destructive" });
    }
  };

  const run = async (data: Record<string, string>[], dryRun: boolean) => {
    setBusy(true);
    try {
      const { data: res, error } = await (supabase as any).rpc("import_employees", {
        p_company: companyId, p_rows: data, p_dry_run: dryRun,
      });
      if (error) throw error;
      setResult(res as Result);
      if (!dryRun && res?.ok) {
        setLastBatch(res.batch_id);
        toast({ title: "Importação concluída", description: `${res.importados} colaborador(es) importado(s). Confira permissões e acesso de cada um.` });
        onImported();
      }
    } catch (e) {
      toast({ title: "Falha na importação", description: e instanceof Error ? e.message : "Tente novamente.", variant: "destructive" });
    } finally { setBusy(false); }
  };

  const rollback = async () => {
    if (!lastBatch || busy) return;
    setBusy(true);
    try {
      const { data: res, error } = await (supabase as any).rpc("rollback_employee_import", { p_batch: lastBatch });
      if (error) throw error;
      toast({ title: "Importação desfeita", description: `${res?.removidos ?? 0} colaborador(es) removido(s).` });
      setLastBatch(null); setResult(null); setRows([]); setFileName("");
      onImported();
    } catch (e) {
      toast({ title: "Não deu para desfazer", description: e instanceof Error ? e.message : "Tente novamente.", variant: "destructive" });
    } finally { setBusy(false); }
  };

  const errorReport = () => {
    if (!result) return;
    const lines = ["linha;nome;erros", ...result.erros.map((e) =>
      `${e.linha};"${e.nome}";"${e.erros.join(" ")}"`)];
    download("erros-importacao.csv", "\uFEFF" + lines.join("\n"), "text/csv;charset=utf-8");
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline"><FileSpreadsheet className="mr-2 h-4 w-4" />Importar funcionários</Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Importar funcionários de outro sistema</DialogTitle>
          <DialogDescription>
            Baixe o modelo, preencha uma linha por pessoa e envie o CSV ou XLSX.
            A prévia valida CPF, duplicidades, categoria, salário, admissão e escala
            antes de gravar — se qualquer linha tiver erro, nada é importado.
            Quem já era funcionário entra admitido, com admissão, contrato e tempo de empresa originais — férias, 13º e rescisão contam da data real, sem reiniciar.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={templateCsv}><Download className="mr-2 h-4 w-4" />Modelo CSV</Button>
          <Button type="button" variant="outline" onClick={templateXlsx}><Download className="mr-2 h-4 w-4" />Modelo XLSX</Button>
          <label className="inline-flex cursor-pointer items-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground">
            <Upload className="mr-2 h-4 w-4" />{fileName || "Enviar arquivo"}
            <input type="file" accept=".csv,.xlsx,.xls" className="hidden" disabled={busy}
              onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ""; }} />
          </label>
        </div>

        <p className="text-xs text-muted-foreground">
          Colunas: nome, cpf, email, telefone, papel (fixo ou autônomo), categoria
          (precisa já existir), salario, admissao, escala (5x2 ou 12x36), entrada,
          saida, intervalo_inicio, intervalo_fim, contrato, contrato_fim, dependentes, fgts (saldo), pis, nascimento, ferias_gozadas_ate (último período já quitado) e esocial_admissao_enviada (sim se o S-2200 já foi transmitido), esocial_recibo, esocial_protocolo e esocial_data_transmissao do S-2200. Sócio/dono continua em Sócios.
        </p>

        {result && (
          <div className="space-y-3">
            <p className="text-sm font-medium">
              {result.importados > 0
                ? `${result.importados} de ${result.total} importado(s).`
                : `Prévia: ${result.validos} de ${result.total} linha(s) válida(s).`}
            </p>
            {result.erros.length > 0 && (
              <>
                <div className="max-h-56 overflow-y-auto rounded-md border p-3 text-sm">
                  {result.erros.map((e) => (
                    <p key={e.linha} className="py-1">
                      <strong>Linha {e.linha}{e.nome ? ` — ${e.nome}` : ""}:</strong> {e.erros.join(" ")}
                    </p>
                  ))}
                </div>
                <Button type="button" variant="outline" onClick={errorReport}>
                  <Download className="mr-2 h-4 w-4" />Baixar relatório de erros
                </Button>
              </>
            )}
            {rows.length > 0 && result.erros.length === 0 && result.importados === 0 && (
              <div className="max-h-40 overflow-y-auto rounded-md border p-3 text-sm">
                {rows.slice(0, 50).map((r, i) => (
                  <p key={i} className="py-0.5">{r.nome} · {r.papel || "fixo"}{r.categoria ? ` · ${r.categoria}` : ""}{r.admissao ? ` · desde ${r.admissao}` : ""}</p>
                ))}
                {rows.length > 50 && <p className="text-muted-foreground">…e mais {rows.length - 50}.</p>}
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={busy || !rows.length || !result?.ok || result.importados > 0}
            onClick={() => run(rows, false)}>
            {busy ? "Importando…" : `Importar ${rows.length || ""} colaborador(es)`}
          </Button>
          {lastBatch && (
            <Button type="button" variant="destructive" disabled={busy} onClick={rollback}>
              <Undo2 className="mr-2 h-4 w-4" />Desfazer importação
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
