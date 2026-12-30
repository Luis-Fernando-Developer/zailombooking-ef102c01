// Recorrencia Asaas sem acumular ciclos nao utilizados:
// fatura vencida/bloqueada => assinatura INACTIVE (nao gera novas) e
// cobrancas PENDING de ciclos futuros sao EXCLUIDAS no Asaas (nao so
// escondidas no painel). A vencida permanece pagavel. Ao pagar, a
// assinatura volta ACTIVE com nextDueDate no fim do ciclo pago.
export function asaasBase(key:string){return key.includes('hmlg')||!key.startsWith('$aact_')?'https://sandbox.asaas.com/api/v3':'https://www.asaas.com/api/v3';}
export async function asaasReq(key:string,path:string,init:RequestInit={}){
 const r=await fetch(`${asaasBase(key)}${path}`,{...init,headers:{access_token:key,'Content-Type':'application/json'}});
 const d=await r.json().catch(()=>({}));
 if(!r.ok) throw new Error(d?.errors?.[0]?.description||`Erro Asaas (${r.status})`);
 return d;
}
export async function listSubscriptionPayments(key:string,subId:string){
 const all:any[]=[];let offset=0;
 for(let page=0;page<20;page++){
  const d=await asaasReq(key,`/subscriptions/${subId}/payments?limit=100&offset=${offset}`);
  const rows=d?.data??[];all.push(...rows);
  if(!d?.hasMore||!rows.length)break;offset+=rows.length;
 }
 return all;
}
const OPEN=['PENDING','OVERDUE'];
export async function pauseRecurrenceAndDeleteFuture(key:string,subId:string){
 const payments=await listSubscriptionPayments(key,subId);
 const open=payments.filter(p=>OPEN.includes(String(p.status).toUpperCase()))
  .sort((a,b)=>String(a.dueDate).localeCompare(String(b.dueDate)));
 const overdue=open.find(p=>String(p.status).toUpperCase()==='OVERDUE');
 if(!overdue) return {paused:false,deleted:[] as string[],kept:null as string|null};
 // Pausa primeiro: enquanto INACTIVE o Asaas nao gera novas cobrancas.
 await asaasReq(key,`/subscriptions/${subId}`,{method:'PUT',body:JSON.stringify({status:'INACTIVE'})});
 const deleted:string[]=[];const errors:string[]=[];
 for(const p of open){
  if(p.id===overdue.id) continue;
  if(String(p.status).toUpperCase()==='PENDING'&&String(p.dueDate)>String(overdue.dueDate)){
   try{await asaasReq(key,`/payments/${p.id}`,{method:'DELETE'});deleted.push(p.id);}
   catch(e){errors.push(`${p.id}: ${(e as Error).message}`);}
  }
 }
 if(errors.length) throw new Error(`Falha ao excluir cobrancas futuras no Asaas: ${errors.join('; ')}`);
 return {paused:true,deleted,kept:overdue.id as string};
}
export async function reactivateRecurrence(key:string,subId:string,nextDueDate:string){
 await asaasReq(key,`/subscriptions/${subId}`,{method:'PUT',
  body:JSON.stringify({status:'ACTIVE',nextDueDate,updatePendingPayments:false})});
}
