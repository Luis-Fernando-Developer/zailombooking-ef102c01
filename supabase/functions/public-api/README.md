# Zailom Booking — Public REST API (v1)

> Base URL (produção): **`https://api-booking.zailom.com/v1`**
> Base URL (Supabase direto): `https://<PROJECT>.functions.supabase.co/public-api/v1`
> Referência visual/OpenAPI: `/api-docs` (catálogo em `src/lib/endpoints-catalog.ts`)

API oficial do Zailom Booking. Variáveis e escopos são estáveis: novas
integrações usam os mesmos nomes (`client_id`, `service_id`, `employee_id`,
`booking_date`, `booking_time`, `hold_id`, `booking_id`, `payment_id`,
`method`, `date_init`, `date_end`); `combo_id` é alternativa explícita ao
`service_id: "combo:<id>"` que `GET /services` devolve.

## Autenticação

Toda requisição (exceto `GET /health`) precisa de API Key da **empresa**:

```
Authorization: Bearer zlm_XXXXXXXXXXXXXXXX
```
ou
```
x-api-key: zlm_XXXXXXXXXXXXXXXX
```

Escopos (inalterados): `read` = GET, `write` = POST/PATCH/DELETE.
Tudo é escopado à empresa da chave: recurso de outra empresa é `404`.

## Modelo atual (agendamento e pagamento)

- **Online:** `POST /booking-holds` segura o horário (hold temporário,
  ainda **não** é agendamento) → `POST /payments` gera a cobrança no
  **Zailom Pay** → pago de fato → `POST /booking-holds/:id/complete`
  transforma o hold em agendamento real. Mesma regra da landing.
- **Direto:** `POST /bookings` cria agendamento para **pagar no local**
  (`payment_status: "pending"`). Preço/duração vêm do banco; `price`,
  `amount` e status do corpo não mandam.
- **Dinheiro:** cliente paga a cobrança na conta da plataforma no
  Zailom Pay/Z2PAY; o Pay divide empresa/autônomo/taxa como saldo de
  recebedores com KYC aprovado, e cada um saca via PIX para a conta do
  mesmo titular. PIX aqui é método de cobrança do cliente e método de
  saque do recebedor — nunca recebimento direto na conta da empresa.
  Assinatura da empresa (Asaas) não passa por esta API.
- **Métodos online:** `pix`, `credit_card` (retorna `invoice_url` do
  checkout do Pay; nunca envie número/CVV nem cartão salvo pela API) e
  `boleto`, conforme aceitos e com a carteira vinculada
  (`GET /payments/methods`). **Débito e dinheiro são só no local.**
- **Combo:** preço do combo, duração = soma atual dos itens,
  disponibilidade pelo 1º item filtrada pela duração inteira, e o
  profissional precisa executar todos os itens.
- **Limite/suspensão:** disponibilidade vazia e escrita recusada com
  aviso genérico (`booking_unavailable`), sem vazar motivo interno.
  Leitura, cancelamento/estorno e reagendamento de existente seguem as
  regras de cada endpoint.
- **Política de cancelamento/falta:** `GET /policies` devolve os textos
  da empresa já preenchidos. Criar com `cancellation_policy_accepted: true`
  (direto ou no `complete` do hold) registra o aceite; sem aceite, a
  devolução é integral. **Cancelar** (`POST /bookings/:id/cancel`, campo
  `kind`): pago online estorna pelo Pay — integral ou parcial conforme a
  política aceita (janela curta/prazo; retenção dentro do prazo, em cima
  da hora e na falta, cada uma percentual ou valor fixo configurado,
  fixo com teto no total pago), com `cancellation_fee_mode`,
  `cancellation_fee_percent`, `cancellation_fee_fixed_amount`,
  `retained_amount`/`refund_amount` na resposta; pago no local fica
  devolução manual pendente do valor a devolver. **Reagendar nunca estorna.**
- **Confirmar pagamento** reconsulta o Pay (nunca marca pago na mão) e,
  sendo de hold, já completa o hold. **Cancelar cobrança** pendente
  libera o hold; paga, estorna pelo caminho central.

## Endpoints

### Serviços e profissionais
| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/services` | Serviços **e combos** ativos (`combo:<id>`, `combo_id`, `type`) |
| GET | `/services/details/:service_id` | Detalhes (aceita `combo:<id>`) |
| GET | `/services/:service_id/duration` · `/price` | Duração/preço da oferta |
| GET | `/services/:service_id/employees` | Profissionais elegíveis e agendáveis |
| GET | `/employees?service_id=` ou `?combo_id=` | Lista (filtrando, só elegíveis com slot) |
| GET | `/employees/:employee_id` | Detalhes |
| GET | `/employees/:employee_id/interval?date_init=&date_end=` | Agenda ocupada |

### Disponibilidade
| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/availability/dates?employee_id=&service_id=&date_init=&date_end=` | Dias com slot para a duração inteira |
| GET | `/availability/slots?employee_id=&service_id=&date=` | Horários livres no dia |
| GET | `/availability/next?employee_id=&service_id=` | Próximo horário (até 60d) |

`service_id` aceita `combo:<id>`; `combo_id` é alternativa em todas.

### Clientes
| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/clients?phone=` | Busca por WhatsApp/telefone |
| POST | `/clients` | Cria; telefone existente retorna o mesmo com `existing: true` |
| PATCH | `/clients/:client_id` | Atualiza (não cria) |
| GET | `/clients/:client_id/bookings?scope=upcoming\|past\|all` | Agendamentos (com combo/total/estorno) |

### Checkout online (hold)
| Método | Rota | Descrição |
| --- | --- | --- |
| POST | `/booking-holds` | `{client_id, service_id\|combo_id, employee_id, booking_date, booking_time, hold_minutes?}` |
| GET | `/booking-holds/:hold_id` | Estado do hold (inclui `combo_id`) |
| POST | `/booking-holds/:hold_id/cancel` | Libera o horário |
| POST | `/booking-holds/:hold_id/complete` | `{payment_id}` pago → agendamento real (idempotente) |

### Agendamentos
| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/policies` | Políticas da empresa (cancelamento + privacidade/LGPD, variáveis preenchidas) |
| POST | `/bookings` | Direto/pagar no local (gate + slot + duração inteira; `cancellation_policy_accepted: true` registra o aceite) |
| GET | `/bookings/:booking_id` | Consulta (combo, `total_price`, `refund_status`) |
| POST | `/bookings/:booking_id/cancel` | Cancela/falta com estorno (integral ou parcial pela política); `kind`: `client_cancel` (padrão), `company_cancel`, `no_show`, `company_not_performed`, `client_desisted`, `emergency_waived` |
| POST | `/bookings/:booking_id/confirm` | Confirma pendente (não confirma pagamento) |
| POST | `/bookings/:booking_id/reschedule` | `{new_date, new_time, new_employee_id?}` sem estorno |

Payload de criação direta:
```json
{
  "client_id": "uuid",
  "service_id": "uuid ou combo:uuid",
  "employee_id": "uuid",
  "booking_date": "2026-07-15",
  "booking_time": "15:00"
}
```
`booking_date` (`YYYY-MM-DD`) + `booking_time` (`HH:mm`, fuso
`America/Sao_Paulo`) são a fonte única; não envie `start_time` ISO.

### Pagamentos (Zailom Pay)
| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/payments/methods` | Métodos online aceitos + `provider: "zailom_pay"` |
| POST | `/payments` | `{hold_id\|booking_id, method, payer?, coupon_code?}` |
| GET | `/payments/:payment_id` | Status reconciliado no Pay (+ `refund_status`) |
| POST | `/payments/:payment_id/confirm` | Reconsulta o Pay; hold pago vira agendamento |
| POST | `/payments/:payment_id/cancel` | Pendente libera hold; paga estorna |

`payment_id` aceita o ID da cobrança no Pay ou o UUID interno.
Repetir `POST /payments` do mesmo hold/agendamento devolve a mesma
cobrança pendente (sem cobrar duas vezes).

### Notificações & Templates
| Método | Rota | Descrição |
| --- | --- | --- |
| POST | `/notifications` | Eventos `booking.*`/`payment.*` da empresa da chave |
| GET | `/templates` | Catálogo de modelos |

## Erros

`400` payload · `401` chave · `403` escopo · `404` recurso/rota ·
`409` conflito (slot, gate, estado) · `422` regra (método/oferta) ·
`500` interno. Corpo: `{ "error": "mensagem", "code": "opcional", ... }`.

## Domínio

`api-booking.zailom.com` (proxy) → Edge Function `public-api`.
Handlers aceitam `/v1/...` e `/functions/v1/public-api/v1/...`.
