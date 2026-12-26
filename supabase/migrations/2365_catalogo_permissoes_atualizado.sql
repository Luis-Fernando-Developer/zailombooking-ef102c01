-- 2365: catálogo de permissões atualizado com as funcionalidades novas.
-- Proprietário total (user_has_company_permission); demais só o que foi
-- selecionado individualmente. Sem nível/preset. Quem já tinha a
-- permissão-mãe recebe a filha equivalente (backfill) para não quebrar
-- quem já operava; a partir daí cada uma pode ser tirada separadamente.
BEGIN;

INSERT INTO public.permissions (code, name, description, module, sort_order, is_active) VALUES
 ('queue.view_panel','Ver painel de chamadas','Abrir o painel de chamadas e ver a fila.','queue',1,true),
 ('queue.call_next','Chamar próximo cliente','Chamar o próximo cliente da fila de qualquer profissional.','queue',2,true),
 ('queue.configure_panel','Configurar painel de chamadas','Ligar/desligar painel, som, voz e volume.','queue',3,true),
 ('timeclock.view','Ver ponto da equipe','Ver batidas, espelho e resumos de ponto.','timeclock',1,true),
 ('timeclock.adjust','Ajustar ponto','Corrigir batida esquecida/errada com motivo.','timeclock',2,true),
 ('timeclock.close_period','Fechar período de ponto','Fechar e reabrir o período do ponto.','timeclock',3,true),
 ('timeclock.manage_devices','Gerenciar aparelho do ponto','Ativar aparelho, trocar token e PINs do quiosque.','timeclock',4,true),
 ('esocial.view','Ver eSocial','Ver dados, eventos e retornos do eSocial.','esocial',1,true),
 ('esocial.configure','Configurar eSocial','Dados da empresa, certificado e configurações do eSocial.','esocial',2,true),
 ('esocial.send','Enviar eventos ao eSocial','Enviar admissões e eventos ao governo.','esocial',3,true),
 ('wallet.company_view','Ver carteira da empresa','Ver saldo, reservas e extrato da carteira da empresa.','wallet',1,true),
 ('wallet.company_withdraw','Sacar da carteira da empresa','Solicitar saque PIX do saldo livre da empresa.','wallet',2,true),
 ('wallet.company_configure','Configurar carteira da empresa','KYC, código da carteira e pagamentos online.','wallet',3,true),
 ('payroll.view','Ver folha de pagamento','Ver folhas, cálculos e valores da equipe.','payroll',1,true),
 ('payroll.calculate','Calcular folha','Criar e recalcular folha/adiantamento/13º/rescisão.','payroll',2,true),
 ('payroll.close','Fechar folha','Fechar a folha do mês.','payroll',3,true),
 ('payroll.pay_salaries','Realizar pagamentos (salários)','Pagar salários e adiantamentos pela carteira.','payroll',4,true),
 ('payroll.reopen','Reabrir folha','Reabrir folha já fechada, com motivo.','payroll',5,true),
 ('payslips.view_all','Ver holerites da equipe','Ver holerites de todos os colaboradores.','payroll',6,true),
 ('payslips.release','Liberar holerites','Disponibilizar holerites para os colaboradores.','payroll',7,true),
 ('expenses.view','Ver despesas/contas','Ver contas e despesas da empresa.','expenses',1,true),
 ('expenses.create','Adicionar despesas','Lançar e editar despesas/contas a pagar.','expenses',2,true),
 ('expenses.pay','Pagar despesas','Reservar e marcar despesa como paga.','expenses',3,true),
 ('expenses.delete','Excluir despesas','Excluir/cancelar despesas lançadas.','expenses',4,true),
 ('partners.view','Ver sócios','Ver sócios, cotas e pró-labore.','partners',1,true),
 ('partners.manage','Gerenciar sócios','Cadastrar sócios, cotas e pró-labore.','partners',2,true),
 ('partners.distribute_profit','Distribuir lucro','Fechar o mês e distribuir lucro por cota.','partners',3,true),
 ('leads.view','Ver leads','Ver leads captados na landing.','leads',1,true),
 ('leads.manage','Gerenciar leads','Alterar status e tratar leads.','leads',2,true),
 ('leads.export','Exportar leads','Exportar a lista de leads (CSV).','leads',3,true),
 ('email.configure_provider','Configurar provedor de e-mail','Provedor próprio, cota e excedente de e-mail.','email',1,true),
 ('email.send_campaigns','Enviar campanhas de e-mail','Criar e enviar campanhas para quem aceitou.','email',2,true),
 ('email.manage_triggers','Gerenciar gatilhos de e-mail','Confirmação, lembrete, aniversário e retorno.','email',3,true),
 ('integrations.manage','Gerenciar integrações','Pixel, Analytics, Tag Manager e TikTok por ID.','integrations',1,true),
 ('settings.edit_landing_page','Editar landing page','Personalizar a página pública da empresa.','settings',90,true),
 ('privacy.process_deletion','Processar exclusão de dados (LGPD)','Analisar e anonimizar pedidos de exclusão.','privacy',1,true),
 ('employees.finalize_admission','Finalizar admissão','Concluir admissão e liberar o colaborador.','employees',90,true),
 ('employees.manage_org_structure','Gerenciar estrutura organizacional','Setores, categorias, cargos e funções.','employees',91,true),
 ('employees.manage_salary_categories','Gerenciar base salarial','Categorias e valores base de salário.','employees',92,true),
 ('bookings.checkin_checkout','Registrar chegada e saída','Compareceu, saída e senha de atendimento.','bookings',90,true),
 ('bookings.register_local_payment','Registrar pagamento no local','Dinheiro, cartão ou Pix direto da empresa.','bookings',91,true),
 ('bookings.refund','Estornar pagamento','Estornar cobrança paga pelo cliente.','bookings',92,true),
 ('schedules.generate','Gerar escala','Gerar escala 5x2/12x36 da equipe.','schedules',90,true),
 ('schedules.edit_shifts','Editar escala/turnos','Editar turnos, intervalos e folgas.','schedules',91,true),
 ('requests.configure_approval','Configurar aprovação de solicitações','Escolher quais permissões aprovam cada solicitação.','requests',1,true),
 ('whatsapp.connect_instance','Conectar WhatsApp','Parear número/instância de WhatsApp da empresa.','whatsapp',90,true)
ON CONFLICT (code) DO UPDATE
  SET name=EXCLUDED.name, description=EXCLUDED.description,
      module=EXCLUDED.module, sort_order=EXCLUDED.sort_order, is_active=true;

-- Backfill equivalente: quem já operava pela permissão-mãe não perde acesso.
ALTER TABLE public.employee_permissions DISABLE TRIGGER trg_guard_employee_permission_change; INSERT INTO public.employee_permissions (employee_id, permission_id)
SELECT ep.employee_id, nova.id
FROM public.employee_permissions ep
JOIN public.permissions mae ON mae.id = ep.permission_id
JOIN (VALUES
 ('bookings.view','queue.view_panel'),('bookings.edit','queue.call_next'),
 ('settings.manage','queue.configure_panel'),
 ('hr.view','timeclock.view'),('hr.manage_attendance','timeclock.view'),
 ('hr.manage_attendance','timeclock.adjust'),('hr.manage_attendance','timeclock.close_period'),
 ('hr.manage_employees','timeclock.adjust'),('hr.manage_employees','timeclock.close_period'),
 ('hr.manage_employees','timeclock.manage_devices'),
 ('hr.view','esocial.view'),('hr.manage_employees','esocial.view'),
 ('hr.manage_employees','esocial.configure'),('hr.manage_employees','esocial.send'),
 ('finance.view','wallet.company_view'),('finance.manage','wallet.company_view'),
 ('finance.manage','wallet.company_withdraw'),('finance.manage','wallet.company_configure'),
 ('settings.view_payments','wallet.company_configure'),
 ('hr.manage_payslips','payroll.view'),('hr.manage_payslips','payroll.calculate'),
 ('hr.manage_payslips','payroll.close'),('hr.manage_payslips','payroll.reopen'),
 ('hr.manage_payslips','payslips.view_all'),('hr.manage_payslips','payslips.release'),
 ('hr.manage_employees','payroll.view'),('hr.manage_employees','payroll.calculate'),
 ('hr.manage_employees','payroll.close'),('hr.manage_employees','payroll.reopen'),
 ('hr.manage_employees','payslips.view_all'),('hr.manage_employees','payslips.release'),
 ('finance.manage','payroll.pay_salaries'),
 ('finance.view','expenses.view'),('finance.manage','expenses.view'),
 ('finance.manage','expenses.create'),('finance.manage','expenses.pay'),
 ('finance.manage','expenses.delete'),
 ('finance.view','partners.view'),('finance.manage','partners.view'),
 ('finance.manage','partners.manage'),('finance.manage','partners.distribute_profit'),
 ('marketing.view','leads.view'),('marketing.view','leads.manage'),
 ('marketing.edit','leads.export'),('marketing.create','leads.export'),
 ('settings.manage','email.configure_provider'),
 ('marketing.create','email.send_campaigns'),('marketing.edit','email.send_campaigns'),
 ('marketing.edit','email.manage_triggers'),
 ('settings.manage','integrations.manage'),
 ('settings.view_landing_page','settings.edit_landing_page'),
 ('clients.delete','privacy.process_deletion'),
 ('employees.edit','employees.finalize_admission'),
 ('hr.manage_employees','employees.finalize_admission'),
 ('employees.edit','employees.manage_org_structure'),
 ('hr.manage_employees','employees.manage_org_structure'),
 ('hr.manage_employees','employees.manage_salary_categories'),
 ('bookings.edit','bookings.checkin_checkout'),
 ('bookings.edit','bookings.register_local_payment'),
 ('finance.manage','bookings.refund'),
 ('schedules.view_shifts','schedules.edit_shifts'),
 ('employees.manage_permissions','requests.configure_approval'),
 ('whatsapp.manage','whatsapp.connect_instance')
) AS mapa(mae_code, nova_code) ON mapa.mae_code = mae.code
JOIN public.permissions nova ON nova.code = mapa.nova_code AND nova.is_active
ON CONFLICT DO NOTHING; ALTER TABLE public.employee_permissions ENABLE TRIGGER trg_guard_employee_permission_change;

-- Chamar próximo: permissão própria (profissional do agendamento continua).
CREATE OR REPLACE FUNCTION public.call_panel_assert_caller(p_company UUID, p_employee UUID)
RETURNS UUID LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_self UUID;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Faca login para continuar.'; END IF;
  IF p_employee IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.employees e WHERE e.id = p_employee AND e.company_id = p_company
  ) THEN RAISE EXCEPTION 'Profissional nao encontrado nesta empresa.'; END IF;
  SELECT e.id INTO v_self FROM public.employees e
   WHERE e.company_id = p_company AND e.user_id = auth.uid() AND coalesce(e.is_active, true);
  IF v_self = p_employee
     OR public.service_point_can_manage(p_company)
     OR public.user_has_company_permission(p_company, 'queue.call_next')
     OR public.user_has_company_permission(p_company, 'bookings.edit') THEN
    RETURN p_employee;
  END IF;
  RAISE EXCEPTION 'Sem permissao para chamar clientes deste profissional.';
END $$;
REVOKE ALL ON FUNCTION public.call_panel_assert_caller(UUID, UUID) FROM PUBLIC;

-- Ponto: ajustar/fechar/aparelho com permissão própria.
CREATE OR REPLACE FUNCTION public.hr_time_clock_can_manage(p_company_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.user_has_company_permission(p_company_id, 'timeclock.adjust')
      OR public.user_has_company_permission(p_company_id, 'timeclock.close_period')
      OR public.user_has_company_permission(p_company_id, 'timeclock.manage_devices')
      OR public.user_has_company_permission(p_company_id, 'hr.manage_attendance')
      OR public.user_has_company_permission(p_company_id, 'hr.manage_employees')
      OR public.user_can_admin_company_org(auth.uid(), p_company_id);
$$;
CREATE OR REPLACE FUNCTION public.hr_time_clock_can_view(p_company_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.user_has_company_permission(p_company_id, 'timeclock.view')
      OR public.user_has_company_permission(p_company_id, 'hr.view')
      OR public.hr_time_clock_can_manage(p_company_id);
$$;

-- Folha/holerites: permissões próprias entram no helper central.
CREATE OR REPLACE FUNCTION public.hr_can_manage_payroll(p_company_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.user_can_admin_company_org(auth.uid(), p_company_id)
      OR public.user_has_company_permission(p_company_id, 'payroll.view')
      OR public.user_has_company_permission(p_company_id, 'payroll.calculate')
      OR public.user_has_company_permission(p_company_id, 'payroll.close')
      OR public.user_has_company_permission(p_company_id, 'payroll.pay_salaries')
      OR public.user_has_company_permission(p_company_id, 'payroll.reopen')
      OR public.user_has_company_permission(p_company_id, 'payslips.view_all')
      OR public.user_has_company_permission(p_company_id, 'payslips.release')
      OR public.user_has_company_permission(p_company_id, 'hr.manage_payslips')
      OR public.user_has_company_permission(p_company_id, 'hr.manage_employees');
$$;
GRANT EXECUTE ON FUNCTION public.hr_can_manage_payroll(uuid) TO authenticated;

-- Transições sensíveis da folha exigem a permissão específica.
CREATE OR REPLACE FUNCTION public.payroll_run_permission_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL OR NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
  IF NEW.status = 'published' AND NOT (
       public.user_has_company_permission(NEW.company_id,'payroll.close')
    OR public.user_has_company_permission(NEW.company_id,'payslips.release')) THEN
    RAISE EXCEPTION 'Sem permissão para fechar a folha/liberar holerites.';
  END IF;
  IF NEW.status = 'paid' AND NOT
       public.user_has_company_permission(NEW.company_id,'payroll.pay_salaries') THEN
    RAISE EXCEPTION 'Sem permissão para realizar pagamentos (salários).';
  END IF;
  IF NEW.status = 'reopened' AND NOT
       public.user_has_company_permission(NEW.company_id,'payroll.reopen') THEN
    RAISE EXCEPTION 'Sem permissão para reabrir a folha.';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_payroll_run_permission_guard ON public.payroll_runs;
CREATE TRIGGER trg_payroll_run_permission_guard
BEFORE UPDATE OF status ON public.payroll_runs
FOR EACH ROW EXECUTE FUNCTION public.payroll_run_permission_guard();

CREATE OR REPLACE FUNCTION public.payslip_release_permission_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  IF NEW.status = 'published' AND OLD.status IS DISTINCT FROM 'published' AND NOT (
       public.user_has_company_permission(NEW.company_id,'payslips.release')
    OR public.user_has_company_permission(NEW.company_id,'payroll.close')) THEN
    RAISE EXCEPTION 'Sem permissão para liberar holerites.';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_payslip_release_permission_guard ON public.payslips;
CREATE TRIGGER trg_payslip_release_permission_guard
BEFORE UPDATE OF status ON public.payslips
FOR EACH ROW EXECUTE FUNCTION public.payslip_release_permission_guard();

-- Despesas/contas: ver, adicionar, pagar e excluir separados.
DROP POLICY IF EXISTS "company_bills_finance_select" ON public.company_bills;
CREATE POLICY "company_bills_finance_select" ON public.company_bills
  FOR SELECT TO authenticated
  USING (public.user_has_company_permission(company_id,'expenses.view')
      OR public.user_has_company_permission(company_id,'finance.view'));
DROP POLICY IF EXISTS "company_bills_finance_manage" ON public.company_bills;
DROP POLICY IF EXISTS "company_bills_expenses_insert" ON public.company_bills;
CREATE POLICY "company_bills_expenses_insert" ON public.company_bills
  FOR INSERT TO authenticated
  WITH CHECK (public.user_has_company_permission(company_id,'expenses.create')
      OR public.user_has_company_permission(company_id,'finance.manage'));
DROP POLICY IF EXISTS "company_bills_expenses_update" ON public.company_bills;
CREATE POLICY "company_bills_expenses_update" ON public.company_bills
  FOR UPDATE TO authenticated
  USING (public.user_has_company_permission(company_id,'expenses.create')
      OR public.user_has_company_permission(company_id,'expenses.pay')
      OR public.user_has_company_permission(company_id,'finance.manage'))
  WITH CHECK (public.user_has_company_permission(company_id,'expenses.create')
      OR public.user_has_company_permission(company_id,'expenses.pay')
      OR public.user_has_company_permission(company_id,'finance.manage'));
DROP POLICY IF EXISTS "company_bills_expenses_delete" ON public.company_bills;
CREATE POLICY "company_bills_expenses_delete" ON public.company_bills
  FOR DELETE TO authenticated
  USING (public.user_has_company_permission(company_id,'expenses.delete')
      OR public.user_has_company_permission(company_id,'finance.manage'));

-- Leads e LGPD (só se as tabelas existirem no vivo).
DO $$
BEGIN
  IF to_regclass('public.company_leads') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS company_leads_permissions_select ON public.company_leads';
    EXECUTE 'CREATE POLICY company_leads_permissions_select ON public.company_leads
      FOR SELECT TO authenticated USING (
        public.is_company_owner(company_id)
        OR public.user_has_company_permission(company_id,''leads.view'')
        OR public.user_has_company_permission(company_id,''marketing.view''))';
  END IF;
  IF to_regclass('public.data_deletion_requests') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS data_deletion_permissions_select ON public.data_deletion_requests';
    EXECUTE 'CREATE POLICY data_deletion_permissions_select ON public.data_deletion_requests
      FOR SELECT TO authenticated USING (
        public.is_company_owner(company_id)
        OR public.is_company_owner(company_id)
        OR public.user_has_company_permission(company_id,''privacy.process_deletion'')
        OR public.user_has_company_permission(company_id,''clients.view''))';
  END IF;
  -- Finalizar admissão: pending_admission -> admitted exige a permissão.
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name='employees'
               AND column_name='admission_status') THEN
    EXECUTE $f$CREATE OR REPLACE FUNCTION public.employee_admission_permission_guard()
      RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $b$
      BEGIN
        IF auth.uid() IS NOT NULL
           AND OLD.admission_status = 'pending_admission'
           AND NEW.admission_status = 'admitted'
           AND NOT public.user_has_company_permission(NEW.company_id,'employees.finalize_admission') THEN
          RAISE EXCEPTION 'Sem permissão para finalizar admissão.';
        END IF;
        RETURN NEW;
      END $b$$f$;
    EXECUTE 'DROP TRIGGER IF EXISTS trg_employee_admission_permission_guard ON public.employees';
    EXECUTE 'CREATE TRIGGER trg_employee_admission_permission_guard
      BEFORE UPDATE OF admission_status ON public.employees
      FOR EACH ROW EXECUTE FUNCTION public.employee_admission_permission_guard()';
  END IF;
END $$;

COMMIT;
