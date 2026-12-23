import { useState } from "react";
import { useSearchParams, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { BookingLogo } from "@/components/BookingLogo";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";

export default function ActivateOwner() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const token = params.get("token") || "";
  const { toast } = useToast();

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (password.length < 8) return toast({ title: "Senha curta", description: "A senha deve ter pelo menos 8 caracteres.", variant: "destructive" });
    if (password !== confirm) return toast({ title: "Senhas diferentes", description: "As senhas não coincidem.", variant: "destructive" });
    setLoading(true);
    try {
      const { data, error } = await supabase.functions.invoke("company-ownership", {
        body: { action: "activate_real_owner", token, password },
      });
      if (error || !data?.success) throw new Error(data?.error || "Não foi possível ativar.");
      setDone(data.company_slug || "");
    } catch (e: any) {
      toast({ title: "Não foi possível ativar", description: e.message, variant: "destructive" });
    } finally { setLoading(false); }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-hero p-4">
      <Card className="w-full max-w-md relative z-10">
        <CardHeader className="text-center">
          <div className="flex justify-center mb-6"><BookingLogo /></div>
          <CardTitle className="text-2xl">{done !== null ? "Proprietário confirmado" : "Confirmar proprietário da empresa"}</CardTitle>
          <CardDescription>{done !== null
            ? "Sua senha foi criada e o proprietário temporário foi encerrado."
            : "Confirme que você é o proprietário real e crie a sua senha. O link vale por 24 horas."}</CardDescription>
        </CardHeader>
        <CardContent>
          {done !== null ? (
            <Button className="w-full" onClick={() => navigate(done ? `/${done}/admin/login` : "/login")}>Acessar meu painel</Button>
          ) : (
            <form onSubmit={submit} className="space-y-5">
              <div className="space-y-2">
                <Label htmlFor="owner-activate-password">Sua senha</Label>
                <PasswordInput id="owner-activate-password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={8} maxLength={72} required showLeftIcon={false} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="owner-activate-confirm">Confirmar senha</Label>
                <PasswordInput id="owner-activate-confirm" value={confirm} onChange={(e) => setConfirm(e.target.value)} minLength={8} maxLength={72} required showLeftIcon={false} />
              </div>
              <Button type="submit" className="w-full" disabled={loading || !token}>{loading ? "Confirmando..." : "Confirmar e criar minha senha"}</Button>
              {!token && <p className="text-sm text-destructive">O link está incompleto.</p>}
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
