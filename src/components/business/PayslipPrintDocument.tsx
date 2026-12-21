// Documento de impressão do holerite (pedido de Luis em 21/12/2026):
// ao imprimir/salvar em PDF, sai um documento próprio — data/hora da
// solicitação, empresa, título HOLERITE, tipo da folha e competência,
// colaborador, matrícula, contracheque e rodapé com páginas — em vez
// de um print da tela do painel. Usado em Meus Holerites e no RH.
import { forwardRef, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatBRL, formatRegistration } from "@/lib/hrSalary";
import { PAYROLL_KIND_LABEL, formatDateBR, type PayrollRunKind } from "@/lib/payroll";

export interface PayslipPrintItem {
  kind: string; name: string; reference: string | null; amount: number;
}
export interface PayslipPrintData {
  companyName: string;
  kind: PayrollRunKind;
  competenceMonth: number;
  competenceYear: number;
  employeeName: string;
  registrationNumber: number | null;
  chainLabel: string | null;
  paymentDate: string | null;
  publishedAt: string | null;
  version: number;
  items: PayslipPrintItem[];
  grossTotal: number;
  deductionsTotal: number;
  netTotal: number;
  inssBase: number;
  irrfBase: number;
  fgtsAmount: number;
}

const MONTHS = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
  "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];

// Altura útil de uma página A4 em px CSS (96dpi): página com margem
// zero e padding do documento de 12mm no topo e 24mm embaixo (rodapé),
// ou seja (297 - 36)mm ≈ 986px de conteúdo.
const PAGE_CONTENT_PX = 980;

interface PrintJob extends PayslipPrintData {
  requestedAt: Date;
  totalPages: number | null;
}

export function usePayslipPrinter() {
  const [job, setJob] = useState<PrintJob | null>(null);
  const docRef = useRef<HTMLDivElement | null>(null);
  const printedRef = useRef(false);

  const print = useCallback((data: PayslipPrintData) => {
    printedRef.current = false;
    setJob({ ...data, requestedAt: new Date(), totalPages: null });
  }, []);

  useEffect(() => {
    if (!job || printedRef.current) return;
    // Mede o documento (renderizado fora da tela) para o rodapé saber
    // a quantidade de páginas antes de abrir a impressão.
    if (job.totalPages === null) {
      const height = docRef.current?.scrollHeight ?? PAGE_CONTENT_PX;
      setJob((prev) => prev && {
        ...prev,
        totalPages: Math.max(1, Math.ceil(height / PAGE_CONTENT_PX)),
      });
      return;
    }
    printedRef.current = true;
    const previousTitle = document.title;
    document.title =
      `Holerite — ${job.employeeName} — ${PAYROLL_KIND_LABEL[job.kind]} ` +
      `${MONTHS[job.competenceMonth - 1]}/${job.competenceYear}`;
    const restore = () => {
      document.title = previousTitle;
      setJob(null);
      window.removeEventListener("afterprint", restore);
    };
    window.addEventListener("afterprint", restore);
    const raf = requestAnimationFrame(() => window.print());
    return () => cancelAnimationFrame(raf);
  }, [job]);

  const printElement = job
    ? createPortal(<PayslipPrintDocument ref={docRef} job={job} />, document.body)
    : null;
  return { print, printElement };
}


const PayslipPrintDocument = forwardRef<HTMLDivElement, { job: PrintJob }>(
  function PayslipPrintDocument({ job }, ref) {
    const requested = job.requestedAt.toLocaleString("pt-BR", {
      day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit",
    });
    const mainItems = job.items.filter((i) => i.kind !== "info");
    const infoItems = job.items.filter((i) => i.kind === "info");
    return (
      <div ref={ref} className="payslip-print-root" aria-hidden="true">
        <div className="payslip-print-requested">
          Impressão solicitada em {requested}
        </div>
        <div className="payslip-print-company">{job.companyName}</div>
        <h1 className="payslip-print-title">HOLERITE</h1>
        <div className="payslip-print-kind">
          {PAYROLL_KIND_LABEL[job.kind]} — {MONTHS[job.competenceMonth - 1]}/{job.competenceYear}
        </div>
        <div className="payslip-print-employee">
          <div><strong>Colaborador:</strong> {job.employeeName}</div>
          <div>
            <strong>Matrícula:</strong>{" "}
            {job.registrationNumber ? formatRegistration(job.registrationNumber) : "—"}
            {job.chainLabel ? <> · {job.chainLabel}</> : null}
          </div>
          <div>
            Pagamento previsto: {formatDateBR(job.paymentDate)}
            {job.publishedAt ? <> · Disponibilizado em {formatDateBR(job.publishedAt)}</> : null}
            {" "}· versão {job.version}
          </div>
        </div>

        <table className="payslip-print-table">
          <tbody>
            {mainItems.map((item, i) => (
              <tr key={i}>
                <td>
                  {item.kind === "deduction" ? "− " : "+ "}{item.name}
                  {item.reference ? <span className="payslip-print-ref"> ({item.reference})</span> : null}
                </td>
                <td className="payslip-print-amount">{formatBRL(Number(item.amount))}</td>
              </tr>
            ))}
            <tr className="payslip-print-total">
              <td>Total de proventos</td>
              <td className="payslip-print-amount">{formatBRL(Number(job.grossTotal))}</td>
            </tr>
            <tr>
              <td>Total de descontos</td>
              <td className="payslip-print-amount">{formatBRL(Number(job.deductionsTotal))}</td>
            </tr>
            <tr className="payslip-print-net">
              <td>Líquido a receber</td>
              <td className="payslip-print-amount">{formatBRL(Number(job.netTotal))}</td>
            </tr>
          </tbody>
        </table>

        {(infoItems.length > 0 || job.fgtsAmount > 0) && (
          <table className="payslip-print-table payslip-print-info">
            <tbody>
              {infoItems.map((item, i) => (
                <tr key={i}>
                  <td>
                    {item.name}
                    {item.reference ? <span className="payslip-print-ref"> ({item.reference})</span> : null}
                  </td>
                  <td className="payslip-print-amount">
                    {Number(item.amount) > 0 ? formatBRL(Number(item.amount)) : ""}
                  </td>
                </tr>
              ))}
              <tr>
                <td>
                  Bases: INSS/FGTS {formatBRL(Number(job.inssBase))} ·
                  IRRF {formatBRL(Number(job.irrfBase))}
                </td>
                <td className="payslip-print-amount">FGTS {formatBRL(Number(job.fgtsAmount))}</td>
              </tr>
            </tbody>
          </table>
        )}

        <div className="payslip-print-footer">
          Página 1 de {job.totalPages ?? 1}
        </div>
      </div>
    );
  },
);
