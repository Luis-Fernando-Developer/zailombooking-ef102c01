// Posse temporaria da empresa (Luis, 2026-12-23 15:19-15:30).
// Relogio puro usado pela tela, pela Edge Function e pelos testes:
// confirmar a criacao abre 24h para vincular o proprietario real;
// outro e-mail tem mais 24h para ativar; 48h sem fechar encerra.
export type OwnershipStatus =
  | "awaiting_company_confirmation"
  | "temporary"
  | "awaiting_real_owner"
  | "permanent"
  | "closed_refunded"
  | "closed";

export const HOUR = 3600_000;
export const confirmRemindersDue = (createdAt: number, confirmedAt: number | null, sent: number[], now: number): number[] => {
  if (confirmedAt) return [];
  return [30, 60].filter((m) => now >= createdAt + m * 60_000 && !sent.includes(m));
};
export const linkDeadline = (confirmedAt: number) => confirmedAt + 24 * HOUR;
export const activationDeadline = (linkedAt: number) => linkedAt + 24 * HOUR;
export const linkRemindersDue = (confirmedAt: number, linkedAt: number | null, sent: number[], now: number): number[] => {
  if (linkedAt) return [];
  return [3, 6, 9, 12, 15, 18, 21].filter((h) => now >= confirmedAt + h * HOUR && now < linkDeadline(confirmedAt) && !sent.includes(h));
};
export const isSameOwnerEmail = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase() && a.trim() !== "";
export const ownershipExpired = (s: { status: OwnershipStatus; confirmedAt: number | null; linkedAt: number | null }, now: number): boolean => {
  if (s.status === "temporary" && s.confirmedAt) return now >= linkDeadline(s.confirmedAt);
  if (s.status === "awaiting_real_owner" && s.linkedAt) return now >= activationDeadline(s.linkedAt);
  return false;
};
/** Temporario so enxerga Colaboradores; permanente/existente ve tudo do papel. */
export const menuAllowedDuringOwnership = (status: OwnershipStatus | null, url: string): boolean => {
  if (!status || status === "permanent") return true;
  if (status === "temporary" || status === "awaiting_real_owner") return url === "/admin/colaboradores";
  return false;
};
