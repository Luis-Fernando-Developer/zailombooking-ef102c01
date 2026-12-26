import { useRef, useState } from "react";
import { Button } from "@/components/ui/button"; import { Input } from "@/components/ui/input"; import { Label } from "@/components/ui/label"; import { Textarea } from "@/components/ui/textarea";
import { supabaseClient } from "@/lib/supabaseClient"; import { trackMarketing } from "@/lib/marketingIntegrations";
export function LeadCaptureForm({companyId,config,integrations}:any){
 const started=useRef(Date.now()); const [form,setForm]=useState({name:"",phone:"",email:"",message:"",website:"",consent:false});
 const [sending,setSending]=useState(false); const [done,setDone]=useState(false); const [error,setError]=useState("");
 if(!config?.enabled) return null;
 const submit=async(e:any)=>{e.preventDefault(); if(sending)return; setError("");
  if(!form.consent){setError("Autorize o contato para enviar.");return;}
  setSending(true);
  const {error}=await supabaseClient.rpc("submit_company_lead",{p_company_id:companyId,p_name:form.name,p_phone:form.phone,p_email:form.email||null,p_message:form.message||null,p_consent:true,p_honeypot:form.website,p_elapsed_ms:Date.now()-started.current,p_source:location.pathname});
  setSending(false); if(error){setError(error.message||"Não foi possível enviar agora.");return;}
  trackMarketing(integrations,"lead"); setDone(true);};
 return <section className="px-4 py-14"><form onSubmit={submit} className="mx-auto max-w-xl space-y-4 rounded-2xl border bg-card p-6 shadow-sm">
  <div className="text-center"><h2 className="text-2xl font-bold">{config.title||"Fale com a gente"}</h2><p className="text-sm text-muted-foreground">{config.description||"Deixe seus dados e entraremos em contato."}</p></div>
  {done?<p className="text-center font-medium text-green-600">Recebido! Entraremos em contato.</p>:<>
  <div><Label>Nome</Label><Input required maxLength={120} value={form.name} onChange={e=>setForm({...form,name:e.target.value})}/></div>
  <div><Label>WhatsApp/telefone</Label><Input required inputMode="tel" maxLength={25} value={form.phone} onChange={e=>setForm({...form,phone:e.target.value})}/></div>
  {config.show_email!==false&&<div><Label>E-mail (opcional)</Label><Input type="email" maxLength={160} value={form.email} onChange={e=>setForm({...form,email:e.target.value})}/></div>}
  {config.show_message!==false&&<div><Label>Mensagem (opcional)</Label><Textarea maxLength={1000} value={form.message} onChange={e=>setForm({...form,message:e.target.value})}/></div>}
  <input aria-hidden tabIndex={-1} autoComplete="off" className="hidden" value={form.website} onChange={e=>setForm({...form,website:e.target.value})}/>
  <label className="flex gap-2 text-sm"><input type="checkbox" checked={form.consent} onChange={e=>setForm({...form,consent:e.target.checked})}/>Autorizo a empresa a entrar em contato comigo.</label>
  {error&&<p className="text-sm text-destructive">{error}</p>}
  <Button className="w-full" disabled={sending}>{sending?"Enviando...":config.button_text||"Quero contato"}</Button></>}
 </form></section>;
}
