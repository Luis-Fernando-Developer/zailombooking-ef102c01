// Nova escala por setor (5x2 / 12x36) — desenho em
// docs/desenho-nova-escala-5x2-12x36.md (seções 6, 7, 9, 11).
//
// Três blocos na aba Escalas:
//  1. Jornada da empresa (company_work_journey_settings): horas semanais,
//     turno padrão e tolerância de hora extra. Horário de funcionamento
//     (atendimento ao público) NÃO define jornada — quem trabalha fora dele
//     (vigia, por exemplo) segue o turno da escala dele.
//  2. Configuração por setor (schedule_sector_configs +
//     schedule_sector_day_limits): modelo, distribuição das folgas, turno,
//     regra de domingo e limite de folgas por dia da semana, com a conta de
//     viabilidade ao vivo do motor (scheduleEngine).
//  3. Gerar escala: prévia do motor SEM gravar (matriz + relatório +
//     comparação com a anterior); só o "Confirmar" grava schedules (draft) +
//     schedule_entries + schedule_employee_assignments. A aprovação continua
//     na SchedulesList existente.
//
// O motor é puro (src/lib/scheduleEngine.ts, frente separada): esta tela só
// busca os dados, chama o motor e grava o resultado confirmado.
import { useEffect, useMemo, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { supabase } from "@/lib/supabaseClient";
import { queueJourneyEvents } from "@/lib/esocialJourneyQueue";
import { useToast } from "@/hooks/use-toast";
import { ENTRY_TYPE_COLOR, type EntryType } from "@/lib/api/schedules";
import {
  generateSectorSchedule,
  scheduleViability,
  shiftWorkMinutes,
  weeklyWorkHours,
  type GeneratedEntry,
  type GenerationReport,
  type SectorScheduleConfig,
} from "@/lib/scheduleEngine";
import {
  breakDurationError, defaultBreakMinutes, splitBreakParts,
} from "@/lib/breakRules";
import {
  filterEntriesByTransitions, latestTransitionByEmployee, transitionNotice,
  type SectorTransition,
} from "@/lib/sectorTransition";
import {
  applyInterjornadaAdjustment, detectInterjornada, fromMinutes, toMinutes,
  type InterjornadaAdjustment, type InterjornadaConflict, type ShiftBoundary,
} from "@/lib/interjornada";
import {
  checkSpecialShift, specialFor, specialShiftConfig,
  type SpecialShift,
} from "@/lib/specialShift";
import { loadSpecialShifts } from "@/lib/specialShiftDb";
import { nightPercentError, shiftTouchesNight } from "@/lib/nightPremium";
import {
  AlertTriangle, CalendarRange, CheckCircle2, Clock, FileText, Info, Loader2,
  RefreshCw, Save, Sparkles, Trash2, Upload, Users, XCircle,
} from "lucide-react";

// ---------------------------------------------------------------------------
// Tipos das tabelas (migration 2292) e da tela
// ---------------------------------------------------------------------------

type ScheduleModel = "5x2" | "12x36";
type RestDistribution = "consecutive" | "separated";
type BreakMode = "concedido" | "indenizado";
type GenerationMode = "auto" | "repeat_previous";

interface Sector { id: string; name: string }
interface Group { id: string; sector_id: string; name: string }
interface Employee {
  id: string;
  name: string;
  org_group_id: string | null;
  admission_date: string | null;
  termination_effective_date: string | null;
}

interface JourneyForm {
  weeklyHours: string;
  shiftStart: string;
  shiftEnd: string;
  // Redesenho de 2026-12-22: intervalo é DURAÇÃO (não horário fixo igual
  // para todos); o horário de cada um vem da escala, escalonado.
  breakDurationMinutes: string;
  breakParts: number;
  collectiveAgreement: boolean;
  overtimeToleranceMinutes: string;
  lateToleranceMinutes: string;
  // Adicional noturno (2310): percentual mínimo legal de 20%.
  nightPremiumPercent: string;
  nightReducedHour: boolean;
  nightExtensionAfter5: boolean;
}

/** Documento de acordo/convenção coletiva (migration 2305). */
interface CollectiveAgreement {
  id: string;
  fileName: string;
  filePath: string;
  uploadedBy: string | null;
  isCurrent: boolean;
  createdAt: string | null;
  removedAt: string | null;
}

/** Intervalo da jornada como está SALVO (a geração usa este, não o form). */
interface SavedJourneyBreak {
  durationMinutes: number;
  parts: number;
  collectiveAgreement: boolean;
}

interface DayLimitForm { maxOff: string; minOnDuty: string }

interface SectorForm {
  model: ScheduleModel;
  restDistribution: RestDistribution;
  shiftStart: string;
  shiftEnd: string;
  /** Vazio = herda a duração da jornada da empresa. */
  breakDurationOverride: string;
  /** Vazio = distribui sem limite rígido de gente em intervalo. */
  maxSimultaneousBreaks: string;
  breakMode: BreakMode;
  sundayMaxIntervalWeeks: string;
  sundayExtraOffAuto: boolean;
  weeklyHoursCap: string;
  active: boolean;
  limits: Record<number, DayLimitForm>; // chave: day_of_week 0=domingo
}

interface Preview {
  sectorId: string;
  sectorName: string;
  model: ScheduleModel;
  periodStart: string;
  periodEnd: string;
  mode: GenerationMode;
  entries: GeneratedEntry[];
  report: GenerationReport;
  assignments: unknown;
  config: SectorScheduleConfig;
  team: Employee[];
  sourceSchedule: { id: string; name: string; period_start: string; period_end: string } | null;
  interjornada: Array<{
    employeeId: string; name: string; conflict: InterjornadaConflict;
  }>;
  comparison: Array<{
    employeeId: string; name: string;
    prevOff: number | null; newOff: number;
    prevSundays: number | null; newSundays: number;
    entered: boolean;
  }> | null;
  leftNames: string[];
}

interface Props {
  companyId: string;
  canManage: boolean;
  /** Chamado depois de gravar um rascunho, para a lista de escalas recarregar. */
  onScheduleCreated?: () => void;
}

// Ordem de exibição da grade: segunda a domingo (banco: 0=domingo).
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
const WEEKDAY_LABEL: Record<number, string> = {
  0: "Domingo", 1: "Segunda", 2: "Terça", 3: "Quarta",
  4: "Quinta", 5: "Sexta", 6: "Sábado",
};
const WEEKDAY_SHORT: Record<number, string> = {
  0: "dom", 1: "seg", 2: "ter", 3: "qua", 4: "qui", 5: "sex", 6: "sáb",
};

// ---------------------------------------------------------------------------
// Helpers de data (ISO yyyy-mm-dd, sem fuso: meio-dia UTC evita virada)
// ---------------------------------------------------------------------------

function parseISODate(iso: string): Date {
  return new Date(`${iso.slice(0, 10)}T12:00:00Z`);
}
function toISODate(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function addDaysISO(iso: string, days: number): string {
  const d = parseISODate(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return toISODate(d);
}
function weekdayOf(iso: string): number {
  return parseISODate(iso).getUTCDay();
}
function datesBetween(start: string, end: string): string[] {
  const out: string[] = [];
  let cur = start;
  while (cur <= end && out.length < 400) {
    out.push(cur);
    cur = addDaysISO(cur, 1);
  }
  return out;
}
function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const [y, m, d] = iso.slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
}
function fmtHours(n: number): string {
  return `${n.toFixed(1).replace(".", ",").replace(",0", "")}h`;
}
function timeHHMM(v: string | null | undefined): string {
  return v ? String(v).slice(0, 5) : "";
}
function numOrNull(v: string): number | null {
  const t = v.trim().replace(",", ".");
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}
function intOrNull(v: string): number | null {
  const n = numOrNull(v);
  return n === null ? null : Math.trunc(n);
}

/** Duração de relógio HH:MM -> HH:MM, virando o dia (noturno). */
function clockSpanMinutes(start: string, end: string): number | null {
  const toMin = (v: string) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(v || "");
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const s = toMin(start); const e = toMin(end);
  if (s === null || e === null) return null;
  const diff = e - s;
  return diff > 0 ? diff : diff + 24 * 60;
}

/** Config antiga (horário fixo) carrega a duração equivalente. */
function legacyBreakMinutes(start: unknown, end: unknown): number | null {
  if (!start || !end) return null;
  return clockSpanMinutes(timeHHMM(String(start)), timeHHMM(String(end)));
}

/** Trabalho efetivo do turno (sem o intervalo) — faixa da CLT art. 71. */
function journeyWorkMinutes(shiftStart: string, shiftEnd: string, duration: number | null): number {
  const span = clockSpanMinutes(shiftStart, shiftEnd);
  if (span === null) return 0;
  return Math.max(0, span - Math.max(0, duration ?? 0));
}

function splitLabel(duration: number, parts: number): string {
  if (duration <= 0) return "sem intervalo";
  const list = splitBreakParts(duration, parts);
  return list.length > 1 ? `${list.length}×${list.join(" + ")} min` : `${duration} min`;
}

/** Coluna/tabela/bucket da migration 2305 ainda não existe no banco. */
function isMissingDbObject(e: any): boolean {
  const code = String(e?.code ?? "");
  const raw = String(e?.message ?? e ?? "");
  return code === "42703" || code === "42P01" || code === "PGRST204" || code === "PGRST205"
    || /does not exist|schema cache|bucket not found|relation .* does not/i.test(raw);
}

const COLLECTIVE_BUCKET = "collective-agreements";
const COLLECTIVE_PDF_MAX_BYTES = 10 * 1024 * 1024;

function collectiveFileError(file: File): string | null {
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  if (!isPdf) return "O documento do acordo precisa ser um PDF. Escolha o arquivo .pdf do acordo ou da convenção coletiva.";
  if (file.size > COLLECTIVE_PDF_MAX_BYTES) {
    return `O PDF passa de 10 MB (${(file.size / 1024 / 1024).toFixed(1).replace(".", ",")} MB). Reduza o arquivo e anexe de novo.`;
  }
  if (file.size === 0) return "O arquivo está vazio. Escolha o PDF do acordo de novo.";
  return null;
}

/** Linha crua de company_collective_agreements -> tela (nomes defensivos). */
function normalizeAgreement(row: any): CollectiveAgreement {
  return {
    id: String(row.id),
    fileName: String(row.file_name ?? row.name ?? row.title ?? "Documento do acordo.pdf"),
    filePath: String(row.file_path ?? row.storage_path ?? row.path ?? ""),
    uploadedBy: row.uploaded_by_name ?? row.uploaded_by ?? row.created_by ?? null,
    isCurrent: row.is_current !== false,
    createdAt: row.uploaded_at ?? row.created_at ?? null,
    removedAt: row.removed_at ?? null,
  };
}

/** Janela representativa só para o salvamento legado (sem a 2305). */
function representativeBreakWindow(
  shiftStart: string, shiftEnd: string, duration: number,
): { start: string; end: string } | null {
  const span = clockSpanMinutes(shiftStart, shiftEnd);
  if (span === null || duration <= 0) return null;
  const [h, m] = shiftStart.split(":").map(Number);
  const startMin = h * 60 + m + Math.max(0, Math.round((span - duration) / 2));
  const fmt = (v: number) => {
    const wrapped = ((v % 1440) + 1440) % 1440;
    return `${String(Math.floor(wrapped / 60)).padStart(2, "0")}:${String(wrapped % 60).padStart(2, "0")}`;
  };
  return { start: fmt(startMin), end: fmt(startMin + duration) };
}

// Faixas aceitas pelo banco (migration 2292). A tela valida ANTES de
// salvar: valor fora da faixa mostra o motivo em português junto ao
// campo e trava o botão — erro cru de constraint nunca chega ao usuário.
const TOLERANCE_MIN = 0;
const TOLERANCE_MAX = 60;
const WEEKLY_HOURS_MAX = 60;
const SUNDAY_WEEKS_MAX = 52;

function toleranceError(v: string): string | null {
  if (!v.trim()) return "Informe a tolerância em minutos (0 a 60).";
  const n = numOrNull(v);
  if (n === null || !Number.isInteger(n)) return "A tolerância precisa ser um número inteiro de minutos.";
  if (n < TOLERANCE_MIN || n > TOLERANCE_MAX) {
    return `A tolerância aceita é de ${TOLERANCE_MIN} a ${TOLERANCE_MAX} minutos. Você informou ${n} — corrija para salvar.`;
  }
  return null;
}
function weeklyHoursError(v: string, label = "As horas semanais"): string | null {
  const n = numOrNull(v);
  if (n === null || n <= 0) return `${label} precisam ser maiores que zero.`;
  if (n > WEEKLY_HOURS_MAX) return `${label} aceitas vão até ${WEEKLY_HOURS_MAX}h por semana. Você informou ${v} — corrija para salvar.`;
  return null;
}
function sundayWeeksError(v: string): string | null {
  const n = numOrNull(v);
  if (n === null || !Number.isInteger(n) || n < 1 || n > SUNDAY_WEEKS_MAX) {
    return `O domingo de folga aceita de 1 a ${SUNDAY_WEEKS_MAX} semanas. Corrija para salvar.`;
  }
  return null;
}
function limitError(v: string, label: string): string | null {
  if (!v.trim()) return null; // vazio = sem limite
  const n = numOrNull(v);
  if (n === null || !Number.isInteger(n) || n < 0) return `${label} precisa ser um número inteiro maior ou igual a zero, ou ficar vazio.`;
  return null;
}

/** Traduz erro de salvamento para português; a causa real vai pro console. */
function friendlySaveError(e: any, contexto: string): string {
  console.error(`[${contexto}]`, e);
  const raw = String(e?.message ?? e ?? "");
  const code = String(e?.code ?? "");
  if (raw.includes("late_tolerance")) return "A tolerância de atraso aceita é de 0 a 60 minutos. Corrija o campo e salve de novo.";
  if (raw.includes("overtime_tolerance")) return "A tolerância de hora extra aceita é de 0 a 60 minutos. Corrija o campo e salve de novo.";
  if (raw.includes("night_premium") || raw.includes("night_percent")) return "O adicional noturno mínimo da lei é 20% (CLT, art. 73). Corrija o percentual para 20% ou mais e salve de novo.";
  if (raw.includes("weekly_hours")) return "As horas semanais aceitas vão de mais de 0 até 60h. Corrija o campo e salve de novo.";
  if (raw.includes("sunday_max_interval")) return "O domingo de folga aceita de 1 a 52 semanas. Corrija o campo e salve de novo.";
  if (raw.includes("max_off") || raw.includes("min_on_duty")) return "Limite de folgas e mínimo trabalhando precisam ser números maiores ou iguais a zero. Corrija e salve de novo.";
  if (/acordo coletivo/i.test(raw)) return raw;
  if (isMissingDbObject(e)) return "Falta aplicar a atualização do banco (migration 2305) para salvar duração do intervalo, acordo coletivo e limite de intervalo simultâneo. Avise quem cuida do sistema — nada foi gravado desta parte.";
  if (raw.includes("break_duration") || raw.includes("break_parts")) return "A duração do intervalo está fora da faixa aceita para esta jornada. Confira o campo de duração e salve de novo.";
  if (raw.includes("max_simultaneous")) return "O máximo em intervalo ao mesmo tempo precisa ser um número inteiro a partir de 1, ou ficar vazio. Corrija e salve de novo.";
  if (/bucket|storage/i.test(raw)) return "Não foi possível guardar o PDF do acordo agora. Confira se a atualização do banco (migration 2305) foi aplicada e tente de novo.";
  if (code === "23514") return "Algum valor está fora da faixa aceita. Confira os campos numéricos e salve de novo.";
  if (code === "23503") return "Um dos itens escolhidos não existe mais (pode ter sido excluído). Recarregue a tela e tente de novo.";
  if (code === "23505") return "Já existe um registro igual a esse. Recarregue a tela para ver o que está salvo.";
  if (code === "42501" || /row-level security|permission/i.test(raw)) return "Você não tem permissão para salvar isso. Peça a um gestor ou administrador.";
  if (/fetch|network|failed to fetch/i.test(raw)) return "Falha de conexão ao salvar. Confira a internet e tente de novo — nada foi gravado.";
  return "Não foi possível salvar agora. Confira os campos e tente de novo; se repetir, avise o suporte.";
}

// ---------------------------------------------------------------------------
// Leitura defensiva do relatório/viabilidade do motor: os nomes dos campos
// são os combinados, mas o formato interno de cada item pode variar
// (string pronta, objeto com mensagem, contagem etc.). A tela mostra o que
// vier, em pt-BR, sem quebrar se um campo vier diferente.
// ---------------------------------------------------------------------------

function asArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (v && typeof v === "object") return Object.entries(v as Record<string, unknown>)
    .map(([key, value]) => ({ key, value }));
  return [];
}

function describeItem(item: unknown, nameById: Map<string, string>): string {
  if (item === null || item === undefined) return "";
  if (typeof item === "string") return item;
  if (typeof item === "number" || typeof item === "boolean") return String(item);
  if (Array.isArray(item)) return item.map((i) => describeItem(i, nameById)).filter(Boolean).join(", ");
  const o = item as Record<string, unknown>;
  const parts: string[] = [];
  const empId = (o.employeeId ?? o.employee_id ?? o.key) as string | undefined;
  if (empId && nameById.has(empId)) parts.push(nameById.get(empId) as string);
  else if (typeof o.employeeName === "string") parts.push(o.employeeName);
  else if (typeof o.name === "string") parts.push(o.name);
  const date = (o.date ?? o.entryDate ?? o.entry_date) as string | undefined;
  if (date) parts.push(fmtDate(date));
  const dow = (o.dayOfWeek ?? o.day_of_week ?? o.weekday) as number | undefined;
  if (typeof dow === "number" && WEEKDAY_LABEL[dow]) parts.push(WEEKDAY_LABEL[dow]);
  const msg = (o.message ?? o.detail ?? o.reason ?? o.description ?? o.type ?? o.kind) as string | undefined;
  if (msg && typeof msg === "string") parts.push(msg);
  const count = (o.count ?? o.offCount ?? o.off ?? o.value) as number | undefined;
  const limit = (o.limit ?? o.maxOff ?? o.max_off) as number | undefined;
  if (typeof count === "number" && typeof limit === "number") parts.push(`${count} folgas (limite ${limit})`);
  else if (typeof count === "number") parts.push(`${count}`);
  if (parts.length) return parts.join(" · ");
  return Object.entries(o)
    .filter(([, v]) => v !== null && v !== undefined && typeof v !== "object")
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(" · ");
}

interface DayViability {
  status: "ok" | "tight" | "infeasible" | "none";
  requiredAverage: number;
  suggestedMinimum: number;
  sundayMinimum: number | null;
}

/** Conta local de reserva (seção 6.1 do desenho), usada só se o motor não
 *  trouxer o campo — a fonte principal é scheduleViability. */
function localViability(
  form: SectorForm, teamSize: number, dayOfWeek: number,
): DayViability {
  const weeks = Math.max(1, intOrNull(form.sundayMaxIntervalWeeks) ?? 3);
  const isSunday = dayOfWeek === 0;
  const sundayMinimum = isSunday && form.model === "5x2"
    ? Math.ceil(teamSize / weeks) : null;
  const requiredAverage = form.model === "12x36" ? teamSize / 2 : (2 * teamSize) / 7;
  const suggestedMinimum = Math.ceil(Math.max(requiredAverage, sundayMinimum ?? 0));
  const maxOff = intOrNull(form.limits[dayOfWeek]?.maxOff ?? "");
  const status = maxOff === null ? "none"
    : maxOff < suggestedMinimum ? "infeasible"
    : maxOff === suggestedMinimum ? "tight" : "ok";
  return { status, requiredAverage, suggestedMinimum, sundayMinimum };
}

function normalizeViability(
  raw: unknown, form: SectorForm, teamSize: number,
): { days: Record<number, DayViability>; messages: string[] } {
  const days: Record<number, DayViability> = {};
  for (let d = 0; d < 7; d++) days[d] = localViability(form, teamSize, d);
  const messages: string[] = [];
  try {
    const root = (raw ?? {}) as Record<string, unknown>;
    const list = asArray(root.days ?? root.perDay ?? root.weekdays ?? root.byWeekday ?? raw);
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const o = item as Record<string, unknown>;
      const dow = (o.dayOfWeek ?? o.day_of_week ?? o.weekday ?? o.day) as number | undefined;
      if (typeof dow !== "number" || dow < 0 || dow > 6) continue;
      const base = days[dow];
      const avg = (o.requiredAverage ?? o.averageNeeded ?? o.average ?? o.avg ?? o.neededAverage) as number | undefined;
      const sug = (o.suggestedMinimum ?? o.minSuggested ?? o.suggestedMin ?? o.minimumSuggested ?? o.recommendedMinimum) as number | undefined;
      const sun = (o.sundayMinimum ?? o.sundayMin ?? o.minSundayOff) as number | undefined;
      const st = String(o.status ?? o.level ?? o.severity ?? o.color ?? "").toLowerCase();
      days[dow] = {
        requiredAverage: typeof avg === "number" ? avg : base.requiredAverage,
        suggestedMinimum: typeof sug === "number" ? sug : base.suggestedMinimum,
        sundayMinimum: typeof sun === "number" ? sun : base.sundayMinimum,
        status: /invi|red|vermelho|error|fail/.test(st) ? "infeasible"
          : /tight|yellow|amarelo|warn|talo/.test(st) ? "tight"
          : /ok|green|verde|viable|viavel/.test(st) ? "ok"
          : base.status,
      };
    }
    for (const m of asArray(root.messages ?? root.warnings ?? root.notes)) {
      const text = describeItem(m, new Map());
      if (text) messages.push(text);
    }
  } catch { /* mantém a conta local */ }
  return { days, messages };
}

function buildEngineConfig(form: SectorForm, journeyBreak: SavedJourneyBreak): SectorScheduleConfig {
  // Duração: override do setor ou herdada da jornada. O horário de cada
  // funcionário é escalonado pelo motor (staggerBreaks) — breakStart/
  // breakEnd fixos não são mais passados.
  const override = intOrNull(form.breakDurationOverride);
  return {
    model: form.model,
    restDistribution: form.restDistribution,
    shift: {
      start: form.shiftStart,
      end: form.shiftEnd,
      breakStart: null,
      breakEnd: null,
      breakMode: form.breakMode,
      breakDurationMinutes: override ?? journeyBreak.durationMinutes,
      breakParts: journeyBreak.parts,
      maxSimultaneousBreaks: intOrNull(form.maxSimultaneousBreaks),
    },
    sundayMaxIntervalWeeks: Math.max(1, intOrNull(form.sundayMaxIntervalWeeks) ?? 3),
    sundayExtraOffAuto: form.sundayExtraOffAuto,
    weeklyHoursCap: numOrNull(form.weeklyHoursCap) ?? 42,
    limits: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
      dayOfWeek,
      maxOff: intOrNull(form.limits[dayOfWeek]?.maxOff ?? ""),
      minOnDuty: intOrNull(form.limits[dayOfWeek]?.minOnDuty ?? ""),
    })),
  } as SectorScheduleConfig;
}

function defaultLimits(model: ScheduleModel, teamSize: number, sundayWeeks: number): Record<number, DayLimitForm> {
  const limits: Record<number, DayLimitForm> = {};
  for (let d = 0; d < 7; d++) {
    const suggested = model === "12x36"
      ? Math.ceil(teamSize / 2)
      : Math.ceil(Math.max((2 * teamSize) / 7, d === 0 ? teamSize / Math.max(1, sundayWeeks) : 0));
    limits[d] = { maxOff: teamSize > 0 ? String(suggested) : "", minOnDuty: "" };
  }
  return limits;
}

// ---------------------------------------------------------------------------
// Componente
// ---------------------------------------------------------------------------

export function SectorScheduleManager({ companyId, canManage, onScheduleCreated }: Props) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [dbReady, setDbReady] = useState(true);
  const [sectors, setSectors] = useState<Sector[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  // Configurações salvas por setor (linha crua + limites), para montar o form.
  const [savedConfigs, setSavedConfigs] = useState<Record<string, any>>({});
  const [savedLimits, setSavedLimits] = useState<Record<string, any[]>>({});

  const [journey, setJourney] = useState<JourneyForm>({
    weeklyHours: "40", shiftStart: "08:00", shiftEnd: "17:00",
    breakDurationMinutes: "60", breakParts: 1, collectiveAgreement: false,
    overtimeToleranceMinutes: "5", lateToleranceMinutes: "5",
    nightPremiumPercent: "20", nightReducedHour: true,
    nightExtensionAfter5: true,
  });
  const [savedJourneyBreak, setSavedJourneyBreak] = useState<SavedJourneyBreak>({
    durationMinutes: 60, parts: 1, collectiveAgreement: false,
  });
  const [savingJourney, setSavingJourney] = useState(false);
  const [tolInfoOpen, setTolInfoOpen] = useState(false);
  const [lateTolInfoOpen, setLateTolInfoOpen] = useState(false);
  const [breakInfoOpen, setBreakInfoOpen] = useState(false);
  // Migration 2305 (duração/acordo): null = ainda conferindo.
  const [breakDbReady, setBreakDbReady] = useState<boolean | null>(null);
  const [agreements, setAgreements] = useState<CollectiveAgreement[]>([]);
  const [agreementsReady, setAgreementsReady] = useState<boolean | null>(null);
  const [pendingAgreementFile, setPendingAgreementFile] = useState<File | null>(null);
  const [agreementBusy, setAgreementBusy] = useState<string | null>(null);

  const [selectedSectorId, setSelectedSectorId] = useState<string>("");
  const [form, setForm] = useState<SectorForm | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);

  const today = toISODate(new Date());
  const [genSectorId, setGenSectorId] = useState<string>("");
  const [periodStart, setPeriodStart] = useState(`${today.slice(0, 8)}01`);
  const [periodEnd, setPeriodEnd] = useState(() => {
    const d = parseISODate(`${today.slice(0, 8)}01`);
    d.setUTCMonth(d.getUTCMonth() + 1);
    d.setUTCDate(0);
    return toISODate(d);
  });
  const [genMode, setGenMode] = useState<GenerationMode>("auto");
  const [generating, setGenerating] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [conflict, setConflict] = useState<string>("");
  const [confirming, setConfirming] = useState(false);
  // Ajuste de interjornada 11h escolhido por funcionário na prévia.
  const [interjornadaChoices, setInterjornadaChoices] = useState<
    Record<string, InterjornadaAdjustment>>({});
  // Trocas de setor com vigência futura (migration 2306): quem termina o
  // ciclo antigo antes de entrar neste setor.
  const [transitions, setTransitions] = useState<SectorTransition[]>([]);
  // Horário especial permanente por funcionário (2309).
  const [specialShifts, setSpecialShifts] = useState<SpecialShift[]>([]);
  const [specialReady, setSpecialReady] = useState<boolean | null>(null);
  const [specialDrafts, setSpecialDrafts] = useState<Record<string, { start: string; end: string }>>({});
  const [specialBusy, setSpecialBusy] = useState<string | null>(null);
  const [specialConfirm, setSpecialConfirm] = useState<Record<string, boolean>>({});
  const [transitionsReady, setTransitionsReady] = useState<boolean | null>(null);

  // Equipe por setor: funcionário fixo ativo -> categoria (org_group_id)
  // -> company_groups.sector_id. Sem categoria/setor = pendência.
  const sectorOfEmployee = useMemo(() => {
    const groupById = new Map(groups.map((g) => [g.id, g]));
    const map = new Map<string, string | null>();
    for (const e of employees) {
      map.set(e.id, e.org_group_id ? groupById.get(e.org_group_id)?.sector_id ?? null : null);
    }
    return map;
  }, [employees, groups]);

  const teamBySector = useMemo(() => {
    const map = new Map<string, Employee[]>();
    for (const s of sectors) map.set(s.id, []);
    for (const e of employees) {
      const sid = sectorOfEmployee.get(e.id);
      if (sid && map.has(sid)) map.get(sid)?.push(e);
    }
    return map;
  }, [sectors, employees, sectorOfEmployee]);

  const withoutSector = useMemo(
    () => employees.filter((e) => !sectorOfEmployee.get(e.id)),
    [employees, sectorOfEmployee],
  );
  const sectorsWithoutConfig = useMemo(
    () => sectors.filter((s) => !savedConfigs[s.id]),
    [sectors, savedConfigs],
  );
  const activeSectors = useMemo(
    () => sectors.filter((s) => savedConfigs[s.id]?.active),
    [sectors, savedConfigs],
  );

  const load = async () => {
    setLoading(true);
    try {
      const [sectorRes, groupRes, empRes] = await Promise.all([
        supabase.from("company_sectors").select("id,name")
          .eq("company_id", companyId).order("position").order("name"),
        supabase.from("company_groups").select("id,sector_id,name")
          .eq("company_id", companyId).order("position").order("name"),
        supabase.from("employees")
          .select("id,name,org_group_id,admission_date,termination_effective_date")
          .eq("company_id", companyId).eq("employee_type", "fixo").eq("is_active", true)
          .order("name"),
      ]);
      if (sectorRes.error) throw sectorRes.error;
      setSectors((sectorRes.data ?? []) as Sector[]);
      setGroups((groupRes.data ?? []) as Group[]);
      setEmployees((empRes.data ?? []) as Employee[]);

      // Tabelas da nova escala (migration 2292). Se ainda não existirem,
      // a tela avisa em vez de quebrar.
      const [journeyRes, configRes] = await Promise.all([
        supabase.from("company_work_journey_settings").select("*")
          .eq("company_id", companyId).maybeSingle(),
        supabase.from("schedule_sector_configs").select("*").eq("company_id", companyId),
      ]);
      if (journeyRes.error || configRes.error) {
        setDbReady(false);
      } else {
        setDbReady(true);
        const j = journeyRes.data as any;
        // Duração do intervalo: coluna nova (2305) ou equivalente do
        // horário fixo antigo; sem nada, padrão da faixa do turno.
        const journeyShiftStart = timeHHMM(j?.default_shift_start) || "08:00";
        const journeyShiftEnd = timeHHMM(j?.default_shift_end) || "17:00";
        const savedDuration = j?.break_duration_minutes != null
          ? Number(j.break_duration_minutes)
          : legacyBreakMinutes(j?.default_break_start, j?.default_break_end)
            ?? defaultBreakMinutes(journeyWorkMinutes(journeyShiftStart, journeyShiftEnd, 60));
        const savedParts = [1, 2, 3].includes(Number(j?.break_parts)) ? Number(j.break_parts) : 1;
        const savedCollective = j?.collective_agreement_enabled === true;
        setSavedJourneyBreak({
          durationMinutes: savedDuration, parts: savedParts,
          collectiveAgreement: savedCollective,
        });
        if (j) {
          setJourney({
            weeklyHours: j.weekly_hours != null ? String(j.weekly_hours) : "40",
            shiftStart: journeyShiftStart,
            shiftEnd: journeyShiftEnd,
            breakDurationMinutes: String(savedDuration),
            breakParts: savedParts,
            collectiveAgreement: savedCollective,
            overtimeToleranceMinutes: j.overtime_tolerance_minutes != null
              ? String(j.overtime_tolerance_minutes) : "5",
            lateToleranceMinutes: j.late_tolerance_minutes != null
              ? String(j.late_tolerance_minutes)
              : (j.overtime_tolerance_minutes != null ? String(j.overtime_tolerance_minutes) : "5"),
            nightPremiumPercent: j.night_premium_percent != null
              ? String(j.night_premium_percent) : "20",
            nightReducedHour: j.night_reduced_hour !== false,
            nightExtensionAfter5: j.night_extension_after_5 !== false,
          });
        }
        // Degradação sem a 2305: confere colunas novas e a tabela/bucket
        // do acordo sem quebrar a tela (padrão dbReady).
        const [probeRes, agreementRes] = await Promise.all([
          supabase.from("company_work_journey_settings")
            .select("break_duration_minutes,break_parts,collective_agreement_enabled")
            .eq("company_id", companyId).maybeSingle(),
          supabase.from("company_collective_agreements").select("*")
            .eq("company_id", companyId).order("uploaded_at", { ascending: false }),
        ]);
        setBreakDbReady(!probeRes.error);
        const { data: transitionRows, error: transitionError } = await supabase
          .from("schedule_sector_transitions").select("*")
          .eq("company_id", companyId)
          .order("created_at", { ascending: false });
        setTransitionsReady(!transitionError);
        const specials = await loadSpecialShifts(companyId);
        setSpecialReady(specials.ready);
        setSpecialShifts(specials.shifts);
        setTransitions(transitionError
          ? []
          : [...latestTransitionByEmployee((transitionRows ?? []) as any[]).values()]);
        if (agreementRes.error) {
          setAgreementsReady(false);
          setAgreements([]);
        } else {
          setAgreementsReady(true);
          setAgreements(((agreementRes.data ?? []) as any[]).map(normalizeAgreement));
        }
        const configs: Record<string, any> = {};
        for (const c of (configRes.data ?? []) as any[]) configs[c.sector_id] = c;
        setSavedConfigs(configs);
        const configIds = Object.values(configs).map((c: any) => c.id);
        if (configIds.length) {
          const { data: limitRows } = await supabase
            .from("schedule_sector_day_limits").select("*").in("config_id", configIds);
          const byConfig: Record<string, any[]> = {};
          for (const row of (limitRows ?? []) as any[]) {
            (byConfig[row.config_id] ??= []).push(row);
          }
          setSavedLimits(byConfig);
        } else {
          setSavedLimits({});
        }
      }
    } catch (e: any) {
      toast({ title: "Erro ao carregar", description: e.message, variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [companyId]);

  // Seleciona o primeiro setor quando a lista chega.
  useEffect(() => {
    if (!selectedSectorId && sectors.length) setSelectedSectorId(sectors[0].id);
    if (!genSectorId && activeSectors.length) setGenSectorId(activeSectors[0].id);
  }, [sectors, activeSectors, selectedSectorId, genSectorId]);

  // Monta o formulário do setor selecionado (salvo ou sugestão inicial).
  useEffect(() => {
    if (!selectedSectorId) { setForm(null); return; }
    const saved = savedConfigs[selectedSectorId];
    const teamSize = teamBySector.get(selectedSectorId)?.length ?? 0;
    if (saved) {
      const limits: Record<number, DayLimitForm> = {};
      for (let d = 0; d < 7; d++) limits[d] = { maxOff: "", minOnDuty: "" };
      for (const row of savedLimits[saved.id] ?? []) {
        limits[row.day_of_week] = {
          maxOff: row.max_off != null ? String(row.max_off) : "",
          minOnDuty: row.min_on_duty != null ? String(row.min_on_duty) : "",
        };
      }
      setForm({
        model: saved.model === "12x36" ? "12x36" : "5x2",
        restDistribution: saved.rest_distribution === "separated" ? "separated" : "consecutive",
        shiftStart: timeHHMM(saved.shift_start) || journey.shiftStart,
        shiftEnd: timeHHMM(saved.shift_end) || journey.shiftEnd,
        // Override do setor; config antiga com horário fixo carrega a
        // duração equivalente. Vazio = herda da jornada.
        breakDurationOverride: saved.break_duration_minutes != null
          ? String(saved.break_duration_minutes)
          : (() => {
              const legacy = legacyBreakMinutes(saved.break_start, saved.break_end);
              return legacy !== null ? String(legacy) : "";
            })(),
        maxSimultaneousBreaks: saved.max_simultaneous_breaks != null
          ? String(saved.max_simultaneous_breaks) : "",
        breakMode: saved.break_mode === "indenizado" ? "indenizado" : "concedido",
        sundayMaxIntervalWeeks: saved.sunday_max_interval_weeks != null
          ? String(saved.sunday_max_interval_weeks) : "3",
        sundayExtraOffAuto: saved.sunday_extra_off_auto !== false,
        weeklyHoursCap: saved.weekly_hours_cap != null ? String(saved.weekly_hours_cap) : "42",
        active: saved.active === true,
        limits,
      });
    } else {
      setForm({
        model: "5x2",
        restDistribution: "consecutive",
        shiftStart: journey.shiftStart,
        shiftEnd: journey.shiftEnd,
        breakDurationOverride: "",
        maxSimultaneousBreaks: "",
        breakMode: "concedido",
        sundayMaxIntervalWeeks: "3",
        sundayExtraOffAuto: true,
        weeklyHoursCap: "42",
        active: true,
        limits: defaultLimits("5x2", teamSize, 3),
      });
    }
    // journey só entra como sugestão inicial; não remontar o form a cada tecla.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSectorId, savedConfigs, savedLimits]);

  const selectedSector = sectors.find((s) => s.id === selectedSectorId) ?? null;
  const selectedTeam = selectedSectorId ? teamBySector.get(selectedSectorId) ?? [] : [];

  const journeyDuration = intOrNull(journey.breakDurationMinutes);
  const engineConfig = useMemo(() => (form ? buildEngineConfig(form, {
    durationMinutes: journeyDuration ?? savedJourneyBreak.durationMinutes,
    parts: journey.breakParts,
    collectiveAgreement: journey.collectiveAgreement,
  }) : null), [form, journeyDuration, journey.breakParts, journey.collectiveAgreement, savedJourneyBreak]);

  const viability = useMemo(() => {
    if (!form || !engineConfig) return null;
    let raw: unknown = null;
    try { raw = scheduleViability(engineConfig, selectedTeam.length); } catch { raw = null; }
    return normalizeViability(raw, form, selectedTeam.length);
  }, [form, engineConfig, selectedTeam.length]);

  const weeklyHours = useMemo(() => {
    if (!form || !engineConfig) return null;
    try {
      const h = weeklyWorkHours(engineConfig);
      if (typeof h === "number" && Number.isFinite(h)) return h;
    } catch { /* conta de reserva abaixo */ }
    try {
      const minutes = shiftWorkMinutes(engineConfig.shift);
      const daysPerWeek = form.model === "12x36" ? 3.5 : 5;
      return (minutes / 60) * daysPerWeek;
    } catch { return null; }
  }, [form, engineConfig]);

  const hoursCap = form ? numOrNull(form.weeklyHoursCap) ?? 42 : 42;
  const overCap = weeklyHours !== null && weeklyHours > hoursCap + 0.001;

  // Validações da jornada (faixas do banco, migration 2292)
  const journeyWeeklyError = weeklyHoursError(journey.weeklyHours);
  const journeyToleranceError = toleranceError(journey.overtimeToleranceMinutes);
  const journeyToleranceValue = numOrNull(journey.overtimeToleranceMinutes);
  const journeyLateToleranceError = toleranceError(journey.lateToleranceMinutes);
  const journeyLateToleranceValue = numOrNull(journey.lateToleranceMinutes);
  // Intervalo (CLT art. 71 via breakRules): duração x trabalho efetivo
  // do turno padrão; acordo coletivo exige PDF anexado para salvar.
  const activeAgreement = agreements.find((a) => a.isCurrent && !a.removedAt) ?? null;
  const removedAgreements = agreements.filter((a) => a.removedAt || !a.isCurrent);
  const journeyWork = journeyWorkMinutes(journey.shiftStart, journey.shiftEnd, journeyDuration);
  const journeyBreakError = journeyDuration === null
    ? "Informe a duração do intervalo em minutos (0 se a jornada não tiver pausa obrigatória)."
    : breakDurationError(journeyWork, journeyDuration, journey.collectiveAgreement)
      ?? (journey.breakParts > 1 && !journey.collectiveAgreement
        ? "Dividir o intervalo em partes exige previsão em acordo ou convenção coletiva. Ligue o acordo (com o PDF anexado) ou deixe em 1 parte."
        : null)
      ?? (journey.collectiveAgreement && !activeAgreement && !pendingAgreementFile
        ? "Acordo coletivo ligado exige o PDF anexado. Anexe o documento abaixo para poder salvar."
        : null);
  const journeyNightError = nightPercentError(numOrNull(journey.nightPremiumPercent));
  const journeyError = journeyWeeklyError ?? journeyBreakError
    ?? journeyToleranceError ?? journeyLateToleranceError ?? journeyNightError
    ?? (!journey.shiftStart || !journey.shiftEnd ? "Informe o turno padrão (início e fim)." : null);

  // Validações da configuração do setor (irmãos do mesmo formulário)
  const sectorSundayError = form ? sundayWeeksError(form.sundayMaxIntervalWeeks) : null;
  const sectorCapError = form ? weeklyHoursError(form.weeklyHoursCap, "O teto de horas semanais") : null;
  const sectorLimitsError = form
    ? [0, 1, 2, 3, 4, 5, 6].map((dow) =>
        limitError(form.limits[dow]?.maxOff ?? "", `Máx. de folgas de ${WEEKDAY_LABEL[dow]}`)
        ?? limitError(form.limits[dow]?.minOnDuty ?? "", `Mín. trabalhando de ${WEEKDAY_LABEL[dow]}`),
      ).find(Boolean) ?? null
    : null;
  const sectorDerivedError = weeklyHours !== null && weeklyHours > WEEKLY_HOURS_MAX
    ? `A conta do turno dá ${fmtHours(weeklyHours)} por semana, acima do máximo de ${WEEKLY_HOURS_MAX}h que o sistema aceita. Ajuste o turno para salvar.`
    : null;
  // Intervalo do setor: override opcional validado na faixa do turno do
  // setor (indenizado no 12x36 não concede, então não valida duração);
  // máximo simultâneo vazio = sem limite rígido.
  const sectorBreakOverride = form ? intOrNull(form.breakDurationOverride) : null;
  const sectorEffectiveBreak = sectorBreakOverride
    ?? journeyDuration ?? savedJourneyBreak.durationMinutes;
  const sectorMaxSimultaneous = form ? intOrNull(form.maxSimultaneousBreaks) : null;
  const sectorBreakError = !form ? null
    : form.breakDurationOverride.trim() && sectorBreakOverride === null
      ? "A duração do intervalo do setor precisa ser um número inteiro de minutos, ou ficar vazia para herdar da jornada."
      : form.maxSimultaneousBreaks.trim()
          && (sectorMaxSimultaneous === null || sectorMaxSimultaneous < 1)
        ? "O máximo em intervalo ao mesmo tempo precisa ser um número inteiro a partir de 1, ou ficar vazio (sem limite rígido)."
        : form.model === "12x36" && form.breakMode === "indenizado"
          ? null
          : breakDurationError(
              journeyWorkMinutes(form.shiftStart, form.shiftEnd, sectorEffectiveBreak),
              sectorEffectiveBreak,
              journey.collectiveAgreement,
            );
  const sectorError = sectorSundayError ?? sectorCapError ?? sectorLimitsError
    ?? sectorBreakError ?? sectorDerivedError
    ?? (form && (!form.shiftStart || !form.shiftEnd) ? "Informe o início e o fim do turno do setor." : null);

  // --- Acordo/convenção coletiva (PDF) ---------------------------------------
  const onAgreementFileChosen = (file: File | null) => {
    if (!file) return;
    const error = collectiveFileError(file);
    if (error) {
      toast({ title: "Documento não aceito", description: error, variant: "destructive" });
      return;
    }
    setPendingAgreementFile(file);
  };

  /** Sobe o PDF, registra como vigente e aposenta o anterior.
   *  Ordem exigida pela 2305 (índice de um vigente + trigger): com o
   *  acordo ligado, desliga no banco, aposenta o antigo (histórico),
   *  insere o novo como vigente; o salvar da jornada religa em seguida. */
  const uploadAgreement = async (file: File): Promise<CollectiveAgreement> => {
    const { data: { user } } = await supabase.auth.getUser();
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
    const filePath = `${companyId}/${Date.now()}-${safeName}`;
    const { error: uploadError } = await supabase.storage
      .from(COLLECTIVE_BUCKET)
      .upload(filePath, file, { upsert: false, contentType: "application/pdf" });
    if (uploadError) throw uploadError;
    try {
      if (activeAgreement) {
        if (savedJourneyBreak.collectiveAgreement) {
          const { error } = await supabase.from("company_work_journey_settings")
            .update({ collective_agreement_enabled: false })
            .eq("company_id", companyId);
          if (error) throw error;
          setSavedJourneyBreak((prev) => ({ ...prev, collectiveAgreement: false }));
        }
        const { error } = await supabase.from("company_collective_agreements")
          .update({
            is_current: false,
            removed_at: new Date().toISOString(),
            removed_by: user?.id ?? null,
          })
          .eq("id", activeAgreement.id);
        if (error) throw error;
      }
      const { data: inserted, error: insertError } = await supabase
        .from("company_collective_agreements")
        .insert({
          company_id: companyId,
          file_name: file.name,
          storage_path: filePath,
          uploaded_by: user?.id ?? null,
          is_current: true,
        })
        .select("*").single();
      if (insertError) throw insertError;
      const agreement = normalizeAgreement(inserted);
      setAgreements((prev) => [
        agreement,
        ...prev.map((a) => (a.id === activeAgreement?.id
          ? { ...a, isCurrent: false, removedAt: new Date().toISOString() } : a)),
      ]);
      setAgreementsReady(true);
      return agreement;
    } catch (e) {
      await supabase.storage.from(COLLECTIVE_BUCKET).remove([filePath]).catch(() => null);
      throw e;
    }
  };

  const viewAgreement = async (agreement: CollectiveAgreement) => {
    if (agreementBusy || !agreement.filePath) return;
    setAgreementBusy(`view-${agreement.id}`);
    try {
      const { data, error } = await supabase.storage
        .from(COLLECTIVE_BUCKET).createSignedUrl(agreement.filePath, 300);
      if (error) throw error;
      window.open(data.signedUrl, "_blank", "noopener,noreferrer");
    } catch (e: any) {
      toast({ title: "Não foi possível abrir o documento", description: friendlySaveError(e, "abrir acordo"), variant: "destructive" });
    } finally { setAgreementBusy(null); }
  };

  const removeAgreement = async (agreement: CollectiveAgreement) => {
    if (agreementBusy) return;
    if (!window.confirm(
      `Remover "${agreement.fileName}"? Ele sai de vigência e fica no histórico. ` +
      "Sem documento vigente, o acordo coletivo é desligado e a duração volta ao padrão da lei.",
    )) return;
    setAgreementBusy(`remove-${agreement.id}`);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (agreement.isCurrent && !agreement.removedAt && breakDbReady) {
        // Trigger da 2305: documento vigente só sai com o acordo
        // desligado antes (ou com outro documento já vigente).
        const { error: disableError } = await supabase
          .from("company_work_journey_settings")
          .update({ collective_agreement_enabled: false })
          .eq("company_id", companyId);
        if (disableError) throw disableError;
        setSavedJourneyBreak((prev) => ({ ...prev, collectiveAgreement: false }));
      }
      const { error } = await supabase.from("company_collective_agreements")
        .update({
          is_current: false,
          removed_at: new Date().toISOString(),
          removed_by: user?.id ?? null,
        }).eq("id", agreement.id);
      if (error) throw error;
      setAgreements((prev) => prev.map((a) => (a.id === agreement.id
        ? { ...a, isCurrent: false, removedAt: new Date().toISOString() } : a)));
      if (agreement.isCurrent && !agreement.removedAt) {
        // Sem documento, acordo não pode continuar ligado: desliga no
        // form (duração/partes voltam ao padrão) e no banco, se der.
        const work = journeyWorkMinutes(journey.shiftStart, journey.shiftEnd, journeyDuration);
        setJourney((prev) => ({
          ...prev,
          collectiveAgreement: false,
          breakParts: 1,
          breakDurationMinutes: journeyDuration !== null
            && breakDurationError(work, journeyDuration, false)
            ? String(defaultBreakMinutes(work)) : prev.breakDurationMinutes,
        }));
      }
      toast({
        title: "Documento removido",
        description: "Ele ficou no histórico abaixo. Salve a jornada para confirmar a duração do intervalo sem acordo.",
      });
    } catch (e: any) {
      toast({ title: "Erro ao remover o documento", description: friendlySaveError(e, "remover acordo"), variant: "destructive" });
    } finally { setAgreementBusy(null); }
  };

  const toggleCollective = (enabled: boolean) => {
    if (enabled) {
      setJourney({ ...journey, collectiveAgreement: true });
      return;
    }
    // Desligado: opções de acordo somem — partes voltam a 1 e duração
    // reduzida volta ao padrão da faixa (60 min acima de 6h).
    const work = journeyWorkMinutes(journey.shiftStart, journey.shiftEnd, journeyDuration);
    setJourney({
      ...journey,
      collectiveAgreement: false,
      breakParts: 1,
      breakDurationMinutes: journeyDuration !== null
        && breakDurationError(work, journeyDuration, false)
        ? String(defaultBreakMinutes(work)) : journey.breakDurationMinutes,
    });
    setPendingAgreementFile(null);
  };

  // --- Salvar jornada da empresa -------------------------------------------
  const saveJourney = async () => {
    if (savingJourney) return;
    const weekly = numOrNull(journey.weeklyHours);
    if (journeyError || weekly === null || journeyDuration === null) {
      toast({ title: "Confira a jornada", description: journeyError ?? "Informe as horas semanais, o turno padrão e a duração do intervalo.", variant: "destructive" });
      return;
    }
    setSavingJourney(true);
    try {
      // PDF pendente sobe antes de salvar ligado (substituindo o atual).
      let agreementUploadDeferred = false;
      if (journey.collectiveAgreement && pendingAgreementFile) {
        try {
          await uploadAgreement(pendingAgreementFile);
          setPendingAgreementFile(null);
        } catch (e: any) {
          if (!isMissingDbObject(e)) throw e;
          // Sem tabela/bucket da 2305: não trava o resto da jornada.
          agreementUploadDeferred = true;
          setAgreementsReady(false);
          setBreakDbReady(false);
        }
      }
      const basePayload = {
        company_id: companyId,
        weekly_hours: weekly,
        default_shift_start: journey.shiftStart,
        default_shift_end: journey.shiftEnd,
        overtime_tolerance_minutes: intOrNull(journey.overtimeToleranceMinutes) ?? 0,
        late_tolerance_minutes: intOrNull(journey.lateToleranceMinutes) ?? 0,
      };
      let savedWithoutBreakColumns = false;
      const { error } = await supabase.from("company_work_journey_settings").upsert({
        ...basePayload,
        // Horário fixo legado sai de cena: vale a duração escalonada.
        default_break_start: null,
        default_break_end: null,
        break_duration_minutes: journeyDuration,
        break_parts: journey.breakParts,
        collective_agreement_enabled: journey.collectiveAgreement && !agreementUploadDeferred,
        night_premium_percent: numOrNull(journey.nightPremiumPercent) ?? 20,
        night_reduced_hour: journey.nightReducedHour,
        night_extension_after_5: journey.nightExtensionAfter5,
      }, { onConflict: "company_id" });
      if (error) {
        if (!isMissingDbObject(error)) throw error;
        // Sem a 2305: salva o resto e avisa que duração/acordo esperam
        // a atualização do banco (janela representativa no legado).
        savedWithoutBreakColumns = true;
        setBreakDbReady(false);
        const window_ = representativeBreakWindow(
          journey.shiftStart, journey.shiftEnd, journeyDuration,
        );
        const { error: legacyError } = await supabase
          .from("company_work_journey_settings").upsert({
            ...basePayload,
            default_break_start: window_?.start ?? null,
            default_break_end: window_?.end ?? null,
          }, { onConflict: "company_id" });
        if (legacyError) throw legacyError;
      } else {
        setBreakDbReady(true);
        setSavedJourneyBreak({
          durationMinutes: journeyDuration,
          parts: journey.breakParts,
          collectiveAgreement: journey.collectiveAgreement,
        });
      }
      // Jornada mudou: quem depende dela ganha S-2206 na fila do
      // eSocial (só entra se código/horas realmente mudaram).
      const queued = await queueJourneyEvents({
        companyId, userId: null,
        changeDate: new Date().toISOString().slice(0, 10),
        description: "Alteração da jornada da empresa",
      }).catch(() => null);
      toast({
        title: savedWithoutBreakColumns || agreementUploadDeferred ? "Jornada salva em parte" : "Jornada salva",
        description: savedWithoutBreakColumns || agreementUploadDeferred
          ? "Horas semanais, turno e tolerâncias salvos, mas a duração do intervalo e o acordo coletivo (com o PDF) ainda não: falta aplicar a atualização do banco (migration 2305). Depois de aplicada, salve a jornada de novo."
          : `Horas semanais, turno padrão, intervalo de ${splitLabel(journeyDuration, journey.breakParts)}` +
            `${journey.collectiveAgreement ? " com acordo coletivo" : ""} e tolerâncias atualizados.` +
            (queued?.queued ? ` ${queued.queued} S-2206 gerado(s) na fila do eSocial.` : ""),
        variant: savedWithoutBreakColumns || agreementUploadDeferred ? "destructive" : undefined,
      });
    } catch (e: any) {
      toast({ title: "Erro ao salvar a jornada", description: friendlySaveError(e, "salvar jornada"), variant: "destructive" });
    } finally { setSavingJourney(false); }
  };

  // --- Salvar configuração do setor -----------------------------------------
  const saveSectorConfig = async () => {
    if (!form || !selectedSector || savingConfig) return;
    if (sectorError) {
      toast({ title: "Confira a configuração do setor", description: sectorError, variant: "destructive" });
      return;
    }
    setSavingConfig(true);
    try {
      const basePayload = {
        company_id: companyId,
        sector_id: selectedSector.id,
        model: form.model,
        rest_distribution: form.restDistribution,
        phase_rotation_weeks: null,
        shift_start: form.shiftStart,
        shift_end: form.shiftEnd,
        break_mode: form.model === "12x36" ? form.breakMode : "concedido",
        sunday_max_interval_weeks: Math.max(1, intOrNull(form.sundayMaxIntervalWeeks) ?? 3),
        sunday_extra_off_auto: form.sundayExtraOffAuto,
        weekly_rest_days_target: 2,
        weekly_hours_cap: hoursCap,
        weekly_hours: weeklyHours !== null ? Math.round(weeklyHours * 100) / 100 : 40,
        active: form.active,
      };
      let savedWithoutBreakColumns = false;
      let { data, error } = await supabase.from("schedule_sector_configs").upsert({
        ...basePayload,
        // Horário fixo legado sai de cena: vale a duração escalonada.
        break_start: null,
        break_end: null,
        break_duration_minutes: sectorBreakOverride,
        max_simultaneous_breaks: sectorMaxSimultaneous,
      }, { onConflict: "company_id,sector_id" }).select("*").single();
      if (error && isMissingDbObject(error)) {
        // Sem a 2305: salva o setor e avisa que duração/limite esperam
        // a atualização do banco (janela representativa no legado).
        savedWithoutBreakColumns = true;
        setBreakDbReady(false);
        const window_ = representativeBreakWindow(
          form.shiftStart, form.shiftEnd, sectorEffectiveBreak,
        );
        ({ data, error } = await supabase.from("schedule_sector_configs").upsert({
          ...basePayload,
          break_start: window_?.start ?? null,
          break_end: window_?.end ?? null,
        }, { onConflict: "company_id,sector_id" }).select("*").single());
      }
      if (error) throw error;

      const limitRows = [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
        config_id: data.id,
        day_of_week: dayOfWeek,
        max_off: intOrNull(form.limits[dayOfWeek]?.maxOff ?? ""),
        min_on_duty: intOrNull(form.limits[dayOfWeek]?.minOnDuty ?? ""),
      }));
      const { error: limitError } = await supabase
        .from("schedule_sector_day_limits")
        .upsert(limitRows, { onConflict: "config_id,day_of_week" });
      if (limitError) throw limitError;

      const queued = await queueJourneyEvents({
        companyId, userId: null,
        changeDate: new Date().toISOString().slice(0, 10),
        description: `Alteração da escala do setor ${selectedSector.name}`,
        sectorId: selectedSector.id,
      }).catch(() => null);
      toast({
        title: savedWithoutBreakColumns ? "Setor salvo em parte" : "Setor salvo",
        description: savedWithoutBreakColumns
          ? `${selectedSector.name} salvo, mas a duração do intervalo do setor e o máximo simultâneo ainda não: falta aplicar a atualização do banco (migration 2305). Depois de aplicada, salve o setor de novo.`
          : `${selectedSector.name}: ${form.model}${form.active ? " ativo" : " inativo"}, intervalo de ${splitLabel(sectorEffectiveBreak, journey.breakParts)} escalonado` +
            `${sectorMaxSimultaneous ? ` (máx. ${sectorMaxSimultaneous} ao mesmo tempo)` : ""}. Limites por dia da semana gravados.` +
            (queued?.queued ? ` ${queued.queued} S-2206 gerado(s) na fila do eSocial.` : ""),
        variant: savedWithoutBreakColumns ? "destructive" : undefined,
      });
      await load();
      if (form.active) setGenSectorId(selectedSector.id);
    } catch (e: any) {
      toast({ title: "Erro ao salvar o setor", description: friendlySaveError(e, "salvar setor"), variant: "destructive" });
    } finally { setSavingConfig(false); }
  };

  // --- Trava de sobreposição --------------------------------------------------
  // Recusa período que se sobreponha a escala APROVADA do mesmo setor ou a
  // escala legada aprovada (sem setor) contendo funcionários do setor —
  // duas fontes de horário no mesmo período quebram ponto e reservas.
  const findConflict = async (
    sectorId: string, teamIds: string[], start: string, end: string,
  ): Promise<string> => {
    const { data, error } = await supabase.from("schedules")
      .select("id,name,period_start,period_end,status,sector_id")
      .eq("tenant_id", companyId)
      .in("status", ["approved", "partially_approved"])
      .lte("period_start", end).gte("period_end", start);
    if (error) throw error;
    for (const s of (data ?? []) as any[]) {
      if (s.sector_id === sectorId) {
        return `Já existe escala aprovada deste setor no período: "${s.name}" (${fmtDate(s.period_start)} a ${fmtDate(s.period_end)}). Revogue ou espere o período virar — nada foi gerado por cima dela.`;
      }
    }
    // Índice único (setor + período exato): rascunho igual já existente
    // precisa ser excluído/editado na lista antes de gerar outro.
    const { data: samePeriod, error: sameError } = await supabase.from("schedules")
      .select("id,name,status")
      .eq("tenant_id", companyId).eq("sector_id", sectorId)
      .eq("period_start", start).eq("period_end", end).limit(1);
    if (sameError) throw sameError;
    if (samePeriod?.length) {
      return `Já existe uma escala deste setor para ${fmtDate(start)} a ${fmtDate(end)}: "${samePeriod[0].name}". Exclua ou edite ela na lista abaixo antes de gerar outra para o mesmo período.`;
    }
    const legacy = ((data ?? []) as any[]).filter((s) => !s.sector_id);
    if (legacy.length && teamIds.length) {
      const { data: legacyEntries, error: entriesError } = await supabase
        .from("schedule_entries").select("schedule_id,employee_id")
        .in("schedule_id", legacy.map((s) => s.id))
        .in("employee_id", teamIds).limit(1);
      if (entriesError) throw entriesError;
      if (legacyEntries?.length) {
        const s = legacy.find((l) => l.id === legacyEntries[0].schedule_id);
        return `A escala antiga aprovada "${s?.name}" (${fmtDate(s?.period_start)} a ${fmtDate(s?.period_end)}) contém funcionários deste setor no período. Revogue ou espere o período virar — nada foi gerado por cima dela.`;
      }
    }
    return "";
  };

  // --- Gerar prévia (não grava nada) ------------------------------------------
  // Horário especial permanente: salvar/remover por funcionário do setor.
  const saveSpecialShift = async (employee: Employee) => {
    if (!form || !selectedSectorId || specialBusy) return;
    const draft = specialDrafts[employee.id];
    const current = specialFor(specialShifts, employee.id, selectedSectorId);
    const start = draft?.start ?? current?.start ?? "";
    const end = draft?.end ?? current?.end ?? "";
    const breakMinutes = sectorEffectiveBreak;
    const savedCfg = savedConfigs[selectedSectorId];
    const check = checkSpecialShift({
      sectorStart: timeHHMM(savedCfg?.shift_start) || form.shiftStart,
      sectorEnd: timeHHMM(savedCfg?.shift_end) || form.shiftEnd,
      start, end, breakMinutes,
    });
    if (check.error) {
      toast({ title: "Confira o horário especial", description: check.error, variant: "destructive" });
      return;
    }
    if (check.warning && !specialConfirm[employee.id]) {
      setSpecialConfirm((prev) => ({ ...prev, [employee.id]: true }));
      toast({ title: "Carga diferente da do setor", description: `${check.warning} Toque em Salvar de novo para confirmar.` });
      return;
    }
    setSpecialBusy(employee.id);
    try {
      const { error } = await supabase.from("employee_special_shifts").upsert({
        company_id: companyId, employee_id: employee.id,
        sector_id: selectedSectorId, shift_start: start, shift_end: end,
      }, { onConflict: "company_id,employee_id,sector_id" });
      if (error) throw error;
      setSpecialShifts((prev) => [
        ...prev.filter((x) => !(x.employeeId === employee.id && x.sectorId === selectedSectorId)),
        { employeeId: employee.id, sectorId: selectedSectorId, start, end },
      ]);
      setSpecialConfirm((prev) => ({ ...prev, [employee.id]: false }));
      toast({
        title: "Horário especial salvo",
        description: `${employee.name}: ${start}–${end} todo dia de trabalho neste setor. Vale das próximas gerações; escala já aprovada não muda.`,
      });
    } catch (e: any) {
      toast({ title: "Não foi possível salvar", description: "Confira a conexão e tente de novo. Se persistir, a migration 2309 pode não estar aplicada.", variant: "destructive" });
    } finally { setSpecialBusy(null); }
  };

  const removeSpecialShift = async (employee: Employee) => {
    if (!selectedSectorId || specialBusy) return;
    setSpecialBusy(employee.id);
    try {
      const { error } = await supabase.from("employee_special_shifts").delete()
        .eq("company_id", companyId).eq("employee_id", employee.id)
        .eq("sector_id", selectedSectorId);
      if (error) throw error;
      setSpecialShifts((prev) => prev.filter(
        (x) => !(x.employeeId === employee.id && x.sectorId === selectedSectorId)));
      setSpecialDrafts((prev) => { const next = { ...prev }; delete next[employee.id]; return next; });
      toast({
        title: "Horário especial removido",
        description: `${employee.name} volta ao horário do setor (${form?.shiftStart}–${form?.shiftEnd}) nas próximas gerações. Escala já aprovada não muda.`,
      });
    } catch {
      toast({ title: "Não foi possível remover", description: "Confira a conexão e tente de novo.", variant: "destructive" });
    } finally { setSpecialBusy(null); }
  };

  const generatePreview = async () => {
    if (generating) return;
    setConflict("");
    const sector = sectors.find((s) => s.id === genSectorId) ?? null;
    const saved = genSectorId ? savedConfigs[genSectorId] : null;
    if (!sector || !saved?.active) {
      toast({ title: "Setor sem escala ativa", description: "Configure o setor acima, deixe como ativo e salve antes de gerar.", variant: "destructive" });
      return;
    }
    if (!periodStart || !periodEnd || periodEnd < periodStart) {
      toast({ title: "Confira o período", description: "A data final precisa ser igual ou depois da inicial.", variant: "destructive" });
      return;
    }
    if (datesBetween(periodStart, periodEnd).length > 92) {
      toast({ title: "Período muito longo", description: "Gere no máximo 92 dias por vez (um trimestre).", variant: "destructive" });
      return;
    }
    const team = teamBySector.get(sector.id) ?? [];
    if (!team.length) {
      toast({ title: "Setor sem equipe", description: "Nenhum funcionário fixo ativo neste setor. Aloque a equipe na Estrutura Organizacional.", variant: "destructive" });
      return;
    }
    // A prévia usa a configuração salva do setor (a mesma que vai no snapshot).
    const sectorForm: SectorForm = {
      model: saved.model === "12x36" ? "12x36" : "5x2",
      restDistribution: saved.rest_distribution === "separated" ? "separated" : "consecutive",
      shiftStart: timeHHMM(saved.shift_start),
      shiftEnd: timeHHMM(saved.shift_end),
      breakDurationOverride: saved.break_duration_minutes != null
        ? String(saved.break_duration_minutes)
        : (() => {
            const legacy = legacyBreakMinutes(saved.break_start, saved.break_end);
            return legacy !== null ? String(legacy) : "";
          })(),
      maxSimultaneousBreaks: saved.max_simultaneous_breaks != null
        ? String(saved.max_simultaneous_breaks) : "",
      breakMode: saved.break_mode === "indenizado" ? "indenizado" : "concedido",
      sundayMaxIntervalWeeks: saved.sunday_max_interval_weeks != null ? String(saved.sunday_max_interval_weeks) : "3",
      sundayExtraOffAuto: saved.sunday_extra_off_auto !== false,
      weeklyHoursCap: saved.weekly_hours_cap != null ? String(saved.weekly_hours_cap) : "42",
      active: true,
      limits: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => {
        const row = (savedLimits[saved.id] ?? []).find((r: any) => r.day_of_week === d);
        return [d, {
          maxOff: row?.max_off != null ? String(row.max_off) : "",
          minOnDuty: row?.min_on_duty != null ? String(row.min_on_duty) : "",
        }];
      })),
    };
    const config = buildEngineConfig(sectorForm, savedJourneyBreak);
    const teamIds = team.map((e) => e.id);

    setGenerating(true);
    try {
      const conflictText = await findConflict(sector.id, teamIds, periodStart, periodEnd);
      if (conflictText) {
        setConflict(conflictText);
        setPreview(null);
        toast({ title: "Sobreposição com escala aprovada", description: conflictText, variant: "destructive" });
        return;
      }

      // Atribuições vigentes (âncora/fase e exceções), ausências/férias do
      // período, última escala do setor e último domingo de folga de cada um.
      const [assignRes, absenceRes, prevRes, tailRes] = await Promise.all([
        supabase.from("schedule_employee_assignments").select("*")
          .eq("company_id", companyId).in("employee_id", teamIds)
          .lte("valid_from", periodEnd)
          .or(`valid_to.is.null,valid_to.gte.${periodStart}`)
          .order("valid_from", { ascending: false }),
        supabase.from("employee_absences")
          .select("employee_id,absence_type,start_date,end_date")
          .eq("company_id", companyId).in("employee_id", teamIds)
          .lte("start_date", periodEnd).gte("end_date", periodStart),
        supabase.from("schedules")
          .select("id,name,period_start,period_end,status")
          .eq("tenant_id", companyId).eq("sector_id", sector.id)
          .lt("period_end", periodStart)
          .order("period_end", { ascending: false }).limit(1),
        supabase.from("schedule_entries")
          .select("employee_id,entry_date,entry_type")
          .in("employee_id", teamIds)
          .in("entry_type", ["F", "DO"])
          .gte("entry_date", addDaysISO(periodStart, -84))
          .lt("entry_date", periodStart)
          .order("entry_date", { ascending: false }),
      ]);
      if (assignRes.error) throw assignRes.error;
      if (absenceRes.error) throw absenceRes.error;

      const assignmentByEmployee = new Map<string, any>();
      for (const row of (assignRes.data ?? []) as any[]) {
        if (!assignmentByEmployee.has(row.employee_id)) assignmentByEmployee.set(row.employee_id, row);
      }
      const absencesByEmployee = new Map<string, Array<{ start: string; end: string; type: "A" | "FE" }>>();
      for (const row of (absenceRes.data ?? []) as any[]) {
        const list = absencesByEmployee.get(row.employee_id) ?? [];
        list.push({
          start: String(row.start_date).slice(0, 10),
          end: String(row.end_date).slice(0, 10),
          type: row.absence_type === "vacation" ? "FE" : "A",
        });
        absencesByEmployee.set(row.employee_id, list);
      }
      const lastSundayOff = new Map<string, string>();
      for (const row of (tailRes.data ?? []) as any[]) {
        const date = String(row.entry_date).slice(0, 10);
        if (weekdayOf(date) === 0 && !lastSundayOff.has(row.employee_id)) {
          lastSundayOff.set(row.employee_id, date);
        }
      }

      const employeesInput = team.map((e) => {
        const a = assignmentByEmployee.get(e.id);
        const special = specialFor(specialShifts, e.id, sector.id);
        return {
          id: e.id,
          name: e.name,
          anchorDate: a?.anchor_date ? String(a.anchor_date).slice(0, 10) : null,
          modelOverride: a?.model && a.model !== sectorForm.model ? a.model : null,
          restDistributionOverride: a?.rest_distribution && a.rest_distribution !== sectorForm.restDistribution
            ? a.rest_distribution : null,
          shiftOverride: special
            ? specialShiftConfig(config.shift, special)
            : a?.shift_start && a.sector_id === sector.id ? {
            start: timeHHMM(a.shift_start),
            end: timeHHMM(a.shift_end),
            breakStart: null,
            breakEnd: null,
            breakMode: a.break_mode === "indenizado" ? "indenizado" : "concedido",
            // Exceção individual antiga (horário fixo) vira duração
            // equivalente, escalonada como a dos demais.
            breakDurationMinutes: legacyBreakMinutes(a.break_start, a.break_end)
              ?? savedJourneyBreak.durationMinutes,
            breakParts: savedJourneyBreak.parts,
            maxSimultaneousBreaks: intOrNull(sectorForm.maxSimultaneousBreaks),
          } : null,
          admissionDate: e.admission_date ? String(e.admission_date).slice(0, 10) : null,
          terminationDate: e.termination_effective_date
            ? String(e.termination_effective_date).slice(0, 10) : null,
          absences: absencesByEmployee.get(e.id) ?? [],
          lastSundayOffDate: lastSundayOff.get(e.id) ?? null,
        };
      });

      const generated = generateSectorSchedule({
        config,
        employees: employeesInput as any,
        periodStart,
        periodEnd,
        mode: genMode,
        lockedEntries: [],
      } as any);
      // Troca de setor: quem ainda termina o ciclo antigo não entra neste
      // setor antes da vigência (e ninguém fica em dois setores no mesmo
      // dia). A fonte é o vínculo atual + a transição registrada.
      const teamTransitions = transitions.filter((t) => teamIds.includes(t.employeeId));
      const result = {
        ...generated,
        entries: filterEntriesByTransitions(
          (generated.entries as any[]).map((e) => ({ ...e, date: String(e.date).slice(0, 10) })),
          teamTransitions,
          sector.id,
        ),
      };
      // Trava de duplicidade: dia já escalado em outra escala (setor
      // antigo/legada) para a mesma pessoa recusa a prévia em português.
      const { data: existingEntries } = await supabase
        .from("schedule_entries").select("employee_id,entry_date,schedule_id")
        .in("employee_id", teamIds)
        .gte("entry_date", periodStart).lte("entry_date", periodEnd);
      if (existingEntries?.length) {
        const { data: existingSchedules } = await supabase
          .from("schedules").select("id,name,sector_id,status")
          .in("id", [...new Set((existingEntries as any[]).map((r) => r.schedule_id))])
          .in("status", ["approved", "partially_approved", "draft", "pending_approval"]);
        const otherSchedules = new Map(
          ((existingSchedules ?? []) as any[])
            .filter((sch) => sch.sector_id !== sector.id)
            .map((sch) => [sch.id, sch]),
        );
        const generatedDays = new Set(
          result.entries.map((e: any) => `${e.employeeId}|${e.date}`),
        );
        const clash = (existingEntries as any[]).find((r) =>
          otherSchedules.has(r.schedule_id)
          && generatedDays.has(`${r.employee_id}|${String(r.entry_date).slice(0, 10)}`));
        if (clash) {
          const who = team.find((e) => e.id === clash.employee_id)?.name ?? "Um funcionário";
          const other = otherSchedules.get(clash.schedule_id);
          const msg = `${who} já tem dia escalado em "${other?.name}" neste período (${fmtDate(String(clash.entry_date).slice(0, 10))}). Ele termina o ciclo da escala atual antes de entrar neste setor — gere a partir do dia seguinte ao fim daquele período, ou mova com "mudar já a partir de hoje" na Estrutura Organizacional. Nada foi gerado por cima.`;
          setConflict(msg);
          setPreview(null);
          toast({ title: "Funcionário em duas escalas no mesmo dia", description: msg, variant: "destructive" });
          return;
        }
      }

      // Comparação com a escala anterior do setor, quando houver.
      const prev = ((prevRes.data ?? []) as any[])[0] ?? null;
      let comparison: Preview["comparison"] = null;
      let leftNames: string[] = [];
      if (prev) {
        const { data: prevEntries } = await supabase.from("schedule_entries")
          .select("employee_id,entry_date,entry_type").eq("schedule_id", prev.id);
        const countOff = (rows: Array<{ employee_id?: string; employeeId?: string; entry_date?: string; date?: string; entry_type?: string; entryType?: string }>, id: string) => {
          let off = 0; let sundays = 0;
          for (const r of rows) {
            const rid = r.employee_id ?? r.employeeId;
            const type = r.entry_type ?? r.entryType;
            const date = String(r.entry_date ?? r.date ?? "").slice(0, 10);
            if (rid !== id) continue;
            if (type === "F" || type === "DO") { off++; if (weekdayOf(date) === 0) sundays++; }
          }
          return { off, sundays };
        };
        const prevIds = new Set(((prevEntries ?? []) as any[]).map((r) => r.employee_id));
        comparison = team.map((e) => {
          const before = countOff((prevEntries ?? []) as any[], e.id);
          const after = countOff(result.entries as any[], e.id);
          return {
            employeeId: e.id, name: e.name,
            prevOff: prevIds.has(e.id) ? before.off : null, newOff: after.off,
            prevSundays: prevIds.has(e.id) ? before.sundays : null, newSundays: after.sundays,
            entered: !prevIds.has(e.id),
          };
        });
        const teamIdSet = new Set(teamIds);
        const leftIds = [...prevIds].filter((id) => !teamIdSet.has(id));
        if (leftIds.length) {
          const { data: leftRows } = await supabase.from("employees")
            .select("id,name").in("id", leftIds);
          leftNames = ((leftRows ?? []) as any[]).map((r) => r.name);
        }
      }

      // Interjornada 11h: última saída aprovada antes da primeira
      // entrada do ciclo novo x primeira entrada gerada, por pessoa.
      const interjornada: Preview["interjornada"] = [];
      {
        const { data: prevRows } = await supabase
          .from("schedule_entries")
          .select("id,schedule_id,employee_id,entry_date,start_time,end_time,end_day_offset,notes")
          .in("employee_id", teamIds)
          .eq("entry_type", "T")
          .gte("entry_date", addDaysISO(periodStart, -3))
          .lte("entry_date", periodEnd);
        const prevIds = [...new Set(((prevRows ?? []) as any[]).map((r) => r.schedule_id))];
        const { data: prevSchedules } = prevIds.length
          ? await supabase.from("schedules").select("id,name,status,sector_id")
            .in("id", prevIds).in("status", ["approved", "partially_approved"])
          : { data: [] as any[] };
        const approvedPrev = new Map(((prevSchedules ?? []) as any[]).map((x) => [x.id, x.name]));
        for (const member of team) {
          const mine = (result.entries as any[])
            .filter((e) => e.employeeId === member.id && e.entryType === "T" && e.startTime)
            .sort((a, b) => String(a.date).localeCompare(String(b.date)));
          const first = mine[0];
          if (!first) continue;
          const firstEntry: ShiftBoundary = {
            date: String(first.date).slice(0, 10), time: first.startTime,
            minutes: toMinutes(String(first.date).slice(0, 10), first.startTime),
          };
          let lastExit: ShiftBoundary | null = null;
          let lastRow: any = null;
          for (const r of (prevRows ?? []) as any[]) {
            if (r.employee_id !== member.id || !approvedPrev.has(r.schedule_id) || !r.end_time) continue;
            const date = String(r.entry_date).slice(0, 10);
            const exitMinutes = toMinutes(date, timeHHMM(r.end_time), r.end_day_offset ?? 0);
            if (exitMinutes > firstEntry.minutes) continue;
            if (!lastExit || exitMinutes > lastExit.minutes) {
              const exit = fromMinutes(exitMinutes);
              lastExit = { date: exit.date, time: exit.time, minutes: exitMinutes,
                entryId: r.id, scheduleId: r.schedule_id,
                scheduleName: approvedPrev.get(r.schedule_id) };
              lastRow = r;
            }
          }
          const nextWork = mine.find((e) => String(e.date).slice(0, 10) > firstEntry.date);
          const conflict = detectInterjornada({
            lastExit, firstEntry,
            firstEndMinutes: first.endTime
              ? toMinutes(firstEntry.date, first.endTime, first.endDayOffset ?? 0) : null,
            lastStartMinutes: lastRow?.start_time
              ? toMinutes(String(lastRow.entry_date).slice(0, 10), timeHHMM(lastRow.start_time)) : null,
            nextWorkDate: nextWork ? String(nextWork.date).slice(0, 10) : null,
          });
          if (conflict) interjornada.push({ employeeId: member.id, name: member.name, conflict });
        }
      }
      setInterjornadaChoices({});

      setPreview({
        interjornada,
        sectorId: sector.id,
        sectorName: sector.name,
        model: sectorForm.model,
        periodStart, periodEnd,
        mode: genMode,
        entries: result.entries,
        report: result.report,
        assignments: result.assignments,
        config,
        team,
        sourceSchedule: prev
          ? { id: prev.id, name: prev.name, period_start: prev.period_start, period_end: prev.period_end }
          : null,
        comparison,
        leftNames,
      });
      toast({
        title: "Prévia gerada (nada gravado ainda)",
        description: genMode === "repeat_previous"
          ? prev
            ? `Repetindo o ciclo de "${prev.name}": mesmas fases, ausências do novo período reaplicadas. Confira e confirme.`
            : "Sem escala anterior deste setor: a prévia usa as âncoras atuais de cada funcionário. Confira e confirme."
          : "Confira a matriz e o relatório. Só grava quando você confirmar.",
      });
    } catch (e: any) {
      toast({ title: "Erro ao gerar a prévia", description: e.message, variant: "destructive" });
    } finally { setGenerating(false); }
  };

  // --- Confirmar: grava rascunho + entries + atribuições ----------------------
  const confirmPreview = async () => {
    if (!preview || confirming) return;
    const missingChoice = preview.interjornada.find(
      (item) => !interjornadaChoices[item.employeeId]);
    if (missingChoice) {
      toast({
        title: "Descanso de 11h precisa de ajuste",
        description: `${missingChoice.name}: ${missingChoice.conflict.message}`,
        variant: "destructive",
      });
      return;
    }
    setConfirming(true);
    let scheduleId: string | null = null;
    try {
      // Reconfere a sobreposição na hora de gravar (alguém pode ter aprovado
      // outra escala enquanto a prévia estava aberta).
      const conflictText = await findConflict(
        preview.sectorId, preview.team.map((e) => e.id), preview.periodStart, preview.periodEnd,
      );
      if (conflictText) {
        setConflict(conflictText);
        toast({ title: "Sobreposição com escala aprovada", description: conflictText, variant: "destructive" });
        return;
      }

      const { data: { user } } = await supabase.auth.getUser();
      const { data: schedule, error: scheduleError } = await supabase.from("schedules").insert({
        tenant_id: companyId,
        name: `${preview.sectorName} — ${preview.model} — ${fmtDate(preview.periodStart)} a ${fmtDate(preview.periodEnd)}`,
        period_start: preview.periodStart,
        period_end: preview.periodEnd,
        status: "draft",
        template_id: null,
        created_by: user?.id ?? null,
        sector_id: preview.sectorId,
        model: preview.model,
        generation_mode: preview.mode,
        source_schedule_id: preview.sourceSchedule?.id ?? null,
        config_snapshot: preview.config,
        generation_report: preview.report,
      }).select("id").single();
      if (scheduleError) throw scheduleError;
      scheduleId = schedule.id;

      // Ajustes de interjornada escolhidos na prévia.
      let adjustedEntries = preview.entries as any[];
      for (const item of preview.interjornada) {
        const choice = interjornadaChoices[item.employeeId];
        const mine = adjustedEntries.filter((e) => e.employeeId === item.employeeId);
        const others = adjustedEntries.filter((e) => e.employeeId !== item.employeeId);
        const applied = applyInterjornadaAdjustment(mine, item.conflict, choice);
        adjustedEntries = [...others, ...applied.entries];
        if (choice === "shorten_last" && item.conflict.lastExit.entryId) {
          const shortened = fromMinutes(item.conflict.firstEntry.minutes - 11 * 60);
          const { error: shortenError } = await supabase.from("schedule_entries").update({
            end_time: shortened.time,
            notes: applied.note,
          }).eq("id", item.conflict.lastExit.entryId);
          if (shortenError) throw shortenError;
        }
      }

      const entryRows = adjustedEntries.map((entry: any) => ({
        schedule_id: scheduleId,
        employee_id: entry.employeeId,
        entry_date: String(entry.date).slice(0, 10),
        entry_type: entry.entryType,
        start_time: entry.startTime || null,
        end_time: entry.endTime || null,
        // break_start/end = primeira/última parte; break_parts (2305) é
        // a lista completa do intervalo escalonado da pessoa.
        break_start: entry.breakStart || null,
        break_end: entry.breakEnd || null,
        break_parts: Array.isArray(entry.breakParts) && entry.breakParts.length
          ? entry.breakParts : null,
        decision_status: "pending",
        sector_id: preview.sectorId,
        model: entry.model ?? preview.model,
        end_day_offset: entry.endDayOffset ?? 0,
        rest_kind: entry.restKind ?? null,
        origin: entry.origin ?? "generated",
        locked: entry.locked === true,
        notes: entry.notes ?? null,
      }));
      for (let i = 0; i < entryRows.length; i += 500) {
        const batch = entryRows.slice(i, i + 500);
        const { error } = await supabase.from("schedule_entries").insert(batch);
        if (error && isMissingDbObject(error)) {
          // Sem a coluna break_parts (2305): grava sem ela — o horário
          // escalonado continua em break_start/break_end.
          setBreakDbReady(false);
          const { error: retryError } = await supabase.from("schedule_entries")
            .insert(batch.map(({ break_parts, ...row }) => row));
          if (retryError) throw retryError;
        } else if (error) throw error;
      }

      // Atribuições: guarda a âncora/fase de cada um para o próximo período.
      // Quem o motor não listar e ainda não tiver atribuição vigente ganha
      // uma inferida da própria prévia (1ª folga no 5x2, 1º plantão no 12x36).
      const fromEngine = asArray(preview.assignments)
        .filter((a) => a && typeof a === "object")
        .map((a: any) => ({
          employeeId: a.employeeId ?? a.employee_id,
          anchorDate: a.anchorDate ?? a.anchor_date,
          model: a.model ?? null,
          restDistribution: a.restDistribution ?? a.rest_distribution ?? null,
          shift: a.shift ?? (a.shift_start ? {
            start: timeHHMM(a.shift_start), end: timeHHMM(a.shift_end),
            breakStart: timeHHMM(a.break_start) || null,
            breakEnd: timeHHMM(a.break_end) || null,
            breakMode: a.break_mode ?? null,
          } : null),
        }))
        .filter((a) => a.employeeId && a.anchorDate);
      const covered = new Set(fromEngine.map((a) => a.employeeId));

      const { data: currentRows, error: currentError } = await supabase
        .from("schedule_employee_assignments").select("*")
        .eq("company_id", companyId)
        .in("employee_id", preview.team.map((e) => e.id))
        .lte("valid_from", preview.periodEnd)
        .or(`valid_to.is.null,valid_to.gte.${preview.periodStart}`)
        .order("valid_from", { ascending: false });
      if (currentError) throw currentError;
      const currentByEmployee = new Map<string, any>();
      for (const row of (currentRows ?? []) as any[]) {
        if (!currentByEmployee.has(row.employee_id)) currentByEmployee.set(row.employee_id, row);
      }

      const inferred = preview.team
        .filter((e) => !covered.has(e.id) && !currentByEmployee.has(e.id))
        .map((e) => {
          const mine = preview.entries
            .filter((entry: any) => entry.employeeId === e.id)
            .sort((a: any, b: any) => String(a.date).localeCompare(String(b.date)));
          const anchor = preview.model === "12x36"
            ? mine.find((entry: any) => entry.entryType === "T")
            : mine.find((entry: any) => entry.entryType === "F" || entry.entryType === "DO");
          return anchor
            ? { employeeId: e.id, anchorDate: String(anchor.date).slice(0, 10), model: null, restDistribution: null, shift: null }
            : null;
        })
        .filter(Boolean) as typeof fromEngine;

      for (const a of [...fromEngine, ...inferred]) {
        const model = a.model ?? preview.model;
        const current = currentByEmployee.get(a.employeeId);
        const sameAsCurrent = current
          && current.sector_id === preview.sectorId
          && current.model === model
          && String(current.anchor_date).slice(0, 10) === String(a.anchorDate).slice(0, 10)
          && !current.valid_to;
        if (sameAsCurrent) continue;
        if (current) {
          if (String(current.valid_from).slice(0, 10) >= preview.periodStart) {
            // Atribuição que começa neste período: atualiza a própria linha.
            const { error } = await supabase.from("schedule_employee_assignments").update({
              sector_id: preview.sectorId, model,
              rest_distribution: a.restDistribution,
              shift_start: specialFor(specialShifts, a.employeeId, preview.sectorId)?.start || null,
              shift_end: specialFor(specialShifts, a.employeeId, preview.sectorId)?.end || null,
              break_start: a.shift?.breakStart || null, break_end: a.shift?.breakEnd || null,
              break_mode: a.shift?.breakMode || null,
              anchor_date: a.anchorDate,
              source: preview.mode === "repeat_previous" ? "repeat" : "generated",
            }).eq("id", current.id);
            if (error) throw error;
            continue;
          }
          const { error } = await supabase.from("schedule_employee_assignments")
            .update({ valid_to: addDaysISO(preview.periodStart, -1) }).eq("id", current.id);
          if (error) throw error;
        }
        const { error } = await supabase.from("schedule_employee_assignments").insert({
          company_id: companyId,
          employee_id: a.employeeId,
          sector_id: preview.sectorId,
          model,
          rest_distribution: a.restDistribution,
          shift_start: specialFor(specialShifts, a.employeeId, preview.sectorId)?.start || null,
          shift_end: specialFor(specialShifts, a.employeeId, preview.sectorId)?.end || null,
          break_start: a.shift?.breakStart || null,
          break_end: a.shift?.breakEnd || null,
          break_mode: a.shift?.breakMode || null,
          anchor_date: a.anchorDate,
          valid_from: preview.periodStart,
          valid_to: null,
          source: preview.mode === "repeat_previous" ? "repeat" : "generated",
          notes: null,
        });
        if (error) throw error;
      }

      toast({
        title: "Escala salva como rascunho",
        description: `"${preview.sectorName}" ${fmtDate(preview.periodStart)} a ${fmtDate(preview.periodEnd)} está na lista abaixo. Envie para aprovação quando conferir.`,
      });
      setPreview(null);
      onScheduleCreated?.();
    } catch (e: any) {
      // Não deixa rascunho pela metade: se as entries/atribuições falharem,
      // apaga a escala recém-criada (ela ainda não vale para ninguém).
      if (scheduleId) {
        await supabase.from("schedule_entries").delete().eq("schedule_id", scheduleId);
        await supabase.from("schedules").delete().eq("id", scheduleId);
      }
      toast({ title: "Erro ao gravar a escala", description: e.message, variant: "destructive" });
    } finally { setConfirming(false); }
  };

  // --- Prévia: matriz + relatório ---------------------------------------------
  const renderPreview = () => {
    if (!preview) return null;
    const dates = datesBetween(preview.periodStart, preview.periodEnd);
    const nameById = new Map(preview.team.map((e) => [e.id, e.name]));
    const cell = new Map<string, any>();
    for (const entry of preview.entries as any[]) {
      cell.set(`${entry.employeeId}|${String(entry.date).slice(0, 10)}`, entry);
    }
    const offCountByDate = new Map<string, number>();
    const absentByDate = new Map<string, number>();
    for (const entry of preview.entries as any[]) {
      const date = String(entry.date).slice(0, 10);
      if (entry.entryType === "F" || entry.entryType === "DO") {
        offCountByDate.set(date, (offCountByDate.get(date) ?? 0) + 1);
      }
      if (entry.entryType === "A" || entry.entryType === "FE") {
        absentByDate.set(date, (absentByDate.get(date) ?? 0) + 1);
      }
    }
    const limitByWeekday = new Map<number, number | null>(
      ((preview.config as any).limits ?? []).map((l: any) => [l.dayOfWeek, l.maxOff]),
    );
    const report = (preview.report ?? {}) as unknown as Record<string, unknown>;
    const violations = asArray(report.violations);
    const overflows = asArray(report.limitOverflows);
    const phaseChanges = asArray(report.phaseChanges);
    const extraSundayOffs = asArray(report.extraSundayOffs);
    const sundayRows = asArray(report.sundayOffByEmployee)
      .map((item) => describeItem(item, nameById)).filter(Boolean);
    const offByWeekday = asArray(report.offByWeekday)
      .map((item) => describeItem(item, nameById)).filter(Boolean);
    const coverage = asArray(report.coverage)
      .map((item) => describeItem(item, nameById)).filter(Boolean);

    const reportSection = (
      title: string, items: unknown[], emptyText: string, tone: "bad" | "warn" | "info",
    ) => (
      <div className="space-y-1">
        <p className="text-sm font-medium flex items-center gap-1.5">
          {items.length === 0
            ? <CheckCircle2 className="w-4 h-4 text-emerald-600" />
            : tone === "bad"
              ? <XCircle className="w-4 h-4 text-destructive" />
              : <AlertTriangle className="w-4 h-4 text-amber-600" />}
          {title}{items.length > 0 ? ` (${items.length})` : ""}
        </p>
        {items.length === 0
          ? <p className="text-xs text-muted-foreground pl-6">{emptyText}</p>
          : (
            <ul className="text-xs text-muted-foreground pl-6 list-disc space-y-0.5 max-h-40 overflow-y-auto">
              {items.slice(0, 60).map((item, i) => (
                <li key={i}>{describeItem(item, nameById)}</li>
              ))}
              {items.length > 60 && <li>… e mais {items.length - 60}.</li>}
            </ul>
          )}
      </div>
    );

    return (
      <div className="border border-primary/40 rounded-md p-3 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="font-medium text-sm">
              Prévia — {preview.sectorName} · {preview.model} · {fmtDate(preview.periodStart)} a {fmtDate(preview.periodEnd)}
            </p>
            <p className="text-xs text-muted-foreground">
              {preview.mode === "repeat_previous" ? "Repetindo o ciclo anterior" : "Geração nova"}
              {preview.sourceSchedule ? ` · comparando com "${preview.sourceSchedule.name}"` : ""}
              {" "}· nada gravado ainda. A escala vigente continua valendo até esta ser aprovada.
            </p>
          </div>
          <Badge variant="outline">Prévia</Badge>
        </div>

        {preview.interjornada.length > 0 && (
          <div className="border border-amber-500/50 bg-amber-500/10 rounded-md p-3 space-y-3">
            <p className="text-sm font-medium flex items-center gap-1.5">
              <AlertTriangle className="w-4 h-4 text-amber-600" />
              Descanso de 11h entre jornadas ({preview.interjornada.length})
            </p>
            {preview.interjornada.map((item) => (
              <div key={item.employeeId} className="space-y-2">
                <p className="text-xs text-muted-foreground">
                  <strong className="text-foreground">{item.name}</strong>: {item.conflict.message}
                </p>
                <div className="flex flex-col gap-2">
                  {item.conflict.options.map((option) => (
                    <Button
                      key={option.kind}
                      size="sm"
                      variant={interjornadaChoices[item.employeeId] === option.kind ? "default" : "outline"}
                      className="h-auto whitespace-normal text-left justify-start py-2"
                      disabled={!option.valid || confirming}
                      onClick={() => setInterjornadaChoices((prev) => ({
                        ...prev, [item.employeeId]: option.kind,
                      }))}
                    >
                      <span>
                        <span className="block font-medium">{option.label}</span>
                        <span className="block text-xs opacity-80">
                          {option.valid ? option.detail : option.invalidReason}
                        </span>
                      </span>
                    </Button>
                  ))}
                </div>
              </div>
            ))}
            <p className="text-xs text-muted-foreground">
              Sem escolher um ajuste para cada pessoa, a escala não é gravada.
            </p>
          </div>
        )}

        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {(["T", "F", "DO", "A", "FE"] as EntryType[]).map((t) => (
            <span key={t} className="flex items-center gap-1">
              <span className={`inline-flex items-center justify-center w-7 h-5 rounded border text-[11px] font-medium ${ENTRY_TYPE_COLOR[t]}`}>{t}</span>
              {({ T: "Trabalho", F: "Folga", DO: "Folga extra", A: "Ausência", FE: "Férias" } as Record<string, string>)[t]}
            </span>
          ))}
        </div>

        <div className="overflow-x-auto border border-border rounded-md">
          <table className="text-xs border-collapse min-w-full">
            <thead>
              <tr>
                <th className="sticky left-0 bg-background text-left font-medium p-2 border-b border-r border-border min-w-[140px] z-10">
                  Funcionário
                </th>
                {dates.map((date) => {
                  const dow = weekdayOf(date);
                  const off = offCountByDate.get(date) ?? 0;
                  const absent = absentByDate.get(date) ?? 0;
                  const limit = limitByWeekday.get(dow);
                  const over = limit != null && off > limit;
                  return (
                    <th key={date}
                      className={`p-1 border-b border-border text-center font-normal min-w-[34px] ${dow === 0 ? "bg-muted/60" : ""}`}>
                      <div className="font-medium">{date.slice(8, 10)}/{date.slice(5, 7)}</div>
                      <div className="text-muted-foreground">{WEEKDAY_SHORT[dow]}</div>
                      <div className={over ? "text-destructive font-semibold" : "text-muted-foreground"}
                        title={limit != null ? `${off} folgas / limite ${limit}` : `${off} folgas`}>
                        {off}{limit != null ? `/${limit}` : ""} folgas
                      </div>
                      {absent > 0 && <div className="text-amber-600">+{absent} aus.</div>}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {preview.team.map((e) => (
                <tr key={e.id}>
                  <td className="sticky left-0 bg-background p-2 border-b border-r border-border font-medium whitespace-nowrap z-10">
                    {e.name}
                  </td>
                  {dates.map((date) => {
                    const entry = cell.get(`${e.id}|${date}`);
                    const type = (entry?.entryType ?? "—") as EntryType;
                    return (
                      <td key={date} className={`p-0.5 border-b border-border text-center ${weekdayOf(date) === 0 ? "bg-muted/40" : ""}`}>
                        {entry ? (
                          <span
                            className={`inline-flex items-center justify-center w-8 h-6 rounded border text-[11px] font-medium ${ENTRY_TYPE_COLOR[type] ?? ""}`}
                            title={entry.startTime
                              ? `${timeHHMM(entry.startTime)}–${timeHHMM(entry.endTime)}${entry.endDayOffset ? " (vira o dia)" : ""}` +
                                (Array.isArray(entry.breakParts) && entry.breakParts.length
                                  ? ` · intervalo ${entry.breakParts.map((p: any) => `${timeHHMM(p.start)}–${timeHHMM(p.end)}`).join(" + ")}`
                                  : entry.breakStart
                                    ? ` · intervalo ${timeHHMM(entry.breakStart)}–${timeHHMM(entry.breakEnd)}`
                                    : "")
                              : type}
                          >
                            {type}
                          </span>
                        ) : <span className="text-muted-foreground">—</span>}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="grid md:grid-cols-2 gap-4">
          {reportSection("Violações de regra", violations,
            "Nenhuma: domingo, dias seguidos e interjornada dentro da regra.", "bad")}
          {reportSection("Estouros do limite de folgas", overflows,
            "Nenhum dia passou do limite configurado.", "warn")}
          {reportSection("Mudanças de fase", phaseChanges,
            "Ninguém trocou de fase em relação à âncora atual.", "info")}
          {reportSection("Folgas extras de domingo inseridas", extraSundayOffs,
            "Nenhuma folga extra precisou ser inserida.", "info")}
        </div>

        {sundayRows.length > 0 && (
          <div className="space-y-1">
            <p className="text-sm font-medium">Domingos de folga por funcionário</p>
            <p className="text-xs text-muted-foreground">{sundayRows.join(" · ")}</p>
          </div>
        )}
        {(offByWeekday.length > 0 || coverage.length > 0) && (
          <div className="grid md:grid-cols-2 gap-4">
            {offByWeekday.length > 0 && (
              <div className="space-y-1">
                <p className="text-sm font-medium">Folgas por dia da semana</p>
                <p className="text-xs text-muted-foreground">{offByWeekday.join(" · ")}</p>
              </div>
            )}
            {coverage.length > 0 && (
              <div className="space-y-1">
                <p className="text-sm font-medium">Cobertura (gente trabalhando)</p>
                <p className="text-xs text-muted-foreground">{coverage.join(" · ")}</p>
              </div>
            )}
          </div>
        )}

        {preview.comparison && (
          <div className="space-y-2">
            <p className="text-sm font-medium">
              Comparação com a anterior{preview.sourceSchedule ? ` ("${preview.sourceSchedule.name}")` : ""}
            </p>
            <div className="overflow-x-auto border border-border rounded-md">
              <table className="text-xs w-full">
                <thead>
                  <tr className="border-b border-border text-left">
                    <th className="p-2 font-medium">Funcionário</th>
                    <th className="p-2 font-medium">Folgas antes → agora</th>
                    <th className="p-2 font-medium">Domingos de folga antes → agora</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.comparison.map((row) => (
                    <tr key={row.employeeId} className="border-b border-border last:border-0">
                      <td className="p-2 font-medium">
                        {row.name}
                        {row.entered && <Badge variant="outline" className="ml-2">entrou</Badge>}
                      </td>
                      <td className="p-2">{row.prevOff ?? "—"} → {row.newOff}</td>
                      <td className="p-2">{row.prevSundays ?? "—"} → {row.newSundays}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {preview.leftNames.length > 0 && (
              <p className="text-xs text-muted-foreground">
                Saiu do setor desde a escala anterior: {preview.leftNames.join(", ")}.
              </p>
            )}
          </div>
        )}

        <div className="flex flex-wrap gap-2 justify-end">
          <Button variant="ghost" onClick={() => setPreview(null)} disabled={confirming}>
            Descartar prévia
          </Button>
          <Button onClick={confirmPreview} disabled={confirming || !canManage}>
            {confirming
              ? <><Loader2 className="w-4 h-4 mr-1 animate-spin" /> Salvando...</>
              : "Confirmar e salvar como rascunho"}
          </Button>
        </div>
        {!canManage && (
          <p className="text-xs text-muted-foreground text-right">
            Você pode ver a prévia, mas só gestor/supervisor grava a escala.
          </p>
        )}
      </div>
    );
  };

  // --- Tela ---------------------------------------------------------------------
  if (loading) {
    return (
      <Card>
        <CardContent className="py-10 flex items-center justify-center gap-2 text-muted-foreground">
          <Loader2 className="w-5 h-5 animate-spin" /> Carregando setores e equipe...
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {!dbReady && (
        <div className="flex gap-2 border border-amber-500/40 bg-amber-500/10 rounded-md p-3 text-sm break-words">
          <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0" />
          <p>
            As tabelas da nova escala ainda não estão no banco (migration 2292).
            Você consegue ver setores e equipe, mas salvar a jornada/configuração
            e gerar escala só funciona depois de aplicar a migration.
          </p>
        </div>
      )}

      {dbReady && (breakDbReady === false || agreementsReady === false) && (
        <div className="flex gap-2 border border-amber-500/40 bg-amber-500/10 rounded-md p-3 text-sm break-words">
          <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0" />
          <p>
            A atualização do banco do novo intervalo (migration 2305) ainda não
            foi aplicada: duração do intervalo, acordo coletivo com PDF e
            máximo em intervalo ao mesmo tempo só salvam depois dela. O resto
            da tela funciona normalmente — salvar jornada/setor grava o que dá
            e avisa o que ficou esperando a atualização.
          </p>
        </div>
      )}

      {/* 1. Jornada da empresa */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Clock className="w-4 h-4" /> Jornada da empresa
          </CardTitle>
          <CardDescription>
            Horas semanais e turno padrão de quem é fixo. O horário de
            funcionamento da aba Estabelecimento é o atendimento ao público e
            <strong> não define a jornada de ninguém</strong> — o vigia, por
            exemplo, trabalha fora dele e segue o turno da escala dele.
            Hora extra é o que passar do turno fixo da pessoa (antes ou
            depois), respeitada a tolerância abaixo. O intervalo aqui é só a
            <strong> duração</strong>: o horário de cada funcionário vem da
            escala individual, distribuído de forma escalonada — ninguém mais
            para todo mundo no mesmo horário e o estabelecimento não fecha
            para o intervalo.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
            <div className="space-y-1">
              <Label>Horas semanais</Label>
              <Input type="number" min="1" max="60" step="0.5" inputMode="decimal"
                aria-invalid={!!journeyWeeklyError}
                value={journey.weeklyHours}
                onChange={(e) => setJourney({ ...journey, weeklyHours: e.target.value })} />
              {journeyWeeklyError && (
                <p className="text-[11px] text-destructive">{journeyWeeklyError}</p>
              )}
            </div>
            <div className="space-y-1">
              <Label>Turno padrão — início</Label>
              <Input type="time" value={journey.shiftStart}
                onChange={(e) => setJourney({ ...journey, shiftStart: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label>Turno padrão — fim</Label>
              <Input type="time" value={journey.shiftEnd}
                onChange={(e) => setJourney({ ...journey, shiftEnd: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label className="flex items-center gap-1">
                Duração do intervalo (min)
                <Popover open={breakInfoOpen} onOpenChange={setBreakInfoOpen}>
                  <PopoverTrigger asChild>
                    <button type="button" aria-label="Explicação da duração do intervalo"
                      className="rounded-full p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onMouseEnter={() => { if (window.matchMedia("(hover: hover)").matches) setBreakInfoOpen(true); }}
                      onMouseLeave={() => { if (window.matchMedia("(hover: hover)").matches) setBreakInfoOpen(false); }}>
                      <Info className="h-3.5 w-3.5" />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="start"
                    onMouseEnter={() => { if (window.matchMedia("(hover: hover)").matches) setBreakInfoOpen(true); }}
                    onMouseLeave={() => { if (window.matchMedia("(hover: hover)").matches) setBreakInfoOpen(false); }}
                    className="max-h-[70vh] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto text-sm space-y-2">
                    <p className="font-medium">Duração do intervalo (CLT art. 71)</p>
                    <p>
                      Aqui entra só <strong>quanto tempo</strong> dura o intervalo,
                      não o horário. O horário de cada funcionário é distribuído
                      na escala, de forma escalonada, para o estabelecimento não
                      parar com todo mundo em intervalo ao mesmo tempo.
                    </p>
                    <ul className="list-disc pl-5 space-y-1">
                      <li>Jornada de até 4h: sem pausa obrigatória (0 min); pausa nessa faixa só com acordo coletivo.</li>
                      <li>Jornada de 4h a 6h: intervalo mínimo de 15 min.</li>
                      <li>Jornada acima de 6h: intervalo de 1h a 2h.</li>
                      <li>Reduzir para 30 min (ou dividir em partes) só com previsão em acordo ou convenção coletiva, com o PDF anexado abaixo.</li>
                    </ul>
                    <p>
                      Intervalo não gozado ou gozado a menos gera pagamento
                      indenizatório de 50% sobre o tempo suprimido — a folha de
                      ponto avisa quando isso acontece.
                    </p>
                  </PopoverContent>
                </Popover>
              </Label>
              <Input type="number" min="0" max="120" step="1" inputMode="numeric"
                aria-invalid={!!journeyBreakError}
                value={journey.breakDurationMinutes}
                onChange={(e) => setJourney({ ...journey, breakDurationMinutes: e.target.value })} />
              {journeyBreakError ? (
                <p className="text-[11px] text-destructive">{journeyBreakError}</p>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  {journeyDuration !== null && journeyDuration > 0
                    ? `${splitLabel(journeyDuration, journey.breakParts)} por funcionário, em horário escalonado na escala.`
                    : "Sem pausa obrigatória nesta jornada."}
                  {" "}Padrão da lei para este turno: {defaultBreakMinutes(journeyWork)} min.
                </p>
              )}
            </div>
            <div className="space-y-1">
              <Label>Dividir em partes</Label>
              <Select value={String(journey.breakParts)}
                disabled={!journey.collectiveAgreement}
                onValueChange={(v) => setJourney({ ...journey, breakParts: Number(v) })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {[1, 2, 3].map((parts) => (
                    <SelectItem key={parts} value={String(parts)}>
                      {parts === 1
                        ? "1 parte (intervalo inteiro)"
                        : `${parts} partes (${journeyDuration ? splitLabel(journeyDuration, parts) : "—"})`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground">
                {journey.collectiveAgreement
                  ? "As partes são distribuídas ao longo do turno de cada um."
                  : "Dividir o intervalo exige acordo coletivo (abaixo)."}
              </p>
            </div>
            <div className="space-y-1">
              <Label className="flex items-center gap-1">
                Tolerância antes de contar hora extra (min)
                <Popover open={tolInfoOpen} onOpenChange={setTolInfoOpen}>
                  <PopoverTrigger asChild>
                    <button type="button" aria-label="Explicação da tolerância de hora extra"
                      className="rounded-full p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onMouseEnter={() => { if (window.matchMedia("(hover: hover)").matches) setTolInfoOpen(true); }}
                      onMouseLeave={() => { if (window.matchMedia("(hover: hover)").matches) setTolInfoOpen(false); }}>
                      <Info className="h-3.5 w-3.5" />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="start"
                    onMouseEnter={() => { if (window.matchMedia("(hover: hover)").matches) setTolInfoOpen(true); }}
                    onMouseLeave={() => { if (window.matchMedia("(hover: hover)").matches) setTolInfoOpen(false); }}
                    className="max-h-[70vh] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto text-sm space-y-2">
                    <p className="font-medium">Tolerância de hora extra</p>
                    <p>
                      É o tempo além da jornada que <strong>não conta</strong> como
                      hora extra. Exemplo: tolerância de 5 min e o funcionário saiu
                      4 min depois do turno — não vira hora extra. Saiu 20 min
                      depois — contam 15 min, o que passar da tolerância. Atraso
                      tem tolerância própria, no campo ao lado.
                    </p>
                    <p>
                      A lei trabalha com <strong>5 min por marcação e 10 min por
                      dia</strong>. Tolerância maior que isso significa funcionário
                      trabalhando tempo a mais sem esse tempo contar — por isso o
                      sistema avisa acima de 10 min, mas aceita até 60 min se a
                      empresa decidir assim com o contador/convenção.
                    </p>
                  </PopoverContent>
                </Popover>
              </Label>
              <Input type="number" min="0" max="60" step="1" inputMode="numeric"
                aria-invalid={!!journeyToleranceError}
                value={journey.overtimeToleranceMinutes}
                onChange={(e) => setJourney({ ...journey, overtimeToleranceMinutes: e.target.value })} />
              {journeyToleranceError ? (
                <p className="text-[11px] text-destructive">{journeyToleranceError}</p>
              ) : journeyToleranceValue !== null && journeyToleranceValue > 10 ? (
                <p className="text-[11px] text-amber-600 flex items-start gap-1">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
                  Acima dos 10 min/dia da lei: até {journeyToleranceValue} min a mais
                  por marcação não vão contar como hora extra.
                </p>
              ) : (
                <p className="text-[11px] text-muted-foreground">Tempo a mais no ponto que não vira hora extra. Lei: 5 min por marcação, 10 min por dia.</p>
              )}
            </div>
            <div className="space-y-1">
              <Label className="flex items-center gap-1">
                Tolerância de atraso (min)
                <Popover open={lateTolInfoOpen} onOpenChange={setLateTolInfoOpen}>
                  <PopoverTrigger asChild>
                    <button type="button" aria-label="Explicação da tolerância de atraso"
                      className="rounded-full p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onMouseEnter={() => { if (window.matchMedia("(hover: hover)").matches) setLateTolInfoOpen(true); }}
                      onMouseLeave={() => { if (window.matchMedia("(hover: hover)").matches) setLateTolInfoOpen(false); }}>
                      <Info className="h-3.5 w-3.5" />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="start"
                    onMouseEnter={() => { if (window.matchMedia("(hover: hover)").matches) setLateTolInfoOpen(true); }}
                    onMouseLeave={() => { if (window.matchMedia("(hover: hover)").matches) setLateTolInfoOpen(false); }}
                    className="max-h-[70vh] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto text-sm space-y-2">
                    <p className="font-medium">Tolerância de atraso</p>
                    <p>
                      É o atraso que <strong>não conta</strong> como atraso: vale para a
                      entrada, o retorno do intervalo e a saída antecipada. Exemplo:
                      tolerância de 5 min e o funcionário chegou 4 min depois — sem
                      atraso. Chegou 12 min depois — contam 7 min, o que passar da
                      tolerância, e é esse excedente que a folha desconta.
                    </p>
                    <p>
                      A lei trabalha com <strong>5 min por marcação e 10 min por
                      dia</strong> somando entrada e saída. Tolerância maior significa
                      atraso sem desconto — por isso o sistema avisa acima de 10 min
                      e quando as duas tolerâncias somadas passam de 10, mas aceita
                      até 60 min se a empresa decidir assim com o contador/convenção.
                    </p>
                  </PopoverContent>
                </Popover>
              </Label>
              <Input type="number" min="0" max="60" step="1" inputMode="numeric"
                aria-invalid={!!journeyLateToleranceError}
                value={journey.lateToleranceMinutes}
                onChange={(e) => setJourney({ ...journey, lateToleranceMinutes: e.target.value })} />
              {journeyLateToleranceError ? (
                <p className="text-[11px] text-destructive">{journeyLateToleranceError}</p>
              ) : journeyLateToleranceValue !== null && journeyLateToleranceValue > 10 ? (
                <p className="text-[11px] text-amber-600 flex items-start gap-1">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
                  Acima dos 10 min/dia da lei: até {journeyLateToleranceValue} min de
                  atraso por marcação não vão contar nem descontar na folha.
                </p>
              ) : journeyLateToleranceValue !== null && journeyToleranceValue !== null
                  && journeyLateToleranceValue + journeyToleranceValue > 10 ? (
                <p className="text-[11px] text-amber-600 flex items-start gap-1">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
                  As duas tolerâncias somam {journeyLateToleranceValue + journeyToleranceValue} min,
                  acima dos 10 min/dia da lei somando entrada e saída.
                </p>
              ) : (
                <p className="text-[11px] text-muted-foreground">Atraso que não conta nem desconta. Lei: 5 min por marcação, 10 min por dia.</p>
              )}
            </div>
          </div>
          <div className="border border-border rounded-md p-3 space-y-3">
            <div className="space-y-1">
              <p className="text-sm font-medium">Adicional noturno</p>
              <p className="text-[11px] text-muted-foreground">
                Trabalho entre 22:00 e 05:00 paga adicional sobre a hora
                diurna (CLT, art. 73), sempre em dinheiro na folha — nunca
                vira minuto no banco de horas. A hora noturna é reduzida:
                52min30 reais contam 1 hora paga.
              </p>
              {shiftTouchesNight(journey.shiftStart, journey.shiftEnd) && (
                <p className="text-[11px] text-amber-600 flex items-start gap-1">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
                  O turno padrão ({journey.shiftStart}–{journey.shiftEnd}) encosta
                  no período noturno: confira o percentual abaixo — ele entra
                  no holerite como “Adicional noturno”, com reflexo em DSR,
                  férias, 13º e rescisão.
                </p>
              )}
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <Label>Percentual do adicional noturno (%)</Label>
                <Input type="number" min="20" max="200" step="0.5" inputMode="decimal"
                  aria-invalid={!!journeyNightError}
                  value={journey.nightPremiumPercent}
                  onChange={(e) => setJourney({ ...journey, nightPremiumPercent: e.target.value })} />
                {journeyNightError ? (
                  <p className="text-[11px] text-destructive">{journeyNightError}</p>
                ) : (
                  <p className="text-[11px] text-muted-foreground">Mínimo legal: 20%. Convenção coletiva pode elevar, nunca reduzir.</p>
                )}
              </div>
              <label className="flex items-start gap-2 text-sm cursor-pointer">
                <Switch checked={journey.nightReducedHour}
                  disabled={!canManage || savingJourney}
                  onCheckedChange={(v) => setJourney({ ...journey, nightReducedHour: v })} />
                <span>Hora noturna reduzida (52min30)
                  <span className="block text-[11px] text-muted-foreground">Ligada é o padrão da lei: 7h reais na janela pagam 8h de adicional.</span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-sm cursor-pointer">
                <Switch checked={journey.nightExtensionAfter5}
                  disabled={!canManage || savingJourney}
                  onCheckedChange={(v) => setJourney({ ...journey, nightExtensionAfter5: v })} />
                <span>Prorrogação após as 05:00
                  <span className="block text-[11px] text-muted-foreground">Jornada noturna que continua depois das 05:00 mantém o adicional (ex.: 19:00–07:00).</span>
                </span>
              </label>
            </div>
          </div>
          <div className="border border-border rounded-md p-3 space-y-3">
            <label className="flex items-start gap-2 text-sm cursor-pointer">
              <Switch checked={journey.collectiveAgreement}
                disabled={!canManage || savingJourney || breakDbReady === false || agreementsReady === false}
                onCheckedChange={toggleCollective} />
              <span>
                <span className="font-medium">Previsão em acordo ou convenção coletiva</span>
                <span className="block text-xs text-muted-foreground">
                  Ligado, libera intervalo reduzido (a partir de 30 min acima de
                  6h) e dividir em partes — e exige o PDF do documento anexado.
                  Desligado, vale o padrão da lei (60 min acima de 6h, 1 parte).
                  {(breakDbReady === false || agreementsReady === false) &&
                    " Indisponível até aplicar a atualização do banco (migration 2305)."}
                </span>
              </span>
            </label>

            {journey.collectiveAgreement && (
              <div className="space-y-2">
                {activeAgreement && !pendingAgreementFile && (
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <FileText className="w-4 h-4 text-muted-foreground shrink-0" />
                    <span className="font-medium break-all">{activeAgreement.fileName}</span>
                    <Badge variant="outline">documento vigente</Badge>
                    <span className="text-xs text-muted-foreground">
                      {activeAgreement.createdAt
                        ? `enviado em ${new Date(activeAgreement.createdAt).toLocaleDateString("pt-BR")}` : ""}
                    </span>
                    <Button size="sm" variant="outline"
                      disabled={!!agreementBusy || !activeAgreement.filePath}
                      onClick={() => viewAgreement(activeAgreement)}>
                      {agreementBusy === `view-${activeAgreement.id}`
                        ? <><Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> Abrindo...</>
                        : "Ver PDF"}
                    </Button>
                    <Button size="sm" variant="ghost"
                      disabled={!!agreementBusy || !canManage}
                      onClick={() => removeAgreement(activeAgreement)}>
                      {agreementBusy === `remove-${activeAgreement.id}`
                        ? <><Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> Removendo...</>
                        : <><Trash2 className="w-3.5 h-3.5 mr-1" /> Remover</>}
                    </Button>
                  </div>
                )}
                {pendingAgreementFile ? (
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <FileText className="w-4 h-4 text-muted-foreground shrink-0" />
                    <span className="font-medium break-all">{pendingAgreementFile.name}</span>
                    <Badge variant="outline">
                      {activeAgreement ? "substitui o atual ao salvar" : "envia ao salvar a jornada"}
                    </Badge>
                    <Button size="sm" variant="ghost" disabled={savingJourney}
                      onClick={() => setPendingAgreementFile(null)}>
                      Descartar
                    </Button>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-end gap-3">
                    <div className="space-y-1">
                      <Label>{activeAgreement ? "Substituir documento (PDF)" : "Anexar documento (PDF)"}</Label>
                      <Input type="file" accept="application/pdf,.pdf"
                        disabled={!canManage || savingJourney || agreementsReady === false}
                        onChange={(e) => {
                          onAgreementFileChosen(e.target.files?.[0] ?? null);
                          e.target.value = "";
                        }} />
                      <p className="text-[11px] text-muted-foreground">
                        Só PDF, até 10 MB. Fica guardado de forma privada; o
                        documento anterior continua no histórico.
                      </p>
                    </div>
                  </div>
                )}
                {!activeAgreement && !pendingAgreementFile && (
                  <p className="text-xs text-destructive flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    Sem o PDF anexado, o acordo coletivo não salva ligado.
                  </p>
                )}
              </div>
            )}

            {removedAgreements.length > 0 && (
              <div className="space-y-1">
                <p className="text-xs font-medium text-muted-foreground">
                  Histórico de documentos removidos/substituídos
                </p>
                <ul className="text-xs text-muted-foreground space-y-0.5">
                  {removedAgreements.map((a) => (
                    <li key={a.id} className="flex flex-wrap items-center gap-2">
                      <span className="break-all">{a.fileName}</span>
                      <span>
                        {a.createdAt
                          ? `enviado em ${new Date(a.createdAt).toLocaleDateString("pt-BR")} · ` : ""}
                        removido em {a.removedAt
                          ? new Date(a.removedAt).toLocaleDateString("pt-BR") : "—"}
                      </span>
                      {a.filePath && (
                        <button type="button"
                          className="underline underline-offset-2 hover:text-foreground disabled:opacity-50"
                          disabled={!!agreementBusy}
                          onClick={() => viewAgreement(a)}>
                          ver PDF
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          <div className="flex justify-end">
            <Button onClick={saveJourney} disabled={savingJourney || !canManage || !dbReady || !!journeyError} title={journeyError ?? undefined}>
              {savingJourney
                ? <><Loader2 className="w-4 h-4 mr-1 animate-spin" /> Salvando...</>
                : <><Save className="w-4 h-4 mr-1" /> Salvar jornada</>}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Pendências */}
      {(withoutSector.length > 0 || sectorsWithoutConfig.length > 0 || sectors.length === 0) && (
        <div className="flex gap-2 border border-amber-500/40 bg-amber-500/10 rounded-md p-3 text-sm break-words">
          <Users className="w-5 h-5 text-amber-600 shrink-0" />
          <div className="space-y-1">
            {sectors.length === 0 && (
              <p>Nenhum setor cadastrado ainda. Crie os setores na Estrutura Organizacional para configurar a escala por setor.</p>
            )}
            {withoutSector.length > 0 && (
              <p>
                <strong>{withoutSector.length} funcionário(s) fixo(s) sem setor</strong> — fora de
                qualquer geração até serem alocados numa categoria da Estrutura
                Organizacional: {withoutSector.map((e) => e.name).join(", ")}.
              </p>
            )}
            {sectorsWithoutConfig.length > 0 && (
              <p>
                Setor(es) sem configuração de escala:{" "}
                {sectorsWithoutConfig.map((s) => s.name).join(", ")}.
              </p>
            )}
          </div>
        </div>
      )}

      {/* 2. Configuração por setor */}
      {sectors.length > 0 && form && selectedSector && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <CalendarRange className="w-4 h-4" /> Escala por setor — 5x2 e 12x36
            </CardTitle>
            <CardDescription>
              Um formato por setor, com limite de quantos podem folgar em cada
              dia da semana. A conta de viabilidade é ao vivo, com o tamanho
              atual da equipe.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="flex flex-wrap gap-2">
              {sectors.map((s) => {
                const cfg = savedConfigs[s.id];
                const size = teamBySector.get(s.id)?.length ?? 0;
                return (
                  <Button key={s.id} size="sm" className="max-w-full whitespace-normal h-auto py-2 text-left"
                    variant={s.id === selectedSectorId ? "default" : "outline"}
                    onClick={() => setSelectedSectorId(s.id)}>
                    {s.name} · {size} pessoa(s)
                    {cfg ? ` · ${cfg.model}${cfg.active ? "" : " (inativo)"}` : " · sem configuração"}
                  </Button>
                );
              })}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
              <div className="space-y-1">
                <Label>Modelo</Label>
                <Select value={form.model}
                  onValueChange={(v) => {
                    const model = v as ScheduleModel;
                    setForm({
                      ...form, model,
                      shiftStart: model === "12x36" ? "07:00" : form.shiftStart,
                      shiftEnd: model === "12x36" ? "19:00" : form.shiftEnd,
                      limits: defaultLimits(model, selectedTeam.length,
                        Math.max(1, intOrNull(form.sundayMaxIntervalWeeks) ?? 3)),
                    });
                  }}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="5x2">5x2 (5 trabalha, 2 folga)</SelectItem>
                    <SelectItem value="12x36">12x36 (plantão 12h, folga 36h)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {form.model === "5x2" ? (
                <div className="space-y-1">
                  <Label>Os 2 dias de folga</Label>
                  <Select value={form.restDistribution}
                    onValueChange={(v) => setForm({ ...form, restDistribution: v as RestDistribution })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="consecutive">Seguidos (ex.: sáb+dom)</SelectItem>
                      <SelectItem value="separated">Separados (ex.: qua+dom)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              ) : (
                <div className="space-y-1">
                  <Label>Intervalo do plantão</Label>
                  <Select value={form.breakMode}
                    onValueChange={(v) => setForm({ ...form, breakMode: v as BreakMode })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="concedido">Concedido (bate o intervalo)</SelectItem>
                      <SelectItem value="indenizado">Indenizado (12h pagas, sem intervalo)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )}
              <div className="space-y-1">
                <Label>Turno — início</Label>
                <Input type="time" value={form.shiftStart}
                  onChange={(e) => setForm({ ...form, shiftStart: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label>Turno — fim</Label>
                <Input type="time" value={form.shiftEnd}
                  onChange={(e) => setForm({ ...form, shiftEnd: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label>Duração do intervalo do setor (min, opcional)</Label>
                <Input type="number" min="0" max="120" step="1" inputMode="numeric"
                  placeholder={`herda ${journeyDuration ?? savedJourneyBreak.durationMinutes} da jornada`}
                  aria-invalid={!!sectorBreakError}
                  value={form.breakDurationOverride}
                  onChange={(e) => setForm({ ...form, breakDurationOverride: e.target.value })} />
                {sectorBreakError ? (
                  <p className="text-[11px] text-destructive">{sectorBreakError}</p>
                ) : (
                  <p className="text-[11px] text-muted-foreground">
                    {sectorBreakOverride !== null
                      ? `Este setor usa ${splitLabel(sectorBreakOverride, journey.breakParts)}, em horário escalonado.`
                      : `Herdado da jornada: ${splitLabel(journeyDuration ?? savedJourneyBreak.durationMinutes, journey.breakParts)}, em horário escalonado na geração.`}
                    {" "}Preencha só se este setor tiver duração diferente.
                  </p>
                )}
              </div>
              <div className="space-y-1">
                <Label>Máx. em intervalo ao mesmo tempo (opcional)</Label>
                <Input type="number" min="1" step="1" inputMode="numeric"
                  placeholder="sem limite rígido"
                  value={form.maxSimultaneousBreaks}
                  onChange={(e) => setForm({ ...form, maxSimultaneousBreaks: e.target.value })} />
                <p className="text-[11px] text-muted-foreground">
                  {sectorMaxSimultaneous
                    ? `No máximo ${sectorMaxSimultaneous} pessoa(s) em intervalo ao mesmo tempo; o resto é escalonado.`
                    : "Vazio: os horários são distribuídos sem limite rígido."}
                </p>
              </div>
              <div className="space-y-1">
                <Label>Domingo de folga a cada (semanas)</Label>
                <Input type="number" min="1" max="52" step="1" inputMode="numeric"
                  aria-invalid={!!sectorSundayError}
                  value={form.sundayMaxIntervalWeeks}
                  onChange={(e) => setForm({ ...form, sundayMaxIntervalWeeks: e.target.value })} />
                {sectorSundayError
                  ? <p className="text-[11px] text-destructive">{sectorSundayError}</p>
                  : <p className="text-[11px] text-muted-foreground">3 = comércio; 7 = regra geral.</p>}
              </div>
              <div className="space-y-1">
                <Label>Teto de horas semanais</Label>
                <Input type="number" min="1" max="60" step="0.5" inputMode="decimal"
                  aria-invalid={!!sectorCapError}
                  value={form.weeklyHoursCap}
                  onChange={(e) => setForm({ ...form, weeklyHoursCap: e.target.value })} />
                {sectorCapError
                  ? <p className="text-[11px] text-destructive">{sectorCapError}</p>
                  : <p className="text-[11px] text-muted-foreground">42h agora; 40h a partir de dez/2027.</p>}
              </div>
            </div>

            <div className={`flex gap-2 rounded-md p-3 text-sm border ${overCap
              ? "border-destructive/50 bg-destructive/10"
              : "border-border bg-muted/40"}`}>
              {overCap
                ? <AlertTriangle className="w-5 h-5 text-destructive shrink-0" />
                : <Info className="w-5 h-5 text-muted-foreground shrink-0" />}
              <p>
                {weeklyHours !== null ? (
                  <>
                    Conta do turno: <strong>{fmtHours(weeklyHours)} por semana</strong>
                    {form.model === "5x2" ? " (5 dias × turno com intervalo descontado)" : " (média de 3,5 plantões por semana)"}.
                    {overCap
                      ? <> Isso <strong>passa do teto de {fmtHours(hoursCap)}</strong>. Dá para salvar — turno é decisão da empresa com o contador/convenção — mas fica o aviso registrado.</>
                      : <> Dentro do teto de {fmtHours(hoursCap)}.</>}
                  </>
                ) : "Preencha o turno para ver a conta de horas semanais."}
                {form.model === "5x2" && form.restDistribution === "separated" && (
                  <> Folgas separadas: se um dos dias for o domingo para todos, o setor fica <strong>sem cobertura no domingo</strong> — confira o limite de domingo abaixo.</>
                )}
              </p>
            </div>

            <div className="flex flex-wrap gap-x-8 gap-y-3">
              <label className="flex items-center gap-2 text-sm cursor-pointer">
                <Switch checked={form.sundayExtraOffAuto}
                  onCheckedChange={(v) => setForm({ ...form, sundayExtraOffAuto: v })} />
                Rodízio automático para cumprir o domingo de folga
              </label>
              <label className="flex items-center gap-2 text-sm cursor-pointer">
                <Switch checked={form.active}
                  onCheckedChange={(v) => setForm({ ...form, active: v })} />
                Setor ativo na nova escala
              </label>
            </div>
            {!form.sundayExtraOffAuto && form.model === "5x2" && (
              <p className="text-xs text-amber-600 flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4" />
                Com o rodízio desligado, quem está numa fase sem domingo nunca folga
                no domingo: a prévia mostra a violação e a aprovação fica travada
                até resolver ou justificar.
              </p>
            )}

            <div className="space-y-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="text-sm font-medium">
                  Limite de folgas por dia da semana — equipe atual: {selectedTeam.length} pessoa(s)
                </p>
                <Button size="sm" variant="outline"
                  onClick={() => setForm({
                    ...form,
                    limits: defaultLimits(form.model, selectedTeam.length,
                      Math.max(1, intOrNull(form.sundayMaxIntervalWeeks) ?? 3)),
                  })}>
                  <RefreshCw className="w-3.5 h-3.5 mr-1" /> Sugerir limites pela conta
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                {form.model === "5x2"
                  ? "Cada pessoa folga 2 de cada 7 dias, então a média é 2×equipe÷7 folgas por dia. Limite abaixo da média não fecha nunca — o semáforo mostra. Vazio = sem limite."
                  : "No 12x36 metade da equipe folga a cada dia, então o limite precisa ser da ordem de metade da equipe. Vazio = sem limite."}
              </p>
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
                {WEEK_ORDER.map((dow) => {
                  const v = viability?.days[dow];
                  const dot = !v || v.status === "none" ? "bg-muted-foreground/40"
                    : v.status === "ok" ? "bg-emerald-500"
                    : v.status === "tight" ? "bg-amber-500" : "bg-destructive";
                  return (
                    <div key={dow} className="border border-border rounded-md p-2 space-y-1.5">
                      <p className="text-xs font-medium flex items-center gap-1.5">
                        <span className={`w-2.5 h-2.5 rounded-full ${dot}`} />
                        {WEEKDAY_LABEL[dow]}
                      </p>
                      <div className="space-y-0.5">
                        <Label className="text-[11px] text-muted-foreground">Máx. de folgas</Label>
                        <Input type="number" min="0" step="1" inputMode="numeric"
                          placeholder="sem limite"
                          value={form.limits[dow]?.maxOff ?? ""}
                          onChange={(e) => setForm({
                            ...form,
                            limits: { ...form.limits, [dow]: { ...form.limits[dow], maxOff: e.target.value } },
                          })} />
                      </div>
                      <div className="space-y-0.5">
                        <Label className="text-[11px] text-muted-foreground">Mín. trabalhando (opcional)</Label>
                        <Input type="number" min="0" step="1" inputMode="numeric"
                          placeholder="—"
                          value={form.limits[dow]?.minOnDuty ?? ""}
                          onChange={(e) => setForm({
                            ...form,
                            limits: { ...form.limits, [dow]: { ...form.limits[dow], minOnDuty: e.target.value } },
                          })} />
                      </div>
                      {v && selectedTeam.length > 0 && (
                        <p className="text-[11px] leading-snug text-muted-foreground">
                          Média necessária: {v.requiredAverage.toFixed(1).replace(".", ",")}/dia.
                          {" "}Mínimo sugerido: <strong>{v.suggestedMinimum}</strong>.
                          {v.sundayMinimum !== null && (
                            <> Domingo a cada {form.sundayMaxIntervalWeeks || "3"} semanas pede pelo menos{" "}
                              <strong>{v.sundayMinimum}</strong> de folga por domingo
                              ({selectedTeam.length}÷{form.sundayMaxIntervalWeeks || "3"}).</>
                          )}
                          {v.status === "infeasible" && (
                            <span className="text-destructive font-medium"> Não fecha com esse limite.</span>
                          )}
                          {v.status === "tight" && (
                            <span className="text-amber-600 font-medium"> Fecha no talo.</span>
                          )}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
              {viability && viability.messages.length > 0 && (
                <ul className="text-xs text-amber-600 list-disc pl-5 space-y-0.5">
                  {viability.messages.map((m, i) => <li key={i}>{m}</li>)}
                </ul>
              )}
              <p className="text-[11px] text-muted-foreground">
                Salvar configuração inviável é permitido (a equipe pode mudar), mas o
                aviso fica: a prévia da geração mostra os dias que estouram.
              </p>
            </div>

            <div className="space-y-2 border-t border-border pt-4">
              <p className="text-sm font-medium flex items-center gap-1.5">
                <Clock className="w-4 h-4" /> Horário especial permanente por funcionário
              </p>
              <p className="text-xs text-muted-foreground break-words">
                Entrada e saída próprias todo dia de trabalho neste setor (ex.: setor
                {" "}{form.shiftStart}–{form.shiftEnd}, ele 05:00–14:24 ou 07:00–16:24).
                A escala nasce com o horário dele e o ponto compara com ele: o
                deslocamento combinado não vira atraso nem hora extra. Vazio herda
                o horário do setor. Vale das próximas gerações; escala já aprovada
                não muda, e o ajuste de um dia na escala continua vencendo.
              </p>
              {specialReady === false && (
                <p className="text-xs text-amber-600 flex items-center gap-1.5 break-words">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  O horário especial ainda não está no banco (migration 2309): a
                  geração segue o horário do setor até aplicar.
                </p>
              )}
              {selectedTeam.length === 0 ? (
                <p className="text-xs text-muted-foreground">Nenhum funcionário fixo ativo neste setor.</p>
              ) : (
                <ul className="space-y-2">
                  {selectedTeam.map((employee) => {
                    const current = specialFor(specialShifts, employee.id, selectedSectorId);
                    const draft = specialDrafts[employee.id];
                    const start = draft?.start ?? current?.start ?? "";
                    const end = draft?.end ?? current?.end ?? "";
                    const savedCfg = savedConfigs[selectedSectorId];
                    const check = start && end ? checkSpecialShift({
                      sectorStart: timeHHMM(savedCfg?.shift_start) || form.shiftStart,
                      sectorEnd: timeHHMM(savedCfg?.shift_end) || form.shiftEnd,
                      start, end, breakMinutes: sectorEffectiveBreak,
                    }) : null;
                    const busy = specialBusy === employee.id;
                    return (
                      <li key={employee.id} className="border border-border rounded-md p-3 space-y-2 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <span className="text-sm font-medium break-words min-w-0">{employee.name}</span>
                          {current
                            ? <Badge variant="secondary">especial {current.start}–{current.end}</Badge>
                            : <span className="text-[11px] text-muted-foreground">herda o setor: {form.shiftStart}–{form.shiftEnd}</span>}
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <div className="space-y-0.5 min-w-0">
                            <Label className="text-[11px] text-muted-foreground">Entrada especial</Label>
                            <Input type="time" value={start} disabled={busy || !canManage}
                              onChange={(e) => {
                                setSpecialDrafts((prev) => ({ ...prev, [employee.id]: { start: e.target.value, end } }));
                                setSpecialConfirm((prev) => ({ ...prev, [employee.id]: false }));
                              }} />
                          </div>
                          <div className="space-y-0.5 min-w-0">
                            <Label className="text-[11px] text-muted-foreground">Saída especial</Label>
                            <Input type="time" value={end} disabled={busy || !canManage}
                              onChange={(e) => {
                                setSpecialDrafts((prev) => ({ ...prev, [employee.id]: { start, end: e.target.value } }));
                                setSpecialConfirm((prev) => ({ ...prev, [employee.id]: false }));
                              }} />
                          </div>
                        </div>
                        {check?.error && <p className="text-[11px] text-destructive break-words">{check.error}</p>}
                        {check?.warning && (
                          <p className="text-[11px] text-amber-600 break-words">
                            {check.warning}
                            {specialConfirm[employee.id] ? " Toque em Salvar de novo para confirmar." : ""}
                          </p>
                        )}
                        <div className="flex flex-wrap gap-2">
                          <Button size="sm" disabled={busy || !canManage || specialReady === false || !start || !end || !!check?.error}
                            onClick={() => saveSpecialShift(employee)}>
                            {busy
                              ? <><Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> Salvando...</>
                              : check?.warning && specialConfirm[employee.id]
                                ? "Confirmar carga diferente e salvar"
                                : "Salvar horário especial"}
                          </Button>
                          {current && (
                            <Button size="sm" variant="outline" disabled={busy || !canManage}
                              onClick={() => removeSpecialShift(employee)}>
                              <Trash2 className="w-3.5 h-3.5 mr-1" /> Remover (volta ao setor)
                            </Button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {sectorError && (
              <p className="text-sm text-destructive flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 shrink-0" /> {sectorError}
              </p>
            )}
            <div className="flex justify-end">
              <Button onClick={saveSectorConfig} disabled={savingConfig || !canManage || !dbReady || !!sectorError} title={sectorError ?? undefined}>
                {savingConfig
                  ? <><Loader2 className="w-4 h-4 mr-1 animate-spin" /> Salvando...</>
                  : <><Save className="w-4 h-4 mr-1" /> Salvar configuração do setor</>}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* 3. Gerar escala */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Sparkles className="w-4 h-4" /> Gerar escala do setor
          </CardTitle>
          <CardDescription>
            Gera primeiro uma <strong>prévia sem gravar nada</strong> — matriz,
            relatório e comparação com a anterior. Só o confirmar salva como
            rascunho na lista abaixo; a aprovação segue o fluxo de sempre e
            nenhuma escala vigente é apagada.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {activeSectors.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Nenhum setor ativo ainda. Configure um setor acima, deixe
              &ldquo;Setor ativo na nova escala&rdquo; ligado e salve — aí ele
              aparece aqui para gerar.
            </p>
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
                <div className="space-y-1 sm:col-span-2 md:col-span-1 min-w-0">
                  <Label>Setor</Label>
                  <Select value={genSectorId} onValueChange={setGenSectorId}>
                    <SelectTrigger><SelectValue placeholder="Escolha o setor" /></SelectTrigger>
                    <SelectContent>
                      {activeSectors.map((s) => (
                        <SelectItem key={s.id} value={s.id}>
                          {s.name} ({savedConfigs[s.id]?.model})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>Período — início</Label>
                  <Input type="date" value={periodStart}
                    onChange={(e) => setPeriodStart(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label>Período — fim</Label>
                  <Input type="date" value={periodEnd}
                    onChange={(e) => setPeriodEnd(e.target.value)} />
                </div>
                <div className="space-y-1 sm:col-span-2 md:col-span-1 min-w-0">
                  <Label>Modo</Label>
                  <Select value={genMode} onValueChange={(v) => setGenMode(v as GenerationMode)}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">Gerar novo (otimizar)</SelectItem>
                      <SelectItem value="repeat_previous">Repetir ciclo anterior</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                {genMode === "repeat_previous"
                  ? "Repetir mantém a fase e o turno de cada um (a escala continua de onde parou), reaplica ausências/férias do novo período e lista quem entrou ou saiu. Edições manuais e folgas extras do período passado não são copiadas."
                  : "Gerar novo distribui as fases respeitando os limites de folga e a regra de domingo, mantendo a fase de quem já tem quando dá."}
                {" "}A prévia usa a configuração <strong>salva</strong> do setor.
              </p>
              {transitionsReady === false && (
                <div className="flex gap-2 border border-amber-500/40 bg-amber-500/10 rounded-md p-3 text-sm break-words">
                  <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0" />
                  <p className="break-words min-w-0">
                    A vigência da troca de setor ainda não está no banco (migration 2306):
                    quem mudou de setor entra na geração pelo vínculo atual, sem a espera
                    do fim do ciclo. A trava de dia duplicado continua valendo.
                  </p>
                </div>
              )}
              {transitions
                .filter((t) => t.toSectorId === genSectorId && t.effectiveDate > today)
                .map((t) => {
                  const who = employees.find((e) => e.id === t.employeeId)?.name ?? "Funcionário";
                  const sectorName = sectors.find((sec) => sec.id === genSectorId)?.name ?? "setor";
                  return (
                    <div key={t.employeeId} className="flex gap-2 border border-border bg-muted/40 rounded-md p-3 text-sm">
                      <Info className="w-5 h-5 text-muted-foreground shrink-0" />
                      <p className="break-words min-w-0">{transitionNotice(who, sectorName, t.effectiveDate, today)}</p>
                    </div>
                  );
                })}
              {conflict && (
                <div className="flex gap-2 border border-destructive/50 bg-destructive/10 rounded-md p-3 text-sm">
                  <XCircle className="w-5 h-5 text-destructive shrink-0" />
                  <p className="break-words min-w-0">{conflict}</p>
                </div>
              )}
              <div className="flex justify-end">
                <Button onClick={generatePreview} disabled={generating || !genSectorId}>
                  {generating
                    ? <><Loader2 className="w-4 h-4 mr-1 animate-spin" /> Gerando...</>
                    : <><Sparkles className="w-4 h-4 mr-1" /> Gerar prévia</>}
                </Button>
              </div>
              {renderPreview()}
            </>
          )}
        </CardContent>
      </Card>

      <p className="text-xs text-muted-foreground">
        Modelos antigos (templates e ciclo) viraram somente leitura: as escalas
        já criadas continuam na lista abaixo valendo até o período acabar, e
        escala nova nasce por setor, aqui. Autônomo continua na aba Autônomos,
        fora do 5x2/12x36.
      </p>
    </div>
  );
}
