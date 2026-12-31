import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { POLICIES, POLICY_VERSION, PolicyKey } from "@/lib/policies";
import { supabase } from "@/lib/supabaseClient";

/** /politicas/:type = políticas da Zailom.
 *  /:slug/politicas/:type = políticas DA EMPRESA (editáveis, variáveis
 *  dinâmicas já preenchidas pelo servidor). */
export default function Policies() {
  const { type, slug } = useParams();
  const [company, setCompany] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!slug) return;
    (supabase as any).rpc("get_company_policies", { p_slug: slug })
      .then(({ data, error }: any) => {
        if (error || !data) setError("Empresa não encontrada ou políticas indisponíveis.");
        else setCompany(data);
      });
  }, [slug]);
  if (slug) {
    const isPrivacy = type === "privacidade";
    return (
      <main className="mx-auto max-w-3xl p-6 space-y-5">
        <Link className="underline" to={`/${slug}`}>Voltar</Link>
        <h1 className="text-3xl font-bold">
          {isPrivacy ? "Política de Privacidade e LGPD" : "Política de Cancelamento"}
          {company?.company_name ? ` — ${company.company_name}` : ""}
        </h1>
        {company && <p className="text-sm text-muted-foreground">Versão {company.version}</p>}
        <nav className="flex flex-wrap gap-3">
          <Link className="underline" to={`/${slug}/politicas/cancelamento`}>Cancelamento</Link>
          <Link className="underline" to={`/${slug}/politicas/privacidade`}>Privacidade / LGPD</Link>
        </nav>
        {error && <p className="text-destructive">{error}</p>}
        {!company && !error && <p className="text-muted-foreground">Carregando…</p>}
        {company && (
          <div className="leading-7 whitespace-pre-wrap">
            {isPrivacy ? company.privacy_text : company.cancellation_text}
          </div>
        )}
      </main>
    );
  }
  const p = POLICIES[(type as PolicyKey)] || POLICIES.termos;
  return (
    <main className="mx-auto max-w-3xl p-6 space-y-5">
      <Link className="underline" to="/">Voltar</Link>
      <h1 className="text-3xl font-bold">{p.title}</h1>
      <p className="text-sm text-muted-foreground">Versão {POLICY_VERSION}</p>
      <nav className="flex flex-wrap gap-3">
        {Object.entries(POLICIES).map(([k, v]) => (
          <Link key={k} className="underline" to={`/politicas/${k}`}>{v.title}</Link>
        ))}
      </nav>
      {p.body.map((x, i) => <p key={i} className="leading-7">{x}</p>)}
    </main>
  );
}
