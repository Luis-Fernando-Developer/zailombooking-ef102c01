import {
  announcementText,
  beepPeakGain,
  CALL_PANEL_ANNOUNCE_REPEATS,
  clampCallPanelVolume,
} from "../src/lib/callPanelSound";

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

assert(clampCallPanelVolume("150") === 150, "volume salvo");
assert(clampCallPanelVolume(999) === 200, "teto do reforço");
assert(clampCallPanelVolume(1) === 50, "piso do reforço");
assert(clampCallPanelVolume(null) === 150, "padrão reforçado");
assert(beepPeakGain(100) === 0.9, "100% quase no teto digital");
assert(beepPeakGain(200) === 1.8, "200% entra no compressor");
assert(beepPeakGain(50) === 0.45, "50% metade");
assert(CALL_PANEL_ANNOUNCE_REPEATS === 2, "anúncio repetido");
assert(
  announcementText({
    attendance_code: "517888",
    client_name: "Cliente",
    service_point_name: "cadeira 2",
  }) === "Senha 5 1 7 8 8 8. Cliente. dirija-se a cadeira 2",
  "texto falado",
);
assert(
  announcementText({ client_name: "Cliente" }) === "Cliente",
  "sem senha fala o nome",
);
console.log("call panel sound ok");
