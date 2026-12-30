import { useEffect, useState } from "react";
import { supabase } from "@/lib/supabaseClient";
import { getEdgeFunctionUrl } from "@/lib/supabaseHelpers";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";


import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Plus, RefreshCw, Trash2, QrCode, Send, Star, Loader2, CheckCircle2, XCircle, Route, Bot, Smartphone, Ban, Settings, type LucideIcon } from "lucide-react";
import { toast } from "sonner";
import { WHATSAPP_PROVIDERS, providerLabel, type WhatsappProviderId } from "./providers";
import { InstanceConfigDialog } from "./InstanceConfigDialog";

type Pref = "auto" | "flow_only" | "direct_only" | "disabled";
type ActiveChannel = "flow" | "direct" | "none";


interface CompanyChannelRow {
  whatsapp_channel_preference: Pref | null;
}

interface QrPayload {
  qr_code?: string;
  base64?: string;
  qrcode?: QrPayload | string | null;
  data?: QrPayload;
  image?: string;
  pairing_code?: string | null;
  pairing_code_error?: PairingCodeError | null;
}

interface PairingCodeError {
  code?: string;
  message?: string;
}

type ConnectMethod = "qr" | "code";

interface ActionResult {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
}

interface InstanceRow {
  id: string;
  instance_name: string;
  friendly_name: string | null;
  provider: WhatsappProviderId;
  display_index: number | null;
  api_key_prefix: string | null;
  connected_number: string | null;
  status: string;
  is_default: boolean;
  channel_preference: Pref;
  last_synced_at: string | null;
  has_instance_key: boolean;
}

interface PlanLimits {
  plan_tier: string;
  max_connections: number | null;
  max_messages_month: number | null;
  current_connections: number;
  current_messages_month: number;
  connections_allowed: boolean;
  messages_allowed: boolean;
}

const preferenceLabels: Record<Pref, string> = {
  auto: "Automático",
  flow_only: "Via Chatbot Zailom",
  direct_only: "API WhatsApp direta",
  disabled: "Pausado",
};

const routeLabels: Record<ActiveChannel, string> = {
  flow: "Booking → Chatbot Zailom → WhatsApp",
  direct: "Booking → API WhatsApp → WhatsApp",
  none: "Nenhuma rota ativa",
};

function isPref(value: unknown): value is Pref {
  return value === "auto" || value === "flow_only" || value === "direct_only" || value === "disabled";
}

function isActiveChannel(value: unknown): value is ActiveChannel {
  return value === "flow" || value === "direct" || value === "none";
}

const statusBadge = (s: string) => {
  if (s === "connected")   return <Badge><CheckCircle2 className="h-3 w-3 mr-1" />Conectada</Badge>;
  if (s === "qrcode")      return <Badge variant="secondary"><QrCode className="h-3 w-3 mr-1" />Aguardando QR</Badge>;
  if (s === "connecting")  return <Badge variant="secondary"><Loader2 className="h-3 w-3 mr-1 animate-spin" />Conectando</Badge>;
  if (s === "disconnected")return <Badge variant="destructive"><XCircle className="h-3 w-3 mr-1" />Desconectada</Badge>;
  return <Badge variant="secondary">Desconhecida</Badge>;
};

const fmtLimit = (max: number | null, current: number) =>
  max === null ? `${current} / ilimitado` : `${current} / ${max}`;

// Só imagem de QR de verdade. O campo `code` cru é o payload do QR
// ("2@..."): nunca é imagem nem código de pareamento, então nem é lido aqui.
function toQrImageSrc(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("data:image/")) return trimmed;
    if (trimmed.length >= 100 && /^[A-Za-z0-9+/=\s]+$/.test(trimmed)) {
      return `data:image/png;base64,${trimmed}`;
    }
    return null;
  }

  if (!value || typeof value !== "object") return null;

  const payload = value as QrPayload;
  return (
    toQrImageSrc(payload.qr_code) ??
    toQrImageSrc(payload.base64) ??
    toQrImageSrc(payload.image) ??
    toQrImageSrc(payload.qrcode) ??
    toQrImageSrc(payload.data)
  );
}

// Código de pareamento do WhatsApp: exatamente 8 caracteres alfanuméricos,
// exibido como XXXX-XXXX. Qualquer outra coisa é descartada.
function formatPairingCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/[\s-]/g, "").toUpperCase();
  if (!/^[A-Z0-9]{8}$/.test(normalized)) return null;
  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
}

function pairingErrorMessage(error: PairingCodeError | null | undefined): string | null {
  if (!error) return null;
  switch (error.code) {
    case "pairing_code_not_returned":
      return "O WhatsApp não devolveu um código para esse número. Confira o número (com DDI e DDD) e tente gerar de novo, ou conecte pelo QR Code.";
    case "pairing_code_invalid_format":
      return "O código retornado veio em formato inválido e foi descartado. Tente gerar de novo ou conecte pelo QR Code.";
    case "pairing_code_upstream_error":
      return "Não foi possível gerar o código para esse número agora. Confira se o número tem WhatsApp, tente de novo ou conecte pelo QR Code.";
    case "invalid_pairing_number":
      return "Informe o número do WhatsApp com DDI e DDD (ex.: 5511999999999).";
    default:
      return error.message ?? "Não foi possível gerar o código de conexão. Tente de novo ou conecte pelo QR Code.";
  }
}

function pairingDigits(value: string): string {
  return value.replace(/\D/g, "");
}

function isValidPairingNumber(value: string): boolean {
  const digits = pairingDigits(value);
  return digits.length >= 10 && digits.length <= 15;
}

export function InstancesList({ companyId }: { companyId: string }) {
  const [rows, setRows] = useState<InstanceRow[]>([]);
  const [preference, setPreference] = useState<Pref>("auto");
  const [activeChannel, setActiveChannel] = useState<ActiveChannel>("none");
  const [limits, setLimits] = useState<PlanLimits | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [routingSaving, setRoutingSaving] = useState(false);
  const [qrOpen, setQrOpen] = useState<{ id: string; name: string } | null>(null);
  const [qrData, setQrData] = useState<QrPayload | null>(null);
  const [qrLoading, setQrLoading] = useState(false);
  const [qrConnected, setQrConnected] = useState(false);
  const [connectMethod, setConnectMethod] = useState<ConnectMethod>("qr");
  const [pairingPhone, setPairingPhone] = useState("");
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [pairingLoading, setPairingLoading] = useState(false);
  const [testOpen, setTestOpen] = useState<InstanceRow | null>(null);
  const [testTo, setTestTo] = useState("");
  const [configOpen, setConfigOpen] = useState<InstanceRow | null>(null);

  // create dialog state
  const [newOpen, setNewOpen] = useState(false);
  const [newProvider, setNewProvider] = useState<WhatsappProviderId>("evolution");
  const [newFriendly, setNewFriendly] = useState("");
  const [newPref, setNewPref] = useState<Pref>("auto");
  const [newMethod, setNewMethod] = useState<ConnectMethod>("qr");
  const [newPhone, setNewPhone] = useState("");


  const call = async (body: Record<string, unknown>): Promise<ActionResult> => {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await fetch(getEdgeFunctionUrl("whatsapp-integration"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session?.access_token ?? ""}`,
      },
      body: JSON.stringify({ company_id: companyId, ...body }),
    });
    const parsed = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body: parsed as Record<string, unknown> };
  };

  const load = async (silent = false) => {
    if (!silent) setLoading(true);
    const [{ data: instances }, { data: company }, { data: channel }, limitsRes] = await Promise.all([
      supabase.from("whatsapp_instances_public")
        .select("*").eq("company_id", companyId).order("created_at", { ascending: false }),
      supabase.from("companies").select("whatsapp_channel_preference").eq("id", companyId).maybeSingle(),
      supabase.rpc("resolve_whatsapp_channel", { p_company: companyId }),
      supabase.rpc("whatsapp_get_plan_limits", { p_company: companyId }),
    ]);
    const companyRow = company as CompanyChannelRow | null;
    setRows((instances as InstanceRow[] | null) ?? []);
    setPreference(isPref(companyRow?.whatsapp_channel_preference) ? companyRow.whatsapp_channel_preference : "auto");
    setActiveChannel(isActiveChannel(channel) ? channel : "none");
    setLimits((limitsRes.data as PlanLimits | null) ?? null);
    if (!silent) setLoading(false);
  };
  useEffect(() => {
    let cancelled = false;
    (async () => {
      await load();
      if (cancelled) return;
      // Reconcile with the shared service when the panel opens.
      await call({ action: "refresh-status" }).catch(() => undefined);
      if (!cancelled) await load(true);
    })();

    // Keep both panels aligned while the Booking screen remains open. This
    // also imports Flow-created instances and removes records deleted in Flow.
    const timer = window.setInterval(async () => {
      if (cancelled) return;
      await call({ action: "refresh-status" }).catch(() => undefined);
      if (!cancelled) await load(true);
    }, 30_000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [companyId]);

  const saveRouting = async (value: Pref) => {
    setRoutingSaving(true);
    const r = await call({ action: "set-channel-preference", preference: value });
    setRoutingSaving(false);
    if (!r.ok) return toast.error(String(r.body.message ?? r.body.error ?? "Erro ao salvar rota"));
    setPreference(value);
    toast.success("Rota WhatsApp atualizada");
    load();
  };

  const setInstancePref = async (id: string, value: Pref) => {
    const r = await call({ action: "set-instance-channel-preference", instance_id: id, preference: value });
    if (!r.ok) return toast.error(String(r.body.message ?? r.body.error ?? "Erro ao salvar"));
    toast.success("Rota da conexão atualizada");
    load();
  };

  const refresh = async (id?: string) => {
    setBusy(true);
    const r = await call({ action: "refresh-status", instance_id: id });
    setBusy(false);
    if (!r.ok) return toast.error(String(r.body.error ?? "Falha ao sincronizar"));
    const total = typeof r.body?.total === "number" ? r.body.total : (r.body?.updated ?? 0);
    const errors = Array.isArray(r.body?.errors) ? (r.body.errors as string[]) : [];
    if (errors.length > 0) {
      toast.warning(`Sincronizadas ${total} conexão(ões), com aviso: ${errors.join("; ")}`);
    } else {
      toast.success(`Sincronizadas ${total} conexão(ões)`);
    }
    load();
  };

  const remove = async (id: string) => {
    if (!confirm("Excluir esta conexão? Isso também remove do painel da API WhatsApp.")) return;
    setBusy(true);
    const r = await call({ action: "delete-instance", instance_id: id });
    setBusy(false);
    if (!r.ok) return toast.error(String(r.body.message ?? r.body.error ?? "Falha ao excluir"));
    if (r.body.warning) toast.warning(String(r.body.warning));
    else toast.success("Conexão excluída");
    load();
  };

  const setDefault = async (id: string) => {
    setBusy(true);
    await call({ action: "set-default-instance", instance_id: id });
    setBusy(false);
    load();
  };

  const applyConnectBody = (body: Record<string, unknown>) => {
    setQrData((body.qrcode as QrPayload | undefined) ?? (body as QrPayload));
    setPairingCode(formatPairingCode(body.pairing_code));
    setPairingError(pairingErrorMessage(body.pairing_code_error as PairingCodeError | null | undefined));
  };

  const fetchQr = async (id: string) => {
    setQrLoading(true);
    const r = await call({ action: "get-qrcode", instance_id: id });
    setQrLoading(false);
    if (!r.ok) return toast.error(String(r.body.message ?? r.body.error ?? "Falha ao obter QR"));
    applyConnectBody(r.body);
  };

  const openQr = (row: InstanceRow) => {
    const displayName = row.friendly_name ?? row.instance_name;
    setQrOpen({ id: row.id, name: displayName });
    setQrData(null); setQrConnected(false); setPairingPhone("");
    setConnectMethod("qr"); setPairingCode(null); setPairingError(null);
    // NÃO chamar connect ao abrir (nem sem número): o código de pareamento só
    // nasce se o número for no primeiro connect de um socket novo — igual ao
    // Flow, que abre na escolha do método. Connect de QR ao abrir colocava a
    // instância em modo QR e o connect com número depois voltava sem código
    // ("WhatsApp não devolveu código"). O QR é gerado ao tocar em QR Code.
  };

  const requestPairingCode = async () => {
    if (!qrOpen || pairingLoading) return;
    if (!isValidPairingNumber(pairingPhone)) {
      setPairingError("Informe o número do WhatsApp com DDI e DDD (ex.: 5511999999999).");
      return;
    }
    setPairingLoading(true); setPairingError(null); setPairingCode(null);
    const r = await call({
      action: "get-qrcode",
      instance_id: qrOpen.id,
      number: pairingDigits(pairingPhone),
    });
    setPairingLoading(false);
    if (!r.ok) {
      setPairingError(pairingErrorMessage({
        code: typeof r.body.error === "string" ? r.body.error : undefined,
        message: typeof r.body.message === "string" ? r.body.message : undefined,
      }) ?? "Falha ao gerar o código de conexão.");
      return;
    }
    applyConnectBody(r.body);
    if (!formatPairingCode(r.body.pairing_code) && !r.body.pairing_code_error) {
      setPairingError(pairingErrorMessage({ code: "pairing_code_not_returned" }));
    }
  };

  // Poll status while QR modal is open — detects connection and auto-closes.
  useEffect(() => {
    if (!qrOpen || qrConnected) return;
    const id = qrOpen.id;
    const interval = window.setInterval(async () => {
      const r = await call({ action: "refresh-status", instance_id: id });
      if (!r.ok) return;
      const { data } = await supabase
        .from("whatsapp_instances_public")
        .select("status,connected_number")
        .eq("id", id)
        .maybeSingle();
      const row = data as { status?: string; connected_number?: string | null } | null;
      if (row?.status === "connected") {
        setQrConnected(true);
        load();
        window.setTimeout(() => setQrOpen(null), 2000);
      }
    }, 3000);
    return () => window.clearInterval(interval);
  }, [qrOpen, qrConnected]);

  const submitCreate = async () => {
    if (!newFriendly.trim()) return toast.error("Informe o nome desta conexão");
    if (newMethod === "code" && !isValidPairingNumber(newPhone)) {
      return toast.error("Informe o número do WhatsApp com DDI e DDD (ex.: 5511999999999) para conectar com código.");
    }
    setBusy(true);
    const r = await call({
      action: "create-instance",
      provider: newProvider,
      friendly_name: newFriendly.trim(),
      channel_preference: newPref,
      ...(newMethod === "code" ? { number: pairingDigits(newPhone) } : {}),
    });
    setBusy(false);
    if (!r.ok) return toast.error(String(r.body.message ?? r.body.error ?? "Falha"));
    const createdId = typeof r.body.instance_id === "string" ? r.body.instance_id : null;
    if (createdId && newPref !== "auto") {
      await call({ action: "set-instance-channel-preference", instance_id: createdId, preference: newPref });
    }
    toast.success("Conexão criada!");
    const createdName = newFriendly.trim();
    const method = newMethod;
    const phone = newPhone;
    setNewOpen(false); setNewFriendly(""); setNewPref("auto"); setNewMethod("qr"); setNewPhone("");
    load();
    // Abre direto a tela de conectar no método escolhido (QR ou código).
    if (createdId) {
      setQrOpen({ id: createdId, name: createdName });
      setQrConnected(false);
      setConnectMethod(method);
      setPairingPhone(method === "code" ? phone : "");
      applyConnectBody(r.body);
      if (method === "qr" && !toQrImageSrc(r.body.qrcode ?? r.body)) {
        setQrData(null);
        await fetchQr(createdId);
      }
      if (method === "code" && !formatPairingCode(r.body.pairing_code) && !r.body.pairing_code_error) {
        setPairingError(pairingErrorMessage({ code: "pairing_code_not_returned" }));
      }
    }
  };



  const submitTest = async () => {
    if (!testOpen || !testTo.trim()) return;
    setBusy(true);
    const r = await call({ action: "send-test", instance_id: testOpen.id, to: testTo.trim() });
    setBusy(false);
    if (!r.ok) return toast.error(String(r.body.error ?? "Falha ao enviar"));
    toast.success("Mensagem de teste enviada!");
    setTestOpen(null); setTestTo("");
  };

  const qrBase64 = toQrImageSrc(qrData);

  const hasConnectedInstance = rows.some((row) => row.status === "connected");
  const canCreateMore = limits ? limits.connections_allowed : true;

  const routingOptions: Array<{
    value: Pref;
    title: string;
    description: string;
    icon: LucideIcon;
    disabled?: boolean;
  }> = [
    {
      value: "auto",
      title: "Automático",
      description: "Usa o Chatbot Zailom quando ativo; se não estiver, usa a API WhatsApp direta.",
      icon: Route,
      disabled: rows.length === 0,
    },
    {
      value: "flow_only",
      title: "Somente Chatbot Zailom",
      description: "As mensagens saem exclusivamente pelo Chatbot Zailom.",
      icon: Bot,
    },
    {
      value: "direct_only",
      title: "Somente API WhatsApp",
      description: "As mensagens saem diretamente pela conexão padrão da API WhatsApp.",
      icon: Smartphone,
      disabled: !hasConnectedInstance,
    },
    {
      value: "disabled",
      title: "Pausar WhatsApp",
      description: "Nenhuma notificação WhatsApp será enviada pelo Booking.",
      icon: Ban,
    },
  ];

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 space-y-0 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <CardTitle>Conexões</CardTitle>
          <CardDescription>
            Todas as conexões de API WhatsApp vinculadas a esta empresa.
            {limits && (
              <span className="ml-1">
                Plano <span className="font-medium capitalize">{limits.plan_tier}</span> — conexões: {fmtLimit(limits.max_connections, limits.current_connections)} · mensagens/mês: {fmtLimit(limits.max_messages_month, limits.current_messages_month)}.
              </span>
            )}
          </CardDescription>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row w-full sm:w-auto">
          <Button variant="outline" size="sm" onClick={() => refresh()} disabled={busy}>
            <RefreshCw className={`h-4 w-4 mr-2 ${busy ? "animate-spin" : ""}`} />Sincronizar
          </Button>
          <Dialog open={newOpen} onOpenChange={setNewOpen}>
            <DialogTrigger asChild>
              <Button size="sm" disabled={!canCreateMore}>
                <Plus className="h-4 w-4 mr-2" />Nova conexão
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-lg max-h-[90dvh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle>Adicionar conexão</DialogTitle>
                <DialogDescription>Escolha o tipo de API e crie uma nova conexão.</DialogDescription>
              </DialogHeader>

              <div className="space-y-2">
                <Label>Tipo de API</Label>
                <Select value={newProvider} onValueChange={(v) => setNewProvider(v as WhatsappProviderId)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {WHATSAPP_PROVIDERS.map((p) => (
                      <SelectItem key={p.id} value={p.id} disabled={!p.enabled}>
                        <span className="flex items-center gap-2">
                          {p.label}
                          {!p.enabled && <Badge variant="secondary" className="text-[10px]">Em breve</Badge>}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-3">
                <p className="text-xs text-muted-foreground">A conexão será criada automaticamente no painel global da API WhatsApp.</p>
                <div className="space-y-2">
                  <Label>Nome desta conexão</Label>
                  <Input value={newFriendly} onChange={(e) => setNewFriendly(e.target.value)} placeholder="ex: recepcao, whatsapp-principal" />
                  <p className="text-[11px] text-muted-foreground">Só você vê esse nome. Escolha algo curto e único.</p>
                </div>
              </div>


              <div className="space-y-2">
                <Label>Como conectar</Label>
                <div className="grid grid-cols-2 gap-2">
                  <Button type="button" variant={newMethod === "qr" ? "default" : "outline"}
                    className="h-auto min-h-11 whitespace-normal py-2" onClick={() => setNewMethod("qr")}>
                    <QrCode className="h-4 w-4 mr-2 shrink-0" />QR Code
                  </Button>
                  <Button type="button" variant={newMethod === "code" ? "default" : "outline"}
                    className="h-auto min-h-11 whitespace-normal py-2" onClick={() => setNewMethod("code")}>
                    <Smartphone className="h-4 w-4 mr-2 shrink-0" />Número com código
                  </Button>
                </div>
                {newMethod === "code" ? (
                  <div className="space-y-2 pt-1">
                    <Label>Número do WhatsApp (com DDI e DDD)</Label>
                    <Input type="tel" inputMode="tel" autoComplete="tel" value={newPhone}
                      onChange={(e) => setNewPhone(e.target.value)} placeholder="ex: 5511999999999" />
                    <p className="text-[11px] text-muted-foreground">
                      Vamos gerar um código para digitar no celular, sem precisar escanear QR Code.
                    </p>
                  </div>
                ) : (
                  <p className="text-[11px] text-muted-foreground">Você escaneia o QR Code com outro aparelho.</p>
                )}
              </div>

              <div className="space-y-2">
                <Label>Rota de comunicação</Label>
                <Select value={newPref} onValueChange={(v) => setNewPref(v as Pref)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">Automática — usa Chatbot Zailom se ativo, senão API WhatsApp</SelectItem>
                    <SelectItem value="flow_only">Somente Chatbot Zailom</SelectItem>
                    <SelectItem value="direct_only">Somente API WhatsApp (direto)</SelectItem>
                    <SelectItem value="disabled">Pausada — não envia por esta conexão</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-muted-foreground">Define como esta conexão específica envia mensagens. Você pode alterar depois.</p>
              </div>

              <DialogFooter>
                <Button onClick={submitCreate} disabled={busy}>
                  {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                  Salvar
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        <div>

        {loading ? (
          <Loader2 className="h-5 w-5 animate-spin" />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhuma conexão cadastrada.</p>
        ) : (
          <div className="space-y-2">
            {rows.map((r) => {
              const displayName = r.friendly_name ?? r.instance_name;
              return (
                <div key={r.id} className="flex flex-col gap-3 rounded-md border p-3 md:flex-row md:items-center md:justify-between">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{displayName}</span>
                      <Badge variant="outline" className="text-[11px]">{providerLabel(r.provider)}</Badge>
                      {r.is_default && <Badge variant="outline"><Star className="h-3 w-3 mr-1" />Padrão</Badge>}
                      {statusBadge(r.status)}
                    </div>
                    <div className="text-xs text-muted-foreground mt-1">
                      {r.connected_number ? `📱 ${r.connected_number}` : "Sem número conectado"}
                      {r.api_key_prefix && ` · key ${r.api_key_prefix}…`}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Select value={r.channel_preference} onValueChange={(v) => setInstancePref(r.id, v as Pref)}>
                      <SelectTrigger className="h-8 w-[170px] text-xs"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="auto">Rota: Automática</SelectItem>
                        <SelectItem value="flow_only">Rota: Chatbot Zailom</SelectItem>
                        <SelectItem value="direct_only">Rota: API WhatsApp</SelectItem>
                        <SelectItem value="disabled">Rota: Pausada</SelectItem>
                      </SelectContent>
                    </Select>
                    <div className="flex gap-1">
                      <Button size="icon" variant="ghost" title="Conectar (QR Code ou código)" aria-label="Conectar (QR Code ou código)" onClick={() => openQr(r)}>
                        <QrCode className="h-4 w-4" />
                      </Button>
                      <Button size="icon" variant="ghost" title="Sincronizar" onClick={() => refresh(r.id)} disabled={busy}>
                        <RefreshCw className="h-4 w-4" />
                      </Button>
                      <Button size="icon" variant="ghost" title="Teste" onClick={() => setTestOpen(r)}>
                        <Send className="h-4 w-4" />
                      </Button>
                      <Button size="icon" variant="ghost" title="Configurações" onClick={() => setConfigOpen(r)}>
                        <Settings className="h-4 w-4" />
                      </Button>
                      {!r.is_default && (
                        <Button size="icon" variant="ghost" title="Definir padrão" onClick={() => setDefault(r.id)}>
                          <Star className="h-4 w-4" />
                        </Button>
                      )}
                      <Button size="icon" variant="ghost" title="Excluir" onClick={() => remove(r.id)} disabled={busy}>
                        <Trash2 className="h-4 w-4 text-destructive" />
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        </div>
      </CardContent>

      {/* Connect dialog: QR Code ou número com código */}
      <Dialog open={!!qrOpen} onOpenChange={(o) => !o && setQrOpen(null)}>
        <DialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-md max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Conectar — {qrOpen?.name}</DialogTitle>
            <DialogDescription>Escolha como conectar esta conexão ao WhatsApp.</DialogDescription>
          </DialogHeader>

          {qrConnected ? (
            <div className="flex flex-col items-center justify-center gap-3 py-4">
              <div className="flex h-24 w-24 items-center justify-center rounded-full bg-green-500/10">
                <CheckCircle2 className="h-16 w-16 text-green-500" />
              </div>
              <p className="text-sm font-medium text-green-600">Conectado com sucesso!</p>
              <p className="text-xs text-muted-foreground">Fechando…</p>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-2">
                <Button type="button" variant={connectMethod === "qr" ? "default" : "outline"}
                  className="h-auto min-h-11 whitespace-normal py-2"
                  onClick={() => { setConnectMethod("qr"); if (!qrBase64 && qrOpen) fetchQr(qrOpen.id); }}>
                  <QrCode className="h-4 w-4 mr-2 shrink-0" />QR Code
                </Button>
                <Button type="button" variant={connectMethod === "code" ? "default" : "outline"}
                  className="h-auto min-h-11 whitespace-normal py-2"
                  onClick={() => setConnectMethod("code")}>
                  <Smartphone className="h-4 w-4 mr-2 shrink-0" />Número com código
                </Button>
              </div>

              {connectMethod === "qr" ? (
                <div className="flex flex-col items-center justify-center gap-3 py-2">
                  <p className="text-center text-sm text-muted-foreground">
                    Abra o WhatsApp &gt; Dispositivos conectados &gt; Conectar dispositivo e aponte para o QR Code.
                  </p>
                  {qrLoading ? (
                    <Loader2 className="h-8 w-8 animate-spin" />
                  ) : qrBase64 ? (
                    <>
                      <img src={qrBase64} alt="QR Code" className="h-64 w-64 max-w-full" />
                      <p className="text-xs text-muted-foreground flex items-center gap-2">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        Aguardando leitura…
                      </p>
                    </>
                  ) : (
                    <>
                      <p className="text-sm text-muted-foreground text-center">
                        Toque em Gerar QR Code para conectar pela câmera, ou use o número com código.
                      </p>
                      <Button variant="outline" onClick={() => qrOpen && fetchQr(qrOpen.id)} disabled={qrLoading}>
                        <RefreshCw className="h-4 w-4 mr-2" />Gerar QR Code
                      </Button>
                    </>
                  )}
                </div>
              ) : (
                <div className="space-y-3 py-2">
                  <div className="space-y-2">
                    <Label>Número do WhatsApp (com DDI e DDD)</Label>
                    <Input type="tel" inputMode="tel" autoComplete="tel" value={pairingPhone}
                      onChange={(e) => setPairingPhone(e.target.value)} placeholder="ex: 5511999999999" />
                  </div>
                  <Button className="w-full min-h-11" onClick={requestPairingCode} disabled={pairingLoading}>
                    {pairingLoading && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                    {pairingCode ? "Gerar novo código" : "Gerar código"}
                  </Button>

                  {pairingError && (
                    <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                      {pairingError}
                    </p>
                  )}

                  {pairingCode && (
                    <div className="space-y-3 text-center">
                      <p className="font-mono text-4xl font-bold tracking-[0.2em] break-all" aria-label={`Código de conexão ${pairingCode}`}>
                        {pairingCode}
                      </p>
                      <ol className="space-y-1 text-left text-sm text-muted-foreground list-decimal pl-5">
                        <li>Abra o WhatsApp no celular desse número.</li>
                        <li>Toque em <span className="font-medium text-foreground">Dispositivos conectados</span>.</li>
                        <li>Toque em <span className="font-medium text-foreground">Conectar dispositivo</span>.</li>
                        <li>Toque em <span className="font-medium text-foreground">Conectar com número de telefone</span>.</li>
                        <li>Digite o código acima.</li>
                      </ol>
                      <p className="text-xs text-muted-foreground flex items-center justify-center gap-2">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        Aguardando você digitar o código…
                      </p>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
          <DialogFooter>
            <Button variant="outline" className="w-full sm:w-auto" onClick={() => qrOpen && refresh(qrOpen.id)}>
              <RefreshCw className="h-4 w-4 mr-2" />Verificar status
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Send test dialog */}
      <Dialog open={!!testOpen} onOpenChange={(o) => !o && setTestOpen(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Enviar teste — {testOpen?.friendly_name ?? testOpen?.instance_name}</DialogTitle>
            <DialogDescription>Envia "Teste de conexão…" para o número informado.</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label>Número (com DDI, ex: 5511999999999)</Label>
            <Input value={testTo} onChange={(e) => setTestTo(e.target.value)} />
          </div>
          <DialogFooter>
            <Button onClick={submitTest} disabled={busy}>
              {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Enviar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {configOpen && (
        <InstanceConfigDialog
          open={!!configOpen}
          onOpenChange={(o) => !o && setConfigOpen(null)}
          companyId={companyId}
          instanceId={configOpen.id}
          instanceName={configOpen.instance_name}
          displayName={configOpen.friendly_name ?? configOpen.instance_name}
          onChanged={load}
        />
      )}
    </Card>
  );
}
