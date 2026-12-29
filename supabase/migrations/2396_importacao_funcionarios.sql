-- 2396: importação de funcionários (migração de outro sistema)
-- Prévia (dry-run) valida tudo sem gravar; importar é tudo-ou-nada
-- (qualquer erro aborta o lote inteiro) e o lote pode ser desfeito.
begin;

create table if not exists public.employee_import_batches (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  created_by uuid,
  row_count int not null default 0,
  created_at timestamptz not null default now(),
  rolled_back_at timestamptz
);
create table if not exists public.employee_import_items (
  batch_id uuid not null references public.employee_import_batches(id) on delete cascade,
  employee_id uuid not null,
  primary key (batch_id, employee_id)
);
alter table public.employee_import_batches enable row level security;
alter table public.employee_import_items enable row level security;
drop policy if exists employee_import_batches_select on public.employee_import_batches;
create policy employee_import_batches_select on public.employee_import_batches
  for select to authenticated using (public.user_belongs_to_company(auth.uid(), company_id));
drop policy if exists employee_import_items_select on public.employee_import_items;
create policy employee_import_items_select on public.employee_import_items
  for select to authenticated using (exists (
    select 1 from public.employee_import_batches b
    where b.id = batch_id and public.user_belongs_to_company(auth.uid(), b.company_id)));

create or replace function public.can_import_employees(p_company uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select public.user_belongs_to_company(auth.uid(), p_company) and exists (
    select 1 from public.employees e
    where e.company_id = p_company and e.user_id = auth.uid()
      and (e.role = 'owner' or exists (
        select 1 from public.employee_permissions ep
        join public.permissions p on p.id = ep.permission_id
        where ep.employee_id = e.id and p.code = 'employees.edit' and p.is_active))
  );
$$;

create or replace function public.import_employees(p_company uuid, p_rows jsonb, p_dry_run boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r jsonb; idx int := 0; errs jsonb := '[]'::jsonb; row_errs text[];
  v_cpf text; v_email text; v_tipo text; v_group uuid; v_sal numeric;
  v_adm date; v_batch uuid; v_emp uuid; v_name text; v_parts text[];
  seen_cpf text[] := '{}'; seen_email text[] := '{}'; valid int := 0;
begin
  if not public.can_import_employees(p_company) then
    raise exception 'Sem permissão para importar colaboradores nesta empresa.';
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then
    raise exception 'Nenhuma linha para importar.';
  end if;
  if jsonb_array_length(p_rows) > 500 then
    raise exception 'Importe no máximo 500 colaboradores por vez.';
  end if;

  for r in select value from jsonb_array_elements(p_rows) loop
    idx := idx + 1; row_errs := '{}';
    v_name := btrim(coalesce(r->>'nome',''));
    v_cpf := regexp_replace(coalesce(r->>'cpf',''), '\D', '', 'g');
    v_email := lower(btrim(coalesce(r->>'email','')));
    v_tipo := lower(btrim(coalesce(r->>'papel','fixo')));
    if v_tipo in ('autônomo','autonomo') then v_tipo := 'autonomo';
    elsif v_tipo in ('fixo','funcionario','funcionário','clt','') then v_tipo := 'fixo'; end if;

    if v_name = '' then row_errs := array_append(row_errs, 'Nome obrigatório.'); end if;
    if not public.hr_valid_cpf(v_cpf) then
      row_errs := array_append(row_errs, 'CPF inválido ou vazio.');
    elsif v_cpf = any(seen_cpf) then
      row_errs := array_append(row_errs, 'CPF duplicado dentro do arquivo.');
    elsif exists (select 1 from public.employee_esocial_data d
                  where d.company_id = p_company and d.cpf = v_cpf) then
      row_errs := array_append(row_errs, 'CPF já cadastrado nesta empresa.');
    end if;
    seen_cpf := array_append(seen_cpf, v_cpf);

    if v_email = '' or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
      row_errs := array_append(row_errs, 'E-mail inválido ou vazio.');
    elsif v_email = any(seen_email) then
      row_errs := array_append(row_errs, 'E-mail duplicado dentro do arquivo.');
    elsif exists (select 1 from public.employees e
                  where e.company_id = p_company and lower(e.email) = v_email) then
      row_errs := array_append(row_errs, 'E-mail já cadastrado nesta empresa.');
    end if;
    seen_email := array_append(seen_email, v_email);

    if v_tipo not in ('fixo','autonomo') then
      row_errs := array_append(row_errs, 'Papel deve ser fixo ou autônomo (sócio/dono cadastra em Sócios).');
    end if;

    v_group := null;
    if btrim(coalesce(r->>'categoria','')) <> '' then
      select id into v_group from public.company_groups
      where company_id = p_company and lower(name) = lower(btrim(r->>'categoria')) limit 1;
      if v_group is null then
        row_errs := array_append(row_errs, 'Categoria "' || btrim(r->>'categoria') || '" não existe — crie antes em Estrutura Organizacional.');
      end if;
    end if;

    v_sal := null;
    if btrim(coalesce(r->>'salario','')) <> '' then
      begin v_sal := (r->>'salario')::numeric;
      exception when others then row_errs := array_append(row_errs, 'Salário inválido.'); end;
      if v_sal is not null and v_sal < 0 then row_errs := array_append(row_errs, 'Salário não pode ser negativo.'); end if;
    end if;

    v_adm := null;
    if btrim(coalesce(r->>'admissao','')) <> '' then
      begin v_adm := (r->>'admissao')::date;
      exception when others then row_errs := array_append(row_errs, 'Data de admissão inválida (use AAAA-MM-DD).'); end;
      if v_adm is not null and v_adm > current_date then
        row_errs := array_append(row_errs, 'Admissão no futuro — confira a data.');
      end if;
    elsif v_tipo = 'fixo' then
      row_errs := array_append(row_errs, 'Data de admissão obrigatória para fixo (veio do outro sistema).');
    end if;

    if lower(btrim(coalesce(r->>'contrato',''))) not in
       ('','indeterminado','determinado','temporario','temporário','aprendiz','estagio','estágio','intermitente') then
      row_errs := array_append(row_errs, 'Contrato inválido (indeterminado, determinado, temporário, aprendiz, estágio ou intermitente).');
    end if;
    if lower(btrim(coalesce(r->>'contrato',''))) in ('determinado','temporario','temporário','aprendiz','estagio','estágio')
       and btrim(coalesce(r->>'contrato_fim','')) = '' then
      row_errs := array_append(row_errs, 'Contrato com prazo precisa da data de fim (contrato_fim).');
    end if;
    if btrim(coalesce(r->>'ferias_gozadas_ate','')) <> '' and v_adm is not null then
      begin
        if (r->>'ferias_gozadas_ate')::date < v_adm then
          row_errs := array_append(row_errs, 'Férias gozadas até antes da admissão — confira.');
        end if;
      exception when others then
        row_errs := array_append(row_errs, 'ferias_gozadas_ate inválida (use AAAA-MM-DD).');
      end;
    end if;
    if btrim(coalesce(r->>'escala','')) not in ('','5x2','12x36') then
      row_errs := array_append(row_errs, 'Escala deve ser 5x2 ou 12x36.');
    end if;
    if btrim(coalesce(r->>'escala','')) <> ''
       and (btrim(coalesce(r->>'entrada','')) = '' or btrim(coalesce(r->>'saida','')) = '') then
      row_errs := array_append(row_errs, 'Escala informada sem entrada/saída.');
    end if;

    if array_length(row_errs,1) is null then valid := valid + 1;
    else errs := errs || jsonb_build_object('linha', idx + 1, 'nome', v_name, 'erros', to_jsonb(row_errs));
    end if;
  end loop;

  if p_dry_run or jsonb_array_length(errs) > 0 then
    return jsonb_build_object('ok', jsonb_array_length(errs) = 0, 'total', idx,
      'validos', valid, 'erros', errs, 'importados', 0, 'batch_id', null);
  end if;

  insert into public.employee_import_batches(company_id, created_by, row_count)
  values (p_company, auth.uid(), idx) returning id into v_batch;

  for r in select value from jsonb_array_elements(p_rows) loop
    v_name := btrim(r->>'nome');
    v_parts := regexp_split_to_array(v_name, '\s+');
    v_tipo := case when lower(btrim(coalesce(r->>'papel',''))) in ('autônomo','autonomo')
                   then 'autonomo' else 'fixo' end;
    select id into v_group from public.company_groups
    where company_id = p_company and lower(name) = lower(btrim(coalesce(r->>'categoria',''))) limit 1;
    insert into public.employees(company_id, name, first_name, last_name, email, phone,
      role, employee_type, is_active, performs_client_service, org_group_id,
      base_salary_override, admission_date, admission_status, contract_type,
      contract_end_date, dependents_count, fgts_balance_reported)
    values (p_company, v_name, v_parts[1],
      case when array_length(v_parts,1) > 1 then v_parts[array_length(v_parts,1)] end,
      lower(btrim(r->>'email')), nullif(btrim(coalesce(r->>'telefone','')),''),
      'employee', v_tipo, true, true, v_group,
      case when v_tipo = 'fixo' and btrim(coalesce(r->>'salario','')) <> ''
           then (r->>'salario')::numeric end,
      case when v_tipo = 'fixo' then (r->>'admissao')::date end,
      -- já era funcionário no outro sistema: entra admitido, sem refazer admissão
      'admitted',
      case when v_tipo = 'fixo' then case lower(btrim(coalesce(r->>'contrato','')))
        when 'determinado' then 'fixed_term' when 'temporario' then 'temporary'
        when 'temporário' then 'temporary' when 'aprendiz' then 'apprentice'
        when 'estagio' then 'internship' when 'estágio' then 'internship'
        when 'intermitente' then 'intermittent' else 'indeterminate' end end,
      nullif(btrim(coalesce(r->>'contrato_fim','')),'')::date,
      coalesce(nullif(btrim(coalesce(r->>'dependentes','')),'')::int, 0),
      nullif(btrim(coalesce(r->>'fgts','')),'')::numeric)
    returning id into v_emp;

    update public.employee_esocial_data
    set cpf = regexp_replace(r->>'cpf','\D','','g'), company_id = p_company,
        pis_nit = nullif(regexp_replace(coalesce(r->>'pis',''),'\D','','g'),''),
        birth_date = nullif(btrim(coalesce(r->>'nascimento','')),'')::date
    where employee_id = v_emp;
    if not found then
      insert into public.employee_esocial_data(company_id, employee_id, cpf, pis_nit, birth_date)
      values (p_company, v_emp, regexp_replace(r->>'cpf','\D','','g'),
        nullif(regexp_replace(coalesce(r->>'pis',''),'\D','','g'),''),
        nullif(btrim(coalesce(r->>'nascimento','')),'')::date);
    end if;

    -- Férias já gozadas no sistema anterior: um registro 'taken' por período
    -- aquisitivo quitado, para o saldo não renascer nem cobrar de novo.
    if v_tipo = 'fixo' and btrim(coalesce(r->>'ferias_gozadas_ate','')) <> '' then
      insert into public.employee_vacations(company_id, employee_id,
        acquisition_start, acquisition_end, start_date, end_date, days, status, notes)
      select p_company, v_emp,
        ((r->>'admissao')::date + (n || ' years')::interval)::date,
        ((r->>'admissao')::date + ((n+1) || ' years')::interval - interval '1 day')::date,
        (r->>'ferias_gozadas_ate')::date, (r->>'ferias_gozadas_ate')::date, 30, 'taken',
        'Histórico importado: período quitado no sistema anterior.'
      from generate_series(0, 60) n
      where ((r->>'admissao')::date + ((n+1) || ' years')::interval - interval '1 day')::date
            <= (r->>'ferias_gozadas_ate')::date;
    end if;

    -- Admissão já transmitida ao eSocial pelo sistema anterior: registra o
    -- S-2200 como transmitido para nunca gerar/enviar de novo como novo.
    if lower(btrim(coalesce(r->>'esocial_admissao_enviada',''))) in ('sim','s','true','1') then
      insert into public.esocial_events(company_id, employee_id, event_type,
        reference_key, status, transmitted_at)
      values (p_company, v_emp, 'S-2200', 'S-2200:' || v_emp, 'transmitted', now())
      on conflict (company_id, reference_key) do nothing;
    end if;

    if btrim(coalesce(r->>'escala','')) = '5x2' then
      insert into public.employee_schedules(company_id, employee_id, day_of_week,
        is_working, start_time, end_time, break_start, break_end)
      select p_company, v_emp, d, d between 1 and 5,
        (r->>'entrada')::time, (r->>'saida')::time,
        nullif(btrim(coalesce(r->>'intervalo_inicio','')),'')::time,
        nullif(btrim(coalesce(r->>'intervalo_fim','')),'')::time
      from generate_series(0,6) d;
    elsif btrim(coalesce(r->>'escala','')) = '12x36' then
      -- padrão seg/qua/sex/dom; ajuste fino na prévia da escala do setor
      insert into public.employee_schedules(company_id, employee_id, day_of_week,
        is_working, start_time, end_time, break_start, break_end)
      select p_company, v_emp, d, d in (0,1,3,5),
        (r->>'entrada')::time, (r->>'saida')::time,
        nullif(btrim(coalesce(r->>'intervalo_inicio','')),'')::time,
        nullif(btrim(coalesce(r->>'intervalo_fim','')),'')::time
      from generate_series(0,6) d;
    end if;

    insert into public.employee_import_items(batch_id, employee_id) values (v_batch, v_emp);
  end loop;

  return jsonb_build_object('ok', true, 'total', idx, 'validos', valid,
    'erros', '[]'::jsonb, 'importados', idx, 'batch_id', v_batch);
end $$;

create or replace function public.rollback_employee_import(p_batch uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_company uuid; v_count int;
begin
  select company_id into v_company from public.employee_import_batches
  where id = p_batch and rolled_back_at is null;
  if v_company is null then raise exception 'Lote não encontrado ou já desfeito.'; end if;
  if not public.can_import_employees(v_company) then
    raise exception 'Sem permissão para desfazer esta importação.';
  end if;
  if exists (select 1 from public.bookings b
             join public.employee_import_items i on i.employee_id = b.employee_id
             where i.batch_id = p_batch) then
    raise exception 'Um colaborador do lote já tem agendamento — desfaça manualmente para não apagar histórico.';
  end if;
  delete from public.employee_schedules where employee_id in
    (select employee_id from public.employee_import_items where batch_id = p_batch);
  delete from public.employee_esocial_data where employee_id in
    (select employee_id from public.employee_import_items where batch_id = p_batch);
  delete from public.employee_vacations where employee_id in
    (select employee_id from public.employee_import_items where batch_id = p_batch)
    and notes like 'Histórico importado%';
  delete from public.esocial_events where employee_id in
    (select employee_id from public.employee_import_items where batch_id = p_batch);
  delete from public.employee_services where employee_id in
    (select employee_id from public.employee_import_items where batch_id = p_batch);
  delete from public.employees where id in
    (select employee_id from public.employee_import_items where batch_id = p_batch);
  get diagnostics v_count = row_count;
  update public.employee_import_batches set rolled_back_at = now() where id = p_batch;
  return jsonb_build_object('ok', true, 'removidos', v_count);
end $$;

revoke all on function public.import_employees(uuid,jsonb,boolean) from public, anon;
revoke all on function public.rollback_employee_import(uuid) from public, anon;
grant execute on function public.import_employees(uuid,jsonb,boolean) to authenticated;
grant execute on function public.rollback_employee_import(uuid) to authenticated;

commit;
