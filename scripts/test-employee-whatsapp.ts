import {
  normalizeWhatsappPhone, whatsappPhoneError, employeeWhatsappEnabled,
  employeeNoticeDedupeKey, reallocationRecipients,
} from "../src/lib/employeeWhatsapp";

let pass = 0, fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? "ok" : "FAIL"} ${name}`);
  ok ? pass++ : fail++;
};
eq("normaliza com mascara", normalizeWhatsappPhone("(11) 99999-8888"), "5511999998888");
eq("normaliza com DDI", normalizeWhatsappPhone("+55 21 98765-4321"), "5521987654321");
eq("fixo 10 digitos", normalizeWhatsappPhone("11 3456-7890"), "551134567890");
eq("curto invalido", normalizeWhatsappPhone("99999"), null);
eq("sem 9 invalido", normalizeWhatsappPhone("11 89999-8888"), null);
eq("erro em portugues", whatsappPhoneError("123")?.includes("DDD"), true);
eq("vazio sem erro", whatsappPhoneError(""), null);
const base = { whatsapp_notice_phone: "11999998888", whatsapp_notice_opt_in_at: "2026-12-23T12:00:00Z" };
eq("com opt-in envia", employeeWhatsappEnabled(base, "employee_booking_created"), true);
eq("sem opt-in nao envia", employeeWhatsappEnabled({ ...base, whatsapp_notice_opt_in_at: null }, "employee_booking_created"), false);
eq("sem numero nao envia", employeeWhatsappEnabled({ ...base, whatsapp_notice_phone: null }, "employee_booking_created"), false);
eq("tipo desligado nao envia", employeeWhatsappEnabled({ ...base, whatsapp_notice_prefs: { cancelled: false } }, "employee_booking_cancelled"), false);
eq("outro tipo segue ligado", employeeWhatsappEnabled({ ...base, whatsapp_notice_prefs: { cancelled: false } }, "employee_booking_created"), true);
eq("retry mesma chave", employeeNoticeDedupeKey("b1", "employee_booking_created", "e1", "2026-12-24", "09:00:00"),
   employeeNoticeDedupeKey("b1", "employee_booking_created", "e1", "2026-12-24", "09:00"));
eq("reagendamento nova chave", employeeNoticeDedupeKey("b1", "employee_booking_rescheduled", "e1", "2026-12-24", "10:00") !==
   employeeNoticeDedupeKey("b1", "employee_booking_rescheduled", "e1", "2026-12-24", "09:00"), true);
eq("realocacao avisa os dois", reallocationRecipients({ id: "a" }, { id: "b" }).map((x) => x.id), ["a", "b"]);
eq("realocacao mesmo profissional uma vez", reallocationRecipients({ id: "a" }, { id: "a" }).length, 1);
console.log(`${pass}/${pass + fail}`);
if (fail) process.exit(1);
