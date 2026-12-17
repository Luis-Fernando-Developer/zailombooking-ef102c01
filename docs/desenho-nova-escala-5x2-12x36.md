# Desenho — Nova escala: só 5x2 e 12x36, por setor, com limite de folgas por dia da semana

> **Status: desenho para aprovação do Luis. Nada aqui está implementado.**
> Nenhum código, migration ou dado foi alterado para produzir este documento.
> As decisões que são do Luis estão na seção 11, cada uma com recomendação.
> A ordem de construção, em etapas testáveis, está na seção 10.

Pedido original (Luis, 17/12/2026): a escala passa a funcionar só com dois
formatos — **5x2** e **12x36** — com:

1. configuração de escala **por setor** da empresa, baseada na Estrutura
   Organizacional que já existe;
2. **limite de quantos funcionários podem folgar em cada dia da semana**
   (ex.: segunda até 3, terça até 5, quarta até 2);
3. configuração de **domingos de folga** (pela lei, pelo menos um domingo de
   folga no período);
4. **geração automática** da escala dentro do ciclo, podendo **comparar com a
   escala anterior** ou **repetir o mesmo ciclo anterior**.

> **Correção registrada (Luis, 17/12/2026):** a primeira versão deste desenho
> foi escrita como 5x1 por engano de digitação do Luis. O formato certo é
> **5x2**. Isso muda a conversa jurídica (seção 0): o 5x2 já entrega os
> 2 dias de repouso por semana da EC 141/2026, então não existe mais o
> problema de "formato abaixo do mínimo" — o que resta decidir é o teto de
> horas do turno e como os 2 dias de folga se distribuem (seguidos ou
> separados), por setor.

---

## 0. Antes de tudo: o que a lei pede e onde o 5x2 já cumpre

### 0.1 EC 141/2026: repouso semanal de 2 dias — o 5x2 já entrega

A Emenda Constitucional nº 141, de 16/10/2026, alterou o art. 7º, XV, da
Constituição: **repouso semanal remunerado de 2 dias, um deles
preferencialmente aos domingos**, com vigência 2 meses após a publicação —
ou seja, **desde 16/12/2026**. A mesma emenda reduz a jornada semanal máxima
de forma progressiva: **42h/semana** desde 16/12/2026 e **40h/semana** um ano
depois (dez/2027). Regime compensatório com média de 2 dias de repouso
dentro do mês-calendário (garantido pelo menos 1 dia por semana de trabalho)
só pode ser criado por **convenção ou acordo coletivo** (art. 7º, §2º, na
nova redação).
Fonte: texto oficial no Planalto —
<https://www.planalto.gov.br/ccivil_03/constituicao/emendas/emc/emc141.htm>

Consequência direta para este desenho:

- **5x2 dá exatamente 2 folgas a cada 7 dias.** Cumpre o repouso de 2 dias
  sem precisar de folga extra nem de acordo coletivo compensatório. Não há
  mais decisão de "avisar, bloquear ou criar formato que cumpre": o formato
  pedido já cumpre.
- **O que continua precisando de conferência é o teto de horas**, que
  depende do turno, não do formato: 5 dias × 8h = **40h/semana** (cabe no
  teto de 42h de agora e no de 40h de dez/2027); 5 dias × 8h48 = 44h/semana
  (acima dos dois tetos); 5 dias × 8h24 = 42h (cabe agora, não cabe em
  dez/2027). A tela de configuração mostra a conta do turno configurado e
  avisa se passar do teto vigente — parâmetro com data, não número travado
  no código.
- **12x36 dá em média 42h/semana** se o intervalo for indenizado (12h pagas
  a cada 2 dias), ou 38,5h/semana se o intervalo de 1h for concedido e não
  pago (11h trabalhadas). Cabe no teto de 42h de agora; no teto de 40h
  (dez/2027), o 12x36 com intervalo indenizado fica acima — ponto que a lei
  ainda não resolveu para regimes diferenciados. O desenho trata isso como
  aviso parametrizado, igual ao 5x2.

**Decisão D1 (reformulada):** não é mais sobre o formato, é sobre
(a) confirmar que o teto de horas entra como aviso forte na configuração
(recomendado), e (b) como os 2 dias de folga do 5x2 se distribuem por setor —
**seguidos** (ex.: sábado+domingo, domingo+segunda) ou **separados**
(ex.: quarta+domingo) — porque isso muda a cobertura e a regra do domingo
(seção 0.2).

### 0.2 Domingo de folga dentro do 5x2: depende da distribuição, não do formato

Regras do domingo de folga (escala de revezamento):

| Atividade | Domingo de folga pelo menos… | Base |
|---|---|---|
| Comércio em geral | 1 vez a cada **3 semanas** | Lei 10.101/2000, art. 6º, parágrafo único |
| Demais atividades autorizadas | 1 vez a cada **7 semanas** | Portaria MTP 671/2021, art. 58, §2º (regra histórica da Portaria 417/1966) |
| Mulheres | escala quinzenal que favoreça o domingo | CLT, art. 386 |

O ponto que muda em relação a um ciclo que "anda": **o 5x2 tem ciclo de
7 dias, então a folga cai sempre nos mesmos dias da semana** enquanto a fase
não mudar. Quem folga sábado+domingo folga **todo** domingo; quem folga
terça+quarta **nunca** folga no domingo. Logo, no 5x2 a regra do domingo não
se cumpre sozinha pelo formato — ela se cumpre pela **distribuição das fases
e pelo rodízio de fase ao longo do tempo**:

- Se o setor usa folgas **separadas com um dia fixo no domingo**
  (ex.: quarta+domingo para todos, variando o outro dia), todo mundo folga
  todo domingo — cumpre com folga, mas o domingo fica sem cobertura do
  setor, o que em mercado normalmente não serve.
- Se o setor usa folgas **seguidas em fases variadas** (sáb+dom, dom+seg,
  seg+ter, …), só as fases que incluem o domingo cumprem; as demais nunca
  folgam no domingo. Para o comércio (1 domingo a cada 3 semanas), o motor
  precisa **rodiziar a fase** de cada funcionário ao longo das semanas —
  trocar o par de folgas de tempos em tempos, encurtando um trecho de
  trabalho (folga extra de transição, tipo `DO`) — ou inserir folga extra de
  domingo e reancorar. Nos dois casos há custo de cobertura no domingo, que
  é dia forte de mercado, e interação com o limite de folgas de domingo
  (seção 6.1).
- A conta média continua valendo: com regra de 3 semanas, em média pelo
  menos **N/3** funcionários folgam em cada domingo (N = tamanho da equipe).
  Como a folga média de qualquer dia no 5x2 é 2N/7 ≈ 0,286N, menor que
  N/3 ≈ 0,333N, o domingo precisa de **mais folga que a média dos outros
  dias** — o motor enviesa as fases para incluir domingo, e os demais dias
  ficam um pouco abaixo da média. Isso é viável; só precisa estar na conta
  da tela de configuração, não escondido.

**Decisão D2 (reformulada):** a regra de domingo é configurável por setor
(padrão 3 semanas, comércio), e o motor cumpre por rodízio de fase/folga
extra automaticamente (ligável/desligável por setor; desligado, vira aviso +
trava na aprovação). O que o Luis decide é o padrão e se a automação nasce
ligada.

> Observação: convenção coletiva da categoria pode trazer regra própria de
> domingo/feriado e de distribuição dos 2 dias. Por isso distribuição e
> regra de domingo são **configuração do setor**, não número travado no
> código — mesmo princípio já usado no INSS e nas férias.

## 1. Como a escala funciona hoje (o que foi estudado)

### 1.1 Tabelas e geração atuais

| Peça | Onde | Como é hoje |
| --- | --- | --- |
| Modelos livres | `schedule_templates` (migration `2017_escalas.sql`) | `pattern_days` JSONB + `cycle_length_days`: qualquer ciclo, dia a dia trabalho/folga com horários. Criados na tela "Modelos" (`ScheduleTemplatesManager.tsx`). |
| Ciclo do mês | `schedule_cycles_config` | Dia de início/fim do ciclo por empresa (só sugestão de período). |
| Escala | `schedules` | Uma escala = um período, empresa inteira. Status: `draft → pending_approval → approved / partially_approved / rejected / revision_requested`, com fluxo de solicitação/aprovação (`schedule-submit`, `schedule-approve`, `schedule-reject`, `schedule-request-revision`, `schedule_audit_log`). |
| Dia do funcionário | `schedule_entries` | 1 linha por funcionário × data. `entry_type`: `T` trabalho, `F` folga, `A` ausência, `FE` férias, `DO` folga extra, `D` desligado. Horários `start_time/end_time/break_start/break_end` (tipo `TIME`, sem data). `UNIQUE(schedule_id, employee_id, entry_date)`. |
| Geração | Edge Function `schedule-generate` | Aplica **o mesmo padrão, na mesma fase, para todos os funcionários selecionados**: o ciclo começa no `period_start` para todo mundo. Sem modelo, usa `business_hours`. Marca `A` para `employee_absences` no período e `D` a partir do desligamento. **Regenerar apaga todas as entries da escala** (modo não-append). |
| Tela | `src/pages/business/Schedule.tsx`, aba "Escalas" | `ScheduleCycleConfig` + `ScheduleTemplatesManager` + `SchedulesList` + matriz `ScheduleMatrixEditor` (editar célula a célula, seleção em massa, gerar, adicionar/remover funcionário, enviar para aprovação). |
| API front | `src/lib/api/schedules.ts` | CRUD de templates/escalas/entries + chamadas às Edge Functions. |
| Jornada semanal fixa (legado) | `employee_schedules` | Aba "Fixos" (`EmployeeScheduleConfig.tsx`): horário por dia da semana. **Ninguém consome isso** além da própria tela e do `request-apply` — ponto e reservas leem `schedule_entries`. É uma segunda fonte de horário que confunde. |

Problema central do modelo atual para o pedido do Luis: como todos recebem o
padrão na mesma fase, **todo mundo folga no mesmo dia** (ou ninguém folga).
Não existe defasagem (fase) por funcionário, não existe limite de folgas por
dia da semana, não existe regra de domingo, e o modelo é livre (qualquer
ciclo), não só 5x2/12x36.

### 1.2 Estrutura Organizacional (setor/categoria/cargo/função)

- `company_sectors` = **setor**; `company_groups` = **categoria** (pertence a
  um setor); `company_group_positions` = **cargo** (pertence a uma categoria);
  `company_group_position_functions` = **função** (4º nível, migration 2269).
- O funcionário se liga por `employees.org_group_id` (categoria),
  `org_position_id` (cargo) e `org_function_id` (função). **Não há setor
  direto no funcionário**: o setor dele é `company_groups.sector_id` da
  categoria dele. Vínculo é **único** (um grupo por funcionário), com
  histórico em `employee_org_history`. Excluir/mover setor/grupo/cargo tem
  trava (2273–2275).
- Precedente de configuração por setor já existe: `company_overtime_rules`
  (hora extra por setor, `UNIQUE(company_id, sector_id)`). A nova
  configuração de escala segue o mesmo formato.
- Funcionário **sem categoria** (`org_group_id IS NULL`) não tem setor —
  hoje ele simplesmente aparece na lista de escaláveis
  (`list_company_employees_for_schedules`, 2261) sem agrupamento. No desenho
  novo ele vira pendência visível (seção 8.4).
- `list_company_employees_for_schedules` **não filtra `employee_type`**:
  autônomo pode entrar na escala hoje. Ponto só aceita `fixo`
  (`hr_time_clock_register_punch` recusa autônomo). No desenho novo, escala
  de jornada é só para `fixo` (**decisão D11**).

### 1.3 Quem consome a escala (não pode quebrar)

1. **Ponto** (`2270_hr_time_clock.sql`): `hr_time_clock_expected(employee,
   date)` busca a entry do dia, preferindo escala aprovada; `T` = jornada
   esperada com horários, qualquer outro tipo = folga. O resumo diário
   (`hr_time_clock_daily_summaries`) calcula minutos esperados como
   `end_time - start_time - intervalo`, atraso/saída antecipada comparando
   com `work_date + start_time/end_time` **no mesmo dia**, hora extra =
   trabalhado − esperado, falta = dia `T` passado sem batida. A batida grava
   `work_date` = **data do calendário no momento da batida**
   (America/Sao_Paulo), e a sequência entrada→intervalo→retorno→saída é por
   `work_date`. A própria migration registra a limitação: *"turno que vira a
   meia-noite fica para ajuste do gestor"*.
2. **Folha** (`HrPayrollRuns.tsx` + `src/lib/payroll.ts`): não lê a escala
   direto; lê o **resumo do ponto** do período de apuração (hora extra em
   dinheiro/banco, faltas com desconto de dia + DSR, atrasos). O valor da
   hora usa `company_payroll_settings.monthly_hours` (padrão 220 — ver
   seção 8.3). `payroll.ts` também usa as folgas `F/DO` da escala como
   "descanso semanal" para a trava de início de férias (CLT art. 134, §3º).
3. **Reservas do cliente** (`get_available_slots` / `is_slot_available`,
   desde a 2032): só oferece horário se existir **escala aprovada cobrindo a
   data** e entry `T` com horários naquele dia. Sem escala aprovada no
   período, **o cliente não consegue agendar com ninguém**. Horário com
   `end_time <= start_time` (plantão noturno) gera zero slots — hoje isso é
   acidental, precisa virar regra explícita.
4. **Férias/ausências**: `employee_absences` (inclui `vacation`) e
   `employee_vacations` são fontes próprias; a geração atual só marca `A`
   (não distingue `FE`). Feriados: `company_holidays` (municipais) +
   nacionais calculados em `payroll.ts`.

Ambiguidade atual a corrigir na migração: se duas escalas aprovadas cobrem o
mesmo funcionário/data, o ponto escolhe pela escala **mais recente**
(`s.created_at DESC`) e as reservas pela entry **editada por último**
(`se.updated_at DESC`) — podem discordar. O desenho novo elimina a
sobreposição por construção (seção 3.3).

---

## 2. Princípios do desenho

1. **`schedule_entries` continua sendo a fonte materializada** (1 linha por
   funcionário × data). Ponto, folha, reservas e férias continuam lendo o
   que já leem. O que muda é **como as entries nascem** (motor novo) e
   colunas novas opcionais para representar plantão que vira o dia.
2. **Configuração por setor, exceção por funcionário.** O setor define
   modelo, turno, limites e regra de domingo. Funcionário pode ter exceção
   registrada (modelo/turno diferente do setor) — mas exceção é exceção,
   visível na tela, não o caminho normal.
3. **Fase (defasagem) é o coração do motor.** 5x2 = ciclo de 7 dias com fase
   0–6 por funcionário (a fase diz quais dias da semana são as 2 folgas);
   12x36 = ciclo de 2 dias com paridade A/B. A fase é ancorada numa data de
   referência e **atravessa os períodos** — o ciclo não recomeça a cada mês,
   senão a folga "pula" na virada e alguém trabalha dias seguidos demais ou
   perde o domingo devido sem perceber. No 5x2, trocar de fase é justamente
   a ferramenta do rodízio de domingo (seção 0.2): troca programada, com
   folga de transição, nunca alongando o trecho de trabalho além de 5 dias.
4. **Regra de lei é trava; limite do Luis é política da empresa.** Descanso
   semanal, domingo no prazo, interjornada de 11h e máximo de dias seguidos
   são restrições duras do motor (não gera violando sem avisar e registrar).
   Limite de folgas por dia da semana é restrição da empresa: o motor tenta
   cumprir sempre; quando a conta não fecha, ele **mostra onde estourou, de
   quanto, e sugere o ajuste mínimo** — nunca estoura em silêncio
   (seção 6).
5. **Gerar é prévia antes de gravar.** O motor roda em modo simulação,
   devolve a escala + relatório (limites, domingos, violações, sugestões);
   só grava quando o gestor confirma, e só em escala `draft`. Edição manual
   posterior é marcada e **preservada** numa regeneração (hoje regenerar
   apaga tudo).
6. **Uma escala por setor por período.** Regenerar/aprovar um setor não toca
   nos outros. (Hoje é uma escala para a empresa inteira e regenerar apaga
   as entries de todos.)
7. **Motor puro e testável.** A lógica de geração/validação vive num módulo
   TypeScript sem banco (`src/lib/scheduleEngine.ts`, compartilhado com a
   Edge Function), determinístico (mesma entrada → mesma saída), com testes
   de unidade cobrindo as contas das seções 5 e 6. A Edge Function só
   busca dados, chama o motor e grava.
8. **Nada de legado escondido.** Templates livres param de ser criados;
   escalas antigas continuam legíveis; `employee_schedules` deixa de ser
   fonte de horário (seção 8).

---

## 3. Modelo de dados

### 3.1 Tabelas novas

**`schedule_sector_configs`** — configuração da escala do setor
(mesmo formato de `company_overtime_rules`):

| Coluna | Tipo | Observação |
| --- | --- | --- |
| `id` | uuid PK |  |
| `company_id` | uuid → companies |  |
| `sector_id` | uuid → company_sectors | `UNIQUE(company_id, sector_id)` |
| `model` | text `5x2` \| `12x36` | os dois únicos formatos |
| `rest_distribution` | text `consecutive` \| `separated` | só 5x2: os 2 dias de folga seguidos ou separados (decisão D1) |
| `phase_rotation_weeks` | int null | só 5x2: de quantas em quantas semanas a fase rodizia para cumprir a regra do domingo; `NULL` = motor decide pelo prazo do domingo do setor |
| `shift_start` / `shift_end` | time | turno padrão do setor. 12x36 noturno: `19:00`–`07:00` (fim menor que início = vira o dia, seção 4.3) |
| `break_start` / `break_end` | time null | intervalo do turno (pode cair após a meia-noite no noturno) |
| `break_mode` | text `concedido` \| `indenizado` | só faz sentido no 12x36 (CLT art. 59-A: intervalo observado ou indenizado). Indenizado = sem batida de intervalo, 12h pagas |
| `sunday_max_interval_weeks` | int, padrão 3 | domingo de folga pelo menos 1 vez a cada N semanas (3 = comércio, 7 = regra geral). Mínimo travado na tela conforme o padrão escolhido |
| `sunday_extra_off_auto` | boolean, padrão true | rodiziar a fase / inserir folga extra de domingo automaticamente para cumprir a regra do domingo (seção 0.2) |
| `weekly_rest_days_target` | numeric, padrão 2 | parâmetro EC 141 (seção 0.1) — o 5x2 e o 12x36 já cumprem; usado para **avisar** se uma exceção/manual ficar abaixo |
| `weekly_hours_cap` | numeric, padrão 42 | idem (42 agora, 40 a partir de dez/2027) |
| `active` | boolean | setor com escala ativa entra na geração; desligado, fica fora sem apagar histórico |
| `created_at/updated_at` | timestamptz |  |

**`schedule_sector_day_limits`** — limite de folgas por dia da semana:

| Coluna | Tipo | Observação |
| --- | --- | --- |
| `id` | uuid PK |  |
| `config_id` | uuid → schedule_sector_configs |  |
| `day_of_week` | smallint 0–6 | 0 = domingo (mesma convenção de `business_hours`) |
| `max_off` | int null | máximo de funcionários de folga naquele dia da semana. `NULL` = sem limite |
| `min_on_duty` | int null | opcional: mínimo trabalhando (cobertura). Se os dois forem preenchidos, a tela valida se são compatíveis com o tamanho da equipe |

`UNIQUE(config_id, day_of_week)`. Sete linhas por setor configurado.

**`schedule_employee_assignments`** — vínculo do funcionário com o modelo,
com vigência (é o que guarda a fase entre períodos):

| Coluna | Tipo | Observação |
| --- | --- | --- |
| `id` | uuid PK |  |
| `company_id`, `employee_id` | uuid |  |
| `sector_id` | uuid → company_sectors | setor **no momento da atribuição** (snapshot; se o funcionário mudar de categoria, a atribuição nova registra o setor novo e a antiga é encerrada) |
| `model` | text `5x2` \| `12x36` | normalmente igual ao do setor; diferente = exceção |
| `rest_distribution` | text null | `NULL` = usa a distribuição do setor; preenchido = exceção registrada |
| `shift_start/shift_end/break_start/break_end/break_mode` | time/text null | `NULL` = usa o turno do setor; preenchido = exceção de turno |
| `anchor_date` | date | data de referência do ciclo: no 5x2, o **primeiro dia de folga** do par conhecido (com a distribuição, isso define os 2 dias da semana de folga); no 12x36, um dia de **plantão** conhecido. A fase de qualquer data sai de `(data - anchor_date) mod ciclo` |
| `valid_from` / `valid_to` | date | vigência; mudança de setor/modelo/turno encerra a linha e abre outra |
| `source` | text `manual` \| `generated` \| `repeat` \| `migration` | de onde veio |
| `notes` | text null | motivo da exceção, quando houver |

Índice `(employee_id, valid_from)`. Regra: no máximo uma atribuição vigente
por funcionário por data (validado na função que grava, com trava no banco
via exclusion constraint se o SQL Editor aceitar — senão, validação na RPC

+ índice; **não usar `NULLS NOT DISTINCT`**, o SQL Editor do Supabase
rejeita, como já registrado nas migrations de RH).

### 3.2 Colunas novas em tabelas existentes

**`schedules`** (todas opcionais; escala antiga fica com `NULL` = legada):

- `sector_id` uuid null → company_sectors — escala nova é de um setor.
- `model` text null (`5x2`/`12x36`) — snapshot do modelo gerado.
- `generation_mode` text null (`auto` \| `repeat_previous` \| `manual` \| `legacy`).
- `source_schedule_id` uuid null → schedules — de qual escala anterior veio
  (repetir/comparar).
- `config_snapshot` jsonb null — foto da configuração do setor + limites no
  momento da geração (se o Luis mudar o limite depois, a escala aprovada
  continua explicável).
- `generation_report` jsonb null — relatório da geração (seção 5.5).

Trava nova: índice único parcial
`(tenant_id, sector_id, period_start, period_end) WHERE sector_id IS NOT NULL`
— não existem duas escalas do mesmo setor para o mesmo período. Sobreposição
parcial de períodos do mesmo setor é recusada na criação (validação na RPC),
eliminando a ambiguidade ponto × reservas da seção 1.3.

**`schedule_entries`** (todas opcionais/com padrão; entry antiga continua válida):

- `sector_id` uuid null — snapshot do setor na geração (funcionário pode
  mudar de setor depois; a entry histórica não muda).
- `model` text null — `5x2`/`12x36` daquela entry.
- `end_day_offset` smallint, padrão 0 — 1 quando o plantão termina no dia
  seguinte (12x36 noturno). É a peça que falta para o ponto calcular certo
  (seção 4.3).
- `rest_kind` text null (`dsr` \| `extra_sunday` \| `compensatory` \| `holiday`)
  — por que aquele dia é folga: descanso do ciclo, folga extra de domingo,
  compensatória, feriado. Alimenta relatório e a trava de férias.
- `origin` text, padrão `legacy` (`generated` \| `manual` \| `repeat` \|
  `absence` \| `vacation` \| `termination`) — de onde a entry veio.
- `locked` boolean, padrão false — edição manual trava a célula: regenerar
  preserva células travadas e avisa se elas quebrarem alguma regra.

**`schedule_templates` / `schedule_cycles_config`**: sem coluna nova.
Templates viram somente leitura para escalas antigas (tela esconde criar/
editar); `schedule_cycles_config` continua só como sugestão de período na
tela de geração.

### 3.3 O que **não** muda

- `entry_type` continua `T/F/A/FE/DO/D`. Folga extra de domingo = `DO` com
  `rest_kind='extra_sunday'`. Nenhum tipo novo no enum.
- Fluxo de aprovação (`pending_approval → approved`, solicitações,
  `schedule_audit_log`, notificações) é reaproveitado como está — só passa a
  operar por escala de setor.
- Permissões: escrita continua `hr.manage_attendance`; leitura da aba
  continua `schedules.view_shifts`. Escopo de supervisor por grupo
  (`schedules.manage_group`, hoje via permissões do colaborador desde a
  2273) é respeitado na geração: quem só gerencia um grupo não gera escala
  de setor inteiro sem ter todos os grupos dele — a tela mostra o que falta
  (detalhe na etapa 3, seção 10).
- RLS das tabelas novas segue o padrão vigente: leitura para quem pertence à
  empresa, escrita com `hr.manage_attendance` (padrão da 2185).

---

## 4. Como 5x2 e 12x36 se representam

### 4.1 5x2

- **Ciclo de 7 dias**: 5 de trabalho (`T`), 2 de folga (`F`, `rest_kind='dsr'`).
  Como o ciclo tem o tamanho da semana, **as folgas caem sempre nos mesmos
  dias da semana** enquanto a fase não mudar.
- **Distribuição dos 2 dias** (configuração do setor, decisão D1):
  - **Seguidos**: um par de dias consecutivos — sáb+dom, dom+seg, seg+ter,
    ter+qua, qua+qui, qui+sex ou sex+sáb (7 fases). É o formato clássico de
    fim de semana prolongado.
  - **Separados**: dois dias da semana não consecutivos (ex.: quarta+domingo,
    terça+sexta), sempre com no máximo 5 dias seguidos de trabalho entre
    eles. Útil para cobrir fim de semana mantendo um dia de descanso no meio
    da semana — e, se um dos dias for o domingo para todos, resolve o
    domingo de uma vez, ao custo da cobertura dominical do setor.
- **Fase** do funcionário = quais dias da semana são as folgas, derivada da
  `anchor_date` (primeiro dia de folga do par) + distribuição. Funcionários
  do mesmo setor são distribuídos nas fases para espalhar as folgas (é isso
  que torna o limite por dia da semana alcançável — seção 6.1), com viés
  para fases que incluem o domingo quando a regra do setor é a do comércio.
- **Jornada**: turno do setor (ou exceção do funcionário), ex. 07:00–15:00
  com intervalo 11:00–12:00 (7h trabalhadas × 5 = 35h) ou 08:00–17:00 com 1h
  de intervalo (8h × 5 = 40h). A tela mostra a conta semanal resultante
  (horas/dia × 5) e avisa se passar do `weekly_hours_cap` vigente
  (42h agora, 40h em dez/2027 — seção 0.1).
- **Continuidade entre períodos**: a âncora não muda na virada do mês. Ao
  gerar o período seguinte, o motor parte da âncora vigente; trocar a fase
  de alguém só é possível encurtando o trecho de trabalho (folga de
  transição, custo de cobertura) — nunca alongando além de 5 dias seguidos.
- **Domingo**: quem está numa fase sem domingo nunca folga no domingo
  (seção 0.2). Se a regra do setor for 3 semanas e a automação estiver
  ligada, o motor **rodizia a fase** dentro do prazo: agenda a troca do par
  de folgas (ou insere `DO` num domingo e reancora a partir dele), de modo
  que cada funcionário tenha pelo menos 1 domingo de folga a cada 3 semanas.
  O relatório da geração lista cada troca de fase/folga extra inserida, por
  funcionário e data, para o gestor ver o custo antes de confirmar. Na
  distribuição separada com domingo fixo, não há rodízio a fazer.

### 4.2 12x36

- **Ciclo de 2 dias**: plantão de 12h (`T`) num dia, folga (`F`) no dia
  seguinte — 36h de descanso entre o fim de um plantão e o início do
  próximo. **Paridade** A/B derivada da `anchor_date` (um dia de plantão
  conhecido): trabalha toda data `d` com `(d - anchor_date) mod 2 = 0`.
  Equipes A e B se alternam; o setor precisa de gente nas duas paridades
  para cobrir todos os dias.
- **Jornada**: turno de 12h do setor, diurno (ex. 07:00–19:00) ou noturno
  (ex. 19:00–07:00). **Intervalo**: `concedido` (ex. 1h, com batida de
  intervalo no ponto, 11h trabalhadas) ou `indenizado` (sem intervalo, 12h
  pagas — CLT art. 59-A permite observar ou indenizar; a remuneração mensal
  já abrange DSR e feriados, que se consideram compensados).
- **Folga no limite do dia da semana**: o dia seguinte ao plantão é entry
  `F` e **conta no limite daquele dia da semana** (seção 11, D4). Como
  metade da equipe folga a cada dia, limite de folga em setor 12x36 precisa
  ser da ordem de metade da equipe — a tela de configuração mostra isso na
  hora (seção 6.3).
- **Domingo no 12x36**: plantão começa em domingos alternados, então
  "domingo sem começar plantão" acontece a cada 2 semanas e cumpre qualquer
  regra de domingo. No noturno, porém, quem não começa plantão no domingo
  **terminou** o plantão do sábado na manhã do domingo — não existe domingo
  100% livre para o 12x36 noturno. O desenho conta domingo de folga no
  12x36 como "não começa plantão no domingo" e mostra a ressalva no
  relatório (**decisão D3**).
- **Feriado no 12x36**: plantão em feriado é dia normal de escala (`T`),
  compensado na remuneração mensal (art. 59-A, parágrafo único) — o motor
  não insere folga nem marca nada especial, só sinaliza no relatório.
  Convenção coletiva pode pagar diferente; isso é folha, não escala
  (**decisão D5**).

### 4.3 Virada de dia (12x36 noturno) — o que precisa mudar no ponto

Representação na entry: `entry_date` = **data de início do plantão**;
`start_time=19:00`, `end_time=07:00`, `end_day_offset=1`. Intervalo após a
meia-noite: `break_start=01:00`, `break_end=02:00` — horário de intervalo
menor que o início do plantão pertence ao dia seguinte (regra única,
documentada no motor e no ponto).

Hoje o ponto quebraria com isso em três lugares, e a correção faz parte do
desenho (etapa 5, **antes** de liberar 12x36 noturno):

1. **Minutos esperados** (`hr_time_clock_refresh_summary_day`): hoje
   `end - start` com `07:00 - 19:00` dá negativo → esperado 0 → toda hora
   viraria hora extra. Correção: somar `end_day_offset × 24h` (e o mesmo
   para o intervalo que cruza a meia-noite).
2. **`work_date` da batida** (`hr_time_clock_register_punch`): hoje é a data
   do calendário. Quem entra 19:00 de sábado e sai 07:00 de domingo teria a
   saída gravada com `work_date` de domingo, onde a próxima ação esperada é
   "entrada" — sequência quebra e o sábado fica incompleto. Correção:
   resolver o `work_date` pelo **plantão aberto**: se existe entry `T` de
   ontem com `end_day_offset=1`, batida de entrada e sem saída, a batida
   pertence a ontem. Sem plantão aberto, vale a data do calendário (regra
   atual, intacta para o 5x2 diurno).
3. **Atraso/saída antecipada**: comparar com
   `work_date + end_day_offset + end_time`, não com o mesmo dia.

Efeitos colaterais conferidos:

- O dia seguinte ao plantão noturno é `F` e o resumo dele fica `day_off`
  (as batidas da madrugada pertencem ao `work_date` do plantão) — correto.
- **Reservas do cliente**: entry com `end_day_offset=1` não gera slots
  (regra explícita em `get_available_slots`/`is_slot_available`). Plantão
  noturno não é horário de atendimento; se um setor 12x36 diurno atende
  cliente, os slots saem normalmente dos horários do plantão (**decisão D6**
  se isso deve ser ligável/desligável por setor).
- **Folha**: consome o resumo, que passa a vir certo; nenhuma mudança de
  formato. Adicional noturno **não existe hoje** na folha — se o Luis quiser
  pagar adicional noturno do 12x36, é frente separada da folha, não da
  escala (registrado como risco, seção 12).

### 4.4 Ausências, férias, admissão e desligamento dentro do ciclo

- O ciclo (âncora) **continua correndo por baixo** de ausência/férias: a
  entry do dia vira `A`/`FE` (origem `absence`/`vacation`), mas a fase não
  muda — quando a pessoa volta, volta na fase dela. Gerar de novo depois de
  uma ausência registrada reaplica a marcação.
- Admissão no meio do período: entries só a partir da admissão; a fase é
  escolhida pelo motor já considerando os limites (funcionário novo é a
  variável mais livre).
- Desligamento: comportamento atual mantido (`D` a partir da data efetiva).
- Mudança de setor no meio do período: a atribuição antiga encerra, a nova
  abre; as entries já geradas mantêm o `sector_id` snapshot. Regenerar o
  período dos dois setores afetados é ação do gestor, com aviso na tela —
  o sistema não reescreve escala aprovada sozinho.
- Ausência/férias **contam ou não** no limite de folgas do dia? Recomendação:
  **não contam como folga programada** (limite é sobre folga de escala), mas
  o cabeçalho da matriz mostra também o total de ausentes do dia, para o
  gestor enxergar a cobertura real (**decisão D8**).

---

## 5. Algoritmo de geração

Roda **por setor e período**, no motor puro (TypeScript), chamado pela Edge
Function `schedule-generate` (reescrita; mesmo nome/rota, corpo novo).
Determinístico: mesma entrada, mesma saída — importante para comparar e
para o gestor confiar que "gerar de novo" não embaralha tudo.

### 5.1 Entradas

- Configuração do setor + limites por dia da semana (snapshot).
- Funcionários `fixo` ativos do setor no período (via categoria →
  `sector_id`), com atribuição vigente (modelo/turno/âncora) ou sem
  atribuição (novos).
- **Cauda do período anterior**: últimas entries aprovadas de cada
  funcionário (pelo menos 42 dias para trás, para a regra de domingo e para
  a continuidade de fase) — é daí que sai "há quantos dias ele não folga num
  domingo" e "quando foi a última folga".
- Ausências/férias aprovadas no período, admissões e desligamentos.
- Células travadas (`locked`) da escala em rascunho, se for regeneração.
- Modo: `auto` (otimizar), `repeat_previous` (seção 7) ou simulação
  (não grava).

### 5.2 Restrições duras (o motor não viola)

1. Padrão do modelo: 5x2 nunca passa de 5 dias seguidos de trabalho nem
   fica com menos de 2 folgas em qualquer janela de 7 dias (exceto
   ausência/férias/desligamento por cima);
   12x36 nunca trabalha dois dias seguidos nem folga dois dias seguidos
   (exceto ausência/férias/desligamento por cima).
2. Domingo de folga dentro do prazo do setor
   (`sunday_max_interval_weeks`), contando a cauda do período anterior e
   olhando para frente: ninguém pode terminar o período já devendo um
   domingo que vence nos primeiros dias do período seguinte sem que isso
   apareça no relatório.
3. Interjornada mínima de 11h entre o fim de um turno e o início do próximo
   (relevante em troca de turno/exceção e na reancoragem por folga extra).
4. Ausência/férias/desligamento/admissão respeitados (seção 4.4).
5. Célula travada pelo gestor não é alterada.

Se uma restrição dura não puder ser cumprida (ex.: domingo devido mas
`sunday_extra_off_auto` desligado e a fase natural não alcança), o motor
**não gera em silêncio**: devolve a escala com a violação listada no
relatório, nomeando funcionário e data, e a aprovação fica bloqueada até
resolver ou registrar justificativa (seção 6.4).

### 5.3 Objetivo (o que o motor otimiza, nesta ordem)

1. **Não estourar o limite de folgas** de nenhum dia da semana (penalidade
   pesada por folga acima do limite, por data).
2. **Manter a fase de quem já tem fase** (continuidade: trocar a fase de
   alguém exige folga extra e mexe com a vida da pessoa — só troca se
   precisar para cumprir limite/domingo).
3. **Equilibrar domingos de folga** entre os funcionários do setor no
   período (ninguém com 3 domingos enquanto outro tem 0, se der para
   evitar).
4. **Equilibrar total de folgas** no período.
5. Minimizar folgas extras inseridas (custo de cobertura).

### 5.4 Método

O espaço de decisão é pequeno e estruturado — não precisa de solver genérico:

- Cada funcionário tem poucas **fases candidatas**: no 5x2 seguido, manter a
  âncora atual ou reancorar com uma folga de transição (7 possibilidades de
  fase); no 5x2 separado, os pares de dias da semana permitidos pela
  distribuição do setor; no 12x36, paridade A ou B (2 possibilidades, e
  trocar de paridade exige uma folga extra ou um plantão a mais — o motor
  só propõe com folga extra, nunca plantão dobrado). O rodízio de domingo do
  5x2 entra como troca de fase programada dentro do horizonte de geração,
  com o custo da folga de transição contado no objetivo.
- Funcionário novo (sem âncora) tem todas as fases livres.
- Busca: atribuição inicial gulosa (quem tem fase mantém; novos entram na
  fase mais vazia respeitando limites) + **busca local** (trocar a fase de
  um funcionário, ou de um par, se melhorar o objetivo), com semente fixa.
  Setor de mercado tem dezenas de pessoas; isso roda em milissegundos e é
  reproduzível.
- Depois das fases, o motor materializa as entries do período, aplica
  ausências/férias/desligamento, agenda o rodízio de fase / insere folgas extras de domingo se
  configurado (reancorando) e valida tudo de novo sobre as entries finais
  (a validação é uma função separada, reaproveitada na edição manual e na
  aprovação).

### 5.5 Saída: escala + relatório de geração

`generation_report` (jsonb na escala, exibido na tela antes de confirmar):

- Por dia da semana: limite configurado × folgas geradas (média e pior data).
- Domingos: quantos cada funcionário folga no período; quem está perto de
  vencer o prazo; trocas de fase e folgas extras de domingo inseridas (quem, quando).
- Violações de restrição dura e estouros de limite, com funcionário/data.
- Mudanças de fase em relação ao período anterior (quem mudou e por quê).
- Cobertura: mínimo/máximo de gente trabalhando por dia.

---

## 6. Quando a conta não fecha

### 6.1 A conta básica que a tela mostra antes de gerar

No 5x2, cada funcionário folga **2 de cada 7 dias**. Consequências que a
tela de configuração calcula na hora, com o tamanho atual da equipe `N`:

- Folgas médias por dia ≈ `2N/7`. Se **qualquer** dia da semana tiver limite
  menor que isso, o limite é inviável no regime permanente — não é questão
  de capricho do motor.
    - Exemplo do pedido: segunda até 3, terça até 5, quarta até 2. Com
    `N = 14`, a média é 4 folgas/dia: **segunda e quarta estouram todo mês**
    (precisariam de limite ≥ 4) e terça fecha com folga. Com `N = 7`, média
    2/dia: quarta fecha no talo, segunda e terça sobram. Com `N = 18`,
    média ≈ 5,14/dia: os três limites do exemplo ficam abaixo da média.
- Soma dos limites da semana precisa ser ≥ `2N` (folgas semanais da equipe:
  2 por funcionário), senão falta lugar para as folgas caberem. Com
  `N = 14`, a soma dos 7 limites precisa ser pelo menos 28.
- Domingo: com regra de 3 semanas, em média pelo menos `N/3` funcionários
  precisam folgar em cada domingo (cada um folga 1 domingo a cada 3). Como
  `N/3 > 2N/7`, o domingo concentra mais folga que a média — o motor enviesa
  as fases para o domingo e os outros dias ficam um pouco abaixo da média
  (o que ajuda limites apertados de segunda a sábado, mas não salva limite
  muito abaixo da média). Se o limite de domingo for menor que `N/3`,
  domingo e limite são incompatíveis. Com `N = 18`: pelo menos 6 de folga
  por domingo. É o número que mais surpreende em mercado — por isso ele
  aparece na tela de configuração, não só no erro da geração.
- Distribuição separada com domingo fixo para todos: domingo = `N` folgas
  (setor fechado no domingo). A tela mostra isso explicitamente antes de
  salvar, para ninguém configurar sem perceber.

No 12x36: folga média por dia ≈ `N/2`. Limite menor que `ceil(N/2)` em
qualquer dia da semana é inviável (com equipes A/B equilibradas, folga
`floor(N/2)` num dia e `ceil(N/2)` no outro, alternando).

A tela de configuração mostra, por dia da semana: limite digitado, média
necessária com a equipe atual, e semáforo (verde fecha / amarelo fecha no
talo / vermelho não fecha, com o mínimo sugerido). Salvar configuração
inviável é permitido (a equipe pode mudar), mas fica o aviso registrado.

### 6.2 Cenários de inviabilidade e o que o sistema faz

| Cenário | Como o sistema avisa | O que sugere (botões na tela) |
| --- | --- | --- |
| **Funcionários demais para os limites** (ex.: quarta até 2 com 14 pessoas no 5x2, média 4/dia) | Prévia da geração lista as datas de quarta com ~4 folgas (limite 2), quantas vezes estoura no período | 1) Aumentar o limite de quarta para 4 (mínimo viável calculado); 2) gerar mesmo assim e registrar justificativa na aprovação; 3) mover parte da equipe para outro setor/modelo |
| **Limite de domingo incompatível com a regra de domingo** | Aviso já na configuração: "com 18 pessoas e domingo a cada 3 semanas, pelo menos 6 folgam por domingo; seu limite é 4" | Aumentar limite de domingo; ou afrouxar a regra do setor para 7 semanas se a atividade permitir (com aviso de que comércio é 3); ou desligar o rodízio automático e assumir o aviso (não recomendado) |
| **Gente de menos para cobrir** (`min_on_duty` configurado e equipe pequena, ou paridade 12x36 vazia) | Prévia mostra dias abaixo do mínimo e paridade sem ninguém | Contratar/mover funcionário; reduzir `min_on_duty`; no 12x36, equilibrar A/B (motor já tenta) |
| **Fase travada por edição manual** quebra limite/domingo | Célula travada é preservada; relatório aponta a violação causada por ela | Destravar a célula e regenerar; ou manter com justificativa |
| **Ausências concentradas** (férias de vários na mesma semana) | Cobertura real (folga + ausência) abaixo do mínimo, destacada na matriz | Remanejar férias; aceitar cobertura menor naquela semana (justificativa) |

### 6.3 Regra de ouro da inviabilidade

- **Limite de folga (política da empresa)**: pode ser estourado com
  justificativa registrada na aprovação. O estouro fica visível na matriz
  (cabeçalho do dia vermelho: "4 folgas / limite 3") e no relatório.
- **Regra de lei** (domingo no prazo, máximo de dias seguidos, interjornada):
  aprovação bloqueada por padrão; liberar exige justificativa explícita de
  quem aprova, registrada em `schedule_audit_log`. O sistema não finge que
  está certo.
- Em nenhum caso o motor "resolve" inviabilidade trabalhando alguém 6 dias
  seguidos no 5x2, dobrando plantão no 12x36 ou apagando folga devida.

---

## 7. Repetir e comparar com o ciclo anterior

**Repetir o ciclo anterior** (`generation_mode='repeat_previous'`):

- Não é copiar as datas do mês passado (os dias da semana mudam). É
  **manter a âncora/fase e o turno de cada funcionário** e materializar o
  padrão no novo período — a escala continua de onde parou, que é o que
  "repetir o ciclo" significa na prática para quem trabalha nela.
- Funcionário novo no setor: motor atribui a fase mais vazia respeitando
  limites (e lista quem entrou). Quem saiu: some da escala (e é listado).
  Ausências/férias do novo período são reaplicadas por cima.
- Trocas de fase de rodízio, folgas extras de domingo e edições manuais do
  período anterior **não** são
  copiadas por padrão (eram do outro período); opção na tela para copiar
  edições manuais recorrentes fica para depois, se o Luis pedir
  (**decisão D9**).
- Mesmo repetindo, o relatório de validação roda: se a equipe cresceu e o
  limite passou a estourar, a prévia avisa antes de gravar.

**Comparar** (na prévia da geração e numa visão da escala salva):

- Por funcionário: folgas no período anterior × novo, domingos de folga
  anterior × novo, mudou de fase? (sim/não).
- Por dia da semana: folgas médias e pior data, anterior × novo, contra o
  limite.
- Lista curta de mudanças: quem entrou, quem saiu, quem mudou de fase, quais trocas de fase/folgas extras de domingo foram inseridas.
- `source_schedule_id` guarda contra qual escala a comparação foi feita.

---

## 8. Migração do que existe, sem quebrar ponto e folha

### 8.1 `schedule_entries` continua sendo a fonte materializada — sim

Ponto (`hr_time_clock_expected`), reservas (`get_available_slots` /
`is_slot_available`), trava de férias (`payroll.ts`) e folha (via resumo do
ponto) continuam lendo entries `T/F/A/FE/DO/D` com horários. Colunas novas
são aditivas e opcionais; entry antiga sem `end_day_offset` vale 0, sem
`model` é legada. **Nenhum consumidor precisa mudar para o 5x2 novo
funcionar** — a única mudança obrigatória em consumidor é a do ponto para
plantão que vira o dia (seção 4.3), que só passa a importar quando existir
12x36 noturno, e é retrocompatível (offset 0 = comportamento atual).

### 8.2 Escalas e templates antigos

- Escalas existentes (sem `sector_id`) continuam visíveis e aprovadas
  valendo para ponto/reservas até o período acabar. Não são convertidas nem
  apagadas.
- A partir da virada, escala nova nasce por setor. Para não ter duas fontes
  no mesmo período, a criação de escala de setor recusa período que se
  sobreponha a escala legada **aprovada** que contenha funcionários do setor
  (aviso nomeando a escala legada; o gestor revoga/espera o período virar).
- Templates livres: tela vira somente leitura ("modelos antigos"), criar/
  editar some. O motor novo não lê `pattern_days`. Depois que a última
  escala legada expirar, templates podem ser arquivados (fora deste desenho
  apagar tabela).
- `employee_schedules` (aba "Fixos"): deixa de ser editável como fonte de
  horário; os horários de lá podem ser usados **uma vez** como sugestão de
  turno ao configurar o setor/funcionário na migração assistida. Aba some
  ou vira leitura, para não existirem dois lugares dizendo o horário da
  pessoa.

### 8.3 Folha: o que conferir (sem mudar formato)

- Resumo do ponto continua igual; com o esperado corrigido no noturno, hora
  extra/falta/atraso do 12x36 passam a sair certos.
- `monthly_hours` padrão 220 corresponde a 44h/semana. Um 5x2 de 8h/dia é
  40h/semana, e o divisor coerente cai junto (40 × 30/7 ≈ 171h no mês
  comercial de 30 dias — a conta exata do divisor é decisão de folha/
  contador, não deste desenho). A tela de configuração da folha já permite
  alterar; o desenho só registra o alerta para o Luis decidir com o
  contador (**decisão D10**). Para 12x36, muita convenção usa divisor
  próprio — idem.
- Falta no 12x36: hoje a folha desconta `bruto/30` por dia de falta + DSR.
  Um plantão de 12h faltado vale mais que um dia comum; se o desconto deve
  ser proporcional ao plantão é regra de folha a decidir (**D10**), não
  bloqueia a escala.
- Trava de início de férias usa folgas `F/DO` como descanso: no 12x36 há
  folga dia sim, dia não, então quase todo início de férias fica a ≤2 dias
  de uma folga e a trava pode bloquear demais. Conferir na etapa 6 e, se
  preciso, a trava passa a considerar só folga `rest_kind='dsr'` de domingo
  no 12x36 — decisão registrada no teste, não chute agora.

### 8.4 Funcionário sem setor e migração assistida

- Tela de configuração lista funcionários `fixo` ativos **sem categoria**
  (logo, sem setor): eles não entram em geração nenhuma até serem alocados
  na Estrutura Organizacional. Nada de bucket "sem setor" escondido
  (**decisão D7** se o Luis quiser um setor padrão).
- Assistente de primeira configuração por setor: sugere modelo (5x2) e distribuição (seguidos),
  turno a partir dos horários mais comuns das entries recentes /
  `employee_schedules`, limites a partir da conta da seção 6.1
  (`ceil(2N/7)` ou `ceil(N/2)` por dia, domingo `ceil(N/3)` no comércio) —
  tudo editável antes de salvar.
- Âncora inicial de quem já trabalha: inferir da última escala aprovada
  (primeiro dia do último par de folgas `F` → âncora 5x2; último plantão → âncora 12x36),
  com conferência do gestor na prévia. Sem histórico, o motor distribui as
  fases do zero.

### 8.5 Virada por setor (rollout)

Setor só entra no modelo novo quando tiver `schedule_sector_configs.active`.
Empresa pode migrar um setor por vez; os demais continuam na escala legada
até configurarem — respeitada a trava de sobreposição da seção 8.2 por
funcionário/período.

---

## 9. Telas

Tudo dentro da aba **Escalas** atual (`Schedule.tsx`), substituindo
"Modelos" + "Ciclo" por configuração por setor. Permissões atuais mantidas.

1. **Configuração por setor** (nova, no lugar de Templates/Ciclo):
    - Lista de setores da Estrutura Organizacional, cada um com: modelo
     (5x2/12x36; no 5x2, folgas seguidas ou separadas), turno (início/fim/intervalo; no 12x36, intervalo
     concedido/indenizado), regra de domingo (a cada quantas semanas +
     rodízio automático liga/desliga), ativo/inativo.
    - **Grade de limites**: seg–dom, campo "máx. de folgas" (e opcional
     "mín. trabalhando"), com a conta de viabilidade ao vivo (seção 6.1):
     tamanho da equipe, média necessária por dia, semáforo e mínimo
     sugerido. Domingo mostra a conta `N/3` explicitamente.
    - Avisos de lei: horas semanais do turno × teto vigente (42h agora, 40h em
     dez/2027) e, na distribuição separada com domingo fixo, o aviso de
     setor sem cobertura no domingo — texto curto, com ícone de informação explicando
     (mesmo padrão dos popups de férias/desligamento).
    - Pendências: funcionários sem setor; setor sem configuração.
2. **Gerar escala** (assistente):
    - Setor + período (sugerido pelo ciclo configurado, editável).
    - Modo: **Gerar novo** (otimizar) ou **Repetir ciclo anterior**
     (mostra de qual escala).
    - Prévia: matriz do período + relatório (seção 5.5) + comparação com o
     anterior (seção 7), **antes de gravar**. Botões: voltar e ajustar
     limites, gerar mesmo assim (quando só estoura limite), confirmar e
     salvar como rascunho.
3. **Conferência/ajuste manual** (matriz atual, evoluída):
    - Cabeçalho por dia: data, dia da semana, **folgas/limite** (vermelho se
     estourar), domingo destacado, feriado marcado.
    - Linha por funcionário agrupada por categoria/cargo, com fase/modelo e
     contador de domingos de folga no período.
    - Editar célula (T/F/DO/A/FE + horários) trava a célula (`locked`) e
     revalida na hora: estourou limite? quebrou domingo/dias seguidos?
     Aviso inline, sem impedir a edição (quem manda é o gestor; a trava é
     na aprovação).
    - Regenerar preserva células travadas e mostra o que mudou.
    - Funciona no celular (matriz com rolagem horizontal e cabeçalho fixo,
     como hoje; edição por toque, sem arrastar).
4. **Aprovação**: fluxo atual (enviar → aprovar/rejeitar/pedir revisão),
   com o relatório de validação anexado à tela de quem aprova. Violação de
   lei bloqueia aprovar sem justificativa; estouro de limite pede
   justificativa. Quadro de revezamento exportável (exportação atual
   reaproveitada) — é o quadro que a CLT art. 67 pede sujeito a fiscalização.

---

## 10. Ordem de implementação (etapas testáveis)

Cada etapa entrega algo conferível pelo Luis sem depender da próxima.
Migrations seguem o padrão da casa: arquivo numerado, deploy manual,
Luis faz redeploy no Portainer; nada de aplicar banco pelo app.

| Etapa | Entrega | Como testar (aceite) |
| --- | --- | --- |
| **0. Decisões** | Luis decide D1–D11 (seção 11) | Decisões registradas neste documento |
| **1. Dados + configuração** | Migration das tabelas/colunas novas (seção 3); tela de configuração por setor com limites e conta de viabilidade ao vivo. **Não gera escala ainda** | Configurar setor de 14 pessoas 5x2 com quarta até 2 → tela acusa inviável e sugere 4; setor de 18 mostra domingo mínimo 6; salvar e reabrir mantém tudo |
| **2. Motor puro + testes** | `scheduleEngine.ts` (fases, limites, domingo, folga extra, relatório, validação) com testes de unidade; sem tela nova | Testes: 14 pessoas/7 fases seguidas = 4 folgas/dia; fase sem domingo com rodízio cumpre 1 domingo a cada ≤21 dias e sem rodízio nunca folga no domingo; distribuição separada quarta+domingo folga todo domingo; 12x36 A/B alternando; limite estourado aparece no relatório; mesma entrada → mesma saída |
| **3. Geração 5x2** | Edge Function nova (prévia + gravar rascunho), assistente de geração, matriz com cabeçalho folgas/limite, edição manual com trava e revalidação | Gerar mês de um setor real em rascunho; conferir folgas espalhadas, domingos, limites; editar célula, regenerar e ver a edição preservada; escala antiga e ponto intactos |
| **4. Repetir/comparar + aprovação** | Modo repetir ciclo anterior, visão de comparação, relatório na aprovação com travas da seção 6.3 | Repetir mês anterior: mesmas fases, quem entrou/saiu listado; aprovar escala com estouro de limite exige justificativa; com violação de domingo, bloqueia |
| **5. Ponto virada de dia** | `end_day_offset` no esperado/resumo/batida (seção 4.3); regra explícita de slots para plantão noturno | Plantão 19:00–07:00 de teste: entrada sábado, intervalo 01:00, saída domingo → resumo do sábado completo, esperado 11h, sem falta no domingo; 5x2 diurno sem nenhuma mudança |
| **6. 12x36** | Modelo 12x36 na configuração/geração (diurno e noturno, intervalo concedido/indenizado); conferência da trava de férias e da folha com plantão | Setor 12x36 com equipes A/B cobrindo todos os dias; limite por dia da semana respeitado na conta `N/2`; holerite de teste com falta/atraso de plantão conferido |
| **7. Migração e limpeza** | Assistente de primeira configuração + inferência de âncora; templates somente leitura; aba "Fixos" deixa de ser fonte; pendência de funcionário sem setor | Migrar um setor que já tinha escala legada sem sobrepor período aprovado; cliente continua agendando; funcionário sem setor aparece como pendência |
| **8. Relatórios** | Quadro de revezamento exportável por setor/período; relatório de domingos por funcionário | Exportar quadro do mês e conferir contra a matriz |

---

## 11. Decisões do Luis antes de construir

Só as que mudam o resultado. Cada uma com recomendação.

| # | Decisão | Recomendação |
| --- | --- | --- |
| **D1** | **Distribuição dos 2 dias do 5x2 e teto de horas:** o formato já cumpre os 2 dias de repouso da EC 141 (seção 0.1), então a decisão é (a) folgas **seguidas ou separadas** como padrão do setor (configurável por setor nos dois casos), e (b) teto de horas do turno como **aviso forte** na configuração quando passar de 42h/semana agora / 40h em dez/2027. | **Seguidas como padrão** (clássico, mais fácil de cobrir e de o funcionário entender), separadas disponível por setor; **aviso forte de teto, sem bloquear salvar** — turno é decisão da empresa com o contador/convenção, o sistema mostra a conta. |
| **D2** | **Domingo no comércio (1 a cada 3 semanas) dentro do 5x2:** como a fase fixa nunca alcança o domingo para quem não tem domingo na folga (seção 0.2), o motor cumpre por **rodízio de fase/folga extra** automaticamente, só avisa, ou é configurável por setor? | **Configurável por setor, padrão 3 semanas com rodízio automático ligado.** Setor que não é comércio pode pôr 7. Desligar a automação mantém o aviso e a trava na aprovação. |
| **D3** | **Domingo no 12x36 noturno:** conta como domingo de folga o domingo em que a pessoa não *começa* plantão (mas terminou o do sábado de manhã)? | **Sim, contar assim e mostrar a ressalva no relatório.** Domingo 100% livre é impossível no 12x36 noturno; travar nisso inviabilizaria o modelo. Confirmar com o contador/convenção. |
| **D4** | **12x36 conta no limite do dia seguinte?** O dia de folga após o plantão entra no limite de folgas daquele dia da semana? | **Sim.** Limite é cobertura do dia: quem está de folga não está na loja, seja 5x2 ou 12x36. A tela de configuração já mostra que setor 12x36 precisa de limite ≈ metade da equipe. |
| **D5** | **Feriado na escala:** no 5x2, feriado é dia normal de trabalho se cair no ciclo (pagamento/compensação é folha), ou o motor marca folga/compensatória? No 12x36, feriado já é compensado na remuneração (art. 59-A). | **Motor não mexe: feriado é dia normal do ciclo nos dois modelos**, só destacado na matriz/relatório. Pagamento em dobro ou folga compensatória é decisão de folha/convenção, fora da escala. Se o Luis quiser, depois entra opção "feriado trabalhado gera DO compensatória" por setor. |
| **D6** | **Setor 12x36 atende cliente (reserva)?** Plantão diurno gera slots de agendamento; noturno, nunca. | **Diurno gera, noturno não** (regra explícita). Se algum setor 12x36 não deve atender cliente, vira liga/desliga na configuração — só criar se houver caso real. |
| **D7** | **Funcionário sem setor / em dois setores:** hoje o vínculo é único (uma categoria). Manter único e exigir alocação para entrar na escala, ou permitir funcionário em dois setores (duas escalas)? | **Manter vínculo único** (é a Estrutura Organizacional atual, com histórico e travas). Sem setor = pendência visível, fora da geração. Dois setores quebraria fase, limite e ponto — se aparecer caso real, tratar como exceção manual registrada, não como modelo. |
| **D8** | **Ausência/férias contam no limite de folgas do dia?** | **Não contam como folga programada**, mas a matriz mostra folgas + ausências no cabeçalho do dia para enxergar a cobertura real. |
| **D9** | **Repetir ciclo anterior copia edições manuais/folgas extras do período passado?** | **Não copia** — repete fase e turno; ausência/folga extra são do período. A comparação mostra o que mudou para o gestor reaplicar o que quiser. |
| **D10** | **Folha ligada à escala:** divisor `monthly_hours` (220 hoje; 5x2 de 8h/dia = 40h/semana sugere ~171) e desconto de falta em plantão 12x36 (hoje `bruto/30` + DSR). | **Decidir com o contador antes da etapa 6**; não bloqueia as etapas 1–5. O sistema só alerta; não trocar divisor sozinho porque muda salário de todo mundo. |
| **D11** | **Autônomo entra na escala de jornada?** Hoje entra na lista; ponto só aceita `fixo`. | **Só `fixo`.** Autônomo continua na disponibilidade própria (aba Autônomos), fora de 5x2/12x36, limite e ponto. |

Decisões menores já assumidas no desenho (mudar é barato, avisar se discordar):
modelo é do setor com exceção por funcionário registrada; um turno padrão por
setor (vários turnos no mesmo setor = exceção de turno por funcionário, até
aparecer necessidade de turnos nomeados); limite de folga é teto que pode ser
estourado com justificativa, regra de lei bloqueia aprovação sem
justificativa; período da escala é livre (mês é sugestão do ciclo
configurado), mas uma escala por setor por período, sem sobreposição.

---

## 12. Riscos principais

1. **Jurídico:** o 5x2 já cumpre os 2 dias de repouso da EC 141/2026
   (seção 0.1), então o risco jurídico restante é (a) turno acima do teto de
   horas (42h agora, 40h em dez/2027; 12x36 indenizado idem), e (b) domingo
   do comércio sem rodízio de fase (seção 0.2). Gerar escala "certinha" no
   sistema não torna a escala legal; o desenho mitiga com parâmetros, avisos
   e travas, mas turno e regra de domingo são decisão do Luis com o
   contador/convenção coletiva.
2. **Ponto noturno:** sem a etapa 5, 12x36 noturno quebra sequência de
   batidas, esperado e falta — e isso vira salário errado na folha. Por
   isso 12x36 noturno só libera depois do ponto corrigido e testado.
3. **Reservas do cliente:** escala aprovada é pré-requisito para agendar.
   Sobreposição legada × nova ou setor sem escala aprovada no período =
   cliente sem horário. Trava de sobreposição e rollout por setor existem
   por isso; testar agendamento a cada etapa que mexer em escala.
4. **Continuidade de fase na virada de período:** se a geração ignorar a
   cauda do período anterior, alguém trabalha 6+ dias ou perde o domingo
   devido bem na virada. O motor recebe 42 dias de cauda e os testes da
   etapa 2 cobrem a virada.
5. **Limite inviável virar "culpa do sistema":** com equipe grande e limite
   pequeno, nenhum motor fecha a conta (seção 6.1). A conta de viabilidade
   na tela de configuração é o que evita o gestor descobrir isso só na
   geração — ou pior, na aprovação.
6. **Folha:** divisor de horas e falta de plantão (D10) e ausência de
   adicional noturno hoje podem fazer o holerite do 12x36 sair diferente do
   esperado mesmo com a escala certa.
7. **Escopo de supervisor:** geração é por setor, permissão de grupo é por
   categoria; supervisor de um grupo só não pode gerar o setor inteiro nem
   ficar sem caminho. Resolver na etapa 3 com a regra da seção 3.3.
