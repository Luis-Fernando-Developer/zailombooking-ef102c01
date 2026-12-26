import { POLICY_VERSION } from "@/lib/policies";
export function PolicyAcceptance({checked,onChange,audience}:{checked:boolean;onChange:(v:boolean)=>void;audience:string}){
 return <label className="flex gap-3 rounded-lg border p-3 text-sm"><input type="checkbox" checked={checked} onChange={e=>onChange(e.target.checked)} className="mt-1"/>
 <span>Li e aceito os <a className="underline" target="_blank" href="/politicas/termos">Termos</a>, a <a className="underline" target="_blank" href="/politicas/privacidade">Privacidade/LGPD</a> e a <a className="underline" target="_blank" href="/politicas/cancelamento">Política de Cancelamento</a> da Zailom (versão {POLICY_VERSION}) para cadastro de {audience}.</span></label>;
}
