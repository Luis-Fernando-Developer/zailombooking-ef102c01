import { Link,useParams } from "react-router-dom"; import { POLICIES,POLICY_VERSION,PolicyKey } from "@/lib/policies";
export default function Policies(){const {type}=useParams();const p=POLICIES[(type as PolicyKey)]||POLICIES.termos;
 return <main className="mx-auto max-w-3xl p-6 space-y-5"><Link className="underline" to="/">Voltar</Link><h1 className="text-3xl font-bold">{p.title}</h1><p className="text-sm text-muted-foreground">Versão {POLICY_VERSION}</p>
 <nav className="flex flex-wrap gap-3">{Object.entries(POLICIES).map(([k,v])=><Link key={k} className="underline" to={`/politicas/${k}`}>{v.title}</Link>)}</nav>
 {p.body.map((x,i)=><p key={i} className="leading-7">{x}</p>)}</main>}
