// Hora local do agendamento para exibição.
// booking_time é TIME puro ("08:00:00"); start_time é timestamptz ISO
// ("2026-12-29T11:00:00+00:00") — fatiar slice(0,5) do ISO mostrava
// "2026-" e split('T')[1] mostrava a hora do offset, não a local.
export function bookingTimeHHMM(
  booking: { booking_time?: unknown; start_time?: unknown } | null | undefined,
): string {
  const bt = booking?.booking_time;
  if (typeof bt === "string" && bt && !bt.includes("T")) return bt.slice(0, 5);
  const st = booking?.start_time;
  if (typeof st === "string" && st) {
    if (!st.includes("T")) return st.slice(0, 5);
    const d = new Date(st);
    if (!Number.isNaN(d.getTime())) {
      return new Intl.DateTimeFormat("pt-BR", {
        hour: "2-digit", minute: "2-digit", hour12: false,
        timeZone: "America/Sao_Paulo",
      }).format(d);
    }
  }
  return "--:--";
}
