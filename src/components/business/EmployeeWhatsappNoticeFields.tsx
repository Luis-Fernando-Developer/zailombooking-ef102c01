import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import {
  DEFAULT_EMPLOYEE_WHATSAPP_PREFS, normalizeWhatsappPhone, whatsappPhoneError,
  type EmployeeWhatsappPrefs,
} from "@/lib/employeeWhatsapp";

export interface EmployeeWhatsappNoticeValue {
  phone: string;
  optIn: boolean;
  prefs: EmployeeWhatsappPrefs;
}
export const EMPTY_EMPLOYEE_WHATSAPP: EmployeeWhatsappNoticeValue = {
  phone: "", optIn: false, prefs: { ...DEFAULT_EMPLOYEE_WHATSAPP_PREFS },
};

const TYPES: Array<{ key: keyof EmployeeWhatsappPrefs; label: string }> = [
  { key: "created", label: "Novo agendamento" },
  { key: "cancelled", label: "Cancelamento" },
  { key: "rescheduled", label: "Reagendamento / realocação" },
  { key: "client_arrived", label: "Cliente chegou" },
  { key: "reminder", label: "Lembrete do agendamento" },
];

export function EmployeeWhatsappNoticeFields({ employeeId, value, onChange }: {
  employeeId?: string | null;
  value: EmployeeWhatsappNoticeValue;
  onChange: (v: EmployeeWhatsappNoticeValue) => void;
}) {
  const { toast } = useToast();
  const [testing, setTesting] = useState(false);
  const error = whatsappPhoneError(value.phone);
  const valid = !!normalizeWhatsappPhone(value.phone);

  // O que falta para poder testar, em português e na tela (não só no toast):
  // botão desabilitado sem explicação no celular não diz o que corrigir.
  const missing: string[] = [];
  if (!value.phone.trim()) missing.push("preencher o WhatsApp do profissional (DDD + número)");
  else if (!valid) missing.push("corrigir o número: informe DDD + número válido, ex.: (11) 99999-9999");
  if (!value.optIn) missing.push("ligar \"Profissional autorizou receber os avisos neste número\"");
  const canTest = missing.length === 0;

  const sendTest = async () => {
    if (!employeeId || testing) return;
    if (!canTest) {
      toast({ title: "Falta para enviar o teste",
        description: `Para enviar o teste, falta: ${missing.join("; ")}.`,
        variant: "destructive" });
      return;
    }
    setTesting(true);
    try {
      const { data, error: fnError } = await supabase.functions.invoke("employee-whatsapp-test", {
        body: { employee_id: employeeId, phone: value.phone },
      });
      if (fnError) {
        // A função responde o motivo em português no corpo, mesmo com
        // status de erro (401/403/500): ler esse corpo em vez de esconder
        // tudo num "servidor recusou (erro 500)" genérico. O corpo pode
        // vir em data (invoke já parseou), em context (Response crua,
        // clonável) ou só como texto — tenta os três, sem consumir o
        // original mais de uma vez.
        let message = typeof data?.message === "string" ? data.message : "";
        const ctx = (fnError as any)?.context;
        if (!message && ctx) {
          try { message = (await ctx.clone().json())?.message ?? ""; } catch { /* corpo não-JSON */ }
        }
        if (!message && ctx) {
          try {
            const text = await ctx.clone().text();
            try { message = JSON.parse(text)?.message ?? ""; }
            catch { if (text && !/^\s*</.test(text)) message = text.slice(0, 300); }
          } catch { /* sem corpo legível */ }
        }
        if (!message) {
          const status = ctx?.status;
          message = status === 401
            ? "Sessão expirada. Entre de novo e tente outra vez."
            : status
              ? `O servidor recusou o teste (erro ${status}) sem detalhe. Confira se o WhatsApp da empresa está conectado em Integração WhatsApp e tente de novo.`
              : "Sem conexão com o servidor para enviar o teste. Confira a internet e tente de novo.";
        }
        toast({ title: "Teste não enviado", description: message, variant: "destructive" });
        return;
      }
      toast({
        title: data?.ok ? "Teste enviado" : "Teste não enviado",
        description: data?.message ?? "Confira o WhatsApp do profissional.",
        variant: data?.ok ? undefined : "destructive",
      });
    } catch {
      toast({ title: "Teste não enviado",
        description: "Sem conexão com o servidor para enviar o teste. Confira a internet e tente de novo. O número digitado foi mantido.",
        variant: "destructive" });
    } finally { setTesting(false); }
  };

  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div>
        <p className="font-semibold">WhatsApp para avisos</p>
        <p className="text-xs text-muted-foreground">
          Os avisos dos agendamentos deste profissional vão para o WhatsApp pessoal dele,
          enviados pelo número da empresa. Sem número ou sem autorização, nada é enviado.
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="whatsapp_notice_phone">WhatsApp do profissional</Label>
        <div className="flex gap-2">
          <Input id="whatsapp_notice_phone" inputMode="tel" placeholder="(11) 99999-9999"
            value={value.phone}
            onChange={(e) => onChange({ ...value, phone: e.target.value })} />
          {employeeId && (
            <Button type="button" variant="outline" disabled={testing} onClick={sendTest}>
              {testing ? "Enviando…" : "Enviar teste"}
            </Button>
          )}
        </div>
        {error && <p className="text-xs text-destructive">{error}</p>}
        {employeeId && !canTest && (
          <p className="text-xs text-muted-foreground">
            Para enviar o teste, falta: {missing.join("; ")}.
          </p>
        )}
      </div>
      <label className="flex items-center justify-between gap-3 text-sm">
        <span>Profissional autorizou receber os avisos neste número</span>
        <Switch checked={value.optIn}
          onCheckedChange={(v) => onChange({ ...value, optIn: v })} />
      </label>
      <div className="grid gap-2 sm:grid-cols-2">
        {TYPES.map((t) => (
          <label key={t.key} className="flex items-center justify-between gap-3 text-sm">
            <span>{t.label}</span>
            <Switch checked={value.prefs[t.key]}
              onCheckedChange={(v) => onChange({ ...value, prefs: { ...value.prefs, [t.key]: v } })} />
          </label>
        ))}
      </div>
    </div>
  );
}
