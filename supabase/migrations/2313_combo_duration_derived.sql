-- 2313 — Duração do combo derivada dos serviços (Luis, 2026-12-23).
--
-- Problema: service_combos.total_duration_minutes era gravado na criação
-- como soma das durações da época e nunca recalculado. Alterar a duração
-- de um serviço (ex.: 60 -> 15 min) deixava o combo com a duração velha
-- (120 min em vez de 75) em tela, slots e agendamento.
--
-- Não existe duração manual de combo: a duração é sempre a soma das
-- durações atuais dos serviços em service_combo_items. Esta migration:
--   1. corrige os combos já gravados (backfill idempotente);
--   2. mantém o cache certo daqui em diante com gatilhos: mudou a duração
--      de um serviço ou os itens de um combo, recalcula na hora.
-- Agendamentos já criados não são tocados: bookings.duration_minutes e
-- end_time continuam como foram marcados; só slots novos usam a nova soma.

CREATE OR REPLACE FUNCTION public.recompute_combo_duration(p_combo_id uuid)
RETURNS void
LANGUAGE sql
AS $$
  UPDATE public.service_combos sc
  SET total_duration_minutes = COALESCE((
    SELECT SUM(s.duration_minutes)
    FROM public.service_combo_items sci
    JOIN public.services s ON s.id = sci.service_id
    WHERE sci.combo_id = sc.id
  ), 0)
  WHERE sc.id = p_combo_id;
$$;

CREATE OR REPLACE FUNCTION public.trg_service_duration_recompute_combos()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.duration_minutes IS DISTINCT FROM OLD.duration_minutes THEN
    PERFORM public.recompute_combo_duration(sci.combo_id)
    FROM public.service_combo_items sci
    WHERE sci.service_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_services_duration_combos ON public.services;
CREATE TRIGGER trg_services_duration_combos
AFTER UPDATE OF duration_minutes ON public.services
FOR EACH ROW
EXECUTE FUNCTION public.trg_service_duration_recompute_combos();

CREATE OR REPLACE FUNCTION public.trg_combo_items_recompute_duration()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.recompute_combo_duration(OLD.combo_id);
    RETURN OLD;
  END IF;
  PERFORM public.recompute_combo_duration(NEW.combo_id);
  IF TG_OP = 'UPDATE' AND OLD.combo_id IS DISTINCT FROM NEW.combo_id THEN
    PERFORM public.recompute_combo_duration(OLD.combo_id);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_service_combo_items_duration ON public.service_combo_items;
CREATE TRIGGER trg_service_combo_items_duration
AFTER INSERT OR UPDATE OR DELETE ON public.service_combo_items
FOR EACH ROW
EXECUTE FUNCTION public.trg_combo_items_recompute_duration();

-- Backfill: corrige combos já gravados com duração velha.
UPDATE public.service_combos sc
SET total_duration_minutes = COALESCE((
  SELECT SUM(s.duration_minutes)
  FROM public.service_combo_items sci
  JOIN public.services s ON s.id = sci.service_id
  WHERE sci.combo_id = sc.id
), 0)
WHERE EXISTS (
  SELECT 1 FROM public.service_combo_items sci WHERE sci.combo_id = sc.id
);

NOTIFY pgrst, 'reload schema';
