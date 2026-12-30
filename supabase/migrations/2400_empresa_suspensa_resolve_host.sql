-- 2400: empresa suspensa/vencida continua resolvendo pelo subdomínio.
-- Diagnóstico 2026-12-30: a liberação manual da empresa teste venceu de
-- madrugada, o relógio de cobrança suspendeu a assinatura e nenhum link
-- abria mais ("empresa não encontrada"), porque resolve_company_slug_by_host
-- (2256) só resolvia status active/pending_payment e o roteador caía para o
-- slug do hostname, que não é o slug real da empresa.
-- Regra: suspensão barra criação de agendamento e envios (gate público /
-- check_plan_limit), nunca a resolução do endereço, a landing, o login nem
-- o painel — a empresa precisa entrar para gerenciar e pagar a assinatura.
BEGIN;

CREATE OR REPLACE FUNCTION public.resolve_company_slug_by_host(p_host TEXT)
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT c.slug FROM public.companies c
  WHERE (
      (c.booking_subdomain IS NOT NULL
       AND lower(c.booking_subdomain || '.zailom.com') = lower(split_part(p_host, ':', 1)))
      OR
      (c.custom_domain IS NOT NULL
       AND c.custom_domain_status = 'verified'
       AND lower(c.custom_domain) = lower(split_part(p_host, ':', 1)))
    )
  LIMIT 1;
$$;
REVOKE ALL ON FUNCTION public.resolve_company_slug_by_host(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_company_slug_by_host(TEXT) TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
