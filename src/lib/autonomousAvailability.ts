// Disponibilidade do autônomo (2318): ele não entra na escala dos
// fixos — a agenda dele é o dia que ele cadastra em
// employee_availability (início, fim e intervalo). Sem
// disponibilidade no dia é folga: nenhum horário é oferecido.
// Regra pura espelhada no ramo autônomo de get_available_slots;
// o banco é a trava de verdade (empresa aberta, bloqueios,
// agendamentos, holds e antecedência entram lá).

export interface AutonomousDay {
  startTime: string | null; // "09:00"
  endTime: string | null;
  breakStart?: string | null;
  breakEnd?: string | null;
}

export function hhmmToMinutes(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = String(value).match(/(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export function minutesToHHMM(total: number): string {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/**
 * Horários oferecidos de um autônomo num dia: da disponibilidade
 * dele, limitada à janela da empresa aberta, fora do intervalo
 * (que não encolhe) e cabendo a duração inteira do serviço.
 * Sem disponibilidade válida, lista vazia (folga).
 */
export function autonomousSlots(input: {
  day: AutonomousDay | null | undefined;
  durationMinutes: number;
  stepMinutes?: number;
  companyOpen?: string | null;
  companyClose?: string | null;
}): string[] {
  const start = hhmmToMinutes(input.day?.startTime);
  const end = hhmmToMinutes(input.day?.endTime);
  if (start == null || end == null || end <= start) return [];

  let from = start;
  let to = end;
  const open = hhmmToMinutes(input.companyOpen);
  const close = hhmmToMinutes(input.companyClose);
  if (open != null && close != null && close > open) {
    from = Math.max(from, open);
    to = Math.min(to, close);
  }
  if (to <= from) return [];

  const breakStart = hhmmToMinutes(input.day?.breakStart);
  const breakEnd = hhmmToMinutes(input.day?.breakEnd);
  const hasBreak =
    breakStart != null && breakEnd != null && breakEnd > breakStart;

  const duration = Math.max(1, input.durationMinutes || 30);
  const step = Math.max(5, input.stepMinutes || 30);
  const slots: string[] = [];
  for (let cur = from; cur + duration <= to; cur += step) {
    if (hasBreak && cur < breakEnd! && cur + duration > breakStart!) continue;
    slots.push(minutesToHHMM(cur));
  }
  return slots;
}

/** Erro de cadastro da disponibilidade, em português (null = ok). */
export function autonomousDayError(day: AutonomousDay): string | null {
  const start = hhmmToMinutes(day.startTime);
  const end = hhmmToMinutes(day.endTime);
  if (start == null || end == null) {
    return "Informe o início e o fim do seu dia de atendimento.";
  }
  if (end <= start) {
    return "O fim precisa ser depois do início. Confira os horários.";
  }
  const breakStart = hhmmToMinutes(day.breakStart);
  const breakEnd = hhmmToMinutes(day.breakEnd);
  if ((breakStart == null) !== (breakEnd == null)) {
    return "Informe o início e o fim do intervalo, ou deixe os dois em branco.";
  }
  if (breakStart != null && breakEnd != null) {
    if (breakEnd <= breakStart) {
      return "O fim do intervalo precisa ser depois do início do intervalo.";
    }
    if (breakStart < start || breakEnd > end) {
      return "O intervalo precisa ficar dentro do seu horário de atendimento.";
    }
  }
  return null;
}
