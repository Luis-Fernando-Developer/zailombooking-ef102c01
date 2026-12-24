// Quiosque de ponto (tablet na entrada): selfie + PIN.
// Rota: /:slug/ponto — sem sessão do gestor; o aparelho se autentica
// com o token criado em RH → Ponto (guardado neste aparelho).
// A validação de sequência/PIN/horário é do servidor
// (Edge Function time-clock-kiosk + migrations 2270/2271). Quem ainda
// não tem PIN (ou esqueceu) define o próprio PIN aqui, com o código
// de credencial de uso único recebido do gestor. Sem internet o
// quiosque bloqueia o registro (sem fila offline no MVP).
import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import {
  Camera,
  CheckCircle2,
  Delete,
  KeyRound,
  Loader2,
  Search,
  WifiOff,
} from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  DEVICE_TOKEN_LENGTH,
  LEGACY_DEVICE_TOKEN_STORAGE_KEY,
  NEXT_ACTION_LABEL,
  PUNCH_LABEL,
  deviceTokenStorageKey,
  formatTime,
  initials,
  isDeviceTokenError,
  kioskBootstrap,
  kioskErrorMessage,
  kioskPunch,
  kioskRouteMatchesCompany,
  kioskSearch,
  kioskSetPin,
  kioskVerifyPin,
  type KioskChallenge,
  normalizeDeviceToken,
  type KioskBootstrap,
  type KioskEmployee,
  type KioskPunchResult,
} from "@/lib/timeClock";
import {
  LIVENESS_LABEL,
  descriptorFromImageFile,
  detectFace,
  isValidChallengeSteps,
  livenessStepDone,
  type FaceObservation,
  type LivenessStep,
} from "@/lib/faceIdentity";

type Screen =
  | { kind: "activation" }
  | { kind: "loading" }
  // canChangeToken: o token guardado não serve mais (inválido,
  // desativado ou de outra empresa) — a tela oferece trocar o token,
  // não só tentar de novo com o mesmo. Sem internet, só tentar de novo.
  | { kind: "blocked"; message: string; canChangeToken: boolean }
  | { kind: "idle" }
  | { kind: "pin"; employee: KioskEmployee }
  | { kind: "setpin"; employee: KioskEmployee }
  | { kind: "camera"; employee: KioskEmployee; pin: string; challenge: KioskChallenge }
  | { kind: "submitting"; employee: KioskEmployee }
  | { kind: "success"; result: KioskPunchResult };

function challengeSteps(challenge: KioskChallenge): LivenessStep[] {
  return isValidChallengeSteps(challenge.steps)
    ? (challenge.steps as LivenessStep[])
    : ["center", "blink", "approach"];
}

export default function TimeClockKiosk() {
  const { slug } = useParams<{ slug: string }>();
  // Token por empresa (slug/subdomínio da rota); a chave global antiga
  // é lida como migração e removida no primeiro bootstrap que confere.
  const storageKey = deviceTokenStorageKey(slug);
  const [storedRaw] = useState<string | null>(
    () => localStorage.getItem(storageKey) ?? localStorage.getItem(LEGACY_DEVICE_TOKEN_STORAGE_KEY),
  );
  const [token, setToken] = useState<string | null>(() => normalizeDeviceToken(storedRaw));
  const [tokenInput, setTokenInput] = useState("");
  const [activating, setActivating] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [screen, setScreen] = useState<Screen>(() =>
    token
      ? { kind: "loading" }
      : storedRaw
        ? {
            kind: "blocked",
            canChangeToken: true,
            message:
              "O token guardado neste aparelho está incompleto ou em formato inválido. Peça ao gestor o token atual e toque em “Trocar token do aparelho” para colar o novo.",
          }
        : { kind: "activation" },
  );
  const [data, setData] = useState<KioskBootstrap | null>(null);
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [now, setNow] = useState(() => new Date());
  const [search, setSearch] = useState("");
  const [results, setResults] = useState<KioskEmployee[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [stepIndex, setStepIndex] = useState(0);
  const [faceHint, setFaceHint] = useState<string | null>(null);
  const [cameraFallback, setCameraFallback] = useState(false);
  const [pin, setPin] = useState("");
  const [credentialCode, setCredentialCode] = useState("");
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [pinStage, setPinStage] = useState<"new" | "confirm">("new");
  const [settingPin, setSettingPin] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [online, setOnline] = useState(() => navigator.onLine);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const baselineRef = useRef<FaceObservation | null>(null);
  const stepsDoneRef = useRef<string[]>([]);
  const capturingRef = useRef(false);

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  const loadBootstrap = useCallback(
    async (deviceToken: string) => {
      try {
        const result = await kioskBootstrap(deviceToken);
        if (!result.ok) {
          setScreen({
            kind: "blocked",
            canChangeToken: isDeviceTokenError(result),
            message: kioskErrorMessage(result),
          });
          return;
        }
        if (!kioskRouteMatchesCompany(slug, result.company)) {
          setData(null);
          setScreen({
            kind: "blocked",
            canChangeToken: true,
            message: kioskErrorMessage({ ok: false, error: "company_mismatch" }),
          });
          return;
        }
        // Conferiu: guarda normalizado na chave desta empresa e
        // aposenta a chave global antiga.
        const normalized = normalizeDeviceToken(deviceToken);
        if (normalized) {
          localStorage.setItem(storageKey, normalized);
          if (storageKey !== LEGACY_DEVICE_TOKEN_STORAGE_KEY) {
            localStorage.removeItem(LEGACY_DEVICE_TOKEN_STORAGE_KEY);
          }
          if (normalized !== token) setToken(normalized);
        }
        setData(result);
        setServerOffsetMs(new Date(result.server_time).getTime() - Date.now());
        setScreen((current) =>
          current.kind === "loading" || current.kind === "blocked" || current.kind === "idle"
            ? { kind: "idle" }
            : current,
        );
      } catch {
        setScreen({
          kind: "blocked",
          canChangeToken: false,
          message:
            "Sem conexão com o servidor. O registro de ponto está bloqueado até a internet voltar.",
        });
      }
    },
    [slug, storageKey, token],
  );

  // Apaga o token guardado (desta empresa e o global antigo) e volta
  // para a ativação, para colar o token atual gerado no painel.
  const changeToken = useCallback(() => {
    stopCamera();
    localStorage.removeItem(storageKey);
    localStorage.removeItem(LEGACY_DEVICE_TOKEN_STORAGE_KEY);
    setToken(null);
    setData(null);
    setTokenInput("");
    setSearch("");
    setPin("");
    setCredentialCode("");
    setNewPin("");
    setConfirmPin("");
    setPinStage("new");
    setError("Cole o token atual do aparelho, gerado em RH → Ponto → Aparelhos.");
    setScreen({ kind: "activation" });
  }, [storageKey, stopCamera]);

  const retryBootstrap = useCallback(async () => {
    if (!token || retrying) return;
    setRetrying(true);
    try {
      await loadBootstrap(token);
    } finally {
      setRetrying(false);
    }
  }, [token, retrying, loadBootstrap]);

  useEffect(() => {
    if (token) void loadBootstrap(token);
  }, [token, loadBootstrap]);

  // Relógio grande com horário do servidor; atualização periódica da lista.
  useEffect(() => {
    const tick = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(tick);
  }, []);
  useEffect(() => {
    if (!token) return;
    const refresh = setInterval(() => {
      if (screen.kind === "idle") void loadBootstrap(token);
    }, 60_000);
    return () => clearInterval(refresh);
  }, [token, screen.kind, loadBootstrap]);

  useEffect(() => {
    const onOnline = () => {
      setOnline(true);
      if (token) void loadBootstrap(token);
    };
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [token, loadBootstrap]);

  // Tela de sucesso volta sozinha, sem expor dados do colaborador.
  useEffect(() => {
    if (screen.kind !== "success") return;
    const timer = setTimeout(() => {
      setScreen({ kind: "idle" });
      if (token) void loadBootstrap(token);
    }, 5000);
    return () => clearTimeout(timer);
  }, [screen.kind, token, loadBootstrap]);

  useEffect(() => stopCamera, [stopCamera]);

  const serverNow = new Date(now.getTime() + serverOffsetMs);
  const clock = serverNow.toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: "America/Sao_Paulo",
  });
  const dateLabel = serverNow.toLocaleDateString("pt-BR", {
    weekday: "long",
    day: "2-digit",
    month: "long",
    timeZone: "America/Sao_Paulo",
  });

  const activate = async () => {
    if (activating) return;
    const value = normalizeDeviceToken(tokenInput);
    if (!value) {
      const pastedLength = tokenInput.replace(/\s+/g, "").length;
      setError(
        pastedLength === 0
          ? "Cole o token do aparelho para ativar o quiosque."
          : `Token incompleto ou em formato inválido: ele começa com “zlm_ponto_”, tem ${DEVICE_TOKEN_LENGTH} caracteres e só usa letras minúsculas e números depois do prefixo (você colou ${pastedLength} caracteres). Copie o token inteiro do painel e cole de novo.`,
      );
      return;
    }
    setActivating(true);
    setError(null);
    setScreen({ kind: "loading" });
    try {
      const result = await kioskBootstrap(value);
      if (!result.ok) {
        setError(kioskErrorMessage(result));
        setScreen({ kind: "activation" });
        return;
      }
      if (!kioskRouteMatchesCompany(slug, result.company)) {
        setError(kioskErrorMessage({ ok: false, error: "company_mismatch" }));
        setScreen({ kind: "activation" });
        return;
      }
      localStorage.setItem(storageKey, value);
      if (storageKey !== LEGACY_DEVICE_TOKEN_STORAGE_KEY) {
        localStorage.removeItem(LEGACY_DEVICE_TOKEN_STORAGE_KEY);
      }
      setTokenInput("");
      setToken(value);
      setData(result);
      setServerOffsetMs(new Date(result.server_time).getTime() - Date.now());
      setScreen({ kind: "idle" });
    } catch {
      setError("Sem conexão com o servidor. Verifique a internet e tente de novo.");
      setScreen({ kind: "activation" });
    } finally {
      setActivating(false);
    }
  };

  const openSetPin = (employee: KioskEmployee) => {
    setError(null);
    setPin("");
    setCredentialCode("");
    setNewPin("");
    setConfirmPin("");
    setPinStage("new");
    setScreen({ kind: "setpin", employee });
  };

  const selectEmployee = (employee: KioskEmployee) => {
    setError(null);
    setPin("");
    if (!employee.has_pin) {
      // Primeiro PIN: define aqui com o código recebido do gestor.
      openSetPin(employee);
      return;
    }
    if (employee.next_action === "done") {
      setError("Sua jornada de hoje já está concluída.");
      return;
    }
    setScreen({ kind: "pin", employee });
  };

  const runSearch = async () => {
    if (!token || searching) return;
    const query = search.trim();
    if (query.replace(/\D/g, "").length !== 11 && query.replace(/[^\p{L}]/gu, "").length < 3) {
      setError("Digite pelo menos 3 letras do seu nome ou o CPF completo.");
      return;
    }
    setSearching(true);
    setError(null);
    try {
      const result = await kioskSearch(token, query);
      if (!result.ok) {
        if (isDeviceTokenError(result)) {
          setScreen({ kind: "blocked", canChangeToken: true, message: kioskErrorMessage(result) });
          return;
        }
        setError(kioskErrorMessage(result));
        setResults(null);
        return;
      }
      setResults(result.employees);
    } catch {
      setError("Sem conexão com o servidor. Verifique a internet e tente de novo.");
    } finally {
      setSearching(false);
    }
  };

  const startCamera = async (employee: KioskEmployee, enteredPin: string) => {
    if (!token) return;
    setError(null);
    // PIN conferido no servidor ANTES da câmera: é ele que sorteia o
    // desafio de movimentos. PIN errado nem abre a selfie.
    let challenge: KioskChallenge;
    try {
      const result = await kioskVerifyPin(token, employee.id, enteredPin);
      if (!result.ok) {
        setPin("");
        if (isDeviceTokenError(result)) {
          setScreen({
            kind: "blocked",
            canChangeToken: true,
            message: `O ponto NÃO foi registrado. ${kioskErrorMessage(result)}`,
          });
          return;
        }
        setError(kioskErrorMessage(result));
        setScreen({ kind: "pin", employee });
        return;
      }
      challenge = result;
    } catch {
      setError("Sem conexão com o servidor. O ponto NÃO foi registrado — tente de novo.");
      setScreen({ kind: "pin", employee });
      return;
    }
    baselineRef.current = null;
    stepsDoneRef.current = [];
    capturingRef.current = false;
    setStepIndex(0);
    setFaceHint(null);
    setCameraFallback(false);
    setScreen({ kind: "camera", employee, pin: enteredPin, challenge });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 640 } },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => undefined);
      }
    } catch {
      // Sem câmera ao vivo (permissão/navegador): usa a câmera do aparelho
      // pelo seletor de foto. A selfie continua obrigatória.
      setCameraFallback(true);
      setError(
        "Não consegui abrir a câmera ao vivo. Toque em \"Tirar selfie\" para usar a câmera do aparelho — o registro vai para revisão do gestor.",
      );
    }
  };

  const submitPunch = async (
    employee: KioskEmployee,
    enteredPin: string,
    selfieBase64: string,
    proof: { challengeId: string; descriptor: number[] | null; stepsDone: string[]; fallback: string | null },
  ) => {
    if (!token) return;
    setScreen({ kind: "submitting", employee });
    try {
      const result = await kioskPunch(token, employee.id, enteredPin, selfieBase64, proof);
      if (!result.ok) {
        setPin("");
        if (isDeviceTokenError(result)) {
          setError(null);
          setScreen({
            kind: "blocked",
            canChangeToken: true,
            message: `O ponto NÃO foi registrado. ${kioskErrorMessage(result)}`,
          });
          return;
        }
        setError(kioskErrorMessage(result));
        setScreen({ kind: "pin", employee });
        return;
      }
      setError(null);
      setPin("");
      setSearch("");
      setResults(null);
      setScreen({ kind: "success", result });
    } catch {
      setError(
        "Sem conexão com o servidor. O ponto NÃO foi registrado — verifique a internet e tente de novo.",
      );
      setScreen({ kind: "idle" });
    }
  };

  // Define/redefine o próprio PIN com o código do gestor e já segue
  // para bater o ponto com selfie usando o PIN novo.
  const submitSetPin = async (employee: KioskEmployee) => {
    if (!token || settingPin) return;
    if (credentialCode.replace(/[^A-Za-z0-9]/g, "").length < 8) {
      setError("Digite o código completo que você recebeu do gestor (ex.: ABCD-EFGH).");
      return;
    }
    if (newPin.length < 4) {
      setError("O PIN deve ter de 4 a 8 dígitos.");
      setPinStage("new");
      return;
    }
    if (confirmPin !== newPin) {
      setError("Os PINs não conferem. Digite o novo PIN de novo.");
      setNewPin("");
      setConfirmPin("");
      setPinStage("new");
      return;
    }
    setSettingPin(true);
    setError(null);
    try {
      const result = await kioskSetPin(token, employee.id, credentialCode, newPin);
      if (!result.ok) {
        setNewPin("");
        setConfirmPin("");
        setPinStage("new");
        if (isDeviceTokenError(result)) {
          setCredentialCode("");
          setError(null);
          setScreen({
            kind: "blocked",
            canChangeToken: true,
            message: `O PIN NÃO foi definido. ${kioskErrorMessage(result)}`,
          });
          return;
        }
        setError(kioskErrorMessage(result));
        return;
      }
      const definedPin = newPin;
      setCredentialCode("");
      setNewPin("");
      setConfirmPin("");
      setPinStage("new");
      const updated = { ...employee, has_pin: true };
      setData((current) =>
        current
          ? {
              ...current,
              employees: current.employees.map((e) => (e.id === updated.id ? updated : e)),
            }
          : current,
      );
      if (updated.next_action === "done") {
        setError("PIN definido! Sua jornada de hoje já está concluída.");
        setScreen({ kind: "idle" });
        void loadBootstrap(token);
        return;
      }
      await startCamera(updated, definedPin);
    } catch {
      setError(
        "Sem conexão com o servidor. O PIN NÃO foi definido — verifique a internet e tente de novo.",
      );
    } finally {
      setSettingPin(false);
    }
  };

  const captureSelfie = (video: HTMLVideoElement): string | null => {
    if (video.videoWidth === 0) return null;
    const size = 480;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const side = Math.min(video.videoWidth, video.videoHeight);
    ctx.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side, 0, 0, size, size);
    return canvas.toDataURL("image/jpeg", 0.7);
  };

  // Prova de vida: observa o rosto no oval e avança os passos
  // sorteados pelo servidor. Ao concluir, captura a selfie final e o
  // descritor dela (comparado no servidor com a foto de admissão).
  useEffect(() => {
    if (screen.kind !== "camera") return;
    const steps = isValidChallengeSteps(screen.challenge.steps)
      ? (screen.challenge.steps as LivenessStep[])
      : (["center", "blink", "approach"] as LivenessStep[]);
    let cancelled = false;
    let busy = false;
    const startedAt = Date.now();
    const timer = setInterval(async () => {
      if (cancelled || busy || capturingRef.current) return;
      if (Date.now() - startedAt > 45_000) setCameraFallback(true);
      const video = videoRef.current;
      if (!video || video.videoWidth === 0) return;
      busy = true;
      try {
        const detected = await detectFace(video, false);
        if (cancelled) return;
        if (!detected) {
          setFaceHint("Não estou vendo seu rosto. Chegue mais perto e olhe para a câmera.");
          return;
        }
        const step = steps[stepsDoneRef.current.length];
        if (!step) return;
        if (step === "center" && livenessStepDone(step, detected.observation, null)) {
          baselineRef.current = detected.observation;
        }
        if (livenessStepDone(step, detected.observation, baselineRef.current)) {
          stepsDoneRef.current = [...stepsDoneRef.current, step];
          setStepIndex(stepsDoneRef.current.length);
          setFaceHint(null);
          if (stepsDoneRef.current.length >= steps.length) {
            capturingRef.current = true;
            const selfie = captureSelfie(video);
            const finalFace = await detectFace(video, true).catch(() => null);
            stopCamera();
            if (selfie) {
              void submitPunch(screen.employee, screen.pin, selfie, {
                challengeId: screen.challenge.challenge_id,
                descriptor: finalFace?.descriptor?.length === 128 ? finalFace.descriptor : null,
                stepsDone: stepsDoneRef.current,
                fallback: null,
              });
            }
          }
        } else {
          setFaceHint(null);
        }
      } catch {
        // Modelo não carregou (rede/CDN): não trava a pessoa; o botão
        // de revisão do gestor aparece e o registro fica pendente.
        if (!cancelled) setCameraFallback(true);
      } finally {
        busy = false;
      }
    }, 350);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen.kind]);

  const captureFallback = async (employee: KioskEmployee, enteredPin: string, challenge: KioskChallenge) => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0) {
      fileInputRef.current?.click();
      return;
    }
    const selfie = captureSelfie(video);
    const finalFace = await detectFace(video, true).catch(() => null);
    stopCamera();
    if (selfie) {
      void submitPunch(employee, enteredPin, selfie, {
        challengeId: challenge.challenge_id,
        descriptor: finalFace?.descriptor?.length === 128 ? finalFace.descriptor : null,
        stepsDone: stepsDoneRef.current,
        fallback: "liveness_incomplete",
      });
    }
  };

  const captureFromFile = async (
    employee: KioskEmployee,
    enteredPin: string,
    challenge: KioskChallenge,
    file: File,
  ) => {
    const descriptor = await descriptorFromImageFile(file).catch(() => null);
    const reader = new FileReader();
    reader.onload = () => {
      stopCamera();
      void submitPunch(employee, enteredPin, String(reader.result ?? ""), {
        challengeId: challenge.challenge_id,
        descriptor,
        stepsDone: [],
        fallback: "file_capture",
      });
    };
    reader.readAsDataURL(file);
  };

  const employees = results ?? [];

  return (
    <div className="min-h-screen bg-background text-foreground">
      <div className="mx-auto flex min-h-screen w-full max-w-5xl flex-col px-4 py-6 sm:px-8">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-sm text-muted-foreground">
              {data ? `${data.company.name} · ${data.device.name}` : "Ponto"}
              {slug ? "" : ""}
            </p>
            <p className="text-5xl font-bold tabular-nums sm:text-6xl">{clock}</p>
            <p className="mt-1 capitalize text-muted-foreground">{dateLabel}</p>
          </div>
          <div className="flex items-center gap-2">
            {!online && (
              <Badge variant="destructive" className="gap-1">
                <WifiOff className="h-3.5 w-3.5" /> Sem internet
              </Badge>
            )}
          </div>
        </header>

        {error &&
          screen.kind !== "pin" &&
          screen.kind !== "setpin" &&
          screen.kind !== "activation" && (
            <div className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm">
              {error}
            </div>
          )}

        <main className="flex flex-1 flex-col justify-center py-8">
          {screen.kind === "activation" && (
            <Card className="mx-auto w-full max-w-md">
              <CardHeader>
                <CardTitle>Ativar aparelho de ponto</CardTitle>
                <CardDescription>
                  Cole o token gerado no painel em RH → Ponto → Aparelhos. Ele fica guardado só
                  neste aparelho.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="device-token">Token do aparelho</Label>
                  <Input
                    id="device-token"
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                    placeholder="zlm_ponto_..."
                    autoComplete="off"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    disabled={activating}
                  />
                  <p className="text-xs text-muted-foreground">
                    O token começa com “zlm_ponto_” e tem {DEVICE_TOKEN_LENGTH} caracteres.
                    Cole ele inteiro, sem espaços.
                  </p>
                </div>
                {error && <p className="text-sm text-destructive">{error}</p>}
                <Button
                  className="w-full"
                  size="lg"
                  disabled={activating}
                  onClick={() => void activate()}
                >
                  {activating ? (
                    <>
                      <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Ativando…
                    </>
                  ) : (
                    "Ativar quiosque"
                  )}
                </Button>
              </CardContent>
            </Card>
          )}

          {screen.kind === "loading" && (
            <div className="flex flex-col items-center gap-3 text-muted-foreground">
              <Loader2 className="h-10 w-10 animate-spin" />
              <p>Carregando o ponto…</p>
            </div>
          )}

          {screen.kind === "blocked" && (
            <Card className="mx-auto w-full max-w-md">
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <WifiOff className="h-5 w-5" /> Registro bloqueado
                </CardTitle>
                <CardDescription>{screen.message}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-2">
                {screen.canChangeToken && (
                  <Button className="w-full" size="lg" onClick={changeToken}>
                    <KeyRound className="mr-2 h-5 w-5" /> Trocar token do aparelho
                  </Button>
                )}
                <Button
                  className="w-full"
                  size="lg"
                  variant={screen.canChangeToken ? "outline" : "default"}
                  disabled={!token || retrying}
                  onClick={() => void retryBootstrap()}
                >
                  {retrying ? (
                    <>
                      <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Tentando…
                    </>
                  ) : (
                    "Tentar de novo"
                  )}
                </Button>
              </CardContent>
            </Card>
          )}

          {screen.kind === "idle" && data && (
            <div className="space-y-5">
              <div className="mx-auto w-full max-w-md space-y-3 text-center">
                <p className="text-lg font-medium">Quem vai registrar o ponto?</p>
                <p className="text-sm text-muted-foreground">
                  Busque pelo seu nome ou CPF. Só aparece quem você buscar — confira sua foto
                  antes de continuar.
                </p>
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") void runSearch(); }}
                      placeholder="Seu nome ou CPF completo"
                      className="pl-9"
                      autoComplete="off"
                    />
                  </div>
                  <Button size="lg" disabled={searching} onClick={() => void runSearch()}>
                    {searching ? <Loader2 className="h-5 w-5 animate-spin" /> : "Buscar"}
                  </Button>
                </div>
              </div>
              {results !== null && employees.length === 0 ? (
                <p className="text-center text-muted-foreground">
                  Ninguém encontrado com essa busca. Confira o nome/CPF ou fale com o gestor.
                </p>
              ) : employees.length > 0 ? (
                <div className="mx-auto grid w-full max-w-2xl grid-cols-2 gap-3 sm:grid-cols-3">
                  {employees.map((employee) => (
                    <button
                      key={employee.id}
                      type="button"
                      onClick={() => selectEmployee(employee)}
                      className="flex flex-col items-center gap-2 rounded-xl border bg-card p-4 text-center transition-colors hover:border-primary/60"
                    >
                      <Avatar className="h-20 w-20">
                        {employee.avatar_url && <AvatarImage src={employee.avatar_url} alt="" />}
                        <AvatarFallback className="text-lg">
                          {initials(employee.name)}
                        </AvatarFallback>
                      </Avatar>
                      <span className="w-full truncate font-medium">{employee.name}</span>
                      <span className="text-xs text-muted-foreground">É você? Toque para continuar</span>
                      {!employee.has_pin ? (
                        <Badge variant="outline" className="gap-1">
                          <KeyRound className="h-3 w-3" /> Definir PIN
                        </Badge>
                      ) : (
                        <Badge variant={employee.next_action === "done" ? "secondary" : "outline"}>
                          {NEXT_ACTION_LABEL[employee.next_action]}
                        </Badge>
                      )}
                      {!employee.has_identity && (
                        <span className="text-xs text-muted-foreground">
                          Foto de admissão pendente — registro vai para revisão
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          )}

          {screen.kind === "pin" && (
            <div className="mx-auto w-full max-w-sm space-y-5 text-center">
              <Avatar className="mx-auto h-20 w-20">
                {screen.employee.avatar_url && (
                  <AvatarImage src={screen.employee.avatar_url} alt="" />
                )}
                <AvatarFallback className="text-2xl">
                  {initials(screen.employee.name)}
                </AvatarFallback>
              </Avatar>
              <div>
                <p className="text-xl font-semibold">{screen.employee.name}</p>
                <p className="text-muted-foreground">
                  Próximo registro: {NEXT_ACTION_LABEL[screen.employee.next_action]}
                </p>
              </div>
              <div className="flex justify-center gap-2" aria-label="PIN">
                {Array.from({ length: Math.max(4, pin.length) }).map((_, i) => (
                  <span
                    key={i}
                    className={`h-4 w-4 rounded-full border ${
                      i < pin.length ? "bg-primary" : "bg-transparent"
                    }`}
                  />
                ))}
              </div>
              {error && <p className="text-sm text-destructive">{error}</p>}
              <div className="grid grid-cols-3 gap-2">
                {["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "del"].map((key) =>
                  key === "" ? (
                    <span key="empty" />
                  ) : (
                    <Button
                      key={key}
                      variant="outline"
                      size="lg"
                      className="h-14 text-xl"
                      onClick={() =>
                        setPin((current) =>
                          key === "del" ? current.slice(0, -1) : (current + key).slice(0, 8),
                        )
                      }
                    >
                      {key === "del" ? <Delete className="h-5 w-5" /> : key}
                    </Button>
                  ),
                )}
              </div>
              <div className="flex gap-2">
                <Button
                  variant="ghost"
                  className="flex-1"
                  onClick={() => {
                    setPin("");
                    setError(null);
                    setScreen({ kind: "idle" });
                  }}
                >
                  Cancelar
                </Button>
                <Button
                  className="flex-1"
                  size="lg"
                  disabled={pin.length < 4}
                  onClick={() => void startCamera(screen.employee, pin)}
                >
                  Continuar
                </Button>
              </div>
              <Button variant="link" onClick={() => openSetPin(screen.employee)}>
                <KeyRound className="mr-1 h-4 w-4" />
                Esqueci meu PIN — definir com código do gestor
              </Button>
            </div>
          )}

          {screen.kind === "setpin" && (
            <div className="mx-auto w-full max-w-sm space-y-5 text-center">
              <Avatar className="mx-auto h-20 w-20">
                {screen.employee.avatar_url && (
                  <AvatarImage src={screen.employee.avatar_url} alt="" />
                )}
                <AvatarFallback className="text-2xl">
                  {initials(screen.employee.name)}
                </AvatarFallback>
              </Avatar>
              <div>
                <p className="text-xl font-semibold">{screen.employee.name}</p>
                <p className="text-muted-foreground">
                  {screen.employee.has_pin
                    ? "Redefina seu PIN com o código recebido do gestor."
                    : "Defina seu PIN com o código recebido do gestor."}
                </p>
              </div>
              <div className="space-y-2 text-left">
                <Label htmlFor="credential-code">Código recebido do gestor</Label>
                <Input
                  id="credential-code"
                  value={credentialCode}
                  onChange={(e) => setCredentialCode(e.target.value.toUpperCase().slice(0, 9))}
                  placeholder="Ex.: ABCD-EFGH"
                  autoComplete="off"
                  autoCapitalize="characters"
                  className="text-center text-lg tracking-widest"
                />
              </div>
              <p className="font-medium">
                {pinStage === "new" ? "Digite seu novo PIN" : "Confirme seu novo PIN"}
              </p>
              <div className="flex justify-center gap-2" aria-label="Novo PIN">
                {Array.from({
                  length: Math.max(4, (pinStage === "new" ? newPin : confirmPin).length),
                }).map((_, i) => (
                  <span
                    key={i}
                    className={`h-4 w-4 rounded-full border ${
                      i < (pinStage === "new" ? newPin : confirmPin).length
                        ? "bg-primary"
                        : "bg-transparent"
                    }`}
                  />
                ))}
              </div>
              {error && <p className="text-sm text-destructive">{error}</p>}
              <div className="grid grid-cols-3 gap-2">
                {["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "del"].map((key) =>
                  key === "" ? (
                    <span key="empty" />
                  ) : (
                    <Button
                      key={key}
                      variant="outline"
                      size="lg"
                      className="h-14 text-xl"
                      onClick={() => {
                        const apply = (current: string) =>
                          key === "del" ? current.slice(0, -1) : (current + key).slice(0, 8);
                        if (pinStage === "new") setNewPin(apply);
                        else setConfirmPin(apply);
                      }}
                    >
                      {key === "del" ? <Delete className="h-5 w-5" /> : key}
                    </Button>
                  ),
                )}
              </div>
              <div className="flex gap-2">
                <Button
                  variant="ghost"
                  className="flex-1"
                  disabled={settingPin}
                  onClick={() => {
                    setCredentialCode("");
                    setNewPin("");
                    setConfirmPin("");
                    setPinStage("new");
                    setError(null);
                    setScreen({ kind: "idle" });
                  }}
                >
                  Cancelar
                </Button>
                {pinStage === "new" ? (
                  <Button
                    className="flex-1"
                    size="lg"
                    disabled={newPin.length < 4 || settingPin}
                    onClick={() => {
                      setError(null);
                      setConfirmPin("");
                      setPinStage("confirm");
                    }}
                  >
                    Continuar
                  </Button>
                ) : (
                  <Button
                    className="flex-1"
                    size="lg"
                    disabled={confirmPin.length < 4 || settingPin}
                    onClick={() => void submitSetPin(screen.employee)}
                  >
                    {settingPin ? (
                      <Loader2 className="mr-2 h-5 w-5 animate-spin" />
                    ) : (
                      <KeyRound className="mr-2 h-5 w-5" />
                    )}
                    Definir PIN e registrar
                  </Button>
                )}
              </div>
            </div>
          )}

          {screen.kind === "camera" && (
            <div className="mx-auto w-full max-w-md space-y-4 text-center">
              <div>
                <p className="text-xl font-semibold">{screen.employee.name}</p>
                <p className="text-muted-foreground">
                  {NEXT_ACTION_LABEL[screen.employee.next_action]} — confirme que é você
                </p>
              </div>
              <div className="space-y-1" aria-live="polite">
                <p className="text-lg font-medium">
                  {stepIndex < challengeSteps(screen.challenge).length
                    ? LIVENESS_LABEL[challengeSteps(screen.challenge)[stepIndex]]
                    : "Pronto! Registrando…"}
                </p>
                <p className="text-sm text-muted-foreground">
                  Passo {Math.min(stepIndex + 1, challengeSteps(screen.challenge).length)} de{" "}
                  {challengeSteps(screen.challenge).length}
                  {faceHint ? ` · ${faceHint}` : ""}
                </p>
              </div>
              <div className="relative overflow-hidden rounded-2xl border bg-muted">
                <video
                  ref={videoRef}
                  playsInline
                  muted
                  className="aspect-[3/4] w-full -scale-x-100 object-cover"
                />
                <div
                  aria-hidden
                  className={`pointer-events-none absolute left-1/2 top-1/2 h-[72%] w-[62%] -translate-x-1/2 -translate-y-1/2 rounded-[50%] border-4 ${
                    stepIndex > 0 ? "border-primary" : "border-white/80"
                  } shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]`}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                A conferência do rosto acontece neste aparelho e é comparada com sua foto de
                admissão. Foto impressa ou de outra pessoa não registra.
              </p>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                capture="user"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void captureFromFile(screen.employee, screen.pin, screen.challenge, file);
                  e.target.value = "";
                }}
              />
              <div className="flex gap-2">
                <Button
                  variant="ghost"
                  className="flex-1"
                  onClick={() => {
                    stopCamera();
                    setPin("");
                    setScreen({ kind: "idle" });
                  }}
                >
                  Cancelar
                </Button>
                {cameraFallback && (
                  <Button
                    className="flex-1"
                    size="lg"
                    variant="outline"
                    onClick={() => void captureFallback(screen.employee, screen.pin, screen.challenge)}
                  >
                    <Camera className="mr-2 h-5 w-5" /> Tirar selfie para revisão
                  </Button>
                )}
              </div>
            </div>
          )}

          {screen.kind === "submitting" && (
            <div className="flex flex-col items-center gap-3 text-muted-foreground">
              <Loader2 className="h-10 w-10 animate-spin" />
              <p>Registrando o ponto de {screen.employee.name}…</p>
            </div>
          )}

          {screen.kind === "success" && (
            <div className="flex flex-col items-center gap-3 text-center">
              <CheckCircle2 className="h-20 w-20 text-primary" />
              <p className="text-2xl font-semibold">{screen.result.employee_name}</p>
              <p className="text-lg text-muted-foreground">
                {PUNCH_LABEL[screen.result.punch_type]} registrada às{" "}
                {formatTime(screen.result.punched_at)}
              </p>
              <p className="text-sm text-muted-foreground">
                Próximo registro: {NEXT_ACTION_LABEL[screen.result.next_action]}
              </p>
              {screen.result.identity_status === "pending_review" && (
                <p className="max-w-sm text-sm text-muted-foreground">
                  Identidade pendente de revisão do gestor (foto de admissão ou leitura do rosto).
                  O registro foi feito e será conferido.
                </p>
              )}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
