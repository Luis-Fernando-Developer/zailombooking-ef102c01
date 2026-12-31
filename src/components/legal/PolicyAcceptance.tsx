import { useState } from "react";
import { POLICY_VERSION } from "@/lib/policies";
import { CompanyPoliciesDialog } from "./CompanyPoliciesDialog";

/** Aceite com link/modal das políticas DA EMPRESA (privacidade/LGPD e
 * cancelamento, variáveis já preenchidas) + termos da Zailom. */
export function PolicyAcceptance({ checked, onChange, audience, slug }:
  { checked: boolean; onChange: (v: boolean) => void; audience: string; slug?: string }) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"cancelamento" | "privacidade">("cancelamento");
  const show = (t: "cancelamento" | "privacidade") => (e: any) => {
    e.preventDefault(); setTab(t); setOpen(true);
  };
  return (
    <>
      <label className="flex gap-3 rounded-lg border p-3 text-sm">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-1" />
        <span>
          Li e aceito os{" "}
          <a className="underline" target="_blank" href="/politicas/termos">Termos</a>, a{" "}
          {slug
            ? <a className="underline" href={`/${slug}/politicas/privacidade`} onClick={show("privacidade")}>Privacidade/LGPD</a>
            : <a className="underline" target="_blank" href="/politicas/privacidade">Privacidade/LGPD</a>}{" "}
          e a{" "}
          {slug
            ? <a className="underline" href={`/${slug}/politicas/cancelamento`} onClick={show("cancelamento")}>Política de Cancelamento</a>
            : <a className="underline" target="_blank" href="/politicas/cancelamento">Política de Cancelamento</a>}{" "}
          {slug ? "da empresa" : `da Zailom (versão ${POLICY_VERSION})`} para cadastro de {audience}.
        </span>
      </label>
      {slug && <CompanyPoliciesDialog slug={slug} open={open} onOpenChange={setOpen} initial={tab} />}
    </>
  );
}
