// ============================================================================
// time-clock-kiosk
//
// Ponto real (MVP selfie + PIN) do Zailom Booking — lado do tablet.
// O tablet NÃO guarda sessão do gestor: ele se autentica com o token do
// aparelho (criado no painel RH → Ponto, guardado no banco só como hash).
//
// Ações (POST JSON):
//   { action: "bootstrap", device_token }
//     -> empresa, aparelho, horário do servidor e colaboradores fixos
//        ativos com a próxima ação válida do dia.
//   { action: "punch", device_token, employee_id, pin, selfie_base64 }
//     -> valida PIN (com trava de tentativas no banco), sobe a selfie
//        para o bucket privado e registra o ponto com horário do
//        servidor; a sequência é validada no banco
//        (hr_time_clock_register_punch, migration 2270).
//   { action: "set_pin", device_token, employee_id, code, new_pin }
//     -> o colaborador define o próprio PIN com o código de credencial
//        de uso único gerado pelo gestor no painel (migration 2271);
//        o bootstrap indica has_pin por colaborador para a tela saber
//        se pede código (sem PIN) ou PIN.
//
// verify_jwt = false (o quiosque não tem sessão de usuário; a
// autenticação é o token do aparelho + PIN do colaborador).
// Deploy: supabase functions deploy time-clock-kiosk --no-verify-jwt
// ============================================================================
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const MAX_SELFIE_BYTES = 2 * 1024 * 1024;

// Mesmo formato/normalização do front (src/lib/timeClock.ts): token é
// "zlm_ponto_" + 48 hex (58 caracteres). Colagem com maiúsculas,
// espaços/quebras ou texto ao redor é normalizada antes do hash —
// o hash guardado é sempre do token limpo, minúsculo.
const DEVICE_TOKEN_PATTERN = /zlm_ponto_[0-9a-f]{48}/;

function normalizeDeviceToken(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const cleaned = input.toLowerCase().replace(/\s+/g, "");
  const match = cleaned.match(DEVICE_TOKEN_PATTERN);
  return match ? match[0] : null;
}

function json(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function workDateSaoPaulo(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
  const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(SUPABASE_URL, SERVICE_KEY);

  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return json({ ok: false, error: "invalid_body" }, 400);
    }
    const action = String(body.action ?? "");
    const deviceToken = normalizeDeviceToken(body.device_token);
    if (!deviceToken) return json({ ok: false, error: "invalid_device" }, 401);

    const tokenHash = await sha256Hex(deviceToken);
    const { data: device, error: deviceError } = await supabase
      .from("hr_time_clock_devices")
      .select("id, company_id, name, is_active")
      .eq("token_hash", tokenHash)
      .maybeSingle();
    if (deviceError) throw deviceError;
    if (!device) return json({ ok: false, error: "invalid_device" }, 401);
    if (!device.is_active) return json({ ok: false, error: "device_inactive" }, 403);

    const { data: company, error: companyError } = await supabase
      .from("companies")
      .select("id, name, slug, booking_subdomain")
      .eq("id", device.company_id)
      .single();
    if (companyError) throw companyError;

    if (action === "bootstrap") {
      const workDate = workDateSaoPaulo();
      const { data: employees, error: employeesError } = await supabase
        .from("employees")
        .select("id, name, avatar_url")
        .eq("company_id", device.company_id)
        .eq("employee_type", "fixo")
        .neq("is_active", false)
        .order("name");
      if (employeesError) throw employeesError;

      const { data: pins } = await supabase
        .from("hr_time_clock_pins")
        .select("employee_id")
        .eq("company_id", device.company_id);
      const withPin = new Set((pins ?? []).map((p: { employee_id: string }) => p.employee_id));

      const { data: todayPunches } = await supabase
        .from("hr_time_clock_punches")
        .select("employee_id, punch_type, punched_at")
        .eq("company_id", device.company_id)
        .eq("work_date", workDate)
        .order("punched_at", { ascending: true });
      const lastByEmployee = new Map<string, { punch_type: string; punched_at: string }>();
      for (const p of todayPunches ?? []) {
        lastByEmployee.set(p.employee_id, { punch_type: p.punch_type, punched_at: p.punched_at });
      }

      const list = [];
      for (const employee of employees ?? []) {
        // Plantão 12x36 noturno aberto de ontem: a próxima ação é do
        // work_date do plantão, não da data do calendário (2292).
        const { data: resolvedDate } = await supabase.rpc("hr_time_clock_resolve_work_date", {
          p_employee_id: employee.id,
          p_calendar_date: workDate,
        });
        const employeeWorkDate = typeof resolvedDate === "string" && resolvedDate ? resolvedDate : workDate;
        const { data: nextAction } = await supabase.rpc("hr_time_clock_next_action", {
          p_employee_id: employee.id,
          p_work_date: employeeWorkDate,
        });
        list.push({
          id: employee.id,
          name: employee.name,
          avatar_url: employee.avatar_url ?? null,
          has_pin: withPin.has(employee.id),
          next_action: nextAction ?? "clock_in",
          last_punch: lastByEmployee.get(employee.id) ?? null,
        });
      }

      await supabase
        .from("hr_time_clock_devices")
        .update({ last_seen_at: new Date().toISOString() })
        .eq("id", device.id);

      return json({
        ok: true,
        server_time: new Date().toISOString(),
        work_date: workDate,
        // slug interno E booking_subdomain: a rota do quiosque pode
        // usar qualquer um dos dois; o front confere o endereço
        // aberto contra os dois para barrar token de outra empresa.
        company: {
          id: company.id,
          name: company.name,
          slug: company.slug,
          booking_subdomain: company.booking_subdomain ?? null,
        },
        device: { id: device.id, name: device.name },
        employees: list,
      });
    }

    if (action === "punch") {
      const employeeId = String(body.employee_id ?? "");
      const pin = String(body.pin ?? "");
      const selfieBase64 = String(body.selfie_base64 ?? "");
      if (!employeeId) return json({ ok: false, error: "employee_not_found" }, 400);
      if (!selfieBase64) return json({ ok: false, error: "selfie_required" }, 400);

      const { data: employee, error: employeeError } = await supabase
        .from("employees")
        .select("id, company_id, employee_type, is_active")
        .eq("id", employeeId)
        .maybeSingle();
      if (employeeError) throw employeeError;
      if (
        !employee ||
        employee.company_id !== device.company_id ||
        employee.employee_type !== "fixo" ||
        employee.is_active === false
      ) {
        return json({ ok: false, error: "employee_not_found" }, 404);
      }

      const { data: pinResult, error: pinError } = await supabase.rpc(
        "hr_time_clock_verify_pin",
        { p_employee_id: employeeId, p_pin: pin },
      );
      if (pinError) throw pinError;
      if (!pinResult?.ok) {
        return json(
          {
            ok: false,
            error: pinResult?.error ?? "invalid_pin",
            attempts_left: pinResult?.attempts_left ?? null,
            locked_until: pinResult?.locked_until ?? null,
          },
          pinResult?.error === "pin_locked" ? 429 : 401,
        );
      }

      const base64 = selfieBase64.includes(",")
        ? selfieBase64.slice(selfieBase64.indexOf(",") + 1)
        : selfieBase64;
      let bytes: Uint8Array;
      try {
        const binary = atob(base64);
        bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      } catch {
        return json({ ok: false, error: "selfie_invalid" }, 400);
      }
      if (bytes.length === 0 || bytes.length > MAX_SELFIE_BYTES) {
        return json({ ok: false, error: "selfie_invalid" }, 400);
      }

      const workDate = workDateSaoPaulo();
      const selfiePath = `${device.company_id}/${employeeId}/${workDate}/${crypto.randomUUID()}.jpg`;
      const { error: uploadError } = await supabase.storage
        .from("time-clock-selfies")
        .upload(selfiePath, bytes, { contentType: "image/jpeg", upsert: false });
      if (uploadError) throw uploadError;

      const { data: punchResult, error: punchError } = await supabase.rpc(
        "hr_time_clock_register_punch",
        { p_device_id: device.id, p_employee_id: employeeId, p_selfie_path: selfiePath },
      );
      if (punchError || !punchResult?.ok) {
        // Registro recusado: a selfie não fica órfã no storage.
        await supabase.storage.from("time-clock-selfies").remove([selfiePath]);
        if (punchError) throw punchError;
        return json({ ok: false, error: punchResult?.error ?? "punch_failed" }, 409);
      }

      return json({
        ok: true,
        server_time: new Date().toISOString(),
        punch_type: punchResult.punch_type,
        punched_at: punchResult.punched_at,
        employee_name: punchResult.employee_name,
        next_action: punchResult.next_action,
      });
    }

    if (action === "set_pin") {
      const employeeId = String(body.employee_id ?? "");
      const code = String(body.code ?? "");
      const newPin = String(body.new_pin ?? "");
      if (!employeeId) return json({ ok: false, error: "employee_not_found" }, 400);
      if (!/^[0-9]{4,8}$/.test(newPin)) {
        return json({ ok: false, error: "invalid_new_pin" }, 400);
      }

      const { data: employee, error: employeeError } = await supabase
        .from("employees")
        .select("id, company_id, name, employee_type, is_active")
        .eq("id", employeeId)
        .maybeSingle();
      if (employeeError) throw employeeError;
      if (
        !employee ||
        employee.company_id !== device.company_id ||
        employee.employee_type !== "fixo" ||
        employee.is_active === false
      ) {
        return json({ ok: false, error: "employee_not_found" }, 404);
      }

      // Código de uso único + novo PIN são validados no banco
      // (hr_time_clock_redeem_pin_code, migration 2271): erro genérico
      // para código inválido/expirado/usado e trava após 5 tentativas.
      const { data: redeemResult, error: redeemError } = await supabase.rpc(
        "hr_time_clock_redeem_pin_code",
        { p_employee_id: employeeId, p_code: code, p_new_pin: newPin },
      );
      if (redeemError) throw redeemError;
      if (!redeemResult?.ok) {
        const redeemErrorCode = redeemResult?.error ?? "invalid_code";
        return json(
          {
            ok: false,
            error: redeemErrorCode,
            attempts_left: redeemResult?.attempts_left ?? null,
            locked_until: redeemResult?.locked_until ?? null,
          },
          redeemErrorCode === "code_locked" ? 429 : redeemErrorCode === "invalid_new_pin" ? 400 : 401,
        );
      }

      return json({
        ok: true,
        server_time: new Date().toISOString(),
        employee_name: employee.name,
        pin_set: true,
      });
    }

    return json({ ok: false, error: "unknown_action" }, 400);
  } catch (error) {
    console.error("time-clock-kiosk error:", error);
    return json({ ok: false, error: "internal_error" }, 500);
  }
});
