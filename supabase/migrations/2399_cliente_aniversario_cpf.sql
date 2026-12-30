-- Aniversário do cliente (DD/MM/AAAA na tela) + CPF obrigatório no cadastro.
-- Clientes antigos sem CPF não são apagados nem travam agendamentos já
-- existentes: a obrigatoriedade vale ao cadastrar/editar o cliente nas telas
-- de cadastro/perfil. Aqui o banco garante formato válido quando informado.
ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS birth_date DATE,
  ADD COLUMN IF NOT EXISTS marketing_whatsapp_opt_in BOOLEAN NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'clients_birth_date_sane') THEN
    ALTER TABLE public.clients ADD CONSTRAINT clients_birth_date_sane
      CHECK (birth_date IS NULL OR (birth_date >= DATE '1900-01-01' AND birth_date <= CURRENT_DATE));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'clients_cpf_digits') THEN
    ALTER TABLE public.clients ADD CONSTRAINT clients_cpf_digits
      CHECK (cpf IS NULL OR cpf ~ '^[0-9]{11}$') NOT VALID;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_clients_company_birth_month
  ON public.clients (company_id, (EXTRACT(MONTH FROM birth_date)))
  WHERE birth_date IS NOT NULL;

COMMENT ON COLUMN public.clients.birth_date IS 'Data de aniversário do cliente; exibida como DD/MM/AAAA.';
SELECT '2399_ok' AS resultado,
       EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema='public' AND table_name='clients' AND column_name='birth_date') AS birth_date_ok;
