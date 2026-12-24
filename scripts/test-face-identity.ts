// Teste puro do ponto seguro (2340): distância/veredito do rosto,
// passos da prova de vida e validade do desafio sorteado.
import {
  descriptorDistance,
  faceVerdict,
  isCentered,
  isValidChallengeSteps,
  livenessStepDone,
  type FaceObservation,
} from "../src/lib/faceIdentity";

let failures = 0;
function check(name: string, condition: boolean) {
  if (!condition) {
    failures++;
    console.error(`FALHOU: ${name}`);
  }
}

const base = Array.from({ length: 128 }, () => 0.1);
const near = base.map((v) => v + 0.01);
const far = base.map((v) => v + 0.2);
check("mesma pessoa perto", (descriptorDistance(base, near) ?? 9) < 0.2);
check("outra pessoa longe", (descriptorDistance(base, far) ?? 0) > 2);
check("descritor inválido", descriptorDistance(base, [1, 2]) === null);
check("veredito verificado", faceVerdict(0.4) === "verified");
check("veredito dúvida revisa", faceVerdict(0.6) === "pending_review");
check("veredito outra pessoa recusa", faceVerdict(0.8) === "mismatch");
check("veredito sem leitura", faceVerdict(null) === "unknown");

const center: FaceObservation = { centerX: 0.5, centerY: 0.5, widthRatio: 0.4, yaw: 0, eyeAspect: 0.3 };
check("centrado no oval", isCentered(center));
check("fora do oval", !isCentered({ ...center, centerX: 0.9 }));
check("longe demais", !isCentered({ ...center, widthRatio: 0.1 }));
check("passo centro", livenessStepDone("center", center, null));
check("virar esquerda (espelho)", livenessStepDone("turn_left", { ...center, yaw: 0.4 }, center));
check("virar direita (espelho)", livenessStepDone("turn_right", { ...center, yaw: -0.4 }, center));
check("não virou", !livenessStepDone("turn_left", { ...center, yaw: 0.1 }, center));
check("piscou", livenessStepDone("blink", { ...center, eyeAspect: 0.12 }, center));
check("olho aberto não é piscar", !livenessStepDone("blink", center, center));
check("aproximou", livenessStepDone("approach", { ...center, widthRatio: 0.56 }, center));
check("não aproximou", !livenessStepDone("approach", { ...center, widthRatio: 0.44 }, center));

check("desafio válido", isValidChallengeSteps(["center", "blink", "turn_left", "approach"]));
check("desafio sem centro", !isValidChallengeSteps(["blink", "turn_left", "approach"]));
check("desafio repetido", !isValidChallengeSteps(["center", "blink", "blink"]));
check("desafio curto", !isValidChallengeSteps(["center", "blink"]));

if (failures > 0) {
  console.error(`${failures} falha(s)`);
  process.exit(1);
}
console.log("test-face-identity: ok");
