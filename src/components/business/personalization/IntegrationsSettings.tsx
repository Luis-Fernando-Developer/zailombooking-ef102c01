import { Input } from "@/components/ui/input"; import { Label } from "@/components/ui/label"; import { Switch } from "@/components/ui/switch";
import { validIntegrationId } from "@/lib/marketingIntegrations";
const fields=[["meta_pixel_id","Meta Pixel ID","Somente números, ex.: 123456789012345"],["ga4_id","Google Analytics 4","Ex.: G-ABC123XYZ"],["gtm_id","Google Tag Manager","Ex.: GTM-ABC123"],["tiktok_pixel_id","TikTok Pixel ID","Somente o ID do pixel"]] as const;
export function IntegrationsSettings({config,onChange,disabled}:any){
 const integrations=config?.integrations||{}; const lead=config?.lead_form||{};
 const setI=(k:string,v:string)=>onChange({...config,integrations:{...integrations,[k]:v}});
 const setL=(k:string,v:any)=>onChange({...config,lead_form:{...lead,[k]:v}});
 return <div className="space-y-6">
  <div><h3 className="font-semibold">Integrações de marketing</h3><p className="text-sm text-muted-foreground">Cole somente os IDs. Não cole script: pageview, lead e agendamento são disparados pelo sistema.</p></div>
  {fields.map(([k,label,hint])=>{const v=integrations[k]||"";const ok=validIntegrationId(k,v);return <div key={k} className="space-y-1"><Label>{label}</Label><Input disabled={disabled} value={v} onChange={e=>setI(k,e.target.value.trim())} placeholder={hint}/>{!ok&&<p className="text-sm text-destructive">ID inválido. Confira e cole somente o ID.</p>}</div>})}
  <div className="space-y-4 rounded-xl border p-4"><div className="flex items-center justify-between gap-3"><div><h3 className="font-semibold">Formulário de lead</h3><p className="text-sm text-muted-foreground">Nome, telefone, consentimento e proteção antispam.</p></div><Switch disabled={disabled} checked={!!lead.enabled} onCheckedChange={v=>setL("enabled",v)}/></div>
  {lead.enabled&&<><div><Label>Título</Label><Input disabled={disabled} maxLength={80} value={lead.title||""} onChange={e=>setL("title",e.target.value)} placeholder="Fale com a gente"/></div>
  <div><Label>Descrição</Label><Input disabled={disabled} maxLength={180} value={lead.description||""} onChange={e=>setL("description",e.target.value)}/></div>
  <div><Label>Texto do botão</Label><Input disabled={disabled} maxLength={40} value={lead.button_text||""} onChange={e=>setL("button_text",e.target.value)} placeholder="Quero contato"/></div>
  <label className="flex justify-between">Mostrar e-mail<Switch disabled={disabled} checked={lead.show_email!==false} onCheckedChange={v=>setL("show_email",v)}/></label>
  <label className="flex justify-between">Mostrar mensagem<Switch disabled={disabled} checked={lead.show_message!==false} onCheckedChange={v=>setL("show_message",v)}/></label></>}
  </div></div>;
}
