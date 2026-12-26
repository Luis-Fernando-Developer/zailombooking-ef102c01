-- 2353: admissão do colaborador (cadastro != contratado)
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS admission_status TEXT NOT NULL DEFAULT 'admitted'
    CHECK (admission_status IN ('pending_admission','admitted')),
  ADD COLUMN IF NOT EXISTS contract_type TEXT
    CHECK (contract_type IS NULL OR contract_type IN ('indeterminate','fixed_term','temporary','apprentice','internship','intermittent')),
  ADD COLUMN IF NOT EXISTS contract_end_date DATE,
  ADD COLUMN IF NOT EXISTS contract_duration_months INTEGER CHECK (contract_duration_months IS NULL OR contract_duration_months > 0),
  ADD COLUMN IF NOT EXISTS admission_completed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS admission_completed_by UUID;
-- existentes já trabalhavam: ficam admitidos (default). Contrato legado = indeterminado.
UPDATE public.employees SET contract_type='indeterminate'
 WHERE employee_type='fixo' AND contract_type IS NULL;

CREATE OR REPLACE FUNCTION public.hr_valid_cpf(p_cpf TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE d TEXT := regexp_replace(COALESCE(p_cpf,''),'\D','','g'); s INT; i INT; dig INT;
BEGIN
  IF length(d)<>11 OR d ~ '^(\d)\1+$' THEN RETURN false; END IF;
  FOR sz IN 9..10 LOOP
    s:=0; FOR i IN 1..sz LOOP s:=s+substr(d,i,1)::int*(sz+2-i); END LOOP;
    dig:=(s*10)%11; IF dig=10 THEN dig:=0; END IF;
    IF dig<>substr(d,sz+1,1)::int THEN RETURN false; END IF;
  END LOOP; RETURN true;
END $$;

-- CPF do eSocial: válido e único por empresa (fonte única, sem duplicar)
CREATE OR REPLACE FUNCTION public.hr_esocial_cpf_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.cpf IS NOT NULL AND btrim(NEW.cpf)<>'' THEN
    NEW.cpf := regexp_replace(NEW.cpf,'\D','','g');
    IF NOT public.hr_valid_cpf(NEW.cpf) THEN RAISE EXCEPTION 'CPF inválido.'; END IF;
  ELSE NEW.cpf:=NULL; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_esocial_cpf_guard ON public.employee_esocial_data;
CREATE TRIGGER trg_esocial_cpf_guard BEFORE INSERT OR UPDATE OF cpf
  ON public.employee_esocial_data FOR EACH ROW EXECUTE FUNCTION public.hr_esocial_cpf_guard();
CREATE UNIQUE INDEX IF NOT EXISTS uq_esocial_cpf_company
  ON public.employee_esocial_data(company_id, cpf) WHERE cpf IS NOT NULL;

-- Finalizar admissão: exige CPF válido (eSocial), foto+descritor, contrato e data.
CREATE OR REPLACE FUNCTION public.hr_finalize_employee_admission(p_employee_id UUID)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE e public.employees%ROWTYPE; v_cpf TEXT; v_missing TEXT[]:='{}';
BEGIN
  SELECT * INTO e FROM public.employees WHERE id=p_employee_id;
  IF e.id IS NULL THEN RETURN jsonb_build_object('ok',false,'error','employee_not_found'); END IF;
  IF NOT public.hr_time_clock_can_manage(e.company_id) THEN
    RAISE EXCEPTION 'Sem permissão para finalizar a admissão.'; END IF;
  SELECT cpf INTO v_cpf FROM public.employee_esocial_data WHERE employee_id=p_employee_id;
  IF NOT public.hr_valid_cpf(v_cpf) THEN v_missing:=array_append(v_missing,'CPF válido'); END IF;
  IF e.admission_photo_path IS NULL OR NOT EXISTS(
      SELECT 1 FROM public.hr_time_clock_identity WHERE employee_id=p_employee_id AND face_descriptor IS NOT NULL)
    THEN v_missing:=array_append(v_missing,'foto de admissão aprovada'); END IF;
  IF e.admission_date IS NULL THEN v_missing:=array_append(v_missing,'data de admissão'); END IF;
  IF e.contract_type IS NULL THEN v_missing:=array_append(v_missing,'tipo de contrato'); END IF;
  IF e.contract_type IN ('fixed_term','temporary','apprentice','internship')
     AND e.contract_end_date IS NULL AND e.contract_duration_months IS NULL
    THEN v_missing:=array_append(v_missing,'prazo do contrato (fim ou meses)'); END IF;
  IF array_length(v_missing,1) IS NOT NULL THEN
    RETURN jsonb_build_object('ok',false,'error','admission_incomplete','missing',v_missing); END IF;
  UPDATE public.employees SET admission_status='admitted', is_active=true,
    admission_completed_at=now(), admission_completed_by=auth.uid(),
    contract_end_date=COALESCE(contract_end_date,
      CASE WHEN contract_duration_months IS NOT NULL
        THEN (admission_date + (contract_duration_months||' months')::interval)::date END)
   WHERE id=p_employee_id;
  RETURN jsonb_build_object('ok',true);
END $$;
REVOKE EXECUTE ON FUNCTION public.hr_finalize_employee_admission(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hr_finalize_employee_admission(UUID) TO authenticated, service_role;

-- Escala não aceita quem ainda não foi admitido.
CREATE OR REPLACE FUNCTION public.hr_schedule_admission_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM public.employees WHERE id=NEW.employee_id
            AND admission_status='pending_admission') THEN
    RAISE EXCEPTION 'Colaborador ainda em admissão: finalize a admissão antes de escalar.';
  END IF; RETURN NEW;
END $$;
DO $$ BEGIN
  IF to_regclass('public.schedule_entries') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_schedule_admission_guard ON public.schedule_entries;
    CREATE TRIGGER trg_schedule_admission_guard BEFORE INSERT OR UPDATE OF employee_id
      ON public.schedule_entries FOR EACH ROW EXECUTE FUNCTION public.hr_schedule_admission_guard();
  END IF;
END $$;
