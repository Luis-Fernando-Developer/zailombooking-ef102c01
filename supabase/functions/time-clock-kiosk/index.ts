// ============================================================================
// time-clock-kiosk
//
// Ponto real (MVP selfie + PIN) do Zailom Booking — lado do tablet.
// O tablet NÃO guarda sessão do gestor: ele se autentica com o token do
// aparelho (criado no painel RH → Ponto, guardado no banco só como hash).
//
// Ações (POST JSON):
//   { action: "bootstrap", device_token }
//     -> empresa, aparelho e horário do servidor. NÃO lista
//        colaboradores (2340): ninguém vê a equipe inteira no tablet.
//   { action: "search", device_token, query }
//     -> busca por nome (mín. 3 letras) ou CPF completo; devolve no
//        máximo 6 resultados, com foto de admissão assinada por 2 min
//        para a pessoa confirmar que é ela. Tentativas limitadas.
//   { action: "verify_pin", device_token, employee_id, pin }
//     -> confere o PIN e sorteia o desafio de prova de vida
//        (movimentos no oval), validade de 3 min, uso único.
//   { action: "punch", device_token, employee_id, pin, selfie_base64,
//     challenge_id, descriptor, liveness }
//     -> valida PIN, desafio e rosto contra a foto de admissão
//        (descritor calculado no aparelho; o guardado nunca sai do
//        servidor). Rosto de outra pessoa recusa sem registrar; sem
//        foto de admissão ou dúvida, registra pendente de revisão do
//        gestor. Sequência validada no banco (2270).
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


const FACE_MATCH_MAX_DISTANCE = 0.55;
const FACE_MISMATCH_MIN_DISTANCE = 0.68;

function descriptorDistance(a: unknown, b: unknown): number | null {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 128 || b.length !== 128) return null;
  let sum = 0;
  for (let i = 0; i < 128; i++) {
    const x = Number(a[i]); const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    sum += (x - y) * (x - y);
  }
  return Math.sqrt(sum);
}

async function logAttempt(supabase: any, device: any, employeeId: string | null, kind: string, success: boolean, reason: string | null) {
  // Auditoria nunca derruba o fluxo principal.
  try {
    await supabase.from("hr_time_clock_attempts").insert({
      company_id: device.company_id, device_id: device.id,
      employee_id: employeeId, kind, success, reason,
    });
  } catch { /* tabela pode não existir antes da 2340 */ }
}

async function employeeCard(supabase: any, device: any, employee: any) {
  const workDate = workDateSaoPaulo();
  const { data: resolvedDate } = await supabase.rpc("hr_time_clock_resolve_work_date", {
    p_employee_id: employee.id, p_calendar_date: workDate,
  });
  const employeeWorkDate = typeof resolvedDate === "string" && resolvedDate ? resolvedDate : workDate;
  const { data: nextAction } = await supabase.rpc("hr_time_clock_next_action", {
    p_employee_id: employee.id, p_work_date: employeeWorkDate,
  });
  const { data: pin } = await supabase.from("hr_time_clock_pins")
    .select("employee_id").eq("employee_id", employee.id).maybeSingle();
  const { data: identity } = await supabase.from("hr_time_clock_identity")
    .select("employee_id").eq("employee_id", employee.id).maybeSingle();
  let photoUrl: string | null = null;
  if (employee.admission_photo_path) {
    const { data: signed } = await supabase.storage
      .from("employee-admission-photos")
      .createSignedUrl(employee.admission_photo_path, 120);
    photoUrl = signed?.signedUrl ?? null;
  }
  return {
    id: employee.id, name: employee.name,
    avatar_url: photoUrl ?? employee.avatar_url ?? null,
    has_pin: Boolean(pin), has_identity: Boolean(identity),
    next_action: nextAction ?? "clock_in", last_punch: null,
  };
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
      await supabase.from("hr_time_clock_devices")
        .update({ last_seen_at: new Date().toISOString() }).eq("id", device.id);
      return json({
        ok: true,
        server_time: new Date().toISOString(),
        work_date: workDateSaoPaulo(),
        company: {
          id: company.id, name: company.name, slug: company.slug,
          booking_subdomain: company.booking_subdomain ?? null,
        },
        device: { id: device.id, name: device.name },
        // 2340: a lista inteira não sai mais do servidor. A tela busca
        // por nome/CPF e recebe só quem bate com a busca.
        employees: [],
      });
    }

    if (action === "search") {
      const query = String(body.query ?? "").trim();
      const digits = query.replace(/\D/g, "");
      const isCpf = digits.length === 11 && /^[0-9.\-\s]+$/.test(query);
      if (!isCpf && query.replace(/[^\p{L}]/gu, "").length < 3) {
        return json({ ok: false, error: "search_too_short" }, 400);
      }
      // Trava de enumeração: muitas buscas no mesmo aparelho em 10 min.
      const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const { count } = await supabase.from("hr_time_clock_attempts")
        .select("id", { count: "exact", head: true })
        .eq("device_id", device.id).eq("kind", "search").gte("created_at", since);
      if ((count ?? 0) >= 60) {
        return json({ ok: false, error: "search_locked" }, 429);
      }

      let employees: any[] = [];
      if (isCpf) {
        const cpfHash = await sha256Hex(`${device.company_id}:${digits}`);
        const { data: identities } = await supabase.from("hr_time_clock_identity")
          .select("employee_id").eq("company_id", device.company_id).eq("cpf_hash", cpfHash);
        const ids = (identities ?? []).map((i: any) => i.employee_id);
        if (ids.length > 0) {
          const { data } = await supabase.from("employees")
            .select("id, name, avatar_url, admission_photo_path")
            .eq("company_id", device.company_id).eq("employee_type", "fixo")
            .neq("is_active", false).neq("admission_status", "pending_admission").in("id", ids).limit(6);
          employees = data ?? [];
        }
      } else {
        const escaped = query.replace(/[%_\\]/g, "\\$&");
        const { data, error } = await supabase.from("employees")
          .select("id, name, avatar_url, admission_photo_path")
          .eq("company_id", device.company_id).eq("employee_type", "fixo")
          .neq("is_active", false).neq("admission_status", "pending_admission").ilike("name", `%${escaped}%`)
          .order("name").limit(6);
        if (error) throw error;
        employees = data ?? [];
      }
      await logAttempt(supabase, device, null, "search", employees.length > 0,
        isCpf ? "cpf" : "name");
      const cards = [];
      for (const employee of employees) cards.push(await employeeCard(supabase, device, employee));
      return json({ ok: true, server_time: new Date().toISOString(), employees: cards });
    }

    if (action === "verify_pin") {
      const employeeId = String(body.employee_id ?? "");
      const pin = String(body.pin ?? "");
      const { data: employee } = await supabase.from("employees")
        .select("id, company_id, employee_type, is_active, admission_status").eq("id", employeeId).maybeSingle();
      if (!employee || employee.company_id !== device.company_id ||
          employee.employee_type !== "fixo" || employee.is_active === false || employee.admission_status === "pending_admission") {
        return json({ ok: false, error: "employee_not_found" }, 404);
      }
      const { data: pinResult, error: pinError } = await supabase.rpc(
        "hr_time_clock_verify_pin", { p_employee_id: employeeId, p_pin: pin });
      if (pinError) throw pinError;
      if (!pinResult?.ok) {
        await logAttempt(supabase, device, employeeId, "pin", false, pinResult?.error ?? "invalid_pin");
        return json({ ok: false, error: pinResult?.error ?? "invalid_pin",
          attempts_left: pinResult?.attempts_left ?? null,
          locked_until: pinResult?.locked_until ?? null },
          pinResult?.error === "pin_locked" ? 429 : 401);
      }
      // Desafio sorteado: centro + 3 movimentos em ordem aleatória.
      const pool = ["turn_left", "turn_right", "blink", "approach"]
        .sort(() => Math.random() - 0.5).slice(0, 3);
      const steps = ["center", ...pool];
      const { data: challenge, error: challengeError } = await supabase
        .from("hr_time_clock_challenges")
        .insert({ company_id: device.company_id, device_id: device.id,
          employee_id: employeeId, steps,
          expires_at: new Date(Date.now() + 3 * 60 * 1000).toISOString() })
        .select("id, steps, expires_at").single();
      if (challengeError) throw challengeError;
      await logAttempt(supabase, device, employeeId, "pin", true, null);
      return json({ ok: true, server_time: new Date().toISOString(),
        challenge_id: challenge.id, steps: challenge.steps,
        expires_at: challenge.expires_at });
    }

    if (action === "punch") {
      const employeeId = String(body.employee_id ?? "");
      const pin = String(body.pin ?? "");
      const selfieBase64 = String(body.selfie_base64 ?? "");
      if (!employeeId) return json({ ok: false, error: "employee_not_found" }, 400);
      if (!selfieBase64) return json({ ok: false, error: "selfie_required" }, 400);

      const { data: employee, error: employeeError } = await supabase
        .from("employees")
        .select("id, company_id, employee_type, is_active, admission_status")
        .eq("id", employeeId)
        .maybeSingle();
      if (employeeError) throw employeeError;
      if (
        !employee ||
        employee.company_id !== device.company_id ||
        employee.employee_type !== "fixo" ||
        employee.is_active === false || employee.admission_status === "pending_admission"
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

      // Desafio de prova de vida: uso único, deste aparelho/pessoa.
      const challengeId = String(body.challenge_id ?? "");
      const liveness = (body.liveness && typeof body.liveness === "object") ? body.liveness : {};
      const { data: challenge } = challengeId
        ? await supabase.from("hr_time_clock_challenges")
            .update({ used_at: new Date().toISOString() })
            .eq("id", challengeId).eq("device_id", device.id)
            .eq("employee_id", employeeId).is("used_at", null)
            .gt("expires_at", new Date().toISOString())
            .select("id, steps").maybeSingle()
        : { data: null };
      if (!challenge) {
        await logAttempt(supabase, device, employeeId, "face", false, "challenge_invalid");
        return json({ ok: false, error: "challenge_expired" }, 409);
      }
      const stepsDone = Array.isArray(liveness.steps_done) ? liveness.steps_done : [];
      const livenessOk = (challenge.steps as string[]).every((step) => stepsDone.includes(step));

      // Rosto contra a foto de admissão. Sem identidade cadastrada ou
      // sem leitura do rosto: registra pendente de revisão (quem já
      // trabalhava não fica travado), nunca como verificado.
      const { data: identity } = await supabase.from("hr_time_clock_identity")
        .select("face_descriptor").eq("employee_id", employeeId).maybeSingle();
      const distance = identity?.face_descriptor
        ? descriptorDistance(body.descriptor, identity.face_descriptor) : null;
      let identityStatus = "pending_review";
      if (distance !== null && distance >= FACE_MISMATCH_MIN_DISTANCE) {
        await logAttempt(supabase, device, employeeId, "face", false, "face_mismatch");
        return json({ ok: false, error: "face_mismatch" }, 403);
      }
      if (distance !== null && distance <= FACE_MATCH_MAX_DISTANCE && livenessOk) {
        identityStatus = "verified";
      }
      await logAttempt(supabase, device, employeeId, "face",
        identityStatus === "verified",
        identityStatus === "verified" ? null
          : !identity?.face_descriptor ? "no_identity"
          : distance === null ? "face_unreadable"
          : !livenessOk ? "liveness_incomplete" : "face_doubt");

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

      await supabase.from("hr_time_clock_punches").update({
        identity_status: identityStatus,
        identity_distance: distance,
        liveness: { steps: challenge.steps, steps_done: stepsDone,
          fallback: typeof liveness.fallback === "string" ? liveness.fallback : null },
      }).eq("selfie_path", selfiePath);
      await logAttempt(supabase, device, employeeId, "punch", true, identityStatus);

      return json({
        ok: true,
        server_time: new Date().toISOString(),
        identity_status: identityStatus,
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
        .select("id, company_id, name, employee_type, is_active, admission_status")
        .eq("id", employeeId)
        .maybeSingle();
      if (employeeError) throw employeeError;
      if (
        !employee ||
        employee.company_id !== device.company_id ||
        employee.employee_type !== "fixo" ||
        employee.is_active === false || employee.admission_status === "pending_admission"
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
