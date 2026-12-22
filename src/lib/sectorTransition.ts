// Troca de setor x escala (2026-12-22).
//
// Regra: funcionário que muda de setor TERMINA o ciclo vigente da escala
// antiga (não quebra folga de domingo já programada nem ponto/folha do
// período) e entra no novo setor a partir do dia seguinte ao fim desse
// ciclo. O RH pode escolher "mudar já a partir de hoje": aí a escala
// antiga dele é encerrada de hoje em diante (dias passados e batidas
// ficam) e ele entra na geração do novo setor já.
//
// A vigência fica registrada em schedule_sector_transitions (migration
// 2306); a geração por setor lê a transição e nunca gera o mesmo
// funcionário em dois setores no mesmo dia.

export type SectorTransitionMode = "cycle_end" | "immediate";

export interface SectorTransition {
  employeeId: string;
  fromSectorId: string | null;
  toSectorId: string | null;
  /** Primeiro dia em que vale a escala do novo setor (YYYY-MM-DD). */
  effectiveDate: string;
  mode: SectorTransitionMode;
}

export function addDaysISODate(iso: string, days: number): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Data em que a escala do novo setor passa a valer.
 * - immediate: hoje.
 * - cycle_end: dia seguinte ao fim do ciclo vigente; sem ciclo vigente
 *   (nenhuma escala aprovada cobrindo hoje em diante), hoje.
 */
export function transitionEffectiveDate(
  mode: SectorTransitionMode,
  today: string,
  currentCycleEnd: string | null,
): string {
  if (mode === "immediate") return today;
  if (!currentCycleEnd || currentCycleEnd < today) return today;
  return addDaysISODate(currentCycleEnd, 1);
}

/** O funcionário já pertence à escala deste setor neste dia? */
export function belongsToSectorOn(
  transition: SectorTransition | null,
  sectorId: string,
  date: string,
): boolean {
  if (!transition) return true;
  if (transition.toSectorId === sectorId) return date >= transition.effectiveDate;
  if (transition.fromSectorId === sectorId) return date < transition.effectiveDate;
  return true;
}

/**
 * Filtra as entradas geradas para um setor respeitando as transições:
 * quem ainda está terminando o ciclo antigo não entra no novo setor
 * antes da vigência, e quem saiu não é gerado no setor antigo depois dela.
 */
export function filterEntriesByTransitions<T extends { employeeId: string; date: string }>(
  entries: T[],
  transitions: SectorTransition[],
  sectorId: string,
): T[] {
  if (!transitions.length) return entries;
  const byEmployee = new Map(transitions.map((t) => [t.employeeId, t]));
  return entries.filter((entry) =>
    belongsToSectorOn(byEmployee.get(entry.employeeId) ?? null, sectorId, entry.date.slice(0, 10)),
  );
}

/** Transição mais recente de cada funcionário (a que governa a escala). */
export function latestTransitionByEmployee(
  rows: Array<{
    employee_id: string;
    from_sector_id: string | null;
    to_sector_id: string | null;
    effective_date: string;
    mode: string;
    created_at?: string;
  }>,
): Map<string, SectorTransition> {
  const sorted = [...rows].sort((a, b) =>
    String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")),
  );
  const map = new Map<string, SectorTransition>();
  for (const row of sorted) {
    if (map.has(row.employee_id)) continue;
    map.set(row.employee_id, {
      employeeId: row.employee_id,
      fromSectorId: row.from_sector_id,
      toSectorId: row.to_sector_id,
      effectiveDate: String(row.effective_date).slice(0, 10),
      mode: row.mode === "immediate" ? "immediate" : "cycle_end",
    });
  }
  return map;
}

export function fmtDateBR(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
}

/** Aviso em português mostrado na Estrutura e na prévia do novo setor. */
export function transitionNotice(
  employeeName: string,
  toSectorName: string,
  effectiveDate: string,
  today: string,
): string {
  if (effectiveDate <= today) {
    return `${employeeName} já entra na escala do setor ${toSectorName} a partir de hoje (${fmtDateBR(today)}).`;
  }
  return `${employeeName} entra na escala do setor ${toSectorName} a partir de ${fmtDateBR(effectiveDate)}; até lá segue a escala atual.`;
}
