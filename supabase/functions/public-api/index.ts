// =============================================================================
// PUBLIC REST API — Zailom Booking (v1)
//
// URL base (produção): https://api-booking.zailom.com/v1/...
// Roteamento interno : https://<supabase>.functions.supabase.co/public-api/v1/...
//
// Autenticação:
//   Header: `Authorization: Bearer zlm_<key>` ou `x-api-key: zlm_<key>`
//   A key é resolvida via RPC `resolve_api_key(sha256)` para a company vinculada.
//
// Princípio arquitetural: esta função é APENAS um transporte HTTP.
// Toda regra de negócio (disponibilidade, escalas, conflitos, pagamentos,
// reagendamento) é executada pelas RPCs/tabelas EXISTENTES do Booking:
//   - get_available_slots  (SSOT de horários)
//   - is_slot_available    (gate único de escrita)
//   - list_available_dates (dias com pelo menos 1 slot)
//   - client_reschedule_booking
//   - notify-booking-change (edge function)
//
// NÃO duplicamos validações — apenas roteamos entrada/saída em JSON.
// =============================================================================

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient as createSupabaseClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { zailomPayConfigFromEnv } from "../_shared/zailom-pay.ts";
import { cancelBookingWithRefund } from "../_shared/booking-cancel.ts";
import { refundZailomPayCharge } from "../_shared/zailom-pay.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-api-key",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
};

// Fire-and-forget dispatch para notify-booking-event (WhatsApp).
function fireBookingNotification(bookingId: string, eventKey: string) {
  try {
    const base = Deno.env.get("SUPABASE_URL") ?? "";
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!base || !key || !bookingId) return;
    fetch(`${base}/functions/v1/notify-booking-event`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${key}` },
      body: JSON.stringify({ booking_id: bookingId, event_key: eventKey }),
    }).catch((e) => console.error("[fireBookingNotification]", e?.message ?? e));
  } catch (e) { console.error("[fireBookingNotification]", e); }
}

// ─── util ────────────────────────────────────────────────────────────────────

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const err = (message: string, status = 400, extra?: Record<string, unknown>) =>
  json({ error: message, ...(extra ?? {}) }, status);

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function normalizePhone(raw: string): string {
  return String(raw ?? "").replace(/\D+/g, "");
}

function normalizeTime(v: string | number | null | undefined): string | null {
  if (!v) return null;
  const s = String(v).trim();
  const loosePlain = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (loosePlain?.[1] && loosePlain?.[2]) {
    const hour = Number(loosePlain[1]);
    const minute = Number(loosePlain[2]);
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return `${String(hour).padStart(2, "0")}:${loosePlain[2]}`;
    }
  }
  // Para entrada de API de agendamento, um datetime vindo de automação deve ser
  // tratado como relógio local informado no texto, não convertido pela timezone
  // do runtime. Ex.: "2026-07-15T08:00:00Z" representa 08:00 escolhido no bot.
  const iso = s.match(/T(\d{2}:\d{2})(?::\d{2})?/);
  if (iso?.[1]) return iso[1];
  const zonedIso = s.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/);
  if (zonedIso) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) {
      return new Intl.DateTimeFormat("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
        timeZone: "America/Sao_Paulo",
      }).format(d);
    }
  }
  const plain = s.match(/^(\d{2}:\d{2})(?::\d{2})?/);
  return plain?.[1] ?? null;
}

function normalizeDate(v: string | number | null | undefined): string | null {
  if (!v) return null;
  const s = String(v).trim();
  const isoWithTime = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})T/);
  const isoDate = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  const brDate = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/);
  const m = isoWithTime ?? isoDate;
  const [, year, month, day] = m ?? [];
  const brYear = brDate?.[3]
    ? String(Number(brDate[3]) < 100 ? 2000 + Number(brDate[3]) : Number(brDate[3]))
    : null;
  const normalized = brDate
    ? { year: brYear, month: brDate[2].padStart(2, "0"), day: brDate[1].padStart(2, "0") }
    : year && month && day
      ? { year, month: month.padStart(2, "0"), day: day.padStart(2, "0") }
      : null;
  if (!normalized) return null;
  const date = new Date(Date.UTC(Number(normalized.year), Number(normalized.month) - 1, Number(normalized.day)));
  if (
    date.getUTCFullYear() !== Number(normalized.year) ||
    date.getUTCMonth() !== Number(normalized.month) - 1 ||
    date.getUTCDate() !== Number(normalized.day)
  ) {
    return null;
  }
  return `${normalized.year}-${normalized.month}-${normalized.day}`;
}

function firstObject(...values: unknown[]): Record<string, unknown> | null {
  for (const value of values) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  }
  return null;
}

function unwrapBookingBody(body: unknown): Record<string, unknown> {
  const root = firstObject(body) ?? {};
  const nested = firstObject(root.booking, root.agendamento, root.reservation, root.payload, root.data);
  if (!nested) return root;

  // Bots/HTTP tools often wrap the intended payload in `data`/`payload`, or keep
  // a stale previous API response there. Merge defensively: scalar root fields
  // override nested fields, but object wrappers never overwrite a nested
  // Portuguese `data: "YYYY-MM-DD"` field.
  const rootScalars = Object.fromEntries(
    Object.entries(root).filter(([, value]) => {
      return value === null || typeof value !== "object" || Array.isArray(value);
    }),
  );
  const merged = { ...nested, ...rootScalars };

  const rootDateKey = [
    "booking_date",
    "data",
    "data_agendamento",
    "appointment_date",
    "selected_date",
    "selectedDate",
    "date",
  ].find((key) => rootScalars[key] !== undefined && rootScalars[key] !== null && String(rootScalars[key]).trim() !== "");

  const rootTimeKey = [
    "booking_time",
    "horario_agendamento",
    "horario",
    "horário",
    "hora",
    "appointment_time",
    "selected_time",
    "selectedTime",
    "time",
    "slot",
  ].find((key) => rootScalars[key] !== undefined && rootScalars[key] !== null && String(rootScalars[key]).trim() !== "");

  if (rootDateKey) merged.booking_date = rootScalars[rootDateKey];
  if (rootTimeKey) merged.booking_time = rootScalars[rootTimeKey];

  return merged;
}

const BOOKING_DATE_KEYS = [
  "booking_date",
  "data",
  "data_agendamento",
  "appointment_date",
  "selected_date",
  "selectedDate",
  "date",
];

const BOOKING_TIME_KEYS = [
  "booking_time",
  "horario_agendamento",
  "horario",
  "horário",
  "hora",
  "appointment_time",
  "selected_time",
  "selectedTime",
  "time",
  "slot",
];

function getBookingClockTime(body: Record<string, unknown>): string | null {
  // Campos literais vindos do bot são a fonte de verdade. start_time é apenas
  // compatibilidade legada para "HH:mm" e não aceita timestamp ISO silencioso.
  for (const key of BOOKING_TIME_KEYS) {
    const normalizedLiteral = normalizeTime(body[key] as string | number | null | undefined);
    if (normalizedLiteral) return normalizedLiteral;
  }

  const legacyStartTime = body.start_time;
  if (legacyStartTime && !String(legacyStartTime).includes("T")) {
    return normalizeTime(legacyStartTime as string | number | null | undefined);
  }
  return null;
}

function getBookingDate(body: Record<string, unknown>): string | null {
  for (const key of BOOKING_DATE_KEYS) {
    const normalizedDate = normalizeDate(body[key] as string | number | null | undefined);
    if (normalizedDate) return normalizedDate;
  }
  return null;
}

function getExplicitBookingClockTime(body: Record<string, unknown>): string | null {
  for (const key of BOOKING_TIME_KEYS) {
    const normalizedTime = normalizeTime(body[key] as string | number | null | undefined);
    if (normalizedTime) return normalizedTime;
  }
  return null;
}

function validateBookingInputConsistency(body: Record<string, unknown>): string | null {
  const startTimeRaw = body.start_time;
  if (!startTimeRaw || !String(startTimeRaw).includes("T")) return null;

  const explicitDate = getBookingDate(body);
  const explicitTime = getExplicitBookingClockTime(body);
  const startDate = normalizeDate(startTimeRaw as string | number | null | undefined);
  const startClock = normalizeTime(startTimeRaw as string | number | null | undefined);

  if (!explicitDate || !explicitTime) {
    return "timestamp ISO em start_time não é aceito como fonte do agendamento. Envie booking_date/data e booking_time/horario explicitamente.";
  }

  if (explicitDate && startDate && explicitDate !== startDate) {
    return `booking_date (${explicitDate}) diverge de start_time (${startDate}). Envie booking_date + booking_time como fonte única, ou corrija start_time.`;
  }
  if (explicitTime && startClock && explicitTime !== startClock) {
    return `booking_time (${explicitTime}) diverge de start_time (${startClock}). Envie booking_date + booking_time como fonte única, ou corrija start_time.`;
  }
  return null;
}

function rowsContainSlot(
  rows: Array<{ slot: string | null; reason: string | null }> | null | undefined,
  startTime: string,
): { available: boolean; slots: string[]; reason: string | null } {
  const slots = (rows ?? [])
    .filter((row) => row.slot)
    .map((row) => String(row.slot).slice(0, 5));

  return {
    available: slots.includes(startTime),
    slots,
    reason: slots.length ? null : rows?.[0]?.reason ?? "no_slots",
  };
}

// ─── auth ────────────────────────────────────────────────────────────────────

interface ApiCtx {
  sb: SupabaseClient;
  companyId: string;
  scopes: string[];
}

async function authenticate(req: Request, sb: SupabaseClient): Promise<ApiCtx | Response> {
  const hdr = req.headers.get("authorization") ?? "";
  const raw =
    (hdr.toLowerCase().startsWith("bearer ") ? hdr.slice(7) : "") ||
    req.headers.get("x-api-key") ||
    "";
  if (!raw) return err("Missing API key. Provide `Authorization: Bearer <key>` or `x-api-key`.", 401);

  const hash = await sha256Hex(raw);
  const { data, error } = await sb.rpc("resolve_api_key", { p_hash: hash });
  if (error) return err("auth_error", 500, { detail: error.message });
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.company_id) return err("Invalid or revoked API key.", 401);
  return { sb, companyId: row.company_id, scopes: row.scopes ?? ["read", "write"] };
}

function requireScope(ctx: ApiCtx, scope: "read" | "write"): Response | null {
  return ctx.scopes.includes(scope) ? null : err(`API key missing scope: ${scope}`, 403);
}

// ─── router ──────────────────────────────────────────────────────────────────
//
// Todos os handlers recebem (ctx, req, params) e retornam Response.
// Rotas são casadas por método + template com `:param`.

type Handler = (ctx: ApiCtx, req: Request, params: Record<string, string>) => Promise<Response>;
interface Route { method: string; pattern: string; handler: Handler; scope: "read" | "write" }

function match(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/").filter(Boolean);
  const s = path.split("/").filter(Boolean);
  if (p.length !== s.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(":")) {
      const name = p[i].slice(1);
      const value = decodeURIComponent(s[i]);
      out[name] = value;
      // Keep legacy handler aliases while the router and public contract use
      // explicit semantic names. This avoids changing business handlers.
      if (name.endsWith("_id")) out.id = value;
      if (name === "client_id") out.clientId = value;
    }
    else if (p[i] !== s[i]) return null;
  }
  return out;
}


// ─── oferta (serviço OU combo) ─────────────────────────────────────────────
// Contrato preservado: service_id aceita o id do serviço ou "combo:<id>"
// (como GET /services devolve); combo_id é aceito como alternativa explícita.
// Combo: disponibilidade pelo 1º item, duração = soma atual dos itens,
// preço = preço do combo, profissional precisa executar TODOS os itens.
interface Offering {
  kind: "service" | "combo";
  service_id: string | null;
  combo_id: string | null;
  availability_service_id: string;
  item_service_ids: string[];
  name: string;
  description: string | null;
  price: number;
  duration_minutes: number;
  is_active: boolean;
  image_url: string | null;
  items: any[];
}
function parseOfferingInput(serviceId: unknown, comboId: unknown): { service_id: string | null; combo_id: string | null } {
  const combo = comboId ? String(comboId).replace(/^combo:/, "").trim() : "";
  const service = serviceId ? String(serviceId).trim() : "";
  if (combo) return { service_id: null, combo_id: combo };
  if (service.startsWith("combo:")) return { service_id: null, combo_id: service.slice(6) };
  return { service_id: service || null, combo_id: null };
}
async function resolveOffering(ctx: ApiCtx, serviceId: unknown, comboId?: unknown, requireActive = false): Promise<{ offering: Offering } | { response: Response }> {
  const parsed = parseOfferingInput(serviceId, comboId);
  if (parsed.combo_id) {
    const { data: combo, error } = await ctx.sb.from("service_combos")
      .select("id, name, description, price, original_total_price, total_duration_minutes, is_active, image_url, items:service_combo_items(*)")
      .eq("company_id", ctx.companyId).eq("id", parsed.combo_id).maybeSingle();
    if (error) return { response: err(error.message, 500) };
    if (!combo || (requireActive && !combo.is_active)) return { response: err("Service not found", 404) };
    const items = [...(combo.items ?? [])].sort((a: any, b: any) => (a.sort_order ?? a.position ?? 0) - (b.sort_order ?? b.position ?? 0));
    const itemIds = items.map((i: any) => i.service_id).filter(Boolean);
    if (!itemIds.length) return { response: err("Combo sem serviços", 422, { code: "combo_without_items" }) };
    const { data: svcs } = await ctx.sb.from("services").select("id, duration_minutes")
      .eq("company_id", ctx.companyId).in("id", itemIds);
    const dur = new Map((svcs ?? []).map((x: any) => [x.id, Number(x.duration_minutes) || 0]));
    const duration = itemIds.reduce((sum: number, id: string) => sum + (dur.get(id) || 0), 0) || Number(combo.total_duration_minutes) || 0;
    if (!(duration > 0)) return { response: err("Combo sem duração válida", 422, { code: "combo_without_duration" }) };
    return { offering: { kind: "combo", service_id: null, combo_id: combo.id, availability_service_id: itemIds[0],
      item_service_ids: itemIds, name: combo.name, description: combo.description ?? null,
      price: Number(combo.price ?? 0), duration_minutes: duration, is_active: combo.is_active,
      image_url: combo.image_url ?? null, items } };
  }
  if (!parsed.service_id) return { response: err("service_id is required", 400) };
  const { data: svc, error } = await ctx.sb.from("services")
    .select("id, name, description, price, duration_minutes, is_active, image_url")
    .eq("company_id", ctx.companyId).eq("id", parsed.service_id).maybeSingle();
  if (error) return { response: err(error.message, 500) };
  if (!svc || (requireActive && !svc.is_active)) return { response: err("Service not found", 404) };
  return { offering: { kind: "service", service_id: svc.id, combo_id: null, availability_service_id: svc.id,
    item_service_ids: [svc.id], name: svc.name, description: svc.description ?? null,
    price: Number(svc.price ?? 0), duration_minutes: Number(svc.duration_minutes) || 0,
    is_active: svc.is_active, image_url: svc.image_url ?? null, items: [] } };
}
const offeringPublic = (o: Offering) => ({
  id: o.kind === "combo" ? `combo:${o.combo_id}` : o.service_id,
  service_id: o.service_id, combo_id: o.combo_id, name: o.name, description: o.description,
  price: o.price, duration_minutes: o.duration_minutes, is_active: o.is_active,
  image_url: o.image_url, type: o.kind, service_type: o.kind, items: o.items,
});
async function eligibleEmployeeIds(ctx: ApiCtx, offering: Offering): Promise<string[]> {
  const { data: links, error } = await ctx.sb.from("employee_services")
    .select("employee_id, service_id").in("service_id", offering.item_service_ids);
  if (error) throw error;
  const counts = new Map<string, Set<string>>();
  for (const r of links ?? []) {
    if (!counts.has(r.employee_id)) counts.set(r.employee_id, new Set());
    counts.get(r.employee_id)!.add(r.service_id);
  }
  return [...counts.entries()].filter(([, set]) => offering.item_service_ids.every((id) => set.has(id))).map(([id]) => id);
}
// Cliente vê só indisponível genérico, sem motivo interno da empresa.
const bookingGate = async (ctx: any) => {
  const { data } = await ctx.sb.rpc("public_booking_gate", { _company_id: ctx.companyId });
  return data && data.allowed === false ? data : null;
};
const gateResponse = (gate: any) => err(gate.message ?? "Não temos datas disponíveis no momento.", 409,
  { code: "booking_unavailable", reason: gate.reason ?? "booking_unavailable" });
// Slots do 1º item filtrados pela duração inteira (combo) contra
// agendamentos ativos e holds ativos do profissional.
async function filterSlotsByDuration(ctx: ApiCtx, employeeId: string, date: string, slots: string[], duration: number, ignoreBookingId?: string): Promise<string[]> {
  if (!slots.length || !(duration > 0)) return slots;
  const dayStart = new Date(`${date}T00:00:00-03:00`).getTime();
  const dayEnd = dayStart + 36 * 3600_000;
  const [{ data: bookings }, { data: holds }] = await Promise.all([
    ctx.sb.from("bookings").select("id, start_time, end_time, booking_status")
      .eq("company_id", ctx.companyId).eq("employee_id", employeeId)
      .lt("start_time", new Date(dayEnd).toISOString()).gt("end_time", new Date(dayStart).toISOString())
      .not("booking_status", "in", "(cancelled,rejected,no_show)"),
    ctx.sb.from("booking_slot_holds").select("id, start_time, end_time, status, expires_at")
      .eq("company_id", ctx.companyId).eq("employee_id", employeeId).eq("status", "active")
      .gt("expires_at", new Date().toISOString())
      .lt("start_time", new Date(dayEnd).toISOString()).gt("end_time", new Date(dayStart).toISOString()),
  ]);
  const busy = [...(bookings ?? []).filter((b: any) => b.id !== ignoreBookingId), ...(holds ?? [])]
    .map((b: any) => [new Date(b.start_time).getTime(), new Date(b.end_time).getTime()] as const)
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a);
  return slots.filter((slot) => {
    const start = new Date(`${date}T${slot}:00-03:00`).getTime();
    const end = start + duration * 60000;
    return !busy.some(([a, b]) => start < b && end > a);
  });
}
async function slotsForOffering(ctx: ApiCtx, employeeId: string, offering: Offering, date: string, ignoreBookingId?: string) {
  const { data, error } = await ctx.sb.rpc("get_available_slots", {
    p_company: ctx.companyId, p_employee: employeeId, p_service: offering.availability_service_id, p_date: date,
  });
  if (error) return { error };
  const rows = (data ?? []) as Array<{ slot: string | null; reason: string | null }>;
  const raw = rows.filter((r) => r.slot).map((r) => String(r.slot).slice(0, 5));
  const slots = await filterSlotsByDuration(ctx, employeeId, date, raw, offering.duration_minutes, ignoreBookingId);
  return { slots, reason: slots.length ? null : rows[0]?.reason ?? "no_slots" };
}

// =============================================================================
// SERVIÇOS
// =============================================================================

const listServices: Handler = async (ctx) => {
  const { data: services, error: servicesError } = await ctx.sb
    .from("services")
    .select("id, name, description, price, duration_minutes, is_active, image_url")
    .eq("company_id", ctx.companyId)
    .eq("is_active", true)
    .order("name");

  if (servicesError) return err(servicesError.message, 500);

  const { data: combos, error: combosError } = await ctx.sb
    .from("service_combos")
    .select("id, name, description, price, original_total_price, total_duration_minutes, is_active, image_url, items:service_combo_items(*)")
    .eq("company_id", ctx.companyId)
    .eq("is_active", true)
    .order("name");

  if (combosError) return err(combosError.message, 500);

  const serviceData = (services ?? []).map((service) => ({
    ...service,
    type: "service",
    service_type: "service",
  }));

  const durationByServiceId = new Map((services ?? []).map((s: any) => [s.id, Number(s.duration_minutes) || 0]));
  const comboData = (combos ?? []).map((combo: any) => ({
    id: `combo:${combo.id}`,
    combo_id: combo.id,
    name: combo.name,
    description: combo.description ?? null,
    price: combo.price ?? 0,
    original_total_price: combo.original_total_price ?? null,
    // Duração do combo é a soma atual dos serviços; o gravado é só reserva.
    duration_minutes: (combo.items ?? []).reduce(
      (sum: number, item: any) => sum + (durationByServiceId.get(item.service_id) || 0), 0,
    ) || combo.total_duration_minutes || 0,
    is_active: combo.is_active,
    image_url: combo.image_url ?? null,
    type: "combo",
    service_type: "combo",
    items: combo.items ?? [],
  }));

  return json({ data: [...serviceData, ...comboData] });
};

const getService: Handler = async (ctx, _req, { id }) => {
  const r = await resolveOffering(ctx, id);
  if ("response" in r) return r.response;
  return json({ data: offeringPublic(r.offering) });
};

const getServiceDuration: Handler = async (ctx, _req, { id }) => {
  const r = await resolveOffering(ctx, id);
  if ("response" in r) return r.response;
  return json({ duration_minutes: r.offering.duration_minutes });
};

const getServicePrice: Handler = async (ctx, _req, { id }) => {
  const r = await resolveOffering(ctx, id);
  if ("response" in r) return r.response;
  return json({ price: r.offering.price });
};

// Profissional só é oferecido para agendar com dia real de slot na
// janela (escala aprovada do fixo/dono ou disponibilidade do autônomo).
const filterBookable = async (ctx: any, rows: any[], serviceId: string) => {
  const today = new Date();
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  const to = new Date(today.getTime() + 30 * 86400_000);
  const checked = await Promise.all((rows ?? []).map(async (row: any) => {
    const { data, error } = await ctx.sb.rpc("list_available_dates", {
      p_company: ctx.companyId, p_employee: row.id, p_service: serviceId,
      p_from: fmt(today), p_to: fmt(to),
    });
    return !error && (data ?? []).length > 0 ? row : null;
  }));
  return checked.filter(Boolean);
};

const getServiceEmployees: Handler = async (ctx, _req, { id }) => {
  const r = await resolveOffering(ctx, id, undefined, true);
  if ("response" in r) return r.response;
  const ids = await eligibleEmployeeIds(ctx, r.offering);
  if (!ids.length) return json({ data: [] });
  const { data, error } = await ctx.sb.from("employees")
    .select("id, name, avatar_url, role").eq("company_id", ctx.companyId)
    .eq("is_active", true).neq("admission_status", "pending_admission")
    .eq("performs_client_service", true).in("id", ids);
  if (error) return err(error.message, 500);
  return json({ data: await filterBookable(ctx, data ?? [], r.offering.availability_service_id) });
};

// =============================================================================
// COLABORADORES
// =============================================================================

const listEmployees: Handler = async (ctx, req) => {
  const url = new URL(req.url);
  const serviceId = url.searchParams.get("service_id");
  const comboId = url.searchParams.get("combo_id");
  let q = ctx.sb
    .from("employees")
    .select("id, name, avatar_url, role, is_active, performs_client_service")
    .eq("company_id", ctx.companyId)
    .eq("is_active", true)
    .neq("admission_status", "pending_admission");
  let offering: Offering | null = null;
  if (serviceId || comboId) {
    const r = await resolveOffering(ctx, serviceId, comboId, true);
    if ("response" in r) return r.response;
    offering = r.offering;
    const ids = await eligibleEmployeeIds(ctx, offering);
    if (!ids.length) return json({ data: [] });
    q = q.in("id", ids);
  }
  const { data, error } = await q.order("name");
  if (error) return err(error.message, 500);
  if (offering) {
    const bookable = await filterBookable(ctx, (data ?? []).filter((r: any) => r.performs_client_service !== false), offering.availability_service_id);
    return json({ data: bookable });
  }
  return json({ data });
};

const getEmployee: Handler = async (ctx, _req, { id }) => {
  const { data, error } = await ctx.sb
    .from("employees")
    .select("id, name, avatar_url, role, is_active, employee_type")
    .eq("company_id", ctx.companyId)
    .eq("id", id)
    .maybeSingle();
  if (error) return err(error.message, 500);
  if (!data) return err("Employee not found", 404);
  return json({ data });
};

// Agenda ocupada (bookings ativos) num intervalo
const getEmployeeBusy: Handler = async (ctx, req, { id }) => {
  const url = new URL(req.url);
  // Contrato canônico: date_init/date_end. from/to seguem aceitos para compatibilidade.
  const from = url.searchParams.get("date_init") ?? url.searchParams.get("from");
  const to = url.searchParams.get("date_end") ?? url.searchParams.get("to");
  if (!from || !to) return err("Query params required: date_init, date_end (YYYY-MM-DD).", 400);
  const { data, error } = await ctx.sb
    .from("bookings")
    .select("id, booking_date, start_time, end_time, duration_minutes, service_id, booking_status")
    .eq("company_id", ctx.companyId)
    .eq("employee_id", id)
    .gte("booking_date", from)
    .lte("booking_date", to)
    .not("booking_status", "in", "(cancelled,rejected,no_show)") // enum sem "canceled"
    .order("booking_date")
    .order("start_time");
  if (error) return err(error.message, 500);
  return json({ data });
};

// =============================================================================
// DISPONIBILIDADE — 100% SSOT (RPCs existentes)
// =============================================================================


// Dias disponíveis num intervalo (default: próximos 30 dias).
const availabilityDates: Handler = async (ctx, req) => {
  const url = new URL(req.url);
  const employee_id = url.searchParams.get("employee_id");
  const service_id = url.searchParams.get("service_id");
  const combo_id = url.searchParams.get("combo_id");
  const from = url.searchParams.get("date_init") ?? url.searchParams.get("from");
  const to = url.searchParams.get("date_end") ?? url.searchParams.get("to");
  if (!employee_id || (!service_id && !combo_id)) return err("employee_id and service_id are required", 400);
  const gate = await bookingGate(ctx);
  if (gate) return json({ data: [], reason: gate.reason, message: gate.message });
  const r = await resolveOffering(ctx, service_id, combo_id, true);
  if ("response" in r) return r.response;
  const today = new Date();
  const fromD = normalizeDate(from) ?? today.toISOString().slice(0, 10);
  const toD = normalizeDate(to) ?? new Date(today.getTime() + 30 * 86400_000).toISOString().slice(0, 10);
  const { data, error } = await ctx.sb.rpc("list_available_dates", {
    p_company: ctx.companyId, p_employee: employee_id,
    p_service: r.offering.availability_service_id, p_from: fromD, p_to: toD,
  });
  if (error) return err(error.message, 500);
  let dates = ((data ?? []) as any[]).map((x) => typeof x === "string" ? x : x.date).filter(Boolean);
  if (r.offering.kind === "combo") {
    const checked = await Promise.all(dates.slice(0, 62).map(async (d: string) => {
      const day = String(d).slice(0, 10);
      const res = await slotsForOffering(ctx, employee_id, r.offering, day);
      return res.slots?.length ? d : null;
    }));
    dates = checked.filter(Boolean);
  }
  return json({ data: dates });
};

const availabilitySlots: Handler = async (ctx, req) => {
  const url = new URL(req.url);
  const employee_id = url.searchParams.get("employee_id");
  const service_id = url.searchParams.get("service_id");
  const combo_id = url.searchParams.get("combo_id");
  const date = normalizeDate(url.searchParams.get("date"));
  if (!employee_id || (!service_id && !combo_id) || !date) return err("employee_id, service_id, date required", 400);
  const gate = await bookingGate(ctx);
  if (gate) return json({ slots: [], reason: gate.reason, message: gate.message });
  const r = await resolveOffering(ctx, service_id, combo_id, true);
  if ("response" in r) return r.response;
  const res = await slotsForOffering(ctx, employee_id, r.offering, date);
  if (res.error) return err(res.error.message, 500);
  return json({ slots: res.slots, reason: res.reason });
};

const availabilityNext: Handler = async (ctx, req) => {
  const url = new URL(req.url);
  const employee_id = url.searchParams.get("employee_id");
  const service_id = url.searchParams.get("service_id");
  const combo_id = url.searchParams.get("combo_id");
  if (!employee_id || (!service_id && !combo_id)) return err("employee_id, service_id required", 400);
  const gate = await bookingGate(ctx);
  if (gate) return json({ date: null, time: null, reason: gate.reason, message: gate.message });
  const r = await resolveOffering(ctx, service_id, combo_id, true);
  if ("response" in r) return r.response;
  const start = new Date();
  const end = new Date(start.getTime() + 60 * 86400_000);
  const { data, error } = await ctx.sb.rpc("list_available_dates", {
    p_company: ctx.companyId, p_employee: employee_id,
    p_service: r.offering.availability_service_id,
    p_from: start.toISOString().slice(0, 10), p_to: end.toISOString().slice(0, 10),
  });
  if (error) return err(error.message, 500);
  const dates = ((data ?? []) as any[]).map((x) => x.date ?? x).filter(Boolean);
  for (const d of dates) {
    const day = typeof d === "string" ? d.slice(0, 10) : new Date(d).toISOString().slice(0, 10);
    const res = await slotsForOffering(ctx, employee_id, r.offering, day);
    if (res.slots?.length) return json({ date: day, time: res.slots[0] });
  }
  return json({ date: null, time: null, reason: "no_availability_in_window" });
};

// =============================================================================
// CLIENTES
// =============================================================================

const findClientByPhone: Handler = async (ctx, req) => {
  const url = new URL(req.url);
  const phone = normalizePhone(url.searchParams.get("phone") ?? "");
  if (!phone) return err("phone is required", 400);
  const { data, error } = await ctx.sb
    .from("clients")
    .select("id, name, email, phone, cpf, created_at")
    .eq("company_id", ctx.companyId)
    .ilike("phone", `%${phone}%`)
    .maybeSingle();
  if (error) return err(error.message, 500);
  const client = data ? { ...data, tax_id: data.cpf ?? null } : null;
  return json({ data: client });
};

const createClient: Handler = async (ctx, req) => {
  const body = await req.json().catch(() => ({}));
  const name = String(body.name ?? "").trim();
  const phone = normalizePhone(body.phone ?? "");
  const email = body.email ? String(body.email).trim().toLowerCase() : null;
  const cpfInput = body.cpf ?? body.cpf_cnpj ?? body.tax_id;
  const cpf = cpfInput ? normalizePhone(cpfInput) : null;
  if (!name || !phone) return err("name and phone are required", 400);

  const { data: existing, error: existingError } = await ctx.sb
    .from("clients")
    .select("id, name, email, phone, cpf")
    .eq("company_id", ctx.companyId)
    .ilike("phone", phone)
    .maybeSingle();

  if (existingError) return err(existingError.message, 500);
  // POST é idempotente por telefone: se o cliente já existe, devolve seus dados
  // para que integrações possam reutilizá-lo sem interromper o fluxo com HTTP 409.
  if (existing) return json({ data: { ...existing, tax_id: existing.cpf ?? null }, existing: true }, 200);

  const { data, error } = await ctx.sb
    .from("clients")
    .insert({ company_id: ctx.companyId, name, phone, email, ...(cpf ? { cpf } : {}) })
    .select("id, name, email, phone, cpf")
    .single();
  if (error) return err(error.message, 500);
  return json({ data: { ...data, tax_id: data.cpf ?? null }, existing: false }, 201);
};

const updateClient: Handler = async (ctx, req, { clientId }) => {
  const body = await req.json().catch(() => ({}));
  const updates: Record<string, unknown> = {};

  if (body.name !== undefined) {
    const name = String(body.name ?? "").trim();
    if (!name) return err("name cannot be empty", 400);
    updates.name = name;
  }

  if (body.phone !== undefined) {
    const phone = normalizePhone(body.phone ?? "");
    if (!phone) return err("phone cannot be empty", 400);

    const { data: duplicate, error: duplicateError } = await ctx.sb
      .from("clients")
      .select("id")
      .eq("company_id", ctx.companyId)
      .ilike("phone", phone)
      .neq("id", clientId)
      .maybeSingle();

    if (duplicateError) return err(duplicateError.message, 500);
    if (duplicate?.id) return err("Another client already exists for this phone", 409, { client_id: duplicate.id });

    updates.phone = phone;
  }

  if (body.email !== undefined) {
    updates.email = body.email ? String(body.email).trim().toLowerCase() : null;
  }

  if (body.cpf !== undefined || body.cpf_cnpj !== undefined || body.tax_id !== undefined) {
    const rawCpf = body.cpf ?? body.cpf_cnpj ?? body.tax_id;
    updates.cpf = rawCpf ? normalizePhone(rawCpf) : null;
  }

  if (!Object.keys(updates).length) {
    return err("At least one field is required: name, phone, email, cpf/tax_id", 400);
  }

  const { data, error } = await ctx.sb
    .from("clients")
    .update(updates)
    .eq("company_id", ctx.companyId)
    .eq("id", clientId)
    .select("id, name, email, phone, cpf")
    .maybeSingle();

  if (error) return err(error.message, 500);
  if (!data) return err("Client not found", 404);
  return json({ data: { ...data, tax_id: data.cpf ?? null } });
};

// =============================================================================
// AGENDAMENTOS — usam is_slot_available (gate único) + tabelas existentes
// =============================================================================

// POST /bookings = agendamento direto (pagar no local / sem checkout
// online). Pagamento online NÃO nasce aqui: é hold -> POST /payments ->
// pago -> complete, igual à landing. Preço/duração/status derivados do
// banco; price/booking_status/payment_status do corpo não mandam.
const createBooking: Handler = async (ctx, req) => {
  const parsed = await req.json().catch(() => ({}));
  const b = unwrapBookingBody(parsed);
  const { client_id, service_id, combo_id, employee_id } = b as any;
  const booking_date = getBookingDate(b);
  const booking_time = getBookingClockTime(b);
  const consistencyError = validateBookingInputConsistency(b);
  if (consistencyError) return err("inconsistent_booking_datetime", 400, { detail: consistencyError });
  if (!client_id || (!service_id && !combo_id) || !employee_id || !booking_date || !booking_time)
    return err("client_id, service_id, employee_id, booking_date/date (YYYY-MM-DD or DD/MM/YYYY), booking_time/time/horario (HH:mm) are required", 400);
  const gate = await bookingGate(ctx);
  if (gate) return gateResponse(gate);
  const r = await resolveOffering(ctx, service_id, combo_id, true);
  if ("response" in r) return r.response;
  const offering = r.offering;
  const [{ data: client }, { data: employee }, eligible] = await Promise.all([
    ctx.sb.from("clients").select("id").eq("company_id", ctx.companyId).eq("id", client_id).maybeSingle(),
    ctx.sb.from("employees").select("id").eq("company_id", ctx.companyId).eq("id", employee_id)
      .eq("is_active", true).neq("admission_status", "pending_admission").eq("performs_client_service", true).maybeSingle(),
    eligibleEmployeeIds(ctx, offering),
  ]);
  if (!client) return err("Client not found", 404);
  if (!employee) return err("Employee not found", 404);
  if (!eligible.includes(String(employee_id))) return err("Profissional não executa este serviço/combo", 422, { code: "employee_not_eligible" });
  const res = await slotsForOffering(ctx, String(employee_id), offering, booking_date);
  if (res.error) return err(res.error.message, 500);
  if (!res.slots?.includes(booking_time)) {
    return err("slot_unavailable", 409, {
      reason: res.reason ?? "slot_not_returned_by_get_available_slots",
      available_slots: res.slots ?? [], requested_time: booking_time,
      requested_date: booking_date, employee_id, service_id: service_id ?? null, combo_id: offering.combo_id,
    });
  }
  const requestedStatus = String((b as any).booking_status ?? "confirmed").toLowerCase();
  if (!["confirmed", "pending"].includes(requestedStatus))
    return err("booking_status deve ser confirmed ou pending na criação", 400, { code: "invalid_booking_status" });
  const startIso = `${booking_date}T${booking_time}:00-03:00`;
  const { data, error } = await ctx.sb.from("bookings").insert({
    company_id: ctx.companyId, client_id, service_id: offering.service_id,
    combo_id: offering.combo_id, employee_id, booking_date,
    booking_time: `${booking_time}:00`, start_time: startIso,
    end_time: new Date(new Date(startIso).getTime() + offering.duration_minutes * 60000).toISOString(),
    duration_minutes: offering.duration_minutes, price: offering.price, total_price: offering.price,
    booking_status: requestedStatus, payment_status: "pending",
    notes: typeof (b as any).notes === "string" ? (b as any).notes : null,
    created_source: "api",
  }).select("*, service:services(id, name), combo:service_combos(id, name), employee:employees(id, name), client:clients(id, name, phone, email)").single();
  if (error) return err(error.message, 500);
  await recordApiPolicyAcceptance(ctx, data.id, (b as any).cancellation_policy_accepted);
  fireBookingNotification(data.id, data.booking_status === "confirmed" ? "booking_confirmed" : "booking_pending");
  return json({ data }, 201);
};

const BOOKING_SELECT = `
  id, booking_date, booking_time, start_time, end_time, duration_minutes, price, total_price,
  service_id, combo_id, employee_id, client_id,
  booking_status, payment_status, refund_status, created_at, cancellation_kind, cancellation_fee_mode, cancellation_fee_percent, cancellation_fee_fixed_amount, cancellation_retained_amount, cancellation_refund_amount, policy_accepted_at,
  service:services(id, name, duration_minutes, price),
  combo:service_combos(id, name, price),
  employee:employees(id, name),
  client:clients(id, name, phone, email)`;

const getBooking: Handler = async (ctx, _req, { id }) => {
  const { data, error } = await ctx.sb.from("bookings").select(BOOKING_SELECT)
    .eq("company_id", ctx.companyId).eq("id", id).maybeSingle();
  if (error) return err(error.message, 500);
  if (!data) return err("Booking not found", 404);
  return json({ data });
};

const cancelBooking: Handler = async (ctx, req, { id }) => {
  const body = await req.json().catch(() => ({}));
  // Mesmo caminho da tela: pago online gera estorno automático no
  // Zailom Pay (idempotente, retry/protocolo); pago no local vira
  // devolução manual. Repetir é idempotente / tenta o estorno de novo.
  const { data: existing } = await ctx.sb.from("bookings")
    .select("id").eq("company_id", ctx.companyId).eq("id", id).maybeSingle();
  if (!existing) return err("Booking not found", 404);
  let config = null;
  try { config = zailomPayConfigFromEnv((n) => Deno.env.get(n)); } catch { /* estorno fica falho/visível */ }
  try {
    const KINDS = ["client_cancel","company_cancel","no_show","company_not_performed","client_desisted","emergency_waived"];
    const result = await cancelBookingWithRefund(ctx.sb, config, {
      bookingId: id,
      reason: typeof body.reason === "string" ? body.reason : "Cancelado via API",
      kind: KINDS.includes(body.kind) ? body.kind : "client_cancel",
    });
    const { data } = await ctx.sb.from("bookings").select(BOOKING_SELECT).eq("company_id", ctx.companyId).eq("id", id).single();
    if (!result.already_cancelled) fireBookingNotification(id, "booking_cancelled");
    return json({ data: { ...data, refund_status: result.refund_status, refund_message: result.refund_message,
      refund_protocol: result.refund_protocol, refund_requested_at: result.refund_requested_at, cancellation_kind: result.cancellation_kind, cancellation_fee_mode: result.cancellation_fee_mode, cancellation_fee_percent: result.cancellation_fee_percent, cancellation_fee_fixed_amount: result.cancellation_fee_fixed_amount, retained_amount: result.retained_amount, refund_amount: result.refund_amount, decision_reason: result.decision_reason } });
  } catch (e: any) {
    return err(e?.message ?? "cancel_failed", Number(e?.status) || 500);
  }
};

const confirmBooking: Handler = async (ctx, _req, { id }) => {
  const { data: existing, error: lookupError } = await ctx.sb.from("bookings")
    .select("id, booking_status").eq("company_id", ctx.companyId).eq("id", id).maybeSingle();
  if (lookupError) return err(lookupError.message, 500);
  if (!existing) return err("Booking not found", 404);
  const status = String(existing.booking_status).toLowerCase();
  if (status === "confirmed") {
    const { data } = await ctx.sb.from("bookings").select(BOOKING_SELECT).eq("company_id", ctx.companyId).eq("id", id).single();
    return json({ data });
  }
  if (status !== "pending")
    return err("Só agendamento pendente pode ser confirmado", 409, { code: "booking_not_confirmable", booking_status: existing.booking_status });
  const { data, error } = await ctx.sb.from("bookings")
    .update({ booking_status: "confirmed" })
    .eq("company_id", ctx.companyId).eq("id", id).eq("booking_status", "pending")
    .select(BOOKING_SELECT).maybeSingle();
  if (error) return err(error.message, 500);
  if (!data) return err("Booking not found", 404);
  fireBookingNotification(id, "booking_confirmed");
  return json({ data });
};

// Reagendar NÃO estorna: o pagamento continua valendo para o novo
// horário. (A RPC client_reschedule_booking é do cliente logado —
// auth.uid() — e não serve para API key; aqui valem as mesmas regras:
// gate, oferta, profissional elegível, slot SSOT e duração inteira.)
const rescheduleBooking: Handler = async (ctx, req, { id }) => {
  const b = await req.json().catch(() => ({}));
  const new_date = normalizeDate(b.new_date ?? b.booking_date);
  const new_time = normalizeTime(b.new_time ?? b.booking_time ?? b.start_time);
  if (!new_date || !new_time) return err("new_date and new_time are required", 400);
  const { data: old, error: lookupError } = await ctx.sb.from("bookings")
    .select("id, company_id, client_id, service_id, combo_id, employee_id, booking_status, payment_status, duration_minutes, price, total_price")
    .eq("company_id", ctx.companyId).eq("id", id).maybeSingle();
  if (lookupError) return err(lookupError.message, 500);
  if (!old) return err("Booking not found", 404);
  if (["cancelled", "completed", "in_progress"].includes(String(old.booking_status).toLowerCase()))
    return err("Agendamento encerrado não pode ser reagendado", 409, { code: "booking_locked", booking_status: old.booking_status });
  const gate = await bookingGate(ctx);
  if (gate) return gateResponse(gate);
  const changingOffering = Boolean(b.new_service_id || b.new_combo_id || b.combo_id);
  const r = await resolveOffering(ctx,
    changingOffering ? (b.new_service_id ?? null) : old.service_id,
    changingOffering ? (b.new_combo_id ?? b.combo_id ?? null) : old.combo_id, true);
  if ("response" in r) return r.response;
  const offering = r.offering;
  const paid = ["confirmed", "paid", "received"].includes(String(old.payment_status).toLowerCase());
  if (paid && changingOffering && (offering.service_id !== old.service_id || offering.combo_id !== old.combo_id))
    return err("Agendamento pago não troca de serviço/combo ao reagendar; cancele (com estorno) e crie outro", 409, { code: "paid_booking_offering_locked" });
  const employee_id = String(b.new_employee_id ?? old.employee_id);
  const [{ data: employee }, eligible] = await Promise.all([
    ctx.sb.from("employees").select("id").eq("company_id", ctx.companyId).eq("id", employee_id)
      .eq("is_active", true).neq("admission_status", "pending_admission").eq("performs_client_service", true).maybeSingle(),
    eligibleEmployeeIds(ctx, offering),
  ]);
  if (!employee) return err("Employee not found", 404);
  if (!eligible.includes(employee_id)) return err("Profissional não executa este serviço/combo", 422, { code: "employee_not_eligible" });
  const res = await slotsForOffering(ctx, employee_id, offering, new_date, id);
  if (res.error) return err(res.error.message, 500);
  if (!res.slots?.includes(new_time))
    return err("slot_unavailable", 409, { reason: res.reason ?? "slot_not_returned_by_get_available_slots", available_slots: res.slots ?? [] });
  const startIso = `${new_date}T${new_time}:00-03:00`;
  const { data, error } = await ctx.sb.from("bookings").update({
    booking_date: new_date, booking_time: `${new_time}:00`, start_time: startIso,
    end_time: new Date(new Date(startIso).getTime() + offering.duration_minutes * 60000).toISOString(),
    employee_id, service_id: offering.service_id, combo_id: offering.combo_id,
    duration_minutes: offering.duration_minutes,
    ...(changingOffering ? { price: offering.price, total_price: offering.price } : {}),
    booking_status: String(old.booking_status).toLowerCase() === "no_show" ? "confirmed" : old.booking_status,
    updated_at: new Date().toISOString(),
  }).eq("company_id", ctx.companyId).eq("id", id).select(BOOKING_SELECT).single();
  if (error) return err(error.message, 409, { reason: "reschedule_failed" });
  fireBookingNotification(id, "booking_rescheduled");
  return json({ data });
};

const listBookingsForClient: Handler = async (ctx, req, { clientId }) => {
  const url = new URL(req.url);
  const scope = url.searchParams.get("scope") ?? "all"; // upcoming | past | all
  let q = ctx.sb
    .from("bookings")
    .select(`
      id, booking_date, booking_time, start_time, end_time, duration_minutes, price, total_price,
      service_id, combo_id, booking_status, payment_status, refund_status,
      service:services(id, name), combo:service_combos(id, name),
      employee:employees(id, name)
    `)
    .eq("company_id", ctx.companyId)
    .eq("client_id", clientId);
  const today = new Date().toISOString().slice(0, 10);
  if (scope === "upcoming") q = q.gte("booking_date", today).order("booking_date").order("start_time");
  else if (scope === "past") q = q.lt("booking_date", today).order("booking_date", { ascending: false });
  else q = q.order("booking_date", { ascending: false });
  const { data, error } = await q;
  if (error) return err(error.message, 500);
  return json({ data });
};

// =============================================================================
// RESERVAS TEMPORÁRIAS (CHECKOUT ONLINE)
// Usa a RPC canônica create_online_booking_hold. A API apenas normaliza
// entrada/saída e mantém o isolamento por company da API key.
// =============================================================================

const createBookingHold: Handler = async (ctx, req) => {
  const raw = await req.json().catch(() => ({}));
  const b = unwrapBookingBody(raw) as any;
  const employee_id = String(b.employee_id ?? "").trim();
  const client_id = String(b.client_id ?? "").trim();
  const booking_date = getBookingDate(b);
  const booking_time = getBookingClockTime(b);
  const rawHoldMinutes = b.hold_minutes ?? b.holdMinutes;
  const hold_minutes = rawHoldMinutes == null || String(rawHoldMinutes).trim() === "" ? 10 : Number(rawHoldMinutes);
  if (!employee_id || !client_id || (!b.service_id && !b.combo_id) || !booking_date || !booking_time) {
    return err("employee_id, client_id, service_id, booking_date/date (YYYY-MM-DD ou DD/MM/YYYY) e booking_time/time/horario (HH:mm) são obrigatórios", 400);
  }
  if (!Number.isInteger(hold_minutes) || hold_minutes < 1 || hold_minutes > 30) {
    return err("hold_minutes deve ser um inteiro entre 1 e 30", 400);
  }
  const consistencyError = validateBookingInputConsistency(b);
  if (consistencyError) return err("inconsistent_booking_datetime", 400, { detail: consistencyError });
  const gate = await bookingGate(ctx);
  if (gate) return gateResponse(gate);
  const r = await resolveOffering(ctx, b.service_id, b.combo_id, true);
  if ("response" in r) return r.response;
  const offering = r.offering;
  const [{ data: client }, { data: employee }, eligible] = await Promise.all([
    ctx.sb.from("clients").select("id").eq("company_id", ctx.companyId).eq("id", client_id).maybeSingle(),
    ctx.sb.from("employees").select("id").eq("company_id", ctx.companyId).eq("id", employee_id)
      .eq("is_active", true).neq("admission_status", "pending_admission").eq("performs_client_service", true).maybeSingle(),
    eligibleEmployeeIds(ctx, offering),
  ]);
  if (!client) return err("Client not found", 404);
  if (!employee) return err("Employee not found", 404);
  if (!eligible.includes(employee_id)) return err("Profissional não executa este serviço/combo", 422, { code: "employee_not_eligible" });
  const res = await slotsForOffering(ctx, employee_id, offering, booking_date);
  if (res.error) return err(res.error.message, 500);
  if (!res.slots?.includes(booking_time))
    return err("slot_unavailable", 409, { reason: res.reason ?? "slot_not_returned_by_get_available_slots", available_slots: res.slots ?? [] });
  // Início/fim derivados da oferta no servidor (corpo não manda).
  const start_time = `${booking_date}T${booking_time}:00-03:00`;
  const end_time = new Date(new Date(start_time).getTime() + offering.duration_minutes * 60000).toISOString();
  const { data, error } = await ctx.sb.rpc("create_online_booking_hold", {
    p_company_id: ctx.companyId, p_employee_id: employee_id,
    p_service_id: offering.availability_service_id, p_client_id: client_id,
    p_booking_date: booking_date, p_booking_time: `${booking_time}:00`,
    p_start_time: start_time, p_end_time: end_time, p_hold_minutes: hold_minutes,
  });
  if (error) {
    const message = error.message || "Não foi possível reservar o horário.";
    const status = error.details === "slot_already_held" || /acabou de ser reservado/i.test(message) ? 409 : 400;
    return err(message, status, { code: error.details === "slot_already_held" ? "slot_already_held" : "hold_creation_failed" });
  }
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.hold_id) return err("A API não recebeu o hold_id da reserva temporária.", 500);
  if (offering.combo_id) {
    // Combo mora no hold (2391): POST /payments só com hold_id + method
    // cobra o preço do combo e o complete grava combo_id no booking.
    const { error: comboError } = await ctx.sb.from("booking_slot_holds")
      .update({ combo_id: offering.combo_id }).eq("company_id", ctx.companyId).eq("id", row.hold_id);
    if (comboError) {
      await ctx.sb.from("booking_slot_holds").update({ status: "cancelled", updated_at: new Date().toISOString() })
        .eq("company_id", ctx.companyId).eq("id", row.hold_id).eq("status", "active");
      return err("Não foi possível reservar o combo. Tente novamente.", 500, { code: "hold_combo_failed" });
    }
  }
  return json({ data: {
    hold_id: row.hold_id, expires_at: row.expires_at, status: "active",
    booking_date, booking_time, employee_id,
    service_id: offering.service_id, combo_id: offering.combo_id, client_id,
    duration_minutes: offering.duration_minutes, price: offering.price,
  } }, 201);
};

const HOLD_SELECT = "id, company_id, employee_id, service_id, combo_id, client_id, booking_date, booking_time, start_time, end_time, status, expires_at, created_at, updated_at";

const getBookingHold: Handler = async (ctx, _req, { id }) => {
  const { data, error } = await ctx.sb.from("booking_slot_holds").select(HOLD_SELECT)
    .eq("company_id", ctx.companyId).eq("id", id).maybeSingle();
  if (error) return err(error.message, 500);
  if (!data) return err("Booking hold not found", 404);
  const expired = data.status === "active" && new Date(data.expires_at).getTime() <= Date.now();
  if (expired) {
    await ctx.sb.from("booking_slot_holds").update({ status: "expired", updated_at: new Date().toISOString() })
      .eq("company_id", ctx.companyId).eq("id", id).eq("status", "active");
    return json({ data: { ...data, status: "expired" } });
  }
  return json({ data });
};

const cancelBookingHold: Handler = async (ctx, _req, { id }) => {
  const { data, error } = await ctx.sb.from("booking_slot_holds")
    .update({ status: "cancelled", updated_at: new Date().toISOString() })
    .eq("company_id", ctx.companyId).eq("id", id).eq("status", "active")
    .select("id, status, expires_at, updated_at").maybeSingle();
  if (error) return err(error.message, 500);
  if (!data) return err("Active booking hold not found", 404);
  return json({ data });
};

async function resolvePaymentRow(ctx: ApiCtx, paymentId: string, fields: string) {
  let { data, error } = await ctx.sb.from("booking_payments").select(fields)
    .eq("company_id", ctx.companyId).eq("provider_payment_id", paymentId).maybeSingle();
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(paymentId);
  if (!data && !error && isUuid) {
    const result = await ctx.sb.from("booking_payments").select(fields)
      .eq("company_id", ctx.companyId).eq("asaas_id", paymentId).maybeSingle();
    data = result.data; error = result.error;
  }
  if (!data && !error && isUuid) {
    const result = await ctx.sb.from("booking_payments").select(fields)
      .eq("company_id", ctx.companyId).eq("id", paymentId).maybeSingle();
    data = result.data; error = result.error;
  }
  return { data, error };
}

const completeBookingHold: Handler = async (ctx, req, { id }) => {
  const body = await req.json().catch(() => ({}));
  const payment_id = String(body.payment_id ?? body.paymentId ?? "").trim();
  if (!payment_id) return err("payment_id is required", 400);
  const { data: hold, error: holdError } = await ctx.sb.from("booking_slot_holds")
    .select("id, company_id, status, expires_at").eq("company_id", ctx.companyId).eq("id", id).maybeSingle();
  if (holdError) return err(holdError.message, 500);
  if (!hold) return err("Booking hold not found", 404);
  const { data: payment, error: paymentError } = await resolvePaymentRow(ctx, payment_id,
    "id, asaas_id, provider_payment_id, booking_id, company_id, status, metadata");
  if (paymentError) return err(paymentError.message, 500);
  if (!payment) return err("Payment not found", 404);
  const paymentHoldId = payment.metadata?.hold_id ?? null;
  if (paymentHoldId && String(paymentHoldId) !== String(id))
    return err("Pagamento não corresponde a esta reserva temporária", 409, { code: "payment_hold_mismatch" });
  if (payment.booking_id) {
    const { data: booking } = await ctx.sb.from("bookings").select(BOOKING_SELECT)
      .eq("company_id", ctx.companyId).eq("id", payment.booking_id).maybeSingle();
    return json({ data: { booking_id: payment.booking_id, payment_id, hold_id: id, already_completed: true, booking } });
  }
  if (!["confirmed", "paid", "received"].includes(String(payment.status).toLowerCase())) {
    return err("Payment is not confirmed yet", 409, {
      code: "payment_not_confirmed", payment_status: payment.status,
      hold_status: hold.status, expires_at: hold.expires_at,
    });
  }
  const { data: bookingId, error } = await ctx.sb.rpc("confirm_online_booking_payment", {
    p_hold_id: id, p_payment_id: payment_id,
  });
  if (error) {
    const code = /tempo.*acabou|hold_expired/i.test(error.message) ? "hold_expired" : "booking_confirmation_failed";
    return err(error.message, code === "hold_expired" ? 409 : 400, { code });
  }
  const { data: booking } = await ctx.sb.from("bookings").select(BOOKING_SELECT)
    .eq("company_id", ctx.companyId).eq("id", bookingId).maybeSingle();
  if (bookingId) {
    await recordApiPolicyAcceptance(ctx, String(bookingId), body.cancellation_policy_accepted);
    fireBookingNotification(String(bookingId), "payment_confirmed");
    fireBookingNotification(String(bookingId), "booking_confirmed");
  }
  return json({ data: { booking_id: bookingId, payment_id, hold_id: id, booking } }, 201);
};

// =============================================================================
// PAGAMENTOS — reaproveita a edge `booking-create-payment` já existente.
// Aqui só padronizamos o contrato REST. Nada de regra local.
// =============================================================================

const listPaymentMethods: Handler = async (ctx) => {
  const { data, error } = await ctx.sb.from("company_payment_settings")
    .select("payment_mode, accepted_methods, wallet_public_code, online_wallet_code")
    .eq("company_id", ctx.companyId).maybeSingle();
  if (error) return err(error.message, 500);
  const acceptedMethods = data?.accepted_methods && typeof data.accepted_methods === "object" && !Array.isArray(data.accepted_methods)
    ? data.accepted_methods as Record<string, unknown> : {};
  // Online é só Zailom Pay, com código da carteira conferindo (mesma
  // trava da landing/servidor). Débito e dinheiro são pagamento no
  // local, nunca cobrança online — não aparecem aqui.
  const linked = Boolean(data?.wallet_public_code && data?.online_wallet_code &&
    String(data.online_wallet_code).toUpperCase() === String(data.wallet_public_code).toUpperCase());
  const onlinePaymentEnabled = Boolean(data?.payment_mode) && data.payment_mode !== "none" && linked;
  const methods = ["pix", "credit_card", "boleto"].filter((m) => acceptedMethods[m] === true);
  return json({
    payment_mode: data?.payment_mode ?? "none",
    provider: onlinePaymentEnabled ? "zailom_pay" : null,
    methods: onlinePaymentEnabled ? methods : [],
    payout_flow: null,
  });
};

// POST /payments — cobrança online do cliente, sempre Zailom Pay.
// Variáveis preservadas: booking_id XOR hold_id, method, payer,
// coupon_code. amount/price do corpo são ignorados (valor do banco).
// Nunca envie número/CVV: cartão de crédito volta com invoice_url do
// checkout do Pay; cartão salvo/token é só do cliente logado na landing.
const createPayment: Handler = async (ctx, req) => {
  const body = await req.json().catch(() => ({}));
  const booking_id = body.booking_id ? String(body.booking_id) : null;
  const hold_id = body.hold_id ? String(body.hold_id) : null;
  if (Boolean(booking_id) === Boolean(hold_id))
    return err("Informe booking_id ou hold_id (não os dois)", 400, { code: "payment_target_required" });
  const method = String(body.method ?? "pix").trim().toLowerCase();
  const METHOD_MAP: Record<string, string> = {
    pix: "PIX", credit_card: "CREDIT_CARD", credit: "CREDIT_CARD",
    debit_card: "DEBIT_CARD", debit: "DEBIT_CARD", boleto: "BOLETO",
  };
  if (!METHOD_MAP[method]) return err("method deve ser pix, credit_card ou boleto", 400, { code: "invalid_payment_method" });
  if (METHOD_MAP[method] === "DEBIT_CARD")
    return err("Cartão de débito não é cobrança online; é pagamento no local (maquininha da empresa)", 422, { code: "debit_card_not_supported" });
  if (body.card || body.saved_card_id)
    return err("Cartão salvo/token só no checkout do cliente logado; pela API use invoice_url do crédito", 422, { code: "card_not_supported_via_api" });

  // Alvo sempre da empresa da API key; bookingData é montado aqui a
  // partir do hold (combo incluso), nunca aceito do corpo.
  let bookingData: Record<string, unknown> | undefined;
  if (booking_id) {
    const { data: booking } = await ctx.sb.from("bookings").select("id, booking_status, payment_status")
      .eq("company_id", ctx.companyId).eq("id", booking_id).maybeSingle();
    if (!booking) return err("Booking not found", 404);
    if (["cancelled", "completed", "no_show"].includes(String(booking.booking_status).toLowerCase()))
      return err("Agendamento encerrado não gera cobrança", 409, { code: "booking_locked" });
    if (["confirmed", "paid", "received"].includes(String(booking.payment_status).toLowerCase()))
      return err("Agendamento já pago", 409, { code: "booking_already_paid" });
  } else {
    const { data: hold } = await ctx.sb.from("booking_slot_holds").select(HOLD_SELECT)
      .eq("company_id", ctx.companyId).eq("id", hold_id).maybeSingle();
    if (!hold) return err("Booking hold not found", 404);
    if (hold.status !== "active" || new Date(hold.expires_at).getTime() <= Date.now())
      return err("O tempo para concluir a reserva acabou. O horário foi liberado.", 409, { code: "hold_expired" });
    bookingData = {
      company_id: ctx.companyId, client_id: hold.client_id, employee_id: hold.employee_id,
      service_id: hold.combo_id ? null : hold.service_id, combo_id: hold.combo_id ?? null,
      booking_date: hold.booking_date, booking_time: String(hold.booking_time).slice(0, 5),
      start_time: hold.start_time, end_time: hold.end_time,
    };
  }
  const gate = await bookingGate(ctx);
  if (gate) return gateResponse(gate);
  const { data, error } = await ctx.sb.functions.invoke("booking-create-payment", {
    body: {
      booking_id, hold_id, bookingData, method: METHOD_MAP[method],
      payer: body.payer ?? undefined,
      coupon_code: body.coupon_code ?? undefined,
      company_id: ctx.companyId,
    },
  });
  if (error) {
    let detail: Record<string, unknown> | null = null;
    let status = 500;
    try {
      const context = (error as any).context;
      if (context instanceof Response) {
        status = context.status || 500;
        const raw = await context.text();
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object") detail = parsed;
          else if (raw) detail = { error: raw };
        } catch { if (raw) detail = { error: raw }; }
      }
    } catch (readError) {
      console.error("[public-api] payment error detail read failed:", readError);
    }
    console.error("[public-api] booking-create-payment failed:", { message: error.message, status, detail });
    return json({ error: detail?.error ?? error.message ?? "payment_creation_failed", ...(detail ?? {}) }, status);
  }
  return json({ data });
};

const PAYMENT_SELECT = "id, booking_id, company_id, status, method, amount, asaas_id, provider_payment_id, provider, refund_status, refund_protocol, created_at, paid_at, metadata";

const getPaymentStatus: Handler = async (ctx, _req, { id }) => {
  const { data, error } = await resolvePaymentRow(ctx, id, PAYMENT_SELECT);
  if (error) return err(error.message, 500);
  if (!data) return err("Payment not found", 404);
  const gatewayId = data.provider_payment_id ?? data.asaas_id ?? id;
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const { data: gateway, error: gatewayError } = await ctx.sb.functions.invoke("booking-payment-status", {
    body: { payment_id: gatewayId, provider: data.provider },
    headers: { Authorization: `Bearer ${serviceRoleKey}` },
  });
  if (gatewayError) return json({ data, gateway: null, gateway_error: gatewayError.message });
  const { data: refreshed } = await ctx.sb.from("booking_payments").select(PAYMENT_SELECT)
    .eq("company_id", ctx.companyId).eq("id", data.id).maybeSingle();
  return json({ data: refreshed ?? data, gateway: gateway ?? null });
};

// Confirmar = reconsultar o Zailom Pay (nunca marcar pago na mão).
// Pago de hold: completa o hold na hora (hold vira agendamento real).
const confirmPayment: Handler = async (ctx, _req, { id }) => {
  const { data: payment, error: lookupError } = await resolvePaymentRow(ctx, id, PAYMENT_SELECT);
  if (lookupError) return err(lookupError.message, 500);
  if (!payment) return err("Payment not found", 404);
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const { data: gateway, error: gatewayError } = await ctx.sb.functions.invoke("booking-payment-status", {
    body: { payment_id: payment.provider_payment_id ?? payment.asaas_id ?? id, provider: payment.provider },
    headers: { Authorization: `Bearer ${serviceRoleKey}` },
  });
  if (gatewayError) return err(gatewayError.message, 502);
  if (gateway?.is_paid !== true) {
    return err("Payment is not confirmed by the payment provider", 409, {
      code: "payment_not_confirmed", gateway_status: gateway?.transaction_status ?? null,
    });
  }
  const { data } = await ctx.sb.from("booking_payments").select(PAYMENT_SELECT)
    .eq("company_id", ctx.companyId).eq("id", payment.id).single();
  const holdId = payment.metadata?.hold_id ?? null;
  if (holdId && !data?.booking_id) {
    const { data: bookingId, error } = await ctx.sb.rpc("confirm_online_booking_payment", {
      p_hold_id: holdId, p_payment_id: String(payment.provider_payment_id ?? id),
    });
    if (error) return err(error.message, 409, { code: "booking_confirmation_failed", payment: data, gateway });
    fireBookingNotification(String(bookingId), "payment_confirmed");
    fireBookingNotification(String(bookingId), "booking_confirmed");
    const { data: refreshed } = await ctx.sb.from("booking_payments").select(PAYMENT_SELECT)
      .eq("company_id", ctx.companyId).eq("id", payment.id).single();
    return json({ data: refreshed, gateway, booking_id: bookingId, hold_id: holdId });
  }
  return json({ data, gateway, booking_id: data?.booking_id ?? null });
};

// Cancelar cobrança: pendente libera o hold e marca cancelada (não
// apresente mais o QR/link); paga estorna pelo caminho central —
// nunca só apaga o status de um pagamento confirmado.
const cancelPayment: Handler = async (ctx, _req, { id }) => {
  const { data: payment, error: lookupError } = await resolvePaymentRow(ctx, id, PAYMENT_SELECT);
  if (lookupError) return err(lookupError.message, 500);
  if (!payment) return err("Payment not found", 404);
  const status = String(payment.status).toLowerCase();
  if (status === "cancelled" || status === "refunded") return json({ data: payment });
  if (["confirmed", "paid", "received"].includes(status)) {
    if (payment.booking_id) {
      let config = null;
      try { config = zailomPayConfigFromEnv((n) => Deno.env.get(n)); } catch { /* estorno fica falho/visível */ }
      const result = await cancelBookingWithRefund(ctx.sb, config, {
        bookingId: payment.booking_id, reason: "Cobrança cancelada via API",
      });
      const { data } = await ctx.sb.from("booking_payments").select(PAYMENT_SELECT)
        .eq("company_id", ctx.companyId).eq("id", payment.id).single();
      return json({ data, refund_status: result.refund_status, refund_message: result.refund_message,
        refund_protocol: result.refund_protocol });
    }
    // Pago sem agendamento (hold ainda não concluído): estorno direto
    // no Pay, idempotente; hold liberado. Só marca refunded com prova.
    let config = null;
    try { config = zailomPayConfigFromEnv((n) => Deno.env.get(n)); } catch { /* abaixo */ }
    if (!config || !payment.provider_payment_id)
      return err("Estorno não configurado; fale com a empresa", 503, { code: "refund_not_configured" });
    try {
      const refund = await refundZailomPayCharge(config, {
        chargeId: String(payment.provider_payment_id),
        idempotencyKey: `booking-refund:hold:${payment.id}`,
      });
      const refundStatus = refund.status === "refunded" ? "refunded" : refund.status === "failed" ? "failed" : "processing";
      const { data } = await ctx.sb.from("booking_payments").update({
        status: refundStatus === "refunded" ? "refunded" : payment.status,
        refund_status: refundStatus,
        refund_requested_at: new Date().toISOString(),
        ...(refundStatus === "refunded" ? { refunded_at: new Date().toISOString() } : {}),
      }).eq("company_id", ctx.companyId).eq("id", payment.id).select(PAYMENT_SELECT).single();
      const holdId = payment.metadata?.hold_id;
      if (holdId) await ctx.sb.from("booking_slot_holds")
        .update({ status: "cancelled", updated_at: new Date().toISOString() })
        .eq("company_id", ctx.companyId).eq("id", holdId).eq("status", "active");
      return json({ data, refund_status: refundStatus });
    } catch (e: any) {
      return err(e?.message ?? "refund_failed", Number(e?.status) || 502, { code: e?.code ?? "refund_failed" });
    }
  }
  const { data, error } = await ctx.sb.from("booking_payments")
    .update({ status: "cancelled" }).eq("company_id", ctx.companyId).eq("id", payment.id)
    .select(PAYMENT_SELECT).single();
  if (error) return err(error.message, 500);
  const holdId = payment.metadata?.hold_id;
  if (holdId) await ctx.sb.from("booking_slot_holds")
    .update({ status: "cancelled", updated_at: new Date().toISOString() })
    .eq("company_id", ctx.companyId).eq("id", holdId).eq("status", "active");
  return json({ data });
};

// =============================================================================
// NOTIFICAÇÕES / TEMPLATES — placeholders arquiteturais.
// Retornam estruturas estáveis e delegam para `notify-booking-change` quando
// aplicável. Canais WhatsApp/Email/Push serão plugados depois sem quebrar o
// contrato REST.
// =============================================================================

const sendNotification: Handler = async (ctx, req) => {
  const body = await req.json().catch(() => ({}));
  const { channel = "whatsapp", event, booking_id, payload } = body;
  if (!event) return err("event is required", 400);

  const rawEvent = String(event).trim();
  const eventAliases: Record<string, string> = {
    "booking.created": "booking_created",
    "booking.pending": "booking_pending",
    "booking.confirmed": "booking_confirmed",
    "booking.cancelled": "booking_cancelled",
    "booking.completed": "booking_completed",
    "booking.no_show": "booking_no_show",
    "booking.rescheduled": "booking_rescheduled",
    "booking.reallocated": "booking_reallocated",
    "booking.reminder": "booking_reminder",
    "payment.confirmed": "payment_confirmed",
    "payment.pending": "payment_pending",
  };
  const eventKey = eventAliases[rawEvent] ?? rawEvent;

  const canonicalEvents = new Set([
    "booking_created",
    "booking_pending",
    "booking_confirmed",
    "booking_cancelled",
    "booking_completed",
    "booking_no_show",
    "booking_rescheduled",
    "booking_reallocated",
    "booking_reminder",
    "payment_confirmed",
    "payment_pending",
  ]);

  if (canonicalEvents.has(eventKey)) {
    if (!booking_id) return err("booking_id is required for this event", 400);
    const { data: owned } = await ctx.sb.from("bookings").select("id")
      .eq("company_id", ctx.companyId).eq("id", booking_id).maybeSingle();
    if (!owned) return err("Booking not found", 404);

    const { data, error } = await ctx.sb.functions.invoke("notify-booking-event", {
      body: {
        booking_id,
        event_key: eventKey,
        channel,
        payload: payload ?? null,
      },
    });
    if (error) return err(error.message, 500);

    return json({
      data,
      dispatched: true,
      event: eventKey,
      booking_id,
    });
  }

  // Keep the existing change-notification contract for change-specific payloads.
  if (rawEvent.startsWith("booking.")) {
    if (booking_id) {
      const { data: owned } = await ctx.sb.from("bookings").select("id")
        .eq("company_id", ctx.companyId).eq("id", booking_id).maybeSingle();
      if (!owned) return err("Booking not found", 404);
    }
    const { data, error } = await ctx.sb.functions.invoke("notify-booking-change", {
      body: { company_id: ctx.companyId, booking_id, channel, event: rawEvent, payload },
    });
    if (error) return err(error.message, 500);
    return json({ data, dispatched: true, event: rawEvent, booking_id });
  }

  return err("Unsupported notification event: " + rawEvent, 400, {
    supported_events: Array.from(canonicalEvents),
  });
};

const TEMPLATE_KEYS = [
  "confirmation",
  "cancellation",
  "reschedule",
  "reminder",
  "post_service",
  "birthday",
  "inactive_client",
] as const;

const listTemplates: Handler = async (ctx) => {
  const { data } = await ctx.sb
    .from("notification_templates")
    .select("key, channel, subject, body, is_active")
    .eq("company_id", ctx.companyId);
  const rows = data ?? [];
  const byKey = new Map(rows.map((r: any) => [`${r.key}:${r.channel}`, r]));
  const catalog = TEMPLATE_KEYS.map((k) => ({
    key: k,
    variants: ["whatsapp", "email", "push"].map((ch) => ({
      channel: ch,
      configured: byKey.has(`${k}:${ch}`),
      template: byKey.get(`${k}:${ch}`) ?? null,
    })),
  }));
  return json({ data: catalog });
};

// =============================================================================
// ROUTING TABLE
// =============================================================================

const getCompanyPolicies: Handler = async (ctx) => {
  const { data: company } = await ctx.sb.from("companies").select("slug").eq("id", ctx.companyId).maybeSingle();
  if (!company?.slug) return err("Empresa não encontrada", 404);
  const { data, error } = await ctx.sb.rpc("get_company_policies", { p_slug: company.slug });
  if (error) return err(error.message, 500);
  return json({ data });
};
async function recordApiPolicyAcceptance(ctx: any, bookingId: string, accepted: unknown) {
  if (accepted === true) {
    await ctx.sb.rpc("record_booking_policy_acceptance", {
      p_booking_id: bookingId, p_source: "api", p_email: null,
    });
  }
}
const routes: Route[] = [
  // Health
  { method: "GET", pattern: "/v1/health", scope: "read",
    handler: async () => json({ ok: true, service: "public-api", version: "1.0.0" }) },

  // Services
  { method: "GET",  pattern: "/v1/policies",                     scope: "read",  handler: getCompanyPolicies },
  { method: "GET",  pattern: "/v1/services",                     scope: "read",  handler: listServices },
  { method: "GET",  pattern: "/v1/services/details/:service_id",       scope: "read",  handler: getService },
  // Rota legada mantida para compatibilidade; novas integrações devem usar /services/details/:service_id.
  { method: "GET",  pattern: "/v1/services/:service_id",                  scope: "read",  handler: getService },
  { method: "GET",  pattern: "/v1/services/:service_id/duration",         scope: "read",  handler: getServiceDuration },
  { method: "GET",  pattern: "/v1/services/:service_id/price",            scope: "read",  handler: getServicePrice },
  { method: "GET",  pattern: "/v1/services/:service_id/employees",        scope: "read",  handler: getServiceEmployees },

  // Employees
  { method: "GET",  pattern: "/v1/employees",                     scope: "read",  handler: listEmployees },
  { method: "GET",  pattern: "/v1/employees/:employee_id",                 scope: "read",  handler: getEmployee },
  { method: "GET",  pattern: "/v1/employees/:employee_id/interval",        scope: "read",  handler: getEmployeeBusy },
  // Rota legada mantida para compatibilidade; novas integrações devem usar /employees/:employee_id/interval.
  { method: "GET",  pattern: "/v1/employees/:employee_id/busy",            scope: "read",  handler: getEmployeeBusy },

  // Availability (SSOT)
  { method: "GET",  pattern: "/v1/availability/dates",            scope: "read",  handler: availabilityDates },
  { method: "GET",  pattern: "/v1/availability/slots",            scope: "read",  handler: availabilitySlots },
  { method: "GET",  pattern: "/v1/availability/next",             scope: "read",  handler: availabilityNext },

  // Clients
  { method: "GET",  pattern: "/v1/clients",                       scope: "read",  handler: findClientByPhone },
  { method: "POST",  pattern: "/v1/clients",                       scope: "write", handler: createClient },
  { method: "PATCH", pattern: "/v1/clients/:client_id",                  scope: "write", handler: updateClient },
  { method: "GET",  pattern: "/v1/clients/:client_id/bookings",    scope: "read",  handler: listBookingsForClient },

  // Booking holds — checkout online
  { method: "POST", pattern: "/v1/booking-holds",                scope: "write", handler: createBookingHold },
  { method: "GET",  pattern: "/v1/booking-holds/:hold_id",             scope: "read",  handler: getBookingHold },
  { method: "POST", pattern: "/v1/booking-holds/:hold_id/cancel",      scope: "write", handler: cancelBookingHold },
  { method: "POST", pattern: "/v1/booking-holds/:hold_id/complete",    scope: "write", handler: completeBookingHold },

  // Bookings
  { method: "POST", pattern: "/v1/bookings",                      scope: "write", handler: createBooking },
  { method: "GET",  pattern: "/v1/bookings/:booking_id",                  scope: "read",  handler: getBooking },
  { method: "POST", pattern: "/v1/bookings/:booking_id/cancel",           scope: "write", handler: cancelBooking },
  { method: "POST", pattern: "/v1/bookings/:booking_id/confirm",          scope: "write", handler: confirmBooking },
  { method: "POST", pattern: "/v1/bookings/:booking_id/reschedule",       scope: "write", handler: rescheduleBooking },

  // Payments
  { method: "GET",  pattern: "/v1/payments/methods",              scope: "read",  handler: listPaymentMethods },
  { method: "POST", pattern: "/v1/payments",                      scope: "write", handler: createPayment },
  { method: "GET",  pattern: "/v1/payments/:payment_id",                  scope: "read",  handler: getPaymentStatus },
  { method: "POST", pattern: "/v1/payments/:payment_id/confirm",          scope: "write", handler: confirmPayment },
  { method: "POST", pattern: "/v1/payments/:payment_id/cancel",           scope: "write", handler: cancelPayment },

  // Notifications & Templates (arquitetura preparada)
  { method: "POST", pattern: "/v1/notifications",                 scope: "write", handler: sendNotification },
  { method: "GET",  pattern: "/v1/templates",                     scope: "read",  handler: listTemplates },
];

// =============================================================================
// SERVE
// =============================================================================

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const sb = createSupabaseClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  );

  // A URL entra como /functions/v1/public-api/v1/... ou (via custom domain)
  // como /v1/... — normalizamos ambos.
  const url = new URL(req.url);
  let path = url.pathname;
  const idx = path.indexOf("/public-api");
  if (idx >= 0) path = path.slice(idx + "/public-api".length);
  if (!path.startsWith("/v1")) path = "/v1" + (path.startsWith("/") ? path : "/" + path);

  // Health & root — sem auth para facilitar healthcheck externo.
  if (req.method === "GET" && (path === "/v1" || path === "/v1/" || path === "/v1/health")) {
    return json({ ok: true, service: "public-api", version: "1.0.0" });
  }

  const auth = await authenticate(req, sb);
  if (auth instanceof Response) return auth;

  for (const r of routes) {
    if (r.method !== req.method) continue;
    const params = match(r.pattern, path);
    if (!params) continue;
    const scopeErr = requireScope(auth, r.scope);
    if (scopeErr) return scopeErr;
    try {
      return await r.handler(auth, req, params);
    } catch (e: any) {
      console.error("[public-api] handler error:", r.pattern, e);
      return err(e?.message ?? "internal_error", 500);
    }
  }
  return err(`Route not found: ${req.method} ${path}`, 404);
});