# Edge Function — `process-scheduled-payouts`

Executor dos repasses agendados do Zailom Booking (regras `end_of_day` e
`interval_days`).

## O que faz

A cada execução, busca em `autonomous_payouts` os repasses com status
`pending` e `scheduled_for` vencido (até 50 por execução) e re-invoca
`process-autonomous-payout` para cada `booking_id`. O motor executa a
transferência da linha existente — nunca cria uma segunda linha para o mesmo
agendamento.

Sem este executor, repasses agendados ficariam presos em `pending` para
sempre: `process-autonomous-payout` só calcula o `scheduled_for` e devolve
"Agendado para … (job processa)".

## Verify JWT

**DESATIVADO** — chamado por cron sem sessão de usuário.

## Deploy

```bash
supabase functions deploy process-scheduled-payouts --no-verify-jwt
```

## Agendamento (pg_cron — rodar no SQL Editor do Supabase, deploy manual)

```sql
select cron.schedule(
  'process-scheduled-payouts', '*/15 * * * *',
  $$ select net.http_post(
      url := 'https://<PROJECT>.supabase.co/functions/v1/process-scheduled-payouts',
      headers := '{"Content-Type":"application/json", "Authorization":"Bearer <SERVICE_ROLE_KEY>"}'::jsonb,
      body := '{}'::jsonb
     ); $$
);
```

Trocar `<PROJECT>` pelo ref do projeto e `<SERVICE_ROLE_KEY>` pela service
role key. Não commitar a chave em nenhum arquivo.

## Teste manual (antes de ativar o cron)

```bash
curl -X POST https://<PROJECT>.supabase.co/functions/v1/process-scheduled-payouts \
  -H "Authorization: Bearer <SERVICE_ROLE_KEY>" \
  -H "apikey: <SERVICE_ROLE_KEY>" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Com nenhum repasse vencido, a resposta deve ser
`{"ok":true,"due":0,"processed":0,"paid":0,"stillPending":0,"failed":0,...}`.
