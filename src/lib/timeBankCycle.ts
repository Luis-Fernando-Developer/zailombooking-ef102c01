// Ciclo de compensação/pagamento do banco de horas (migration 2303).
//
// A empresa já tem UM calendário de apuração do ponto (fechado ou corte
// em dia fixo, company_payroll_settings.apuration_cut_day). O saldo do
// banco usa o mesmo calendário — nada de segundo calendário concorrente
// — e ganha uma DEFASAGEM em meses: o saldo apurado numa competência
// fica disponível para compensar/pagar na folha de competência+defasagem.
//
// Exemplo do Luis (corte dia 15, defasagem 1):
//   01/12–15/12 apura na competência 12/2026 → folha de 01/2027
//   16/12–31/12 apura na competência 01/2027 → folha de 02/2027
// Exemplo ciclo dia 5 a dia 4 (corte dia 4, defasagem 0):
//   05/12–04/01 apura na competência 01/2027 → folha de 01/2027
//
// Cada crédito guarda competência de apuração e folha-alvo gravadas no
// fechamento (migration 2303): mudar a configuração depois não move
// crédito já apurado, e saldo de uma folha não entra de novo na seguinte.

export interface Competence { year: number; month: number }

export function addMonths(c: Competence, months: number): Competence {
  const total = c.year * 12 + (c.month - 1) + months;
  return { year: Math.floor(total / 12), month: (total % 12) + 1 };
}

export function competenceLabel(c: Competence): string {
  return `${String(c.month).padStart(2, "0")}/${c.year}`;
}

/**
 * Competência de apuração de uma data pelo corte da empresa.
 * Corte null = mês fechado (competência = mês da data).
 * Corte dia X: datas até o dia X apuram no mês; depois do dia X,
 * apuram na competência seguinte (janela X+1 do mês anterior a X).
 */
export function apurationCompetenceForDate(dateISO: string, cutDay: number | null): Competence {
  const [year, month, day] = dateISO.slice(0, 10).split("-").map(Number);
  if (!cutDay || day <= cutDay) return { year, month };
  return addMonths({ year, month }, 1);
}

/** Folha-alvo: competência de apuração + defasagem configurada. */
export function targetCompetenceForDate(
  dateISO: string,
  cutDay: number | null,
  lagMonths: number,
): { apuration: Competence; target: Competence } {
  const apuration = apurationCompetenceForDate(dateISO, cutDay);
  return { apuration, target: addMonths(apuration, clampLag(lagMonths)) };
}

export function clampLag(lag: number): number {
  if (!Number.isFinite(lag)) return 0;
  return Math.min(2, Math.max(0, Math.trunc(lag)));
}

export function clampCutDay(cutDay: number | null): number | null {
  if (cutDay === null || !Number.isFinite(cutDay)) return null;
  return Math.min(28, Math.max(1, Math.trunc(cutDay)));
}

/** Janela de apuração de uma competência (mesma regra da folha). */
export function apurationWindow(c: Competence, cutDay: number | null): { start: string; end: string } {
  const iso = (y: number, m: number, d: number) =>
    `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  if (!cutDay) {
    const last = new Date(c.year, c.month, 0).getDate();
    return { start: iso(c.year, c.month, 1), end: iso(c.year, c.month, last) };
  }
  const prev = addMonths(c, -1);
  return { start: iso(prev.year, prev.month, cutDay + 1), end: iso(c.year, c.month, cutDay) };
}

export interface CycleExample {
  windowStart: string;
  windowEnd: string;
  apuration: Competence;
  target: Competence;
}

/**
 * Dois exemplos reais a partir de uma data de referência, para o
 * simulador da configuração: a janela que contém a referência e a
 * janela seguinte, cada uma com a folha em que o saldo entra.
 */
export function cycleExamples(
  referenceISO: string,
  cutDay: number | null,
  lagMonths: number,
): CycleExample[] {
  const first = apurationCompetenceForDate(referenceISO, cutDay);
  return [first, addMonths(first, 1)].map((apuration) => {
    const w = apurationWindow(apuration, cutDay);
    return {
      windowStart: w.start,
      windowEnd: w.end,
      apuration,
      target: addMonths(apuration, clampLag(lagMonths)),
    };
  });
}

/**
 * Trava legal do desenho: a defasagem não pode empurrar a
 * disponibilidade do saldo para além do prazo de compensação
 * configurado. Retorna o alerta ou null.
 */
export function cycleLegalWarning(lagMonths: number, compensationMonths: number): string | null {
  const lag = clampLag(lagMonths);
  if (lag >= compensationMonths) {
    return `Defasagem de ${lag} mês(es) consome todo o prazo de compensação de ` +
      `${compensationMonths} mês(es): o saldo só ficaria disponível quando já estivesse ` +
      "vencido e teria que ser pago. Reduza a defasagem ou aumente o prazo (acordo " +
      "individual: até 6 meses; coletivo: até 12).";
  }
  if (lag > 0 && compensationMonths - lag <= 1) {
    return `Atenção: com defasagem de ${lag} mês(es) sobra só ` +
      `${compensationMonths - lag} mês(es) do prazo de compensação para usar o saldo ` +
      "antes de ele vencer e ter que ser pago.";
  }
  return null;
}

/**
 * Saldo apurado para uma folha-alvo, sem dupla contagem: soma os
 * créditos cuja folha-alvo é esta competência, abatendo compensações
 * e pagamentos registrados até o fim da apuração (FIFO já consumiu os
 * créditos mais antigos no extrato; aqui o restante é o que a folha
 * mostra). Crédito de outra folha-alvo nunca entra nesta.
 */
export interface CycleEntry {
  entry_date: string;
  kind: string;
  minutes: number;
  target_year?: number | null;
  target_month?: number | null;
}

export function balanceForTarget(
  entries: CycleEntry[],
  target: Competence,
  cutDay: number | null,
  lagMonths: number,
): { credited: number; remaining: number } {
  const targetOf = (e: CycleEntry): Competence =>
    e.target_year && e.target_month
      ? { year: e.target_year, month: e.target_month }
      : targetCompetenceForDate(e.entry_date, cutDay, lagMonths).target;
  const isTarget = (e: CycleEntry) =>
    targetOf(e).year === target.year && targetOf(e).month === target.month;
  const credited = entries
    .filter((e) => e.minutes > 0 && isTarget(e))
    .reduce((s, e) => s + e.minutes, 0);
  // FIFO estrito, igual ao extrato: débito consome o crédito mais
  // antigo primeiro, mesmo que ele seja de folha-alvo anterior.
  // Compensação antes da folha-alvo abate do saldo e a folha mostra
  // só o restante; crédito desta folha nunca reaparece na seguinte.
  const sorted = [...entries].sort((a, b) => a.entry_date.localeCompare(b.entry_date));
  const open: Array<{ entry: CycleEntry; remaining: number }> = [];
  let debt = 0;
  for (const e of sorted) {
    if (e.minutes > 0) {
      const used = Math.min(debt, e.minutes);
      debt -= used;
      open.push({ entry: e, remaining: e.minutes - used });
    } else {
      let toConsume = -e.minutes;
      for (const c of open) {
        if (toConsume <= 0) break;
        const used = Math.min(c.remaining, toConsume);
        c.remaining -= used;
        toConsume -= used;
      }
      debt += toConsume;
    }
  }
  const remaining = open
    .filter((c) => isTarget(c.entry))
    .reduce((s, c) => s + c.remaining, 0);
  return { credited, remaining };
}
