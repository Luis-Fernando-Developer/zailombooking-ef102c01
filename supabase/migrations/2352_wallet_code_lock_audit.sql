-- 2352: auditoria da troca do código vinculado (só dono, servidor).
BEGIN;
CREATE TABLE IF NOT EXISTS public.wallet_code_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  changed_by uuid NOT NULL,
  previous_code text NOT NULL,
  new_code text NOT NULL,
  reason text NOT NULL CHECK (char_length(btrim(reason)) >= 10),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.wallet_code_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.wallet_code_changes FROM PUBLIC, anon, authenticated;
COMMIT;
