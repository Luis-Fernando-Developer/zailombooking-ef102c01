-- 2291: férias não começam no passado (17/12/2026).
-- Furo achado por Luis testando: a tela aceitou início em
-- 11/12/2026 com hoje sendo 17/12/2026. Férias são programadas
-- para frente; registrar início retroativo simularia um gozo que
-- não aconteceu (ex.: "dar" as férias para trás quando o prazo do
-- concessivo está vencendo). A tela valida ao vivo
-- (vacationStartDateError em src/lib/payroll.ts) e esta migration
-- fecha a porta no banco para escrita direta:
--   * INSERT em employee_vacations com start_date antes de hoje
--     (America/Sao_Paulo) é recusado, em qualquer status
--     (registro direto e pré-programação/pedido do funcionário);
--   * aprovar pré-programação (pre_scheduled -> scheduled) com
--     início já passado também é recusado;
--   * INSERT em employee_absences do tipo 'vacation' com início
--     no passado é recusado (mesmo risco pela tela de Ausências).
-- Não é CHECK com CURRENT_DATE de propósito: CHECK validaria as
-- linhas existentes ao criar e travaria UPDATE legítimo depois que
-- as férias começam (marcar paga/gozada, corrigir motivo). Trigger
-- só na criação e na efetivação não quebra dado existente nem
-- atualização posterior. Rescisão com último dia no passado e
-- folha de competência passada são fato já ocorrido e não são
-- afetadas; ausência de outro tipo (atestado, suspensão) também
-- continua podendo ser registrada no passado.

CREATE OR REPLACE FUNCTION public.guard_vacation_start_not_past()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_today DATE := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
BEGIN
  IF TG_TABLE_NAME = 'employee_absences' THEN
    IF NEW.absence_type::text = 'vacation' AND NEW.start_date < v_today THEN
      RAISE EXCEPTION 'Férias são programadas para frente: início % está no passado (hoje é %). Não dá para registrar férias para trás.',
        to_char(NEW.start_date, 'DD/MM/YYYY'), to_char(v_today, 'DD/MM/YYYY');
    END IF;
    RETURN NEW;
  END IF;
  -- employee_vacations
  IF TG_OP = 'INSERT' AND NEW.start_date < v_today THEN
    RAISE EXCEPTION 'Férias são programadas para frente: início % está no passado (hoje é %). Não dá para registrar férias para trás.',
      to_char(NEW.start_date, 'DD/MM/YYYY'), to_char(v_today, 'DD/MM/YYYY');
  END IF;
  IF TG_OP = 'UPDATE'
     AND OLD.status = 'pre_scheduled'
     AND NEW.status = 'scheduled'
     AND NEW.start_date < v_today THEN
    RAISE EXCEPTION 'Férias são programadas para frente: o início % desta pré-programação já passou (hoje é %). Recuse e peça uma nova com início de hoje para frente.',
      to_char(NEW.start_date, 'DD/MM/YYYY'), to_char(v_today, 'DD/MM/YYYY');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_employee_vacations_start_not_past
  ON public.employee_vacations;
CREATE TRIGGER trg_employee_vacations_start_not_past
  BEFORE INSERT OR UPDATE OF status ON public.employee_vacations
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_vacation_start_not_past();

DROP TRIGGER IF EXISTS trg_employee_absences_vacation_start_not_past
  ON public.employee_absences;
CREATE TRIGGER trg_employee_absences_vacation_start_not_past
  BEFORE INSERT ON public.employee_absences
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_vacation_start_not_past();

COMMENT ON FUNCTION public.guard_vacation_start_not_past() IS
  'Recusa férias (employee_vacations) e ausência do tipo vacation com início antes de hoje (America/Sao_Paulo), e aprovação de pré-programação com início já passado. Não afeta linhas existentes nem updates posteriores.';

NOTIFY pgrst, 'reload schema';
