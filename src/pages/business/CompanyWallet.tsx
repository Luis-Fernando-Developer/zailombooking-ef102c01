import { useState } from "react";
import { useParams } from "react-router-dom";
import { format, startOfMonth } from "date-fns";
import { WalletView } from "@/components/business/WalletView";
import { useWalletData, type WalletRange } from "@/hooks/useWalletData";

// Carteira da empresa — rota /:slug/admin/carteira
// Acesso: owner/admin ou finance.view (ver). Saque é ato do dono, só
// sobre o disponível já descontadas as reservas (salários/custos).
// Fonte de verdade do recebido: booking_payments confirmados.
// Percentual do acordo: company_payment_settings.autonomous_share_pct.
export default function BusinessCompanyWallet() {
  const { slug } = useParams<{ slug: string }>();
  const [range, setRange] = useState<WalletRange>(() => ({
    from: format(startOfMonth(new Date()), "yyyy-MM-dd"),
    to: new Date().toISOString().slice(0, 10),
  }));
  const data = useWalletData(slug || "", "company", range);

  return <WalletView mode="company" slug={slug || ""} data={data} range={range} onRangeChange={setRange} />;
}
