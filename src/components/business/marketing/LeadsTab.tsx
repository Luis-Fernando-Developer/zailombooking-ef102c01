import {useEffect,useMemo,useState} from "react";import {supabase} from "@/lib/supabaseClient";import {Button} from "@/components/ui/button";import {Input} from "@/components/ui/input";import {useToast} from "@/hooks/use-toast";
const labels:any={new:"Novo",contacted:"Contatado",qualified:"Qualificado",converted:"Convertido",lost:"Perdido"};
export function LeadsTab({companyId}:{companyId:string}){
 const {toast}=useToast();const [leads,setLeads]=useState<any[]>([]);const [q,setQ]=useState("");const [status,setStatus]=useState("all");const [loading,setLoading]=useState(true);
 async function load(){setLoading(true);const {data,error}=await supabase.from("company_leads").select("id,name,phone,email,message,source,status,consent_at,created_at").eq("company_id",companyId).order("created_at",{ascending:false});
  if(error)toast({title:"Não foi possível carregar os leads",description:error.message,variant:"destructive"});setLeads(data||[]);setLoading(false)}
 useEffect(()=>{load()},[companyId]);
 const filtered=useMemo(()=>leads.filter(l=>(status==="all"||l.status===status)&&[l.name,l.phone,l.email,l.message,l.source].some(v=>String(v||"").toLowerCase().includes(q.toLowerCase()))),[leads,q,status]);
 async function change(id:string,v:string){const {error}=await supabase.rpc("update_company_lead_status",{p_lead_id:id,p_status:v});if(error){toast({title:"Não foi possível atualizar",description:error.message,variant:"destructive"});return}setLeads(x=>x.map(l=>l.id===id?{...l,status:v}:l))}
 function exportCsv(){const esc=(v:any)=>`"${String(v??"").replaceAll('"','""')}"`;const rows=[["Nome","Telefone","E-mail","Mensagem","Origem","Status","Consentimento","Data"],...filtered.map(l=>[l.name,l.phone,l.email,l.message,l.source,labels[l.status]||l.status,l.consent_at,l.created_at])];
  const a=document.createElement("a");a.href=URL.createObjectURL(new Blob(["\ufeff"+rows.map(r=>r.map(esc).join(";")).join("\n")],{type:"text/csv"}));a.download="leads.csv";a.click();URL.revokeObjectURL(a.href)}
 return <div className="space-y-4"><div className="flex flex-col gap-3 sm:flex-row"><Input placeholder="Buscar nome, telefone, e-mail, mensagem ou origem..." value={q} onChange={e=>setQ(e.target.value)}/>
 <select className="h-10 rounded-md border bg-background px-3" value={status} onChange={e=>setStatus(e.target.value)}><option value="all">Todos os status</option>{Object.entries(labels).map(([k,v])=><option key={k} value={k}>{v as string}</option>)}</select>
 <Button onClick={exportCsv} disabled={!filtered.length}>Exportar CSV</Button></div>
 {loading?<p>Carregando leads...</p>:!filtered.length?<p className="text-muted-foreground">Nenhum lead encontrado.</p>:<div className="space-y-3">{filtered.map(l=><div key={l.id} className="rounded-xl border p-4 space-y-2">
 <div className="flex flex-wrap justify-between gap-3"><div><p className="font-semibold">{l.name}</p><p className="text-sm text-muted-foreground">{l.phone}{l.email?` · ${l.email}`:""}</p></div>
 <select className="h-10 rounded-md border bg-background px-3" value={l.status||"new"} onChange={e=>change(l.id,e.target.value)}>{Object.entries(labels).map(([k,v])=><option key={k} value={k}>{v as string}</option>)}</select></div>
 {l.message&&<p className="text-sm">{l.message}</p>}<p className="text-xs text-muted-foreground">Origem: {l.source||"Landing page"} · Recebido em {new Date(l.created_at).toLocaleString("pt-BR")} · Consentimento em {l.consent_at?new Date(l.consent_at).toLocaleString("pt-BR"):"não registrado"}</p>
 </div>)}</div>}</div>}
