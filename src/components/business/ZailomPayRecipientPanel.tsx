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
  const [recipientId, setRecipientId] = useState<string | null>(null);
  const [form, setForm] = useState({
    name: "",
    document: "",
    email: "",
    phone: "",
    pix_key: "",
    pix_key_type: "",
  });
  const [balance, setBalance] = useState<{ available: number; pending: number } | null>(null);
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
  const approved = kycStatus === "approved";
  const withdrawAllowed = canWithdraw ?? canManage;
  const meta = KYC_META[kycStatus] ?? KYC_META.pending;
  const documentDigits = form.document.replace(/\D/g, "");
  const recipientType = documentDigits.length === 14 ? "company" : "individual";

  const load = useCallback(async () => {
    if (!ownerId) return;
    setLoading(true);
    const { data, error } = await (supabase as any)
      .from(table)
      .select(
        `zailom_pay_participant_id, zailom_pay_recipient_id, zailom_pay_kyc_status, recipient_name, recipient_document, recipient_email, recipient_phone, ${pixColumn}, ${pixTypeColumn}`,
      )
      .eq(ownerColumn, ownerId)
      .maybeSingle();
    if (!error && data) {
      setParticipantId(data.zailom_pay_participant_id || null);
      setRecipientId(data.zailom_pay_recipient_id || null);
      setKycStatus(data.zailom_pay_kyc_status || "not_registered");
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
          if (payload?.error) message = String(payload.error);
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

  const register = () =>
    run("register", async () => {
      const data = await invoke("register", {
        name: form.name,
        document: form.document,
        email: form.email,
        phone: form.phone || null,
        type: recipientType,
        pix_key: form.pix_key,
        pix_key_type: form.pix_key_type || null,
      });
      setParticipantId(data.recipient?.participant_id ?? null);
      setRecipientId(data.recipient?.recipient_id ?? null);
      setKycStatus(data.recipient?.kyc_status ?? "pending");
      if (!data.recipient?.recipient_id) {
        toast({
          title: "Cadastro ainda não criado no Zailom Pay",
          description: "Confira nome, CPF/CNPJ, e-mail e chave PIX do mesmo titular. O sistema tentará novamente; depois toque em Atualizar status.",
          variant: "destructive",
        });
      } else {
        toast({ title: "Cadastro enviado ao Zailom Pay" });
      }
      if (data.kyc_url) window.open(data.kyc_url, "_blank", "noopener,noreferrer");
      await load();
    });

  const refreshStatus = () =>
    run("status", async () => {
      const data = await invoke("status");
      setParticipantId(data.recipient?.participant_id ?? participantId);
      setRecipientId(data.recipient?.recipient_id ?? recipientId);
      setKycStatus(data.recipient?.kyc_status ?? kycStatus);
      toast({ title: "Status atualizado" });
    });

  const openKycLink = () =>
    run("kyc_link", async () => {
      const data = await invoke("kyc_link");
      if (data.kyc_url) window.open(data.kyc_url, "_blank", "noopener,noreferrer");
    });

  const loadBalance = () =>
    run("balance", async () => {
      const [bal, list] = await Promise.all([invoke("balance"), invoke("withdrawals")]);
      setBalance(bal.balance);
      setWithdrawals(list.withdrawals ?? []);
    });

  const withdraw = () =>
    run("withdraw", async () => {
      const amount = Number(String(withdrawAmount).replace(",", "."));
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new Error("Informe um valor de saque maior que zero.");
      }
      if (maxWithdrawAmount != null && amount > maxWithdrawAmount) {
        throw new Error(
          `Saque acima do disponível: ${brl(maxWithdrawAmount)} já descontadas as reservas (salários, custos e valores com destinação). Valor reservado não saca.`,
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
      const [bal, list] = await Promise.all([invoke("balance"), invoke("withdrawals")]);
      setBalance(bal.balance);
      setWithdrawals(list.withdrawals ?? []);
    });

  const cancelWithdrawal = (id: string) =>
    run(`cancel-${id}`, async () => {
      await invoke("cancel_withdrawal", { withdrawal_id: id });
      toast({ title: "Saque cancelado" });
      const [bal, list] = await Promise.all([invoke("balance"), invoke("withdrawals")]);
      setBalance(bal.balance);
      setWithdrawals(list.withdrawals ?? []);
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
        <Badge variant={meta.variant} className="text-[10px]">{meta.label}</Badge>
      </div>
      <p className="text-xs text-muted-foreground">
        {participantId && !recipientId && !approved ? "Cadastro ainda não criado no provedor: confira os dados do titular e toque em Atualizar cadastro. O link de verificação só existe depois que o recebedor é criado." : meta.help} O cliente paga pelo Zailom Pay, a divisão cai no saldo de quem tem cadastro
        aprovado e o saque sai por PIX para chave do mesmo titular. Dados bancários adicionais,
        quando exigidos, são concluídos na página de verificação.
      </p>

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
          <Input value={form.name} onChange={set("name")} disabled={!canManage || !!busy}
            placeholder={scope === "company" ? "Nome da empresa ou do titular" : "Seu nome completo"} className="mt-1" />
        </div>
        <div>
          <Label>CPF ou CNPJ do titular</Label>
          <Input value={form.document} onChange={set("document")} disabled={!canManage || !!busy}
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
          <Input value={form.email} onChange={set("email")} disabled={!canManage || !!busy}
            type="email" placeholder="email@exemplo.com" className="mt-1" />
        </div>
        <div>
          <Label>Telefone (opcional)</Label>
          <Input value={form.phone} onChange={set("phone")} disabled={!canManage || !!busy}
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
            }} disabled={!canManage || !!busy}
            placeholder="CPF, CNPJ, e-mail, telefone ou aleatória" className="mt-1" />
        </div>
        <div>
          <Label>Tipo da chave PIX</Label>
          <Select value={form.pix_key_type || undefined}
            onValueChange={(v) => setForm({ ...form, pix_key_type: v })}
            disabled={!canManage || !!busy}>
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
          <Button onClick={register} disabled={!!busy}>
            {busy === "register" && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
            {busy === "register" ? "Enviando..." : participantId ? "Atualizar cadastro no Zailom Pay" : "Cadastrar no Zailom Pay"}
          </Button>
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
        ) : !approved ? (
          <p className="text-xs text-muted-foreground">
            {recipientId ? "Saque bloqueado até a verificação de identidade ser aprovada. Conclua a verificação e toque em Atualizar status." : "Saque bloqueado: o cadastro ainda não foi criado no provedor. Confira os dados e atualize o cadastro."}
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-end gap-2">
              <div>
                <Label>Valor do saque (R$)</Label>
                <Input value={withdrawAmount} inputMode="decimal"
                  onChange={(e) => { setWithdrawAmount(e.target.value); withdrawKeyRef.current = null; }}
                  placeholder="0,00" className="mt-1 w-36" disabled={!canManage || !!busy} />
              </div>
              <Button variant="outline" onClick={loadBalance} disabled={!!busy}>
                {busy === "balance" ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <RefreshCw className="w-4 h-4 mr-2" />}
                Consultar saldo
              </Button>
              {withdrawAllowed && (
                <Button onClick={withdraw} disabled={!!busy || (maxWithdrawAmount != null && maxWithdrawAmount <= 0)}>
                  {busy === "withdraw" && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                  {busy === "withdraw" ? "Pedindo saque..." : "Pedir saque PIX"}
                </Button>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              PIX é só a saída: o cliente paga pelo Zailom Pay, a divisão credita esta carteira e
              o saque vai para a chave PIX cadastrada, do mesmo titular do CPF/CNPJ aprovado.
              {maxWithdrawAmount != null &&
                ` Disponível para saque agora: ${brl(Math.max(0, maxWithdrawAmount))}, já descontadas as reservas.`}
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
