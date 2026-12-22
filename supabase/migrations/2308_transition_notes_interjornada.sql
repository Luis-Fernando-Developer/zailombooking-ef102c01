-- 2308 — Nota de histórico na transição de setor (ajuste interjornada 11h).
--
-- Ao adicionar/mover para uma escala nova, se o descanso entre a última
-- saída da escala antiga e a primeira entrada da nova for menor que 11h
-- (CLT art. 66), o RH escolhe um ajuste (atrasar a entrada, encurtar o
-- último dia antigo ou folga no primeiro dia novo). O ajuste fica nas
-- entradas afetadas (schedule_entries.notes, já existente) e nesta nota
-- da transição. Idempotente.

ALTER TABLE public.schedule_sector_transitions
  ADD COLUMN IF NOT EXISTS notes TEXT;

COMMENT ON COLUMN public.schedule_sector_transitions.notes IS
  'Histórico da transição, ex.: ajuste de interjornada de 11h escolhido pelo RH.';

NOTIFY pgrst, 'reload schema';
