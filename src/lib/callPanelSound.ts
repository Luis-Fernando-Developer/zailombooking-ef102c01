// Som do painel de chamadas: reforço de volume sem distorcer.
//
// Limite honesto: nenhum site passa do volume máximo do
// aparelho. A voz do navegador já sai no máximo (volume = 1);
// o que dá para fazer é (1) apito bem mais forte, com
// compressor/limitador para não estourar, (2) repetir o
// anúncio, e (3) deixar o reforço ajustável na TV.

export const CALL_PANEL_VOLUME_MIN = 50;
export const CALL_PANEL_VOLUME_MAX = 200;
export const CALL_PANEL_VOLUME_DEFAULT = 150;
export const CALL_PANEL_ANNOUNCE_REPEATS = 2;

export function clampCallPanelVolume(value: unknown): number {
  if (value === null || value === undefined || value === "") {
    return CALL_PANEL_VOLUME_DEFAULT;
  }
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return CALL_PANEL_VOLUME_DEFAULT;
  return Math.min(
    CALL_PANEL_VOLUME_MAX,
    Math.max(CALL_PANEL_VOLUME_MIN, Math.round(n)),
  );
}

/**
 * Pico do apito antes do compressor. 100% = 0.9 (quase o teto
 * digital); acima disso o compressor segura o excesso, então o
 * som fica mais presente sem virar ruído estourado.
 */
export function beepPeakGain(volumePercent: number): number {
  return (clampCallPanelVolume(volumePercent) / 100) * 0.9;
}

export interface AnnounceCall {
  attendance_code?: string | null;
  client_name?: string | null;
  service_point_name?: string | null;
}

export function announcementText(call: AnnounceCall): string {
  const code = call.attendance_code?.trim();
  const spoken = code
    ? `Senha ${code.split("").join(" ")}`
    : call.client_name ?? "";
  return [
    spoken,
    code && call.client_name ? call.client_name : "",
    call.service_point_name ? `dirija-se a ${call.service_point_name}` : "",
  ]
    .filter(Boolean)
    .join(". ");
}
