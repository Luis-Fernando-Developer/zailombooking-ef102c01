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
- **Estorno** volta pelo webhook (`charge.refunded`): o Booking marca o
  pagamento como estornado e reverte o registro do repasse; o dinheiro em si
  é o Pay quem devolve.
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
