-- 2333: profissional agendável = realiza serviço + escala/disponibilidade.
--
-- Defeitos (24/12/2026, empresa teste):
-- 1) Dono com escala 5x2 aprovada e "disponível para serviço" ligado em
--    Sócios não aparecia no agendamento: o toggle do sócio
--    (company_partners.available_for_service) e o do colaborador
--    (employees.performs_client_service) são a mesma coisa, mas ninguém
--    sincronizava; o agendamento lê o do colaborador, que estava desligado.
-- 2) Funcionário sem escala aparecia na lista de profissionais: a lista
--    só filtrava performs_client_service + vínculo com o serviço. O front
--    passa a filtrar por list_available_dates (dia com slot real na
--    janela: escala aprovada do fixo/dono ou disponibilidade do
--    autônomo); esta migration dá o suporte no banco.
-- 3) Hoje não selecionável: com o dono fora da lista, sobrava o
--    funcionário de folga hoje. Hoje entra na janela e é selecionável
--    quando há slot futuro que cabe o serviço (get_available_slots já
--    corta horário passado e duração que não cabe no fim da jornada).
--
-- O que faz, idempotente e só com objetos confirmados no vivo:
-- - Backfill da sincronia (OR dos dois toggles para vínculo ativo).
-- - Triggers mantendo os dois toggles iguais nos dois sentidos.
-- - list_available_dates ganha p_ignore_min_advance (default false,
--   contrato antigo intacto) para o agendamento manual da empresa, que
--   já ignorava a antecedência mínima nos slots.

BEGIN;

-- ------------------------------------------------------------------
-- 1) Backfill: sócio disponível para serviço atende clientes.
-- ------------------------------------------------------------------
UPDATE public.employees e
   SET performs_client_service = TRUE
  FROM public.company_partners p
 WHERE p.employee_id = e.id
   AND p.company_id = e.company_id
   AND p.active = TRUE
   AND p.available_for_service = TRUE
   AND e.performs_client_service IS DISTINCT FROM TRUE;

UPDATE public.company_partners p
   SET available_for_service = TRUE
  FROM public.employees e
 WHERE e.id = p.employee_id
   AND e.company_id = p.company_id
   AND p.active = TRUE
   AND e.performs_client_service = TRUE
   AND p.available_for_service IS DISTINCT FROM TRUE;

-- ------------------------------------------------------------------
-- 2) Sincronia permanente nos dois sentidos (sem recursão: só grava
--    quando o outro lado está diferente).
-- ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_partner_service_availability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.employee_id IS NOT NULL THEN
    UPDATE public.employees e
       SET performs_client_service = (NEW.available_for_service AND NEW.active)
     WHERE e.id = NEW.employee_id
       AND e.company_id = NEW.company_id
       AND e.performs_client_service IS DISTINCT FROM (NEW.available_for_service AND NEW.active);
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_sync_partner_service_availability ON public.company_partners;
CREATE TRIGGER trg_sync_partner_service_availability
AFTER INSERT OR UPDATE OF available_for_service, active, employee_id
ON public.company_partners
FOR EACH ROW EXECUTE FUNCTION public.sync_partner_service_availability();

CREATE OR REPLACE FUNCTION public.sync_employee_service_availability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  UPDATE public.company_partners p
     SET available_for_service = NEW.performs_client_service
   WHERE p.employee_id = NEW.id
     AND p.company_id = NEW.company_id
     AND p.active = TRUE
     AND p.available_for_service IS DISTINCT FROM NEW.performs_client_service;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_sync_employee_service_availability ON public.employees;
CREATE TRIGGER trg_sync_employee_service_availability
AFTER UPDATE OF performs_client_service
ON public.employees
FOR EACH ROW
WHEN (OLD.performs_client_service IS DISTINCT FROM NEW.performs_client_service)
EXECUTE FUNCTION public.sync_employee_service_availability();

-- ------------------------------------------------------------------
-- 3) list_available_dates com p_ignore_min_advance opcional.
--    Corpo da 2042; hoje entra na janela e só é devolvido com slot
--    futuro que cabe o serviço.
-- ------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.list_available_dates(UUID, UUID, UUID, DATE, DATE);

CREATE FUNCTION public.list_available_dates(
  p_company  UUID,
  p_employee UUID,
  p_service  UUID,
  p_from     DATE,
  p_to       DATE,
  p_ignore_min_advance BOOLEAN DEFAULT FALSE
) RETURNS TABLE(available_date DATE)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_today DATE := (NOW() AT TIME ZONE 'America/Sao_Paulo')::DATE;
  v_max_adv INT := 365;
  v_bs JSONB;
  v_from DATE := GREATEST(p_from, v_today);
  v_to DATE := p_to;
  d DATE;
BEGIN
  SELECT booking_settings INTO v_bs FROM public.companies WHERE id = p_company;
  v_bs := COALESCE(v_bs, '{}'::JSONB);

  SELECT COALESCE(
           css.max_advance_days,
           NULLIF(v_bs->>'advance_booking_days', '')::INT,
           NULLIF(v_bs->>'max_advance_days', '')::INT,
           365
         )
    INTO v_max_adv
    FROM (SELECT 1) x
    LEFT JOIN public.company_schedule_settings css ON css.company_id = p_company;

  v_to := LEAST(v_to, v_today + COALESCE(v_max_adv, 365));
  IF v_from > v_to THEN RETURN; END IF;

  FOR d IN SELECT generate_series(v_from, v_to, INTERVAL '1 day')::DATE LOOP
    IF EXISTS (
      SELECT 1
        FROM public.get_available_slots(
               p_company, p_employee, p_service, d,
               COALESCE(p_ignore_min_advance, FALSE)) s
       WHERE s.slot IS NOT NULL
       LIMIT 1
    ) THEN
      available_date := d;
      RETURN NEXT;
    END IF;
  END LOOP;

  RETURN;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.list_available_dates(UUID, UUID, UUID, DATE, DATE, BOOLEAN)
  TO authenticated, anon, service_role;

-- Prova: nenhum vínculo ativo divergente depois do backfill.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM public.company_partners p
      JOIN public.employees e
        ON e.id = p.employee_id AND e.company_id = p.company_id
     WHERE p.active = TRUE
       AND p.available_for_service = TRUE
       AND e.performs_client_service IS DISTINCT FROM TRUE
  ) THEN
    RAISE EXCEPTION '2333: socio disponivel para servico sem performs_client_service';
  END IF;
END $$;

COMMIT;
