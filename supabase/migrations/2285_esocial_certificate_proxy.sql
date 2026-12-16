-- =====================================================================
-- 2285 - eSocial: certificado da empresa e procuração do contador
-- Complemento de Luis em 16/12/2026: cada empresa configura o
-- próprio certificado digital A1 para enviar ao eSocial, ou envia
-- via procuração eletrônica do contador.
--
-- Segurança: a arquitetura atual NÃO tem cofre para guardar o
-- arquivo do certificado nem a senha. Por isso esta migration guarda
-- só metadados do envio (nome/tamanho do arquivo, quando foi
-- anotado, titular e validade) e os dados da procuração. O arquivo
-- .pfx/.p12 e a senha NUNCA vão para tabela comum nem voltam para a
-- tela; quando houver cofre (ex.: Vault com acesso só do serviço de
-- assinatura), o upload passa a gravar lá e o status vira
-- 'configured'. Sem certificado válido, a transmissão fica
-- bloqueada; geração e validação dos eventos funcionam.
-- Idempotente; sem NULLS NOT DISTINCT / security_invoker.
-- =====================================================================

ALTER TABLE public.company_esocial_settings
  ADD COLUMN IF NOT EXISTS certificate_file_name TEXT,
  ADD COLUMN IF NOT EXISTS certificate_file_size BIGINT
    CHECK (certificate_file_size IS NULL OR certificate_file_size >= 0),
  ADD COLUMN IF NOT EXISTS certificate_noted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS transmission_mode TEXT NOT NULL
    DEFAULT 'own_certificate'
    CHECK (transmission_mode IN ('own_certificate', 'accountant_proxy')),
  ADD COLUMN IF NOT EXISTS proxy_holder_name TEXT,
  ADD COLUMN IF NOT EXISTS proxy_document TEXT,
  ADD COLUMN IF NOT EXISTS proxy_expires_at DATE;

COMMENT ON COLUMN public.company_esocial_settings.certificate_file_name IS
  'Nome do arquivo A1 anotado pela empresa (2285). Só metadado: o arquivo e a senha nunca são guardados em tabela comum; aguardam cofre do serviço de assinatura.';
COMMENT ON COLUMN public.company_esocial_settings.transmission_mode IS
  'own_certificate = certificado A1 da própria empresa; accountant_proxy = envio via procuração eletrônica do contador (2285).';

NOTIFY pgrst, 'reload schema';
