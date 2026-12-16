-- =====================================================================
-- 2284 - Seguro-desemprego informativo na rescisão
-- Pedido de Luis em 16/12/2026. O sistema não tem o histórico de
-- pedidos do funcionário, então o RH informa quantas vezes ele já
-- pediu seguro-desemprego antes (padrão 0 = primeira vez). A
-- carência muda por solicitação (Lei 7.998/1990, art. 4º):
-- 1ª vez 12 meses nos últimos 18; 2ª vez 9 nos últimos 12;
-- 3ª em diante 6 meses seguidos. É estimativa: quem libera é o
-- governo. Idempotente; sem NULLS NOT DISTINCT / security_invoker.
-- =====================================================================

ALTER TABLE public.employee_terminations
  ADD COLUMN IF NOT EXISTS unemployment_previous_requests INTEGER
    NOT NULL DEFAULT 0
    CHECK (unemployment_previous_requests BETWEEN 0 AND 50);

COMMENT ON COLUMN public.employee_terminations.unemployment_previous_requests IS
  'Quantas vezes o funcionário já pediu seguro-desemprego antes (2284), informado pelo RH; 0 = primeira vez. Usado só na estimativa informativa da rescisão.';

NOTIFY pgrst, 'reload schema';
