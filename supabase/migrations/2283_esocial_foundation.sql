-- =====================================================================
-- 2283: RH — fundação do eSocial (pedido de Luis em 16/12/2026).
-- Deploy manual via Supabase SQL editor. Idempotente.
-- Não usar NULLS NOT DISTINCT nem security_invoker (o SQL Editor
-- rejeita ambos com erro 42601).
--
-- Leiaute vigente: eSocial S-1.3 (Portaria Conjunta RFB/MPS/MTE
-- nº 13/2024, produção desde 02/12/2024, consolidado até a
-- NT 08/2026).
--
-- O QUE MUDA
--   - company_esocial_settings: configuração do empregador para o
--     eSocial (ambiente, documento, natureza jurídica, CNAE, FAP,
--     classificação tributária, contato) e SOMENTE metadados do
--     certificado digital (titular e validade).
--   - employee_esocial_data: dados pessoais/endereço/banco do
--     funcionário fixo exigidos pelos eventos (CPF, PIS/NIT, etc.).
--   - esocial_events: fila de eventos gerados (S-1000, S-2200,
--     S-2299, S-2230, S-1200, S-1210) com XML de prévia, status,
--     erros de validação e campos de exportação/transmissão.
--
-- O QUE ESTA MIGRATION NÃO FAZ (de propósito)
--   - NUNCA guarda certificado digital nem senha de certificado.
--     A assinatura XML e a transmissão exigem certificado A1 da
--     empresa e credenciamento no eSocial, que ainda não temos;
--     por isso nenhum evento nasce "transmitted" pelo sistema.
--   - Não transmite nada, não cria cron e não altera folha,
--     holerites, ponto, repasses nem carteiras.
--   - RLS: só quem gerencia folha/RH (hr_can_manage_payroll, 2278).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Configuração do empregador
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_esocial_settings (
  company_id UUID PRIMARY KEY
    REFERENCES public.companies(id) ON DELETE CASCADE,
  environment TEXT NOT NULL DEFAULT 'restricted'
    CHECK (environment IN ('restricted', 'production')),
  employer_document_type TEXT
    CHECK (employer_document_type IS NULL
           OR employer_document_type IN ('cnpj', 'cpf')),
  employer_document TEXT,
  legal_nature_code TEXT,
  cnae_preponderant TEXT,
  fap NUMERIC(5,4)
    CHECK (fap IS NULL OR (fap >= 0 AND fap <= 10)),
  tax_classification_code TEXT,
  contact_name TEXT,
  contact_cpf TEXT,
  contact_phone TEXT,
  contact_email TEXT,
  -- Só metadados: o certificado e a senha NUNCA são guardados aqui.
  certificate_status TEXT NOT NULL DEFAULT 'not_configured'
    CHECK (certificate_status IN
      ('not_configured', 'metadata_only', 'configured')),
  certificate_holder TEXT,
  certificate_expires_at DATE,
  layout_version TEXT NOT NULL DEFAULT 'S-1.3',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.company_esocial_settings IS
  'Configuração eSocial do empregador (2283). Nunca guarda certificado nem senha: só metadados (titular/validade).';
COMMENT ON COLUMN public.company_esocial_settings.environment IS
  'restricted = produção restrita (testes, tpAmb=2); production = produção (tpAmb=1). Padrão restricted.';
COMMENT ON COLUMN public.company_esocial_settings.certificate_status IS
  'not_configured | metadata_only (só titular/validade anotados) | configured (reservado para quando houver assinatura/transmissão reais).';

-- ---------------------------------------------------------------------
-- 2) Dados eSocial do funcionário fixo
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.employee_esocial_data (
  employee_id UUID PRIMARY KEY
    REFERENCES public.employees(id) ON DELETE CASCADE,
  company_id UUID NOT NULL
    REFERENCES public.companies(id) ON DELETE CASCADE,
  cpf TEXT,
  pis_nit TEXT,
  birth_date DATE,
  sex TEXT CHECK (sex IS NULL OR sex IN ('M', 'F')),
  marital_status TEXT
    CHECK (marital_status IS NULL OR marital_status IN
      ('single', 'married', 'divorced', 'separated', 'widowed')),
  education_level TEXT,
  street TEXT,
  number TEXT,
  complement TEXT,
  district TEXT,
  city TEXT,
  state TEXT CHECK (state IS NULL OR length(state) = 2),
  zip_code TEXT,
  bank_code TEXT,
  bank_agency TEXT,
  bank_account TEXT,
  bank_account_type TEXT
    CHECK (bank_account_type IS NULL OR bank_account_type IN
      ('checking', 'savings', 'salary', 'payment')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_employee_esocial_data_company
  ON public.employee_esocial_data(company_id);
COMMENT ON TABLE public.employee_esocial_data IS
  'Dados do funcionário exigidos pelos eventos do eSocial (2283): CPF, PIS/NIT, nascimento, endereço e banco.';

-- ---------------------------------------------------------------------
-- 3) Fila de eventos
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.esocial_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL
    REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID
    REFERENCES public.employees(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL CHECK (event_type IN
    ('S-1000', 'S-2200', 'S-2299', 'S-2230', 'S-1200', 'S-1210')),
  competence_year INTEGER
    CHECK (competence_year IS NULL OR competence_year BETWEEN 2000 AND 2100),
  competence_month INTEGER
    CHECK (competence_month IS NULL OR competence_month BETWEEN 1 AND 12),
  -- Chave estável do fato gerador (ex.: 'S-2200:<employee_id>',
  -- 'S-1200:2026-12:<employee_id>'): regerar atualiza, não duplica.
  reference_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN
    ('pending', 'validated', 'validation_error', 'exported', 'transmitted')),
  -- XML de prévia no leiaute S-1.3 (sem assinatura). NULL quando a
  -- validação falhou: nunca gravamos XML quebrado.
  xml TEXT,
  validation_errors JSONB NOT NULL DEFAULT '[]'::jsonb,
  source_table TEXT,
  source_id UUID,
  exported_at TIMESTAMPTZ,
  transmitted_at TIMESTAMPTZ,
  receipt_number TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, reference_key)
);
CREATE INDEX IF NOT EXISTS idx_esocial_events_company_status
  ON public.esocial_events(company_id, status, event_type);
CREATE INDEX IF NOT EXISTS idx_esocial_events_employee
  ON public.esocial_events(employee_id, event_type);
CREATE INDEX IF NOT EXISTS idx_esocial_events_competence
  ON public.esocial_events(company_id, competence_year, competence_month);
COMMENT ON TABLE public.esocial_events IS
  'Fila de eventos eSocial (2283). xml é prévia S-1.3 sem assinatura; transmitted/receipt_number só quando houver transmissão real com certificado A1.';

-- ---------------------------------------------------------------------
-- 4) RLS: só quem gerencia folha/RH (mesma regra dos holerites)
-- ---------------------------------------------------------------------
ALTER TABLE public.company_esocial_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_esocial_data ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.esocial_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS company_esocial_settings_manage
  ON public.company_esocial_settings;
CREATE POLICY company_esocial_settings_manage
  ON public.company_esocial_settings
  FOR ALL TO authenticated
  USING (public.hr_can_manage_payroll(company_id))
  WITH CHECK (public.hr_can_manage_payroll(company_id));

DROP POLICY IF EXISTS employee_esocial_data_manage
  ON public.employee_esocial_data;
CREATE POLICY employee_esocial_data_manage
  ON public.employee_esocial_data
  FOR ALL TO authenticated
  USING (public.hr_can_manage_payroll(company_id))
  WITH CHECK (public.hr_can_manage_payroll(company_id));

DROP POLICY IF EXISTS esocial_events_manage ON public.esocial_events;
CREATE POLICY esocial_events_manage ON public.esocial_events
  FOR ALL TO authenticated
  USING (public.hr_can_manage_payroll(company_id))
  WITH CHECK (public.hr_can_manage_payroll(company_id));

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.company_esocial_settings TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.employee_esocial_data TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.esocial_events TO authenticated;
GRANT ALL ON public.company_esocial_settings TO service_role;
GRANT ALL ON public.employee_esocial_data TO service_role;
GRANT ALL ON public.esocial_events TO service_role;

NOTIFY pgrst, 'reload schema';
