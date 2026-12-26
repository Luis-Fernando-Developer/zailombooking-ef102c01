// Identidade facial do ponto — tudo no aparelho, sem IA paga.
//
// A biblioteca face-api.js (código aberto) e os modelos são baixados
// uma vez da CDN pública e rodam no navegador do tablet/computador:
// nenhum vídeo ou foto sai para serviço de IA. O que sai do aparelho
// é só o "descritor" (128 números) da selfie final, que o servidor
// compara com o descritor da foto de admissão. O descritor guardado
// nunca volta para o navegador (tabela só do servidor, migration
// 2340) — quem está no quiosque não consegue lê-lo para repetir.
//
// Limite honesto: a comparação acontece com o descritor calculado
// no aparelho; um aparelho adulterado poderia forjar números. Por
// isso a selfie final fica guardada para auditoria do gestor, o
// desafio de movimentos é sorteado pelo servidor com validade curta
// e divergência vira recusa + registro de tentativa.

export type LivenessStep = "center" | "turn_left" | "turn_right" | "blink" | "approach";

export const LIVENESS_LABEL: Record<LivenessStep, string> = {
  center: "Enquadre o rosto no oval e olhe para a câmera",
  turn_left: "Vire o rosto devagar para a sua esquerda",
  turn_right: "Vire o rosto devagar para a sua direita",
  blink: "Pisque os olhos",
  approach: "Aproxime o rosto da câmera",
};

/** Distância máxima entre descritores para considerar a mesma pessoa. */
export const FACE_MATCH_MAX_DISTANCE = 0.55;
/** Acima disso nem revisão: é outra pessoa (recusa direta). */
export const FACE_MISMATCH_MIN_DISTANCE = 0.68;

export function descriptorDistance(a: number[], b: number[]): number | null {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 128 || b.length !== 128) {
    return null;
  }
  let sum = 0;
  for (let i = 0; i < 128; i++) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) return null;
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

export type FaceVerdict = "verified" | "pending_review" | "mismatch" | "unknown";

export function faceVerdict(distance: number | null): FaceVerdict {
  if (distance === null) return "unknown";
  if (distance <= FACE_MATCH_MAX_DISTANCE) return "verified";
  if (distance >= FACE_MISMATCH_MIN_DISTANCE) return "mismatch";
  return "pending_review";
}

export interface FaceObservation {
  /** Centro do rosto normalizado 0..1 no quadro. */
  centerX: number;
  centerY: number;
  /** Largura do rosto / largura do quadro. */
  widthRatio: number;
  /** Nariz deslocado em relação ao centro dos olhos, -1..1. */
  yaw: number;
  /** Abertura média dos olhos (EAR); piscar derruba o valor. */
  eyeAspect: number;
}

export function isCentered(obs: FaceObservation): boolean {
  return (
    Math.abs(obs.centerX - 0.5) <= 0.16 &&
    Math.abs(obs.centerY - 0.5) <= 0.2 &&
    obs.widthRatio >= 0.28 &&
    obs.widthRatio <= 0.72 &&
    Math.abs(obs.yaw) <= 0.22
  );
}

/**
 * O passo do desafio foi cumprido nesta observação?
 * baseline = observação do passo "center" (para aproximar/piscar,
 * que são relativos). Vídeo SEM espelho: virar para a esquerda da
 * pessoa desloca o nariz para a esquerda da imagem.
 */
export function livenessStepDone(
  step: LivenessStep,
  obs: FaceObservation,
  baseline: FaceObservation | null,
): boolean {
  switch (step) {
    case "center":
      return isCentered(obs);
    case "turn_left":
      return obs.yaw <= -0.34;
    case "turn_right":
      return obs.yaw >= 0.34;
    case "blink":
      return baseline !== null && baseline.eyeAspect > 0.16 && obs.eyeAspect < baseline.eyeAspect * 0.62;
    case "approach":
      return baseline !== null && obs.widthRatio >= Math.max(0.52, baseline.widthRatio * 1.28);
  }
}

/** Sequência válida do servidor: começa no centro, sem repetir passo. */
export function isValidChallengeSteps(steps: unknown): steps is LivenessStep[] {
  if (!Array.isArray(steps) || steps.length < 3 || steps.length > 5) return false;
  if (steps[0] !== "center") return false;
  const allowed: LivenessStep[] = ["center", "turn_left", "turn_right", "blink", "approach"];
  return steps.every((s) => allowed.includes(s as LivenessStep)) && new Set(steps).size === steps.length;
}

// ---------------------------------------------------------------------
// Carregamento da biblioteca/modelos (CDN pública, cache do navegador)
// ---------------------------------------------------------------------

const FACE_API_SCRIPT =
  "https://cdn.jsdelivr.net/npm/face-api.js@0.22.2/dist/face-api.min.js";
const FACE_MODELS_URL =
  "https://cdn.jsdelivr.net/gh/justadudewhohacks/face-api.js@0.22.2/weights";

type FaceApi = any; // biblioteca global sem tipos no projeto
let faceApiPromise: Promise<FaceApi> | null = null;

export function loadFaceApi(): Promise<FaceApi> {
  if (faceApiPromise) return faceApiPromise;
  faceApiPromise = (async () => {
    const w = window as unknown as { faceapi?: FaceApi };
    if (!w.faceapi) {
      await new Promise<void>((resolve, reject) => {
        const script = document.createElement("script");
        script.src = FACE_API_SCRIPT;
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error("face_api_load_failed"));
        document.head.appendChild(script);
      });
    }
    const faceapi = w.faceapi;
    if (!faceapi) throw new Error("face_api_load_failed");
    await Promise.all([
      faceapi.nets.tinyFaceDetector.loadFromUri(FACE_MODELS_URL),
      faceapi.nets.faceLandmark68Net.loadFromUri(FACE_MODELS_URL),
      faceapi.nets.faceRecognitionNet.loadFromUri(FACE_MODELS_URL),
    ]);
    return faceapi;
  })().catch((error) => {
    faceApiPromise = null; // permite tentar de novo (rede voltou)
    throw error;
  });
  return faceApiPromise;
}

function eyeAspectRatio(points: { x: number; y: number }[]): number {
  // EAR clássico com 6 pontos do olho (landmarks 36-41 / 42-47).
  const dist = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.hypot(a.x - b.x, a.y - b.y);
  const horizontal = dist(points[0], points[3]);
  if (horizontal === 0) return 0;
  return (dist(points[1], points[5]) + dist(points[2], points[4])) / (2 * horizontal);
}

export interface DetectedFace {
  observation: FaceObservation;
  descriptor: number[];
  score: number;
}

/** Detecta UM rosto (o maior) num vídeo/canvas/imagem. Null = nenhum. */
export async function detectFace(
  input: HTMLVideoElement | HTMLCanvasElement | HTMLImageElement,
  withDescriptor = true,
): Promise<DetectedFace | null> {
  const faceapi = await loadFaceApi();
  const options = new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.45 });
  let detection = await faceapi.detectSingleFace(input, options).withFaceLandmarks();
  if (!detection) return null;
  if (withDescriptor) {
    detection = await faceapi
      .detectSingleFace(input, options)
      .withFaceLandmarks()
      .withFaceDescriptor();
    if (!detection) return null;
  }
  const width = (input as HTMLVideoElement).videoWidth || input.width;
  const height = (input as HTMLVideoElement).videoHeight || input.height;
  const box = detection.detection.box;
  const landmarks = detection.landmarks;
  const leftEye = landmarks.getLeftEye();
  const rightEye = landmarks.getRightEye();
  const nose = landmarks.getNose();
  const eyeCenterX =
    [...leftEye, ...rightEye].reduce((acc: number, p: { x: number }) => acc + p.x, 0) /
    (leftEye.length + rightEye.length);
  const noseTip = nose[Math.floor(nose.length / 2)] ?? nose[0];
  const eyeDistance = Math.max(
    1,
    Math.abs(
      rightEye.reduce((a: number, p: { x: number }) => a + p.x, 0) / rightEye.length -
        leftEye.reduce((a: number, p: { x: number }) => a + p.x, 0) / leftEye.length,
    ),
  );
  return {
    observation: {
      centerX: (box.x + box.width / 2) / width,
      centerY: (box.y + box.height / 2) / height,
      widthRatio: box.width / width,
      yaw: Math.max(-1, Math.min(1, (noseTip.x - eyeCenterX) / eyeDistance)),
      eyeAspect: (eyeAspectRatio(leftEye) + eyeAspectRatio(rightEye)) / 2,
    },
    descriptor: detection.descriptor ? Array.from(detection.descriptor as Float32Array) : [],
    score: detection.detection.score,
  };
}

/** Descritor da foto de admissão (cadastro feito pelo gestor). */
export async function descriptorFromImageFile(file: File): Promise<number[] | null> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("image_load_failed"));
      img.src = url;
    });
    const detected = await detectFace(img, true);
    return detected && detected.descriptor.length === 128 ? detected.descriptor : null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Hash do CPF para busca no quiosque sem guardar o CPF em texto. */
export async function cpfSearchHash(companyId: string, cpfDigits: string): Promise<string> {
  const data = new TextEncoder().encode(`${companyId}:${cpfDigits}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface AdmissionPhotoAnalysis {
  descriptor: number[] | null;
  issues: string[];
  score: number;
}

/** Análise da foto de admissão: um rosto, de frente, centrado, com
 * tamanho/luz/nitidez suficientes para o ponto reconhecer depois. */
export async function analyzeAdmissionPhoto(file: File | Blob): Promise<AdmissionPhotoAnalysis> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("image_load_failed"));
      img.src = url;
    });
    const issues: string[] = [];
    if (Math.min(img.naturalWidth, img.naturalHeight) < 480) {
      issues.push("Foto pequena demais: tire de novo, mais perto.");
    }
    // Luz e nitidez (variância do cinza) numa miniatura.
    const c = document.createElement("canvas");
    c.width = 160; c.height = Math.max(1, Math.round(160 * img.naturalHeight / img.naturalWidth));
    const ctx = c.getContext("2d");
    if (ctx) {
      ctx.drawImage(img, 0, 0, c.width, c.height);
      const px = ctx.getImageData(0, 0, c.width, c.height).data;
      let sum = 0, sum2 = 0, n = 0;
      for (let i = 0; i < px.length; i += 16) {
        const g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
        sum += g; sum2 += g * g; n++;
      }
      const mean = sum / n, sd = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
      if (mean < 55) issues.push("Foto escura: melhore a luz no rosto.");
      if (mean > 225) issues.push("Foto estourada de luz: afaste da luz forte.");
      if (sd < 18) issues.push("Foto sem nitidez/contraste: limpe a lente e segure firme.");
    }
    const detected = await detectFace(img, true).catch(() => null);
    if (!detected || detected.descriptor.length !== 128) {
      return { descriptor: null, issues: [...issues, "Rosto não reconhecido: foto de frente, só esta pessoa no quadro."], score: 0 };
    }
    const o = detected.observation;
    if (detected.score < 0.6) issues.push("Rosto pouco nítido para o ponto: tire de novo com boa luz.");
    if (Math.abs(o.centerX - 0.5) > 0.18 || Math.abs(o.centerY - 0.5) > 0.22)
      issues.push("Centralize o rosto no quadro.");
    if (o.widthRatio < 0.25) issues.push("Rosto pequeno: aproxime a câmera.");
    if (o.widthRatio > 0.8) issues.push("Rosto perto demais: afaste um pouco.");
    if (Math.abs(o.yaw) > 0.25) issues.push("Olhe de frente para a câmera, sem virar o rosto.");
    return { descriptor: issues.length ? null : detected.descriptor, issues, score: detected.score };
  } finally { URL.revokeObjectURL(url); }
}
