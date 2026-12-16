// ============================================================================
// esocial-transmit — cofre do certificado A1 + transmissão eSocial (servidor)
//
// Ações (POST JSON, sessão do usuário obrigatória):
//   { action: "certificate_status", company_id }
//     -> metadados dos slots own/proxy (titular, validade, arquivo,
//        fingerprint) e se a chave do cofre está configurada. Sem segredo.
//   { action: "upload_certificate", company_id, slot, file_name,
//     file_base64, password }
//     -> valida extensão/tamanho, abre o PKCS#12 com a senha (prova que a
//        senha está certa e extrai titular/validade/fingerprint), criptografa
//        arquivo e senha (AES-256-GCM) e grava no cofre
//        (esocial_certificate_vault, migration 2286). Resposta só metadados.
//   { action: "remove_certificate", company_id, slot }
//     -> apaga o slot do cofre e volta o status da empresa.
//   { action: "transmit", company_id, event_ids? }
//     -> assina os eventos validated (todos, ou os ids pedidos; máx. 50),
//        monta um lote por grupo (1 tabelas, 2 não periódicos, 3 periódicos),
//        envia via SOAP+mTLS com o A1 do slot conforme transmission_mode,
//        grava o protocolo, consulta o processamento uma vez e aplica
//        recibos/erros nos eventos. Erro mantém o evento validated.
//   { action: "check_batch", company_id, protocol }
//     -> reconsulta um lote pelo protocolo e aplica recibos/erros.
//
// Segurança:
//   - verify_jwt PADRÃO (deploy SEM --no-verify-jwt): só usuário logado.
//   - Autorização no servidor: auth.getUser() + rpc hr_can_manage_payroll
//     com o client do usuário (auth.uid()); company_id nunca é confiado sem
//     essa checagem. Sem permissão = 403.
//   - O cofre só é acessado com service_role aqui dentro; a tabela não tem
//     policy nem grant para o navegador (2286).
//   - Arquivo e senha só existem em memória durante a operação; nunca vão
//     para log, resposta ou auditoria.
//
// DEPLOY (manual, quando Luis aprovar — nada aqui publica sozinho):
//   1. Aplicar a migration 2286 no Supabase.
//   2. Gerar a chave do cofre (32 bytes aleatórios em base64) e guardar
//      como secret da função — NUNCA no banco nem no repositório:
//        openssl rand -base64 32
//        supabase secrets set ESOCIAL_VAULT_KEY="<valor gerado>"
//      ATENÇÃO: trocar/perder essa chave torna os certificados já
//      guardados ilegíveis (seria preciso reenviar cada certificado).
//      Guarde uma cópia da chave em local seguro fora do Supabase.
//   3. supabase functions deploy esocial-transmit
//      (sem --no-verify-jwt; o deno.json ao lado resolve as dependências)
//
// O que só se prova com certificado real em produção restrita:
//   - mTLS no runtime das Edge Functions (Deno.createHttpClient com
//     cert/key em PEM; fallback node:https com pfx). Se o runtime não
//     aceitar certificado de cliente, a transmissão falha com erro de rede
//     traduzido e será preciso um serviço de assinatura fora da Edge
//     Function (ex.: na VPS) — o cofre e a assinatura continuam válidos.
//   - SOAPAction/namespace exatos do WSDL v1_1_0 e aceitação da assinatura
//     (canonicalização) pelo validador do governo.
//   - Regras de negócio do lote (ideEmpregador/ideTransmissor, procuração).
// ============================================================================
import { createClient } from "@supabase/supabase-js";
import {
  base64ToBytes,
  buildConsultaXml,
  buildLoteXml,
  buildSoapEnvelope,
  decryptSecret,
  encryptSecret,
  EsocialError,
  EVENT_GROUPS,
  extractEventId,
  formatOcorrencias,
  importVaultKey,
  openPkcs12,
  parseConsultaResponse,
  parseEnvioResponse,
  signEventXml,
  soapActionFor,
  vaultAad,
  type CertificateInfo,
  type ConsultaResponse,
  type PartyId,
} from "./esocial-core.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const MAX_CERT_BYTES = 100 * 1024;
const MAX_EVENTS_PER_TRANSMIT = 50;

const ESOCIAL_URLS = {
  restricted: {
    enviar:
      "https://webservices.producaorestrita.esocial.gov.br/servicos/empregador/enviarloteeventos/WsEnviarLoteEventos.svc",
    consultar:
      "https://webservices.producaorestrita.esocial.gov.br/servicos/empregador/consultarloteeventos/WsConsultarLoteEventos.svc",
  },
  production: {
    enviar:
      "https://webservices.envio.esocial.gov.br/servicos/empregador/enviarloteeventos/WsEnviarLoteEventos.svc",
    consultar:
      "https://webservices.consulta.esocial.gov.br/servicos/empregador/consultarloteeventos/WsConsultarLoteEventos.svc",
  },
} as const;

type Slot = "own" | "proxy";

// deno-lint-ignore no-explicit-any
type SupabaseClient = any;

function json(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function errorJson(error: EsocialError, status = 400) {
  return json({ ok: false, error: error.code, message: error.message }, status);
}

function onlyDigits(value: unknown): string {
  return String(value ?? "").replace(/\D/g, "");
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

async function audit(
  service: SupabaseClient,
  companyId: string,
  actorId: string,
  action: string,
  detail: Record<string, unknown>,
) {
  // Auditoria nunca pode derrubar a operação principal, e detail nunca
  // contém senha, arquivo ou chave (só metadados e resultados).
  const { error } = await service.from("esocial_audit_log").insert({
    company_id: companyId,
    actor_id: actorId,
    action,
    detail,
  });
  if (error) console.error("esocial audit insert failed", action);
}

async function vaultKey(): Promise<CryptoKey> {
  const raw = Deno.env.get("ESOCIAL_VAULT_KEY");
  if (!raw) {
    throw new EsocialError(
      "vault_key_missing",
      "Cofre de certificado ainda não configurado no servidor (secret ESOCIAL_VAULT_KEY ausente).",
    );
  }
  return await importVaultKey(raw);
}

type Settings = {
  environment: "restricted" | "production";
  employer_document_type: string | null;
  employer_document: string | null;
  transmission_mode: string;
  proxy_document: string | null;
  proxy_expires_at: string | null;
};

async function loadSettings(service: SupabaseClient, companyId: string): Promise<Settings> {
  const { data, error } = await service
    .from("company_esocial_settings")
    .select(
      "environment, employer_document_type, employer_document, transmission_mode, proxy_document, proxy_expires_at",
    )
    .eq("company_id", companyId)
    .maybeSingle();
  if (error) throw new EsocialError("internal_error", "Falha ao ler a configuração do eSocial.");
  if (!data) {
    throw new EsocialError(
      "settings_missing",
      "Configuração do eSocial da empresa ainda não foi salva.",
    );
  }
  return data as Settings;
}

type VaultRow = {
  slot: Slot;
  ciphertext_file: string;
  iv_file: string;
  ciphertext_password: string;
  iv_password: string;
  file_name: string | null;
  file_size: number | null;
  holder: string | null;
  expires_at: string | null;
  fingerprint: string | null;
  uploaded_at: string | null;
};

async function loadVaultRow(
  service: SupabaseClient,
  companyId: string,
  slot: Slot,
): Promise<VaultRow | null> {
  const { data, error } = await service
    .from("esocial_certificate_vault")
    .select(
      "slot, ciphertext_file, iv_file, ciphertext_password, iv_password, file_name, file_size, holder, expires_at, fingerprint, uploaded_at",
    )
    .eq("company_id", companyId)
    .eq("slot", slot)
    .maybeSingle();
  if (error) throw new EsocialError("internal_error", "Falha ao ler o cofre do certificado.");
  return (data as VaultRow | null) ?? null;
}

/** Descriptografa e abre o certificado do slot (só em memória). */
async function openVaultCertificate(
  companyId: string,
  slot: Slot,
  row: VaultRow,
): Promise<{ cert: CertificateInfo; pfxBytes: Uint8Array; password: string }> {
  const key = await vaultKey();
  const pfxBytes = await decryptSecret(
    key,
    row.ciphertext_file,
    row.iv_file,
    vaultAad(companyId, slot, "file"),
  );
  const passwordBytes = await decryptSecret(
    key,
    row.ciphertext_password,
    row.iv_password,
    vaultAad(companyId, slot, "password"),
  );
  const password = new TextDecoder().decode(passwordBytes);
  const cert = openPkcs12(pfxBytes, password);
  return { cert, pfxBytes, password };
}

function slotForSettings(settings: Settings): Slot {
  return settings.transmission_mode === "accountant_proxy" ? "proxy" : "own";
}

function assertCertificateUsable(
  settings: Settings,
  slot: Slot,
  row: VaultRow | null,
): asserts row is VaultRow {
  if (!row) {
    throw new EsocialError(
      "certificate_missing",
      slot === "proxy"
        ? "Envio via contador selecionado, mas o certificado do contador (procuração) ainda não foi enviado ao cofre."
        : "Certificado A1 da empresa ainda não foi enviado ao cofre.",
    );
  }
  const today = new Date().toISOString().slice(0, 10);
  if (row.expires_at && row.expires_at < today) {
    throw new EsocialError(
      "certificate_expired",
      `Certificado vencido em ${row.expires_at}. Envie um certificado válido para transmitir.`,
    );
  }
  if (slot === "proxy" && settings.proxy_expires_at && settings.proxy_expires_at < today) {
    throw new EsocialError(
      "certificate_expired",
      `Procuração do contador vencida em ${settings.proxy_expires_at}. Renove a procuração para transmitir.`,
    );
  }
}

function employerParty(settings: Settings): PartyId {
  const nrInsc = onlyDigits(settings.employer_document);
  if (!nrInsc) {
    throw new EsocialError(
      "employer_document_missing",
      "Documento do empregador (CNPJ/CPF) não configurado no eSocial.",
    );
  }
  return { tpInsc: settings.employer_document_type === "cpf" ? 2 : 1, nrInsc };
}

function transmitterParty(
  settings: Settings,
  slot: Slot,
  cert: CertificateInfo,
  employer: PartyId,
): PartyId {
  if (slot === "own") return employer;
  const doc = onlyDigits(settings.proxy_document) || cert.document || "";
  if (doc.length !== 11 && doc.length !== 14) {
    throw new EsocialError(
      "proxy_document_missing",
      "Documento do contador/procurador não configurado (CNPJ ou CPF) para o ideTransmissor.",
    );
  }
  return { tpInsc: doc.length === 14 ? 1 : 2, nrInsc: doc };
}

// ---------------------------------------------------------------------------
// SOAP com mTLS (certificado A1 do cliente).
// Caminho principal: Deno.createHttpClient({ cert, key }) com PEM extraído
// do PKCS#12 + fetch({ client }). Fallback: node:https com Agent pfx.
// Nenhum dos dois é garantido no runtime das Edge Functions sem prova com
// certificado real em produção restrita; falha vira erro de rede traduzido,
// sem vazar segredo.
// ---------------------------------------------------------------------------
async function soapPost(args: {
  url: string;
  method: "EnviarLoteEventos" | "ConsultarLoteEventos";
  body: string;
  cert: CertificateInfo;
  pfxBytes: Uint8Array;
  password: string;
}): Promise<string> {
  const headers = {
    "Content-Type": "text/xml; charset=utf-8",
    SOAPAction: `"${soapActionFor(args.method)}"`,
  };

  // deno-lint-ignore no-explicit-any
  const denoAny = Deno as any;
  if (typeof denoAny.createHttpClient === "function") {
    // deno-lint-ignore no-explicit-any
    let client: any = null;
    try {
      client = denoAny.createHttpClient({
        cert: args.cert.certPem,
        key: args.cert.privateKeyPem,
      });
      const response = await fetch(args.url, {
        method: "POST",
        headers,
        body: args.body,
        // deno-lint-ignore no-explicit-any
        client,
        signal: AbortSignal.timeout(60_000),
      } as any);
      return await response.text();
    } catch {
      throw new EsocialError(
        "network_error",
        "Falha de conexão com o webservice do eSocial (mTLS/rede). Tente novamente; se persistir, o runtime pode não aceitar certificado de cliente.",
      );
    } finally {
      try {
        client?.close?.();
      } catch { /* ignore */ }
    }
  }

  // Fallback node:https (compatibilidade Node do Deno).
  try {
    // deno-lint-ignore no-explicit-any
    const https = (await import("node:https")) as any;
    // deno-lint-ignore no-explicit-any
    const { Buffer } = (await import("node:buffer")) as any;
    const agent = new https.Agent({
      pfx: Buffer.from(args.pfxBytes),
      passphrase: args.password,
    });
    return await new Promise<string>((resolve, reject) => {
      const req = https.request(
        args.url,
        { method: "POST", headers, agent, timeout: 60_000 },
        // deno-lint-ignore no-explicit-any
        (res: any) => {
          const chunks: Uint8Array[] = [];
          res.on("data", (chunk: Uint8Array) => chunks.push(chunk));
          res.on("end", () =>
            resolve(new TextDecoder().decode(
              // deno-lint-ignore no-explicit-any
              (Buffer as any).concat(chunks),
            ))
          );
        },
      );
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      req.end(args.body);
    });
  } catch {
    throw new EsocialError(
      "network_error",
      "Falha de conexão com o webservice do eSocial (mTLS/rede). Tente novamente; se persistir, o runtime pode não aceitar certificado de cliente.",
    );
  }
}

type EventRow = {
  id: string;
  event_type: string;
  xml: string | null;
  status: string;
  batch_protocol: string | null;
};

/**
 * Aplica o retorno de processamento: recibo -> transmitted; ocorrência de
 * erro -> transmission_error detalhado mantendo validated (reenvio possível).
 * Evento ainda em processamento não é alterado.
 */
async function applyConsulta(
  service: SupabaseClient,
  companyId: string,
  actorId: string,
  protocol: string,
  consulta: ConsultaResponse,
  knownEvents: EventRow[],
): Promise<Array<Record<string, unknown>>> {
  const byEventId = new Map<string, EventRow>();
  for (const event of knownEvents) {
    const evtId = event.xml ? extractEventId(event.xml) : null;
    if (evtId) byEventId.set(evtId, event);
  }

  const results: Array<Record<string, unknown>> = [];
  for (const retorno of consulta.eventos) {
    const event = retorno.id ? byEventId.get(retorno.id) : undefined;
    if (!event) continue;
    if (retorno.nrRecibo) {
      await service
        .from("esocial_events")
        .update({
          status: "transmitted",
          receipt_number: retorno.nrRecibo,
          transmitted_at: new Date().toISOString(),
          transmitted_by: actorId,
          batch_protocol: protocol,
          transmission_error: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", event.id)
        .eq("company_id", companyId);
      results.push({
        id: event.id,
        event_type: event.event_type,
        event_id: retorno.id,
        status: "transmitted",
        receipt_number: retorno.nrRecibo,
      });
    } else if (retorno.ocorrencias.length > 0 || (retorno.cdResposta && retorno.cdResposta !== "201")) {
      const detail = [
        retorno.cdResposta ? `cdResposta ${retorno.cdResposta}` : null,
        retorno.descResposta,
        formatOcorrencias(retorno.ocorrencias) || null,
      ].filter(Boolean).join(" — ");
      await service
        .from("esocial_events")
        .update({
          transmission_error: detail || "Evento rejeitado pelo eSocial sem detalhe.",
          batch_protocol: protocol,
          updated_at: new Date().toISOString(),
        })
        .eq("id", event.id)
        .eq("company_id", companyId)
        .eq("status", "validated");
      results.push({
        id: event.id,
        event_type: event.event_type,
        event_id: retorno.id,
        status: "validated",
        error: detail,
      });
    } else {
      results.push({
        id: event.id,
        event_type: event.event_type,
        event_id: retorno.id,
        status: "processing",
      });
    }
  }
  return results;
}

async function consultBatch(args: {
  service: SupabaseClient;
  companyId: string;
  actorId: string;
  settings: Settings;
  cert: CertificateInfo;
  pfxBytes: Uint8Array;
  password: string;
  protocol: string;
  knownEvents: EventRow[];
}): Promise<{ consulta: ConsultaResponse; results: Array<Record<string, unknown>> }> {
  const urls = ESOCIAL_URLS[args.settings.environment] ?? ESOCIAL_URLS.restricted;
  const body = buildSoapEnvelope("ConsultarLoteEventos", buildConsultaXml(args.protocol));
  const responseXml = await soapPost({
    url: urls.consultar,
    method: "ConsultarLoteEventos",
    body,
    cert: args.cert,
    pfxBytes: args.pfxBytes,
    password: args.password,
  });
  let consulta: ConsultaResponse;
  try {
    consulta = parseConsultaResponse(responseXml);
  } catch {
    throw new EsocialError(
      "government_error",
      "Resposta da consulta ao eSocial não pôde ser interpretada.",
    );
  }
  if (consulta.soapFault) {
    throw new EsocialError(
      "government_error",
      `eSocial recusou a consulta do lote: ${consulta.soapFault}`,
    );
  }
  const results = await applyConsulta(
    args.service,
    args.companyId,
    args.actorId,
    args.protocol,
    consulta,
    args.knownEvents,
  );
  return { consulta, results };
}

// ---------------------------------------------------------------------------
// Ações
// ---------------------------------------------------------------------------
async function actionCertificateStatus(
  service: SupabaseClient,
  companyId: string,
): Promise<Response> {
  const { data, error } = await service
    .from("esocial_certificate_vault")
    .select("slot, file_name, file_size, holder, expires_at, fingerprint, uploaded_at")
    .eq("company_id", companyId);
  if (error) throw new EsocialError("internal_error", "Falha ao ler o cofre do certificado.");
  const slots: Record<string, unknown> = { own: null, proxy: null };
  for (const row of data ?? []) {
    slots[row.slot] = {
      holder: row.holder,
      expires_at: row.expires_at,
      file_name: row.file_name,
      file_size: row.file_size,
      fingerprint: row.fingerprint,
      uploaded_at: row.uploaded_at,
    };
  }
  return json({
    ok: true,
    vault_key_configured: Boolean(Deno.env.get("ESOCIAL_VAULT_KEY")),
    slots,
  });
}

async function actionUploadCertificate(
  service: SupabaseClient,
  companyId: string,
  actorId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const slot = String(body.slot ?? "");
  if (slot !== "own" && slot !== "proxy") {
    throw new EsocialError("invalid_slot", "Slot inválido: use 'own' ou 'proxy'.");
  }
  const fileName = String(body.file_name ?? "").trim();
  if (!/\.(pfx|p12)$/i.test(fileName)) {
    throw new EsocialError(
      "invalid_file",
      "Envie o certificado A1 em arquivo .pfx ou .p12.",
    );
  }
  const password = String(body.password ?? "");
  if (!password || password.length > 200) {
    throw new EsocialError("invalid_file", "Informe a senha do certificado.");
  }
  let fileBytes: Uint8Array;
  try {
    fileBytes = base64ToBytes(String(body.file_base64 ?? ""));
  } catch {
    throw new EsocialError("invalid_file", "Arquivo do certificado inválido (base64).");
  }
  if (fileBytes.length === 0 || fileBytes.length > MAX_CERT_BYTES) {
    throw new EsocialError(
      "file_too_large",
      "Arquivo do certificado vazio ou acima de 100 KB.",
    );
  }

  // Abre antes de gravar: prova a senha e extrai titular/validade.
  // Senha errada ou arquivo inválido não grava nada.
  const cert = openPkcs12(fileBytes, password);
  const expiresAt = cert.notAfter.toISOString().slice(0, 10);
  const expired = cert.notAfter.getTime() < Date.now();

  const key = await vaultKey();
  const encryptedFile = await encryptSecret(
    key,
    fileBytes,
    vaultAad(companyId, slot, "file"),
  );
  const encryptedPassword = await encryptSecret(
    key,
    new TextEncoder().encode(password),
    vaultAad(companyId, slot, "password"),
  );

  const now = new Date().toISOString();
  const { error: upsertError } = await service
    .from("esocial_certificate_vault")
    .upsert(
      {
        company_id: companyId,
        slot,
        ciphertext_file: encryptedFile.ciphertext,
        iv_file: encryptedFile.iv,
        ciphertext_password: encryptedPassword.ciphertext,
        iv_password: encryptedPassword.iv,
        file_name: fileName,
        file_size: fileBytes.length,
        holder: cert.holder,
        expires_at: expiresAt,
        fingerprint: cert.fingerprint,
        uploaded_by: actorId,
        uploaded_at: now,
        updated_at: now,
      },
      { onConflict: "company_id,slot" },
    );
  if (upsertError) {
    throw new EsocialError("internal_error", "Falha ao guardar o certificado no cofre.");
  }

  if (slot === "own") {
    await service
      .from("company_esocial_settings")
      .update({
        certificate_status: "configured",
        certificate_holder: cert.holder,
        certificate_expires_at: expiresAt,
        certificate_file_name: fileName,
        certificate_file_size: fileBytes.length,
        certificate_noted_at: now,
        updated_at: now,
      })
      .eq("company_id", companyId);
  } else {
    // Metadados da procuração a partir do certificado do contador
    // (o documento do procurador continua o que a tela configurou).
    await service
      .from("company_esocial_settings")
      .update({
        proxy_holder_name: cert.holder,
        proxy_expires_at: expiresAt,
        updated_at: now,
      })
      .eq("company_id", companyId);
  }

  await audit(service, companyId, actorId, "certificate_uploaded", {
    slot,
    holder: cert.holder,
    expires_at: expiresAt,
    file_name: fileName,
    file_size: fileBytes.length,
    fingerprint: cert.fingerprint,
    expired,
  });

  return json({
    ok: true,
    slot,
    holder: cert.holder,
    document: cert.document,
    expires_at: expiresAt,
    expired,
    file_name: fileName,
    file_size: fileBytes.length,
    fingerprint: cert.fingerprint,
  });
}

async function actionRemoveCertificate(
  service: SupabaseClient,
  companyId: string,
  actorId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const slot = String(body.slot ?? "");
  if (slot !== "own" && slot !== "proxy") {
    throw new EsocialError("invalid_slot", "Slot inválido: use 'own' ou 'proxy'.");
  }
  const { data: removed, error } = await service
    .from("esocial_certificate_vault")
    .delete()
    .eq("company_id", companyId)
    .eq("slot", slot)
    .select("holder, fingerprint");
  if (error) throw new EsocialError("internal_error", "Falha ao remover o certificado do cofre.");

  if (slot === "own") {
    await service
      .from("company_esocial_settings")
      .update({
        certificate_status: "not_configured",
        certificate_holder: null,
        certificate_expires_at: null,
        certificate_file_name: null,
        certificate_file_size: null,
        certificate_noted_at: null,
        updated_at: new Date().toISOString(),
      })
      .eq("company_id", companyId);
  }
  // Slot proxy: proxy_holder_name/proxy_expires_at descrevem a procuração
  // configurada na tela, não só o arquivo; ficam como estão.

  await audit(service, companyId, actorId, "certificate_removed", {
    slot,
    removed: (removed ?? []).length > 0,
    holder: removed?.[0]?.holder ?? null,
    fingerprint: removed?.[0]?.fingerprint ?? null,
  });

  return json({ ok: true, slot, removed: (removed ?? []).length > 0 });
}

async function actionTransmit(
  service: SupabaseClient,
  companyId: string,
  actorId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const settings = await loadSettings(service, companyId);
  const slot = slotForSettings(settings);
  const row = await loadVaultRow(service, companyId, slot);
  assertCertificateUsable(settings, slot, row);
  const employer = employerParty(settings);

  let query = service
    .from("esocial_events")
    .select("id, event_type, xml, status, batch_protocol")
    .eq("company_id", companyId)
    .eq("status", "validated")
    .order("created_at", { ascending: true })
    .limit(MAX_EVENTS_PER_TRANSMIT);
  if (Array.isArray(body.event_ids) && body.event_ids.length > 0) {
    const ids = body.event_ids.map(String).filter(isUuid).slice(0, MAX_EVENTS_PER_TRANSMIT);
    if (ids.length === 0) {
      throw new EsocialError("invalid_body", "event_ids inválido.");
    }
    query = query.in("id", ids);
  }
  const { data: eventsData, error: eventsError } = await query;
  if (eventsError) throw new EsocialError("internal_error", "Falha ao buscar eventos validados.");
  const events = (eventsData ?? []) as EventRow[];
  const signable = events.filter((event) => event.xml);
  if (signable.length === 0) {
    return json({
      ok: true,
      environment: settings.environment,
      slot,
      batches: [],
      message: "Nenhum evento validado aguardando transmissão.",
    });
  }

  const { cert, pfxBytes, password } = await openVaultCertificate(companyId, slot, row);
  if (cert.notAfter.getTime() < Date.now()) {
    throw new EsocialError(
      "certificate_expired",
      "Certificado vencido. Envie um certificado válido para transmitir.",
    );
  }
  const transmitter = transmitterParty(settings, slot, cert, employer);
  const urls = ESOCIAL_URLS[settings.environment] ?? ESOCIAL_URLS.restricted;

  // Assina e separa por grupo (um lote por grupo).
  const byGroup = new Map<number, Array<{ row: EventRow; id: string; eventXml: string }>>();
  for (const event of signable) {
    const signed = signEventXml(event.xml as string, cert);
    const group = EVENT_GROUPS[event.event_type] ?? 2;
    const list = byGroup.get(group) ?? [];
    list.push({ row: event, id: signed.eventId, eventXml: signed.eventXml });
    byGroup.set(group, list);
  }

  const batches: Array<Record<string, unknown>> = [];
  for (const [group, groupEvents] of [...byGroup.entries()].sort((a, b) => a[0] - b[0])) {
    const loteXml = buildLoteXml({
      group,
      employer,
      transmitter,
      events: groupEvents.map((e) => ({ id: e.id, eventXml: e.eventXml })),
    });
    const soapBody = buildSoapEnvelope("EnviarLoteEventos", loteXml);
    const responseXml = await soapPost({
      url: urls.enviar,
      method: "EnviarLoteEventos",
      body: soapBody,
      cert,
      pfxBytes,
      password,
    });
    let envio;
    try {
      envio = parseEnvioResponse(responseXml);
    } catch {
      throw new EsocialError(
        "government_error",
        "Resposta do envio ao eSocial não pôde ser interpretada.",
      );
    }

    if (envio.soapFault || !envio.protocoloEnvio) {
      const detail = [
        envio.soapFault,
        envio.cdResposta ? `cdResposta ${envio.cdResposta}` : null,
        envio.descResposta,
        formatOcorrencias(envio.ocorrencias) || null,
      ].filter(Boolean).join(" — ") || "Lote recusado pelo eSocial sem detalhe.";
      for (const e of groupEvents) {
        await service
          .from("esocial_events")
          .update({
            transmission_error: detail,
            updated_at: new Date().toISOString(),
          })
          .eq("id", e.row.id)
          .eq("company_id", companyId)
          .eq("status", "validated");
      }
      batches.push({
        group,
        protocol: null,
        cd_resposta: envio.cdResposta,
        desc_resposta: envio.descResposta,
        error: detail,
        events: groupEvents.map((e) => ({
          id: e.row.id,
          event_type: e.row.event_type,
          event_id: e.id,
          status: "validated",
          error: detail,
        })),
      });
      continue;
    }

    const protocol = envio.protocoloEnvio;
    // Grava o protocolo já no envio: se a consulta imediata não concluir,
    // check_batch reconsulta depois pelo mesmo protocolo.
    for (const e of groupEvents) {
      await service
        .from("esocial_events")
        .update({
          batch_protocol: protocol,
          transmission_error: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", e.row.id)
        .eq("company_id", companyId)
        .eq("status", "validated");
    }

    // Uma tentativa imediata de consulta (o processamento é assíncrono;
    // cdResposta 101 = aguardando, reconsultar com check_batch).
    let consultaInfo: Record<string, unknown> = { attempted: false };
    let eventResults: Array<Record<string, unknown>> = groupEvents.map((e) => ({
      id: e.row.id,
      event_type: e.row.event_type,
      event_id: e.id,
      status: "processing",
    }));
    try {
      const { consulta, results } = await consultBatch({
        service,
        companyId,
        actorId,
        settings,
        cert,
        pfxBytes,
        password,
        protocol,
        knownEvents: groupEvents.map((e) => e.row),
      });
      consultaInfo = {
        attempted: true,
        cd_resposta: consulta.cdResposta,
        desc_resposta: consulta.descResposta,
      };
      if (results.length > 0) eventResults = results;
    } catch (err) {
      consultaInfo = {
        attempted: true,
        error: err instanceof EsocialError ? err.message : "Falha na consulta imediata.",
      };
    }

    batches.push({
      group,
      protocol,
      cd_resposta: envio.cdResposta,
      desc_resposta: envio.descResposta,
      consulta: consultaInfo,
      events: eventResults,
    });
  }

  await audit(service, companyId, actorId, "transmit", {
    environment: settings.environment,
    slot,
    event_count: signable.length,
    batches: batches.map((b) => ({
      group: b.group,
      protocol: b.protocol,
      cd_resposta: b.cd_resposta,
      events: (b.events as Array<Record<string, unknown>>).map((e) => ({
        id: e.id,
        event_type: e.event_type,
        status: e.status,
        receipt_number: e.receipt_number ?? null,
      })),
    })),
  });

  return json({
    ok: true,
    environment: settings.environment,
    slot,
    limit_reached: events.length >= MAX_EVENTS_PER_TRANSMIT,
    batches,
  });
}

async function actionCheckBatch(
  service: SupabaseClient,
  companyId: string,
  actorId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const protocol = String(body.protocol ?? "").trim();
  if (!protocol || protocol.length > 100) {
    throw new EsocialError("invalid_body", "Informe o protocolo do lote.");
  }
  const settings = await loadSettings(service, companyId);
  const slot = slotForSettings(settings);
  const row = await loadVaultRow(service, companyId, slot);
  assertCertificateUsable(settings, slot, row);

  const { data: eventsData, error } = await service
    .from("esocial_events")
    .select("id, event_type, xml, status, batch_protocol")
    .eq("company_id", companyId)
    .eq("batch_protocol", protocol);
  if (error) throw new EsocialError("internal_error", "Falha ao buscar eventos do lote.");
  const events = (eventsData ?? []) as EventRow[];

  const { cert, pfxBytes, password } = await openVaultCertificate(companyId, slot, row);
  const { consulta, results } = await consultBatch({
    service,
    companyId,
    actorId,
    settings,
    cert,
    pfxBytes,
    password,
    protocol,
    knownEvents: events,
  });

  await audit(service, companyId, actorId, "check_batch", {
    environment: settings.environment,
    slot,
    protocol,
    cd_resposta: consulta.cdResposta,
    desc_resposta: consulta.descResposta,
    events: results.map((e) => ({
      id: e.id,
      event_type: e.event_type,
      status: e.status,
      receipt_number: e.receipt_number ?? null,
    })),
  });

  return json({
    ok: true,
    environment: settings.environment,
    slot,
    protocol,
    cd_resposta: consulta.cdResposta,
    desc_resposta: consulta.descResposta,
    // 101 = lote aguardando processamento; reconsultar depois.
    processing: consulta.cdResposta === "101",
    events: results,
  });
}

// ---------------------------------------------------------------------------
// Handler: autenticação + autorização antes de qualquer ação.
// ---------------------------------------------------------------------------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") {
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
  const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
  const service = createClient(SUPABASE_URL, SERVICE_KEY);

  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader) {
      return json(
        { ok: false, error: "unauthorized", message: "Sessão necessária." },
        401,
      );
    }
    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData, error: userError } = await userClient.auth.getUser();
    if (userError || !userData?.user) {
      return json(
        { ok: false, error: "unauthorized", message: "Sessão inválida ou expirada." },
        401,
      );
    }
    const actorId = userData.user.id;

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return json({ ok: false, error: "invalid_body", message: "Corpo inválido." }, 400);
    }
    const action = String(body.action ?? "");
    const companyId = String(body.company_id ?? "");
    if (!isUuid(companyId)) {
      return json(
        { ok: false, error: "invalid_company", message: "Empresa inválida." },
        400,
      );
    }

    // Autorização com o client do usuário: hr_can_manage_payroll usa
    // auth.uid() internamente, então o company_id só é aceito se o
    // usuário realmente gerencia folha/RH nesta empresa.
    const { data: canManage, error: rpcError } = await userClient.rpc(
      "hr_can_manage_payroll",
      { p_company_id: companyId },
    );
    if (rpcError || canManage !== true) {
      return json(
        {
          ok: false,
          error: "forbidden",
          message: "Sem permissão para gerenciar o eSocial desta empresa.",
        },
        403,
      );
    }

    switch (action) {
      case "certificate_status":
        return await actionCertificateStatus(service, companyId);
      case "upload_certificate":
        return await actionUploadCertificate(service, companyId, actorId, body);
      case "remove_certificate":
        return await actionRemoveCertificate(service, companyId, actorId, body);
      case "transmit":
        return await actionTransmit(service, companyId, actorId, body);
      case "check_batch":
        return await actionCheckBatch(service, companyId, actorId, body);
      default:
        return json(
          { ok: false, error: "unknown_action", message: "Ação desconhecida." },
          400,
        );
    }
  } catch (err) {
    if (err instanceof EsocialError) {
      const status = err.code === "vault_key_missing" ? 503 : 400;
      return errorJson(err, status);
    }
    // Nunca logar o erro bruto (pode conter dado sensível de biblioteca).
    console.error("esocial-transmit internal error");
    return json(
      { ok: false, error: "internal_error", message: "Erro interno ao processar o eSocial." },
      500,
    );
  }
});
