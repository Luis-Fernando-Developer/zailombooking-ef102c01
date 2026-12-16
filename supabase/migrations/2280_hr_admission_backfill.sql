-- =====================================================================
-- 2280 - Admissão dos funcionários que já existiam
-- A 2278 criou admission_date sem preencher quem já estava cadastrado,
-- então férias/folha/13º/rescisão bloqueavam ou ficavam imprecisos
-- para esses funcionários (ex.: dono e colaborador da empresa de
-- teste, criados em novembro/2026).
--
-- Preenche admission_date com a data em que o funcionário foi
-- cadastrado no sistema (created_at), só onde está vazia e só para
-- funcionário fixo (autônomo não tem admissão). É um ponto de
-- partida: o RH pode corrigir a data real depois no cadastro do
-- colaborador. Idempotente: rodar de novo não altera quem já tem
-- admissão. Sem NULLS NOT DISTINCT / security_invoker.
-- =====================================================================

UPDATE public.employees
SET admission_date = created_at::date
WHERE admission_date IS NULL
  AND employee_type = 'fixo'
  AND created_at IS NOT NULL;

COMMENT ON COLUMN public.employees.admission_date IS
  'Data de admissão (2278): proporcional do 1º mês, férias e 13º. Quem já existia recebeu a data do cadastro no sistema (2280); editável no cadastro do colaborador.';

NOTIFY pgrst, 'reload schema';
