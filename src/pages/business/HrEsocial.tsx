import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Download,
  FileCode2,
  Landmark,
  KeyRound,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Users,
  Info,
} from "lucide-react";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { HrTabs } from "@/components/business/HrTabs";
import { ImportEsocialHistoryDialog } from "@/components/business/ImportEsocialHistoryDialog";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/lib/supabaseClient";
import { usePermissions } from "@/hooks/use-permissions";
import {
  buildS1000Xml,
  certificateExpiryState,
  buildS1200Xml,
  buildS1210Xml,
  buildS2200Xml,
  buildS2230Xml,
  buildS2299Xml,
  dmDevId,
  employeeEsocialPendencies,
  maskCpf,
  maskPis,
  validateS1000,
  validateS1200,
  validateS1210,
  validateS2200,
  validateS2230,
  validateS2299,
  ESOCIAL_EVENT_LABELS,
  ESOCIAL_STATUS_LABELS,
  type EmployeeEsocialData,
  type EmployerEsocialSettings,
  type EsocialEmployee,
  type EsocialEventStatus,
  type EsocialEventType,
  type TerminationType,
} from "@/lib/esocial";
import {
  TP_JORNADA_LABEL, TP_JORNADA_MANUAL_CODES, journeyDescription, journeyWarnings,
} from "@/lib/esocialJourney";
import {
  loadJourneyRows, queueJourneyEvents, type JourneyRow,
} from "@/lib/esocialJourneyQueue";

/**
 * eSocial (fundação, 16/12/2026): configuração do empregador, dados
 * dos funcionários fixos e fila de eventos S-1000/S-2200/S-2299/
 * S-2230/S-1200/S-1210 no leiaute S-1.3.
 *
 * Cofre + transmissão: o arquivo .pfx/.p12 e a senha são enviados
 * uma única vez para a Edge Function esocial-transmit, que os guarda
 * criptografados no servidor; nunca voltam para esta tela (só
 * titular/validade/metadados). A mesma função assina e transmite os
 * eventos validados e reconsulta o lote pelo protocolo. Sem
 * certificado válido no cofre a transmissão fica bloqueada — gerar
 * e validar eventos continua funcionando.
 */

type Row = Record<string, any>;

/** Espaço do cofre: certificado da empresa ou do procurador (contador). */
type CertificateSlot = "own" | "proxy";

/** Metadados que o cofre devolve — nunca o arquivo nem a senha. */
interface VaultCertificate {
  slot: CertificateSlot;
  holder: string | null;
  expires_at: string | null;
  file_name: string | null;
  file_size: number | null;
  fingerprint: string | null;
  uploaded_at: string | null;
}

interface TransmitResult {
  event_id: string;
  status: "transmitted" | "error";
  receipt_number?: string | null;
  error?: string | null;
}

interface TransmissionOutcome {
  results: TransmitResult[];
  protocol: string | null;
  environment: string | null;
}

const SLOT_LABELS: Record<CertificateSlot, string> = {
  own: "Certificado da empresa",
  proxy: "Certificado do procurador (contador)",
};

const MAX_CERTIFICATE_BYTES = 100 * 1024;

/**
 * Traduz o erro da Edge Function para português claro. A função pode
 * responder {ok:false, error, message} no corpo (mesmo com HTTP de
 * erro, que o supabase-js entrega em error.context) — a mensagem dela
 * já vem em português e é preferida; os códigos conhecidos têm texto
 * próprio aqui.
 */
function esocialFunctionError(data: any, invokeError: any): string {
  const code = String(data?.error ?? "");
  const message = String(data?.message ?? "").trim();
  const known: Record<string, string> = {
    vault_key_missing:
      "O cofre ainda não foi configurado no servidor (chave de criptografia ausente). Avise o suporte; nada foi guardado.",
    wrong_password:
      "Senha do certificado incorreta: não foi possível abrir o arquivo com essa senha.",
    invalid_password:
      "Senha do certificado incorreta: não foi possível abrir o arquivo com essa senha.",
    invalid_certificate:
      "Arquivo inválido: não é um certificado A1 (.pfx/.p12) válido ou está corrompido.",
    invalid_file:
      "Arquivo inválido: envie o certificado A1 em formato .pfx ou .p12.",
    certificate_expired:
      "O certificado está vencido. Renove o certificado e guarde o novo no cofre.",
    certificate_not_found:
      "Nenhum certificado guardado no cofre para esta forma de envio. Guarde o certificado antes de transmitir.",
    no_certificate:
      "Nenhum certificado guardado no cofre para esta forma de envio. Guarde o certificado antes de transmitir.",
    no_validated_events:
      "Não há eventos validados para transmitir. Gere e valide os eventos primeiro.",
  };
  if (known[code]) return known[code];
  if (message) return message;
  if (/password|senha/i.test(code))
    return "Senha do certificado incorreta: não foi possível abrir o arquivo com essa senha.";
  if (invokeError?.message)
    return `Não foi possível falar com o serviço de transmissão (${invokeError.message}). Confira a conexão e tente de novo.`;
  return "O serviço de transmissão recusou a operação. Tente de novo; se repetir, avise o suporte.";
}

/**
 * Chama a Edge Function esocial-transmit e normaliza o retorno:
 * sucesso devolve o corpo; qualquer {ok:false} ou erro de invocação
 * vira Error com mensagem em português para a tela mostrar.
 */
async function invokeEsocialTransmit(body: Record<string, unknown>): Promise<any> {
  const { data, error } = await supabase.functions.invoke("esocial-transmit", { body });
  if (error) {
    let payload: any = data ?? null;
    try {
      const context = (error as any)?.context;
      if (!payload && context && typeof context.json === "function")
        payload = await context.clone().json();
    } catch {
      // Corpo ilegível: cai na mensagem genérica abaixo.
    }
    throw new Error(esocialFunctionError(payload, error));
  }
  if (!data || data.ok === false) throw new Error(esocialFunctionError(data, null));
  return data;
}

/** Lê o arquivo escolhido como base64 (sem o prefixo data:). */
async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk)
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

const EDUCATION_OPTIONS: Array<[string, string]> = [
  ["01", "Analfabeto"],
  ["02", "Até o 5º ano incompleto do fundamental"],
  ["03", "5º ano completo do fundamental"],
  ["04", "Do 6º ao 9º ano do fundamental"],
  ["05", "Fundamental completo"],
  ["06", "Médio incompleto"],
  ["07", "Médio completo"],
  ["08", "Superior incompleto"],
  ["09", "Superior completo"],
  ["10", "Pós-graduação"],
  ["11", "Mestrado"],
  ["12", "Doutorado"],
];

const NONE = "none";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 max-w-full space-y-1.5">
      <Label>{label}</Label>
      {children}
    </div>
  );
}

function downloadFile(name: string, content: string) {
  const blob = new Blob([content], { type: "application/xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value.length === 10 ? `${value}T00:00:00` : value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleDateString("pt-BR");
}

const emptySettingsForm = {
  environment: "restricted",
  employer_document_type: NONE,
  employer_document: "",
  legal_nature_code: "",
  cnae_preponderant: "",
  fap: "",
  tax_classification_code: "",
  contact_name: "",
  contact_cpf: "",
  contact_phone: "",
  contact_email: "",
  certificate_status: "not_configured",
  certificate_holder: "",
  certificate_expires_at: "",
  certificate_file_name: "",
  certificate_file_size: "",
  transmission_mode: "own_certificate",
  proxy_holder_name: "",
  proxy_document: "",
  proxy_expires_at: "",
};

const emptyEmployeeForm: Record<string, string> = {
  cpf: "", pis_nit: "", birth_date: "", sex: NONE, marital_status: NONE,
  education_level: NONE, street: "", number: "", complement: "",
  district: "", city: "", state: "", zip_code: "", bank_code: "",
  bank_agency: "", bank_account: "", bank_account_type: NONE,
};

export default function HrEsocial() {
  const { slug } = useParams<{ slug: string }>();
  const { toast } = useToast();
  const [company, setCompany] = useState<Row | null>(null);
  const [user, setUser] = useState<any>(null);
  const [employees, setEmployees] = useState<EsocialEmployee[]>([]);
  const [savedSettings, setSavedSettings] = useState<EmployerEsocialSettings | null>(null);
  const [settingsForm, setSettingsForm] = useState(emptySettingsForm);
  // Senha do A1: digitada para guardar no cofre, enviada uma vez à
  // Edge Function e limpa da tela logo depois da tentativa.
  const [certificatePassword, setCertificatePassword] = useState("");
  const [certificateFile, setCertificateFile] = useState<File | null>(null);
  const [certificateFileInputKey, setCertificateFileInputKey] = useState(0);
  // null = ainda não consultado (ou consulta falhou); [] = cofre vazio.
  const [vaultCertificates, setVaultCertificates] = useState<VaultCertificate[] | null>(null);
  const [vaultLoading, setVaultLoading] = useState(false);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [uploadingCertificate, setUploadingCertificate] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<CertificateSlot | null>(null);
  const [removingSlot, setRemovingSlot] = useState<CertificateSlot | null>(null);
  const [transmitConfirmOpen, setTransmitConfirmOpen] = useState(false);
  const [transmitting, setTransmitting] = useState(false);
  const [transmissionError, setTransmissionError] = useState<string | null>(null);
  const [lastTransmission, setLastTransmission] = useState<TransmissionOutcome | null>(null);
  const [checkingProtocol, setCheckingProtocol] = useState<string | null>(null);
  const [events, setEvents] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [migrationMissing, setMigrationMissing] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [selectedEmployeeId, setSelectedEmployeeId] = useState("");
  const [employeeForm, setEmployeeForm] = useState(emptyEmployeeForm);
  const [savingEmployee, setSavingEmployee] = useState(false);
  const now = new Date();
  const [competenceYear, setCompetenceYear] = useState(now.getFullYear());
  const [competenceMonth, setCompetenceMonth] = useState(now.getMonth() + 1);
  const [generating, setGenerating] = useState(false);
  const [statusFilter, setStatusFilter] = useState("all");
  const [typeFilter, setTypeFilter] = useState("all");
  const [markingId, setMarkingId] = useState<string | null>(null);
  const [journeyRows, setJourneyRows] = useState<JourneyRow[]>([]);
  const [journeySelected, setJourneySelected] = useState<Set<string>>(new Set());
  const [journeyBusy, setJourneyBusy] = useState<string | null>(null);
  const [journeyInfoOpen, setJourneyInfoOpen] = useState(false);
  const [overrideDraft, setOverrideDraft] = useState<Record<string, { code: string; reason: string }>>({});
  const [markingBatch, setMarkingBatch] = useState(false);

  const { hasPermission, loading: permissionLoading, userRole } =
    usePermissions(company?.id, user);
  const isOwner =
    company?.owner_email &&
    user?.email &&
    String(company.owner_email).trim().toLowerCase() ===
      String(user.email).trim().toLowerCase();
  const isAdministrator =
    Boolean(isOwner) || userRole === "owner" || userRole === "admin";
  // Mesma regra de HrPayrollRuns / hr_can_manage_payroll (2278).
  const canManage =
    isAdministrator ||
    hasPermission("hr.manage_payslips") ||
    hasPermission("hr.manage_employees");

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);

  function noteError(error: any): boolean {
    const message = String(error?.message ?? error ?? "");
    if (/company_esocial_settings|employee_esocial_data|esocial_events/.test(message) &&
        /(does not exist|schema cache|not find)/i.test(message)) {
      setMigrationMissing(true);
      return true;
    }
    return false;
  }

  async function load() {
    setLoading(true);
    try {
      const { data: auth } = await supabase.auth.getUser();
      if (!auth.user) return;
      setUser(auth.user);
      const { data: c, error: ce } = await supabase
        .from("companies")
        .select("id,name,slug,owner_email")
        .eq("slug", slug)
        .single();
      if (ce) throw ce;
      setCompany(c);
      await loadCompanyData(c.id);
      await loadVaultCertificates(c.id);
    } catch (e: any) {
      toast({ title: "Erro ao carregar o eSocial", description: e.message, variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }

  async function loadCompanyData(companyId: string) {
    const [emps, settings, dataRows, eventRows] = await Promise.all([
      supabase
        .from("employees")
        .select("id,name,is_active,registration_number,admission_date,created_at")
        .eq("company_id", companyId)
        .eq("employee_type", "fixo")
        .neq("role", "owner")
        .order("name"),
      supabase
        .from("company_esocial_settings")
        .select("*")
        .eq("company_id", companyId)
        .maybeSingle(),
      supabase.from("employee_esocial_data").select("*").eq("company_id", companyId),
      supabase
        .from("esocial_events")
        .select("*")
        .eq("company_id", companyId)
        .order("created_at", { ascending: false })
        .limit(500),
    ]);
    if (emps.error) throw emps.error;
    for (const result of [settings, dataRows, eventRows]) {
      if (result.error && !noteError(result.error)) throw result.error;
    }
    const dataByEmployee = new Map<string, EmployeeEsocialData>(
      (dataRows.data ?? []).map((d: Row) => [d.employee_id, d as EmployeeEsocialData]),
    );
    setEmployees(
      (emps.data ?? []).map((e: Row) => ({
        id: e.id,
        name: e.name,
        registration_number: e.registration_number,
        // Mesma regra da folha: sem admissão, vale a data do cadastro.
        admission_date: e.admission_date ?? (e.created_at ? String(e.created_at).slice(0, 10) : null),
        is_active: e.is_active,
        data: dataByEmployee.get(e.id) ?? null,
      })),
    );
    if (settings.data) {
      const s = settings.data as EmployerEsocialSettings;
      setSavedSettings(s);
      setSettingsForm({
        environment: s.environment,
        employer_document_type: s.employer_document_type ?? NONE,
        employer_document: s.employer_document ?? "",
        legal_nature_code: s.legal_nature_code ?? "",
        cnae_preponderant: s.cnae_preponderant ?? "",
        fap: s.fap !== null && s.fap !== undefined ? String(s.fap) : "",
        tax_classification_code: s.tax_classification_code ?? "",
        contact_name: s.contact_name ?? "",
        contact_cpf: s.contact_cpf ?? "",
        contact_phone: s.contact_phone ?? "",
        contact_email: s.contact_email ?? "",
        certificate_status: s.certificate_status,
        certificate_holder: s.certificate_holder ?? "",
        certificate_expires_at: s.certificate_expires_at ?? "",
        certificate_file_name: s.certificate_file_name ?? "",
        certificate_file_size:
          s.certificate_file_size !== null && s.certificate_file_size !== undefined
            ? String(s.certificate_file_size)
            : "",
        transmission_mode: s.transmission_mode ?? "own_certificate",
        proxy_holder_name: s.proxy_holder_name ?? "",
        proxy_document: s.proxy_document ?? "",
        proxy_expires_at: s.proxy_expires_at ?? "",
      });
    }
    setEvents(eventRows.data ?? []);
    try {
      const rows = await loadJourneyRows(companyId);
      setJourneyRows(rows);
      setJourneySelected(new Set(
        rows.filter((r) => r.derived.code && !r.alreadyUpdated)
          .map((r) => r.employee.id),
      ));
    } catch {
      setJourneyRows([]);
    }
  }

  async function saveJourneyOverride(row: JourneyRow) {
    if (!company || journeyBusy) return;
    const draft = overrideDraft[row.employee.id];
    const code = draft?.code ? Number(draft.code) : null;
    setJourneyBusy(`override-${row.employee.id}`);
    try {
      const { error } = await supabase.from("employee_esocial_journey").upsert({
        company_id: company.id, employee_id: row.employee.id,
        tp_jornada_override: code,
        override_reason: code ? (draft?.reason || null) : null,
        override_by: code ? user?.id ?? null : null,
        override_at: code ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      }, { onConflict: "company_id,employee_id" });
      if (error) throw error;
      const queued = await queueJourneyEvents({
        companyId: company.id, userId: user?.id ?? null,
        changeDate: new Date().toISOString().slice(0, 10),
        description: code
          ? `Ajuste manual do código de jornada${draft?.reason ? `: ${draft.reason}` : ""}`
          : "Remoção do ajuste manual do código de jornada",
        employeeIds: [row.employee.id], force: true,
      });
      toast({
        title: code ? "Código ajustado manualmente" : "Ajuste manual removido",
        description: queued.queued
          ? "S-2206 gerado na fila de eventos para conferir e transmitir."
          : queued.warnings[0] ?? "Nenhum evento novo necessário.",
      });
      await loadCompanyData(company.id);
    } catch (e: any) {
      toast({ title: "Não foi possível salvar o ajuste", description: e.message, variant: "destructive" });
    } finally {
      setJourneyBusy(null);
    }
  }

  async function generateJourneyMass() {
    if (!company || journeyBusy) return;
    if (!savedSettings) {
      toast({ title: "Salve a configuração primeiro", variant: "destructive" });
      return;
    }
    setJourneyBusy("mass");
    try {
      const result = await queueJourneyEvents({
        companyId: company.id, userId: user?.id ?? null,
        changeDate: "2026-12-16",
        description: "Emenda Constitucional 141/2026",
        employeeIds: [...journeySelected], force: true,
      });
      toast({
        title: `${result.queued} S-2206 gerado(s) na fila`,
        description:
          `${result.pending} com pendência explicada. Transmita até 15/01/2027 pelo botão de transmitir eventos validados.` +
          (result.warnings.length ? ` Avisos: ${result.warnings.slice(0, 2).join(" ")}` : ""),
      });
      await loadCompanyData(company.id);
    } catch (e: any) {
      toast({ title: "Não foi possível gerar os S-2206", description: e.message, variant: "destructive" });
    } finally {
      setJourneyBusy(null);
    }
  }

  const selectedEmployee = useMemo(
    () => employees.find((e) => e.id === selectedEmployeeId) ?? null,
    [employees, selectedEmployeeId],
  );

  function selectEmployee(employeeId: string) {
    setSelectedEmployeeId(employeeId);
    const employee = employees.find((e) => e.id === employeeId);
    const d = employee?.data;
    setEmployeeForm({
      cpf: d?.cpf ?? "", pis_nit: d?.pis_nit ?? "",
      birth_date: d?.birth_date ?? "", sex: d?.sex ?? NONE,
      marital_status: d?.marital_status ?? NONE,
      education_level: d?.education_level ?? NONE,
      street: d?.street ?? "", number: d?.number ?? "",
      complement: d?.complement ?? "", district: d?.district ?? "",
      city: d?.city ?? "", state: d?.state ?? "", zip_code: d?.zip_code ?? "",
      bank_code: d?.bank_code ?? "", bank_agency: d?.bank_agency ?? "",
      bank_account: d?.bank_account ?? "",
      bank_account_type: d?.bank_account_type ?? NONE,
    });
  }

  /**
   * Consulta o que está guardado no cofre (empresa e procurador).
   * Falha aqui não derruba a tela: gerar/validar continua, e o erro
   * aparece no cartão do certificado com botão de tentar de novo.
   */
  async function loadVaultCertificates(companyId: string) {
    setVaultLoading(true);
    try {
      const data = await invokeEsocialTransmit({
        action: "certificate_status",
        company_id: companyId,
      });
      setVaultCertificates(
        Array.isArray(data.certificates) ? (data.certificates as VaultCertificate[]) : [],
      );
      setVaultError(null);
    } catch (e: any) {
      setVaultCertificates(null);
      setVaultError(e.message);
    } finally {
      setVaultLoading(false);
    }
  }

  function vaultCertificate(slot: CertificateSlot): VaultCertificate | null {
    return vaultCertificates?.find((c) => c.slot === slot) ?? null;
  }

  /** Guarda arquivo + senha no cofre, no espaço da forma de envio. */
  async function uploadCertificate() {
    if (!company || uploadingCertificate) return;
    const slot: CertificateSlot =
      settingsForm.transmission_mode === "accountant_proxy" ? "proxy" : "own";
    const fail = (message: string) => {
      setUploadError(message);
      toast({ title: "Não foi possível guardar no cofre", description: message, variant: "destructive" });
    };
    if (!certificateFile) return fail("Escolha o arquivo do certificado (.pfx ou .p12).");
    if (!/\.(pfx|p12)$/i.test(certificateFile.name))
      return fail("Arquivo inválido: o certificado A1 precisa ser .pfx ou .p12.");
    if (certificateFile.size > MAX_CERTIFICATE_BYTES)
      return fail("Arquivo grande demais: o certificado A1 tem no máximo 100 KB. Confira se escolheu o arquivo certo.");
    if (!certificatePassword)
      return fail("Digite a senha do certificado: sem ela o cofre não consegue abrir nem usar o arquivo.");
    setUploadingCertificate(true);
    setUploadError(null);
    try {
      const data = await invokeEsocialTransmit({
        action: "upload_certificate",
        company_id: company.id,
        slot,
        file_name: certificateFile.name,
        file_base64: await fileToBase64(certificateFile),
        password: certificatePassword,
      });
      const certificate = data.certificate as VaultCertificate | undefined;
      if (certificate) {
        setVaultCertificates((current) => [
          ...(current ?? []).filter((c) => c.slot !== certificate.slot),
          certificate,
        ]);
        setVaultError(null);
        if (certificate.slot === "own") {
          // Titular/validade passam a ser os do certificado de
          // verdade (resposta do cofre), não os digitados.
          setSettingsForm((f) => ({
            ...f,
            certificate_status: "configured",
            certificate_holder: certificate.holder ?? "",
            certificate_expires_at: certificate.expires_at
              ? String(certificate.expires_at).slice(0, 10)
              : "",
            certificate_file_name: certificate.file_name ?? "",
            certificate_file_size:
              certificate.file_size !== null && certificate.file_size !== undefined
                ? String(certificate.file_size)
                : "",
          }));
        }
      } else {
        await loadVaultCertificates(company.id);
      }
      setCertificateFile(null);
      setCertificateFileInputKey((k) => k + 1);
      toast({
        title: "Certificado guardado no cofre",
        description: certificate?.holder
          ? `Titular: ${certificate.holder} · validade ${formatDate(certificate.expires_at)}. Arquivo e senha ficam criptografados no servidor.`
          : "Arquivo e senha ficam criptografados no servidor e não voltam para a tela.",
      });
    } catch (e: any) {
      fail(e.message);
    } finally {
      // A senha sai da tela depois da tentativa, dê certo ou não.
      setCertificatePassword("");
      setUploadingCertificate(false);
    }
  }

  async function removeCertificate(slot: CertificateSlot) {
    if (!company || removingSlot) return;
    setRemovingSlot(slot);
    try {
      await invokeEsocialTransmit({
        action: "remove_certificate",
        company_id: company.id,
        slot,
      });
      setVaultCertificates((current) => (current ?? []).filter((c) => c.slot !== slot));
      if (slot === "own")
        setSettingsForm((f) => ({ ...f, certificate_status: "not_configured" }));
      setRemoveTarget(null);
      toast({
        title: "Certificado removido do cofre",
        description: "A transmissão fica bloqueada até guardar um certificado válido de novo.",
      });
    } catch (e: any) {
      toast({ title: "Não foi possível remover", description: e.message, variant: "destructive" });
    } finally {
      setRemovingSlot(null);
    }
  }

  function applyTransmissionOutcome(data: any) {
    setLastTransmission({
      results: Array.isArray(data.results) ? (data.results as TransmitResult[]) : [],
      protocol: data.protocol ?? null,
      environment: data.environment ?? null,
    });
    setTransmissionError(null);
  }

  /** Transmite exatamente os eventos validados confirmados na tela. */
  async function transmitValidated(eventIds: string[]) {
    if (!company || transmitting || !eventIds.length) return;
    setTransmitting(true);
    setTransmissionError(null);
    try {
      const data = await invokeEsocialTransmit({
        action: "transmit",
        company_id: company.id,
        event_ids: eventIds,
      });
      applyTransmissionOutcome(data);
      const results: TransmitResult[] = Array.isArray(data.results) ? data.results : [];
      const ok = results.filter((r) => r.status === "transmitted").length;
      toast({
        title: ok ? `${ok} evento(s) transmitido(s)` : "Nenhum evento transmitido",
        description: data.protocol
          ? `Protocolo do lote: ${data.protocol}. Veja recibo/erro de cada evento na fila.`
          : "Veja recibo/erro de cada evento na fila.",
        variant: ok ? undefined : "destructive",
      });
      setTransmitConfirmOpen(false);
      await loadCompanyData(company.id);
    } catch (e: any) {
      // Bloqueio (sem certificado, vencido, sem validados) fica
      // visível na fila, não só no aviso passageiro.
      setTransmissionError(e.message);
      setTransmitConfirmOpen(false);
      toast({ title: "Transmissão bloqueada", description: e.message, variant: "destructive" });
    } finally {
      setTransmitting(false);
    }
  }

  /** Reconsulta um lote enviado cujo recibo ainda não chegou. */
  async function checkBatch(protocol: string) {
    if (!company || checkingProtocol) return;
    setCheckingProtocol(protocol);
    setTransmissionError(null);
    try {
      const data = await invokeEsocialTransmit({
        action: "check_batch",
        company_id: company.id,
        protocol,
      });
      applyTransmissionOutcome({ ...data, protocol: data.protocol ?? protocol });
      toast({ title: "Lote reconsultado", description: `Protocolo ${protocol}: veja o resultado de cada evento na fila.` });
      await loadCompanyData(company.id);
    } catch (e: any) {
      setTransmissionError(e.message);
      toast({ title: "Não foi possível reconsultar o lote", description: e.message, variant: "destructive" });
    } finally {
      setCheckingProtocol(null);
    }
  }

  async function saveSettings() {
    if (!company || savingSettings) return;
    setSavingSettings(true);
    try {
      const fapText = settingsForm.fap.trim().replace(",", ".");
      // Com certificado no cofre, titular/validade/arquivo são os que
      // o cofre leu do certificado — salvar a configuração não pode
      // rebaixar para metadado manual nem sobrescrever com digitado.
      const vaultOwn = vaultCertificate("own");
      const holder = vaultOwn
        ? vaultOwn.holder
        : settingsForm.certificate_holder.trim() || null;
      const expires = vaultOwn
        ? vaultOwn.expires_at
          ? String(vaultOwn.expires_at).slice(0, 10)
          : null
        : settingsForm.certificate_expires_at || null;
      const certificateStatus = vaultOwn
        ? "configured"
        : holder || expires || settingsForm.certificate_file_name.trim()
          ? "metadata_only"
          : "not_configured";
      const payload = {
        company_id: company.id,
        environment: settingsForm.environment,
        employer_document_type:
          settingsForm.employer_document_type === NONE
            ? null
            : settingsForm.employer_document_type,
        employer_document: settingsForm.employer_document.trim() || null,
        legal_nature_code: settingsForm.legal_nature_code.trim() || null,
        cnae_preponderant: settingsForm.cnae_preponderant.trim() || null,
        fap: fapText ? Number(fapText) : null,
        tax_classification_code: settingsForm.tax_classification_code.trim() || null,
        contact_name: settingsForm.contact_name.trim() || null,
        contact_cpf: settingsForm.contact_cpf.trim() || null,
        contact_phone: settingsForm.contact_phone.trim() || null,
        contact_email: settingsForm.contact_email.trim() || null,
        certificate_status: certificateStatus,
        certificate_holder: holder,
        certificate_expires_at: expires,
        // Metadados espelhados para a tela; o arquivo e a senha em si
        // vivem só no cofre do servidor (Edge Function).
        certificate_file_name: vaultOwn
          ? vaultOwn.file_name
          : settingsForm.certificate_file_name.trim() || null,
        certificate_file_size: vaultOwn
          ? vaultOwn.file_size
          : settingsForm.certificate_file_size
            ? Number(settingsForm.certificate_file_size)
            : null,
        certificate_noted_at: vaultOwn
          ? vaultOwn.uploaded_at
          : settingsForm.certificate_file_name.trim()
            ? new Date().toISOString()
            : (savedSettings?.certificate_noted_at ?? null),
        transmission_mode: settingsForm.transmission_mode,
        proxy_holder_name: settingsForm.proxy_holder_name.trim() || null,
        proxy_document: settingsForm.proxy_document.trim() || null,
        proxy_expires_at: settingsForm.proxy_expires_at || null,
        layout_version: "S-1.3",
        updated_at: new Date().toISOString(),
      };
      const { error } = await supabase
        .from("company_esocial_settings")
        .upsert(payload, { onConflict: "company_id" });
      if (error) throw error;
      toast({ title: "Configuração do eSocial salva" });
      await loadCompanyData(company.id);
    } catch (e: any) {
      if (!noteError(e))
        toast({ title: "Não foi possível salvar", description: e.message, variant: "destructive" });
    } finally {
      setSavingSettings(false);
    }
  }

  async function saveEmployeeData() {
    if (!company || !selectedEmployee || savingEmployee) return;
    setSavingEmployee(true);
    try {
      const text = (v: string) => v.trim() || null;
      const choice = (v: string) => (v === NONE ? null : v);
      const { error } = await supabase.from("employee_esocial_data").upsert(
        {
          employee_id: selectedEmployee.id,
          company_id: company.id,
          cpf: text(employeeForm.cpf),
          pis_nit: text(employeeForm.pis_nit),
          birth_date: employeeForm.birth_date || null,
          sex: choice(employeeForm.sex),
          marital_status: choice(employeeForm.marital_status),
          education_level: choice(employeeForm.education_level),
          street: text(employeeForm.street),
          number: text(employeeForm.number),
          complement: text(employeeForm.complement),
          district: text(employeeForm.district),
          city: text(employeeForm.city),
          state: text(employeeForm.state)?.toUpperCase() ?? null,
          zip_code: text(employeeForm.zip_code),
          bank_code: text(employeeForm.bank_code),
          bank_agency: text(employeeForm.bank_agency),
          bank_account: text(employeeForm.bank_account),
          bank_account_type: choice(employeeForm.bank_account_type),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "employee_id" },
      );
      if (error) throw error;
      toast({ title: `Dados de ${selectedEmployee.name} salvos` });
      await loadCompanyData(company.id);
    } catch (e: any) {
      if (!noteError(e))
        toast({ title: "Não foi possível salvar", description: e.message, variant: "destructive" });
    } finally {
      setSavingEmployee(false);
    }
  }

  /**
   * Gera os eventos da competência a partir dos dados reais, valida
   * antes e grava na fila: válido entra com XML de prévia, inválido
   * entra como erro de validação com a lista do que falta (nunca XML
   * quebrado). Evento já exportado/transmitido não é sobrescrito.
   */
  async function generateEvents() {
    if (!company || generating) return;
    if (!savedSettings) {
      toast({
        title: "Salve a configuração primeiro",
        description: "A geração usa a configuração do empregador já salva.",
        variant: "destructive",
      });
      return;
    }
    setGenerating(true);
    try {
      const settings = savedSettings;
      const year = competenceYear;
      const month = competenceMonth;
      const periodStart = `${year}-${String(month).padStart(2, "0")}-01`;
      const periodEnd = new Date(year, month, 0).toISOString().slice(0, 10);
      const inPeriod = (date: string | null | undefined) =>
        Boolean(date && date >= periodStart && date <= periodEnd);
      const employeeById = new Map(employees.map((e) => [e.id, e]));

      const [terminations, vacations, absences, runs, existing, patSegments, patLeaves] = await Promise.all([
        supabase.from("employee_terminations").select("*")
          .eq("company_id", company.id).neq("status", "cancelled")
          // Programado ainda não desligou: S-2299 só quando efetivar.
          .neq("status", "scheduled"),
        supabase.from("employee_vacations").select("*")
          .eq("company_id", company.id).neq("status", "cancelled"),
        supabase.from("employee_absences").select("*").eq("company_id", company.id),
        supabase.from("payroll_runs").select("*")
          .eq("company_id", company.id).eq("kind", "monthly")
          .eq("competence_year", year).eq("competence_month", month)
          .in("status", ["calculated", "published", "paid"]),
        supabase.from("esocial_events")
          .select("reference_key,status").eq("company_id", company.id),
        supabase.from("employee_paternity_leave_segments").select("*")
          .eq("company_id", company.id),
        supabase.from("employee_paternity_leaves").select("id,status,absence_id")
          .eq("company_id", company.id),
      ]);
      for (const r of [terminations, vacations, absences, runs, existing])
        if (r.error) throw r.error;
      const preserved = new Set(
        (existing.data ?? [])
          .filter((e: Row) => e.status === "exported" || e.status === "transmitted")
          .map((e: Row) => e.reference_key),
      );

      const rows: Row[] = [];
      let sequence = 0;
      const push = (
        eventType: EsocialEventType,
        referenceKey: string,
        employeeId: string | null,
        errors: string[],
        buildXml: () => string,
        sourceTable: string,
        sourceId: string | null,
        withCompetence = false,
      ) => {
        if (preserved.has(referenceKey)) return;
        sequence += 1;
        rows.push({
          company_id: company.id,
          employee_id: employeeId,
          event_type: eventType,
          competence_year: withCompetence ? year : null,
          competence_month: withCompetence ? month : null,
          reference_key: referenceKey,
          status: errors.length ? "validation_error" : "validated",
          xml: errors.length ? null : buildXml(),
          validation_errors: errors,
          source_table: sourceTable,
          source_id: sourceId,
          exported_at: null,
          created_by: user?.id ?? null,
          updated_at: new Date().toISOString(),
        });
      };
      const opts = () => ({ sequence });

      // S-1000 — empregador
      push("S-1000", `S-1000:${company.id}`, null, validateS1000(settings),
        () => buildS1000Xml(settings, opts()), "company_esocial_settings", null);

      // Salário de referência do S-2200: bruto do holerite mais recente.
      const { data: recentSlips, error: slipsError } = await supabase
        .from("payslips")
        .select("employee_id,gross_total,created_at")
        .eq("company_id", company.id)
        .neq("status", "superseded")
        .order("created_at", { ascending: false });
      if (slipsError) throw slipsError;
      const latestGross = new Map<string, number>();
      for (const slip of recentSlips ?? [])
        if (!latestGross.has(slip.employee_id))
          latestGross.set(slip.employee_id, Number(slip.gross_total));

      // S-2200 — admissões do período, já com a jornada derivada
      // da escala (horContratual). Sem jornada derivável, o evento
      // entra com erro explicado em vez de sair sem jornada.
      const journeyByEmployee = new Map(
        journeyRows.map((r) => [r.employee.id, r]),
      );
      for (const employee of employees) {
        if (!inPeriod(employee.admission_date)) continue;
        const jrow = journeyByEmployee.get(employee.id);
        const input = {
          employee,
          fixedSalary: latestGross.get(employee.id) ?? null,
          journey: jrow ? {
            tpJornada: jrow.derived.code,
            weeklyHours: jrow.derived.weeklyHours,
            description: journeyDescription(jrow.input, employee.admission_date ?? ""),
            night: jrow.derived.night,
            pendingReason: jrow.derived.pendingReason,
          } : null,
        };
        push("S-2200", `S-2200:${employee.id}`, employee.id,
          validateS2200(settings, input),
          () => buildS2200Xml(settings, input, opts()), "employees", employee.id);
      }

      // S-2299 — desligamentos do período
      for (const t of terminations.data ?? []) {
        const employee = employeeById.get(t.employee_id);
        if (!employee || !inPeriod(t.last_work_date)) continue;
        const input = {
          employee,
          terminationType: t.termination_type as TerminationType,
          lastWorkDate: t.last_work_date,
          reason: t.reason ?? null,
        };
        push("S-2299", `S-2299:${t.id}`, employee.id,
          validateS2299(settings, input),
          () => buildS2299Xml(settings, input, opts()),
          "employee_terminations", t.id);
      }

      // S-2230 — férias e afastamentos do período. Férias já refletidas
      // em employee_absences (absence_id) não duplicam; falta e folga
      // não são afastamento do eSocial e ficam de fora.
      const vacationAbsenceIds = new Set(
        (vacations.data ?? []).map((v: Row) => v.absence_id).filter(Boolean),
      );
      for (const v of vacations.data ?? []) {
        const employee = employeeById.get(v.employee_id);
        if (!employee || !inPeriod(v.start_date)) continue;
        const input = {
          employee, absenceType: "vacation",
          startDate: v.start_date, endDate: v.end_date, reason: v.notes ?? null,
        };
        push("S-2230", `S-2230:vacation:${v.id}`, employee.id,
          validateS2230(settings, input),
          () => buildS2230Xml(settings, input, opts()),
          "employee_vacations", v.id);
      }
      // S-2230 da licença-paternidade: um evento por trecho, com o
      // motivo 46–52 do trecho. A ausência espelhada não duplica.
      const activeLeaveIds = new Set(
        (patLeaves.data ?? []).filter((l: Row) => l.status !== "cancelled")
          .map((l: Row) => l.id),
      );
      const paternityAbsenceIds = new Set(
        (patLeaves.data ?? []).map((l: Row) => l.absence_id).filter(Boolean),
      );
      for (const seg of patSegments.data ?? []) {
        const employee = employeeById.get(seg.employee_id);
        if (!employee || !inPeriod(seg.start_date)) continue;
        if (!activeLeaveIds.has(seg.leave_id)) continue;
        if (!seg.reason_code) continue; // regra antiga: sem S-2230 obrigatório
        const input = {
          employee, absenceType: "paternity_leave",
          startDate: seg.start_date, endDate: seg.end_date,
          reason: seg.label ?? null, reasonCode: String(seg.reason_code),
        };
        push("S-2230", `S-2230:paternity:${seg.id}`, employee.id,
          validateS2230(settings, input),
          () => buildS2230Xml(settings, input, opts()),
          "employee_paternity_leave_segments", seg.id);
      }
      for (const a of absences.data ?? []) {
        const employee = employeeById.get(a.employee_id);
        if (!employee || !inPeriod(a.start_date)) continue;
        if (vacationAbsenceIds.has(a.id)) continue;
        if (paternityAbsenceIds.has(a.id)) continue;
        if (!["vacation", "sick_leave", "leave"].includes(a.absence_type)) continue;
        const input = {
          employee, absenceType: a.absence_type as string,
          startDate: a.start_date, endDate: a.end_date, reason: a.reason ?? null,
        };
        push("S-2230", `S-2230:absence:${a.id}`, employee.id,
          validateS2230(settings, input),
          () => buildS2230Xml(settings, input, opts()),
          "employee_absences", a.id);
      }

      // S-1200 / S-1210 — folha mensal da competência
      for (const run of runs.data ?? []) {
        const { data: slips, error: runSlipsError } = await supabase
          .from("payslips").select("*")
          .eq("run_id", run.id).neq("status", "superseded")
          .order("version", { ascending: false });
        if (runSlipsError) throw runSlipsError;
        const slipByEmployee = new Map<string, Row>();
        for (const slip of slips ?? [])
          if (!slipByEmployee.has(slip.employee_id))
            slipByEmployee.set(slip.employee_id, slip);
        const slipIds = [...slipByEmployee.values()].map((s) => s.id);
        const { data: items, error: itemsError } = slipIds.length
          ? await supabase.from("payslip_items").select("*")
              .in("payslip_id", slipIds).order("position")
          : { data: [], error: null };
        if (itemsError) throw itemsError;

        for (const slip of slipByEmployee.values()) {
          const employee = employeeById.get(slip.employee_id);
          if (!employee) continue;
          const slipItems = (items ?? [])
            .filter((i: Row) => i.payslip_id === slip.id)
            .map((i: Row) => ({
              code: i.code, name: i.name, amount: Number(i.amount),
            }));
          const remunInput = {
            employee, competenceYear: year, competenceMonth: month,
            items: slipItems,
          };
          push("S-1200", `S-1200:${year}-${month}:${employee.id}`, employee.id,
            validateS1200(settings, remunInput),
            () => buildS1200Xml(settings, remunInput, opts()),
            "payroll_runs", run.id, true);

          if (run.status === "paid") {
            const paymentInput = {
              employee, competenceYear: year, competenceMonth: month,
              paymentDate:
                run.payment_date ??
                (run.paid_at ? String(run.paid_at).slice(0, 10) : ""),
              netAmount: Number(slip.net_total),
              dmDevId: dmDevId(remunInput),
            };
            push("S-1210", `S-1210:${year}-${month}:${employee.id}`, employee.id,
              validateS1210(settings, paymentInput),
              () => buildS1210Xml(settings, paymentInput, opts()),
              "payroll_runs", run.id, true);
          }
        }
      }

      if (!rows.length) {
        toast({
          title: "Nenhum evento novo no período",
          description:
            "Sem admissões, desligamentos, afastamentos ou folha calculada na competência (eventos já exportados são preservados).",
        });
        return;
      }
      const { error } = await supabase
        .from("esocial_events")
        .upsert(rows, { onConflict: "company_id,reference_key" });
      if (error) throw error;
      const valid = rows.filter((r) => r.status === "validated").length;
      const invalid = rows.length - valid;
      toast({
        title: `${rows.length} evento(s) gerado(s)`,
        description: `${valid} validado(s) com XML de prévia · ${invalid} com erro de validação (veja o que falta em cada um).`,
      });
      await loadCompanyData(company.id);
    } catch (e: any) {
      if (!noteError(e))
        toast({ title: "Não foi possível gerar os eventos", description: e.message, variant: "destructive" });
    } finally {
      setGenerating(false);
    }
  }

  const filteredEvents = useMemo(
    () =>
      events.filter(
        (e) =>
          (statusFilter === "all" || e.status === statusFilter) &&
          (typeFilter === "all" || e.event_type === typeFilter),
      ),
    [events, statusFilter, typeFilter],
  );
  const exportable = useMemo(
    () => events.filter((e) => e.xml && (e.status === "validated" || e.status === "exported")),
    [events],
  );
  const employeeName = useMemo(
    () => Object.fromEntries(employees.map((e) => [e.id, e.name])),
    [employees],
  );

  async function markExported(ids: string[], batch = false) {
    if (!company || !ids.length || markingId || markingBatch) return;
    if (batch) setMarkingBatch(true);
    else setMarkingId(ids[0]);
    try {
      const { error } = await supabase
        .from("esocial_events")
        .update({ status: "exported", exported_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .in("id", ids)
        .eq("company_id", company.id)
        .eq("status", "validated");
      if (error) throw error;
      toast({ title: ids.length > 1 ? `${ids.length} eventos marcados como exportados` : "Evento marcado como exportado" });
      await loadCompanyData(company.id);
    } catch (e: any) {
      toast({ title: "Não foi possível marcar", description: e.message, variant: "destructive" });
    } finally {
      setMarkingId(null);
      setMarkingBatch(false);
    }
  }

  function downloadBatch() {
    if (!exportable.length) return;
    // Arquivo único de lote: cada evento íntegro dentro de um
    // contêiner, com a referência em comentário. Não é o envelope de
    // transmissão do eSocial (esse exige certificado A1).
    const body = exportable
      .map(
        (e) =>
          `  <!-- ${e.event_type} · ${e.reference_key} -->\n` +
          String(e.xml).replace(/<\?xml[^>]*\?>\s*/, "").replace(/^/gm, "  "),
      )
      .join("\n");
    downloadFile(
      `esocial-lote-${competenceYear}-${String(competenceMonth).padStart(2, "0")}.xml`,
      `<?xml version="1.0" encoding="UTF-8"?>\n<loteEsocial layout="S-1.3" geradoEm="${new Date().toISOString()}">\n${body}\n</loteEsocial>\n`,
    );
    toast({
      title: `Lote com ${exportable.length} evento(s) baixado`,
      description: "XML de prévia, sem assinatura — para transmitir, use “Transmitir eventos validados” na fila.",
    });
  }

  if (loading || permissionLoading) {
    return (
      <BusinessLayout companySlug={slug || ""} companyName="Carregando..." companyId="" userRole="loading">
        <div className="p-6 text-center sm:p-10">Carregando...</div>
      </BusinessLayout>
    );
  }

  if (!company || !canManage) {
    return (
      <BusinessLayout
        companySlug={slug || ""}
        companyName={company?.name || "eSocial"}
        companyId={company?.id || ""}
        userRole={isAdministrator ? "owner" : userRole ?? "employee"}
        currentUser={user}
      >
        <div className="p-6 flex items-center justify-center min-h-[60vh]">
          <Card className="max-w-md w-full">
            <CardHeader className="px-4 sm:px-6">
              <CardTitle>Acesso negado</CardTitle>
              <CardDescription>
                O eSocial é restrito a quem gerencia RH/folha (proprietário,
                administrador ou permissão de folha/colaboradores).
              </CardDescription>
            </CardHeader>
          </Card>
        </div>
      </BusinessLayout>
    );
  }

  const settingsPendencies = validateS1000({
    environment: settingsForm.environment,
    employer_document_type: settingsForm.employer_document_type === NONE ? null : settingsForm.employer_document_type,
    employer_document: settingsForm.employer_document.trim() || null,
    legal_nature_code: settingsForm.legal_nature_code.trim() || null,
    cnae_preponderant: settingsForm.cnae_preponderant.trim() || null,
    fap: settingsForm.fap.trim() ? Number(settingsForm.fap.trim().replace(",", ".")) : null,
    tax_classification_code: settingsForm.tax_classification_code.trim() || null,
    contact_name: settingsForm.contact_name.trim() || null,
    contact_cpf: settingsForm.contact_cpf.trim() || null,
    contact_phone: settingsForm.contact_phone.trim() || null,
    contact_email: settingsForm.contact_email.trim() || null,
    certificate_status: settingsForm.certificate_status,
    certificate_holder: settingsForm.certificate_holder.trim() || null,
    certificate_expires_at: settingsForm.certificate_expires_at || null,
    layout_version: "S-1.3",
  } as any);
  const proxyMode = settingsForm.transmission_mode === "accountant_proxy";
  const activeSlot: CertificateSlot = proxyMode ? "proxy" : "own";
  const activeVaultCertificate = vaultCertificate(activeSlot);
  const ownVaultCertificate = vaultCertificate("own");
  const manualMetadataNoted = Boolean(
    !ownVaultCertificate &&
      (settingsForm.certificate_holder.trim() ||
        settingsForm.certificate_expires_at ||
        settingsForm.certificate_file_name.trim()),
  );
  // Validade que manda no alerta: a do certificado no cofre; sem
  // cofre, a anotada manualmente. Na procuração, vale a que vencer
  // primeiro entre o certificado do procurador e a procuração.
  const credentialDates = [
    activeVaultCertificate?.expires_at,
    proxyMode ? settingsForm.proxy_expires_at : null,
    !activeVaultCertificate && !proxyMode
      ? settingsForm.certificate_expires_at
      : null,
  ]
    .filter(Boolean)
    .map((d) => String(d).slice(0, 10))
    .sort();
  const credentialExpiry = certificateExpiryState(credentialDates[0] ?? null);
  const transmissionBlocked =
    credentialExpiry.state === "missing" || credentialExpiry.state === "expired";
  const validatedEvents = events.filter((e) => e.status === "validated");
  // Lotes enviados ainda sem recibo: protocolo do último envio e/ou
  // batch_protocol gravado nos eventos (campo novo, opcional).
  const pendingProtocols = [
    ...new Set(
      [
        ...(lastTransmission?.protocol &&
        lastTransmission.results.some((r) => !r.receipt_number)
          ? [lastTransmission.protocol]
          : []),
        ...events
          .filter((e) => e.batch_protocol && !e.receipt_number && e.origin !== "imported")
          .map((e) => String(e.batch_protocol)),
      ],
    ),
  ];
  // A transmissão usa a configuração SALVA no servidor; se a tela tem
  // ambiente/forma de envio diferentes sem salvar, avisa na confirmação.
  const savedEnvironment = savedSettings?.environment ?? settingsForm.environment;
  const savedProxyMode =
    (savedSettings?.transmission_mode ?? settingsForm.transmission_mode) ===
    "accountant_proxy";
  const unsavedTransmissionConfig =
    savedSettings !== null &&
    (savedEnvironment !== settingsForm.environment || savedProxyMode !== proxyMode);
  const savedVaultCertificate = vaultCertificate(savedProxyMode ? "proxy" : "own");
  // Bloqueio conhecido localmente (cofre consultado e vazio/vencido
  // no espaço da forma de envio salva). Se a consulta falhou, quem
  // decide é a função, ao tentar transmitir.
  const vaultKnownBlocked =
    vaultCertificates !== null &&
    (!savedVaultCertificate ||
      certificateExpiryState(savedVaultCertificate.expires_at).state === "expired" ||
      certificateExpiryState(savedVaultCertificate.expires_at).state === "missing");
  const resultByEventId = new Map(
    (lastTransmission?.results ?? []).map((r) => [r.event_id, r]),
  );
  const maskDoc = (v: string) => {
    const d = v.replace(/\D/g, "").slice(0, 14);
    if (d.length <= 11) return d.replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d{1,2})$/, "$1-$2");
    return d.replace(/(\d{2})(\d)/, "$1.$2").replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d)/, "$1/$2").replace(/(\d{4})(\d{1,2})$/, "$1-$2");
  };
  const maskPhone = (v: string) => {
    const d = v.replace(/\D/g, "").slice(0, 13);
    const local = d.startsWith("55") && d.length > 11 ? d.slice(2) : d;
    const base = local.replace(/(\d{2})(\d)/, "($1) $2").replace(/(\d{5})(\d{1,4})$/, "$1-$2").replace(/(\d{4})(\d{1,4})$/, "$1-$2");
    return d.startsWith("55") && d.length > 11 ? `+55 ${base}` : base;
  };
  const setSetting = (key: string) => (e: React.ChangeEvent<HTMLInputElement>) => {
    let value = e.target.value;
    if (key === "employer_document" || key === "contact_cpf" || key === "proxy_document") value = maskDoc(value);
    if (key === "contact_phone") value = maskPhone(value);
    if (["tax_classification_code", "legal_nature_code", "cnae_preponderant"].includes(key)) value = value.replace(/\D/g, "");
    setSettingsForm((f) => ({
      ...f, [key]: value,
      ...(key === "employer_document" ? { employer_document_type: value.replace(/\D/g, "").length > 11 ? "cnpj" : value.replace(/\D/g, "").length ? "cpf" : f.employer_document_type } : {}),
    }));
  };
  const setEmployeeField = (key: string) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setEmployeeForm((f) => ({ ...f, [key]: e.target.value }));

  return (
    <BusinessLayout
      companySlug={company.slug}
      companyName={company.name}
      companyId={company.id}
      userRole={isAdministrator ? "owner" : userRole ?? "employee"}
      currentUser={user}
    >
      <div className="p-4 sm:p-6 lg:px-10 space-y-6">
        <HrTabs companySlug={company.slug} companyId={company.id} currentUser={user} isAdministrator={isAdministrator} />
        <div>
          <Button variant="ghost" asChild className="px-0 mb-2">
            <Link to={`/${company.slug}/admin/recursos-humanos`}>
              <ArrowLeft className="w-4 h-4 mr-2" />
              Recursos Humanos
            </Link>
          </Button>
          <h1 className="flex items-center gap-2 text-2xl font-bold sm:text-3xl">
            <Landmark className="h-7 w-7 shrink-0 text-primary" /> eSocial
          </h1>
          <p className="text-muted-foreground mt-1">
            Leiaute S-1.3: cadastro do empregador e dos funcionários,
            geração e validação dos eventos, cofre do certificado e
            transmissão dos eventos validados.
          </p>
        </div>

        <Alert>
          <ShieldAlert className="w-4 h-4" />
          <AlertTitle>Cofre do certificado e transmissão</AlertTitle>
          <AlertDescription>
            O arquivo do certificado A1 e a senha ficam criptografados no
            servidor e nunca voltam para esta tela — aqui aparecem só
            titular e validade. Sem certificado válido no cofre, a
            transmissão fica bloqueada; gerar e validar os eventos
            continua funcionando. Confira o ambiente antes de transmitir:
            produção restrita é teste, produção é o envio oficial.
          </AlertDescription>
        </Alert>

        {migrationMissing && (
          <Alert variant="destructive">
            <AlertTriangle className="w-4 h-4" />
            <AlertTitle>Tabelas do eSocial ainda não criadas</AlertTitle>
            <AlertDescription>
              Aplique a migration 2283_esocial_foundation.sql no Supabase
              para liberar configuração, dados e fila de eventos.
            </AlertDescription>
          </Alert>
        )}

        <Tabs defaultValue="configuracao">
          <TabsList className="flex h-auto max-w-full flex-wrap justify-start">
            <TabsTrigger value="configuracao">Configuração</TabsTrigger>
            <TabsTrigger value="funcionarios">Dados dos funcionários</TabsTrigger>
            <TabsTrigger value="jornada">Jornada dos vínculos</TabsTrigger>
            <TabsTrigger value="eventos">Eventos</TabsTrigger>
          </TabsList>

          <TabsContent value="configuracao" className="space-y-6">
            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle>Empregador</CardTitle>
                <CardDescription>
                  Dados do S-1000 e do estabelecimento. Ambiente padrão:
                  produção restrita (testes).
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-4">
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  <Field label="Ambiente">
                    <Select
                      value={settingsForm.environment}
                      onValueChange={(v) => setSettingsForm((f) => ({ ...f, environment: v }))}
                    >
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="restricted">Homologação (produção restrita)</SelectItem>
                        <SelectItem value="production">Produção</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="Tipo de documento">
                    <Select
                      value={settingsForm.employer_document_type}
                      onValueChange={(v) => setSettingsForm((f) => ({ ...f, employer_document_type: v }))}
                    >
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NONE}>Não informado</SelectItem>
                        <SelectItem value="cnpj">CNPJ</SelectItem>
                        <SelectItem value="cpf">CPF (empregador pessoa física)</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="CNPJ / CPF do empregador">
                    <Input value={settingsForm.employer_document} onChange={setSetting("employer_document")} placeholder="Somente números ou formatado" />
                  </Field>
                  <Field label="Classificação tributária (classTrib)">
                    <Input value={settingsForm.tax_classification_code} onChange={setSetting("tax_classification_code")} placeholder="Ex.: 99 (demais) — conferir Tabela 08" />
                  </Field>
                  <Field label="Natureza jurídica (código)">
                    <Input value={settingsForm.legal_nature_code} onChange={setSetting("legal_nature_code")} placeholder="Ex.: 2062 (sociedade empresária limitada)" />
                  </Field>
                  <Field label="CNAE preponderante">
                    <Input value={settingsForm.cnae_preponderant} onChange={setSetting("cnae_preponderant")} placeholder="Ex.: 4711302" />
                  </Field>
                  <Field label="FAP">
                    <Input value={settingsForm.fap} onChange={setSetting("fap")} inputMode="decimal" placeholder="Ex.: 1,0000" />
                  </Field>
                </div>
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  <Field label="Contato — nome">
                    <Input value={settingsForm.contact_name} onChange={setSetting("contact_name")} />
                  </Field>
                  <Field label="Contato — CPF">
                    <Input value={settingsForm.contact_cpf} onChange={setSetting("contact_cpf")} />
                  </Field>
                  <Field label="Contato — telefone">
                    <Input value={settingsForm.contact_phone} onChange={setSetting("contact_phone")} />
                  </Field>
                  <Field label="Contato — e-mail">
                    <Input value={settingsForm.contact_email} onChange={setSetting("contact_email")} type="email" />
                  </Field>
                </div>
                {settingsPendencies.length > 0 ? (
                  <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm">
                    <p className="flex min-w-0 items-center gap-2 break-words font-medium [&>svg]:shrink-0">
                      <AlertTriangle className="w-4 h-4" /> Pendências do cadastro do empregador
                    </p>
                    <ul className="list-disc pl-5 mt-1 text-muted-foreground">
                      {settingsPendencies.map((p) => <li key={p}>{p}</li>)}
                    </ul>
                  </div>
                ) : (
                  <p className="text-sm flex items-center gap-2 text-muted-foreground">
                    <CheckCircle2 className="w-4 h-4 text-primary" />
                    Cadastro do empregador completo para gerar o S-1000.
                  </p>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
                  <KeyRound className="w-5 h-5 text-primary" /> Certificado digital e cofre
                </CardTitle>
                <CardDescription>
                  Cada empresa envia com o próprio certificado A1 ou pela
                  procuração eletrônica do contador, no ambiente dela
                  (homologação ou produção, no cartão do empregador). O
                  arquivo e a senha ficam criptografados no servidor e
                  nunca voltam para esta tela. Sem certificado válido no
                  cofre, a transmissão fica bloqueada — gerar e validar os
                  eventos continua funcionando.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-4">
                <div className="grid gap-4 sm:grid-cols-3">
                  <Field label="Forma de envio">
                    <Select
                      value={settingsForm.transmission_mode}
                      onValueChange={(v) => setSettingsForm((f) => ({ ...f, transmission_mode: v }))}
                    >
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="own_certificate">Certificado A1 da empresa</SelectItem>
                        <SelectItem value="accountant_proxy">Procuração do contador</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="Situação">
                    <div className="flex min-h-10 items-center">
                      {activeVaultCertificate ? (
                        <Badge>
                          <ShieldCheck className="w-3.5 h-3.5 mr-1" />
                          Configurado no cofre
                        </Badge>
                      ) : manualMetadataNoted && !proxyMode ? (
                        <Badge variant="outline" className="max-w-full whitespace-normal text-left">
                          Anotado manualmente, ainda não está no cofre
                        </Badge>
                      ) : (
                        <Badge variant="outline">Não configurado no cofre</Badge>
                      )}
                    </div>
                  </Field>
                </div>

                {/* O que está guardado no cofre, por espaço */}
                {vaultLoading && (
                  <p className="text-sm text-muted-foreground">Consultando o cofre...</p>
                )}
                {vaultError && !vaultLoading && (
                  <Alert variant="destructive">
                    <AlertTriangle className="w-4 h-4" />
                    <AlertTitle>Não foi possível consultar o cofre</AlertTitle>
                    <AlertDescription className="space-y-2">
                      <p>{vaultError}</p>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void loadVaultCertificates(company.id)}
                      >
                        <RefreshCw className="w-4 h-4 mr-2" /> Tentar de novo
                      </Button>
                    </AlertDescription>
                  </Alert>
                )}
                {vaultCertificates !== null && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    {(["own", "proxy"] as CertificateSlot[]).map((slot) => {
                      const certificate = vaultCertificate(slot);
                      const expiry = certificate
                        ? certificateExpiryState(certificate.expires_at)
                        : null;
                      return (
                        <div key={slot} className="rounded-lg border p-4 space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="font-medium">{SLOT_LABELS[slot]}</p>
                            {certificate ? (
                              <Badge variant={expiry?.state === "expired" ? "destructive" : "default"}>
                                {expiry?.state === "expired"
                                  ? "Vencido no cofre"
                                  : "Configurado no cofre"}
                              </Badge>
                            ) : (
                              <Badge variant="outline">Nada guardado</Badge>
                            )}
                          </div>
                          {certificate ? (
                            <>
                              <p className="break-words text-sm">
                                Titular: {certificate.holder ?? "—"}
                                <br />
                                Validade: {formatDate(certificate.expires_at)}
                                {expiry?.state === "expired" &&
                                  ` (vencido há ${Math.abs(expiry.daysLeft ?? 0)} dia(s))`}
                                {expiry?.state === "expiring" &&
                                  ` (vence em ${expiry.daysLeft} dia(s) — programe a renovação)`}
                                {expiry?.state === "valid" &&
                                  ` (válido por mais ${expiry.daysLeft} dia(s))`}
                                <br />
                                Arquivo: {certificate.file_name ?? "—"}
                                {certificate.file_size
                                  ? ` (${Math.max(1, Math.round(certificate.file_size / 1024))} KB)`
                                  : ""}
                                {certificate.uploaded_at
                                  ? ` · guardado em ${formatDate(certificate.uploaded_at)}`
                                  : ""}
                                {certificate.fingerprint && (
                                  <>
                                    <br />
                                    <span className="text-muted-foreground break-all">
                                      Impressão digital: {certificate.fingerprint}
                                    </span>
                                  </>
                                )}
                              </p>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={removingSlot === slot}
                                onClick={() => setRemoveTarget(slot)}
                              >
                                <Trash2 className="w-4 h-4 mr-2" />
                                {removingSlot === slot ? "Removendo..." : "Remover do cofre"}
                              </Button>
                            </>
                          ) : (
                            <p className="text-sm text-muted-foreground">
                              Nenhum certificado guardado neste espaço.
                              {slot === "own" && manualMetadataNoted
                                ? " Os dados abaixo foram anotados manualmente e ainda não estão no cofre."
                                : ""}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Guardar (ou trocar) o certificado do espaço ativo */}
                <div className="rounded-lg border p-4 space-y-3">
                  <p className="font-medium">
                    {activeVaultCertificate
                      ? `Trocar o ${proxyMode ? "certificado do procurador" : "certificado da empresa"} no cofre`
                      : `Guardar o ${proxyMode ? "certificado do procurador" : "certificado da empresa"} no cofre`}
                  </p>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Arquivo do certificado A1 (.pfx/.p12, até 100 KB)">
                      <Input
                        key={certificateFileInputKey}
                        type="file"
                        accept=".pfx,.p12"
                        onChange={(e) => {
                          setCertificateFile(e.target.files?.[0] ?? null);
                          setUploadError(null);
                        }}
                      />
                    </Field>
                    <Field label="Senha do certificado">
                      <Input
                        type="password"
                        autoComplete="new-password"
                        value={certificatePassword}
                        onChange={(e) => setCertificatePassword(e.target.value)}
                        placeholder="Fica criptografada no servidor"
                      />
                    </Field>
                  </div>
                  {certificateFile && (
                    <p className="break-words text-sm text-muted-foreground">
                      Arquivo escolhido: {certificateFile.name} (
                      {Math.max(1, Math.round(certificateFile.size / 1024))} KB).
                      Ele só é enviado ao clicar em guardar no cofre.
                    </p>
                  )}
                  {uploadError && (
                    <Alert variant="destructive">
                      <AlertTriangle className="w-4 h-4" />
                      <AlertTitle>Não foi possível guardar no cofre</AlertTitle>
                      <AlertDescription>{uploadError}</AlertDescription>
                    </Alert>
                  )}
                  <Button
                    disabled={uploadingCertificate}
                    onClick={() => void uploadCertificate()}
                  >
                    <KeyRound className="w-4 h-4 mr-2" />
                    {uploadingCertificate ? "Guardando no cofre..." : "Guardar no cofre"}
                  </Button>
                  <p className="text-sm text-muted-foreground">
                    Arquivo e senha ficam criptografados no servidor e
                    nunca voltam para a tela; o titular e a validade
                    mostrados são lidos do próprio certificado.
                  </p>
                </div>

                {!proxyMode && ownVaultCertificate && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Titular do certificado (do cofre)">
                      <Input value={ownVaultCertificate.holder ?? ""} readOnly />
                    </Field>
                    <Field label="Validade do certificado (do cofre)">
                      <Input value={formatDate(ownVaultCertificate.expires_at)} readOnly />
                    </Field>
                  </div>
                )}

                {!proxyMode && !ownVaultCertificate && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Titular do certificado (anotado manualmente)">
                      <Input value={settingsForm.certificate_holder} onChange={setSetting("certificate_holder")} placeholder="Nome / CNPJ do titular" />
                    </Field>
                    <Field label="Validade do certificado (anotada manualmente)">
                      <Input type="date" value={settingsForm.certificate_expires_at} onChange={setSetting("certificate_expires_at")} />
                    </Field>
                    {manualMetadataNoted && (
                      <p className="text-sm text-muted-foreground sm:col-span-2">
                        Anotado manualmente, ainda não está no cofre: estes
                        dados servem só para acompanhar a validade. Para
                        transmitir, guarde o arquivo e a senha no cofre
                        acima.
                      </p>
                    )}
                  </div>
                )}

                {proxyMode && (
                  <div className="grid gap-4 sm:grid-cols-3">
                    <Field label="Contador / escritório procurador">
                      <Input value={settingsForm.proxy_holder_name} onChange={setSetting("proxy_holder_name")} placeholder="Nome do contador ou escritório" />
                    </Field>
                    <Field label="CPF/CNPJ do procurador">
                      <Input value={settingsForm.proxy_document} onChange={setSetting("proxy_document")} placeholder="Documento de quem assina" />
                    </Field>
                    <Field label="Validade da procuração">
                      <Input type="date" value={settingsForm.proxy_expires_at} onChange={setSetting("proxy_expires_at")} />
                    </Field>
                    <p className="text-sm text-muted-foreground sm:col-span-3">
                      A procuração eletrônica precisa estar ativa no eSocial
                      (outorgada pela empresa ao contador) e o certificado
                      do contador precisa estar guardado no cofre acima: é
                      com ele que os eventos são assinados e transmitidos.
                    </p>
                  </div>
                )}

                {credentialExpiry.state === "missing" && (
                  <Alert variant="destructive">
                    <AlertTriangle className="w-4 h-4" />
                    <AlertTitle>
                      {proxyMode ? "Procuração/certificado sem validade" : "Certificado sem validade"}
                    </AlertTitle>
                    <AlertDescription>
                      Transmissão bloqueada até guardar no cofre{" "}
                      {proxyMode ? "o certificado do procurador" : "o certificado A1 da empresa"}{" "}
                      válido{proxyMode ? " e anotar a validade da procuração" : ""}.
                      Gerar e validar eventos funciona normalmente.
                    </AlertDescription>
                  </Alert>
                )}
                {credentialExpiry.state === "expired" && (
                  <Alert variant="destructive">
                    <AlertTriangle className="w-4 h-4" />
                    <AlertTitle>
                      {proxyMode ? "Procuração ou certificado vencido" : "Certificado vencido"} há{" "}
                      {Math.abs(credentialExpiry.daysLeft ?? 0)} dia(s)
                    </AlertTitle>
                    <AlertDescription>
                      Transmissão bloqueada. Renove{" "}
                      {proxyMode ? "a procuração/certificado" : "o certificado"} e
                      guarde o novo no cofre. Gerar e validar eventos
                      funciona normalmente.
                    </AlertDescription>
                  </Alert>
                )}
                {credentialExpiry.state === "expiring" && (
                  <Alert>
                    <AlertTriangle className="w-4 h-4" />
                    <AlertTitle>
                      {proxyMode ? "Procuração/certificado vence" : "Certificado vence"} em{" "}
                      {credentialExpiry.daysLeft} dia(s)
                    </AlertTitle>
                    <AlertDescription>
                      Programe a renovação para a transmissão não parar.
                    </AlertDescription>
                  </Alert>
                )}
                {credentialExpiry.state === "valid" && (
                  <p className="text-sm text-muted-foreground flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 text-primary" />
                    {proxyMode ? "Procuração/certificado válido" : "Certificado válido"} por
                    mais {credentialExpiry.daysLeft} dia(s)
                    {activeVaultCertificate
                      ? " — pronto para transmitir os eventos validados."
                      : " — mas ainda falta guardar o certificado no cofre para transmitir."}
                  </p>
                )}

                <Button disabled={savingSettings} onClick={() => void saveSettings()}>
                  {savingSettings ? "Salvando..." : "Salvar configuração"}
                </Button>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="funcionarios" className="space-y-6">
            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
                  <Users className="w-5 h-5 text-primary" /> Funcionários fixos
                </CardTitle>
                <CardDescription>
                  CPF e PIS aparecem mascarados na lista. Selecione para
                  editar os dados que os eventos exigem.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-2">
                {employees.length === 0 && (
                  <p className="py-8 text-center text-muted-foreground">
                    Nenhum funcionário fixo cadastrado.
                  </p>
                )}
                {employees.map((employee) => {
                  const pendencies = employeeEsocialPendencies(employee);
                  return (
                    <button
                      key={employee.id}
                      type="button"
                      onClick={() => selectEmployee(employee.id)}
                      className={`w-full text-left rounded-lg border p-3 transition-colors hover:border-primary/50 ${
                        selectedEmployeeId === employee.id ? "border-primary bg-primary/5" : ""
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-2 justify-between">
                        <span className="font-medium">
                          {employee.name}
                          {employee.registration_number
                            ? ` · matrícula ${String(employee.registration_number).padStart(4, "0")}`
                            : ""}
                          {employee.is_active === false ? " · inativo" : ""}
                        </span>
                        {pendencies.length ? (
                          <Badge variant="destructive">{pendencies.length} pendência(s)</Badge>
                        ) : (
                          <Badge variant="outline">Completo</Badge>
                        )}
                      </div>
                      <p className="text-sm text-muted-foreground mt-1">
                        CPF {maskCpf(employee.data?.cpf)} · PIS/NIT {maskPis(employee.data?.pis_nit)}
                        {pendencies.length ? ` · ${pendencies[0]}` : ""}
                      </p>
                    </button>
                  );
                })}
              </CardContent>
            </Card>

            {selectedEmployee && (
              <Card>
                <CardHeader className="px-4 sm:px-6">
                  <CardTitle>Dados de {selectedEmployee.name}</CardTitle>
                  <CardDescription>
                    Admissão: {formatDate(selectedEmployee.admission_date)}.
                    {employeeEsocialPendencies(selectedEmployee).length > 0 &&
                      ` Falta: ${employeeEsocialPendencies(selectedEmployee).join("; ")}.`}
                  </CardDescription>
                </CardHeader>
                <CardContent className="px-4 sm:px-6 space-y-4">
                  <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                    <Field label="CPF"><Input value={employeeForm.cpf} onChange={setEmployeeField("cpf")} /></Field>
                    <Field label="PIS / NIT"><Input value={employeeForm.pis_nit} onChange={setEmployeeField("pis_nit")} /></Field>
                    <Field label="Data de nascimento">
                      <Input type="date" value={employeeForm.birth_date} onChange={setEmployeeField("birth_date")} />
                    </Field>
                    <Field label="Sexo">
                      <Select value={employeeForm.sex} onValueChange={(v) => setEmployeeForm((f) => ({ ...f, sex: v }))}>
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NONE}>Não informado</SelectItem>
                          <SelectItem value="M">Masculino</SelectItem>
                          <SelectItem value="F">Feminino</SelectItem>
                        </SelectContent>
                      </Select>
                    </Field>
                    <Field label="Estado civil">
                      <Select value={employeeForm.marital_status} onValueChange={(v) => setEmployeeForm((f) => ({ ...f, marital_status: v }))}>
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NONE}>Não informado</SelectItem>
                          <SelectItem value="single">Solteiro(a)</SelectItem>
                          <SelectItem value="married">Casado(a)</SelectItem>
                          <SelectItem value="divorced">Divorciado(a)</SelectItem>
                          <SelectItem value="separated">Separado(a)</SelectItem>
                          <SelectItem value="widowed">Viúvo(a)</SelectItem>
                        </SelectContent>
                      </Select>
                    </Field>
                    <Field label="Escolaridade">
                      <Select value={employeeForm.education_level} onValueChange={(v) => setEmployeeForm((f) => ({ ...f, education_level: v }))}>
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NONE}>Não informada</SelectItem>
                          {EDUCATION_OPTIONS.map(([code, label]) => (
                            <SelectItem key={code} value={code}>{label}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                    <Field label="Rua / logradouro"><Input value={employeeForm.street} onChange={setEmployeeField("street")} /></Field>
                    <Field label="Número"><Input value={employeeForm.number} onChange={setEmployeeField("number")} /></Field>
                    <Field label="Complemento"><Input value={employeeForm.complement} onChange={setEmployeeField("complement")} /></Field>
                    <Field label="Bairro"><Input value={employeeForm.district} onChange={setEmployeeField("district")} /></Field>
                    <Field label="Cidade"><Input value={employeeForm.city} onChange={setEmployeeField("city")} /></Field>
                    <Field label="UF"><Input value={employeeForm.state} onChange={setEmployeeField("state")} maxLength={2} placeholder="SP" /></Field>
                    <Field label="CEP"><Input value={employeeForm.zip_code} onChange={setEmployeeField("zip_code")} /></Field>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                    <Field label="Banco (código)"><Input value={employeeForm.bank_code} onChange={setEmployeeField("bank_code")} placeholder="Ex.: 001" /></Field>
                    <Field label="Agência"><Input value={employeeForm.bank_agency} onChange={setEmployeeField("bank_agency")} /></Field>
                    <Field label="Conta"><Input value={employeeForm.bank_account} onChange={setEmployeeField("bank_account")} /></Field>
                    <Field label="Tipo de conta">
                      <Select value={employeeForm.bank_account_type} onValueChange={(v) => setEmployeeForm((f) => ({ ...f, bank_account_type: v }))}>
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NONE}>Não informada</SelectItem>
                          <SelectItem value="checking">Corrente</SelectItem>
                          <SelectItem value="savings">Poupança</SelectItem>
                          <SelectItem value="salary">Salário</SelectItem>
                          <SelectItem value="payment">Pagamento</SelectItem>
                        </SelectContent>
                      </Select>
                    </Field>
                  </div>
                  <Button className="h-auto min-h-10 max-w-full whitespace-normal text-left" disabled={savingEmployee} onClick={() => void saveEmployeeData()}>
                    {savingEmployee ? "Salvando..." : "Salvar dados do funcionário"}
                  </Button>
                </CardContent>
              </Card>
            )}
          </TabsContent>


          <TabsContent value="jornada" className="space-y-6">
            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle className="flex items-center gap-2 break-words [&>svg]:shrink-0">
                  Jornada dos vínculos (EC 141/2026)
                  <Popover open={journeyInfoOpen} onOpenChange={setJourneyInfoOpen}>
                    <PopoverTrigger asChild>
                      <button type="button" aria-label="O que significam os códigos de jornada"
                        className="text-muted-foreground hover:text-foreground"
                        onMouseEnter={() => setJourneyInfoOpen(true)}
                        onMouseLeave={() => setJourneyInfoOpen(false)}>
                        <Info className="h-4 w-4" />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent className="w-[min(92vw,28rem)] max-h-[70vh] overflow-y-auto text-sm space-y-2"
                      onMouseEnter={() => setJourneyInfoOpen(true)}
                      onMouseLeave={() => setJourneyInfoOpen(false)}>
                      <p>O código traduz o padrão de folgas da escala para o eSocial.
                        Confira a frase de cada funcionário; se a prática da empresa
                        for outra, ajuste manualmente — o ajuste fica gravado.</p>
                      {TP_JORNADA_MANUAL_CODES.map((code) => (
                        <p key={code}><strong>{code}:</strong> {TP_JORNADA_LABEL[code]}</p>
                      ))}
                    </PopoverContent>
                  </Popover>
                </CardTitle>
                <CardDescription>
                  Atualização em massa pelo S-2206 com data de alteração
                  16/12/2026, para transmitir até 15/01/2027. O código vem da
                  escala 5x2/12x36 e da jornada configurada; quem não tiver
                  jornada configurada fica pendente, sem código chutado.
                  Desmarque só quem o contador confirmar que já está certo
                  no eSocial (exceção do código 2/7/9 com até 42h).
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-3">
                <Button className="h-auto min-h-10 max-w-full whitespace-normal text-left" disabled={journeyBusy !== null || !journeySelected.size}
                  onClick={() => void generateJourneyMass()}>
                  {journeyBusy === "mass"
                    ? "Gerando..."
                    : `Gerar S-2206 dos selecionados (${journeySelected.size})`}
                </Button>
                {journeyRows.length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    Nenhum funcionário fixo ativo, ou as tabelas da jornada
                    ainda não foram aplicadas no banco.
                  </p>
                )}
                {journeyRows.map((row) => {
                  const draft = overrideDraft[row.employee.id] ?? {
                    code: row.input.overrideCode ? String(row.input.overrideCode) : "",
                    reason: row.overrideReason ?? "",
                  };
                  const warnings = journeyWarnings(row.derived, "2026-12-16");
                  return (
                    <div key={row.employee.id} className="border rounded-md p-3 space-y-2">
                      <div className="flex flex-wrap items-start gap-3">
                        <Checkbox
                          className="mt-1 h-5 w-5 shrink-0"
                          checked={journeySelected.has(row.employee.id)}
                          disabled={!row.derived.code}
                          onCheckedChange={(checked) => setJourneySelected((prev) => {
                            const next = new Set(prev);
                            if (checked) next.add(row.employee.id);
                            else next.delete(row.employee.id);
                            return next;
                          })}
                          aria-label={`Selecionar ${row.employee.name}`}
                        />
                        <div className="min-w-0 flex-1 basis-[220px] text-sm space-y-1">
                          <p className="font-medium">
                            {row.employee.name}
                            {row.employee.registration_number
                              ? ` · matrícula ${String(row.employee.registration_number).padStart(4, "0")}` : ""}
                            {row.employee.sectorName ? ` · ${row.employee.sectorName}` : ""}
                          </p>
                          {row.derived.code ? (
                            <p className="text-muted-foreground">
                              Código <strong>{row.derived.code}</strong> — {TP_JORNADA_LABEL[row.derived.code]} ·{" "}
                              {String(row.derived.weeklyHours).replace(".", ",")}h/semana ·{" "}
                              {row.input.model ?? "modelo manual"}
                              {row.derived.source === "manual" && " · ajustado manualmente"}
                              {row.alreadyUpdated && " · já atualizado"}
                            </p>
                          ) : (
                            <p className="font-medium text-destructive">
                              Pendente: {row.derived.pendingReason}
                            </p>
                          )}
                          {warnings.map((w) => (
                            <p key={w} className="font-medium text-amber-600 dark:text-amber-400">{w}</p>
                          ))}
                        </div>
                      </div>
                      <div className="flex min-w-0 flex-wrap items-end gap-2 pl-0 sm:pl-8 [&>*]:min-w-0 [&>*]:max-w-full">
                        <Field label="Ajuste manual do código">
                          <Select value={draft.code || NONE}
                            onValueChange={(v) => setOverrideDraft((d) => ({
                              ...d,
                              [row.employee.id]: { ...draft, code: v === NONE ? "" : v },
                            }))}>
                            <SelectTrigger className="w-full min-w-0 max-w-[calc(100vw-3rem)] sm:w-64"><SelectValue className="truncate" /></SelectTrigger>
                            <SelectContent className="max-w-[calc(100vw-2rem)]">
                              <SelectItem value={NONE} className="whitespace-normal break-words">Automático pela escala</SelectItem>
                              {TP_JORNADA_MANUAL_CODES.map((code) => (
                                <SelectItem key={code} value={String(code)} className="whitespace-normal break-words">
                                  {code} · {TP_JORNADA_LABEL[code]}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </Field>
                        <Field label="Motivo do ajuste">
                          <Input className="w-56 max-w-full" value={draft.reason}
                            onChange={(e) => setOverrideDraft((d) => ({
                              ...d, [row.employee.id]: { ...draft, reason: e.target.value },
                            }))} />
                        </Field>
                        <Button variant="outline"
                          disabled={journeyBusy !== null}
                          onClick={() => void saveJourneyOverride(row)}>
                          {journeyBusy === `override-${row.employee.id}` ? "Salvando..." : "Salvar ajuste"}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="eventos" className="space-y-6">
            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle>Gerar eventos do período</CardTitle>
                <CardDescription>
                  S-1000 da empresa; S-2200 das admissões (já com jornada),
                  S-2299 dos desligamentos e S-2230 das férias,
                  afastamentos e trechos de licença-paternidade com início
                  na competência; S-1200 da folha mensal calculada,
                  disponibilizada ou paga; S-1210 da folha paga. Quem não
                  passar na validação entra na fila com a lista do que
                  falta, sem XML quebrado. Evento já exportado não é
                  sobrescrito.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-4">
                <div className="flex flex-wrap items-end gap-3">
                  <Field label="Mês">
                    <Select
                      value={String(competenceMonth)}
                      onValueChange={(v) => setCompetenceMonth(Number(v))}
                    >
                      <SelectTrigger className="w-40 max-w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                          <SelectItem key={m} value={String(m)}>
                            {new Date(2000, m - 1, 1).toLocaleDateString("pt-BR", { month: "long" })}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="Ano">
                    <Input
                      type="number"
                      className="w-28 max-w-full"
                      value={competenceYear}
                      onChange={(e) => setCompetenceYear(Number(e.target.value) || now.getFullYear())}
                    />
                  </Field>
                  <Button disabled={generating} onClick={() => void generateEvents()}>
                    <RefreshCw className={`w-4 h-4 mr-2 ${generating ? "animate-spin" : ""}`} />
                    {generating ? "Gerando..." : "Gerar eventos"}
                  </Button>
                  <Button variant="outline" className="h-auto min-h-10 max-w-full whitespace-normal text-left" disabled={!exportable.length} onClick={downloadBatch}>
                    <Download className="w-4 h-4 mr-2" />
                    Baixar lote exportável ({exportable.length})
                  </Button>
                  <Button
                    variant="outline"
                    className="h-auto min-h-10 max-w-full whitespace-normal text-left"
                    disabled={markingBatch || !exportable.some((e) => e.status === "validated")}
                    onClick={() =>
                      void markExported(
                        exportable.filter((e) => e.status === "validated").map((e) => e.id),
                        true,
                      )
                    }
                  >
                    {markingBatch ? "Marcando..." : "Marcar exportáveis como exportados"}
                  </Button>
                </div>
                <div className="flex flex-wrap gap-3">
                  <Field label="Filtrar por status">
                    <Select value={statusFilter} onValueChange={setStatusFilter}>
                      <SelectTrigger className="w-52 max-w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">Todos</SelectItem>
                        {(Object.keys(ESOCIAL_STATUS_LABELS) as EsocialEventStatus[]).map((s) => (
                          <SelectItem key={s} value={s}>{ESOCIAL_STATUS_LABELS[s]}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="Filtrar por tipo">
                    <Select value={typeFilter} onValueChange={setTypeFilter}>
                      <SelectTrigger className="w-64 max-w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">Todos</SelectItem>
                        {(Object.keys(ESOCIAL_EVENT_LABELS) as EsocialEventType[]).map((t) => (
                          <SelectItem key={t} value={t}>{ESOCIAL_EVENT_LABELS[t]}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="px-4 sm:px-6">
                <CardTitle>Fila e histórico</CardTitle>
                <CardDescription>
                  {filteredEvents.length} de {events.length} evento(s) ·{" "}
                  {validatedEvents.length} validado(s) pronto(s) para
                  transmitir. Sem certificado válido no cofre, a
                  transmissão fica bloqueada; gerar e validar continua
                  funcionando.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-4 sm:px-6 space-y-3">
                <div className="flex flex-wrap items-center gap-3">
                  <ImportEsocialHistoryDialog companyId={company.id} onImported={() => void loadCompanyData(company.id)} />
                  <Button
                    className="h-auto min-h-10 max-w-full whitespace-normal text-left"
                    disabled={
                      transmitting || !validatedEvents.length || vaultKnownBlocked
                    }
                    onClick={() => setTransmitConfirmOpen(true)}
                  >
                    <Send className="w-4 h-4 mr-2" />
                    {transmitting
                      ? "Transmitindo..."
                      : `Transmitir eventos validados (${validatedEvents.length})`}
                  </Button>
                  {vaultKnownBlocked && (
                    <p className="text-sm text-destructive">
                      Transmissão bloqueada:{" "}
                      {savedVaultCertificate
                        ? "o certificado guardado no cofre está vencido — guarde o novo na aba Configuração."
                        : `nenhum certificado guardado no cofre para ${savedProxyMode ? "o procurador" : "a empresa"} — guarde na aba Configuração.`}
                    </p>
                  )}
                  {vaultError && !vaultKnownBlocked && (
                    <p className="text-sm text-muted-foreground">
                      Não foi possível confirmar o cofre agora; ao
                      transmitir, o servidor confere o certificado e
                      bloqueia se não houver um válido.
                    </p>
                  )}
                </div>

                {transmissionError && (
                  <Alert variant="destructive">
                    <AlertTriangle className="w-4 h-4" />
                    <AlertTitle>Transmissão não realizada</AlertTitle>
                    <AlertDescription>{transmissionError}</AlertDescription>
                  </Alert>
                )}

                {lastTransmission && lastTransmission.results.length > 0 && (
                  <div className="rounded-lg border p-4 space-y-2">
                    <p className="font-medium">
                      Resultado do último envio
                      {lastTransmission.environment
                        ? ` · ambiente ${
                            lastTransmission.environment === "production"
                              ? "PRODUÇÃO oficial"
                              : "produção restrita (testes)"
                          }`
                        : ""}
                      {lastTransmission.protocol
                        ? ` · protocolo do lote ${lastTransmission.protocol}`
                        : ""}
                    </p>
                    <ul className="space-y-1 text-sm">
                      {lastTransmission.results.map((result) => {
                        const event = events.find((e) => e.id === result.event_id);
                        const label = event
                          ? `${ESOCIAL_EVENT_LABELS[event.event_type as EsocialEventType] ?? event.event_type}${
                              event.employee_id && employeeName[event.employee_id]
                                ? ` · ${employeeName[event.employee_id]}`
                                : ""
                            }`
                          : `Evento ${result.event_id}`;
                        return (
                          <li key={result.event_id} className="flex items-start gap-2">
                            {result.status === "transmitted" ? (
                              <CheckCircle2 className="w-4 h-4 mt-0.5 text-primary shrink-0" />
                            ) : (
                              <AlertTriangle className="w-4 h-4 mt-0.5 text-destructive shrink-0" />
                            )}
                            <span>
                              {label}:{" "}
                              {result.status === "transmitted"
                                ? result.receipt_number
                                  ? `transmitido · recibo ${result.receipt_number}`
                                  : "transmitido · aguardando recibo (reconsulte o lote)"
                                : `erro — ${result.error ?? "o eSocial recusou o evento"}`}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}

                {pendingProtocols.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm text-muted-foreground">
                      Lote(s) enviado(s) ainda sem recibo:
                    </p>
                    {pendingProtocols.map((protocol) => (
                      <Button
                        key={protocol}
                        size="sm"
                        variant="outline"
                        disabled={checkingProtocol !== null || transmitting}
                        onClick={() => void checkBatch(protocol)}
                      >
                        <RefreshCw
                          className={`w-4 h-4 mr-2 ${checkingProtocol === protocol ? "animate-spin" : ""}`}
                        />
                        {checkingProtocol === protocol
                          ? "Reconsultando..."
                          : `Reconsultar lote ${protocol}`}
                      </Button>
                    ))}
                  </div>
                )}

                {filteredEvents.length === 0 && (
                  <p className="py-8 text-center text-muted-foreground">
                    Nenhum evento na fila. Gere os eventos do período acima.
                  </p>
                )}
                {filteredEvents.map((event) => {
                  const errors: string[] = Array.isArray(event.validation_errors)
                    ? event.validation_errors
                    : [];
                  return (
                    <div key={event.id} className="rounded-lg border p-4 space-y-2">
                      <div className="flex flex-wrap items-center gap-2 justify-between">
                        <p className="flex min-w-0 items-center gap-2 break-words font-medium [&>svg]:shrink-0">
                          <FileCode2 className="w-4 h-4 text-primary" />
                          {ESOCIAL_EVENT_LABELS[event.event_type as EsocialEventType] ?? event.event_type}
                          {event.employee_id && employeeName[event.employee_id]
                            ? ` · ${employeeName[event.employee_id]}`
                            : ""}
                          {event.competence_year
                            ? ` · ${String(event.competence_month).padStart(2, "0")}/${event.competence_year}`
                            : ""}
                        </p>
                        <Badge
                          variant={
                            event.status === "validation_error"
                              ? "destructive"
                              : event.status === "validated"
                                ? "default"
                                : "outline"
                          }
                        >
                          {ESOCIAL_STATUS_LABELS[event.status as EsocialEventStatus] ?? event.status}
                        </Badge>
                      </div>
                      <p className="break-words text-sm text-muted-foreground">
                        Referência {event.reference_key} · gerado em {formatDate(event.created_at)}
                        {event.exported_at ? ` · exportado em ${formatDate(event.exported_at)}` : ""}
                        {event.transmitted_at ? ` · transmitido em ${formatDate(event.transmitted_at)}` : ""}
                        {event.receipt_number ? ` · recibo ${event.receipt_number}` : ""}
                        {event.batch_protocol ? ` · protocolo do lote ${event.batch_protocol}` : ""}
                        {event.origin === "imported" ? " · importado do sistema anterior (não reenvia)" : ""}
                        {event.external_event_id ? ` · id do evento ${event.external_event_id}` : ""}
                        {event.import_notes ? ` · ${event.import_notes}` : ""}
                      </p>
                      {event.transmission_error && (
                        <p className="text-sm text-destructive">
                          Erro de transmissão: {event.transmission_error}
                        </p>
                      )}
                      {(() => {
                        const result = resultByEventId.get(event.id);
                        if (!result || event.receipt_number) return null;
                        return result.status === "transmitted" ? (
                          <p className="text-sm text-muted-foreground">
                            Último envio: transmitido, aguardando recibo.
                          </p>
                        ) : (
                          <p className="text-sm text-destructive">
                            Último envio: erro — {result.error ?? "o eSocial recusou o evento"}
                          </p>
                        );
                      })()}
                      {errors.length > 0 && (
                        <ul className="list-disc pl-5 text-sm text-destructive">
                          {errors.map((error) => <li key={error}>{error}</li>)}
                        </ul>
                      )}
                      <div className="flex flex-wrap gap-2">
                        {event.xml && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              downloadFile(
                                `${event.event_type}-${event.reference_key.replace(/[^a-zA-Z0-9_-]/g, "_")}.xml`,
                                event.xml,
                              )
                            }
                          >
                            <Download className="w-4 h-4 mr-2" /> Baixar XML
                          </Button>
                        )}
                        {event.status === "validated" && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={markingId === event.id}
                            onClick={() => void markExported([event.id])}
                          >
                            {markingId === event.id ? "Marcando..." : "Marcar exportado"}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>

      <AlertDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !removingSlot) setRemoveTarget(null);
        }}
      >
        <AlertDialogContent className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remover {removeTarget ? SLOT_LABELS[removeTarget].toLowerCase() : ""} do cofre?
            </AlertDialogTitle>
            <AlertDialogDescription>
              O arquivo e a senha guardados serão apagados do servidor e
              não poderão ser recuperados. A transmissão fica bloqueada
              até guardar um certificado válido de novo — gerar e validar
              eventos continua funcionando.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removingSlot !== null}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={removingSlot !== null}
              onClick={(e) => {
                e.preventDefault();
                if (removeTarget) void removeCertificate(removeTarget);
              }}
            >
              {removingSlot ? "Removendo..." : "Remover do cofre"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={transmitConfirmOpen}
        onOpenChange={(open) => {
          if (!transmitting) setTransmitConfirmOpen(open);
        }}
      >
        <AlertDialogContent className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>Transmitir eventos validados?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                {savedEnvironment === "production" ? (
                  <p className="font-semibold text-destructive">
                    Ambiente: PRODUÇÃO oficial — este é o envio de verdade
                    ao eSocial, com efeito legal.
                  </p>
                ) : (
                  <p>
                    Ambiente: produção restrita (homologação) — envio de
                    testes, sem efeito legal.
                  </p>
                )}
                <p>
                  Serão transmitidos {validatedEvents.length} evento(s)
                  validado(s), assinados com{" "}
                  {savedProxyMode
                    ? "o certificado do procurador (contador), pela procuração eletrônica"
                    : "o certificado A1 da empresa"}
                  {savedVaultCertificate?.holder
                    ? ` (titular: ${savedVaultCertificate.holder})`
                    : ""}
                  .
                </p>
                {unsavedTransmissionConfig && (
                  <p className="font-medium">
                    Atenção: há alterações de ambiente/forma de envio não
                    salvas na aba Configuração. Vale a configuração já
                    salva, mostrada acima — salve antes se quiser mudar.
                  </p>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={transmitting}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={transmitting || !validatedEvents.length}
              onClick={(e) => {
                e.preventDefault();
                void transmitValidated(validatedEvents.map((event) => event.id));
              }}
            >
              {transmitting ? "Transmitindo..." : "Transmitir agora"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </BusinessLayout>
  );
}
