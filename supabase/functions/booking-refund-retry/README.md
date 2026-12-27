# booking-refund-retry (tentativa automática de estorno)

Configuração necessária (uma vez, sem colar segredo em chat):

1. Criar o segredo `REFUND_CRON_SECRET` nas secrets das Edge Functions
   do Supabase (valor aleatório longo, gerado por quem configura).
2. Agendar um POST a cada **1 minuto** para a função
   `booking-refund-retry` com o header `x-cron-secret: <REFUND_CRON_SECRET>`
   (mesmo padrão de `company-email`/`company-ownership`).

O cron de 1 minuto não gera rajada: ele só pega estornos vencidos
(`refund_next_attempt_at`), em lote de até 5, com claim/lease no banco.
O espaçamento real é o backoff gravado: 1m, 5m, 15m, 30m, 1h, 2h, 4h,
6h (teto), com jitter.
