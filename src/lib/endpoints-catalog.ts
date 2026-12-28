// =============================================================================
// ENDPOINTS CATALOG (single source of truth)
// Dados puros — sem React/DOM — para permitir consumo por:
//  - página /api-docs (UI custom)
//  - página /api-docs/swagger (Swagger UI)
//  - script scripts/generate-openapi.ts (gera public/openapi.{json,yaml})
//  - edge function supabase/functions/openapi-spec (versão "live")
// =============================================================================

export type Param = {
  /** Stable, semantic name shared by API consumers and automation tools. */
  /** Optional template variable name when it differs from the HTTP parameter key. */
  templateName?: string;
  name: string;
  type: string;
  location: "path" | "query" | "body" | "header";
  required?: boolean;
  description: string;
  example?: string;
};

export type Endpoint = {
  id: string;
  group: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  title: string;
  description: string;
  params: Param[];
  bodyExample?: Record<string, unknown>;
  responseExample: unknown;
};

export const ENDPOINTS: Endpoint[] = [
  // -------------------- Serviços --------------------
  {
    id: "list-services",
    group: "Serviços",
    method: "GET",
    path: "/services",
    title: "Listar serviços",
    description: "Retorna serviços e combos ativos da empresa vinculada à API key. Combo vem com id \"combo:<id>\", combo_id, type \"combo\", preço do combo e duração igual à soma atual dos itens; use esse id (ou combo_id) nas próximas chamadas.",
    params: [],
    responseExample: [
      { id: "uuid", name: "Corte masculino", duration_minutes: 30, price: 50.0 },
    ],
  },
  {
    id: "get-service",
    group: "Serviços",
    method: "GET",
    path: "/services/details/:service_id",
    title: "Detalhes do serviço",
    description: "Retorna os detalhes do serviço ou combo identificado por service_id (aceita \"combo:<id>\") no contexto da empresa vinculada à API key. Use o identificador retornado por GET /services; não use o nome como identificador.",
    params: [
      { name: "service_id", type: "uuid", location: "path", required: true, description: "Identificador do serviço", example: "123e4567-e89b-12d3-a456-426614174000" },
    ],
    responseExample: { id: "uuid", name: "Corte masculino", duration_minutes: 30, price: 50.0 },
  },
  {
    id: "get-service-duration",
    group: "Serviços",
    method: "GET",
    path: "/services/:service_id/duration",
    title: "Duração do serviço",
    description: "Retorna a duração em minutos do serviço identificado por service_id. Use o identificador retornado por GET /services.",
    params: [{ name: "service_id", type: "uuid", location: "path", required: true, description: "Identificador do serviço" }],
    responseExample: { duration_minutes: 30 },
  },
  {
    id: "get-service-price",
    group: "Serviços",
    method: "GET",
    path: "/services/:service_id/price",
    title: "Preço do serviço",
    description: "Retorna o preço do serviço identificado por service_id. Use o identificador retornado por GET /services.",
    params: [{ name: "service_id", type: "uuid", location: "path", required: true, description: "Identificador do serviço" }],
    responseExample: { price: 50.0 },
  },
  {
    id: "service-employees",
    group: "Serviços",
    method: "GET",
    path: "/services/:service_id/employees",
    title: "Listar profissionais do serviço",
    description: "Lista profissionais ativos e agendáveis habilitados ao serviço/combo de service_id (combo: precisa executar todos os itens e ter slot real na janela).",
    params: [
      { name: "service_id", type: "uuid", location: "path", required: true, description: "Identificador do serviço" },
    ],
    responseExample: [{ id: "uuid", name: "João" }],
  },

  // -------------------- Profissionais --------------------
  {
    id: "list-employees",
    group: "Profissionais",
    method: "GET",
    path: "/employees",
    title: "Listar profissionais",
    description: "Lista profissionais ativos. Filtre por `service_id` (aceita \"combo:<id>\") ou `combo_id`; filtrando, só quem executa a oferta e tem slot real.",
    params: [
      { name: "service_id", type: "string", location: "query", description: "Filtra por serviço ou combo:<id>", example: "123e4567-e89b-12d3-a456-426614174000" },
      { name: "combo_id", type: "uuid", location: "query", description: "Alternativa explícita ao service_id combo:<id>" },
    ],
    responseExample: [{ id: "uuid", name: "João", role: "Barbeiro" }],
  },
  {
    id: "get-employee",
    group: "Profissionais",
    method: "GET",
    path: "/employees/:employee_id",
    title: "Detalhes do profissional",
    description: "Retorna os dados do profissional identificado por employee_id.",
    params: [{ name: "employee_id", type: "uuid", location: "path", required: true, description: "Identificador do profissional" }],
    responseExample: { id: "uuid", name: "João", role: "Barbeiro", is_active: true },
  },
  {
    id: "employee-busy",
    group: "Profissionais",
    method: "GET",
    path: "/employees/:employee_id/interval",
    title: "Agenda ocupada por intervalo",
    description: "Retorna os agendamentos ativos do profissional identificado por employee_id no intervalo informado. Use date_init para a data inicial e date_end para a data final, ambas no formato YYYY-MM-DD. Substitua os placeholders pelos valores reais antes de enviar a requisição.",
    params: [
      { name: "employee_id", type: "uuid", location: "path", required: true, description: "Identificador do profissional retornado pela API" },
      { name: "date_init", type: "date", location: "query", required: true, description: "Data inicial do intervalo (YYYY-MM-DD). Use date_init na query string.", example: "2026-10-05" },
      { name: "date_end", type: "date", location: "query", required: true, description: "Data final do intervalo (YYYY-MM-DD). Use date_end na query string.", example: "2026-10-31" },
    ],
    responseExample: [{ id: "uuid", booking_date: "2026-07-10", start_time: "14:00", end_time: "14:30" }],
  },

  // -------------------- Disponibilidade --------------------
  {
    id: "availability-dates",
    group: "Disponibilidade",
    method: "GET",
    path: "/availability/dates",
    title: "Dias disponíveis",
    description:
      "Retorna os dias com ao menos um horário livre para a duração inteira do serviço/combo. Respeita escala, ausências, bloqueios, holds, limite de plano e suspensão (indisponível genérico, sem motivo interno). Informe employee_id, service_id (aceita combo:<id>) ou combo_id, date_init e date_end.",
    params: [
      { name: "employee_id", type: "uuid", location: "query", required: true, description: "Identificador do profissional" },
      { name: "service_id", type: "string", location: "query", required: true, description: "Serviço ou combo:<id> (ou use combo_id)" },
      { name: "combo_id", type: "uuid", location: "query", description: "Alternativa explícita ao service_id combo:<id>" },
      { name: "date_init", type: "date", location: "query", required: true, description: "Data inicial do intervalo (YYYY-MM-DD). Use date_init na query string.", example: "2026-10-05" },
      { name: "date_end", type: "date", location: "query", required: true, description: "Data final do intervalo (YYYY-MM-DD). Use date_end na query string.", example: "2026-10-31" },
    ],
    responseExample: ["2026-07-10", "2026-07-11", "2026-07-14"],
  },
  {
    id: "availability-slots",
    group: "Disponibilidade",
    method: "GET",
    path: "/availability/slots",
    title: "Horários disponíveis no dia",
    description: "Lista horários livres para a duração inteira do serviço/combo na data (YYYY-MM-DD). Empresa em limite/suspensão retorna slots vazios com aviso genérico.",
    params: [
      { name: "employee_id", type: "uuid", location: "query", required: true, description: "Identificador do profissional" },
      { name: "service_id", type: "string", location: "query", required: true, description: "Serviço ou combo:<id> (ou use combo_id)" },
      { name: "combo_id", type: "uuid", location: "query", description: "Alternativa explícita ao service_id combo:<id>" },
      { name: "date", type: "date", location: "query", required: true, description: "Data (YYYY-MM-DD)", example: "2026-10-05" },
    ],
    responseExample: ["09:00", "09:30", "10:00", "14:30"],
  },
  {
    id: "availability-next",
    group: "Disponibilidade",
    method: "GET",
    path: "/availability/next",
    title: "Próximo horário livre",
    description: "Encontra o próximo horário livre para a duração inteira do serviço/combo, em janela de até 60 dias.",
    params: [
      { name: "employee_id", type: "uuid", location: "query", required: true, description: "Identificador do profissional" },
      { name: "service_id", type: "string", location: "query", required: true, description: "Serviço ou combo:<id> (ou use combo_id)" },
      { name: "combo_id", type: "uuid", location: "query", description: "Alternativa explícita ao service_id combo:<id>" },
    ],
    responseExample: { date: "2026-07-10", time: "09:00" },
  },

  // -------------------- Clientes --------------------
  {
    id: "find-client",
    group: "Clientes",
    method: "GET",
    path: "/clients",
    title: "Buscar cliente por telefone/WhatsApp",
    description: "Localiza um cliente pelo telefone/WhatsApp. Substitua {{phone}} pelo telefone do cliente; aceite os formatos E.164 ou nacional conforme a validação da API.",
    params: [
      { name: "phone", type: "string", location: "query", required: true, description: "Telefone/WhatsApp (E.164 ou nacional)", example: "5511999998888" },
    ],
    responseExample: { id: "uuid", name: "Maria", phone: "5511999998888" },
  },
  {
    id: "create-client",
    group: "Clientes",
    method: "POST",
    path: "/clients",
    title: "Criar cliente",
    description: "Cria um cliente. Se o telefone já existir na empresa, retorna o existente com existing=true (idempotente, sem duplicar nem alterar).",
    params: [
      { name: "name", type: "string", location: "body", required: true, description: "Nome do cliente" },
      { name: "phone", type: "string", location: "body", required: true, description: "Telefone/WhatsApp" },
      { name: "email", type: "string", location: "body", description: "E-mail opcional" },
    ],
    bodyExample: { name: "Maria", phone: "5511999998888" },
    responseExample: { id: "uuid", name: "Maria", phone: "5511999998888" },
  },
  {
    id: "update-client",
    group: "Clientes",
    method: "PATCH",
    path: "/clients/:client_id",
    title: "Atualizar cliente",
    description: "Atualiza o cliente identificado por client_id. Não cria cliente novo. Envie somente os campos que deseja alterar.",
    params: [
      { name: "client_id", type: "uuid", location: "path", required: true, description: "Identificador do cliente" },
      { name: "name", type: "string", location: "body", description: "Novo nome" },
      { name: "phone", type: "string", location: "body", description: "Novo telefone/WhatsApp" },
      { name: "email", type: "string", location: "body", description: "Novo e-mail; envie null para remover" },
    ],
    bodyExample: { name: "Maria Silva", phone: "5511999998888" },
    responseExample: { id: "uuid", name: "Maria Silva", phone: "5511999998888" },
  },
  {
    id: "client-bookings",
    group: "Clientes",
    method: "GET",
    path: "/clients/:client_id/bookings",
    title: "Agendamentos do cliente",
    description: "Lista agendamentos passados e/ou futuros do cliente identificado por client_id. O parâmetro scope aceita upcoming, past ou all.",
    params: [
      { name: "client_id", type: "uuid", location: "path", required: true, description: "Identificador do cliente" },
      { name: "scope", type: "enum", location: "query", description: "upcoming | past | all (default: all)", example: "upcoming" },
    ],
    responseExample: [{ id: "uuid", booking_date: "2026-07-10", start_time: "14:00", status: "confirmed" }],
  },

  // -------------------- Reservas temporárias --------------------
  {
    id: "create-booking-hold", group: "Reservas temporárias", method: "POST", path: "/booking-holds",
    title: "Criar reserva temporária",
    description: "Reserva temporariamente o horário para checkout online (serviço ou combo). O hold NÃO é agendamento: só vira agendamento real após pagamento confirmado + complete. Expira sozinho se não concluir.",
    params: [
      { name: "client_id", type: "uuid", location: "body", required: true, description: "Identificador do cliente" },
      { name: "service_id", type: "string", location: "body", required: true, description: "Serviço ou combo:<id> (ou use combo_id)" },
      { name: "combo_id", type: "uuid", location: "body", description: "Alternativa explícita ao service_id combo:<id>" },
      { name: "employee_id", type: "uuid", location: "body", required: true, description: "Identificador do profissional" },
      { name: "booking_date", type: "date", location: "body", required: true, description: "YYYY-MM-DD" },
      { name: "booking_time", type: "time", location: "body", required: true, description: "HH:mm" },
      { name: "hold_minutes", type: "integer", location: "body", required: false, description: "Duração do hold em minutos (1–30; padrão: 10)", example: "10" },
    ],
    bodyExample: { client_id: "uuid", service_id: "uuid", employee_id: "uuid", booking_date: "2026-10-05", booking_time: "15:00", hold_minutes: 10 },
    responseExample: { id: "hold_xxx", status: "active", expires_at: "2026-10-05T18:10:00.000Z", booking_date: "2026-10-05", booking_time: "15:00" },
  },
  {
    id: "get-booking-hold", group: "Reservas temporárias", method: "GET", path: "/booking-holds/:hold_id",
    title: "Consultar reserva temporária",
    description: "Consulta o estado da reserva temporária e identifica se ela ainda está ativa ou expirou.",
    params: [{ name: "hold_id", type: "uuid", location: "path", required: true, description: "Identificador da reserva temporária" }],
    responseExample: { id: "hold_xxx", status: "active", expires_at: "2026-10-05T18:10:00.000Z" },
  },
  {
    id: "cancel-booking-hold", group: "Reservas temporárias", method: "POST", path: "/booking-holds/:hold_id/cancel",
    title: "Cancelar reserva temporária", description: "Libera o horário reservado antes do pagamento ou conclusão do checkout.",
    params: [{ name: "hold_id", type: "uuid", location: "path", required: true, description: "Identificador da reserva temporária" }],
    responseExample: { ok: true, status: "cancelled" },
  },
  {
    id: "complete-booking-hold", group: "Reservas temporárias", method: "POST", path: "/booking-holds/:hold_id/complete",
    title: "Finalizar reserva temporária", description: "Transforma o hold em agendamento real somente com pagamento confirmado no Zailom Pay e correspondente a este hold. Repetir é idempotente (already_completed).",
    params: [
      { name: "hold_id", type: "uuid", location: "path", required: true, description: "Identificador da reserva temporária" },
      { name: "payment_id", type: "string", location: "body", required: true, description: "ID do pagamento confirmado" },
    ],
    bodyExample: { payment_id: "pay_xxx" },
    responseExample: { booking_id: "uuid", hold_id: "hold_xxx", payment_id: "pay_xxx", status: "confirmed" },
  },

  // -------------------- Agendamentos --------------------
  {
    id: "create-booking",
    group: "Agendamentos",
    method: "POST",
    path: "/bookings",
    title: "Criar agendamento",
    description:
      "Cria agendamento direto (pagar no local, payment_status pending). Pagamento online não nasce aqui: use booking-holds -> payments -> complete. Preço/duração derivados do banco (price do corpo é ignorado). Envie booking_date + booking_time; service_id aceita combo:<id> ou use combo_id.",
    params: [
      { name: "client_id", type: "uuid", location: "body", required: true, description: "Identificador do cliente" },
      { name: "service_id", type: "string", location: "body", required: true, description: "Serviço ou combo:<id> (ou use combo_id)" },
      { name: "combo_id", type: "uuid", location: "body", description: "Alternativa explícita ao service_id combo:<id>" },
      { name: "employee_id", type: "uuid", location: "body", required: true, description: "Identificador do profissional" },
      { name: "booking_date", type: "date", location: "body", required: true, description: "YYYY-MM-DD, ex.: 2026-07-15" },
      { name: "booking_time", type: "time", location: "body", required: true, description: "HH:mm, ex.: 15:00" },
    ],
    bodyExample: {
      client_id: "uuid",
      service_id: "uuid",
      employee_id: "uuid",
      booking_date: "2026-07-15",
      booking_time: "15:00",
    },
    responseExample: { id: "uuid", status: "confirmed" },
  },
  {
    id: "get-booking",
    group: "Agendamentos",
    method: "GET",
    path: "/bookings/:booking_id",
    title: "Consultar agendamento",
    description: "Retorna os detalhes do agendamento identificado por booking_id, dentro da empresa vinculada à API key.",
    params: [{ name: "booking_id", type: "uuid", location: "path", required: true, description: "Identificador do agendamento" }],
    responseExample: { id: "uuid", status: "confirmed" },
  },
  {
    id: "cancel-booking",
    group: "Agendamentos",
    method: "POST",
    path: "/bookings/:booking_id/cancel",
    title: "Cancelar agendamento",
    description: "Cancela pelo caminho central: pago online estorna integralmente pelo Zailom Pay (refund_status/refund_message/refund_protocol na resposta; retry automático por 24h); pago no local fica devolução manual pendente. Repetir é idempotente.",
    params: [
      { name: "booking_id", type: "uuid", location: "path", required: true, description: "Identificador do agendamento" },
      { name: "reason", type: "string", location: "body", description: "Motivo opcional" },
    ],
    bodyExample: { reason: "Cliente solicitou via WhatsApp" },
    responseExample: { ok: true },
  },
  {
    id: "confirm-booking", group: "Agendamentos", method: "POST", path: "/bookings/:booking_id/confirm",
    title: "Confirmar agendamento",
    description: "Confirma agendamento pendente da empresa da API key (confirmado repete idempotente; cancelado/concluído retorna 409). Não confirma pagamento.",
    params: [{ name: "booking_id", type: "uuid", location: "path", required: true, description: "Identificador do agendamento" }],
    responseExample: { data: { id: "uuid", booking_status: "confirmed" } },
  },
  {
    id: "reschedule-booking",
    group: "Agendamentos",
    method: "POST",
    path: "/bookings/:booking_id/reschedule",
    title: "Reagendar",
    description: "Reagenda data/hora (e opcionalmente profissional) com as mesmas validações de disponibilidade/duração inteira. Reagendar NÃO estorna: o pagamento continua valendo. Pago não troca de serviço/combo aqui.",
    params: [
      { name: "booking_id", type: "uuid", location: "path", required: true, description: "Identificador do agendamento" },
      { name: "new_date", type: "date", location: "body", required: true, description: "Nova data" },
      { name: "new_time", type: "time", location: "body", required: true, description: "Novo horário" },
      { name: "new_employee_id", type: "uuid", location: "body", description: "Novo profissional opcional" },
      { name: "new_service_id", type: "string", location: "body", description: "Troca de oferta opcional (só se não pago); aceita combo:<id>" },
      { name: "new_combo_id", type: "uuid", location: "body", description: "Alternativa explícita para trocar para um combo" },
    ],
    bodyExample: { new_date: "2026-07-11", new_time: "15:00" },
    responseExample: { ok: true },
  },

  // -------------------- Pagamentos --------------------
  {
    id: "payment-methods",
    group: "Pagamentos",
    method: "GET",
    path: "/payments/methods",
    title: "Formas de pagamento",
    description: "Retorna métodos de cobrança ONLINE pelo Zailom Pay (pix, credit_card, boleto) quando a carteira está vinculada e o método está aceito. Débito/dinheiro são pagamento no local e não aparecem.",
    params: [],
    responseExample: { payment_mode: "zailom_pay", provider: "zailom_pay", methods: ["pix", "credit_card"], payout_flow: null },
  },
  {
    id: "create-payment",
    group: "Pagamentos",
    method: "POST",
    path: "/payments",
    title: "Gerar cobrança",
    description: "Gera cobrança online no Zailom Pay (split empresa/autônomo/taxa; saque PIX só do recebedor com KYC). Envie booking_id XOR hold_id; valor derivado do banco (amount ignorado). Pix retorna QR/copia-e-cola; crédito retorna invoice_url do checkout — nunca envie número/CVV nem cartão salvo pela API. Repetir devolve a mesma cobrança pendente.",
    params: [
      { name: "booking_id", type: "uuid", location: "body", description: "ID do agendamento existente. Não envie junto com hold_id." },
      { name: "hold_id", type: "uuid", location: "body", description: "ID da reserva temporária criada por POST /booking-holds. Não envie junto com booking_id." },
      { name: "method", type: "enum", location: "body", required: true, description: "pix | credit_card | boleto (debit_card é só no local e retorna 422)" },
      { name: "payer", type: "string", location: "body", description: "Objeto opcional {name,email,phone,cpf_cnpj}; sem ele usa o cliente do agendamento/hold" },
      { name: "coupon_code", type: "string", location: "body", description: "Cupom opcional validado/reservado no servidor" },
    ],
    bodyExample: { hold_id: "uuid", method: "pix" },
    responseExample: { id: "pay_xxx", method: "PIX", invoice_url: "https://example.com/i/xxx", pix_qr_code: "data:image/png;base64,...", pix_payload: "00020126...", status: "pending" },
  },
  {
    id: "get-payment",
    group: "Pagamentos",
    method: "GET",
    path: "/payments/:payment_id",
    title: "Consultar pagamento",
    description: "Consulta e reconcilia o status no Zailom Pay (webhook é o caminho principal). payment_id pode ser o ID da cobrança no Pay ou o UUID interno. Inclui refund_status quando houver estorno.",
    params: [
      { name: "payment_id", type: "string", location: "path", required: true, description: "ID do pagamento ou identificador da cobrança no Zailom Pay" },
    ],
    responseExample: { id: "pay_xxx", status: "pending", gateway_status: "PENDING", method: "PIX" },
  },

  {
    id: "confirm-payment", group: "Pagamentos", method: "POST", path: "/payments/:payment_id/confirm",
    title: "Confirmar pagamento",
    description: "Reconsulta o Zailom Pay e só confirma com prova de pagamento (nunca marca pago na mão). Se for de um hold, completa o hold e devolve booking_id.",
    params: [{ name: "payment_id", type: "string", location: "path", required: true, description: "Identificador interno do pagamento" }],
    responseExample: { data: { id: "pay_xxx", status: "confirmed" } },
  },
  {
    id: "cancel-payment", group: "Pagamentos", method: "POST", path: "/payments/:payment_id/cancel",
    title: "Cancelar pagamento",
    description: "Cancela cobrança pendente e libera o hold (não apresente mais QR/link). Se já paga, estorna pelo caminho central (com booking) ou direto no Pay (hold sem booking) e devolve refund_status.",
    params: [{ name: "payment_id", type: "string", location: "path", required: true, description: "Identificador interno do pagamento" }],
    responseExample: { data: { id: "pay_xxx", status: "cancelled" } },
  },

  // -------------------- Notificações --------------------
  {
    id: "list-templates",
    group: "Notificações",
    method: "GET",
    path: "/templates",
    title: "Listar modelos de notificação",
    description: "Retorna os modelos de notificação configurados para a empresa vinculada à API key.",
    params: [],
    responseExample: { data: [{ key: "confirmation", variants: [{ channel: "whatsapp", configured: true, template: null }] }] },
  },
  {
    id: "send-notification",
    group: "Notificações",
    method: "POST",
    path: "/notifications",
    title: "Disparar notificação",
    description:
      "Solicita envio de notificação. Eventos `booking.*` disparam automaticamente `notify-booking-change`.",
    params: [
      { name: "event", type: "string", location: "body", required: true, description: "Ex.: booking.created" },
      { name: "booking_id", type: "uuid", location: "body", description: "Se evento de booking" },
    ],
    bodyExample: { event: "booking.created", booking_id: "uuid" },
    responseExample: { ok: true },
  },
];
