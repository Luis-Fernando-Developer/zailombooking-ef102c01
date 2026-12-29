-- 2397: histórico eSocial importado (recibo/protocolo/eventos do sistema anterior)
-- Registra como transmitido com origem 'imported': nunca entra na fila de envio.
begin;

alter table public.esocial_events
  add column if not exists origin text not null default 'booking',
  add column if not exists external_event_id text,
  add column if not exists import_notes text;
do $$ declare c record; begin
  for c in select conname from pg_constraint
    where conrelid='public.esocial_events'::regclass and contype='c'
      and pg_get_constraintdef(oid) ilike '%event_type%' loop
    execute format('alter table public.esocial_events drop constraint %I', c.conname);
  end loop;
end $$;
alter table public.esocial_events add constraint esocial_events_event_type_check
  check (event_type ~ '^S-[0-9]{4}$');
alter table public.esocial_events drop constraint if exists esocial_events_origin_check;
alter table public.esocial_events add constraint esocial_events_origin_check
  check (origin in ('booking','imported'));

create or replace function public.import_esocial_history(p_company uuid, p_rows jsonb, p_dry_run boolean default true)
returns jsonb language plpgsql security definer set search_path=public as $$
declare r jsonb; idx int:=0; errs jsonb:='[]'::jsonb; row_errs text[];
  v_cpf text; v_type text; v_emp uuid; v_ref text; v_date timestamptz;
  v_year int; v_month int; valid int:=0; seen text[]:='{}';
begin
  if not public.hr_can_manage_payroll(p_company) then
    raise exception 'Sem permissão para importar histórico do eSocial nesta empresa.'; end if;
  if p_rows is null or jsonb_typeof(p_rows)<>'array' or jsonb_array_length(p_rows)=0 then
    raise exception 'Nenhuma linha para importar.'; end if;
  if jsonb_array_length(p_rows)>1000 then raise exception 'Importe no máximo 1000 eventos por vez.'; end if;

  for r in select value from jsonb_array_elements(p_rows) loop
    idx:=idx+1; row_errs:='{}';
    v_cpf:=regexp_replace(coalesce(r->>'cpf',''),'\D','','g');
    v_type:=upper(btrim(coalesce(r->>'evento','')));
    if v_type !~ '^S-[0-9]{4}$' then row_errs:=array_append(row_errs,'Evento inválido (ex.: S-2200).'); end if;
    if btrim(coalesce(r->>'recibo',''))='' and btrim(coalesce(r->>'protocolo',''))='' then
      row_errs:=array_append(row_errs,'Informe recibo ou protocolo do lote.'); end if;
    v_emp:=null;
    if v_cpf<>'' then
      select d.employee_id into v_emp from public.employee_esocial_data d
      where d.company_id=p_company and d.cpf=v_cpf limit 1;
      if v_emp is null then row_errs:=array_append(row_errs,'CPF não encontrado — importe/cadastre o funcionário antes.'); end if;
    elsif v_type not in ('S-1000','S-1005','S-1010','S-1020','S-1070','S-1299','S-1300') then
      row_errs:=array_append(row_errs,'CPF obrigatório para evento de funcionário.');
    end if;
    v_year:=null; v_month:=null;
    if btrim(coalesce(r->>'competencia',''))<>'' then
      if (r->>'competencia') ~ '^\d{4}-\d{2}$' then
        v_year:=split_part(r->>'competencia','-',1)::int;
        v_month:=split_part(r->>'competencia','-',2)::int;
        if v_month not between 1 and 12 then row_errs:=array_append(row_errs,'Competência inválida (AAAA-MM).'); end if;
      else row_errs:=array_append(row_errs,'Competência inválida (AAAA-MM).'); end if;
    end if;
    if v_type in ('S-1200','S-1210') and v_year is null then
      row_errs:=array_append(row_errs,'Competência obrigatória para S-1200/S-1210.'); end if;
    v_date:=null;
    if btrim(coalesce(r->>'data_transmissao',''))<>'' then
      begin v_date:=(r->>'data_transmissao')::timestamptz;
      exception when others then row_errs:=array_append(row_errs,'Data de transmissão inválida.'); end;
    end if;
    -- mesma referência que a geração usa: importado bloqueia gerar/enviar de novo
    v_ref:=case
      when v_type='S-1000' then 'S-1000:'||p_company
      when v_type='S-2200' and v_emp is not null then 'S-2200:'||v_emp
      when v_type in ('S-1200','S-1210') and v_emp is not null and v_year is not null
        then v_type||':'||v_year||'-'||v_month||':'||v_emp
      else 'imported:'||v_type||':'||coalesce(nullif(btrim(coalesce(r->>'recibo','')),''),nullif(btrim(coalesce(r->>'id_evento','')),''),nullif(btrim(coalesce(r->>'protocolo','')),''))||':'||coalesce(v_emp::text,'empresa')
    end;
    if v_ref=any(seen) then row_errs:=array_append(row_errs,'Evento duplicado dentro do arquivo.'); end if;
    seen:=array_append(seen,v_ref);
    if array_length(row_errs,1) is null then valid:=valid+1;
    else errs:=errs||jsonb_build_object('linha',idx+1,'evento',v_type,'erros',to_jsonb(row_errs)); end if;
  end loop;

  if p_dry_run or jsonb_array_length(errs)>0 then
    return jsonb_build_object('ok',jsonb_array_length(errs)=0,'total',idx,'validos',valid,'erros',errs,'importados',0);
  end if;

  for r in select value from jsonb_array_elements(p_rows) loop
    v_cpf:=regexp_replace(coalesce(r->>'cpf',''),'\D','','g');
    v_type:=upper(btrim(r->>'evento'));
    select d.employee_id into v_emp from public.employee_esocial_data d
    where d.company_id=p_company and d.cpf=v_cpf limit 1;
    v_year:=case when (r->>'competencia')~'^\d{4}-\d{2}$' then split_part(r->>'competencia','-',1)::int end;
    v_month:=case when (r->>'competencia')~'^\d{4}-\d{2}$' then split_part(r->>'competencia','-',2)::int end;
    v_ref:=case
      when v_type='S-1000' then 'S-1000:'||p_company
      when v_type='S-2200' and v_emp is not null then 'S-2200:'||v_emp
      when v_type in ('S-1200','S-1210') and v_emp is not null and v_year is not null
        then v_type||':'||v_year||'-'||v_month||':'||v_emp
      else 'imported:'||v_type||':'||coalesce(nullif(btrim(coalesce(r->>'recibo','')),''),nullif(btrim(coalesce(r->>'id_evento','')),''),nullif(btrim(coalesce(r->>'protocolo','')),''))||':'||coalesce(v_emp::text,'empresa')
    end;
    insert into public.esocial_events(company_id,employee_id,event_type,competence_year,competence_month,
      reference_key,status,transmitted_at,receipt_number,batch_protocol,origin,external_event_id,import_notes,created_by)
    values(p_company,v_emp,v_type,v_year,v_month,v_ref,'transmitted',
      coalesce(nullif(btrim(coalesce(r->>'data_transmissao','')),'')::timestamptz,now()),
      nullif(btrim(coalesce(r->>'recibo','')),''),
      nullif(btrim(coalesce(r->>'protocolo','')),''),
      'imported',nullif(btrim(coalesce(r->>'id_evento','')),''),
      nullif(btrim(coalesce(r->>'observacao','')),''),auth.uid())
    on conflict(company_id,reference_key) do update set
      status='transmitted', origin='imported',
      receipt_number=coalesce(excluded.receipt_number,public.esocial_events.receipt_number),
      batch_protocol=coalesce(excluded.batch_protocol,public.esocial_events.batch_protocol),
      transmitted_at=coalesce(public.esocial_events.transmitted_at,excluded.transmitted_at),
      external_event_id=coalesce(excluded.external_event_id,public.esocial_events.external_event_id),
      import_notes=coalesce(excluded.import_notes,public.esocial_events.import_notes),
      updated_at=now();
  end loop;
  return jsonb_build_object('ok',true,'total',idx,'validos',valid,'erros','[]'::jsonb,'importados',idx);
end $$;

-- Importação de funcionários: recibo/protocolo do S-2200 na mesma planilha
do $$ begin
  if not exists(select 1 from pg_proc where proname='import_employees_base_2396'
    and pronamespace='public'::regnamespace) then
    alter function public.import_employees(uuid,jsonb,boolean)
      rename to import_employees_base_2396;
  end if;
end $$;
create or replace function public.import_employees(p_company uuid, p_rows jsonb, p_dry_run boolean default true)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v_res jsonb; r jsonb; v_emp uuid;
begin
  v_res:=public.import_employees_base_2396(p_company,p_rows,p_dry_run);
  if p_dry_run or not coalesce((v_res->>'ok')::boolean,false) then return v_res; end if;
  for r in select value from jsonb_array_elements(p_rows) loop
    if btrim(coalesce(r->>'esocial_recibo',''))<>'' or btrim(coalesce(r->>'esocial_protocolo',''))<>'' then
      select d.employee_id into v_emp from public.employee_esocial_data d
      where d.company_id=p_company
        and d.cpf=regexp_replace(coalesce(r->>'cpf',''),'\D','','g') limit 1;
      if v_emp is not null then
        insert into public.esocial_events(company_id,employee_id,event_type,reference_key,status,
          transmitted_at,receipt_number,batch_protocol,origin,created_by)
        values(p_company,v_emp,'S-2200','S-2200:'||v_emp,'transmitted',
          coalesce(nullif(btrim(coalesce(r->>'esocial_data_transmissao','')),'')::timestamptz,now()),
          nullif(btrim(coalesce(r->>'esocial_recibo','')),''),
          nullif(btrim(coalesce(r->>'esocial_protocolo','')),''),'imported',auth.uid())
        on conflict(company_id,reference_key) do update set status='transmitted',origin='imported',
          receipt_number=coalesce(excluded.receipt_number,public.esocial_events.receipt_number),
          batch_protocol=coalesce(excluded.batch_protocol,public.esocial_events.batch_protocol),
          transmitted_at=coalesce(excluded.transmitted_at,public.esocial_events.transmitted_at),updated_at=now();
      end if;
    end if;
  end loop;
  return v_res;
end $$;

revoke all on function public.import_esocial_history(uuid,jsonb,boolean) from public,anon;
revoke all on function public.import_employees_base_2396(uuid,jsonb,boolean) from public,anon,authenticated;
revoke all on function public.import_employees(uuid,jsonb,boolean) from public,anon;
grant execute on function public.import_esocial_history(uuid,jsonb,boolean) to authenticated;
grant execute on function public.import_employees(uuid,jsonb,boolean) to authenticated;
notify pgrst,'reload schema';
commit;
