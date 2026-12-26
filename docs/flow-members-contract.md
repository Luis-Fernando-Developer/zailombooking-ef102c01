# Contrato Booking → Zailom Flow: workspace + membros

Booking é a fonte única de pessoas/permissões. O Flow não cadastra membro
por conta própria para workspace provisionado pelo Booking.

## Regras
- Sem proprietário definido no Booking (`employees.role='owner'` ativo):
  workspace **sem membro humano**. Quem cadastrou a empresa não vira membro.
- Proprietário definido → membro `owner` com o e-mail de login dele.
- Funcionário ativo com permissão de chatbot/Flow → membro, papel derivado:
  `chatbot.view`=viewer; `chatbot.edit`/`chatbot.manage`=editor;
  `chatbot.manage_instances`/`whatsapp.manage`/`whatsapp.connect_instance`=admin.
- Tirar a permissão ou desligar → `active:false` na lista (revoga no Flow).
- Sem e-mail de login ou sem `user_id` no Booking → `access_status:"pending_access"`,
  `active:false` (não cria login no Flow até a pessoa ter acesso no Booking).
- Idempotente por `company_id + employee_id`: a lista enviada é completa;
  quem não está nela (ou está `active:false`) não é membro ativo.
- Nome, logo, fuso `America/Sao_Paulo` e idioma `pt-BR` vêm do Booking.

## Provisionamento (existente, estendido)
`POST /functions/v1/provision-account` (JWT EMBED_SHARED_SECRET) passa a
receber também `workspace`, `owner` (ou `null`), `members`, `rotate_api_key:true`
e `reprovision`. Reprovisionar rotaciona a chave e devolve `zf_live_` nova.
Sem proprietário, `email` vai `null` e o Flow deve criar o workspace sem
membro humano (hoje o provision-account exige e-mail e cria owner — ajustar
no Flow). Nunca usar o e-mail de quem cadastrou como dono.

## Sync de membros (novo, a implementar no Flow)
`POST {flow_api_base}/v1/workspace/members/sync`
Headers: `Authorization: Bearer zf_live_...` (scope sugerido `workspace:members`;
a chave automática do provisionamento deve incluí-lo).
Body:
```json
{
  "company_id": "uuid da empresa no Booking",
  "workspace": { "name": "Empresa", "slug": "empresa", "logo_url": null,
                 "timezone": "America/Sao_Paulo", "locale": "pt-BR" },
  "members": [
    { "employee_id": "uuid", "email": "pessoa@empresa.com", "name": "Pessoa",
      "role": "owner|admin|editor|viewer", "active": true,
      "access_status": "active|pending_access|revoked" }
  ]
}
```
Resposta `200`: `{ "success": true, "members": [{ "employee_id": "...", "status": "synced|pending_access|revoked" }] }`.
Erros com `code` estável (`not_found`, `revoked`, `expired`,
`insufficient_scope`) para o Booking traduzir em PT. Enquanto o endpoint
não existir (404/405), o Booking mostra aviso em PT e guarda o estado
desejado em `flow_member_sync_state` para reenviar depois.
