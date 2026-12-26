import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { supabase } from "@/lib/supabaseClient";
import { useAuth } from "@/contexts/AuthContext";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { loadCompanyBySlug, invokeCompanyEmail } from "@/lib/companyEmail";
import { Mail } from "lucide-react";

export default function AutomacoesEmailMarketing() {
  const { slug } = useParams(); const { user } = useAuth(); const { toast } = useToast();
  const [company, setCompany] = useState<any>(null);
  const [campaigns, setCampaigns] = useState<any[]>([]);
  const [optins, setOptins] = useState(0);
  const [form, setForm] = useState({ name: "", subject: "", body: "" });
  const [newOptin, setNewOptin] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { loadCompanyBySlug(slug).then(setCompany); }, [slug]);
  const load = async () => { if (!company) return;
    const { data } = await supabase.from("email_campaigns").select("*").eq("company_id", company.id).order("created_at", { ascending: false });
    setCampaigns(data ?? []);
    const { count } = await supabase.from("email_optins").select("*", { count: "exact", head: true }).eq("company_id", company.id).eq("opted_in", true);
    setOptins(count ?? 0);
  };
  useEffect(() => { load(); }, [company]);
  const create = async () => { if (!company || busy) return; setBusy(true);
    const { error } = await supabase.from("email_campaigns").insert({ ...form, company_id: company.id });
    setBusy(false);
    if (error) toast({ title: "Nao criou", description: error.message, variant: "destructive" });
    else { setForm({ name: "", subject: "", body: "" }); load(); }
  };
  const send = async (id: string) => { if (!company || busy) return;
    if (!confirm(`Enviar para ${optins} pessoa(s) que aceitaram marketing? Quem nao aceitou nao recebe.`)) return;
    setBusy(true);
    try { const r: any = await invokeCompanyEmail({ action: "send_campaign", company_id: company.id, campaign_id: id });
      toast({ title: "Campanha enviada", description: `${r.sent} enviado(s)${r.blocked ? `, ${r.blocked} barrado(s) pela cota` : ""}.` }); load();
    } catch (e: any) { toast({ title: "Nao enviou", description: e.message, variant: "destructive" }); }
    setBusy(false);
  };
  const addOptin = async () => { if (!company || !newOptin.includes("@")) return;
    const { error } = await supabase.from("email_optins").upsert(
      { company_id: company.id, email: newOptin.trim().toLowerCase(), opted_in: true, source: "manual", updated_at: new Date().toISOString() });
    if (error) toast({ title: "Nao adicionou", description: error.message, variant: "destructive" });
    else { setNewOptin(""); load(); }
  };
  return (
    <BusinessLayout companySlug={slug!} companyName={company?.name ?? ""} companyId={company?.id} userRole="owner" currentUser={user}>
      <div className="p-4 sm:p-6 space-y-4 max-w-3xl">
        <h1 className="text-2xl font-bold flex items-center gap-2"><Mail className="h-6 w-6" /> E-mail Marketing</h1>
        <p className="text-muted-foreground">So recebe quem aceitou marketing ({optins} pessoa(s)). Todo e-mail leva link de descadastro em 1 clique.</p>
        <Card><CardHeader><CardTitle>Nova campanha</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <div><Label>Nome interno</Label><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
            <div><Label>Assunto</Label><Input value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} /></div>
            <div><Label>Mensagem</Label><Textarea rows={6} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} /></div>
            <Button onClick={create} disabled={busy || !form.name || !form.subject || !form.body}>Criar rascunho</Button>
          </CardContent></Card>
        <Card><CardHeader><CardTitle>Adicionar quem aceitou receber</CardTitle></CardHeader>
          <CardContent className="flex gap-2">
            <Input type="email" placeholder="cliente@email.com" value={newOptin} onChange={(e) => setNewOptin(e.target.value)} />
            <Button variant="outline" onClick={addOptin}>Adicionar</Button>
          </CardContent></Card>
        {campaigns.map((c) => (
          <Card key={c.id}><CardContent className="py-4 flex flex-wrap items-center justify-between gap-2">
            <div><p className="font-medium">{c.name}</p>
              <p className="text-sm text-muted-foreground">{c.subject} · {c.status === "sent" ? `enviada (${c.sent_count})` : c.status}</p></div>
            {c.status === "draft" && <Button onClick={() => send(c.id)} disabled={busy || optins === 0}>Enviar</Button>}
          </CardContent></Card>))}
      </div>
    </BusinessLayout>
  );
}
