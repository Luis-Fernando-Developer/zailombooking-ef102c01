// company-email: provedor proprio cifrado / Resend da plataforma com cota,
// gatilhos, campanhas opt-in e descadastro. Segredo nunca volta pra tela/log.
import { createClient } from "npm:@supabase/supabase-js@2";
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf as ArrayBuffer)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function aesKey() {
  const raw = Deno.env.get("EMAIL_SECRET_ENCRYPTION_KEY");
  if (!raw) throw new Error("EMAIL_SECRET_ENCRYPTION_KEY nao configurada nas secrets");
  const bytes = raw.length >= 43 ? unb64(raw) : enc.encode(raw);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return crypto.subtle.importKey("raw", hash, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function encryptSecret(plain: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(), enc.encode(plain));
  return `${b64(iv)}.${b64(ct)}`;
}
async function decryptSecret(stored: string) {
  const [iv, ct] = stored.split(".");
  return dec.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await aesKey(), unb64(ct)));
}
async function hmac(msg: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(Deno.env.get("EMAIL_SECRET_ENCRYPTION_KEY") ?? "zailom"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64(await crypto.subtle.sign("HMAC", key, enc.encode(msg))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

async function sendViaApi(provider: string, key: string, from: string, to: string, subject: string, html: string) {
  const isSendgrid = provider === "sendgrid";
  const res = await fetch(isSendgrid ? "https://api.sendgrid.com/v3/mail/send" : "https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(isSendgrid
      ? { personalizations: [{ to: [{ email: to }] }], from: { email: from.replace(/.*<|>.*/g, "") }, subject, content: [{ type: "text/html", value: html }] }
      : { from, to: [to], subject, html }),
  });
  if (!res.ok) throw new Error(`provedor recusou envio (${res.status})`);
}
async function sendViaSmtp(s: any, secret: string, to: string, subject: string, html: string) {
  const conn = s.smtp_secure
    ? await Deno.connectTls({ hostname: s.smtp_host, port: s.smtp_port ?? 465 })
    : await Deno.connect({ hostname: s.smtp_host, port: s.smtp_port ?? 587 });
  const buf = new Uint8Array(4096);
  const read = async () => { const n = await conn.read(buf); return dec.decode(buf.subarray(0, n ?? 0)); };
  const write = async (line: string) => { await conn.write(enc.encode(line + "\r\n")); return read(); };
  try {
    await read();
    await write("EHLO zailom.com");
    await write("AUTH LOGIN");
    await write(b64(enc.encode(s.smtp_user)));
    const auth = await write(b64(enc.encode(secret)));
    if (!auth.startsWith("235")) throw new Error("SMTP recusou usuario/senha");
    await write(`MAIL FROM:<${s.from_email}>`);
    await write(`RCPT TO:<${to}>`);
    await write("DATA");
    const body = `From: ${s.from_name ?? ""} <${s.from_email}>\r\nTo: ${to}\r\nSubject: ${subject}\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${html}\r\n.`;
    const done = await write(body);
    if (!done.startsWith("250")) throw new Error("SMTP recusou a mensagem");
    await write("QUIT");
  } finally { try { conn.close(); } catch { /* noop */ } }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = Deno.env.get("SUPABASE_URL")!, service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const db = createClient(url, service);
  let body: any = {};
  try { body = await req.json(); } catch { /* vazio */ }
  const action = body.action ?? "";

  // descadastro publico por token assinado
  if (action === "unsubscribe") {
    const { company_id, email, token } = body;
    if (!company_id || !email || token !== await hmac(`${company_id}:${String(email).toLowerCase()}`))
      return json({ error: "Link de descadastro invalido." }, 422);
    await db.from("email_optins").upsert({ company_id, email: String(email).toLowerCase(), opted_in: false, source: "unsubscribe", updated_at: new Date().toISOString() });
    return json({ ok: true, message: "Descadastro feito. Voce nao recebera mais campanhas desta empresa." });
  }

  const cronOk = req.headers.get("x-cron-secret") && req.headers.get("x-cron-secret") === Deno.env.get("EMAIL_CRON_SECRET");
  let userId: string | null = null;
  if (!cronOk) {
    const auth = req.headers.get("Authorization") ?? "";
    const userClient = createClient(url, Deno.env.get("SUPABASE_ANON_KEY") ?? service, { global: { headers: { Authorization: auth } } });
    const { data } = await userClient.auth.getUser();
    userId = data.user?.id ?? null;
    if (!userId) return json({ error: "Faca login para continuar." }, 401);
    if (body.company_id) {
      const { data: allowed } = await userClient.rpc("is_company_owner", { p_company_id: body.company_id });
      const { data: perm } = await userClient.rpc("user_has_company_permission", { p_company_id: body.company_id, p_permission: "marketing.view" });
      if (!allowed && !perm) return json({ error: "Sem permissao de marketing nesta empresa." }, 403);
    }
  }

  async function deliver(companyId: string, kind: string, to: string, subject: string, htmlBody: string, dedupe?: string) {
    if (dedupe) {
      const { data: prev } = await db.from("email_send_log").select("id").eq("dedupe_key", dedupe).maybeSingle();
      if (prev) return { skipped: true };
    }
    // Aceites separados: e-mail e opcional do cliente. Confirmacao/
    // lembrete exige email_transactional_opt_in; marketing exige
    // email_marketing_opt_in ou opt-in da lista. WhatsApp de
    // agendamento e obrigatorio e nao passa por aqui.
    if (!dedupe?.startsWith("test:")) {
      const { data: cli } = await db.from("clients")
        .select("email_transactional_opt_in,email_marketing_opt_in")
        .eq("company_id", companyId).ilike("email", to).maybeSingle();
      let opted = kind === "marketing" ? !!cli?.email_marketing_opt_in : !!cli?.email_transactional_opt_in;
      if (!opted) {
        const { data: pref } = await db.from("client_communication_preferences")
          .select("email_transactional_opt_in,email_marketing_opt_in")
          .eq("company_id", companyId).eq("email", to.toLowerCase()).maybeSingle();
        opted = kind === "marketing" ? !!pref?.email_marketing_opt_in : !!pref?.email_transactional_opt_in;
      }
      if (!opted && kind === "marketing") {
        const { data: opt } = await db.from("email_optins").select("opted_in")
          .eq("company_id", companyId).eq("email", to.toLowerCase()).maybeSingle();
        opted = !!opt?.opted_in;
      }
      if (!opted) {
        await db.from("email_send_log").insert({ company_id: companyId, kind, recipient: to, recipient_email: to, subject, status: "blocked_optin", dedupe_key: dedupe ?? null, error: kind === "marketing" ? "Cliente nao autorizou e-mail de marketing." : "Cliente nao optou por receber e-mail de confirmacao/lembrete." });
        return { blocked: true, reason: "optin" };
      }
    }
    const { data: s } = await db.from("company_email_settings").select("*").eq("company_id", companyId).maybeSingle();
    const own = s && s.provider_mode !== "platform";
    const { data: quota, error: qErr } = await db.rpc("reserve_email_send", { p_company: companyId, p_kind: kind, p_own_provider: !!own });
    if (qErr) throw new Error("Nao foi possivel conferir a cota de e-mail.");
    if (!quota?.allowed) {
      await db.from("email_send_log").insert({ company_id: companyId, kind, recipient: to, recipient_email: to, subject, status: "blocked_quota", dedupe_key: dedupe ?? null, error: quota?.reason === "subscription_suspended" ? "Envios pausados: assinatura suspensa." : quota?.reason === "email_addon_required" ? "Sem adicional de e-mail Zailom ativo e sem provedor proprio." : "Cota mensal atingida e excedente nao autorizado." });
      return { blocked: true, quota };
    }
    let footer = "";
    if (kind === "marketing") {
      const token = await hmac(`${companyId}:${to.toLowerCase()}`);
      footer = `<p style="font-size:12px;color:#888">Nao quer mais receber? <a href="${Deno.env.get("BOOKING_PUBLIC_URL") ?? "https://booking.zailom.com"}/descadastro-email?company=${companyId}&email=${encodeURIComponent(to)}&token=${token}">Descadastre-se</a>.</p>`;
    }
    const html = `<div>${htmlBody}${footer}</div>`;
    try {
      if (own) {
        if (!s.secret_ciphertext) throw new Error("Credencial do provedor nao cadastrada.");
        const secret = await decryptSecret(s.secret_ciphertext);
        const from = `${s.from_name ?? "Empresa"} <${s.from_email}>`;
        if (s.provider_mode === "own_smtp") await sendViaSmtp(s, secret, to, subject, html);
        else await sendViaApi(s.provider_name ?? "resend", secret, from, to, subject, html);
      } else {
        const key = Deno.env.get("RESEND_API_KEY");
        if (!key) throw new Error("Provedor da plataforma nao configurado.");
        await sendViaApi("resend", key, s?.from_email ? `${s.from_name ?? "Zailom Booking"} <${s.from_email}>` : "Zailom Booking <atendimento@suport-mail.booking.zailom.com>", to, subject, html);
      }
      await db.from("email_send_log").insert({ company_id: companyId, kind, recipient: to, recipient_email: to, subject, status: "sent", dedupe_key: dedupe ?? null, provider: own ? s.provider_mode : "platform", overage_cents: quota.overage_cents ?? 0 });
      return { sent: true, quota };
    } catch (e) {
      await db.from("email_send_log").insert({ company_id: companyId, kind, recipient: to, recipient_email: to, subject, status: "failed", dedupe_key: dedupe ?? null, error: String((e as Error).message).slice(0, 200) });
      throw e;
    }
  }

  try {
    if (action === "save_settings") {
      const s = body.settings ?? {};
      const row: any = {
        company_id: body.company_id, provider_mode: s.provider_mode ?? "platform",
        provider_name: s.provider_name ?? null, from_name: s.from_name ?? null,
        from_email: s.from_email ?? null, smtp_host: s.smtp_host ?? null,
        smtp_port: s.smtp_port ?? null, smtp_user: s.smtp_user ?? null,
        smtp_secure: s.smtp_secure !== false, overage_authorized: !!s.overage_authorized,
        updated_at: new Date().toISOString(),
      };
      if (s.secret) { // cifra e descarta o texto puro; hint so ultimos 4
        row.secret_ciphertext = await encryptSecret(String(s.secret));
        row.secret_hint = `••••${String(s.secret).slice(-4)}`;
        row.verified_at = null;
      }
      const { error } = await db.from("company_email_settings").upsert(row);
      if (error) throw new Error("Nao foi possivel salvar a configuracao.");
      return json({ ok: true });
    }
    if (action === "test") {
      const r = await deliver(body.company_id, "transactional", body.to, "Teste de e-mail Zailom", "<p>Seu provedor de e-mail esta funcionando.</p>", `test:${Date.now()}`);
      if ((r as any).blocked) return json({ error: (r as any).quota?.reason === "email_addon_required" ? "E-mail pelo provedor Zailom exige o adicional ativo. Contrate o adicional ou configure seu provedor proprio." : "Cota mensal atingida. Compre pacote extra, autorize o excedente ou use provedor proprio." }, 422);
      await db.from("company_email_settings").update({ verified_at: new Date().toISOString() }).eq("company_id", body.company_id);
      return json({ ok: true });
    }
    if (action === "send_campaign") {
      const { data: camp } = await db.from("email_campaigns").select("*").eq("id", body.campaign_id).eq("company_id", body.company_id).maybeSingle();
      if (!camp) return json({ error: "Campanha nao encontrada." }, 404);
      const { data: optins } = await db.from("email_optins").select("email,name").eq("company_id", body.company_id).eq("opted_in", true).limit(5000);
      await db.from("email_campaigns").update({ status: "sending" }).eq("id", camp.id);
      let sent = 0, blocked = 0;
      for (const o of optins ?? []) {
        const r: any = await deliver(body.company_id, "marketing", o.email, camp.subject, `<p>${esc(camp.body).replaceAll("\n", "<br>")}</p>`, `campaign:${camp.id}:${o.email}`);
        if (r.sent) sent++; if (r.blocked) blocked++;
      }
      await db.from("email_campaigns").update({ status: "sent", sent_count: sent, sent_at: new Date().toISOString() }).eq("id", camp.id);
      return json({ ok: true, sent, blocked, recipients: (optins ?? []).length });
    }
    if (action === "process_triggers") {
      const today = new Date(); const iso = (d: Date) => d.toISOString().slice(0, 10);
      const { data: triggers } = await db.from("email_triggers").select("*").eq("enabled", true);
      let sent = 0;
      for (const t of triggers ?? []) {
        const { data: company } = await db.from("companies").select("name").eq("id", t.company_id).maybeSingle();
        const name = company?.name ?? "sua empresa";
        const subject = t.subject || ({ confirmation: `Agendamento confirmado - ${name}`, reminder: `Lembrete do seu agendamento - ${name}`, birthday: `Feliz aniversario! - ${name}`, return: `Sentimos sua falta - ${name}`, post_service: `Como foi seu atendimento? - ${name}` } as any)[t.trigger_key];
        const text = t.body || "Obrigado pela preferencia!";
        const html = `<p>${esc(text).replaceAll("\n", "<br>")}</p>`;
        if (t.trigger_key === "confirmation" || t.trigger_key === "reminder" || t.trigger_key === "post_service") {
          const target = new Date(today); if (t.trigger_key === "reminder") target.setDate(target.getDate() + Math.max(1, Math.round((t.hours_before ?? 24) / 24)));
          if (t.trigger_key === "post_service") target.setDate(target.getDate() - 1);
          const { data: bookings } = await db.from("bookings").select("id,client_id,booking_date,booking_time,booking_status")
            .eq("company_id", t.company_id).eq("booking_date", iso(target)).limit(500);
          for (const bk of bookings ?? []) {
            if (["cancelled", "canceled", "no_show"].includes(bk.booking_status)) continue;
            const { data: client } = await db.from("clients").select("email,name").eq("id", bk.client_id).maybeSingle();
            if (!client?.email) continue;
            const r: any = await deliver(t.company_id, "transactional", client.email, subject, html, `${t.trigger_key}:${bk.id}`);
            if (r.sent) sent++;
          }
        } else {
          const { data: clients } = await db.from("clients").select("id,email,name,birth_date").eq("company_id", t.company_id).not("email", "is", null).limit(1000);
          for (const c of clients ?? []) {
            let due = false;
            if (t.trigger_key === "birthday" && c.birth_date) due = String(c.birth_date).slice(5) === iso(today).slice(5);
            if (t.trigger_key === "return") {
              const { data: last } = await db.from("bookings").select("booking_date").eq("company_id", t.company_id).eq("client_id", c.id).order("booking_date", { ascending: false }).limit(1).maybeSingle();
              if (last) { const diff = Math.floor((today.getTime() - new Date(last.booking_date).getTime()) / 86400000); due = diff === (t.days_after ?? 30); }
            }
            if (!due) continue;
            const r: any = await deliver(t.company_id, "marketing", c.email, subject, html, `${t.trigger_key}:${c.id}:${iso(today).slice(0, 4)}`);
            if (r.sent) sent++;
          }
        }
      }
      return json({ ok: true, sent });
    }
    return json({ error: "Acao desconhecida." }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message).slice(0, 200) }, 422);
  }
});
