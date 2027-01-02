import { useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { Search, Plus, Pencil, UserRound, Phone, Mail, CalendarDays, KeyRound, Trash2 } from "lucide-react";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { usePermissions } from "@/hooks/use-permissions";
import { formatCPF, cleanCPF, validateCPF } from "@/lib/cpfValidation";

export default function BusinessClients() {
  const { slug } = useParams<{ slug: string }>();
  const { toast } = useToast();
  const [company, setCompany] = useState<any>(null);
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [clients, setClients] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<any>(null);
  const [saving, setSaving] = useState(false);
  const [accessLoadingId, setAccessLoadingId] = useState<string | null>(null);
  const [deletingClientId, setDeletingClientId] = useState<string | null>(null);
  const [deletionRequests,setDeletionRequests]=useState<any[]>([]);
  const [form, setForm] = useState({ name: "", email: "", phone: "", cpf: "", birth_date: "", marketing_whatsapp_opt_in: false, email_transactional_opt_in: false, email_marketing_opt_in: false });

  useEffect(() => { load(); }, [slug]);

  async function load() {
    setLoading(true);
    try {
      const [{ data: auth }, { data: c, error: ce }] = await Promise.all([
        supabase.auth.getUser(),
        supabase.from("companies").select("id,name,slug").eq("slug", slug).single(),
      ]);
      if (!auth.user) throw new Error("Usuário não autenticado.");
      if (ce || !c) throw ce || new Error("Empresa não encontrada.");
      setCurrentUser(auth.user);
      setCompany(c);

      const { data, error } = await supabase
        .from("clients")
        .select("id,name,email,phone,cpf,birth_date,marketing_whatsapp_opt_in,marketing_whatsapp_opt_in_at,email_transactional_opt_in,email_marketing_opt_in,user_id,created_at")
        .eq("company_id", c.id)
        .order("name", { ascending: true });
      if (error) throw error;
      setClients(data || []);
      const {data:reqs}=await supabase.from("data_deletion_requests").select("*").eq("company_id",c.id).order("due_at"); setDeletionRequests(reqs||[]);
    } catch (error: any) {
      toast({ title: "Erro ao carregar clientes", description: error.message, variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }

  const { hasPermission, loading: permissionLoading, userRole } = usePermissions(company?.id, currentUser);
  const isAdmin = userRole === "owner" || userRole === "admin";
  const canCreate = isAdmin || hasPermission("clients.create");
  const canEdit = isAdmin || hasPermission("clients.edit");
  const canDelete = isAdmin || hasPermission("clients.delete");

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return clients;
    return clients.filter((client) =>
      [client.name, client.email, client.phone, client.cpf].some((value) => String(value ?? "").toLowerCase().includes(q))
    );
  }, [clients, search]);

  function openNew() {
    setEditing(null);
    setForm({ name: "", email: "", phone: "", cpf: "", birth_date: "", marketing_whatsapp_opt_in: false, email_transactional_opt_in: false, email_marketing_opt_in: false });
    setDialogOpen(true);
  }

  function openEdit(client: any) {
    setEditing(client);
    setForm({ name: client.name || "", email: client.email || "", phone: client.phone || "", cpf: client.cpf ? formatCPF(client.cpf) : "", birth_date: client.birth_date ? client.birth_date.split("-").reverse().join("/") : "", marketing_whatsapp_opt_in: Boolean(client.marketing_whatsapp_opt_in), email_transactional_opt_in: Boolean(client.email_transactional_opt_in), email_marketing_opt_in: Boolean(client.email_marketing_opt_in) });
    setDialogOpen(true);
  }

  async function save() {
    if (!company || !form.name.trim()) { toast({ title: "Informe o nome do cliente", variant: "destructive" }); return; }
    const cpf = cleanCPF(form.cpf);
    if (!cpf || !validateCPF(cpf)) { toast({ title: "CPF obrigatório", description: "Informe um CPF válido para cadastrar o cliente.", variant: "destructive" }); return; }
    let birthDate: string | null = null;
    if (form.birth_date.trim()) {
      const m = form.birth_date.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
      const d = m ? new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1])) : null;
      if (!m || !d || d.getDate() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1 || d > new Date()) { toast({ title: "Data de aniversário inválida", description: "Use o formato DD/MM/AAAA.", variant: "destructive" }); return; }
      birthDate = `${m[3]}-${m[2]}-${m[1]}`;
    }
    if (form.marketing_whatsapp_opt_in && !form.phone.trim()) { toast({ title: "Telefone necessário", description: "Para autorizar campanhas no WhatsApp, cadastre o telefone/WhatsApp do cliente.", variant: "destructive" }); return; }
    setSaving(true);
    try {
      const payload = {
        name: form.name.trim(),
        email: form.email.trim() || null,
        phone: form.phone.trim() || null,
        cpf,
        birth_date: birthDate,
        marketing_whatsapp_opt_in: form.marketing_whatsapp_opt_in,
        marketing_whatsapp_opt_in_at: form.marketing_whatsapp_opt_in ? (editing?.marketing_whatsapp_opt_in && editing?.marketing_whatsapp_opt_in_at ? editing.marketing_whatsapp_opt_in_at : new Date().toISOString()) : null,
        email_transactional_opt_in: form.email_transactional_opt_in,
        email_marketing_opt_in: form.email_marketing_opt_in,
        email_opt_in_at: (form.email_transactional_opt_in || form.email_marketing_opt_in) ? new Date().toISOString() : null,
      };
      if (editing) {
        const { error } = await supabase.from("clients").update(payload).eq("id", editing.id).eq("company_id", company.id);
        if (error) throw error;
        toast({ title: "Cliente atualizado" });
      } else {
        const { error } = await supabase.from("clients").insert({ ...payload, company_id: company.id });
        if (error) throw error;
        toast({ title: "Cliente cadastrado" });
      }
      setDialogOpen(false);
      await load();
    } catch (error: any) {
      toast({ title: "Não foi possível salvar", description: error.message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  }

  async function deleteClient(client: any) {
    if (!company || !canDelete) return;

    const confirmed = window.confirm(
      `Excluir o cliente "${client.name || "Sem nome"}"? Essa ação não pode ser desfeita. Clientes com agendamentos vinculados não podem ser excluídos para preservar o histórico.`
    );
    if (!confirmed) return;

    setDeletingClientId(client.id);
    try {
      const { count, error: bookingsError } = await supabase
        .from("bookings")
        .select("id", { count: "exact", head: true })
        .eq("company_id", company.id)
        .eq("client_id", client.id);

      if (bookingsError) throw bookingsError;
      if ((count ?? 0) > 0) {
        throw new Error("Este cliente possui agendamentos vinculados. Para preservar o histórico, cancele ou mantenha os registros e não exclua o cliente.");
      }

      const { data, error } = await supabase
        .from("clients")
        .delete()
        .eq("id", client.id)
        .eq("company_id", company.id)
        .select("id");

      if (error) throw error;
      if (!data?.length) {
        throw new Error("Nenhum cliente foi excluído. Verifique sua permissão de exclusão nesta empresa.");
      }

      toast({ title: "Cliente excluído", description: "O cliente foi removido da empresa." });
      await load();
    } catch (error: any) {
      toast({
        title: "Não foi possível excluir o cliente",
        description: error.message || "Ocorreu um erro ao excluir o cliente.",
        variant: "destructive",
      });
    } finally {
      setDeletingClientId(null);
    }
  }

  async function processDeletion(r:any,action:string){let note="";if(action==="reject"){note=window.prompt("Motivo da recusa (mínimo 10 caracteres):")||"";if(note.trim().length<10)return}if(action==="complete"&&!window.confirm("Anonimizar os dados pessoais deste cliente? Histórico legal/financeiro será preservado sem identificação."))return;const {error}=await supabase.rpc("process_data_deletion",{p_request_id:r.id,p_action:action,p_note:note||null});if(error){toast({title:"Não foi possível processar",description:error.message,variant:"destructive"});return}toast({title:"Solicitação atualizada"});await load()}
  async function requestClientAccess(client: any) {
    if (!client.email) {
      toast({ title: "E-mail necessário", description: "Cadastre um e-mail para que o cliente possa receber o link de primeiro acesso.", variant: "destructive" });
      return;
    }

    setAccessLoadingId(client.id);
    try {
      const { data, error } = await supabase.functions.invoke("request-client-access", {
        body: { email: client.email, company_slug: company.slug },
      });

      if (error) throw error;
      if (!data?.success) throw new Error(data?.error || "Não foi possível solicitar o acesso.");

      toast({
        title: data.already_configured ? "Acesso já configurado" : "Primeiro acesso enviado",
        description: data.message,
      });
      await load();
    } catch (error: any) {
      toast({ title: "Erro ao enviar acesso", description: error.message || "Não foi possível processar o primeiro acesso.", variant: "destructive" });
    } finally {
      setAccessLoadingId(null);
    }
  }

  if (loading || permissionLoading || !company) {
    return <BusinessLayout companySlug={slug || ""} companyName="Carregando..." companyId="" userRole="loading"><div className="p-10 text-center">Carregando clientes...</div></BusinessLayout>;
  }

  if (!isAdmin && !hasPermission("clients.view")) {
    return <BusinessLayout companySlug={company.slug} companyName={company.name} companyId={company.id} userRole={userRole} currentUser={currentUser}><div className="p-10 text-center">Acesso negado.</div></BusinessLayout>;
  }

  return (
    <BusinessLayout companySlug={company.slug} companyName={company.name} companyId={company.id} userRole={userRole} currentUser={currentUser}>
      <div className="p-4 sm:p-6 sm:px-10 space-y-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div><h1 className="text-3xl font-bold text-gradient">Clientes</h1><p className="text-muted-foreground">Gerencie os clientes vinculados a esta empresa.</p></div>
          {canCreate && <Button variant="neon" onClick={openNew}><Plus className="w-4 h-4 mr-2" />Novo cliente</Button>}
        </div>
        {deletionRequests.length>0&&<Card className="border-destructive/30"><CardHeader><CardTitle>Solicitações de exclusão de dados (LGPD)</CardTitle></CardHeader><CardContent className="space-y-3">{deletionRequests.map(r=><div key={r.id} className="rounded-lg border p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><div><p className="font-semibold">{r.requester_name||"Cliente"}</p><p className="text-sm text-muted-foreground">Status: {r.status} · prazo {new Date(r.due_at).toLocaleDateString("pt-BR")}{new Date(r.due_at)<new Date()&&["pending","in_review"].includes(r.status)?" · VENCIDA":""}</p>{r.processing_note&&<p className="text-sm">{r.processing_note}</p>}</div>{["pending","in_review"].includes(r.status)&&<div className="flex flex-wrap gap-2"><Button variant="outline" onClick={()=>processDeletion(r,"in_review")}>Em análise</Button><Button variant="destructive" onClick={()=>processDeletion(r,"complete")}>Anonimizar dados</Button><Button variant="outline" onClick={()=>processDeletion(r,"reject")}>Recusar</Button></div>}</div>)}</CardContent></Card>}
        <Card className="border-primary/20">
          <CardHeader><CardTitle>Lista de clientes</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <div className="relative"><Search className="absolute left-3 top-3 h-4 w-4 text-muted-foreground" /><Input className="pl-9" placeholder="Buscar por nome, e-mail, telefone ou CPF..." value={search} onChange={(e) => setSearch(e.target.value)} /></div>
            {filtered.length === 0 ? <div className="py-12 text-center text-muted-foreground">Nenhum cliente encontrado.</div> : <div className="space-y-3">{filtered.map((client) => {
              const hasIdentity = Boolean(client.user_id);
              const accessBusy = accessLoadingId === client.id;

              return (
                <div key={client.id} className="rounded-lg border p-4 flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
                  <div className="flex items-start gap-3 min-w-0"><div className="rounded-full bg-primary/10 p-2"><UserRound className="w-5 h-5 text-primary" /></div><div className="min-w-0"><p className="font-semibold">{client.name || "Sem nome"}</p><div className="mt-2 flex flex-col gap-1 text-sm text-muted-foreground sm:flex-row sm:gap-4"><span className="inline-flex items-center gap-1"><Mail className="w-3.5 h-3.5" />{client.email || "Sem e-mail"}</span><span className="inline-flex items-center gap-1"><Phone className="w-3.5 h-3.5" />{client.phone || "Sem telefone"}</span><span className="inline-flex items-center gap-1"><CalendarDays className="w-3.5 h-3.5" />{client.birth_date ? `Aniversário ${client.birth_date.split("-").reverse().join("/")}` : "Sem aniversário"}</span></div><div className="mt-2 text-xs flex flex-wrap gap-x-3 gap-y-1"><span className={hasIdentity ? "text-amber-500" : "text-muted-foreground"}>{hasIdentity ? "Identidade criada · acesso contextual" : "Sem acesso ao sistema"}</span><span className={client.marketing_whatsapp_opt_in && client.phone ? "text-emerald-600" : "text-muted-foreground"}>{client.marketing_whatsapp_opt_in && client.phone ? "Campanhas no WhatsApp: autorizado" : "Campanhas no WhatsApp: não autorizado"}</span></div></div></div>
                  <div className="flex flex-wrap gap-2">
                    {canEdit && <Button variant="outline" onClick={() => openEdit(client)}><Pencil className="w-4 h-4 mr-2" />Editar</Button>}
                    {canEdit && <Button variant="neon" disabled={accessBusy} onClick={() => requestClientAccess(client)}><KeyRound className="w-4 h-4 mr-2" />{accessBusy ? "Enviando..." : hasIdentity ? "Enviar acesso" : "Criar acesso"}</Button>}
                    {canDelete && <Button variant="destructive" disabled={deletingClientId === client.id} onClick={() => deleteClient(client)}><Trash2 className="w-4 h-4 mr-2" />{deletingClientId === client.id ? "Excluindo..." : "Excluir"}</Button>}
                  </div>
                </div>
              );
            })}</div>}
            <p className="text-sm text-muted-foreground">{filtered.length} cliente(s) exibido(s).</p>
          </CardContent>
        </Card>
      </div>
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader><DialogTitle>{editing ? "Editar cliente" : "Novo cliente"}</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <div><Label>Nome</Label><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
            <div><Label>E-mail</Label><Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3"><div><Label>Telefone</Label><Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></div><div><Label>CPF *</Label><Input inputMode="numeric" placeholder="000.000.000-00" value={form.cpf} onChange={(e) => setForm({ ...form, cpf: formatCPF(e.target.value) })} /></div></div><div><Label>Data de aniversário</Label><Input inputMode="numeric" placeholder="DD/MM/AAAA" maxLength={10} value={form.birth_date} onChange={(e) => { const v=e.target.value.replace(/\D/g,"").slice(0,8); setForm({ ...form, birth_date: v.replace(/(\d{2})(\d)/,"$1/$2").replace(/(\d{2})\/(\d{2})(\d)/,"$1/$2/$3") }); }} /><p className="text-xs text-muted-foreground mt-1">Formato DD/MM/AAAA. Usada para aniversariantes do mês no Dashboard.</p></div>
            <label className="flex items-start gap-3 rounded-lg border p-3 cursor-pointer"><input type="checkbox" className="mt-0.5 h-5 w-5 shrink-0 accent-emerald-600" checked={form.marketing_whatsapp_opt_in} onChange={(e) => setForm({ ...form, marketing_whatsapp_opt_in: e.target.checked })} /><span><span className="block text-sm font-medium">Cliente autorizou receber campanhas no WhatsApp</span><span className="block text-xs text-muted-foreground mt-0.5">Marque somente com a autorização do cliente. Sem isso, ele não pode ser selecionado nos disparos de campanha (inclusive aniversariantes do Dashboard). Avisos do agendamento continuam normalmente.</span></span></label>
            <label className="flex items-start gap-3 rounded-lg border p-3 cursor-pointer"><input type="checkbox" className="mt-0.5 h-5 w-5 shrink-0 accent-emerald-600" checked={form.email_transactional_opt_in} onChange={(e) => setForm({ ...form, email_transactional_opt_in: e.target.checked })} /><span><span className="block text-sm font-medium">Cliente optou por receber e-mail de confirmação/lembrete</span><span className="block text-xs text-muted-foreground mt-0.5">E-mail é opcional do cliente. Sem isso, confirmação vai só pelo WhatsApp (obrigatório quando configurado).</span></span></label>
            <label className="flex items-start gap-3 rounded-lg border p-3 cursor-pointer"><input type="checkbox" className="mt-0.5 h-5 w-5 shrink-0 accent-emerald-600" checked={form.email_marketing_opt_in} onChange={(e) => setForm({ ...form, email_marketing_opt_in: e.target.checked })} /><span><span className="block text-sm font-medium">Cliente autorizou campanhas por e-mail</span><span className="block text-xs text-muted-foreground mt-0.5">Aceite separado do e-mail de confirmação e das campanhas de WhatsApp.</span></span></label>
          </div>
          <DialogFooter><Button variant="outline" onClick={() => setDialogOpen(false)}>Cancelar</Button><Button variant="neon" disabled={saving} onClick={save}>{saving ? "Salvando..." : "Salvar"}</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </BusinessLayout>
  );
}
