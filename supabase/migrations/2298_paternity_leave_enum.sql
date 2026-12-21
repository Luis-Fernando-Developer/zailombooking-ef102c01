-- 2298: novo tipo de ausência da licença-paternidade
-- (Lei 15.371/2026, vale 01/01/2027; desenho aprovado em 21/12/2026).
-- Execução SEPARADA e anterior à 2299: valor novo de enum não pode
-- ser usado no mesmo script em que é criado (lição da 2279).

ALTER TYPE public.absence_type ADD VALUE IF NOT EXISTS 'paternity_leave';

NOTIFY pgrst, 'reload schema';
