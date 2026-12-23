import { useState } from "react";
import { useParams } from "react-router-dom";
import { format, startOfMonth } from "date-fns";
import { WalletView } from "@/components/business/WalletView";
import { useWalletData, type WalletRange } from "@/hooks/useWalletData";

// Carteira do autônomo — rota /:slug/admin/minha-carteira
// Acesso: o próprio profissional autônomo (employees.employee_type =
// 'autonomo' com user_id = usuário logado). Não exige finance.view:
// o autônomo vê só a própria carteira, nunca a da empresa.
// A divisão do Zailom Pay credita a parte do autônomo nesta carteira;
// ele saca o disponível via PIX quando quiser. Funcionário fixo não tem
// carteira: recebe salário da carteira da empresa.
export default function BusinessAutonomousWallet() {
  const { slug } = useParams<{ slug: string }>();
  const [range, setRange] = useState<WalletRange>(() => ({
    from: format(startOfMonth(new Date()), "yyyy-MM-dd"),
    to: new Date().toISOString().slice(0, 10),
  }));
  const data = useWalletData(slug || "", "autonomous", range);

  return <WalletView mode="autonomous" slug={slug || ""} data={data} range={range} onRangeChange={setRange} />;
}
