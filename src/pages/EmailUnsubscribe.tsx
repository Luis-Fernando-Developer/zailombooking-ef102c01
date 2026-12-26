import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { invokeCompanyEmail } from "@/lib/companyEmail";

export default function EmailUnsubscribe() {
  const [params] = useSearchParams();
  const [msg, setMsg] = useState("Processando descadastro...");
  useEffect(() => {
    invokeCompanyEmail({
      action: "unsubscribe",
      company_id: params.get("company"),
      email: params.get("email"),
      token: params.get("token"),
    }).then((r: any) => setMsg(r.message ?? "Descadastro feito."))
      .catch((e) => setMsg(e.message));
  }, []);
  return <main className="min-h-screen grid place-items-center p-6"><p className="text-center">{msg}</p></main>;
}
