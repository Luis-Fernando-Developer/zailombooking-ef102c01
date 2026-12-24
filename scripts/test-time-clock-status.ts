// Teste puro do status do ponto durante o dia (sem rede/banco):
//   bun run scripts/test-time-clock-status.ts
//
// Regra do Luis (24/12/2026 + refino): dia normal tem 4 batidas.
// Com 1 ou 4 nunca aparece "Incompleto — resolver" durante o dia.
// Com 2 (saiu pro intervalo, sem a 3ª) o resolver aparece quando
// passar o intervalo programado da empresa + 1h sem retorno
// (intervalo 1h, saiu 11:00 -> 13:00; intervalo 2h -> 3h depois da
// saída). Com 3 (voltou, sem saída) só depois da jornada/saída
// esperada (+ tolerância). Durante o dia: trabalhando / em
// intervalo / voltou do intervalo, sem pendência. Dia encerrado com
// batida faltando é pendência real (resolver).
import {
  dayClockState,
  forgotBreakReturnCorrection,
  dayStatusLabel,
  incompleteReason,
  isDayInProgress,
  isPendingDay,
  type DayPunches,
} from "../src/lib/timeClock";

let failures = 0;
function check(name: string, condition: boolean) {
  if (!condition) {
    failures++;
    console.error(`FALHOU: ${name}`);
  } else {
    console.log(`ok: ${name}`);
  }
}

// Jornada de referência: 24/12/2026, 07:00–16:24, intervalo
// programado de 1h, tolerância de hora extra de 5 min. Corte do
// resolver: 2 batidas = saída pro intervalo + 1h + 1h; 3 batidas =
// fim da jornada + tolerância (16:29); só entrada = fim do dia.
const RESOLVER_3 = "2026-12-24T16:29:00-03:00";
const RESOLVER_1 = "2026-12-25T00:00:00-03:00";
const at = (hhmm: string, date = "2026-12-24") => `${date}T${hhmm}:00-03:00`;

function day(partial: Partial<DayPunches>): DayPunches {
  return {
    work_date: "2026-12-24",
    status: "incomplete",
    clock_in_at: null,
    break_start_at: null,
    break_end_at: null,
    clock_out_at: null,
    incomplete_reason: null,
    resolver_after_at: null,
    ...partial,
  };
}

// 1 batida hoje de manhã (caso do Luis: entrada 10:16, tela 10:17).
const oneMorning = day({
  clock_in_at: at("10:16"),
  incomplete_reason: "Falta saída final",
  resolver_after_at: RESOLVER_1,
});
check("1 batida de manhã: trabalhando", dayClockState(oneMorning, { now: at("10:17") }) === "working");
check("1 batida de manhã: rótulo Trabalhando", dayStatusLabel(oneMorning, { now: at("10:17") }) === "Trabalhando");
check("1 batida de manhã: sem pendência", !isPendingDay(oneMorning, { now: at("10:17") }));
check("1 batida de manhã: sem motivo", incompleteReason(oneMorning, { now: at("10:17") }) === null);
check("1 batida: em curso", isDayInProgress(oneMorning, { now: at("10:17") }));

// 1 batida à noite, depois do fim da jornada, mas ainda hoje: pode
// estar trabalhando (hora extra/sem intervalo) — sem resolver.
check("1 batida 18:00 hoje: ainda trabalhando", dayClockState(oneMorning, { now: at("18:00") }) === "working");
check("1 batida 18:00 hoje: sem pendência", !isPendingDay(oneMorning, { now: at("18:00") }));

// 2 batidas durante o intervalo.
const twoOnBreak = day({
  clock_in_at: at("07:00"),
  break_start_at: at("12:00"),
  resolver_after_at: at("14:00"), // 12:00 + intervalo 1h + 1h
});
check("2 batidas no intervalo: em intervalo", dayClockState(twoOnBreak, { now: at("12:30") }) === "on_break");
check("2 batidas no intervalo: sem pendência", !isPendingDay(twoOnBreak, { now: at("12:30") }));
check("2 batidas 13:59 (intervalo+1h ainda não passou): sem pendência", !isPendingDay(twoOnBreak, { now: at("13:59") }));

// 2 batidas depois do intervalo programado + 1h sem retorno: resolver.
check("2 batidas 14:00 (corte): pendente", isPendingDay(twoOnBreak, { now: at("14:00") }));
check("2 batidas após corte: incompleto", dayClockState(twoOnBreak, { now: at("15:00") }) === "incomplete");
check(
  "2 batidas após corte: motivo diz as duas hipóteses",
  (incompleteReason(twoOnBreak, { now: at("15:00") }) ?? "").includes("ido embora no intervalo"),
);

// Exemplos do Luis: intervalo 1h saiu 11:00 -> resolver 13:00;
// intervalo 2h -> resolver 3h depois da saída (14:00). Sem
// resolver_after_at, a tela calcula pelo intervalo programado.
const luisOneHour = day({ clock_in_at: at("07:00"), break_start_at: at("11:00") });
check("intervalo 1h saiu 11:00, 12:59: sem pendência",
  !isPendingDay(luisOneHour, { now: at("12:59"), breakDurationMinutes: 60 }));
check("intervalo 1h saiu 11:00, 13:00: resolver",
  isPendingDay(luisOneHour, { now: at("13:00"), breakDurationMinutes: 60 }));
check("intervalo 2h saiu 11:00, 13:59: sem pendência",
  !isPendingDay(luisOneHour, { now: at("13:59"), breakDurationMinutes: 120 }));
check("intervalo 2h saiu 11:00, 14:00: resolver",
  isPendingDay(luisOneHour, { now: at("14:00"), breakDurationMinutes: 120 }));

// 3 batidas: voltou do intervalo, ainda trabalhando.
const threeReturned = day({
  clock_in_at: at("07:00"),
  break_start_at: at("12:00"),
  break_end_at: at("13:00"),
  resolver_after_at: RESOLVER_3,
});
check("3 batidas à tarde: voltou do intervalo", dayClockState(threeReturned, { now: at("15:00") }) === "returned");
check(
  "3 batidas à tarde: rótulo voltou",
  dayStatusLabel(threeReturned, { now: at("15:00") }) === "Trabalhando — voltou do intervalo",
);
check("3 batidas à tarde: sem pendência", !isPendingDay(threeReturned, { now: at("15:00") }));

// 3 batidas esquecendo a volta do intervalo, depois do fim: a batida
// das 16:20 foi registrada como retorno (sequência do quiosque), mas
// o dia cai em resolver em vez de parecer intervalo gigante completo.
const threeForgotReturn = day({
  clock_in_at: at("07:00"),
  break_start_at: at("12:00"),
  break_end_at: at("16:20"),
  resolver_after_at: RESOLVER_3,
});
check("3 batidas sem saída após fim: pendente", isPendingDay(threeForgotReturn, { now: at("17:00") }));
check(
  "3 batidas sem saída após fim: falta saída final",
  incompleteReason(threeForgotReturn, { now: at("17:00") }) === "Falta saída final",
);

// 3 batidas com saída final sem retorno (ajuste/manual): resolver na
// hora, mesmo antes do fim da jornada — nenhuma batida futura
// conserta, e não vira intervalo gigante.
const threeOutNoReturn = day({
  clock_in_at: at("07:00"),
  break_start_at: at("12:00"),
  clock_out_at: at("16:20"),
  resolver_after_at: RESOLVER_3,
});
check("entrada+intervalo+saída sem retorno: pendente já", isPendingDay(threeOutNoReturn, { now: at("16:21") }));
check(
  "entrada+intervalo+saída: motivo pede conferir o período",
  (incompleteReason(threeOutNoReturn, { now: at("16:21") }) ?? "").includes(
    "confira se trabalhou depois do intervalo",
  ),
);

// 4 batidas: completo, sem pendência em nenhum horário.
const four = day({
  status: "complete",
  clock_in_at: at("07:00"),
  break_start_at: at("12:00"),
  break_end_at: at("13:00"),
  clock_out_at: at("16:24"),
});
check("4 batidas: completo", dayClockState(four, { now: at("17:00") }) === "complete");
check("4 batidas: sem pendência", !isPendingDay(four, { now: at("17:00") }));

// Entrada+saída sem intervalo: completo (intervalo suprimido é
// alerta próprio, não pendência de batida).
const inOut = day({ status: "complete", clock_in_at: at("07:00"), clock_out_at: at("11:00") });
check("entrada+saída: completo", dayClockState(inOut, { now: at("12:00") }) === "complete");
check("entrada+saída: sem pendência", !isPendingDay(inOut, { now: at("12:00") }));

// Dia passado com 1 batida: a regra "1 não aparece" é do dia em
// curso; dia encerrado só com entrada é pendência real.
const pastOne = day({
  work_date: "2026-12-23",
  clock_in_at: at("07:00", "2026-12-23"),
  resolver_after_at: "2026-12-24T00:00:00-03:00",
});
check("dia passado 1 batida: pendente", isPendingDay(pastOne, { now: at("08:00") }));
check("dia passado 1 batida: incompleto", dayClockState(pastOne, { now: at("08:00") }) === "incomplete");
check(
  "dia passado 1 batida: motivo só entrada",
  (incompleteReason(pastOne, { now: at("08:00") }) ?? "").includes("Só a entrada"),
);

// Sem resolver_after_at (migration não aplicada): 2 batidas a tela
// calcula saída pro intervalo + 60 (padrão) + 60 = 14:00; 1/3
// batidas caem no fim do work_date.
const legacyTwo = day({ clock_in_at: at("07:00"), break_start_at: at("12:00") });
check("sem corte gravado, 13:30: em intervalo sem pendência",
  dayClockState(legacyTwo, { now: at("13:30") }) === "on_break" && !isPendingDay(legacyTwo, { now: at("13:30") }));
check("sem corte gravado, 14:00: pendente",
  isPendingDay(legacyTwo, { now: at("14:00") }));
check("sem corte gravado, amanhã: pendente",
  isPendingDay(legacyTwo, { now: at("08:00", "2026-12-25") }));

// Plantão que vira a meia-noite: entrada 19:00 de ontem, agora 06:00
// de hoje, corte gravado no fim do plantão + tolerância (07:05).
const overnight = day({
  work_date: "2026-12-23",
  clock_in_at: at("19:00", "2026-12-23"),
  resolver_after_at: at("07:05"),
});
check("plantão noturno 06:00: trabalhando", dayClockState(overnight, { now: at("06:00") }) === "working");
check("plantão noturno 06:00: sem pendência", !isPendingDay(overnight, { now: at("06:00") }));
check("plantão noturno 07:06 sem saída: pendente", isPendingDay(overnight, { now: at("07:06") }));

// 0 batidas: aguardando/falta/folga vêm do resumo gravado.
check("0 batidas aguardando", dayClockState(day({ status: "awaiting" }), { now: at("06:00") }) === "awaiting");
check("0 batidas falta", dayClockState(day({ status: "absent" }), { now: at("18:00") }) === "absent");
check("0 batidas folga", dayClockState(day({ status: "day_off" }), { now: at("18:00") }) === "day_off");
check("0 batidas sem pendência", !isPendingDay(day({ status: "absent" }), { now: at("18:00") }));

// Folga/sem escala com batida em curso: trabalhando, sem pendência;
// dia encerrado incompleto vira resolver pelo fim do dia.
const dayOffWorking = day({ status: "working", clock_in_at: at("09:00"), resolver_after_at: RESOLVER_1 });
check("folga com entrada hoje: trabalhando", dayClockState(dayOffWorking, { now: at("10:00") }) === "working");
check("folga com entrada hoje: sem pendência", !isPendingDay(dayOffWorking, { now: at("10:00") }));

// Sequência impossível e duplicada: resolver na hora, mesmo de manhã.
const impossible = day({ break_end_at: at("13:00") });
check("retorno sem saída pro intervalo: pendente já", isPendingDay(impossible, { now: at("13:05") }));
const duplicated = day({
  clock_in_at: at("07:00"),
  break_start_at: at("12:00"),
  break_end_at: at("13:00"),
  clock_out_at: at("16:24"),
  incomplete_reason: "Batida duplicada no dia — confira os registros",
});
check("duplicada gravada: pendente mesmo com 4 tipos", isPendingDay(duplicated, { now: at("17:00") }));

// Esqueceu a volta mas trabalhou: retorno corrigido no fim do
// intervalo dele (1h: saiu 12:00, volta 13:00; folha desconta só
// 60min, resto trabalhado). Intervalo dele de 2h: volta 14:00.
check("correção volta esquecida intervalo 1h",
  forgotBreakReturnCorrection(at("12:00"), 60).breakEndAt === new Date(at("13:00")).toISOString());
check("correção volta esquecida intervalo dele 2h",
  forgotBreakReturnCorrection(at("12:00"), 120).breakMinutes === 120);
check("correção sem intervalo programado cai em 60",
  forgotBreakReturnCorrection(at("12:00"), null).breakMinutes === 60);

if (failures > 0) {
  console.error(`${failures} teste(s) falharam`);
  process.exit(1);
}
console.log("Todos os testes de status do ponto passaram.");
