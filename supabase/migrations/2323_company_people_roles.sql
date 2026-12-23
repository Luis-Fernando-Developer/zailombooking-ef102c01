-- =====================================================================
-- 2323 - Separação empresa/pessoas (desenho de Luis em 2026-12-23).
-- Cadastrar a empresa cria só a empresa: quem cadastra NÃO vira
-- funcionário nem dono por padrão (a credencial de acesso continua
-- existindo para ele entrar e configurar). Depois, adicionando
-- pessoas, define-se quem é cada um: dono/sócio/investidor aqui em
-- company_partners, autônomo/fixo em employees — a mesma pessoa pode
-- acumular papéis (sócio que atende como autônomo, dono que trabalha).
--
-- Dono/sócio/investidor ganha carteira própria pelo mesmo caminho do
-- autônomo: recebedor no Zailom Pay com KYC aprovado e saque PIX para
-- chave do mesmo titular (colunas espelhando a 2314). Investidor lê
-- os próprios fechamentos/itens (painel de métricas dele); o lucro
-- acumulado vem dos itens, então sacar parte não apaga o histórico.
--
-- Empresas existentes não mudam: dono-funcionário atual continua
-- acessando tudo; sócio já cadastrado nasce 'partner' e pode ser
-- marcado dono/investidor na tela. Idempotente; objetos conferidos:
-- company_partners/partner_profit_closings/partner_closing_items
-- (2316), user_has_company_permission (finance.view/finance.manage).
-- Sem NULLS NOT DISTINCT / security_invoker.
-- =====================================================================

-- 1) Papel explícito + carteira do sócio ------------------------------
ALTER TABLE public.company_partners
  ADD COLUMN IF NOT EXISTS partner_kind TEXT NOT NULL DEFAULT 'partner',
  ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS available_for_service BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS zailom_pay_participant_id TEXT,
  ADD COLUMN IF NOT EXISTS zailom_pay_recipient_id TEXT,
  ADD COLUMN IF NOT EXISTS zailom_pay_kyc_status TEXT NOT NULL DEFAULT 'not_registered',
  ADD COLUMN IF NOT EXISTS zailom_pay_kyc_updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS recipient_name TEXT,
  ADD COLUMN IF NOT EXISTS recipient_document TEXT,
  ADD COLUMN IF NOT EXISTS recipient_email TEXT,
  ADD COLUMN IF NOT EXISTS recipient_phone TEXT,
  ADD COLUMN IF NOT EXISTS recipient_type TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'company_partners_kind_check') THEN
    ALTER TABLE public.company_partners
      ADD CONSTRAINT company_partners_kind_check
      CHECK (partner_kind IN ('owner', 'partner', 'investor'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'company_partners_kyc_status_check') THEN
    ALTER TABLE public.company_partners
      ADD CONSTRAINT company_partners_kyc_status_check
      CHECK (zailom_pay_kyc_status IN ('not_registered','pending','under_review','action_required','approved','rejected','suspended'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'company_partners_recipient_type_check') THEN
    ALTER TABLE public.company_partners
      ADD CONSTRAINT company_partners_recipient_type_check
      CHECK (recipient_type IS NULL OR recipient_type IN ('individual','company'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_company_partners_user
  ON public.company_partners (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_company_partners_email
  ON public.company_partners (company_id, lower(email)) WHERE email IS NOT NULL;

COMMENT ON COLUMN public.company_partners.partner_kind IS
  'Papel da pessoa (2323): owner = dono (painel inteiro), partner = sócio com cota, investor = só investidor (lucro e carteira, sem escala/atendimento).';
COMMENT ON COLUMN public.company_partners.available_for_service IS
  'Disponível para realizar serviço (2323). O atendimento em si é o cadastro de autônomo/fixo vinculado em employee_id; isto só marca a intenção no papel de sócio.';
COMMENT ON COLUMN public.company_partners.zailom_pay_kyc_status IS
  'Status do KYC do recebedor sócio/investidor (2323): sem approved não saca. Escrito só pela Edge Function a partir da resposta do Pay.';

-- 2) Vínculo/status KYC só a Edge Function escreve --------------------
CREATE OR REPLACE FUNCTION public.guard_partner_recipient_link()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role text := current_setting('request.jwt.claim.role', true);
BEGIN
  IF v_role IN ('service_role', 'postgres') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.zailom_pay_participant_id IS NOT NULL
       OR NEW.zailom_pay_recipient_id IS NOT NULL
       OR COALESCE(NEW.zailom_pay_kyc_status, 'not_registered') <> 'not_registered' THEN
      RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed';
    END IF;
  ELSIF NEW.zailom_pay_participant_id IS DISTINCT FROM OLD.zailom_pay_participant_id
     OR NEW.zailom_pay_recipient_id IS DISTINCT FROM OLD.zailom_pay_recipient_id
     OR NEW.zailom_pay_kyc_status IS DISTINCT FROM OLD.zailom_pay_kyc_status
     OR NEW.zailom_pay_kyc_updated_at IS DISTINCT FROM OLD.zailom_pay_kyc_updated_at THEN
    RAISE EXCEPTION 'Permission denied: zailom pay recipient link is server-managed';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_guard_partner_recipient_link ON public.company_partners;
CREATE TRIGGER trg_guard_partner_recipient_link
  BEFORE INSERT OR UPDATE ON public.company_partners
  FOR EACH ROW EXECUTE FUNCTION public.guard_partner_recipient_link();

-- 3) Painel do próprio sócio/investidor (leitura do que é dele) -------
-- Identidade: user_id vinculado ou e-mail do login igual ao cadastrado.
DROP POLICY IF EXISTS "partners_self_select" ON public.company_partners;
CREATE POLICY "partners_self_select" ON public.company_partners FOR SELECT TO authenticated
USING (
  user_id = auth.uid()
  OR (email IS NOT NULL AND lower(email) = lower(COALESCE(auth.jwt() ->> 'email', '')))
);

DROP POLICY IF EXISTS "partner_items_self_select" ON public.partner_closing_items;
CREATE POLICY "partner_items_self_select" ON public.partner_closing_items FOR SELECT TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM public.company_partners p
    WHERE p.id = partner_closing_items.partner_id
      AND (p.user_id = auth.uid()
           OR (p.email IS NOT NULL AND lower(p.email) = lower(COALESCE(auth.jwt() ->> 'email', ''))))
  )
);

DROP POLICY IF EXISTS "partner_closings_self_select" ON public.partner_profit_closings;
CREATE POLICY "partner_closings_self_select" ON public.partner_profit_closings FOR SELECT TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM public.partner_closing_items i
    JOIN public.company_partners p ON p.id = i.partner_id
    WHERE i.closing_id = partner_profit_closings.id
      AND (p.user_id = auth.uid()
           OR (p.email IS NOT NULL AND lower(p.email) = lower(COALESCE(auth.jwt() ->> 'email', ''))))
  )
);

NOTIFY pgrst, 'reload schema';
