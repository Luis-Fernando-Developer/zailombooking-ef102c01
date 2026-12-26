-- 2366: Booking fonte única de pessoas/permissões do Zailom Flow.
-- Novas permissões granulares do Flow + estado da sincronização de membros.
BEGIN;

INSERT INTO public.permissions (code, name, description, module, sort_order, is_active) VALUES
 ('chatbot.edit','Editar/publicar bots do Flow','Editar e publicar bots/fluxos no Zailom Flow (papel editor).','chatbot',21,true),
 ('chatbot.manage_instances','Gerenciar instâncias e chaves do Flow','Gerenciar instâncias WhatsApp e chaves de API do Flow (papel admin).','chatbot',22,true)
ON CONFLICT (code) DO UPDATE
  SET name=EXCLUDED.name, description=EXCLUDED.description,
      module=EXCLUDED.module, sort_order=EXCLUDED.sort_order, is_active=true;

-- Quem já gerenciava o chatbot não perde acesso: vira editor; quem já
-- gerenciava WhatsApp/instâncias vira admin no Flow.
ALTER TABLE public.employee_permissions DISABLE TRIGGER trg_guard_employee_permission_change;
INSERT INTO public.employee_permissions (employee_id, permission_id)
SELECT ep.employee_id, nova.id
FROM public.employee_permissions ep
JOIN public.permissions mae ON mae.id = ep.permission_id
JOIN (VALUES
 ('chatbot.manage','chatbot.edit'),
 ('whatsapp.manage','chatbot.manage_instances'),
 ('whatsapp.connect_instance','chatbot.manage_instances')
) AS mapa(mae_code, nova_code) ON mapa.mae_code = mae.code
JOIN public.permissions nova ON nova.code = mapa.nova_code AND nova.is_active
ON CONFLICT DO NOTHING;
ALTER TABLE public.employee_permissions ENABLE TRIGGER trg_guard_employee_permission_change;

ALTER TABLE public.chatbot_integration
  ADD COLUMN IF NOT EXISTS flow_members_synced_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS flow_members_sync_status TEXT,
  ADD COLUMN IF NOT EXISTS flow_members_sync_error TEXT;

-- Estado idempotente por company_id+employee_id (o que o Booking quer no
-- Flow, mesmo quando o Flow ainda não aceitou ou a pessoa está pendente).
CREATE TABLE IF NOT EXISTS public.flow_member_sync_state (
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  email TEXT,
  flow_role TEXT CHECK (flow_role IN ('owner','admin','editor','viewer')),
  active BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('synced','pending_access','revoked','error','pending')),
  last_error TEXT,
  last_synced_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, employee_id)
);
ALTER TABLE public.flow_member_sync_state ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS flow_member_sync_state_select ON public.flow_member_sync_state;
CREATE POLICY flow_member_sync_state_select
  ON public.flow_member_sync_state FOR SELECT TO authenticated
  USING (
    public.user_has_company_permission(company_id, 'settings.view')
    OR public.user_has_company_permission(company_id, 'chatbot.view')
    OR public.user_has_company_permission(company_id, 'chatbot.manage')
  );
-- Escrita só via Edge Function (service_role): sem policy de escrita.

COMMIT;
