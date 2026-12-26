// Testes puros da trava KYC/divisão/saque (modelo 2026-12-23).
// Rodar: bun run scripts/test-zailom-pay-kyc.ts
import assert from "node:assert/strict";
import {
  computeFreeBalance,
  computeZailomPaySplit,
  getZailomPayBalance,
  isKycApproved,
  isKycApprovedReal,
  recipientDataLocked,
  normalizeKycStatus,
  recipientGateError,
  validateRecipientInput,
  validateWithdrawalAmount,
  zailomPayConfigFromEnv,
  registerZailomPayRecipient,
  createZailomPayKycLink,
  syncZailomPayRecipient,
  createZailomPayCharge,
} from "../supabase/functions/_shared/zailom-pay.ts";

let passed = 0;
const check = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

check("status KYC normaliza e só aprovado libera", () => {
  assert.equal(normalizeKycStatus("active"), "approved");
  assert.equal(normalizeKycStatus("documents_required"), "action_required");
  assert.equal(normalizeKycStatus(""), "pending");
  assert.equal(isKycApproved("approved"), true);
  assert.equal(isKycApproved("pending"), false);
  assert.equal(isKycApproved(null), false);
  assert.equal(isKycApproved("not_registered"), false);
});

const side = (amount: number, kycStatus: string | null, participantId: string | null = "part-1") => ({
  amount,
  participantId,
  recipientId: null,
  kycStatus,
  label: "a empresa",
});

check("divisão bloqueia sem cadastro e sem KYC aprovado", () => {
  assert.match(recipientGateError([side(50, null, null)]) ?? "", /cadastro de recebedor/);
  assert.match(recipientGateError([side(50, "pending")]) ?? "", /em análise/);
  assert.match(recipientGateError([side(50, "rejected")]) ?? "", /recusada/);
  assert.match(recipientGateError([side(50, "action_required")]) ?? "", /documentos/);
  assert.equal(recipientGateError([side(50, "approved")]), null);
});

check("parte zero não exige KYC daquele lado", () => {
  assert.equal(
    recipientGateError([side(0, null, null), { ...side(100, "approved"), label: "o profissional autônomo" }]),
    null,
  );
  // Autônomo com parte > 0 sem aprovação bloqueia mesmo com empresa aprovada.
  assert.match(
    recipientGateError([
      side(5, "approved"),
      { amount: 95, participantId: "p2", recipientId: null, kycStatus: "under_review", label: "o profissional autônomo" },
    ]) ?? "",
    /profissional autônomo/,
  );
});

check("divisão soma o total e alimenta a trava", () => {
  const split = computeZailomPaySplit({
    total: 100,
    autonomousSharePct: 95,
    feeRule: { fee_pct: 10, fee_fixed: 0, base: "company_share", active: true },
  });
  assert.equal(split.autonomous_amount, 95);
  assert.equal(split.zailom_fee_amount, 0.5);
  assert.equal(split.company_amount, 4.5);
  assert.equal(split.autonomous_amount + split.company_amount + split.zailom_fee_amount, 100);
  // 100% autônomo: empresa com parte zero não precisa de KYC.
  const full = computeZailomPaySplit({ total: 80, autonomousSharePct: 100, feeRule: null });
  assert.equal(full.company_amount, 0);
  assert.equal(recipientGateError([side(full.company_amount, null, null)]), null);
});

check("cadastro valida documento, tipo, e-mail e chave PIX", () => {
  const pf = validateRecipientInput({
    name: "Maria Silva",
    document: "123.456.789-09",
    email: "MARIA@exemplo.com",
    pixKey: "maria@exemplo.com",
    pixKeyType: "email",
  });
  assert.equal(pf.ok, true);
  if (pf.ok) {
    assert.equal(pf.value.type, "individual");
    assert.equal(pf.value.document, "12345678909");
    assert.equal(pf.value.email, "maria@exemplo.com");
  }
  const pj = validateRecipientInput({
    name: "Barbearia Exemplo LTDA",
    document: "12.345.678/0001-90",
    email: "contato@exemplo.com",
    pixKey: "12345678000190",
    pixKeyType: "cnpj",
  });
  assert.equal(pj.ok, true);
  if (pj.ok) assert.equal(pj.value.type, "company");

  assert.equal(validateRecipientInput({ name: "Maria", document: "12345678909", email: "a@b.com", pixKey: "x" }).ok, false);
  assert.equal(validateRecipientInput({ name: "Maria Silva", document: "11111111111", email: "a@b.com", pixKey: "x" }).ok, false);
  assert.equal(validateRecipientInput({ name: "Maria Silva", document: "12345678909", email: "invalido", pixKey: "x" }).ok, false);
  assert.equal(validateRecipientInput({ name: "Maria Silva", document: "12345678909", email: "a@b.com", pixKey: "" }).ok, false);
  assert.equal(
    validateRecipientInput({ name: "Maria Silva", document: "12345678909", email: "a@b.com", pixKey: "x", type: "company" }).ok,
    false,
  );
  const pixTypeFixed = validateRecipientInput({
    name: "Maria Silva", document: "12345678909", email: "a@b.com",
    pixKey: "123.456.789-09", pixKeyType: "cnpj",
  });
  assert.equal(pixTypeFixed.ok, true);
  if (pixTypeFixed.ok) {
    assert.equal(pixTypeFixed.value.pixKey, "12345678909");
    assert.equal(pixTypeFixed.value.pixKeyType, "cpf");
  }
  assert.equal(validateRecipientInput({
    name: "Maria Silva", document: "12345678909", email: "a@b.com",
    pixKey: "98765432100", pixKeyType: "cpf",
  }).ok, false);
});

check("saque valida valor e saldo", () => {
  assert.deepEqual(validateWithdrawalAmount(50, 100), { ok: true, value: 50 });
  assert.equal(validateWithdrawalAmount(0, 100).ok, false);
  assert.equal(validateWithdrawalAmount(-5, 100).ok, false);
  assert.equal(validateWithdrawalAmount(150, 100).ok, false);
  assert.equal(validateWithdrawalAmount("abc", null).ok, false);
});


check("config do Pay limpa aspas/espacos/sufixo e valida formato da chave", () => {
  const key = "zpk_test_" + "a".repeat(40);
  const env = (m: Record<string, string>) => (n: string) => m[n];
  assert.deepEqual(
    zailomPayConfigFromEnv(env({ ZAILOM_PAY_API_URL: ' "https://api-pay.zailom.com/api/v1/" ', ZAILOM_PAY_API_KEY: ` ${key}\n` })),
    { apiUrl: "https://api-pay.zailom.com", apiKey: key, environment: "sandbox" },
  );
  assert.equal(
    zailomPayConfigFromEnv(env({ ZAILOM_PAY_API_URL: "api-pay.zailom.com", ZAILOM_PAY_API_KEY: key }))?.apiUrl,
    "https://api-pay.zailom.com",
  );
  assert.throws(
    () => zailomPayConfigFromEnv(env({ ZAILOM_PAY_API_URL: "https://api-pay.zailom.com", ZAILOM_PAY_API_KEY: "chave-errada" })),
    /zpk_test_/,
  );
  assert.equal(zailomPayConfigFromEnv(env({})), null);
});


{
  const cfg = { apiUrl: "https://api-pay.zailom.com", apiKey: "zpk_test_" + "a".repeat(40) };
  const recipient = { name: "Maria Silva", document: "12345678909", email: "a@b.com", phone: null, type: "individual" as const, pixKey: "x", pixKeyType: null };
  const dnsFail = async () => { throw new Error("dns error: failed to lookup address"); };
  await assert.rejects(
    registerZailomPayRecipient(cfg, { externalOrganizationId: "c1", recipient }, dnsFail as any),
    /DNS.*ZAILOM_PAY_API_URL/,
  );
  passed++;
  console.log("ok - falha de rede vira erro especifico, nao generico");

  // 404 texto puro do Traefik (router nao publicado) nao pode virar generico.
  const traefik404 = async () => new Response("404 page not found\n", { status: 404 });
  await assert.rejects(
    registerZailomPayRecipient(cfg, { externalOrganizationId: "c1", recipient }, traefik404 as any),
    /404.*rota do Pay não está publicada.*ZAILOM_PAY_API_URL/s,
  );
  passed++;
  console.log("ok - 404 do proxy vira erro de rota nao publicada");
}

check("aprovado real: simulado/manual/outro ambiente nao vale", () => {
  assert.equal(isKycApprovedReal({ status: "approved", simulated: false, storedEnvironment: "production", currentEnvironment: "production" }), true);
  assert.equal(isKycApprovedReal({ status: "approved", simulated: true, storedEnvironment: "sandbox", currentEnvironment: "sandbox" }), false);
  assert.equal(isKycApprovedReal({ status: "approved", simulated: false, storedEnvironment: "sandbox", currentEnvironment: "production" }), false);
  assert.equal(isKycApprovedReal({ status: "approved", simulated: false, storedEnvironment: null, currentEnvironment: "production" }), false);
  // Sandbox: aprovação automática de teste vale NO sandbox (fluxo de
  // teste liberado), nunca em produção.
  assert.equal(isKycApprovedReal({ status: "approved", simulated: false, storedEnvironment: "sandbox", currentEnvironment: "sandbox" }), true);
  assert.equal(isKycApprovedReal({ status: "approved", simulated: false, storedEnvironment: null, currentEnvironment: "sandbox" }), false);
});

check("dados travam apos envio/aprovacao; antes e recusado editavel", () => {
  assert.equal(recipientDataLocked({ participantId: null, status: "not_registered" }), false);
  assert.equal(recipientDataLocked({ participantId: "p1", status: "pending" }), true);
  assert.equal(recipientDataLocked({ participantId: "p1", status: "approved" }), true);
  assert.equal(recipientDataLocked({ participantId: "p1", status: "rejected" }), false);
});

check("livre total desconta todas as obrigacoes e limita o saque", () => {
  const free = computeFreeBalance({
    payAvailable: 1000,
    totalBalance: 1200,
    obligations: [
      { key: "salary", label: "Salarios", amount: 400 },
      { key: "bills", label: "Contas", amount: 300 },
      { key: "partner", label: "Socios", amount: 200 },
      { key: "zero", label: "Zero", amount: 0 },
    ],
  });
  assert.equal(free.obligationsTotal, 900);
  assert.equal(free.freeTotal, 300);
  assert.equal(free.withdrawable, 300);
  assert.equal(free.lines.length, 3);
  const none = computeFreeBalance({ payAvailable: 100, totalBalance: 100, obligations: [{ key: "s", label: "S", amount: 150 }] });
  assert.equal(none.freeTotal, -50);
  assert.equal(none.withdrawable, 0);
});

{
  const cfg = { apiUrl: "https://api-pay.zailom.com", apiKey: "zpk_test_" + "a".repeat(40) };
  // Saldo: recebedor de outro ambiente/produto vira causa exata.
  const notFound = async () => new Response(
    JSON.stringify({ error: { code: "recipient_not_found", message: "Recebedor não encontrado para este produto." } }),
    { status: 404, headers: { "Content-Type": "application/json" } },
  );
  await assert.rejects(
    getZailomPayBalance(cfg, "p1", notFound as any),
    /outro.*ambiente|produto\/ambiente/,
  );
  passed++;
  console.log("ok - consultar saldo com recebedor de outro ambiente diz a causa");

  const okBalance = async () => new Response(JSON.stringify({
    available: 500, reserved: 100, gross_available: 600, pending_split: 50,
    paid_split: 900, withdrawn: 300, kyc_status: "approved",
    provider_balance: { withdrawable: 450 },
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  const balance = await getZailomPayBalance(cfg, "p1", okBalance as any);
  assert.equal(balance.available, 500);
  assert.equal(balance.pending, 50);
  assert.equal(balance.providerWithdrawable, 450);
  passed++;
  console.log("ok - saldo le campos completos do Pay");
}

console.log(`\n${passed} testes puros passaram.`);

{
  const cfg = { apiUrl: "https://api-pay.zailom.com", apiKey: "zpk_test_" + "a".repeat(40), environment: "sandbox" as const };
  // Sync sandbox aprovado: prova de teste explícita, não simulação.
  const syncOk = async () => new Response(JSON.stringify({
    synced: true, mappedStatus: "approved", kycApproved: true, kycProof: true,
    kycEnvironment: "sandbox", environment: "sandbox", testApproval: true, simulation: false,
    recipient: { participantId: "p1", externalRecipientId: "rec_1", kycStatus: "approved", kycApproved: true, environment: "sandbox", testApproval: true },
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  const synced = await syncZailomPayRecipient(cfg, "p1", syncOk as any);
  assert.equal(synced.kycStatus, "approved");
  assert.equal(synced.kycApproved, true);
  assert.equal(synced.environment, "sandbox");
  assert.equal(synced.testApproval, true);
  assert.equal(synced.simulated, false);
  passed++;
  console.log("ok - sync sandbox aprovado e prova de teste, nao simulacao");

  // Já aprovado com prova não é erro nem link: devolve alreadyApproved.
  const already = async () => new Response(JSON.stringify({
    kycUrl: null, alreadyApproved: true, kycApproved: true,
    kycEnvironment: "sandbox", environment: "sandbox", testApproval: true,
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  const link = await createZailomPayKycLink(cfg, "p1", already as any);
  assert.equal(link.alreadyApproved, true);
  assert.equal(link.kycUrl, null);
  assert.equal(link.testApproval, true);
  passed++;
  console.log("ok - ja aprovado sandbox nao vira erro de link");
}

{
  // Sync 5xx do Pay com causa específica não pode virar genérico na tela.
  const cfg = { apiUrl: "https://api-pay.zailom.com", apiKey: "zpk_test_" + "a".repeat(40) };
  const provider404 = async () => new Response(
    JSON.stringify({ error: "Este recebedor não existe na Z2PAY neste ambiente.", code: "recipient_not_found_at_provider" }),
    { status: 409, headers: { "content-type": "application/json" } });
  await assert.rejects(
    syncZailomPayRecipient(cfg as any, "p1", provider404 as any),
    /não existe na Z2PAY neste ambiente.*Atualize o cadastro/s,
  );
  const notConfigured = async () => new Response(
    JSON.stringify({ error: "integração desligada", code: "z2pay_not_configured" }),
    { status: 503, headers: { "content-type": "application/json" } });
  await assert.rejects(
    syncZailomPayRecipient(cfg as any, "p1", notConfigured as any),
    /desligada ou sem configuração.*stack do Pay/s,
  );
  passed++;
  console.log("ok - sync 5xx/409 do Pay mostra causa especifica, nao generico");
}

{
  const cfg = { apiUrl: "https://api-pay.zailom.com", apiKey: "zpk_test_" + "a".repeat(40) };
  const input = {
    externalReference: "booking-teste-60", amount: 60, method: "PIX",
    description: "Agendamento", payer: { name: "Cliente" },
    companyAccountId: null, autonomousAccountId: null,
    companyParticipantId: "participant-1", companyRecipientId: "rec_1",
    companyPixKey: "empresa@example.com", autonomousPixKey: null,
    split: { autonomous_amount: 0, company_amount: 60, zailom_fee_amount: 0, autonomous_share_pct: 0 },
    returnUrl: "https://booking.zailom.com", metadata: {},
  };
  for (const [code, pattern] of [
    ["recipient_not_onboarded", /não concluiu o cadastro de recebedor/],
    ["recipient_kyc_not_approved", /não teve o cadastro aprovado \(KYC\)/],
    ["method_not_supported_by_provider", /Escolha Pix ou pague no local/],
    ["charge_provider_not_ready", /indisponível neste ambiente/],
  ] as const) {
    const fail = async () => new Response(
      JSON.stringify({ error: { code, message: "causa do Pay" } }),
      { status: 422, headers: { "Content-Type": "application/json" } });
    await assert.rejects(createZailomPayCharge(cfg as any, input as any, fail as any), pattern);
  }
  passed++;
  console.log("ok - cobrança mostra causa específica do Pay, nao generico");
}
