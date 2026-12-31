// Política de cancelamento/falta da empresa + políticas editáveis.
// Fonte única de cálculo (tela) — o servidor (_shared/cancellation-policy.ts)
// aplica a MESMA regra sobre o snapshot gravado no agendamento.
export interface CancellationConfig {
  enabled: boolean;
  short_window_minutes: number;   // agendou faltando até isso: cancela grátis
  free_cancel_minutes: number;    // cancelar até isso antes: grátis
  late_fee_percent: number;       // retenção cancelamento tardio/desistência
  no_show_fee_percent: number;    // retenção falta
  cancellation_template: string;
  privacy_template: string;
  version: string;
}
export const DEFAULT_CANCELLATION_TEMPLATE = `Prezado cliente,

Você pode escolher horários livres para agendar e cancelar serviços na {{empresa}}, observadas as regras abaixo:

1. Cancelamento sem taxa: cancele com pelo menos {{prazo_cancelamento_gratis}} de antecedência do horário marcado e o valor pago será devolvido integralmente.
2. Agendamento de última hora: se você agendar faltando até {{janela_curta}} para o procedimento, poderá cancelar sem taxa até o horário marcado.
3. Cancelamento em cima da hora: cancelando fora dos prazos acima, a {{empresa}} retém {{taxa_cancelamento_tardio}} do valor pago, como compensação pelo horário reservado, e devolve o restante pelo mesmo meio de pagamento.
4. Falta (não comparecimento): se você não comparecer e não cancelar, a {{empresa}} retém {{taxa_falta}} do valor pago e devolve o restante, se houver.
5. Se a {{empresa}} cancelar ou não puder realizar o procedimento, o valor pago é devolvido integralmente, sem taxa.
6. Emergências: fale com a {{empresa}} pelo canal de atendimento; a empresa pode liberar a taxa em casos comprovados.

Ao confirmar o agendamento, você declara que leu e concorda com esta política.`;
export const DEFAULT_PRIVACY_TEMPLATE = `Política de Privacidade e LGPD — {{empresa}}

A {{empresa}} trata os dados necessários para cadastro, agendamento, pagamento, comunicação e segurança do atendimento (nome, contato, documento quando exigido, histórico de agendamentos e pagamentos).

1. Finalidade: os dados são usados para prestar o serviço contratado, enviar confirmações/lembretes e cumprir obrigações legais e fiscais.
2. Compartilhamento: dados são compartilhados apenas com prestadores necessários à operação (pagamento, mensagens e hospedagem), sem venda de dados pessoais.
3. Marketing: campanhas só são enviadas com a sua autorização, que pode ser revogada a qualquer momento.
4. Seus direitos (LGPD): você pode solicitar acesso, correção, portabilidade quando aplicável, revogação de consentimento e exclusão/anonimização dos seus dados pelo canal de atendimento da {{empresa}}. Registros exigidos por lei, contrato ou obrigação fiscal/financeira podem ser mantidos pelo prazo legal, sem uso para marketing.
5. Segurança: adotamos medidas técnicas e organizacionais para proteger seus dados contra acesso indevido.

Ao se cadastrar e ao agendar, você declara que leu e concorda com esta política.`;
export const DEFAULT_CANCELLATION_CONFIG: CancellationConfig = {
  enabled: true,
  short_window_minutes: 60,
  free_cancel_minutes: 120,
  late_fee_percent: 50,
  no_show_fee_percent: 100,
  cancellation_template: DEFAULT_CANCELLATION_TEMPLATE,
  privacy_template: DEFAULT_PRIVACY_TEMPLATE,
  version: "1",
};
export function normalizeCancellationConfig(raw: any): CancellationConfig {
  const c = raw && typeof raw === "object" ? raw : {};
  const num = (v: any, d: number, min: number, max: number) => {
    const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
  };
  return {
    enabled: c.enabled !== false,
    short_window_minutes: num(c.short_window_minutes, 60, 0, 10080),
    free_cancel_minutes: num(c.free_cancel_minutes, 120, 0, 43200),
    late_fee_percent: num(c.late_fee_percent, 50, 0, 100),
    no_show_fee_percent: num(c.no_show_fee_percent, 100, 0, 100),
    cancellation_template: typeof c.cancellation_template === "string" && c.cancellation_template.trim()
      ? c.cancellation_template : DEFAULT_CANCELLATION_TEMPLATE,
    privacy_template: typeof c.privacy_template === "string" && c.privacy_template.trim()
      ? c.privacy_template : DEFAULT_PRIVACY_TEMPLATE,
    version: String(c.version ?? "1"),
  };
}
export function formatMinutes(min: number): string {
  const m = Math.round(Number(min) || 0);
  if (m <= 0) return "0 minutos";
  if (m < 60) return `${m} minuto${m === 1 ? "" : "s"}`;
  if (m % 1440 === 0) { const d = m / 1440; return `${d} dia${d === 1 ? "" : "s"}`; }
  if (m % 60 === 0) { const h = m / 60; return `${h} hora${h === 1 ? "" : "s"}`; }
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`;
}
export const POLICY_VARIABLES: { key: string; label: string }[] = [
  { key: "{{empresa}}", label: "nome da empresa" },
  { key: "{{prazo_cancelamento_gratis}}", label: "prazo p/ cancelar sem taxa" },
  { key: "{{janela_curta}}", label: "janela de agendamento de última hora" },
  { key: "{{taxa_cancelamento_tardio}}", label: "retenção cancelamento tardio (%)" },
  { key: "{{taxa_falta}}", label: "retenção falta (%)" },
  { key: "{{email_empresa}}", label: "e-mail da empresa" },
];
export function renderPolicyTemplate(template: string, cfg: CancellationConfig, companyName: string, companyEmail?: string | null): string {
  const map: Record<string, string> = {
    empresa: companyName || "empresa",
    prazo_cancelamento_gratis: formatMinutes(cfg.free_cancel_minutes),
    janela_curta: formatMinutes(cfg.short_window_minutes),
    taxa_cancelamento_tardio: `${cfg.late_fee_percent}%`,
    taxa_falta: `${cfg.no_show_fee_percent}%`,
    email_empresa: companyEmail || "",
  };
  return String(template ?? "").replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (m, k) =>
    Object.prototype.hasOwnProperty.call(map, String(k).toLowerCase()) ? map[String(k).toLowerCase()] : m);
}
export type CancellationKind =
  | "client_cancel" | "company_cancel" | "no_show"
  | "company_not_performed" | "client_desisted" | "emergency_waived";
export const CANCELLATION_KIND_LABEL: Record<string, string> = {
  client_cancel: "Cancelado pelo cliente",
  company_cancel: "Cancelado pela empresa",
  no_show: "Não compareceu (falta)",
  company_not_performed: "Não realizado pela empresa",
  client_desisted: "Cliente compareceu e desistiu",
  emergency_waived: "Taxa liberada pela empresa (emergência)",
};
export interface CancellationDecision {
  kind: CancellationKind; fee_percent: number; refund_percent: number;
  reason: string; free: boolean;
}
/** Regra: janela curta (agendou perto) cancela grátis; antecedência maior
 * cancela grátis até o prazo; depois retenção tardia. Falta retenção própria.
 * Empresa/emergência/sem aceite/sem política: devolução integral. */
export function decideCancellation(input: {
  cfg: CancellationConfig; kind: CancellationKind;
  bookedAt: string | Date | null; startsAt: string | Date | null;
  now?: Date; accepted?: boolean;
}): CancellationDecision {
  const { cfg, kind } = input;
  const full = (reason: string): CancellationDecision =>
    ({ kind, fee_percent: 0, refund_percent: 100, reason, free: true });
  if (!cfg.enabled) return full("Política de cancelamento desativada pela empresa: devolução integral.");
  if (input.accepted === false) return full("Sem aceite da política registrado neste agendamento: devolução integral.");
  if (kind === "company_cancel" || kind === "company_not_performed")
    return full("Cancelamento/não realização pela empresa: devolução integral, sem taxa.");
  if (kind === "emergency_waived")
    return full("Taxa liberada pela empresa: devolução integral.");
  if (kind === "no_show") {
    const fee = cfg.no_show_fee_percent;
    return { kind, fee_percent: fee, refund_percent: 100 - fee, free: fee === 0,
      reason: fee === 0 ? "Falta sem retenção configurada." : `Falta do cliente: retenção de ${fee}% conforme a política aceita.` };
  }
  if (kind === "client_desisted") {
    const fee = cfg.late_fee_percent;
    return { kind, fee_percent: fee, refund_percent: 100 - fee, free: fee === 0,
      reason: `Cliente compareceu e desistiu: retenção de ${fee}% conforme a política aceita.` };
  }
  const now = input.now ?? new Date();
  const start = input.startsAt ? new Date(input.startsAt).getTime() : NaN;
  const booked = input.bookedAt ? new Date(input.bookedAt).getTime() : NaN;
  if (!Number.isFinite(start)) return full("Horário do procedimento não identificado: devolução integral.");
  const minutesToStart = (start - now.getTime()) / 60000;
  const leadMinutes = Number.isFinite(booked) ? (start - booked) / 60000 : Infinity;
  if (leadMinutes <= cfg.short_window_minutes)
    return full(`Agendamento feito faltando até ${formatMinutes(cfg.short_window_minutes)}: cancelamento sem taxa.`);
  if (minutesToStart >= cfg.free_cancel_minutes)
    return full(`Cancelamento com pelo menos ${formatMinutes(cfg.free_cancel_minutes)} de antecedência: sem taxa.`);
  const fee = cfg.late_fee_percent;
  return { kind, fee_percent: fee, refund_percent: 100 - fee, free: fee === 0,
    reason: `Cancelamento em cima da hora (faltando menos de ${formatMinutes(cfg.free_cancel_minutes)}): retenção de ${fee}% conforme a política aceita.` };
}
export function splitRefund(amount: number, refundPercent: number): { refund: number; retained: number } {
  const total = Math.round((Number(amount) || 0) * 100) / 100;
  const refund = Math.round(total * Math.min(100, Math.max(0, refundPercent))) / 100;
  return { refund, retained: Math.round((total - refund) * 100) / 100 };
}
