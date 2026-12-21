// ============================================================================
// esocial-core — núcleo puro do eSocial (sem Deno, sem Supabase).
//
// Contém: parser XML mínimo, canonicalização exclusiva (exc-c14n),
// assinatura XMLDSig enveloped dos eventos, abertura de PKCS#12 (.pfx/.p12)
// com node-forge, criptografia AES-256-GCM do cofre, montagem do lote
// EnvioLoteEventos v1_1_0, envelope SOAP e leitura das respostas do governo.
//
// Por que separado do index.ts: este arquivo só depende de node-forge e de
// APIs web padrão (crypto.subtle, atob/btoa, TextEncoder), então o MESMO
// código que roda na Edge Function pode ser testado localmente com node
// (certificado autoassinado, assinar e verificar a assinatura) sem governo
// e sem Supabase. No deploy, o deno.json ao lado mapeia "node-forge" para
// npm:node-forge@1.3.1.
//
// Canonicalização exclusiva — por que uma implementação própria é segura aqui:
// os XMLs de evento são gerados pelo nosso builder (src/lib/esocial.ts) num
// formato muito regular: um único namespace default (o do evento), nenhum
// prefixo, o único atributo é Id no elemento evt, sem comentários, CDATA ou
// conteúdo misto além da indentação. Mesmo assim o canonicalizador abaixo
// implementa a regra geral do exc-c14n para esse formato: declara no ápice
// apenas os namespaces visivelmente utilizados, ordena atributos, escapa
// texto/atributos conforme a especificação e preserva os nós de texto
// (inclusive a indentação), que fazem parte do digest.
//
// Ponto crítico do digest (transform enveloped-signature): o verificador
// remove o elemento Signature da árvore e canonicaliza o que sobra,
// INCLUINDO os nós de texto de indentação ao redor da assinatura. Por isso
// signEventXml insere a Signature na árvore primeiro e só então calcula o
// digest sobre a árvore final sem a Signature — exatamente o que o governo
// vai recalcular. Calcular o digest antes de inserir geraria divergência
// pelos espaços em volta da assinatura.
// ============================================================================
import forge from "node-forge";

// ---------------------------------------------------------------------------
// Erros com código estável (a tela traduz; nunca carregar segredo na mensagem)
// ---------------------------------------------------------------------------
export class EsocialError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Base64 <-> bytes (chunked para não estourar a pilha com spread)
// ---------------------------------------------------------------------------
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64.replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBinaryString(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return binary;
}

// ---------------------------------------------------------------------------
// XML mínimo: elementos, atributos, texto, entidades, CDATA, comentários.
// Suficiente para os XMLs que geramos e para as respostas SOAP do eSocial
// (que usam prefixos de namespace — tratamos por nome local).
// ---------------------------------------------------------------------------
export type XmlElement = {
  kind: "element";
  name: string;
  attrs: Array<[string, string]>;
  children: XmlNode[];
};
export type XmlText = { kind: "text"; text: string };
export type XmlNode = XmlElement | XmlText;

function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (_m, entity: string) => {
      if (entity === "amp") return "&";
      if (entity === "lt") return "<";
      if (entity === "gt") return ">";
      if (entity === "quot") return '"';
      if (entity === "apos") return "'";
      if (entity.startsWith("#x")) {
        return String.fromCodePoint(parseInt(entity.slice(2), 16));
      }
      return String.fromCodePoint(parseInt(entity.slice(1), 10));
    },
  );
}

export function parseXml(xml: string): XmlElement {
  let pos = 0;
  const len = xml.length;

  function fail(msg: string): never {
    throw new EsocialError("invalid_xml", `XML inválido: ${msg}`);
  }

  function parseElement(): XmlElement {
    // pos aponta para '<' de abertura (não é '</', '<!', '<?').
    pos++; // consome '<'
    const nameMatch = /^[^\s/>]+/.exec(xml.slice(pos));
    if (!nameMatch) fail("nome de elemento esperado");
    const name = nameMatch[0];
    pos += name.length;
    const attrs: Array<[string, string]> = [];
    for (;;) {
      while (pos < len && /\s/.test(xml[pos])) pos++;
      if (xml.startsWith("/>", pos)) {
        pos += 2;
        return { kind: "element", name, attrs, children: [] };
      }
      if (xml[pos] === ">") {
        pos++;
        break;
      }
      const attrMatch = /^[^\s=/>]+/.exec(xml.slice(pos));
      if (!attrMatch) fail(`atributo inválido em <${name}>`);
      const attrName = attrMatch[0];
      pos += attrName.length;
      while (pos < len && /\s/.test(xml[pos])) pos++;
      if (xml[pos] !== "=") fail(`'=' esperado após atributo ${attrName}`);
      pos++;
      while (pos < len && /\s/.test(xml[pos])) pos++;
      const quote = xml[pos];
      if (quote !== '"' && quote !== "'") fail("valor de atributo sem aspas");
      const end = xml.indexOf(quote, pos + 1);
      if (end < 0) fail("valor de atributo não fechado");
      // Normalização de atributo (XML): tab/quebra de linha viram espaço.
      const rawValue = xml.slice(pos + 1, end).replace(/[\t\r\n]/g, " ");
      attrs.push([attrName, decodeEntities(rawValue)]);
      pos = end + 1;
    }
    const children: XmlNode[] = [];
    for (;;) {
      if (pos >= len) fail(`</${name}> não encontrado`);
      if (xml.startsWith("</", pos)) {
        const end = xml.indexOf(">", pos);
        if (end < 0) fail("fechamento não terminado");
        const closeName = xml.slice(pos + 2, end).trim();
        if (closeName !== name) fail(`esperado </${name}>, veio </${closeName}>`);
        pos = end + 1;
        return { kind: "element", name, attrs, children };
      }
      if (xml.startsWith("<!--", pos)) {
        const end = xml.indexOf("-->", pos);
        if (end < 0) fail("comentário não fechado");
        pos = end + 3;
        continue;
      }
      if (xml.startsWith("<![CDATA[", pos)) {
        const end = xml.indexOf("]]>", pos);
        if (end < 0) fail("CDATA não fechado");
        children.push({ kind: "text", text: xml.slice(pos + 9, end) });
        pos = end + 3;
        continue;
      }
      if (xml.startsWith("<?", pos)) {
        const end = xml.indexOf("?>", pos);
        if (end < 0) fail("instrução de processamento não fechada");
        pos = end + 2;
        continue;
      }
      if (xml[pos] === "<") {
        children.push(parseElement());
        continue;
      }
      const next = xml.indexOf("<", pos);
      const rawText = next < 0 ? xml.slice(pos) : xml.slice(pos, next);
      // Normalização de fim de linha (XML): CRLF/CR viram LF.
      children.push({
        kind: "text",
        text: decodeEntities(rawText.replace(/\r\n?/g, "\n")),
      });
      pos = next < 0 ? len : next;
    }
  }

  // Prólogo: declaração, PIs, comentários e DOCTYPE simples são pulados.
  for (;;) {
    while (pos < len && /\s/.test(xml[pos])) pos++;
    if (xml.startsWith("<?", pos)) {
      const end = xml.indexOf("?>", pos);
      if (end < 0) fail("declaração não fechada");
      pos = end + 2;
      continue;
    }
    if (xml.startsWith("<!--", pos)) {
      const end = xml.indexOf("-->", pos);
      if (end < 0) fail("comentário não fechado");
      pos = end + 3;
      continue;
    }
    if (xml.startsWith("<!DOCTYPE", pos)) {
      const end = xml.indexOf(">", pos);
      if (end < 0) fail("DOCTYPE não fechado");
      pos = end + 1;
      continue;
    }
    break;
  }
  if (xml[pos] !== "<") fail("elemento raiz não encontrado");
  return parseElement();
}

export function localName(name: string): string {
  const idx = name.indexOf(":");
  return idx >= 0 ? name.slice(idx + 1) : name;
}

export function attrValue(el: XmlElement, name: string): string | null {
  for (const [k, v] of el.attrs) if (k === name) return v;
  return null;
}

export function textContent(node: XmlNode): string {
  if (node.kind === "text") return node.text;
  return node.children.map(textContent).join("");
}

export function findAll(node: XmlNode, local: string, out: XmlElement[] = []): XmlElement[] {
  if (node.kind !== "element") return out;
  if (localName(node.name) === local) out.push(node);
  for (const child of node.children) findAll(child, local, out);
  return out;
}

export function findFirst(node: XmlNode, local: string): XmlElement | null {
  if (node.kind !== "element") return null;
  if (localName(node.name) === local) return node;
  for (const child of node.children) {
    const found = findFirst(child, local);
    if (found) return found;
  }
  return null;
}

export function childText(el: XmlElement, local: string): string | null {
  for (const child of el.children) {
    if (child.kind === "element" && localName(child.name) === local) {
      const value = textContent(child).trim();
      return value === "" ? null : value;
    }
  }
  return null;
}

function escapeText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(text: string): string {
  return escapeText(text).replace(/"/g, "&quot;");
}

/** Serializa a árvore como está (ordem de atributos preservada). */
export function serializeXml(node: XmlNode): string {
  if (node.kind === "text") return escapeText(node.text);
  const attrs = node.attrs
    .map(([k, v]) => ` ${k}="${escapeAttr(v)}"`)
    .join("");
  if (node.children.length === 0) return `<${node.name}${attrs}/>`;
  return `<${node.name}${attrs}>${node.children.map(serializeXml).join("")}</${node.name}>`;
}

// ---------------------------------------------------------------------------
// Canonicalização exclusiva (http://www.w3.org/2001/10/xml-exc-c14n#)
// para o formato dos nossos XMLs (namespace default único, sem prefixos
// além dos que aparecem nas respostas SOAP — que não canonicalizamos).
// ---------------------------------------------------------------------------
function c14nEscapeText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r/g, "&#xD;");
}

function c14nEscapeAttr(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/"/g, "&quot;")
    .replace(/\t/g, "&#x9;")
    .replace(/\n/g, "&#xA;")
    .replace(/\r/g, "&#xD;");
}

type NsMap = Record<string, string>;

/**
 * Canonicaliza a subárvore de `apex`.
 * - `inheritedNs`: namespaces em escopo vindos dos ancestrais fora da
 *   subárvore (ex.: o xmlns do <eSocial> para o elemento evt; o xmlns da
 *   <Signature> para o <SignedInfo>).
 * - `exclude`: elemento removido do conjunto (a Signature, no digest
 *   enveloped) — os nós de texto ao redor permanecem, como no verificador.
 */
export function exclusiveC14n(
  apex: XmlElement,
  inheritedNs: NsMap = {},
  exclude: XmlElement | null = null,
): string {
  function render(
    node: XmlNode,
    inScope: NsMap,
    rendered: NsMap,
  ): string {
    if (node.kind === "text") return c14nEscapeText(node.text);
    if (exclude !== null && node === exclude) return "";

    const declared: NsMap = {};
    const plainAttrs: Array<[string, string]> = [];
    for (const [k, v] of node.attrs) {
      if (k === "xmlns") declared[""] = v;
      else if (k.startsWith("xmlns:")) declared[k.slice(6)] = v;
      else plainAttrs.push([k, v]);
    }
    const scope: NsMap = { ...inScope, ...declared };

    // Namespaces visivelmente utilizados: prefixo do elemento (ou o
    // default, se sem prefixo) e prefixos dos atributos.
    const utilized = new Set<string>();
    const elPrefix = node.name.includes(":") ? node.name.split(":")[0] : "";
    utilized.add(elPrefix);
    for (const [k] of plainAttrs) {
      if (k.includes(":")) utilized.add(k.split(":")[0]);
    }

    const nsToRender: Array<[string, string]> = [];
    const nextRendered: NsMap = { ...rendered };
    for (const prefix of utilized) {
      if (prefix === "xml") continue; // implícito, nunca declarado
      const uri = scope[prefix] ?? "";
      if ((rendered[prefix] ?? "") !== uri) {
        nsToRender.push([prefix, uri]);
        nextRendered[prefix] = uri;
      }
    }
    // Ordem c14n: namespace default primeiro, depois por prefixo.
    nsToRender.sort((a, b) =>
      a[0] === "" ? -1 : b[0] === "" ? 1 : a[0] < b[0] ? -1 : 1
    );

    // Atributos: sem namespace primeiro; depois por (URI, nome local).
    const sortedAttrs = [...plainAttrs].sort((a, b) => {
      const aPrefix = a[0].includes(":") ? a[0].split(":")[0] : null;
      const bPrefix = b[0].includes(":") ? b[0].split(":")[0] : null;
      const aUri = aPrefix === null ? "" : scope[aPrefix] ?? "";
      const bUri = bPrefix === null ? "" : scope[bPrefix] ?? "";
      if (aUri !== bUri) return aUri < bUri ? -1 : 1;
      const aLocal = localName(a[0]);
      const bLocal = localName(b[0]);
      return aLocal < bLocal ? -1 : aLocal > bLocal ? 1 : 0;
    });

    let out = `<${node.name}`;
    for (const [prefix, uri] of nsToRender) {
      out += prefix === ""
        ? ` xmlns="${c14nEscapeAttr(uri)}"`
        : ` xmlns:${prefix}="${c14nEscapeAttr(uri)}"`;
    }
    for (const [k, v] of sortedAttrs) {
      out += ` ${k}="${c14nEscapeAttr(v)}"`;
    }
    out += ">";
    for (const child of node.children) {
      out += render(child, scope, nextRendered);
    }
    out += `</${node.name}>`;
    return out;
  }

  return render(apex, inheritedNs, {});
}

// ---------------------------------------------------------------------------
// PKCS#12 (.pfx/.p12) via node-forge.
// Testado localmente: abre tanto o formato legado (3DES/RC2) quanto o
// moderno (AES-256 + PBKDF2, padrão do OpenSSL 3 / exportação recente do
// Windows). Senha errada falha na verificação do MAC.
// ---------------------------------------------------------------------------
export type CertificateInfo = {
  holder: string;
  /** Documento (CNPJ/CPF, só dígitos) extraído do CN ICP-Brasil, se houver. */
  document: string | null;
  notBefore: Date;
  notAfter: Date;
  /** SHA-256 hex do certificado X.509 (DER). */
  fingerprint: string;
  certDerBase64: string;
  certPem: string;
  privateKeyPem: string;
  // Objetos do node-forge (só em memória, nunca serializar/logar).
  certificate: unknown;
  privateKey: unknown;
};

export function openPkcs12(bytes: Uint8Array, password: string): CertificateInfo {
  let p12: ReturnType<typeof forge.pkcs12.pkcs12FromAsn1>;
  try {
    const asn1 = forge.asn1.fromDer(bytesToBinaryString(bytes));
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, password);
  } catch {
    throw new EsocialError(
      "invalid_certificate_or_password",
      "Não foi possível abrir o certificado: arquivo inválido ou senha incorreta.",
    );
  }

  const certBags =
    p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? [];
  const shrouded =
    p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[
      forge.pki.oids.pkcs8ShroudedKeyBag
    ] ?? [];
  const plainKeys =
    p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] ?? [];
  const keyBag = [...shrouded, ...plainKeys].find((bag) => bag.key);
  const certs = certBags.map((bag) => bag.cert).filter(Boolean);
  if (!keyBag?.key || certs.length === 0) {
    throw new EsocialError(
      "invalid_certificate_or_password",
      "O arquivo não contém par certificado + chave privada (esperado um A1 .pfx/.p12).",
    );
  }
  const privateKey = keyBag.key;

  // Certificado do titular é o que casa com a chave privada (o arquivo
  // pode trazer também a cadeia da AC; assinar com o da AC seria errado).
  const keyModulus = (privateKey as { n?: { toString(radix: number): string } }).n
    ?.toString(16);
  const certificate =
    certs.find((cert) => {
      const pub = cert.publicKey as { n?: { toString(radix: number): string } };
      return keyModulus !== undefined && pub.n?.toString(16) === keyModulus;
    }) ?? certs[0];

  const cn = certificate.subject.getField("CN")?.value as string | undefined;
  const holder = (cn ?? "").trim() || "Titular não identificado";
  // ICP-Brasil: CN costuma ser "NOME:CNPJ" ou "NOME:CPF".
  let document: string | null = null;
  const cnDoc = /:(\d{11}|\d{14})\s*$/.exec(holder);
  if (cnDoc) document = cnDoc[1];

  const certDer = forge.asn1.toDer(forge.pki.certificateToAsn1(certificate)).getBytes();
  const md = forge.md.sha256.create();
  md.update(certDer);

  return {
    holder,
    document,
    notBefore: certificate.validity.notBefore,
    notAfter: certificate.validity.notAfter,
    fingerprint: md.digest().toHex(),
    certDerBase64: forge.util.encode64(certDer),
    certPem: forge.pki.certificateToPem(certificate),
    privateKeyPem: forge.pki.privateKeyToPem(privateKey),
    certificate,
    privateKey,
  };
}

// ---------------------------------------------------------------------------
// Assinatura XMLDSig enveloped do evento (padrão exigido pelo eSocial):
// Signature dentro do elemento evt, Reference URI="#<Id>", transforms
// enveloped-signature + exc-c14n, DigestMethod SHA-256, SignatureMethod
// RSA-SHA256, KeyInfo/X509Data/X509Certificate.
// ---------------------------------------------------------------------------
const DSIG_NS = "http://www.w3.org/2000/09/xmldsig#";
const EXC_C14N = "http://www.w3.org/2001/10/xml-exc-c14n#";
const ENVELOPED = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";
const SHA256_DIGEST = "http://www.w3.org/2001/04/xmlenc#sha256";
const RSA_SHA256 = "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256";

function el(
  name: string,
  attrs: Array<[string, string]> = [],
  children: XmlNode[] = [],
): XmlElement {
  return { kind: "element", name, attrs, children };
}

function textEl(name: string, text: string): XmlElement {
  return el(name, [], [{ kind: "text", text }]);
}

export type SignedEvent = {
  eventId: string;
  /** XML completo assinado, com declaração (para conferência/download). */
  signedXml: string;
  /** XML assinado sem declaração (para embutir no lote). */
  eventXml: string;
  digestValue: string;
};

export function extractEventId(xml: string): string | null {
  const match = /<evt\w+\s+Id="([^"]+)"/.exec(xml);
  return match ? match[1] : null;
}

export function signEventXml(xml: string, cert: CertificateInfo): SignedEvent {
  const root = parseXml(xml);
  if (localName(root.name) !== "eSocial") {
    throw new EsocialError("invalid_xml", "XML do evento sem raiz <eSocial>.");
  }
  const evt = root.children.find(
    (child): child is XmlElement => child.kind === "element",
  );
  if (!evt) throw new EsocialError("invalid_xml", "XML do evento sem elemento evt.");
  const eventId = attrValue(evt, "Id");
  if (!eventId) {
    throw new EsocialError("invalid_xml", "Elemento do evento sem atributo Id.");
  }
  if (findFirst(evt, "Signature")) {
    throw new EsocialError("invalid_xml", "Evento já contém assinatura.");
  }
  // Namespace default em escopo no evt (declarado no <eSocial>).
  const rootDefaultNs = attrValue(root, "xmlns") ?? "";

  const digestValueEl = textEl("DigestValue", "");
  const signatureValueEl = textEl("SignatureValue", "");
  const signedInfo = el("SignedInfo", [], [
    el("CanonicalizationMethod", [["Algorithm", EXC_C14N]]),
    el("SignatureMethod", [["Algorithm", RSA_SHA256]]),
    el("Reference", [["URI", `#${eventId}`]], [
      el("Transforms", [], [
        el("Transform", [["Algorithm", ENVELOPED]]),
        el("Transform", [["Algorithm", EXC_C14N]]),
      ]),
      el("DigestMethod", [["Algorithm", SHA256_DIGEST]]),
      digestValueEl,
    ]),
  ]);
  const signature = el("Signature", [["xmlns", DSIG_NS]], [
    signedInfo,
    signatureValueEl,
    el("KeyInfo", [], [
      el("X509Data", [], [textEl("X509Certificate", cert.certDerBase64)]),
    ]),
  ]);

  // Insere como último filho do evt, antes do nó de texto final de
  // indentação (se houver), com a mesma indentação dos irmãos.
  const lastChild = evt.children[evt.children.length - 1];
  if (lastChild?.kind === "text" && /^\s*$/.test(lastChild.text)) {
    evt.children.splice(evt.children.length - 1, 0, { kind: "text", text: "\n    " }, signature);
  } else {
    evt.children.push(signature);
  }

  // Digest sobre a árvore FINAL sem a Signature (o que o verificador
  // recalcula após o transform enveloped).
  const digestInput = exclusiveC14n(evt, { "": rootDefaultNs }, signature);
  const digestMd = forge.md.sha256.create();
  digestMd.update(digestInput, "utf8");
  const digestValue = forge.util.encode64(digestMd.digest().getBytes());
  digestValueEl.children = [{ kind: "text", text: digestValue }];

  // Assina o SignedInfo canonicalizado (exc-c14n; o xmlns da Signature
  // entra no ápice por ser o namespace visivelmente utilizado).
  const signedInfoC14n = exclusiveC14n(signedInfo, { "": DSIG_NS });
  const signMd = forge.md.sha256.create();
  signMd.update(signedInfoC14n, "utf8");
  const privateKey = cert.privateKey as {
    sign(md: unknown): string;
  };
  const signatureBytes = privateKey.sign(signMd);
  signatureValueEl.children = [
    { kind: "text", text: forge.util.encode64(signatureBytes) },
  ];

  const eventXml = serializeXml(root);
  return {
    eventId,
    signedXml: `<?xml version="1.0" encoding="UTF-8"?>\n${eventXml}\n`,
    eventXml,
    digestValue,
  };
}

// ---------------------------------------------------------------------------
// Cofre: AES-256-GCM com chave do secret ESOCIAL_VAULT_KEY (base64, 32
// bytes). IV aleatório de 12 bytes por segredo. AAD amarra o ciphertext à
// empresa, ao slot e à finalidade (arquivo x senha), para um ciphertext
// copiado para outra empresa/slot não descriptografar.
// ---------------------------------------------------------------------------
export async function importVaultKey(base64Key: string): Promise<CryptoKey> {
  let raw: Uint8Array;
  try {
    raw = base64ToBytes(base64Key.trim());
  } catch {
    throw new EsocialError(
      "vault_key_missing",
      "Chave do cofre (ESOCIAL_VAULT_KEY) inválida: esperado base64 de 32 bytes.",
    );
  }
  if (raw.length !== 32) {
    throw new EsocialError(
      "vault_key_missing",
      "Chave do cofre (ESOCIAL_VAULT_KEY) inválida: esperado base64 de 32 bytes.",
    );
  }
  return await crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

export function vaultAad(companyId: string, slot: string, purpose: "file" | "password"): string {
  return `${companyId}:${slot}:${purpose}`;
}

export async function encryptSecret(
  key: CryptoKey,
  plaintext: Uint8Array,
  aad: string,
): Promise<{ ciphertext: string; iv: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: iv as BufferSource,
      additionalData: new TextEncoder().encode(aad) as BufferSource,
    },
    key,
    plaintext as BufferSource,
  );
  return { ciphertext: bytesToBase64(new Uint8Array(cipher)), iv: bytesToBase64(iv) };
}

export async function decryptSecret(
  key: CryptoKey,
  ciphertextBase64: string,
  ivBase64: string,
  aad: string,
): Promise<Uint8Array> {
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: base64ToBytes(ivBase64) as BufferSource,
        additionalData: new TextEncoder().encode(aad) as BufferSource,
      },
      key,
      base64ToBytes(ciphertextBase64) as BufferSource,
    );
    return new Uint8Array(plain);
  } catch {
    throw new EsocialError(
      "vault_decrypt_error",
      "Não foi possível abrir o cofre do certificado (chave do cofre trocada ou dado corrompido). Reenvie o certificado.",
    );
  }
}

// ---------------------------------------------------------------------------
// Lote EnvioLoteEventos v1_1_0 e envelope SOAP 1.1.
// Estrutura conforme o Manual de Orientação do Desenvolvedor do eSocial:
//   <eSocial xmlns=".../schema/lote/eventos/envio/v1_1_0">
//     <envioLoteEventos grupo="1|2|3">
//       <ideEmpregador/><ideTransmissor/>
//       <eventos><evento Id="...">XML assinado do evento</evento></eventos>
//     </envioLoteEventos>
//   </eSocial>
// SOAP: método EnviarLoteEventos (parâmetro loteEventos) e
// ConsultarLoteEventos (parâmetro consulta), namespace de serviço
// http://www.esocial.gov.br/servicos/empregador/lote/eventos/envio/v1_1_0.
// SOAPAction no padrão WCF:
//   .../v1_1_0/servicoEnviarLoteEventos/EnviarLoteEventos
//   .../v1_1_0/servicoConsultarLoteEventos/ConsultarLoteEventos
// (confirmar no WSDL na primeira prova em produção restrita).
// ---------------------------------------------------------------------------
export const EVENT_GROUPS: Record<string, number> = {
  "S-1000": 1, // tabelas
  "S-2200": 2, // não periódicos
  "S-2206": 2,
  "S-2299": 2,
  "S-2230": 2,
  "S-1200": 3, // periódicos
  "S-1210": 3,
};

export type PartyId = { tpInsc: number; nrInsc: string };

function partyXml(tag: string, party: PartyId): string {
  return `<${tag}><tpInsc>${party.tpInsc}</tpInsc><nrInsc>${escapeText(party.nrInsc)}</nrInsc></${tag}>`;
}

export function buildLoteXml(args: {
  group: number;
  employer: PartyId;
  transmitter: PartyId;
  events: Array<{ id: string; eventXml: string }>;
}): string {
  const eventos = args.events
    .map((event) => `<evento Id="${escapeAttr(event.id)}">${event.eventXml}</evento>`)
    .join("");
  return (
    `<eSocial xmlns="http://www.esocial.gov.br/schema/lote/eventos/envio/v1_1_0">` +
    `<envioLoteEventos grupo="${args.group}">` +
    partyXml("ideEmpregador", args.employer) +
    partyXml("ideTransmissor", args.transmitter) +
    `<eventos>${eventos}</eventos>` +
    `</envioLoteEventos></eSocial>`
  );
}

export function buildConsultaXml(protocol: string): string {
  return (
    `<eSocial xmlns="http://www.esocial.gov.br/schema/lote/eventos/envio/consulta/v1_1_0">` +
    `<consultaLoteEventos><protocoloEnvio>${escapeText(protocol)}</protocoloEnvio></consultaLoteEventos>` +
    `</eSocial>`
  );
}

const SERVICE_NS =
  "http://www.esocial.gov.br/servicos/empregador/lote/eventos/envio/v1_1_0";

export function soapActionFor(method: "EnviarLoteEventos" | "ConsultarLoteEventos"): string {
  return method === "EnviarLoteEventos"
    ? `${SERVICE_NS}/servicoEnviarLoteEventos/EnviarLoteEventos`
    : `${SERVICE_NS}/servicoConsultarLoteEventos/ConsultarLoteEventos`;
}

export function buildSoapEnvelope(
  method: "EnviarLoteEventos" | "ConsultarLoteEventos",
  innerXml: string,
): string {
  const param = method === "EnviarLoteEventos" ? "loteEventos" : "consulta";
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:v1="${SERVICE_NS}">` +
    `<soap:Header/><soap:Body>` +
    `<v1:${method}><v1:${param}>${innerXml}</v1:${param}></v1:${method}>` +
    `</soap:Body></soap:Envelope>`
  );
}

// ---------------------------------------------------------------------------
// Leitura das respostas (por nome local, tolerante a prefixos).
// Envio: retornoEnvioLoteEventos > status (cdResposta/descResposta),
// dadosRecepcaoLote > protocoloEnvio; 201 = lote recebido.
// Consulta: retornoProcessamentoLoteEventos > status (101 = aguardando
// processamento, 201 = processado), retornoEventos > evento[Id] >
// retornoEvento > status, dadosRecepcaoEvento > nrRecibo, ocorrencias.
// ---------------------------------------------------------------------------
export type Ocorrencia = {
  tipo: string | null;
  codigo: string | null;
  descricao: string | null;
  localizacao: string | null;
};

function parseOcorrencias(scope: XmlElement): Ocorrencia[] {
  return findAll(scope, "ocorrencia").map((oc) => ({
    tipo: childText(oc, "tipo"),
    codigo: childText(oc, "codigo"),
    descricao: childText(oc, "descricao"),
    localizacao: childText(oc, "localizacao"),
  }));
}

export function formatOcorrencias(ocorrencias: Ocorrencia[]): string {
  return ocorrencias
    .map((oc) => {
      const parts = [
        oc.codigo ? `[${oc.codigo}]` : null,
        oc.descricao,
        oc.localizacao ? `(${oc.localizacao})` : null,
      ].filter(Boolean);
      return parts.join(" ");
    })
    .filter(Boolean)
    .join("; ");
}

function statusOf(scope: XmlElement): { cdResposta: string | null; descResposta: string | null } {
  const status = findFirst(scope, "status");
  if (!status) return { cdResposta: null, descResposta: null };
  return {
    cdResposta: childText(status, "cdResposta"),
    descResposta: childText(status, "descResposta"),
  };
}

export type EnvioResponse = {
  cdResposta: string | null;
  descResposta: string | null;
  protocoloEnvio: string | null;
  ocorrencias: Ocorrencia[];
  soapFault: string | null;
};

export function parseEnvioResponse(xml: string): EnvioResponse {
  const root = parseXml(xml);
  const fault = findFirst(root, "Fault");
  if (fault) {
    return {
      cdResposta: null,
      descResposta: null,
      protocoloEnvio: null,
      ocorrencias: [],
      soapFault: childText(fault, "faultstring") ?? textContent(fault).trim().slice(0, 500),
    };
  }
  const retorno = findFirst(root, "retornoEnvioLoteEventos") ?? root;
  const { cdResposta, descResposta } = statusOf(retorno);
  const dados = findFirst(retorno, "dadosRecepcaoLote");
  return {
    cdResposta,
    descResposta,
    protocoloEnvio: dados ? childText(dados, "protocoloEnvio") : null,
    ocorrencias: parseOcorrencias(retorno),
    soapFault: null,
  };
}

export type ConsultaEvento = {
  id: string | null;
  cdResposta: string | null;
  descResposta: string | null;
  nrRecibo: string | null;
  ocorrencias: Ocorrencia[];
};

export type ConsultaResponse = {
  cdResposta: string | null;
  descResposta: string | null;
  eventos: ConsultaEvento[];
  soapFault: string | null;
};

export function parseConsultaResponse(xml: string): ConsultaResponse {
  const root = parseXml(xml);
  const fault = findFirst(root, "Fault");
  if (fault) {
    return {
      cdResposta: null,
      descResposta: null,
      eventos: [],
      soapFault: childText(fault, "faultstring") ?? textContent(fault).trim().slice(0, 500),
    };
  }
  const retorno = findFirst(root, "retornoProcessamentoLoteEventos") ?? root;
  // Status do lote é o primeiro <status> filho direto do retorno (os dos
  // eventos ficam aninhados em retornoEventos).
  const loteStatus = retorno.children.find(
    (child): child is XmlElement =>
      child.kind === "element" && localName(child.name) === "status",
  );
  const eventos: ConsultaEvento[] = [];
  const retornoEventos = findFirst(retorno, "retornoEventos");
  if (retornoEventos) {
    for (const evento of findAll(retornoEventos, "evento")) {
      const dados = findFirst(evento, "dadosRecepcaoEvento");
      const { cdResposta, descResposta } = statusOf(evento);
      eventos.push({
        id: attrValue(evento, "Id"),
        cdResposta,
        descResposta,
        nrRecibo: dados ? childText(dados, "nrRecibo") : null,
        ocorrencias: parseOcorrencias(evento),
      });
    }
  }
  return {
    cdResposta: loteStatus ? childText(loteStatus, "cdResposta") : null,
    descResposta: loteStatus ? childText(loteStatus, "descResposta") : null,
    eventos,
    soapFault: null,
  };
}
