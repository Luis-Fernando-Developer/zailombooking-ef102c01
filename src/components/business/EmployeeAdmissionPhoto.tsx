// Foto de admissão do colaborador: referência do ponto seguro e do
// crachá. Fica em bucket privado (não é a foto pública de perfil).
// O descritor facial é calculado aqui, no navegador do gestor, e
// guardado numa tabela que o navegador não lê de volta (2340).
import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, Loader2, Printer, ShieldCheck, Trash2 } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { initials } from "@/lib/timeClock";
import { cpfSearchHash, descriptorFromImageFile } from "@/lib/faceIdentity";

interface Props {
  employeeId: string;
  employeeName: string;
  companyId: string;
}

interface IdentityStatus {
  has_photo: boolean;
  photo_path: string | null;
  has_descriptor: boolean;
  cpf_last4: string | null;
  consent_at: string | null;
}

export function EmployeeAdmissionPhoto({ employeeId, employeeName, companyId }: Props) {
  const { toast } = useToast();
  const [status, setStatus] = useState<IdentityStatus | null>(null);
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [cpf, setCpf] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc("hr_time_clock_identity_status", {
      p_employee_id: employeeId,
    });
    if (error || !data?.ok) {
      setStatus(null);
      return;
    }
    setStatus(data as IdentityStatus);
    if (data.photo_path) {
      const { data: signed } = await supabase.storage
        .from("employee-admission-photos")
        .createSignedUrl(data.photo_path, 3600);
      setPhotoUrl(signed?.signedUrl ?? null);
    } else {
      setPhotoUrl(null);
    }
  }, [employeeId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleFile = async (file: File) => {
    if (!consent) {
      toast({
        title: "Consentimento necessário",
        description:
          "Confirme que o colaborador foi informado e concordou com o uso da foto só para o ponto e o crachá.",
        variant: "destructive",
      });
      return;
    }
    const cpfDigits = cpf.replace(/\D/g, "");
    if (cpfDigits.length > 0 && cpfDigits.length !== 11) {
      toast({ title: "CPF incompleto", description: "Digite o CPF completo ou deixe em branco.", variant: "destructive" });
      return;
    }
    setBusy(true);
    try {
      const descriptor = await descriptorFromImageFile(file).catch(() => null);
      if (!descriptor) {
        toast({
          title: "Rosto não reconhecido na foto",
          description:
            "Use uma foto de frente, com boa luz e só esta pessoa no quadro — igual foto de documento.",
          variant: "destructive",
        });
        return;
      }
      const path = `${companyId}/${employeeId}/${crypto.randomUUID()}.jpg`;
      const { error: uploadError } = await supabase.storage
        .from("employee-admission-photos")
        .upload(path, file, { contentType: file.type || "image/jpeg", upsert: false });
      if (uploadError) throw uploadError;
      const { data, error } = await supabase.rpc("hr_time_clock_enroll_identity", {
        p_employee_id: employeeId,
        p_photo_path: path,
        p_descriptor: descriptor,
        p_cpf_hash: cpfDigits ? await cpfSearchHash(companyId, cpfDigits) : null,
        p_cpf_last4: cpfDigits ? cpfDigits.slice(-4) : null,
        p_consent: true,
      });
      if (error) throw error;
      if (!data?.ok) throw new Error(data?.error ?? "enroll_failed");
      setCpf("");
      toast({
        title: "Foto de admissão cadastrada",
        description: "O ponto passa a conferir o rosto com esta foto. O crachá já pode ser impresso.",
      });
      await load();
    } catch (error) {
      toast({
        title: "Não foi possível cadastrar a foto",
        description: error instanceof Error ? error.message : "Tente de novo.",
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const { data, error } = await supabase.rpc("hr_time_clock_remove_identity", {
        p_employee_id: employeeId,
      });
      if (error) throw error;
      if (data?.photo_path) {
        await supabase.storage.from("employee-admission-photos").remove([data.photo_path]);
      }
      setConsent(false);
      toast({
        title: "Identidade removida",
        description: "Foto e dados do reconhecimento apagados. O ponto volta a ficar pendente de revisão.",
      });
      await load();
    } catch (error) {
      toast({
        title: "Não foi possível remover",
        description: error instanceof Error ? error.message : "Tente de novo.",
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  const printBadge = () => {
    if (!photoUrl) return;
    const win = window.open("", "_blank", "width=420,height=560");
    if (!win) return;
    const safeName = employeeName.replace(/[<>&"]/g, "");
    win.document.write(`<!doctype html><html><head><title>Crachá — ${safeName}</title>
      <style>body{font-family:Arial,sans-serif;display:flex;justify-content:center;padding:24px}
      .badge{width:300px;border:2px solid #111;border-radius:16px;padding:20px;text-align:center}
      img{width:180px;height:220px;object-fit:cover;border-radius:12px}
      h1{font-size:22px;margin:14px 0 4px}p{color:#444;margin:0;font-size:13px}</style></head>
      <body><div class="badge"><img src="${photoUrl}" alt="">
      <h1>${safeName}</h1><p>Crachá de identificação</p></div>
      <script>window.onload=()=>window.print()</script></body></html>`);
    win.document.close();
  };

  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div className="flex items-center gap-3">
        <Avatar className="h-16 w-16">
          {photoUrl && <AvatarImage src={photoUrl} alt="" />}
          <AvatarFallback>{initials(employeeName)}</AvatarFallback>
        </Avatar>
        <div className="min-w-0">
          <p className="flex items-center gap-1 font-medium">
            <ShieldCheck className="h-4 w-4" /> Foto de admissão (ponto e crachá)
          </p>
          <p className="text-xs text-muted-foreground">
            {status?.has_descriptor
              ? `Cadastrada${status.cpf_last4 ? ` · CPF final ${status.cpf_last4} para busca no quiosque` : ""}. O ponto confere o rosto com esta foto.`
              : "Sem foto cadastrada: o ponto registra, mas fica pendente de revisão do gestor."}
          </p>
        </div>
      </div>
      <div className="space-y-2">
        <Label htmlFor={`admission-cpf-${employeeId}`}>CPF para busca no quiosque (opcional)</Label>
        <Input
          id={`admission-cpf-${employeeId}`}
          value={cpf}
          onChange={(e) => setCpf(e.target.value)}
          placeholder="000.000.000-00"
          inputMode="numeric"
          autoComplete="off"
        />
        <p className="text-xs text-muted-foreground">
          Guardado só como código irreversível: serve para achar a pessoa digitando o CPF no
          tablet, sem mostrar o CPF de ninguém.
        </p>
      </div>
      <label className="flex items-start gap-2 text-sm">
        <Checkbox checked={consent} onCheckedChange={(v) => setConsent(v === true)} />
        <span>
          O colaborador foi informado e concordou com o uso da foto e do reconhecimento facial
          somente para registrar o ponto e imprimir o crachá.
        </span>
      </label>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        capture="user"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void handleFile(file);
          e.target.value = "";
        }}
      />
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={busy} onClick={() => fileRef.current?.click()}>
          {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Camera className="mr-2 h-4 w-4" />}
          {status?.has_photo ? "Trocar foto" : "Enviar foto"}
        </Button>
        {status?.has_photo && (
          <>
            <Button type="button" variant="outline" disabled={busy || !photoUrl} onClick={printBadge}>
              <Printer className="mr-2 h-4 w-4" /> Imprimir crachá
            </Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => void remove()}>
              <Trash2 className="mr-2 h-4 w-4" /> Remover identidade
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
