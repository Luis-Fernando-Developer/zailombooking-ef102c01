# Zailom Pay × Zailom Booking — contrato de integração

Decisão de Luis em 2026-12-16: **os pagamentos dos clientes finais são
recebidos pelo Zailom Pay**, que substitui o motor atual de gateways: empresa
e autônomo **não precisam de conta em gateway nenhum**, só cadastram a
**chave PIX de recebimento** e o Pay repassa direto para ela. A **assinatura
das empresas continua no Asaas**, sem mudança. Este documento é o contrato que o
desenvolvimento do Zailom Pay precisa seguir para o lado do Booking (já
implementado) funcionar.

## Como fica o fluxo

1. Cliente agenda e escolhe pagar online no Booking.
2. Se a empresa configurou receber pelo Zailom Pay
   (`company_payment_settings.client_payment_provider = 'zailom_pay'`),
   o Booking cria a cobrança no Pay já com a **divisão combinada**:
   parte do autônomo (`autonomous_share_pct` do acordo), taxa da Zailom
   (regra em `wallet_zailom_fee_rules`; sem regra ativa, taxa zero) e o
   restante para a empresa. A soma das três partes é o total.
3. O Pay cobra o cliente (PIX, cartão ou boleto), executa cálculo, ledger,
   repasses e saques do lado dele (Z2PAY) e confirma ao Booking por webhook
   assinado.
4. O Booking atualiza `booking_payments`, o agendamento e a carteira a
   partir da confirmação. O repasse ao autônomo é **registrado** em
   `autonomous_payouts` com `mode = 'zailom_pay'` e status `paid` — o motor
   de repasse do Booking **não transfere de novo** (trava única por
   `booking_id`).
5. Não há caminho alternativo: sem chave PIX cadastrada, o pagamento
   online fica bloqueado com aviso claro.

## API que o Zailom Pay precisa expor

Base configurável no Booking pelo secret `ZAILOM_PAY_API_URL` — precisa ser
`https://` (`http://` só em sandbox local: localhost/loopback), porque a
chave da API e as chaves PIX dos recebedores trafegam nessa chamada.
Autenticação: `Authorization: Bearer <ZAILOM_PAY_API_KEY>` (chave do Booking
como cliente do Pay; vive só nos secrets das Edge Functions).

### Criar cobrança

`POST /v1/charges`

Headers: `Idempotency-Key: <external_reference>` — repetir a mesma chave
devolve a mesma cobrança, nunca cria outra.

```json
{
  "external_reference": "booking-<hold-ou-booking-id>-<metodo>-<valor-em-centavos>",
  "amount": 100.00,
  "currency": "BRL",
  "method": "PIX",
  "description": "Agendamento online booking-<uuid>",
  "payer": { "name": "Cliente", "email": "...", "phone": "...", "cpf_cnpj": "..." },
  "recipients": {
    "company_account_id": "<conta da empresa no Pay ou null>",
    "autonomous_account_id": "<conta do autônomo no Pay ou null>",
    "company_pix_key": "<chave PIX de recebimento da empresa>",
    "autonomous_pix_key": "<chave PIX de recebimento do autônomo ou null>"
  },
  "split": {
    "autonomous_amount": 95.00,
    "company_amount": 5.00,
    "zailom_fee_amount": 0.00,
    "autonomous_share_pct": 95
  },
  "return_url": "https://booking.zailom.com",
  "metadata": { "company_id": "...", "booking_id": "...", "employee_id": "..." }
}
```

A `external_reference` é estável: mesmo hold/agendamento + método + valor
(+ cupom) gera a mesma referência em qualquer retry, e o Booking também
devolve a cobrança pendente já registrada em vez de criar outra.

Resposta `200/201` (direto ou dentro de `charge`):

```json
{
  "id": "<id da cobrança no Pay>",
  "status": "pending",
  "amount": 100.00,
  "external_reference": "booking-<hold-ou-booking-id>-pix-10000",
  "checkout_url": "https://...",
  "pix_qr_code": "data:image/png;base64,...",
  "pix_payload": "<copia e cola>",
  "bank_slip_url": "https://..."
}
```

`amount` e `external_reference` são obrigatórios em toda resposta de
cobrança (criação, consulta e webhook): o Booking confere os dois contra o
pagamento local e divergência (ou ausência) não confirma nada e responde
erro retryável. Cobrança pendente precisa ser pagável pelo método: PIX
exige `pix_qr_code`, `pix_payload` ou `checkout_url`; boleto exige
`bank_slip_url` ou `checkout_url`; cartão exige `checkout_url`. Cobrança
que já nasce `paid`/`cancelled`/`failed` não precisa de checkout — o
Booking mostra o desfecho, não um link para pagar. Erro: HTTP 4xx/5xx com
`{ "error": { "code": "...", "message": "..." } }`; o Booking só mostra ao
cliente mensagens de códigos conhecidos (`invalid_method`,
`invalid_amount`, `payer_invalid`, `recipient_missing`,
`charge_not_found`) e o resto vira mensagem genérica, então código novo
precisa ser combinado antes de virar texto para o cliente.

### Consultar cobrança

`GET /v1/charges/{id}` — mesma forma da resposta de criação. O Booking usa
para o polling de status do checkout quando o webhook ainda não chegou.

Status aceitos: `pending`, `processing`, `waiting_payment` (aguardando);
`paid`, `confirmed`, `received`, `settled` (confirmado); `refunded`,
`charged_back` (estornado); `cancelled`, `expired` (cancelado);
`failed`, `refused` (falhou).

### Estornar cobrança (cancelamento de agendamento pago online)

`POST /v1/charges/{id}/refund` — estorno **total** da cobrança paga,
pedido pelo Booking quando cliente/empresa/API cancelam um agendamento
pago online (Pix/cartão). Pagamento no local não passa por aqui.

- Headers: `Authorization: Bearer <chave do produto>` e
  `Idempotency-Key: booking-refund:{booking_id}:{booking_payment_id}`
  na 1ª tentativa. Retry enquanto `requested`/`processing` repete a
  **mesma** chave (replay/reconciliação, nunca um segundo estorno);
  retry após `failed` usa a mesma base com sufixo `:{tentativa}`
  derivado de `refund_attempts` persistido, porque no Pay a mesma
  chave só devolve o `failed` gravado — chave nova cria a nova
  tentativa e, havendo estorno vivo ou já confirmado, o Pay devolve o
  existente em vez de duplicar.
- `{id}` é o uuid da cobrança no Pay (o `provider_payment_id` gravado
  na criação; o Pay também aceita `txn_`/`pay_`/`external_reference`).
- Body: `{ "amount": 100.00, "reason": "Agendamento cancelado",
  "external_reference": "<referência da cobrança>" }` — `amount` em
  **reais**, sempre o total pago (parcial →
  `422 refund_amount_not_supported`).
- Resposta: `200` `refunded` (só com prova do provedor; cobrança já
  estornada também é `200 refunded`, sem `already_refunded`), `202`
  `processing`, `422` `failed` **com o `refund` no corpo**
  (`{ "refund": { "id", "charge_id", "status", "amount",
  "failure_code" }, "error": { "code", "message" } }`) — o Booking lê
  esse corpo como falha real (nada devolvido, `refund_id` gravado,
  mensagem em português por `failure_code`), nunca como sucesso nem
  erro genérico. Cobrança não paga → `409 invalid_transition`.
- O Pay retém a divisão desde o pedido e, confirmado, reverte
  divisão/saldos (pode negativar quem já sacou) e devolve ao cliente
  pelo mesmo meio — nunca sucesso sem prova.
- A confirmação assíncrona continua pelo webhook `charge.refunded`
  (`charge: { id, external_reference, status: "refunded", amount }`
  em reais). Enquanto não houver prova, o Booking mostra "Estorno
  solicitado / em processamento / falhou" e permite tentar de novo.

## Webhook que o Zailom Pay precisa enviar

Destino: Edge Function `zailom-pay-webhook` do Booking
(`{SUPABASE_URL}/functions/v1/zailom-pay-webhook`).

Assinatura obrigatória: header `x-zailom-pay-signature: sha256=<hex>`, onde
`<hex>` é o HMAC-SHA256 do **corpo cru** com o segredo compartilhado
(`ZAILOM_PAY_WEBHOOK_SECRET` nos secrets do Booking). Sem assinatura válida,
o Booking recusa com 401 e não muda nada.

```json
{
  "id": "<id único do evento>",
  "type": "charge.paid",
  "charge": {
    "id": "<id da cobrança>",
    "external_reference": "booking-<hold-ou-booking-id>-pix-10000",
    "status": "paid",
    "amount": 100.00,
    "paid_at": "2026-12-16T12:00:00Z"
  }
}
```

Tipos: `charge.paid`, `charge.refunded`, `charge.cancelled`,
`charge.failed` (o Booking decide pelo `charge.status`, o tipo é registro).
Reenvio do mesmo `id` de evento é seguro: o Booking grava o evento uma única
vez e responde `200` sem reaplicar. Resposta `200` = recebido; qualquer
outro código = tentar de novo depois. Dois casos respondem `500` de
propósito para o Pay reenviar: cobrança ainda sem pagamento local (webhook
chegou antes do registro) e `amount`/`external_reference` divergentes do
pagamento local. Nesses casos o evento não é consumido.

## Regras que os dois lados precisam respeitar

- **Idempotência dos dois lados**: criação pela `Idempotency-Key`
  (referência estável derivada de hold/agendamento + método + valor),
  cobrança pendente existente devolvida em vez de duplicada, webhook pelo
  `id` do evento, repasse pela trava única por agendamento e índices
  únicos parciais da migration 2311.
- **Estorno**: cancelamento de agendamento pago online pede o estorno em
  `POST /v1/charges/{id}/refund` (acima) e a prova volta na resposta e/ou
  pelo webhook (`charge.refunded`): o Booking marca o pagamento como
  estornado e reverte o registro do repasse/carteira; o dinheiro em si é
  o Pay quem devolve. Falha/processando fica visível com retry idempotente,
  nunca sucesso falso. Pago no local é devolução manual da empresa.
- **Pay fora do ar** não confirma nada: o checkout mostra erro claro e o
  cliente pode tentar de novo; nenhum pagamento nasce confirmado sem webhook
  assinado ou consulta de status confirmando.
- **Chave PIX é o cadastro**: empresa e autônomo só inserem a chave PIX de
  recebimento (`zailom_pay_pix_key` da empresa, `pix_key` do autônomo); o
  identificador de conta no Pay (`zailom_pay_account_id`) é opcional.
  Sem chave PIX nem conta da empresa, o checkout pelo Pay é bloqueado com
  aviso; idem para a parte do autônomo sem chave/conta, para não reter
  dinheiro de ninguém. O repasse do Pay vai direto para a chave PIX.
- **Assinatura da empresa não passa por aqui**: continua Asaas
  (`subscription-create-charge`, `asaas-webhook` de assinatura).

## O que foi removido do Booking

Sem empresas reais no sistema, Luis mandou remover em vez de manter legado:

- Checkout direto nos gateways em `booking-create-payment` (Asaas, Mercado
  Pago, Stripe, Pagar.me para clientes) e as colunas `own_gateway_*`.
- Motor de repasse do Booking: Edge Functions `process-autonomous-payout`
  e `process-scheduled-payouts` apagadas do código, disparo
  `_shared/trigger-payout.ts` apagado. **Undeploy manual no Supabase**
  dessas duas funções, mais `validate-own-gateway-key` e
  `client-payment-methods`, também apagadas do código.
- Configuração de gateway/chave API do autônomo e modos
  `native_split`/`cross_gateway` de `autonomous_payouts` (migration 2288;
  repasses de teste fora do Zailom Pay descartados).
- Parte de agendamento do `asaas-webhook` e consulta direta a gateway em
  `booking-payment-status`. O `asaas-webhook` continua existindo só para a
  **assinatura das empresas**.
- Cartão salvo de gateway (`client_saved_payment_methods`, migration 2288)
  até o Pay oferecer equivalente.

Continuam: carteira/ledger do Booking (visão do que o Pay executou),
`autonomous_payouts` como registro, acordos/percentuais e taxa da Zailom
como fonte da divisão, e todo o Asaas de assinatura.

## Atualização 2026-12-23 — recebedores KYC, saldo e saque

Modelo confirmado por Luis, que substitui o "repasse direto na chave PIX"
descrito acima: o cliente paga a cobrança na conta da plataforma no Z2PAY
via Zailom Pay; a divisão cai no **saldo de cada recebedor com KYC
aprovado** (empresa e/ou autônomo); o saldo sai por **saque PIX para chave
do mesmo titular**. A chave PIX cadastrada é o destino do saque. **Sem KYC
aprovado, o recebedor não entra na divisão nem saca** — a trava vale no
servidor do Booking (`booking-create-payment`, parte > 0 exige
participant/recipient + status `approved`, senão 422 com aviso em
português) e o Pay repete a trava.

Cadastro nas telas de recebimento existentes (empresa em
`PaymentSettings`, autônomo em `AutonomousPayoutSettings`, painel
compartilhado `ZailomPayRecipientPanel`): nome/razão, CPF/CNPJ, e-mail,
telefone, tipo (PF/PJ pelo documento) e chave PIX de saque + tipo. Quem
fala com o Pay é a Edge Function **`zailom-pay-recipient`**
(verify_jwt ligado; empresa exige `settings.view_payments`, autônomo só o
próprio) usando os secrets existentes `ZAILOM_PAY_API_URL`/
`ZAILOM_PAY_API_KEY` — a chave do produto booking precisa dos escopos
`payments:*`, `recipients:write/read` e `payouts:write/read`.

Rotas do Pay consumidas:

- `POST /api/v1/recipients` — `externalOrganizationId` estável (empresa:
  `company_id`; autônomo: `employee:<employee_id>`), `legalName`/
  `displayName`/`personName`, `email`, `taxId`, `type`, `phone`,
  `pixKey`, `pixKeyType`. Resposta `{recipient:{participantId,
  externalRecipientId, kycStatus, ...}}`; vínculo e status gravados nas
  tabelas de recebimento (migration 2314, escrita só via service_role).
- `GET /api/v1/recipients/{participantId}` e
  `POST /api/v1/recipients/{participantId}/sync` — status do KYC
  (`pending`/`under_review`/`action_required`/`approved`/`rejected`/
  `suspended`).
- `POST /api/v1/recipients/{participantId}/kyc-link` — link efêmero
  `{kycUrl, expiresAt}`, mostrado na hora e **nunca persistido**. Dados
  bancários adicionais são concluídos nessa página hospedada.
- `GET /api/v1/recipients/{participantId}/balance` — `{available, pending}`.
- `POST /api/v1/recipients/{participantId}/withdrawals` — saque PIX com
  `Idempotency-Key` por pedido (repetir devolve o mesmo saque);
  `GET .../withdrawals` lista; `POST .../withdrawals/{id}/cancel` cancela.

Na cobrança (`POST /v1/charges`), `recipients` passa a levar também
`company_participant_id`, `autonomous_participant_id`,
`company_recipient_id` e `autonomous_recipient_id`, além das chaves PIX
(destino de saque). Testes puros da trava/validações:
`bun run scripts/test-zailom-pay-kyc.ts`.

### Regra das carteiras (correção de Luis, 2026-12-23)

- **PIX é só saída** (saque/transferência), nunca recebimento direto. O
  cliente paga pelo Zailom Pay; a divisão credita a **carteira da empresa**
  e a **carteira de cada autônomo**; cada um saca o disponível via PIX
  quando quiser, para chave do mesmo titular.
- **Funcionário fixo não tem carteira nem saldo** e não vê carteira: o
  salário sai da carteira da empresa via PIX nas datas de pagamento
  configuradas (`company_payroll_settings.pay_day`/adiantamento). Até lá o
  valor fica **reservado** (`wallet_reserves` kind `salary`, sincronizado
  por `hr_sync_salary_reserves`) e não entra no disponível para saque.
  A execução do pagamento de salário pelo Pay ainda não existe: hoje a
  folha registra o pagamento e o dinheiro sai fora do sistema. Ponto de
  execução futuro, sem inventar endpoint: quando o Pay expuser
  transferência PIX a partir do saldo do recebedor empresa, a folha chama
  essa operação por funcionário fixo na data configurada, com
  idempotência por folha/funcionário, e baixa a reserva correspondente.
- **Dono**: a carteira é da empresa. Dono que também é fixo recebe salário
  como fixo (reserva igual à dos demais). O saque da carteira da empresa é
  ato do dono, só sobre o disponível não reservado — a Edge Function
  `zailom-pay-recipient` recusa saque/cancelamento de quem não é dono e
  limita o valor ao saldo no Pay menos as reservas ativas.
- **Empresa sem CNPJ no início**: cadastro/KYC da empresa pode ser no CPF
  da pessoa dona (nome civil + CPF + chave PIX dela); CNPJ entra depois
  atualizando o cadastro. Nenhuma tela presume CNPJ.
- **Mesmo titular, vários papéis**: empresa no CPF do dono, sócio e
  autônomo com o mesmo CPF/CNPJ reaproveitam o recebedor/KYC no Pay,
  com participante e saldo separados por papel. Corrigir CPF/CNPJ
  errado antes da aprovação não colide com o cadastro já existente do
  documento correto. Chave PIX CPF/CNPJ tem o tipo derivado dos
  dígitos e precisa ser o documento do titular. Sem recebedor criado
  no provedor, a tela não oferece link de verificação; Atualizar
  status tenta concluir/reaproveitar o cadastro salvo.

## Atualização 2026-12-26 — carteira: erro exato, trava, mesmo titular, livre

- Consultar saldo: erro do Pay sobe com código e causa específica
  (ex.: `recipient_not_found` = recebedor de outro produto/ambiente da
  chave; `unauthorized`/`forbidden` = chave/escopo; 404 sem JSON = rota
  do Pay não publicada). A tela mostra o motivo, não um genérico.
- Saque: campo e botão desabilitados sem saldo livre ou sem KYC
  aprovado real (confirmado por sync/webhook, neste ambiente; aprovação
  simulada/manual ou de sandbox reaproveitada em produção não vale).
- Dados do recebedor travam depois do envio (pendente/em análise/
  aprovado) na tela, na Edge Function e no banco (migration 2350);
  alteração só pelo suporte. Antes de enviar — e se recusado — editável.
- Mesmo titular em empresa (Config. Pagamento) e sócio (Meu
  investimento): um cadastro de identidade na Z2PAY (o Pay reaproveita
  pelo documento), status sincronizado entre os papéis, saldo separado
  por carteira.
- Ao enviar o cadastro, o Booking pede o link real de verificação ao
  Pay (`POST /recipients/{id}/kyc-link`, que chama a Z2PAY) e abre na
  hora; fica pendente até sync/webhook (`recipient.kyc_updated`).
- Livre total após obrigações = saldo total registrado − salários dos
  fixos, contas da empresa (reservadas e pendentes), reservas,
  pró-labore/lucro de sócios, parte dos autônomos e taxas, linha a
  linha na tela. Saque nunca passa do livre nem do liberado no Pay.

## Atualização 2026-12-26 — cartão salvo do cliente (Z2PAY Tokenizer)

Cartão salvo volta pelo Zailom Pay/Z2PAY, sem Asaas e sem PAN/CVV no Booking:

- Navegador carrega `https://cdn.z2pay.com/assets/tokenizer.js` e tokeniza
  direto na Z2PAY: `Z2Pay.Tokenizer({ companyId, apiUrl }).createCardToken(
  { number, holder, document, cvv, expiration })`. Número/CVV são limpos dos
  campos logo após tokenizar e nunca são enviados ao Booking (corpo com
  PAN/CVV ou formato antigo é recusado nas Edge Functions).
- Config pública do Tokenizer vem do Pay via proxy autenticado
  `client-payment-methods` (ação `tokenizer-config`):
  `GET /v1/payment-methods/tokenizer-config` →
  `{ company_id, environment, api_base_url, card_validation }`.
  `card_validation.message` é o aviso que a tela mostra **antes** de
  salvar: validação real com cobrança temporária de **R$ 1,23**
  estornada automaticamente (a Z2PAY não tem pré-autorização e salvar
  sem cobrar não valida). Recusado → `card_validation_refused`, nada
  salvo nem cobrado; `save-card` devolve `{ card, validation }`.
  Só cartão de **crédito** salva/cobra — débito tokenizado/salvo não
  é documentado na Z2PAY. A tela **não oferece salvar débito** e avisa
  que débito só no local, na maquininha da empresa (online: crédito,
  PIX ou boleto aceitos). `card_validation` traz também
  `card_type:"credit"` e `debit_supported:false`; o resultado da
  validação volta em `validation.message` e a tela mostra ao cliente.
- Carteira do cliente (painel do cliente e checkout), mesmo proxy:
  `GET/POST /v1/customers/:externalId/cards` (adicionar com
  `{ token, card_type:"credit", payer }`; `card_type:"debit"` recusa
  `422 debit_card_not_supported` antes de gastar o token, no Booking e
  no Pay) e `DELETE /v1/customers/:externalId/cards/:cardId`.
  `externalId` é sempre o id do usuário autenticado no Booking,
  derivado no servidor. Cartões voltam mascarados com
  `card_type:"credit"` persistido no Pay (migration 021)
  (`id/card_type/brand/last4/holder_name/exp/status`); o Booking não
  grava tabela local de cartões.
- Cobrança com cartão novo ou salvo: `booking-create-payment` repassa
  `card: { token?, card_id?, save?, card_type:"credit", external_customer_id }`
  na criação da
  cobrança, depois de validar método, sessão e (para `card_id`) que o cartão
  é do próprio cliente e está ativo na carteira dele no Pay.
