// Teste puro do token do aparelho de ponto (sem rede/banco):
//   bun run scripts/test-time-clock-token.ts
import {
  DEVICE_TOKEN_LENGTH,
  deviceTokenStorageKey,
  isDeviceTokenError,
  kioskRouteMatchesCompany,
  normalizeDeviceToken,
} from "../src/lib/timeClock";

const token = `zlm_ponto_${"a1b2c3d4".repeat(6)}`; // 48 hex
let failures = 0;
function check(name: string, condition: boolean) {
  if (!condition) {
    failures++;
    console.error(`FALHOU: ${name}`);
  } else {
    console.log(`ok: ${name}`);
  }
}

check("token tem 58 caracteres", token.length === DEVICE_TOKEN_LENGTH);
check("token limpo passa", normalizeDeviceToken(token) === token);
check("maiúsculas viram minúsculas", normalizeDeviceToken(token.toUpperCase()) === token);
check(
  "espaços e quebras removidos",
  normalizeDeviceToken(`  ${token.slice(0, 20)} \n ${token.slice(20)}  `) === token,
);
check(
  "extrai de texto colado junto",
  normalizeDeviceToken(`Token do aparelho: ${token} (copie agora)`) === token,
);
check("curto demais é inválido", normalizeDeviceToken("zlm_ponto_abc123") === null);
check("sem prefixo é inválido", normalizeDeviceToken("a1b2c3d4".repeat(6)) === null);
check("hex inválido é inválido", normalizeDeviceToken(`zlm_ponto_${"z".repeat(48)}`) === null);
check("vazio/não-texto é inválido", normalizeDeviceToken("") === null && normalizeDeviceToken(null) === null);

check(
  "storage por slug da rota",
  deviceTokenStorageKey("Teste-Subdomain1") ===
    "zailom-time-clock-device-token:teste-subdomain1",
);
check(
  "storage sem slug cai na chave global",
  deviceTokenStorageKey(undefined) === "zailom-time-clock-device-token",
);

const company = {
  id: "1",
  name: "Teste",
  slug: "teste-sbdomain-f941c27588",
  booking_subdomain: "teste-subdomain1",
};
check("rota com slug interno confere", kioskRouteMatchesCompany(company.slug, company));
check("rota com booking_subdomain confere", kioskRouteMatchesCompany("teste-subdomain1", company));
check("rota de outra empresa não confere", !kioskRouteMatchesCompany("outra-empresa", company));
check(
  "empresa sem subdomínio só aceita o slug",
  kioskRouteMatchesCompany("teste-sbdomain-f941c27588", { ...company, booking_subdomain: null }) &&
    !kioskRouteMatchesCompany("teste-subdomain1", { ...company, booking_subdomain: null }),
);
check(
  "função antiga (sem booking_subdomain) não bloqueia",
  kioskRouteMatchesCompany("teste-subdomain1", {
    id: "1",
    name: "Teste",
    slug: "teste-sbdomain-f941c27588",
  }),
);

check("invalid_device é trocável", isDeviceTokenError({ ok: false, error: "invalid_device" }));
check("device_inactive é trocável", isDeviceTokenError({ ok: false, error: "device_inactive" }));
check("company_mismatch é trocável", isDeviceTokenError({ ok: false, error: "company_mismatch" }));
check("invalid_pin não é trocável", !isDeviceTokenError({ ok: false, error: "invalid_pin" }));

if (failures > 0) {
  console.error(`${failures} teste(s) falharam`);
  process.exit(1);
}
console.log("Todos os testes do token do ponto passaram.");
