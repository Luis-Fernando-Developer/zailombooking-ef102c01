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
import { analyzeAdmissionPhoto, cpfSearchHash } from "@/lib/faceIdentity";
import { isValidCpf, maskCpf } from "@/lib/esocial";

interface Props {
  employeeId: string;
  employeeName: string;
  companyId: string;
  nickname?: string | null;
  registrationNumber?: number | null;
  admissionDate?: string | null;
}

interface IdentityStatus {
  has_photo: boolean;
  photo_path: string | null;
  has_descriptor: boolean;
  cpf_last4: string | null;
  consent_at: string | null;
}

export function EmployeeAdmissionPhoto({ employeeId, employeeName, companyId, nickname, registrationNumber, admissionDate }: Props) {
  const { toast } = useToast();
  const [status, setStatus] = useState<IdentityStatus | null>(null);
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [cpf, setCpf] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [savedCpf, setSavedCpf] = useState<string | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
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
    const { data: esocial } = await supabase
      .from("employee_esocial_data").select("cpf").eq("employee_id", employeeId).maybeSingle();
    setSavedCpf(esocial?.cpf ?? null);
    if (esocial?.cpf) setConsent(true);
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

  const saveCpf = async (): Promise<string | null> => {
    const digits = cpf.replace(/\D/g, "") || (savedCpf ?? "");
    if (!isValidCpf(digits)) {
      toast({ title: "CPF obrigatório e válido", description: "Informe o CPF real do colaborador para concluir a admissão.", variant: "destructive" });
      return null;
    }
    const { error } = await supabase.from("employee_esocial_data").upsert(
      { employee_id: employeeId, company_id: companyId, cpf: digits },
      { onConflict: "employee_id" });
    if (error) {
      toast({ title: "Não foi possível salvar o CPF", description: error.message, variant: "destructive" });
      return null;
    }
    setSavedCpf(digits);
    return digits;
  };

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
    const cpfDigits = await saveCpf();
    if (!cpfDigits) return;
    setBusy(true);
    try {
      const analysis = await analyzeAdmissionPhoto(file).catch(() => null);
      if (!analysis?.descriptor) {
        toast({
          title: "Foto não aprovada para o ponto",
          description: analysis?.issues.join(" ") || "Tire de novo, de frente e com boa luz.",
          variant: "destructive",
        });
        return;
      }
      const descriptor = analysis.descriptor;
      const path = `${companyId}/${employeeId}/${crypto.randomUUID()}.jpg`;
      const { error: uploadError } = await supabase.storage
        .from("employee-admission-photos")
        .upload(path, file, { contentType: file.type || "image/jpeg", upsert: false });
      if (uploadError) throw uploadError;
      const { data, error } = await supabase.rpc("hr_time_clock_enroll_identity", {
        p_employee_id: employeeId,
        p_photo_path: path,
        p_descriptor: descriptor,
        p_cpf_hash: await cpfSearchHash(companyId, cpfDigits),
        p_cpf_last4: cpfDigits.slice(-4),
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

  const stopCamera = () => {
    streamRef.current?.getTracks().forEach((tr) => tr.stop());
    streamRef.current = null; setCameraOpen(false);
  };
  const openCamera = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 960 }, height: { ideal: 1200 } }, audio: false });
      streamRef.current = stream; setCameraOpen(true);
      requestAnimationFrame(() => {
        if (videoRef.current) { videoRef.current.srcObject = stream; void videoRef.current.play(); }
      });
    } catch {
      toast({ title: "Câmera não liberada", description: "Permita a câmera ou envie uma foto do aparelho.", variant: "destructive" });
      fileRef.current?.click();
    }
  };
  const capturePhoto = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth; canvas.height = video.videoHeight;
    // Sem espelho: desenha como a câmera vê (preview também sem espelho).
    canvas.getContext("2d")?.drawImage(video, 0, 0);
    canvas.toBlob((blob) => {
      stopCamera();
      if (blob) void handleFile(new File([blob], "admissao.jpg", { type: "image/jpeg" }));
    }, "image/jpeg", 0.92);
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
    const win = window.open("", "_blank", "width=420,height=640");
    if (!win) return;
    const esc = (s: string) => s.replace(/[<>&"]/g, "");
    const frontName = esc(nickname?.trim() || employeeName.split(" ")[0]);
    const adm = admissionDate ? new Date(`${admissionDate}T00:00:00`).toLocaleDateString("pt-BR") : "—";
    const reg = registrationNumber ? String(registrationNumber).padStart(4, "0") : "—";
    win.document.write(`<!doctype html><html><head><title>Crachá — ${esc(employeeName)}</title>
      <style>@page{size:86mm 54mm;margin:4mm}body{font-family:Arial,sans-serif;display:flex;flex-direction:column;gap:16px;align-items:center;padding:16px}
      .badge{width:78mm;height:46mm;border:2px solid #111;border-radius:4mm;padding:4mm;text-align:center;page-break-after:always;box-sizing:border-box}
      img{width:28mm;height:34mm;object-fit:cover;border-radius:2mm}
      h1{font-size:18px;margin:8px 0 2px}p{color:#333;margin:3px 0;font-size:13px;text-align:left}
      .front{display:flex;gap:5mm;align-items:center;text-align:left}</style></head>
      <body>
      <div class="badge front"><img src="${photoUrl}" alt=""><div><h1>${frontName}</h1><p>Crachá de identificação</p></div></div>
      <div class="badge"><p><b>Nome completo:</b> ${esc(employeeName)}</p>
      <p><b>Matrícula:</b> ${reg}</p><p><b>Admissão:</b> ${adm}</p>
      <p>Em caso de perda, devolva à empresa.</p></div>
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
        <Label htmlFor={`admission-cpf-${employeeId}`}>CPF do colaborador (obrigatório) *</Label>
        <Input
          id={`admission-cpf-${employeeId}`}
          value={cpf}
          onChange={(e) => setCpf(e.target.value)}
          placeholder={savedCpf ? maskCpf(savedCpf) : "000.000.000-00"}
          inputMode="numeric"
          autoComplete="off"
        />
        <p className="text-xs text-muted-foreground">
          {savedCpf && !cpf ? `CPF salvo: ${maskCpf(savedCpf)}. ` : ""}
          Fica no cadastro do eSocial e, como código irreversível, serve para achar a pessoa
          no tablet do ponto. Nunca aparece inteiro no crachá.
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
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void handleFile(file);
          e.target.value = "";
        }}
      />
      {cameraOpen && (
        <div className="space-y-2">
          <video ref={videoRef} playsInline muted className="aspect-[3/4] w-full rounded-lg object-cover" />
          <p className="text-xs text-muted-foreground">Câmera sem espelho, igual foto de documento. Rosto de frente, boa luz, só esta pessoa.</p>
          <div className="flex gap-2">
            <Button type="button" disabled={busy} onClick={capturePhoto}>Capturar</Button>
            <Button type="button" variant="ghost" onClick={stopCamera}>Cancelar</Button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={busy} onClick={() => void saveCpf().then((d) => d && toast({ title: "CPF salvo", description: maskCpf(d) }))}>
          Salvar CPF
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => void openCamera()}>
          {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Camera className="mr-2 h-4 w-4" />}
          {status?.has_photo ? "Trocar foto" : "Tirar foto"}
        </Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={() => fileRef.current?.click()}>
          Enviar do aparelho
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
