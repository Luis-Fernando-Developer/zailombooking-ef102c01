-- =====================================================================
-- 2286 - eSocial: cofre do certificado A1 + auditoria + transmissão
-- Pedido de Luis em 16/12/2026 (continuação de 2283/2285).
-- Deploy manual via Supabase SQL editor. Idempotente.
-- Não usar NULLS NOT DISTINCT nem security_invoker (o SQL Editor
-- rejeita ambos com erro 42601).
--
-- O QUE MUDA
--   - esocial_certificate_vault: cofre do certificado A1 (arquivo
--     .pfx/.p12 e senha) por empresa e por slot ('own' = certificado
--     da própria empresa, 'proxy' = certificado do contador com
--     procuração eletrônica). Arquivo e senha ficam CRIPTOGRAFADOS
--     com AES-256-GCM; a chave de criptografia NÃO fica no banco:
--     vive só no secret ESOCIAL_VAULT_KEY da Edge Function
--     esocial-transmit. O navegador nunca lê esta tabela: RLS
--     ligado SEM nenhuma policy e sem GRANT para anon/authenticated
--     (só service_role, usado pela Edge Function, acessa).
--   - esocial_audit_log: trilha de auditoria (upload/remoção de
--     certificado, transmissões e consultas de lote). Quem gerencia
--     folha/RH pode LER; só service_role escreve.
--   - esocial_events: colunas de transmissão (erro detalhado,
--     protocolo do lote e quem transmitiu).
--
-- O QUE ESTA MIGRATION NÃO FAZ
--   - Não guarda certificado nem senha em texto puro em lugar
--     nenhum; sem a chave do secret, o conteúdo do cofre é
--     ilegível mesmo com acesso ao banco.
--   - Não transmite nada sozinha: quem assina e transmite é a Edge
--     Function esocial-transmit, e só depois do deploy dela +
--     secret configurado + certificado real enviado pela tela.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Cofre do certificado (só service_role; navegador nunca lê)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.esocial_certificate_vault (
  company_id UUID NOT NULL
    REFERENCES public.companies(id) ON DELETE CASCADE,
  -- 'own' = A1 da própria empresa; 'proxy' = A1 do contador
  -- (procuração eletrônica), conforme transmission_mode (2285).
  slot TEXT NOT NULL CHECK (slot IN ('own', 'proxy')),
  -- Arquivo .pfx/.p12 criptografado (AES-256-GCM, base64) e seu IV
  -- (12 bytes aleatórios, base64). AAD = company_id:slot:file.
  ciphertext_file TEXT NOT NULL,
  iv_file TEXT NOT NULL,
  -- Senha do certificado criptografada (AES-256-GCM, base64) e IV.
  -- AAD = company_id:slot:password.
  ciphertext_password TEXT NOT NULL,
  iv_password TEXT NOT NULL,
  -- Metadados (não são segredo; espelhados para a tela via função).
  file_name TEXT,
  file_size BIGINT CHECK (file_size IS NULL OR file_size >= 0),
  holder TEXT,
  expires_at DATE,
  -- SHA-256 (hex) do certificado X.509, para identificar qual
  -- certificado está no cofre sem expor o arquivo.
  fingerprint TEXT,
  uploaded_by UUID,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, slot)
);
COMMENT ON TABLE public.esocial_certificate_vault IS
  'Cofre do certificado A1 do eSocial (2286). Arquivo e senha criptografados com AES-256-GCM; a chave vive só no secret ESOCIAL_VAULT_KEY da Edge Function esocial-transmit. RLS sem policy e sem grant para anon/authenticated: o navegador nunca lê; só service_role acessa.';
COMMENT ON COLUMN public.esocial_certificate_vault.slot IS
  'own = certificado da própria empresa; proxy = certificado do contador com procuração eletrônica (2285).';
COMMENT ON COLUMN public.esocial_certificate_vault.fingerprint IS
  'SHA-256 hex do certificado X.509 guardado no cofre (identificação, não é segredo).';

-- RLS ligado e NENHUMA policy: authenticated/anon não enxergam nada,
-- nem com grant acidental futuro a policy continua negando.
ALTER TABLE public.esocial_certificate_vault ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.esocial_certificate_vault FROM PUBLIC;
REVOKE ALL ON public.esocial_certificate_vault FROM anon;
REVOKE ALL ON public.esocial_certificate_vault FROM authenticated;
GRANT ALL ON public.esocial_certificate_vault TO service_role;

-- ---------------------------------------------------------------------
-- 2) Auditoria (leitura para quem gerencia folha; escrita só serviço)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.esocial_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL
    REFERENCES public.companies(id) ON DELETE CASCADE,
  actor_id UUID,
  action TEXT NOT NULL,
  -- Detalhe estruturado SEM segredo (nunca senha, arquivo ou chave).
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_esocial_audit_log_company_created
  ON public.esocial_audit_log(company_id, created_at DESC);
COMMENT ON TABLE public.esocial_audit_log IS
  'Auditoria do eSocial (2286): upload/remoção de certificado, transmissões e consultas de lote. Só service_role escreve; quem gerencia folha/RH lê. detail nunca contém senha nem certificado.';

ALTER TABLE public.esocial_audit_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS esocial_audit_log_select ON public.esocial_audit_log;
CREATE POLICY esocial_audit_log_select
  ON public.esocial_audit_log
  FOR SELECT TO authenticated
  USING (public.hr_can_manage_payroll(company_id));
REVOKE ALL ON public.esocial_audit_log FROM PUBLIC;
REVOKE ALL ON public.esocial_audit_log FROM anon;
REVOKE ALL ON public.esocial_audit_log FROM authenticated;
GRANT SELECT ON public.esocial_audit_log TO authenticated;
GRANT ALL ON public.esocial_audit_log TO service_role;

-- ---------------------------------------------------------------------
-- 3) Eventos: resultado da transmissão
-- ---------------------------------------------------------------------
ALTER TABLE public.esocial_events
  ADD COLUMN IF NOT EXISTS transmission_error TEXT,
  ADD COLUMN IF NOT EXISTS batch_protocol TEXT,
  ADD COLUMN IF NOT EXISTS transmitted_by UUID;

COMMENT ON COLUMN public.esocial_events.transmission_error IS
  'Erro detalhado da última tentativa de transmissão (2286). Evento com erro continua validated para poder reenviar.';
COMMENT ON COLUMN public.esocial_events.batch_protocol IS
  'Protocolo do lote (protocoloEnvio) em que o evento foi enviado ao eSocial (2286), para reconsultar o processamento.';
COMMENT ON COLUMN public.esocial_events.transmitted_by IS
  'Usuário que disparou a transmissão que gerou o recibo (2286).';

CREATE INDEX IF NOT EXISTS idx_esocial_events_batch_protocol
  ON public.esocial_events(company_id, batch_protocol)
  WHERE batch_protocol IS NOT NULL;

NOTIFY pgrst, 'reload schema';
