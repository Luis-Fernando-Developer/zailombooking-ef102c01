import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/lib/supabaseClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { ExternalLink, Loader2, RefreshCw, ShieldCheck, Wallet } from "lucide-react";

// Recebedor KYC + saldo + saque PIX do Zailom Pay (modelo 2026-12-23).
// Usado nas duas telas de recebimento: empresa (PaymentSettings) e
// autônomo (AutonomousPayoutSettings). Quem fala com o Pay é a Edge
// Function zailom-pay-recipient; aqui só formulário, status e botões
// com trava contra clique repetido. O link de KYC é efêmero: abre na
// hora e nunca fica guardado na tela depois de usado.

interface Props {
  scope: "company" | "autonomous" | "partner";
  companyId: string;
  employeeId?: string;
  partnerId?: string;
  canManage?: boolean;
  /** Saque da carteira da empresa é ato do dono; autônomo saca o próprio. */
  canWithdraw?: boolean;
  /** Teto do saque já descontadas as reservas (carteira). */
  maxWithdrawAmount?: number | null;
  /** Na carteira, só status/saldo/saque; cadastro fica nas configurações. */
  showRegistration?: boolean;
  prefillName?: string | null;
  prefillEmail?: string | null;
  prefillPhone?: string | null;
}

const KYC_META: Record<string, { label: string; variant: "secondary" | "destructive" | "outline"; help: string }> = {
  not_registered: {
    label: "Cadastro não enviado",
    variant: "destructive",
    help: "Preencha os dados abaixo e envie o cadastro. Sem ele, o pagamento online fica bloqueado.",
  },
  pending: {
    label: "Verificação pendente",
    variant: "outline",
    help: "Cadastro enviado. Abra o link de verificação para concluir a identidade; sem aprovação, não entra na divisão nem saca.",
  },
  under_review: {
    label: "Em análise",
    variant: "outline",
    help: "A verificação está em análise no Zailom Pay. Use “Atualizar status” para conferir.",
  },
  action_required: {
    label: "Precisa de ação",
    variant: "destructive",
    help: "Faltam documentos ou informações. Abra o link de verificação para completar.",
  },
  approved: {
    label: "Aprovado",
    variant: "secondary",
    help: "Cadastro aprovado: recebe a parte na divisão e pode sacar o saldo para a chave PIX do mesmo titular.",
  },
  rejected: {
    label: "Recusado",
    variant: "destructive",
    help: "A verificação foi recusada. Confira os dados e envie o cadastro novamente.",
  },
  suspended: {
    label: "Suspenso",
    variant: "destructive",
    help: "Recebedor suspenso no Zailom Pay: divisão e saque bloqueados até regularizar.",
  },
};

const PIX_KEY_TYPES = [
  { value: "cpf", label: "CPF" },
  { value: "cnpj", label: "CNPJ" },
  { value: "email", label: "E-mail" },
  { value: "phone", label: "Telefone" },
  { value: "random", label: "Aleatória" },
];

const WITHDRAWAL_STATUS: Record<string, string> = {
  pending: "Pendente",
  processing: "Processando",
  paid: "Pago",
  completed: "Concluído",
  failed: "Falhou",
  cancelled: "Cancelado",
  canceled: "Cancelado",
};

const brl = (v: number) =>
  v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

export function ZailomPayRecipientPanel({
  scope,
  companyId,
  employeeId,
  partnerId,
  canManage = true,
  canWithdraw,
  maxWithdrawAmount = null,
  showRegistration = true,
  prefillName,
  prefillEmail,
  prefillPhone,
}: Props) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [kycStatus, setKycStatus] = useState("not_registered");
  const [participantId, setParticipantId] = useState<string | null>(null);
  const [walletCode, setWalletCode] = useState<string | null>(null);
  const [recipientId, setRecipientId] = useState<string | null>(null);
  const [form, setForm] = useState({
    name: "",
    document: "",
    email: "",
    phone: "",
    pix_key: "",
    pix_key_type: "",
  });
  const [balance, setBalance] = useState<any | null>(null);
  const [balanceError, setBalanceError] = useState<string | null>(null);
  const [approvedReal, setApprovedReal] = useState(false);
  const [simulated, setSimulated] = useState(false);
  const [environment, setEnvironment] = useState<string | null>(null);
  const [currentEnvironment, setCurrentEnvironment] = useState<string | null>(null);
  const [sameHolderMessage, setSameHolderMessage] = useState<string | null>(null);
  const [withdrawals, setWithdrawals] = useState<any[]>([]);
  const [withdrawAmount, setWithdrawAmount] = useState("");
  // Um identificador por pedido de saque: repetir o mesmo pedido (retry)
  // reaproveita o identificador e o Pay devolve o mesmo saque.
  const withdrawKeyRef = useRef<string | null>(null);

  const table = scope === "company"
    ? "company_payment_settings"
    : scope === "partner"
      ? "company_partners"
      : "employee_payment_settings";
  const ownerColumn = scope === "company" ? "company_id" : scope === "partner" ? "id" : "employee_id";
  const ownerId = scope === "company" ? companyId : scope === "partner" ? partnerId : employeeId;
  const pixColumn = scope === "company" ? "zailom_pay_pix_key" : "pix_key";
  const pixTypeColumn = scope === "company" ? "zailom_pay_pix_key_type" : "pix_key_type";
  useEffect(() => {
    if (scope !== "company") return;
    (supabase as any).from("company_payment_settings").select("wallet_public_code").eq("company_id", companyId).maybeSingle()
      .then(({ data }: any) => { if (data?.wallet_public_code) setWalletCode(data.wallet_public_code); });
  }, [scope, companyId, participantId]);
  const approved = kycStatus === "approved" && approvedReal;
  const sandboxApproved = approved && environment === "sandbox";
  const unconfirmedApproved = kycStatus === "approved" && !approvedReal;
  const dataLocked = !!participantId &&
    ["pending", "under_review", "action_required", "approved", "suspended"].includes(kycStatus);
  const freeWithdrawable = balance?.withdrawable != null
    ? Number(balance.withdrawable)
    : maxWithdrawAmount;
  const withdrawAllowed = canWithdraw ?? canManage;
  const canWithdrawNow = withdrawAllowed && approved &&
    freeWithdrawable != null && freeWithdrawable > 0 && !busy;
  const meta = KYC_META[kycStatus] ?? KYC_META.pending;
  const documentDigits = form.document.replace(/\D/g, "");
  const recipientType = documentDigits.length === 14 ? "company" : "individual";

  const load = useCallback(async () => {
    if (!ownerId) return;
    setLoading(true);
    let { data, error } = await (supabase as any)
      .from(table)
      .select(
        `zailom_pay_participant_id, zailom_pay_recipient_id, zailom_pay_kyc_status, zailom_pay_kyc_simulated, zailom_pay_environment, recipient_name, recipient_document, recipient_email, recipient_phone, ${pixColumn}, ${pixTypeColumn}`,
      )
      .eq(ownerColumn, ownerId)
      .maybeSingle();
    if (error) {
      // Migration 2350 ainda não aplicada: lê sem as colunas novas.
      const retry = await (supabase as any)
        .from(table)
        .select(
          `zailom_pay_participant_id, zailom_pay_recipient_id, zailom_pay_kyc_status, recipient_name, recipient_document, recipient_email, recipient_phone, ${pixColumn}, ${pixTypeColumn}`,
        )
        .eq(ownerColumn, ownerId)
        .maybeSingle();
      data = retry.data;
      error = retry.error;
    }
    if (!error && data) {
      setParticipantId(data.zailom_pay_participant_id || null);
      setWalletCode(data.wallet_public_code || null);
      setRecipientId(data.zailom_pay_recipient_id || null);
      setKycStatus(data.zailom_pay_kyc_status || "not_registered");
      setSimulated(data.zailom_pay_kyc_simulated === true);
      setEnvironment(data.zailom_pay_environment || null);
      // Aprovado COM ambiente gravado (sandbox = teste automático sem
      // documento) já conta neste ambiente; o sync ao abrir confirma
      // e corrige se o ambiente atual for outro. Sem ambiente gravado
      // é aprovação não confirmada: sincroniza/gera link, sem travar
      // a tela num "já aprovado" contraditório.
      setApprovedReal(
        data.zailom_pay_kyc_status === "approved" &&
        data.zailom_pay_kyc_simulated !== true &&
        !!data.zailom_pay_environment);
      setForm({
        name: data.recipient_name || prefillName || "",
        document: data.recipient_document || "",
        email: data.recipient_email || prefillEmail || "",
        phone: data.recipient_phone || prefillPhone || "",
        pix_key: data[pixColumn] || "",
        pix_key_type: (() => {
          const digits = String(data[pixColumn] || "").replace(/\D/g, "");
          if (digits.length === 11 && /^[\d.\-/ ]+$/.test(String(data[pixColumn] || ""))) return "cpf";
          if (digits.length === 14 && /^[\d.\-/ ]+$/.test(String(data[pixColumn] || ""))) return "cnpj";
          return data[pixTypeColumn] || "";
        })(),
      });
    } else {
      setForm((f) => ({
        ...f,
        name: f.name || prefillName || "",
        email: f.email || prefillEmail || "",
        phone: f.phone || prefillPhone || "",
      }));
    }
    setLoading(false);
  }, [table, ownerColumn, ownerId, pixColumn, pixTypeColumn, prefillName, prefillEmail, prefillPhone]);

  useEffect(() => { load(); }, [load]);

  async function invoke(action: string, extra: Record<string, unknown> = {}) {
    const { data, error } = await supabase.functions.invoke("zailom-pay-recipient", {
      body: { action, scope, company_id: companyId, employee_id: employeeId ?? null, partner_id: partnerId ?? null, ...extra },
    });
    if (error) {
      let message = error.message || "Erro ao falar com o servidor.";
      try {
        const response = (error as any)?.context;
        if (response && typeof response.json === "function") {
          const payload = await response.json();
          if (payload?.error) {
            message = String(payload.error) +
              (payload?.code ? ` (código: ${payload.code})` : "");
          }
        }
      } catch { /* mantém a mensagem original */ }
      throw new Error(message);
    }
    if ((data as any)?.error) throw new Error((data as any).error);
    return data as any;
  }

  async function run(key: string, fn: () => Promise<void>) {
    if (busy) return;
    setBusy(key);
    try {
      await fn();
    } catch (e: any) {
      toast({ title: "Não foi possível concluir", description: e.message, variant: "destructive" });
    } finally {
      setBusy(null);
    }
  }

  function applyRecipient(data: any) {
    if (data?.recipient) {
      setParticipantId(data.recipient.participant_id ?? participantId);
      if (data.recipient.wallet_public_code) setWalletCode(data.recipient.wallet_public_code);
      setRecipientId(data.recipient.recipient_id ?? recipientId);
      setKycStatus(data.recipient.kyc_status ?? kycStatus);
      const env = data.recipient.environment ?? null;
      const current = data.recipient.current_environment ?? null;
      setEnvironment(env);
      setCurrentEnvironment(current);
      setSimulated(data.recipient.kyc_simulated === true);
      setApprovedReal(
        typeof data.recipient.kyc_approved_real === "boolean"
          ? data.recipient.kyc_approved_real
          : (data.recipient.kyc_status ?? kycStatus) === "approved" &&
            data.recipient.kyc_simulated !== true && !!env &&
            (!current || env === current));
    }
    if (data?.same_holder?.message) setSameHolderMessage(data.same_holder.message);
  }

  // Ao abrir com cadastro enviado, sincroniza o status no provedor:
  // empresa e sócio do mesmo titular mostram o mesmo status, e
  // aprovado velho/simulado não passa como aprovado real.
  const syncedRef = useRef(false);
  useEffect(() => {
    if (loading || syncedRef.current || !participantId) return;
    syncedRef.current = true;
    invoke("status").then(applyRecipient).catch(() => { /* erro aparece ao atualizar manualmente */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, participantId]);

  const register = () => {
    // Abre a aba já no clique para o navegador não bloquear o link de
    // verificação que volta do cadastro.
    const popup = window.open("", "_blank");
    let opened = false;
    return run("register", async () => {
      const data = await invoke("register", {
        name: form.name,
        document: form.document,
        email: form.email,
        phone: form.phone || null,
        type: recipientType,
        pix_key: form.pix_key,
        pix_key_type: form.pix_key_type || null,
      });
      applyRecipient(data);
      if (!data.recipient?.recipient_id) {
        toast({
          title: "Cadastro ainda não criado no Zailom Pay",
          description: "Confira nome, CPF/CNPJ, e-mail e chave PIX do mesmo titular. O sistema tentará novamente; depois toque em Atualizar status.",
          variant: "destructive",
        });
      } else if (data.recipient?.kyc_approved_real) {
        toast({
          title: data.recipient?.environment === "sandbox"
            ? "Aprovado no sandbox (teste)" : "Cadastro aprovado",
          description: data.recipient?.environment === "sandbox"
            ? "A Z2PAY sandbox aprovou automaticamente, sem envio de documento. Vale só para testar o fluxo; produção exige verificação real."
            : "Verificação já aprovada para este titular.",
        });
      } else {
        toast({
          title: "Cadastro enviado — verificação pendente",
          description: data.kyc_url
            ? "Abrimos a página de verificação da Z2PAY. A aprovação só vale quando o provedor confirmar."
            : data.kyc_link_error || "Toque em Abrir verificação de identidade.",
        });
      }
      if (data.kyc_url) {
        opened = true;
        if (popup) popup.location.href = data.kyc_url;
        else window.open(data.kyc_url, "_blank", "noopener,noreferrer");
      } else if (popup) popup.close();
      await load();
      applyRecipient(data);
    }).then(() => { if (popup && !opened) popup.close(); });
  };

  const refreshStatus = () =>
    run("status", async () => {
      const data = await invoke("status");
      applyRecipient(data);
      if (data.kyc_url) window.open(data.kyc_url, "_blank", "noopener,noreferrer");
      toast({
        title: "Status atualizado",
        description: data.recipient?.kyc_approved_real
          ? data.recipient?.environment === "sandbox"
            ? "Aprovado no sandbox (teste, sem documento). Produção exige verificação real."
            : "Verificação aprovada."
          : data.kyc_url
            ? "Ainda pendente: abrimos a página de verificação para enviar os documentos."
            : data.kyc_link_error || "Ainda pendente de aprovação do provedor.",
      });
    });

  const openKycLink = () =>
    run("kyc_link", async () => {
      const data = await invoke("kyc_link");
      applyRecipient(data);
      if (data.kyc_url) {
        window.open(data.kyc_url, "_blank", "noopener,noreferrer");
        toast({ title: "Verificação aberta", description: "Envie os documentos na página da Z2PAY; a aprovação só vale quando o provedor confirmar." });
      } else if (data.already_approved) {
        toast({
          title: data.test_approval || data.environment === "sandbox"
            ? "Aprovado no sandbox (teste)" : "Verificação já aprovada",
          description: data.test_approval || data.environment === "sandbox"
            ? "A Z2PAY sandbox aprovou automaticamente, sem envio de documento. O fluxo de teste está liberado; produção exige verificação real com documento."
            : "A verificação real já foi concluída neste ambiente; não precisa de novo link.",
        });
      } else if (data.kyc_link_error) {
        throw new Error(data.kyc_link_error);
      }
    });

  const loadBalance = () =>
    run("balance", async () => {
      setBalanceError(null);
      try {
        const bal = await invoke("balance");
        setBalance(bal.balance);
        applyRecipient(bal);
        if (bal.status_sync_error) setBalanceError(bal.status_sync_error);
      } catch (e: any) {
        // Motivo exato na tela, não só um aviso genérico.
        setBalanceError(e.message);
        throw e;
      }
      try {
        const list = await invoke("withdrawals");
        setWithdrawals(list.withdrawals ?? []);
      } catch { /* lista de saques não esconde o saldo consultado */ }
    });

  const withdraw = () =>
    run("withdraw", async () => {
      const amount = Number(String(withdrawAmount).replace(",", "."));
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new Error("Informe um valor de saque maior que zero.");
      }
      if (freeWithdrawable != null && amount > freeWithdrawable) {
        throw new Error(
          `Saque acima do saldo livre: ${brl(Math.max(0, freeWithdrawable))} já descontadas todas as obrigações (salários, contas, reservas e demais destinações).`,
        );
      }
      if (!withdrawKeyRef.current) {
        withdrawKeyRef.current = crypto.randomUUID();
      }
      const data = await invoke("withdraw", {
        amount,
        idempotency_key: withdrawKeyRef.current,
      });
      withdrawKeyRef.current = null;
      setWithdrawAmount("");
      toast({
        title: "Saque pedido",
        description: `${brl(Number(data.withdrawal?.amount ?? amount))} para a chave PIX cadastrada.`,
      });
      const bal = await invoke("balance").catch(() => null);
      if (bal) { setBalance(bal.balance); applyRecipient(bal); }
      const list = await invoke("withdrawals").catch(() => null);
      if (list) setWithdrawals(list.withdrawals ?? []);
    });

  const cancelWithdrawal = (id: string) =>
    run(`cancel-${id}`, async () => {
      await invoke("cancel_withdrawal", { withdrawal_id: id });
      toast({ title: "Saque cancelado" });
      const bal = await invoke("balance").catch(() => null);
      if (bal) { setBalance(bal.balance); applyRecipient(bal); }
      const list = await invoke("withdrawals").catch(() => null);
      if (list) setWithdrawals(list.withdrawals ?? []);
    });

  if (loading) {
    return <div className="flex justify-center py-6"><Loader2 className="w-5 h-5 animate-spin" /></div>;
  }

  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm({ ...form, [key]: e.target.value });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <ShieldCheck className="w-4 h-4 text-muted-foreground" />
        <span className="text-sm font-medium">Cadastro de recebedor e verificação (KYC)</span>
        <Badge variant={meta.variant} className="text-[10px]">
          {sandboxApproved ? "Aprovado no sandbox (teste)"
            : unconfirmedApproved ? "Aprovação não confirmada" : meta.label}
        </Badge>
      </div>
      <p className="text-xs text-muted-foreground">
        {participantId && !recipientId && !approved ? "Cadastro ainda não criado no provedor: confira os dados do titular e toque em Atualizar cadastro. O link de verificação só existe depois que o recebedor é criado." : meta.help} O cliente paga pelo Zailom Pay, a divisão cai no saldo de quem tem cadastro
        aprovado e o saque sai por PIX para chave do mesmo titular. Dados bancários adicionais,
        quando exigidos, são concluídos na página de verificação.
      </p>

      {scope === "company" && walletCode && (
        <div className="rounded-md border bg-muted/40 p-3 space-y-2">
          <div className="text-sm font-medium">Código identificador desta carteira</div>
          <div className="flex items-center gap-2">
            <code className="flex-1 break-all rounded bg-background px-2 py-1 text-sm font-mono">{walletCode}</code>
            <Button type="button" variant="outline" size="sm" onClick={async () => { await navigator.clipboard.writeText(walletCode); toast({ title: "Código copiado" }); }}>Copiar</Button>
          </div>
          <p className="text-xs text-muted-foreground">Não é senha. Cole este código em Configurações → Pagamentos online para vincular as cobranças a esta carteira. Se divergir, o pagamento online é bloqueado. Guarde-o para identificar a carteira em qualquer problema de saldo.</p>
        </div>
      )}
      {sameHolderMessage && (
        <p className="text-xs rounded-md border bg-muted/40 p-2">{sameHolderMessage}</p>
      )}
      {simulated && !sandboxApproved && (
        <p className="text-xs text-destructive">
          Aprovação simulada/manual registrada não vale como aprovada: conclua a verificação
          pelo link. O status só muda quando o provedor confirmar.
        </p>
      )}
      {sandboxApproved && (
        <p className="text-xs rounded-md border bg-muted/40 p-2">
          Aprovado no sandbox (teste): a Z2PAY de testes aprovou automaticamente a partir dos
          dados enviados, sem envio de documento. Isso libera testar cobrança, divisão e saque
          de teste aqui — não é aprovação de produção, que exige a verificação real com
          documento pelo link.
        </p>
      )}
      {unconfirmedApproved && (
        <p className="text-xs rounded-md border bg-muted/40 p-2">
          Há uma aprovação registrada sem prova/ambiente confirmado (só dados enviados, nenhum
          documento). Toque em Abrir verificação de identidade: o sistema confirma no provedor
          e, se não houver prova, gera o link real de verificação.
        </p>
      )}
      {dataLocked && showRegistration && (
        <p className="text-xs rounded-md border bg-muted/40 p-2">
          Cadastro já enviado: os dados estão travados para alteração. Para corrigir nome,
          CPF/CNPJ, e-mail, telefone ou chave PIX, fale com o suporte.
        </p>
      )}

      {scope === "company" && showRegistration && (
        <p className="text-xs text-muted-foreground">
          Empresa ainda sem CNPJ pode começar no CPF da pessoa dona: cadastre o nome civil, o CPF
          e a chave PIX dela. Quando tiver CNPJ, atualize o cadastro. A carteira é da empresa;
          o saque é ato do dono sobre o disponível não reservado.
        </p>
      )}

      {showRegistration && (
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <Label>{recipientType === "company" ? "Razão social" : "Nome civil completo do titular"}</Label>
          <Input value={form.name} onChange={set("name")} disabled={!canManage || !!busy || dataLocked}
            placeholder={scope === "company" ? "Nome da empresa ou do titular" : "Seu nome completo"} className="mt-1" />
        </div>
        <div>
          <Label>CPF ou CNPJ do titular</Label>
          <Input value={form.document} onChange={set("document")} disabled={!canManage || !!busy || dataLocked}
            inputMode="numeric" placeholder="Somente números ou com máscara" className="mt-1" />
          <p className="text-xs text-muted-foreground mt-1">
            {documentDigits.length === 14
              ? "Pessoa jurídica (CNPJ)."
              : documentDigits.length === 11
                ? "Pessoa física (CPF)."
                : "11 dígitos = CPF (pessoa física); 14 = CNPJ (pessoa jurídica)."}
          </p>
        </div>
        <div>
          <Label>E-mail do titular</Label>
          <Input value={form.email} onChange={set("email")} disabled={!canManage || !!busy || dataLocked}
            type="email" placeholder="email@exemplo.com" className="mt-1" />
        </div>
        <div>
          <Label>Telefone (opcional)</Label>
          <Input value={form.phone} onChange={set("phone")} disabled={!canManage || !!busy || dataLocked}
            inputMode="tel" placeholder="DDD + número" className="mt-1" />
        </div>
        <div>
          <Label>Chave PIX de saque (mesmo titular)</Label>
          <Input value={form.pix_key} onChange={(e) => {
              const value = e.target.value;
              const digits = value.replace(/\D/g, "");
              const pix_key_type = digits.length === 11 && /^[\d.\-/ ]+$/.test(value)
                ? "cpf"
                : digits.length === 14 && /^[\d.\-/ ]+$/.test(value)
                  ? "cnpj"
                  : form.pix_key_type;
              setForm({ ...form, pix_key: value, pix_key_type });
            }} disabled={!canManage || !!busy || dataLocked}
            placeholder="CPF, CNPJ, e-mail, telefone ou aleatória" className="mt-1" />
        </div>
        <div>
          <Label>Tipo da chave PIX</Label>
          <Select value={form.pix_key_type || undefined}
            onValueChange={(v) => setForm({ ...form, pix_key_type: v })}
            disabled={!canManage || !!busy || dataLocked}>
            <SelectTrigger className="mt-1"><SelectValue placeholder="Selecione (opcional)" /></SelectTrigger>
            <SelectContent>
              {PIX_KEY_TYPES.map((t) => (
                <SelectItem key={t.value} value={t.value}>{t.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      )}

      {canManage && showRegistration && (
        <div className="flex flex-wrap gap-2">
          {!dataLocked && (
            <Button onClick={register} disabled={!!busy}>
              {busy === "register" && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
              {busy === "register" ? "Enviando..." : participantId ? "Atualizar cadastro no Zailom Pay" : "Cadastrar no Zailom Pay"}
            </Button>
          )}
          {participantId && recipientId && !approved && (
            <Button variant="outline" onClick={openKycLink} disabled={!!busy}>
              {busy === "kyc_link" ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <ExternalLink className="w-4 h-4 mr-2" />}
              Abrir verificação de identidade
            </Button>
          )}
          {participantId && (
            <Button variant="outline" onClick={refreshStatus} disabled={!!busy}>
              {busy === "status" ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <RefreshCw className="w-4 h-4 mr-2" />}
              Atualizar status
            </Button>
          )}
        </div>
      )}

      {!showRegistration && participantId && (
        <div className="flex flex-wrap gap-2">
          {!approved && recipientId && canManage && (
            <Button variant="outline" onClick={openKycLink} disabled={!!busy}>
              {busy === "kyc_link" ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <ExternalLink className="w-4 h-4 mr-2" />}
              Abrir verificação de identidade
            </Button>
          )}
          <Button variant="outline" onClick={refreshStatus} disabled={!!busy}>
            {busy === "status" ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <RefreshCw className="w-4 h-4 mr-2" />}
            Atualizar status
          </Button>
        </div>
      )}

      <div className="rounded-lg border bg-muted/40 p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
          <Wallet className="w-4 h-4" /> Saldo na carteira e saque via PIX
          {balance && <Badge variant="secondary" className="text-[10px]">Disponível: {brl(balance.available)}</Badge>}
          {balance && balance.pending > 0 && (
            <Badge variant="outline" className="text-[10px]">A liberar: {brl(balance.pending)}</Badge>
          )}
        </div>
        {!participantId ? (
          <p className="text-xs text-muted-foreground">
            Envie o cadastro acima para ter saldo e saque. Sem cadastro aprovado, o pagamento
            online dos clientes fica bloqueado.
          </p>
        ) : (
          <>
            {!approved && (
              <p className="text-xs text-muted-foreground">
                {recipientId
                  ? unconfirmedApproved
                    ? "Saque aguardando confirmação da aprovação no provedor. Toque em Abrir verificação de identidade ou Atualizar status: no sandbox a aprovação de teste libera o saque de teste; sem prova, o link de documento é gerado."
                    : currentEnvironment === "sandbox"
                      ? "Saque de teste bloqueado até a aprovação no sandbox. Conclua a verificação pelo link ou atualize o status."
                      : "Saque bloqueado até a verificação de identidade ser aprovada pelo provedor com documento. Você já pode consultar o saldo; o campo e o botão de saque ficam desabilitados."
                  : "Saque bloqueado: o cadastro ainda não foi criado no provedor. Atualize o status para concluir o envio."}
              </p>
            )}
            <div className="flex flex-wrap items-end gap-2">
              <div>
                <Label>Valor do saque (R$)</Label>
                <Input value={withdrawAmount} inputMode="decimal"
                  onChange={(e) => { setWithdrawAmount(e.target.value); withdrawKeyRef.current = null; }}
                  placeholder="0,00" className="mt-1 w-36" disabled={!canWithdrawNow} />
              </div>
              <Button variant="outline" onClick={loadBalance} disabled={!!busy}>
                {busy === "balance" ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <RefreshCw className="w-4 h-4 mr-2" />}
                Consultar saldo
              </Button>
              {withdrawAllowed && (
                <Button onClick={withdraw} disabled={!canWithdrawNow}>
                  {busy === "withdraw" && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                  {busy === "withdraw" ? "Pedindo saque..." : "Pedir saque PIX"}
                </Button>
              )}
            </div>
            {balanceError && (
              <p className="text-xs text-destructive rounded-md border border-destructive/40 bg-destructive/5 p-2">
                Não foi possível consultar o saldo: {balanceError}
              </p>
            )}
            {balance && (
              <div className="space-y-1 text-sm">
                <div className="flex justify-between"><span>Saldo no Zailom Pay</span><span>{brl(balance.available)}</span></div>
                {balance.pending > 0 && (
                  <div className="flex justify-between text-muted-foreground"><span>A liberar (divisões pendentes)</span><span>{brl(balance.pending)}</span></div>
                )}
                {(balance.obligations ?? []).map((line: any) => (
                  <div key={line.key} className="flex justify-between text-muted-foreground">
                    <span>{line.label}</span><span>− {brl(line.amount)}</span>
                  </div>
                ))}
                {balance.obligations_total > 0 && (
                  <div className="flex justify-between"><span>Total de obrigações</span><span>− {brl(balance.obligations_total)}</span></div>
                )}
                <div className="flex justify-between border-t pt-1 font-semibold">
                  <span>Livre total após obrigações</span>
                  <span className={balance.free_total < 0 ? "text-destructive" : ""}>{brl(balance.free_total)}</span>
                </div>
                <div className="flex justify-between font-semibold">
                  <span>Disponível para saque agora</span><span>{brl(Math.max(0, balance.withdrawable))}</span>
                </div>
                {balance.free_total < 0 && (
                  <p className="text-xs text-destructive">
                    As obrigações passam do saldo: nada fica livre para saque até entrar mais saldo
                    ou as obrigações serem pagas.
                  </p>
                )}
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              PIX é só a saída: o cliente paga pelo Zailom Pay, a divisão credita esta carteira e
              o saque vai para a chave PIX cadastrada, do mesmo titular do CPF/CNPJ aprovado.
              {!balance && " Consulte o saldo para ver o livre após obrigações e liberar o saque."}
              {balance && approved && freeWithdrawable != null && freeWithdrawable <= 0 &&
                " Sem saldo livre agora: campo e botão de saque ficam desabilitados."}
              {scope === "company" && !withdrawAllowed &&
                " O saque da carteira da empresa é feito pelo dono."}
            </p>
            {withdrawals.length > 0 && (
              <ul className="space-y-2">
                {withdrawals.map((w) => (
                  <li key={w.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background p-2 text-sm">
                    <span>
                      {brl(Number(w.amount) || 0)}
                      {w.created_at && (
                        <span className="text-xs text-muted-foreground">
                          {" "}· {new Date(w.created_at).toLocaleString("pt-BR")}
                        </span>
                      )}
                    </span>
                    <span className="flex items-center gap-2">
                      <Badge variant="outline" className="text-[10px]">
                        {WITHDRAWAL_STATUS[String(w.status).toLowerCase()] ?? w.status}
                      </Badge>
                      {withdrawAllowed && ["pending", "processing"].includes(String(w.status).toLowerCase()) && (
                        <Button size="sm" variant="ghost" onClick={() => cancelWithdrawal(w.id)}
                          disabled={!!busy}>
                          {busy === `cancel-${w.id}` && <Loader2 className="w-3 h-3 mr-1 animate-spin" />}
                          Cancelar
                        </Button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </div>
  );
}
