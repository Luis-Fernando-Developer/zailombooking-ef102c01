-- 2289: limite do abono pecuniário também no banco (16/12/2026).
-- A tela validava cortando em silêncio (20 dias vendidos viravam 10
-- sem explicação); agora ela recusa com o motivo, e o banco garante
-- a mesma regra para qualquer caminho: abono é no máximo 1/3 das
-- férias (sold_days <= 10, já existia na 2278) e gozo + vendidos
-- não passa dos 30 dias do período.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.employee_vacations'::regclass
      AND conname = 'employee_vacations_days_plus_sold_check'
  ) THEN
    ALTER TABLE public.employee_vacations
      ADD CONSTRAINT employee_vacations_days_plus_sold_check
      CHECK (days + sold_days <= 30);
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
