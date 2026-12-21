/**
 * eSocial — fundação (pedido de Luis em 16/12/2026).
 *
 * Leiaute vigente: S-1.3 (Portaria Conjunta RFB/MPS/MTE nº 13/2024,
 * produção desde 02/12/2024, consolidado até a NT 08/2026).
 *
 * IMPORTANTE — o que este módulo é e o que não é:
 * - É uma PRÉVIA fiel aos campos principais de cada evento, gerada a
 *   partir dos dados reais do Booking, para conferência, exportação e
 *   preparação do cadastro.
 * - NÃO é transmissão: assinar o XML e enviar ao eSocial exige
 *   certificado digital A1 da empresa (ou do procurador) e
 *   credenciamento, que ainda não temos. Nenhum XML daqui sai
 *   assinado e nenhum status "transmitted" é fingido.
 * - Antes de transmitir de verdade, validar cada XML contra o XSD
 *   oficial do S-1.3 e completar os cadastros de tabela que ainda não
 *   existem no sistema: S-1005 (estabelecimento: CNAE/FAP), S-1010
 *   (rubricas) e S-1020 (lotações). Onde um código de tabela ainda
 *   não tem cadastro próprio, o builder usa um valor provisório
 *   documentado no comentário do campo (codCateg 101, codLotacao 01,
 *   ideTabRubr 01) — nunca inventa dado da empresa/funcionário.
 *
 * Módulo puro: sem Supabase, sem React. Validação devolve a lista do
 * que falta, em português, para a tela mostrar antes de gerar.
 */

export const ESOCIAL_LAYOUT_VERSION = "S-1.3";
/** verProc: identificação do programa emissor (até 20 caracteres). */
export const ESOCIAL_VER_PROC = "ZailomBooking-1.0";

export type EsocialEnvironment = "restricted" | "production";
export type EsocialEventType =
  | "S-1000" | "S-2200" | "S-2206" | "S-2299" | "S-2230" | "S-1200" | "S-1210";
export type EsocialEventStatus =
  | "pending" | "validated" | "validation_error" | "exported" | "transmitted";

export interface EmployerEsocialSettings {
  environment: EsocialEnvironment;
  employer_document_type: "cnpj" | "cpf" | null;
  employer_document: string | null;
  legal_nature_code: string | null;
  cnae_preponderant: string | null;
  fap: number | null;
  tax_classification_code: string | null;
  contact_name: string | null;
  contact_cpf: string | null;
  contact_phone: string | null;
  contact_email: string | null;
  certificate_status: "not_configured" | "metadata_only" | "configured";
  certificate_holder: string | null;
  certificate_expires_at: string | null;
  // Metadados do envio do A1 (2285). O arquivo e a senha nunca são
  // guardados em tabela comum nem devolvidos para a tela: aguardam
  // cofre do serviço de assinatura.
  certificate_file_name?: string | null;
  certificate_file_size?: number | null;
  certificate_noted_at?: string | null;
  transmission_mode?: "own_certificate" | "accountant_proxy";
  proxy_holder_name?: string | null;
  proxy_document?: string | null;
  proxy_expires_at?: string | null;
  layout_version: string;
}

/**
 * Situação da validade do certificado/procuração para a tela:
 * sem data, vencido, vencendo em até 30 dias ou válido. Sem
 * certificado válido a transmissão fica bloqueada; gerar e validar
 * eventos continua funcionando.
 */
export function certificateExpiryState(
  expiresAt: string | null | undefined,
  today: Date = new Date(),
): { state: "missing" | "expired" | "expiring" | "valid"; daysLeft: number | null } {
  if (!expiresAt) return { state: "missing", daysLeft: null };
  const expiry = new Date(`${expiresAt.slice(0, 10)}T00:00:00`);
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const daysLeft = Math.round((expiry.getTime() - start.getTime()) / 86400000);
  if (daysLeft < 0) return { state: "expired", daysLeft };
  if (daysLeft <= 30) return { state: "expiring", daysLeft };
  return { state: "valid", daysLeft };
}

export interface EmployeeEsocialData {
  employee_id: string;
  company_id: string;
  cpf: string | null;
  pis_nit: string | null;
  birth_date: string | null;
  sex: "M" | "F" | null;
  marital_status:
    | "single" | "married" | "divorced" | "separated" | "widowed" | null;
  /** Código grauInstr do eSocial (01–12), guardado como texto. */
  education_level: string | null;
  street: string | null;
  number: string | null;
  complement: string | null;
  district: string | null;
  city: string | null;
  state: string | null;
  zip_code: string | null;
  bank_code: string | null;
  bank_agency: string | null;
  bank_account: string | null;
  bank_account_type: "checking" | "savings" | "salary" | "payment" | null;
}

/** Funcionário fixo como a tela carrega (employees + dados eSocial). */
export interface EsocialEmployee {
  id: string;
  name: string;
  registration_number: number | null;
  admission_date: string | null;
  is_active: boolean | null;
  data: EmployeeEsocialData | null;
}

export interface EsocialBuildOptions {
  /** Id do evento já montado; sem ele, gera no padrão do eSocial. */
  eventId?: string;
  /** Momento da geração (para Id determinístico em teste/exemplo). */
  generatedAt?: Date;
  /** Sequencial do Id quando vários eventos nascem no mesmo segundo. */
  sequence?: number;
  /** Retificação: indRetif=2 e nrRecibo do evento original. */
  rectificationReceipt?: string | null;
}

// ---------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------

export function onlyDigits(value: string | null | undefined): string {
  return (value ?? "").replace(/\D/g, "");
}

export function isValidCpf(value: string | null | undefined): boolean {
  const cpf = onlyDigits(value);
  if (cpf.length !== 11 || /^(\d)\1+$/.test(cpf)) return false;
  for (const size of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < size; i++) sum += Number(cpf[i]) * (size + 1 - i);
    let digit = (sum * 10) % 11;
    if (digit === 10) digit = 0;
    if (digit !== Number(cpf[size])) return false;
  }
  return true;
}

export function isValidCnpj(value: string | null | undefined): boolean {
  const cnpj = onlyDigits(value);
  if (cnpj.length !== 14 || /^(\d)\1+$/.test(cnpj)) return false;
  const check = (size: number) => {
    let sum = 0;
    let weight = size - 7;
    for (let i = 0; i < size; i++) {
      sum += Number(cnpj[i]) * weight--;
      if (weight < 2) weight = 9;
    }
    const rest = sum % 11;
    return (rest < 2 ? 0 : 11 - rest) === Number(cnpj[size]);
  };
  return check(12) && check(13);
}

/** CPF mascarado para lista: ***.***.789-** (nunca o número inteiro). */
export function maskCpf(value: string | null | undefined): string {
  const d = onlyDigits(value);
  if (d.length !== 11) return d ? "***" : "—";
  return `***.***.${d.slice(6, 9)}-**`;
}

/** PIS/NIT mascarado para lista. */
export function maskPis(value: string | null | undefined): string {
  const d = onlyDigits(value);
  if (d.length !== 11) return d ? "***" : "—";
  return `***.*****.${d.slice(8, 10)}-*`;
}

function esc(value: string | number): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Elemento simples; vazio/null/undefined não é emitido. */
function el(name: string, value: string | number | null | undefined, indent: number): string {
  if (value === null || value === undefined || value === "") return "";
  return `${"  ".repeat(indent)}<${name}>${esc(value)}</${name}>\n`;
}

function block(name: string, inner: string, indent: number): string {
  if (!inner.trim()) return "";
  const pad = "  ".repeat(indent);
  return `${pad}<${name}>\n${inner}${pad}</${name}>\n`;
}

function money(value: number): string {
  return value.toFixed(2);
}

function competence(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, "0")}`;
}

/** tpAmb: 1 produção, 2 produção restrita (testes). */
function tpAmb(settings: EmployerEsocialSettings): number {
  return settings.environment === "production" ? 1 : 2;
}

/** tpInsc: 1 CNPJ, 2 CPF. nrInsc: CNPJ completo ou CPF do empregador. */
function employerDoc(settings: EmployerEsocialSettings): { tpInsc: number; nrInsc: string } {
  return {
    tpInsc: settings.employer_document_type === "cpf" ? 2 : 1,
    nrInsc: onlyDigits(settings.employer_document),
  };
}

/**
 * Id do evento no padrão do eSocial:
 * "ID" + tpInsc (1) + nrInsc (14, preenchido) + AAAAMMDDHHMMSS + seq (5).
 */
function eventId(
  settings: EmployerEsocialSettings,
  opts: EsocialBuildOptions,
): string {
  if (opts.eventId) return opts.eventId;
  const { tpInsc, nrInsc } = employerDoc(settings);
  const d = opts.generatedAt ?? new Date();
  const pad = (n: number, size = 2) => String(n).padStart(size, "0");
  const stamp =
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const seq = pad(opts.sequence ?? 1, 5);
  return `ID${tpInsc}${nrInsc.padStart(14, "0")}${stamp}${seq}`;
}

const NAMESPACES: Record<EsocialEventType, string> = {
  "S-1000": "evtInfoEmpregador",
  "S-2200": "evtAdmissao",
  "S-2206": "evtAltContratual",
  "S-2299": "evtDesligamento",
  "S-2230": "evtAfastTemp",
  "S-1200": "evtRemun",
  "S-1210": "evtPgtos",
};

function wrapEvent(
  type: EsocialEventType,
  settings: EmployerEsocialSettings,
  opts: EsocialBuildOptions,
  inner: string,
): string {
  const ns = NAMESPACES[type];
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<eSocial xmlns="http://www.esocial.gov.br/schema/evt/${ns}/v_S_01_03_00">\n` +
    `  <${ns} Id="${esc(eventId(settings, opts))}">\n` +
    inner +
    `  </${ns}>\n</eSocial>\n`
  );
}

/** ideEvento comum; periodic events acrescentam indApuracao/perApur. */
function ideEvento(
  settings: EmployerEsocialSettings,
  opts: EsocialBuildOptions,
  extra: { indApuracao?: number; perApur?: string } = {},
): string {
  const rectifying = Boolean(opts.rectificationReceipt);
  return block(
    "ideEvento",
    el("indRetif", rectifying ? 2 : 1, 3) +
      el("nrRecibo", rectifying ? opts.rectificationReceipt : null, 3) +
      el("indApuracao", extra.indApuracao ?? null, 3) +
      el("perApur", extra.perApur ?? null, 3) +
      el("tpAmb", tpAmb(settings), 3) +
      // procEmi 1 = aplicativo do empregador.
      el("procEmi", 1, 3) +
      el("verProc", ESOCIAL_VER_PROC, 3),
    2,
  );
}

function ideEmpregador(settings: EmployerEsocialSettings): string {
  const { tpInsc, nrInsc } = employerDoc(settings);
  return block(
    "ideEmpregador",
    el("tpInsc", tpInsc, 3) + el("nrInsc", nrInsc, 3),
    2,
  );
}

function ideVinculo(employee: EsocialEmployee): string {
  return block(
    "ideVinculo",
    el("cpfTrab", onlyDigits(employee.data?.cpf), 3) +
      el("matricula", registration(employee), 3),
    2,
  );
}

function registration(employee: EsocialEmployee): string {
  return employee.registration_number
    ? String(employee.registration_number).padStart(4, "0")
    : employee.id.slice(0, 8);
}

// ---------------------------------------------------------------------
// Validação — lista do que falta, em português
// ---------------------------------------------------------------------

function missingEmployer(settings: EmployerEsocialSettings | null): string[] {
  if (!settings) return ["Configuração do eSocial da empresa não preenchida"];
  const errors: string[] = [];
  if (!settings.employer_document_type || !settings.employer_document) {
    errors.push("Documento do empregador (CNPJ ou CPF) não informado");
  } else if (
    settings.employer_document_type === "cnpj" &&
    !isValidCnpj(settings.employer_document)
  ) {
    errors.push("CNPJ do empregador inválido");
  } else if (
    settings.employer_document_type === "cpf" &&
    !isValidCpf(settings.employer_document)
  ) {
    errors.push("CPF do empregador inválido");
  }
  return errors;
}

function missingEmployeeBasics(employee: EsocialEmployee): string[] {
  const errors: string[] = [];
  const data = employee.data;
  if (!data?.cpf) errors.push(`CPF de ${employee.name} não informado`);
  else if (!isValidCpf(data.cpf)) errors.push(`CPF de ${employee.name} inválido`);
  return errors;
}

/** Pendências cadastrais do funcionário (aba Dados dos funcionários). */
export function employeeEsocialPendencies(employee: EsocialEmployee): string[] {
  const data = employee.data;
  const errors: string[] = [...missingEmployeeBasics(employee)];
  if (!data?.pis_nit) errors.push("PIS/NIT não informado");
  else if (onlyDigits(data.pis_nit).length !== 11)
    errors.push("PIS/NIT deve ter 11 dígitos");
  if (!data?.birth_date) errors.push("Data de nascimento não informada");
  if (!data?.sex) errors.push("Sexo não informado");
  if (!data?.marital_status) errors.push("Estado civil não informado");
  if (!data?.education_level) errors.push("Escolaridade não informada");
  if (!data?.street || !data?.number || !data?.district || !data?.city ||
      !data?.state || !data?.zip_code)
    errors.push("Endereço incompleto (rua, número, bairro, cidade, UF e CEP)");
  if (!employee.admission_date) errors.push("Data de admissão não informada");
  return errors;
}

export function validateS1000(
  settings: EmployerEsocialSettings | null,
): string[] {
  const errors = missingEmployer(settings);
  if (!settings) return errors;
  if (!settings.tax_classification_code)
    errors.push("Classificação tributária (classTrib) não informada");
  if (!settings.legal_nature_code)
    errors.push("Natureza jurídica não informada");
  if (!settings.cnae_preponderant)
    errors.push("CNAE preponderante não informado");
  if (settings.fap === null || settings.fap === undefined)
    errors.push("FAP não informado");
  if (!settings.contact_name)
    errors.push("Nome do contato do empregador não informado");
  if (!settings.contact_cpf) errors.push("CPF do contato não informado");
  else if (!isValidCpf(settings.contact_cpf))
    errors.push("CPF do contato inválido");
  return errors;
}

/** Jornada contratual (horContratual) derivada da escala (EC 141/2026). */
export interface EsocialJourneyInput {
  tpJornada: number | null;
  weeklyHours: number | null;
  description: string;
  night: boolean;
  pendingReason?: string | null;
}

export interface S2200Input {
  employee: EsocialEmployee;
  /** Salário fixo mensal (vrSalFx); sem ele o S-2200 fica incompleto. */
  fixedSalary: number | null;
  /** codCateg; padrão conservador 101 (empregado geral CLT). */
  categoryCode?: string;
  jobTitle?: string | null;
  /** Jornada derivada da escala; obrigatória na admissão nova. */
  journey?: EsocialJourneyInput | null;
}

export function validateS2200(
  settings: EmployerEsocialSettings | null,
  input: S2200Input,
): string[] {
  const errors = [
    ...missingEmployer(settings),
    ...employeeEsocialPendencies(input.employee),
  ];
  if (input.fixedSalary === null || input.fixedSalary <= 0)
    errors.push(
      `Salário fixo de ${input.employee.name} desconhecido (sem holerite calculado para usar como referência)`,
    );
  errors.push(...journeyErrors(input.journey, input.employee.admission_date ?? ""));
  return errors;
}

/** Validação do tpJornada na data do fato (NT S-1.3 08/2026). */
export function journeyErrors(
  journey: EsocialJourneyInput | null | undefined,
  changeDate: string,
): string[] {
  if (!journey || !journey.tpJornada) {
    return [
      journey?.pendingReason ??
        "Jornada não derivável da escala: configure a jornada/escala do setor ou ajuste o código manualmente em RH → eSocial → Jornada dos vínculos.",
    ];
  }
  const errors: string[] = [];
  if (changeDate && changeDate < "2026-12-01" && journey.tpJornada >= 13) {
    errors.push("Códigos de jornada 13–19 só valem a partir de 01/12/2026.");
  }
  if (changeDate >= "2026-12-16" && ![2, 7, 9].includes(journey.tpJornada) && journey.tpJornada < 13) {
    errors.push("A partir de 16/12/2026 os códigos antigos 3–6 não são aceitos (EC 141/2026).");
  }
  if (!journey.weeklyHours || journey.weeklyHours <= 0) {
    errors.push("Horas semanais da jornada (qtdHrsSem) não informadas.");
  }
  return errors;
}

export interface S2206Input {
  employee: EsocialEmployee;
  /** dtAlteracao (AAAA-MM-DD). */
  changeDate: string;
  /** dscAlt: descrição da alteração. */
  description: string;
  journey: EsocialJourneyInput | null;
  categoryCode?: string;
  jobTitle?: string | null;
  terminationDate?: string | null;
}

export function validateS2206(
  settings: EmployerEsocialSettings | null,
  input: S2206Input,
): string[] {
  const errors = [
    ...missingEmployer(settings),
    ...missingEmployeeBasics(input.employee),
    ...journeyErrors(input.journey, input.changeDate),
  ];
  if (!input.changeDate) errors.push("Data da alteração não informada");
  if (input.employee.admission_date && input.changeDate < input.employee.admission_date)
    errors.push("Data da alteração anterior à admissão");
  if (input.terminationDate && input.changeDate > input.terminationDate)
    errors.push("Data da alteração posterior ao desligamento");
  return errors;
}

export type TerminationType =
  | "resignation"
  | "dismissal_without_cause"
  | "dismissal_with_cause"
  | "mutual_agreement"
  | "contract_end";

/**
 * Motivo de desligamento (mtvDeslig, Tabela 19 do eSocial), mapeamento
 * conservador dos tipos que o Booking já registra. Conferir na Tabela
 * 19 vigente antes da transmissão real — em especial o acordo do
 * art. 484-A da CLT (33) e o término de contrato por prazo (04).
 */
export const TERMINATION_REASON_CODES: Record<TerminationType, string> = {
  dismissal_without_cause: "01", // iniciativa do empregador, sem justa causa
  resignation: "02", // iniciativa do empregado (pedido de demissão)
  dismissal_with_cause: "03", // iniciativa do empregador, com justa causa
  contract_end: "04", // término do contrato de trabalho por prazo determinado
  mutual_agreement: "33", // rescisão por acordo entre as partes (art. 484-A)
};

export interface S2299Input {
  employee: EsocialEmployee;
  terminationType: TerminationType;
  /** dtDeslig: último dia trabalhado (AAAA-MM-DD). */
  lastWorkDate: string;
  /** dtAvPrv: data do aviso prévio, quando houver. */
  noticeDate?: string | null;
  reason?: string | null;
}

export function validateS2299(
  settings: EmployerEsocialSettings | null,
  input: S2299Input,
): string[] {
  const errors = [
    ...missingEmployer(settings),
    ...missingEmployeeBasics(input.employee),
  ];
  if (!input.lastWorkDate) errors.push("Data do desligamento não informada");
  if (!TERMINATION_REASON_CODES[input.terminationType])
    errors.push(`Tipo de desligamento sem código eSocial: ${input.terminationType}`);
  return errors;
}

/**
 * Motivo de afastamento (codMotAfast, Tabela 18 do eSocial).
 * Falta (absence) e folga (dayoff) NÃO são afastamento do S-2230 e
 * ficam de fora de propósito. Conferir na Tabela 18 vigente antes da
 * transmissão real.
 */
export const ABSENCE_REASON_CODES: Record<string, string> = {
  vacation: "15", // gozo de férias
  sick_leave: "03", // doença/acidente não relacionado ao trabalho
  leave: "05", // afastamento/licença (genérico — detalhar antes de transmitir)
  // paternity_leave não tem código fixo: o motivo (46–52) vem do
  // trecho da licença (employee_paternity_leave_segments).
};

export interface S2230Input {
  employee: EsocialEmployee;
  /** vacation | sick_leave | leave | paternity_leave. */
  absenceType: string;
  startDate: string;
  endDate: string | null;
  reason?: string | null;
  /** codMotAfast explícito (trecho de paternidade 46–52). */
  reasonCode?: string | null;
}

export function validateS2230(
  settings: EmployerEsocialSettings | null,
  input: S2230Input,
): string[] {
  const errors = [
    ...missingEmployer(settings),
    ...missingEmployeeBasics(input.employee),
  ];
  const reasonCode = input.reasonCode ?? ABSENCE_REASON_CODES[input.absenceType];
  if (!reasonCode)
    errors.push(
      `Tipo de ausência "${input.absenceType}" não gera S-2230 (falta/folga não é afastamento)`,
    );
  if (input.absenceType === "paternity_leave") {
    const code = Number(reasonCode);
    if (!(code >= 46 && code <= 52))
      errors.push("Licença-paternidade exige motivo Tabela 18 entre 46 e 52 (53 é maternidade).");
    if (input.startDate && input.startDate < "2027-01-01")
      errors.push("Motivos 46–52 só valem a partir de 01/01/2027; antes disso a licença é falta justificada sem S-2230 obrigatório.");
  }
  if (!input.startDate) errors.push("Data de início do afastamento não informada");
  if (input.endDate && input.endDate < input.startDate)
    errors.push("Data de término do afastamento anterior ao início");
  return errors;
}

export interface EsocialRemunerationItem {
  code: string;
  name: string;
  amount: number;
}

export interface S1200Input {
  employee: EsocialEmployee;
  competenceYear: number;
  competenceMonth: number;
  items: EsocialRemunerationItem[];
  categoryCode?: string;
}

export function validateS1200(
  settings: EmployerEsocialSettings | null,
  input: S1200Input,
): string[] {
  const errors = [
    ...missingEmployer(settings),
    ...missingEmployeeBasics(input.employee),
  ];
  if (!input.competenceYear || !input.competenceMonth)
    errors.push("Competência (ano/mês) não informada");
  if (!input.items.some((i) => i.amount > 0))
    errors.push(
      `Sem verbas no holerite de ${input.employee.name} na competência ${competence(input.competenceYear, input.competenceMonth)}`,
    );
  return errors;
}

export interface S1210Input {
  employee: EsocialEmployee;
  competenceYear: number;
  competenceMonth: number;
  /** dtPgto (AAAA-MM-DD). */
  paymentDate: string;
  /** vrLiq: líquido pago. */
  netAmount: number;
  /** ideDmDev ligando ao S-1200 da mesma competência. */
  dmDevId: string;
}

export function validateS1210(
  settings: EmployerEsocialSettings | null,
  input: S1210Input,
): string[] {
  const errors = [
    ...missingEmployer(settings),
    ...missingEmployeeBasics(input.employee),
  ];
  if (!input.paymentDate) errors.push("Data do pagamento não informada");
  if (!(input.netAmount > 0))
    errors.push(`Valor líquido pago a ${input.employee.name} zerado ou ausente`);
  return errors;
}

// ---------------------------------------------------------------------
// Builders de XML (prévia S-1.3, sem assinatura — ver cabeçalho)
// ---------------------------------------------------------------------

export function buildS1000Xml(
  settings: EmployerEsocialSettings,
  opts: EsocialBuildOptions & { validFrom?: string } = {},
): string {
  // iniValid: competência inicial de validade (AAAA-MM).
  const now = opts.generatedAt ?? new Date();
  const iniValid =
    opts.validFrom ?? competence(now.getFullYear(), now.getMonth() + 1);
  const contato = block(
    "contato",
    el("nmCtt", settings.contact_name, 6) +
      el("cpfCtt", onlyDigits(settings.contact_cpf), 6) +
      el("foneFixo", onlyDigits(settings.contact_phone) || null, 6) +
      el("email", settings.contact_email, 6),
    5,
  );
  const infoCadastro = block(
    "infoCadastro",
    el("classTrib", settings.tax_classification_code, 5) +
      // Natureza jurídica, CNAE e FAP pertencem oficialmente ao S-1005
      // (estabelecimento), ainda sem cadastro próprio; vão na prévia
      // para o dado não se perder e devem migrar para o S-1005 antes
      // da transmissão real.
      el("natJurid", settings.legal_nature_code, 5) +
      el("cnaePrep", onlyDigits(settings.cnae_preponderant) || null, 5) +
      el("fap", settings.fap !== null ? settings.fap.toFixed(4) : null, 5) +
      el("indCoop", 0, 5) +
      el("indConstr", 0, 5) +
      el("indDesFolha", 0, 5) +
      el("indOptRegEletron", 0, 5) +
      contato +
      block("infoOrgInternacional", el("indAcordoIsenMulta", 0, 6), 5),
    4,
  );
  const inner =
    ideEvento(settings, opts) +
    ideEmpregador(settings) +
    block(
      "infoEmpregador",
      block(
        "inclusao",
        block("idePeriodo", el("iniValid", iniValid, 5), 4) + infoCadastro,
        3,
      ),
      2,
    );
  return wrapEvent("S-1000", settings, opts, inner);
}

const MARITAL_STATUS_CODES: Record<string, number> = {
  single: 1, married: 2, divorced: 3, separated: 4, widowed: 5,
};

export function buildS2200Xml(
  settings: EmployerEsocialSettings,
  input: S2200Input,
  opts: EsocialBuildOptions = {},
): string {
  const { employee } = input;
  const data = employee.data;
  const endereco = block(
    "endereco",
    block(
      "brasil",
      // tpLograd/codMunic (IBGE) ainda não têm cadastro; a prévia leva
      // logradouro/bairro/CEP/UF e o codMunic entra antes de transmitir.
      el("dscLograd", data?.street, 6) +
        el("nrLograd", data?.number, 6) +
        el("complemento", data?.complement, 6) +
        el("bairro", data?.district, 6) +
        el("cep", onlyDigits(data?.zip_code) || null, 6) +
        el("uf", data?.state, 6),
      5,
    ),
    4,
  );
  const trabalhador = block(
    "trabalhador",
    el("cpfTrab", onlyDigits(data?.cpf), 4) +
      el("nmTrab", employee.name, 4) +
      el("sexo", data?.sex, 4) +
      // racaCor 6 = não informado (o Booking não coleta esse dado).
      el("racaCor", 6, 4) +
      el("estCiv", data?.marital_status
        ? MARITAL_STATUS_CODES[data.marital_status]
        : null, 4) +
      el("grauInstr", data?.education_level, 4) +
      block(
        "nascimento",
        el("dtNascto", data?.birth_date, 5) +
          // 105 = Brasil (Tabela 06); nacionalidade estrangeira ainda
          // não tem cadastro próprio.
          el("paisNascto", 105, 5) +
          el("paisNac", 105, 5),
        4,
      ) +
      endereco,
    3,
  );
  const vinculo = block(
    "vinculo",
    el("matricula", registration(employee), 4) +
      el("tpRegTrab", 1, 4) + // 1 = CLT
      el("tpRegPrev", 1, 4) + // 1 = RGPS
      el("cadIni", "N", 4) +
      block(
        "infoRegimeTrab",
        block(
          "infoCeletista",
          el("dtAdm", employee.admission_date, 6) +
            el("tpAdmissao", 1, 6) + // admissão normal
            el("indAdmissao", 1, 6) + // normal (não decorrente de ação fiscal/judicial)
            el("tpRegJor", 1, 6) + // submetido a horário de trabalho
            el("natAtividade", 1, 6), // trabalho urbano
          5,
        ),
        4,
      ) +
      block(
        "infoContrato",
        el("nmCargo", input.jobTitle ?? null, 5) +
          // codCateg 101 = empregado geral (conservador, sem cadastro
          // de categorias ainda).
          el("codCateg", input.categoryCode ?? "101", 5) +
          block(
            "remuneracao",
            el("vrSalFx",
              input.fixedSalary !== null ? money(input.fixedSalary) : null, 6) +
              el("undSalFixo", 5, 6), // 5 = mensal
            5,
          ) +
          block("duracao", el("tpContr", 1, 6), 5) + // prazo indeterminado
          horContratual(input.journey, 5),
        4,
      ),
    3,
  );
  const inner =
    ideEvento(settings, opts) +
    ideEmpregador(settings) +
    trabalhador +
    vinculo;
  return wrapEvent("S-2200", settings, opts, inner);
}

function horContratual(
  journey: EsocialJourneyInput | null | undefined, indent: number,
): string {
  if (!journey?.tpJornada) return "";
  return block(
    "horContratual",
    el("qtdHrsSem",
      journey.weeklyHours ? journey.weeklyHours.toFixed(2) : null, indent + 1) +
      el("tpJornada", journey.tpJornada, indent + 1) +
      // tmpParc 0 = não é tempo parcial (12x36 exige 0, NT 07/2026).
      el("tmpParc", 0, indent + 1) +
      el("horNoturno", journey.night ? "S" : "N", indent + 1) +
      el("dscJorn", journey.description, indent + 1),
    indent,
  );
}

export function buildS2206Xml(
  settings: EmployerEsocialSettings,
  input: S2206Input,
  opts: EsocialBuildOptions = {},
): string {
  const inner =
    ideEvento(settings, opts) +
    ideEmpregador(settings) +
    ideVinculo(input.employee) +
    block(
      "altContratual",
      el("dtAlteracao", input.changeDate, 3) +
        el("dscAlt", input.description, 3) +
        block(
          "infoContrato",
          el("nmCargo", input.jobTitle ?? null, 4) +
            el("codCateg", input.categoryCode ?? "101", 4) +
            horContratual(input.journey, 4),
          3,
        ),
      2,
    );
  return wrapEvent("S-2206", settings, opts, inner);
}

export function buildS2299Xml(
  settings: EmployerEsocialSettings,
  input: S2299Input,
  opts: EsocialBuildOptions = {},
): string {
  const inner =
    ideEvento(settings, opts) +
    ideEmpregador(settings) +
    ideVinculo(input.employee) +
    block(
      "infoDeslig",
      el("mtvDeslig", TERMINATION_REASON_CODES[input.terminationType], 3) +
        el("dtDeslig", input.lastWorkDate, 3) +
        el("dtAvPrv", input.noticeDate ?? null, 3) +
        el("indPagtoAPI", "N", 3) +
        el("pensAlim", 0, 3) + // sem pensão alimentícia cadastrada
        el("observacoes", input.reason ?? null, 3),
      // verbasResc (verbas rescisórias) fica fora da prévia: a
      // remuneração da rescisão está no holerite e entra no S-1200 da
      // competência; detalhar aqui exige o S-1010 de rubricas.
      2,
    );
  return wrapEvent("S-2299", settings, opts, inner);
}

export function buildS2230Xml(
  settings: EmployerEsocialSettings,
  input: S2230Input,
  opts: EsocialBuildOptions = {},
): string {
  const inner =
    ideEvento(settings, opts) +
    ideEmpregador(settings) +
    ideVinculo(input.employee) +
    block(
      "infoAfastamento",
      block(
        "iniAfastamento",
        el("dtIniAfast", input.startDate, 4) +
          el("codMotAfast", input.reasonCode ?? ABSENCE_REASON_CODES[input.absenceType], 4) +
          el("observacao", input.reason ?? null, 4),
        3,
      ) +
        (input.endDate
          ? block("fimAfastamento", el("dtTermAfast", input.endDate, 4), 3)
          : ""),
      2,
    );
  return wrapEvent("S-2230", settings, opts, inner);
}

export function buildS1200Xml(
  settings: EmployerEsocialSettings,
  input: S1200Input,
  opts: EsocialBuildOptions = {},
): string {
  const perApur = competence(input.competenceYear, input.competenceMonth);
  const { tpInsc, nrInsc } = employerDoc(settings);
  const itens = input.items
    .filter((i) => i.amount > 0)
    .map((item) =>
      block(
        "itensRemun",
        // codRubr = código da verba no holerite; ideTabRubr 01 é
        // provisório até existir o cadastro S-1010 de rubricas.
        el("codRubr", item.code, 8) +
          el("ideTabRubr", "01", 8) +
          el("vrRubr", money(item.amount), 8),
        7,
      ),
    )
    .join("");
  const dmDev = block(
    "dmDev",
    el("ideDmDev", dmDevId(input), 4) +
      el("codCateg", input.categoryCode ?? "101", 4) +
      block(
        "infoPerApur",
        block(
          "ideEstabLot",
          el("tpInsc", tpInsc, 6) +
            el("nrInsc", nrInsc, 6) +
            // codLotacao 01 provisório até existir o S-1020.
            el("codLotacao", "01", 6) +
            block("remunPerApur", itens, 6),
          5,
        ),
        4,
      ),
    3,
  );
  const inner =
    ideEvento(settings, opts, { indApuracao: 1, perApur }) +
    ideEmpregador(settings) +
    block(
      "ideTrabalhador",
      el("cpfTrab", onlyDigits(input.employee.data?.cpf), 3),
      2,
    ) +
    dmDev;
  return wrapEvent("S-1200", settings, opts, inner);
}

/** ideDmDev estável ligando S-1200 e S-1210 da mesma competência. */
export function dmDevId(input: {
  employee: EsocialEmployee;
  competenceYear: number;
  competenceMonth: number;
}): string {
  return `DM${competence(input.competenceYear, input.competenceMonth).replace("-", "")}${registration(input.employee)}`;
}

export function buildS1210Xml(
  settings: EmployerEsocialSettings,
  input: S1210Input,
  opts: EsocialBuildOptions = {},
): string {
  const perApur = competence(input.competenceYear, input.competenceMonth);
  const inner =
    ideEvento(settings, opts, { perApur }) +
    ideEmpregador(settings) +
    block(
      "ideBenef",
      el("cpfBenef", onlyDigits(input.employee.data?.cpf), 3) +
        block(
          "infoPgto",
          el("dtPgto", input.paymentDate, 4) +
            el("tpPgto", 1, 4) + // pagamento de remuneração mensal
            el("perRef", perApur, 4) +
            el("ideDmDev", input.dmDevId, 4) +
            el("vrLiq", money(input.netAmount), 4),
          3,
        ),
      2,
    );
  return wrapEvent("S-1210", settings, opts, inner);
}

/** Rótulos em português para a tela. */
export const ESOCIAL_EVENT_LABELS: Record<EsocialEventType, string> = {
  "S-1000": "S-1000 · Informações do empregador",
  "S-2200": "S-2200 · Admissão",
  "S-2206": "S-2206 · Alteração contratual (jornada)",
  "S-2299": "S-2299 · Desligamento",
  "S-2230": "S-2230 · Afastamento temporário",
  "S-1200": "S-1200 · Remuneração",
  "S-1210": "S-1210 · Pagamentos",
};

export const ESOCIAL_STATUS_LABELS: Record<EsocialEventStatus, string> = {
  pending: "Pendente",
  validated: "Validado (prévia)",
  validation_error: "Erro de validação",
  exported: "Exportado",
  transmitted: "Transmitido",
};
