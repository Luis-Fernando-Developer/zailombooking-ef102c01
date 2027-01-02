import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { supabase } from "@/lib/supabaseClient";
import { useAuth } from "@/contexts/AuthContext";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { loadCompanyBySlug, invokeCompanyEmail } from "@/lib/companyEmail";
import { Mail, AlertTriangle } from "lucide-react";
import { EmailAddonCard } from "@/components/business/EmailAddonCard";

export default function IntegracaoEmail() {
  const { slug } = useParams(); const { user } = useAuth(); const { toast } = useToast();
  const [company, setCompany] = useState<any>(null);
  const [form, setForm] = useState<any>({ provider_mode: "platform", provider_name: "resend", smtp_secure: true, overage_authorized: false });
  const [secret, setSecret] = useState(""); const [usage, setUsage] = useState<any[]>([]);
  const [limits, setLimits] = useState<any>(null); const [busy, setBusy] = useState(false);
  useEffect(() => { loadCompanyBySlug(slug).then(setCompany); }, [slug]);
  useEffect(() => { if (!company) return; (async () => {
    const { data: s } = await supabase.from("company_email_settings")
      .select("provider_mode,provider_name,from_name,from_email,smtp_host,smtp_port,smtp_user,smtp_secure,secret_hint,overage_authorized,email_credits,verified_at")
      .eq("company_id", company.id).maybeSingle();
    if (s) setForm(s);
    const month = new Date().toISOString().slice(0, 7) + "-01";
    const { data: u } = await supabase.from("email_usage_monthly").select("*").eq("company_id", company.id).eq("month", month);
    setUsage(u ?? []);
    const { data: addon } = await supabase.from("company_email_addons").select("tier_id,status,current_period_end").eq("company_id", company.id).maybeSingle();
    if (addon?.status === "active" && addon.tier_id) {
      const { data: tier } = await supabase.from("email_addon_tiers").select("*").eq("id", addon.tier_id).maybeSingle();
      if (tier) setLimits({ email_transactional_month: tier.transactional_month, email_marketing_month: tier.marketing_month });
    }
  })(); }, [company]);
  const used = (k: string) => usage.find((u) => u.kind === k)?.sent ?? 0;
  const pct = (k: string, l?: number) => (l ? Math.min(100, Math.round((used(k) / l) * 100)) : 0);
  const save = async () => { if (!company || busy) return; setBusy(true);
    try { await invokeCompanyEmail({ action: "save_settings", company_id: company.id, settings: { ...form, secret: secret || undefined } });
      setSecret(""); toast({ title: "Configuracao salva", description: secret ? "Credencial guardada cifrada; nao aparece mais na tela." : undefined });
    } catch (e: any) { toast({ title: "Nao salvou", description: e.message, variant: "destructive" }); } setBusy(false); };
  const test = async () => { if (!company || busy || !user?.email) return; setBusy(true);
    try { await invokeCompanyEmail({ action: "test", company_id: company.id, to: user.email });
      toast({ title: "E-mail de teste enviado", description: `Confira ${user.email}.` });
    } catch (e: any) { toast({ title: "Teste falhou", description: e.message, variant: "destructive" }); } setBusy(false); };
  return (
    <BusinessLayout companySlug={slug!} companyName={company?.name ?? ""} companyId={company?.id} userRole="owner" currentUser={user}>
      <div className="p-4 sm:p-6 space-y-6 max-w-3xl">
        <div><h1 className="text-2xl font-bold flex items-center gap-2"><Mail className="h-6 w-6" /> Integracao E-mail</h1>
          <p className="text-muted-foreground">Provedor proprio nao paga taxa nossa. Provedor Zailom e adicional opcional. E-mail so vai para cliente que optou; WhatsApp de agendamento continua obrigatorio quando configurado.</p></div>
        <Card><CardHeader><CardTitle>Uso do mes</CardTitle>
          <CardDescription>{form.provider_mode === "platform" ? "Contando na cota do adicional contratado." : "Provedor proprio: sem cota e sem taxa nossa."}</CardDescription></CardHeader>
          <CardContent className="space-y-3 text-sm">
            {([["Confirmacao/lembrete", "transactional", limits?.email_transactional_month], ["Marketing", "marketing", limits?.email_marketing_month]] as any[]).map(([label, kind, limit]) => (
              <div key={kind}><div className="flex justify-between"><span>{label}</span><span>{used(kind)}{limit ? ` / ${limit}` : ""}</span></div>
                <div className="h-2 rounded bg-muted"><div className={`h-2 rounded ${pct(kind, limit) >= 80 ? "bg-amber-500" : "bg-primary"}`} style={{ width: `${pct(kind, limit)}%` }} /></div>
                {pct(kind, limit) >= 80 && form.provider_mode === "platform" && <p className="flex items-center gap-1 text-amber-600 mt-1"><AlertTriangle className="h-4 w-4" /> Voce passou de 80% da cota.</p>}
              </div>))}
            <p className="text-muted-foreground">Pacote extra e faixas no card do adicional abaixo. Creditos: {form.email_credits ?? 0}.</p>
            <label className="flex items-center justify-between gap-3"><span>Autorizar pacote extra automatico (1000 por R$ 9,90) quando a cota acabar</span>
              <Switch checked={!!form.overage_authorized} onCheckedChange={(c) => setForm({ ...form, overage_authorized: c })} /></label>
          </CardContent></Card>
        <EmailAddonCard companyId={company?.id} />
        <Card><CardHeader><CardTitle>Provedor</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <div><Label>Quem envia</Label>
              <Select value={form.provider_mode} onValueChange={(v) => setForm({ ...form, provider_mode: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger><SelectContent>
                  <SelectItem value="platform">Provedor Zailom (adicional opcional)</SelectItem>
                  <SelectItem value="own_api">Meu provedor por chave de API (Resend/SendGrid)</SelectItem>
                  <SelectItem value="own_smtp">Meu servidor SMTP</SelectItem>
                </SelectContent></Select></div>
            <div className="grid sm:grid-cols-2 gap-4">
              <div><Label>Nome do remetente</Label><Input value={form.from_name ?? ""} onChange={(e) => setForm({ ...form, from_name: e.target.value })} /></div>
              <div><Label>E-mail remetente verificado</Label><Input value={form.from_email ?? ""} onChange={(e) => setForm({ ...form, from_email: e.target.value })} placeholder="contato@suaempresa.com.br" /></div>
            </div>
            {form.provider_mode === "own_api" && <div><Label>Provedor</Label>
              <Select value={form.provider_name ?? "resend"} onValueChange={(v) => setForm({ ...form, provider_name: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger><SelectContent>
                  <SelectItem value="resend">Resend</SelectItem><SelectItem value="sendgrid">SendGrid</SelectItem>
                </SelectContent></Select></div>}
            {form.provider_mode === "own_smtp" && <div className="grid sm:grid-cols-3 gap-4">
              <div><Label>Servidor SMTP</Label><Input value={form.smtp_host ?? ""} onChange={(e) => setForm({ ...form, smtp_host: e.target.value })} /></div>
              <div><Label>Porta</Label><Input type="number" value={form.smtp_port ?? 465} onChange={(e) => setForm({ ...form, smtp_port: Number(e.target.value) })} /></div>
              <div><Label>Usuario SMTP</Label><Input value={form.smtp_user ?? ""} onChange={(e) => setForm({ ...form, smtp_user: e.target.value })} /></div>
            </div>}
            {form.provider_mode !== "platform" && <div>
              <Label>{form.provider_mode === "own_smtp" ? "Senha SMTP" : "Chave de API"}{form.secret_hint ? ` (guardada: ${form.secret_hint})` : ""}</Label>
              <Input type="password" autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)}
                placeholder={form.secret_hint ? "Deixe vazio para manter a atual" : "Cole aqui; fica cifrada e nao volta pra tela"} /></div>}
            <div className="flex flex-wrap gap-2">
              <Button onClick={save} disabled={busy}>{busy ? "Salvando..." : "Salvar"}</Button>
              <Button variant="outline" onClick={test} disabled={busy}>Enviar teste para meu e-mail</Button>
            </div>
            {form.verified_at && <p className="text-sm text-muted-foreground">Ultimo teste aprovado em {new Date(form.verified_at).toLocaleString("pt-BR")}.</p>}
          </CardContent></Card>
      </div>
    </BusinessLayout>
  );
}
