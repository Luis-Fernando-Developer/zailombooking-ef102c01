-- 2333: bookable professional = performs service + schedule/availability.
-- Real live schema names are English only: public.companies,
-- public.employees, public.company_partners,
-- public.company_schedule_settings (live: 16 columns, company_id +
-- max_advance_days used here; it has NO name and NO schedule_id
-- column -- any extra column on that table in the editor
-- means the transfer was corrupted: stop and re-transfer).
-- There is no Portuguese-named
-- table in this schema; if a translated table name appears in the
-- SQL editor, the transfer was corrupted: stop and re-transfer.
--
-- 1) Partner toggle company_partners.available_for_service and
--    employee toggle employees.performs_client_service are the same
--    fact; booking reads the employee one. Backfill + sync triggers.
-- 2) list_available_dates gains p_ignore_min_advance (default false,
--    old contract intact) for manual booking by the business.
-- Idempotent.

BEGIN;

-- Pre-check: only real live objects; abort clearly if any is absent.
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(obj_ref, ', ') INTO v_missing
  FROM unnest(ARRAY[
    'public.companies',
    'public.employees',
    'public.company_partners',
    'public.company_schedule_settings'
  ]) AS obj_ref
  WHERE to_regclass(obj_ref) IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '2333 aborted, real objects missing in live db: %', v_missing;
  END IF;

  -- Every column this migration touches, checked against live schema.
  SELECT string_agg(col_ref, ', ') INTO v_missing
  FROM unnest(ARRAY[
    'companies.id', 'companies.booking_settings',
    'employees.id', 'employees.company_id',
    'employees.performs_client_service',
    'company_partners.employee_id', 'company_partners.company_id',
    'company_partners.active', 'company_partners.available_for_service',
    'company_schedule_settings.company_id',
    'company_schedule_settings.max_advance_days'
  ]) AS col_ref
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns c
    WHERE c.table_schema = 'public'
      AND c.table_name = split_part(col_ref, '.', 1)
      AND c.column_name = split_part(col_ref, '.', 2)
  );
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '2333 aborted, real columns missing in live db: %', v_missing;
  END IF;
END $$;


-- ------------------------------------------------------------------
-- 1) Backfill: partner available for service serves clients.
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
-- 2) Permanent sync both ways (no recursion: writes only when the
--    other side differs).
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
-- 3) list_available_dates with optional p_ignore_min_advance.
--    Body from 2042; today is in the window and is only returned
--    with a future slot that fits the service.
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

-- Proof: no active link diverges after the backfill.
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
    RAISE EXCEPTION '2333: partner available for service without performs_client_service';
  END IF;
END $$;

COMMIT;
