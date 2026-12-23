// Testes puros do autônomo (2318): slots pela disponibilidade,
// folga sem disponibilidade, PA sem ponto (fixo continua travado).
// Rodar: bun run scripts/test-autonomous-slots.ts
import assert from "node:assert/strict";
import {
  autonomousDayError,
  autonomousSlots,
} from "../src/lib/autonomousAvailability";
import { canClaimServicePoint } from "../src/lib/servicePoints";

let passed = 0;
const check = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

check("09-18 intervalo 12-13 gera slots fora do intervalo", () => {
  const slots = autonomousSlots({
    day: { startTime: "09:00", endTime: "18:00", breakStart: "12:00", breakEnd: "13:00" },
    durationMinutes: 60,
    stepMinutes: 30,
  });
  assert.ok(slots.includes("09:00"));
  assert.ok(slots.includes("11:00")); // termina 12:00, antes do intervalo
  assert.ok(!slots.includes("11:30")); // invadiria o intervalo
  assert.ok(!slots.includes("12:00"));
  assert.ok(!slots.includes("12:30"));
  assert.ok(slots.includes("13:00"));
  assert.ok(slots.includes("17:00")); // último que cabe até 18:00
  assert.ok(!slots.includes("17:30"));
});

check("sem disponibilidade é folga: zero slots", () => {
  assert.deepEqual(autonomousSlots({ day: null, durationMinutes: 60 }), []);
  assert.deepEqual(
    autonomousSlots({ day: { startTime: null, endTime: null }, durationMinutes: 60 }),
    [],
  );
});

check("empresa aberta limita a disponibilidade", () => {
  const slots = autonomousSlots({
    day: { startTime: "07:00", endTime: "20:00" },
    durationMinutes: 60,
    stepMinutes: 60,
    companyOpen: "09:00",
    companyClose: "18:00",
  });
  assert.equal(slots[0], "09:00");
  assert.equal(slots[slots.length - 1], "17:00");
});

check("cadastro inválido explica em português", () => {
  assert.match(
    autonomousDayError({ startTime: "18:00", endTime: "09:00" }) ?? "",
    /fim precisa ser depois do início/,
  );
  assert.match(
    autonomousDayError({
      startTime: "09:00", endTime: "18:00", breakStart: "12:00", breakEnd: null,
    }) ?? "",
    /início e o fim do intervalo/,
  );
  assert.equal(
    autonomousDayError({
      startTime: "09:00", endTime: "18:00", breakStart: "12:00", breakEnd: "13:00",
    }),
    null,
  );
});

const point = { id: "pa1", is_active: true };

check("PA do autônomo sem ponto: pode escolher ao chegar", () => {
  const r = canClaimServicePoint({
    clockState: "not_arrived",
    point,
    occupiedByEmployeeId: null,
    employeeId: "auto1",
    isAutonomous: true,
  });
  assert.equal(r.ok, true);
});

check("PA do fixo sem ponto: continua bloqueado", () => {
  const r = canClaimServicePoint({
    clockState: "not_arrived",
    point,
    occupiedByEmployeeId: null,
    employeeId: "fixo1",
  });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? "", /Bata o ponto de entrada/);
});

check("um PA por pessoa: ocupado por outro bloqueia os dois", () => {
  for (const isAutonomous of [true, false]) {
    const r = canClaimServicePoint({
      clockState: "working",
      point,
      occupiedByEmployeeId: "outro",
      employeeId: "eu",
      isAutonomous,
    });
    assert.equal(r.ok, false);
  }
});

console.log(`\n${passed} testes passaram`);
