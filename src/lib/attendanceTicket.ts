// Senha impressa na recepção (papel térmico 80mm): cliente sem
// internet e walk-in acompanham a chamada no painel pelo papel.
// A senha impressa é a mesma de chegada/saída do agendamento.

export interface AttendanceTicket {
  companyName: string;
  clientName: string;
  code: string;
  serviceName?: string | null;
  employeeName?: string | null;
  dateLabel?: string | null;
  timeLabel?: string | null;
}

const esc = (v: string) =>
  v.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );

export function attendanceTicketHtml(t: AttendanceTicket): string {
  const when = [t.dateLabel, t.timeLabel].filter(Boolean).join(" às ");
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<title>Senha de atendimento</title><style>
@page { size: 80mm auto; margin: 4mm; }
* { box-sizing: border-box; }
body { font-family: Arial, Helvetica, sans-serif; width: 72mm; margin: 0 auto; text-align: center; color: #000; }
.company { font-size: 15px; font-weight: 700; text-transform: uppercase; word-break: break-word; }
.label { font-size: 12px; letter-spacing: 2px; text-transform: uppercase; margin-top: 10px; }
.code { font-size: 52px; font-weight: 900; letter-spacing: 4px; line-height: 1.1; }
.client { font-size: 17px; font-weight: 700; word-break: break-word; }
.detail { font-size: 13px; margin-top: 4px; word-break: break-word; }
.hint { font-size: 11px; margin-top: 10px; border-top: 1px dashed #000; padding-top: 8px; }
</style></head><body>
<p class="company">${esc(t.companyName)}</p>
<p class="label">Senha de atendimento</p>
<p class="code">${esc(t.code)}</p>
<p class="client">${esc(t.clientName)}</p>
${t.serviceName ? `<p class="detail">${esc(t.serviceName)}${t.employeeName ? ` com ${esc(t.employeeName)}` : ""}</p>` : ""}
${when ? `<p class="detail">${esc(when)}</p>` : ""}
<p class="hint">Aguarde sua senha ser chamada no painel.<br> Guarde este papel: a senha vale na chegada e na saída.</p>
</body></html>`;
}

/** Imprime sem sair da tela (iframe oculto); a impressora térmica
 *  da recepção é a padrão do navegador da recepção. */
export function printAttendanceTicket(t: AttendanceTicket): void {
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0";
  document.body.appendChild(frame);
  const doc = frame.contentDocument;
  if (!doc) { frame.remove(); return; }
  doc.open(); doc.write(attendanceTicketHtml(t)); doc.close();
  setTimeout(() => {
    frame.contentWindow?.focus();
    frame.contentWindow?.print();
    setTimeout(() => frame.remove(), 1000);
  }, 150);
}
