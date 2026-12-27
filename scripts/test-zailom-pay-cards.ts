// Testes puros do cartão salvo via Zailom Pay/Z2PAY (sem rede real).
// Rodar: bun run scripts/test-zailom-pay-cards.ts
import assert from "node:assert/strict";
import {
  addZailomPayCustomerCard,
  assertZailomPayChargeUsable,
  computeZailomPaySplit,
  containsSensitiveCardData,
  createZailomPayCharge,
  deleteZailomPayCustomerCard,
  getZailomPayTokenizerConfig,
  listZailomPayCustomerCards,
  normalizeZailomPayCards,
  sanitizeCardPayer,
  validateZailomPayCardInput,
} from "../supabase/functions/_shared/zailom-pay.ts";

let passed = 0;
const check = (name: string, fn: () => void | Promise<void>) => Promise.resolve(fn()).then(() => {
  passed++; console.log(`ok - ${name}`);
});

const config = { apiUrl: "https://pay.example.com", apiKey: "zpk_test_x", environment: "sandbox" as const };
const calls: Array<{ url: string; init: any }> = [];
const fakeFetch = (payload: any) => async (url: string, init: any) => {
  calls.push({ url, init });
  return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
};

await check("PAN/CVV no corpo é detectado em qualquer nível", () => {
  assert.equal(containsSensitiveCardData({ card: { token: "tok_12345678" } }), false);
  assert.equal(containsSensitiveCardData({ card: { number: "4111" } }), true);
  assert.equal(containsSensitiveCardData({ method_data: { creditCard: { ccv: "123" } } }), true);
  assert.equal(containsSensitiveCardData({ payer: { cpf_cnpj: "123" }, card: { card_id: "crd_1" } }), false);
});

await check("validação do bloco card: token, salvo, erros e external id da sessão", () => {
  assert.deepEqual(
    validateZailomPayCardInput({ card: { token: "tok_abcdefgh", save: true, external_customer_id: "outro" }, method: "CREDIT_CARD", externalCustomerId: "user-1" }),
    { token: "tok_abcdefgh", save: true, card_type: "credit", external_customer_id: "user-1" },
  );
  // Débito tokenizado/salvo não é documentado na Z2PAY: recusa específica.
  assert.throws(
    () => validateZailomPayCardInput({ card: null, legacySavedCardId: "crd_abc", method: "DEBIT_CARD", externalCustomerId: "user-1" }),
    (e: any) => e.code === "debit_card_not_supported" && /maquininha/.test(e.message));
  assert.throws(
    () => validateZailomPayCardInput({ card: { token: "tok_abcdefgh", save: true, card_type: "debit" }, method: "CREDIT_CARD", externalCustomerId: "user-1" }),
    (e: any) => e.code === "debit_card_not_supported");
  assert.equal(validateZailomPayCardInput({ card: null, method: "PIX", externalCustomerId: "user-1" }), null);
  assert.throws(() => validateZailomPayCardInput({ card: { token: "tok_abcdefgh", card_id: "crd_1" }, method: "CREDIT_CARD", externalCustomerId: "u" }));
  assert.throws(() => validateZailomPayCardInput({ card: { card_id: "crd_1" }, method: "PIX", externalCustomerId: "u" }));
  assert.throws(() => validateZailomPayCardInput({ card: { card_id: "crd_1" }, method: "CREDIT_CARD", externalCustomerId: null }));
  assert.throws(() => validateZailomPayCardInput({ card: { card_id: "crd_1", save: true }, method: "CREDIT_CARD", externalCustomerId: "u" }));
});

await check("payer sanitizado exige nome e documento", () => {
  assert.deepEqual(sanitizeCardPayer({ name: " Ana ", document: "123.456.789-09", email: "a@b.com" }),
    { name: "Ana", document: "12345678909", email: "a@b.com" });
  assert.equal(sanitizeCardPayer({ name: "Ana", document: "123" }), null);
  assert.equal(sanitizeCardPayer(null), null);
});

await check("cartões mascarados normalizam exp em string ou campos", () => {
  const cards = normalizeZailomPayCards({ cards: [
    { id: "crd_1", brand: "visa", last4: "4242", holder_name: "ANA", exp: "12/2030", status: "active" },
    { id: "crd_2", brand: "master", last4: "1111", exp_month: 1, exp_year: 2029 },
    { id: "crd_bad", last4: "12" },
  ] });
  assert.equal(cards.length, 2);
  assert.deepEqual([cards[0].exp_month, cards[0].exp_year], [12, 2030]);
  assert.equal(cards[1].status, "active");
  assert.equal(cards[0].card_type, "credit"); // ausente no Pay antigo = crédito
});

await check("proxy Pay: config, listar, adicionar e excluir nos endpoints do contrato", async () => {
  calls.length = 0;
  const cfg = await getZailomPayTokenizerConfig(config,
    fakeFetch({ company_id: "comp_1", environment: "sandbox", api_base_url: "https://api.z2pay.example/",
      card_validation: { amount_minor: 123, currency: "BRL", refunded_automatically: true,
        message: "cobrança temporária de R$ 1,23, estornada automaticamente" } }));
  assert.equal(cfg.company_id, "comp_1");
  assert.equal(cfg.card_validation?.amount_minor, 123);
  assert.equal(calls[0].url, "https://pay.example.com/v1/payment-methods/tokenizer-config");

  const cards = await listZailomPayCustomerCards(config, "user-1",
    fakeFetch({ cards: [{ id: "crd_1", brand: "visa", last4: "4242", exp: "12/2030", status: "active" }] }));
  assert.equal(cards[0].last4, "4242");
  assert.equal(calls[1].url, "https://pay.example.com/v1/customers/user-1/cards");

  const added = await addZailomPayCustomerCard(config, "user-1",
    { token: "tok_abcdefgh", payer: { name: "Ana", document: "12345678909" } },
    fakeFetch({ card: { id: "crd_9", brand: "visa", last4: "4242", exp: "12/2030", status: "active" },
      validation: { amount_minor: 123, currency: "BRL", refunded_automatically: true, refunded: true,
        message: "Cartão validado, R$ 1,23 já estornado." } }));
  assert.equal(added.card.id, "crd_9");
  assert.equal(added.validation?.refunded, true);
  assert.equal(added.card.card_type, "credit");
  assert.deepEqual(JSON.parse(calls[2].init.body), { token: "tok_abcdefgh", card_type: "credit", payer: { name: "Ana", document: "12345678909" } });
  await assert.rejects(
    addZailomPayCustomerCard(config, "user-1",
      { token: "tok_abcdefgh", card_type: "debit", payer: { name: "Ana", document: "12345678909" } },
      fakeFetch({})),
    (e: any) => e.code === "debit_card_not_supported");

  await deleteZailomPayCustomerCard(config, "user-1", "crd_9", fakeFetch({ success: true }));
  assert.equal(calls[3].url, "https://pay.example.com/v1/customers/user-1/cards/crd_9");
  assert.equal(calls[3].init.method, "DELETE");
});

await check("cobrança repassa card e pendente com cartão não exige checkout_url", async () => {
  calls.length = 0;
  const charge = await createZailomPayCharge(config, {
    externalReference: "booking-1", amount: 100, method: "CREDIT_CARD", description: "x",
    payer: { name: "Ana" }, companyAccountId: null, autonomousAccountId: null,
    companyPixKey: null, autonomousPixKey: null,
    split: computeZailomPaySplit({ total: 100, autonomousSharePct: null, feeRule: null }),
    card: { card_id: "crd_1", external_customer_id: "user-1" },
    returnUrl: "https://booking.example.com", metadata: {},
  }, fakeFetch({ id: "chg_1", status: "pending", amount: 100, external_reference: "booking-1" }));
  assert.deepEqual(JSON.parse(calls[0].init.body).card, { card_id: "crd_1", external_customer_id: "user-1" });
  assertZailomPayChargeUsable(charge, "CREDIT_CARD", { cardProvided: true });
  assert.throws(() => assertZailomPayChargeUsable(charge, "CREDIT_CARD"));
});

console.log(`\n${passed} testes de cartão salvo passaram.`);
