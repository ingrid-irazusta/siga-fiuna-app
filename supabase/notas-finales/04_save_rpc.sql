-- PHASE 4. Installs the protocol, but the administrative gate stays CLOSED.
begin;
create function public.save_student_notes_v2(p_request jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  v_user uuid := auth.uid(); v_request uuid; v_change jsonb; v_op jsonb;
  v_id uuid; v_revision integer; v_number integer; v_grade smallint;
  v_before jsonb; v_after jsonb; v_result jsonb; v_existing jsonb; v_reason text;
  v_record public.student_note_records%rowtype;
begin
  if v_user is null then raise exception 'Autenticación requerida' using errcode = '28000'; end if;
  -- Lock shared with the pause/activation protocol, held to transaction end.
  perform 1 from siga_notes_private.rollout where singleton for share;
  if not exists (select 1 from siga_notes_private.rollout where singleton
    and verified_at is not null and writes_enabled and origin_policy = 'immutable') then
    raise exception 'Notas Finales está en mantenimiento';
  end if;
  if not exists (select 1 from pg_trigger where tgrelid = 'public.student_notes'::regclass
    and tgname = 'student_notes_frozen_after_cutover' and tgenabled = 'A'
    and tgfoid = 'siga_notes_private.reject_mutation()'::regprocedure) then
    raise exception 'Falta la protección del origen histórico; guardado cerrado';
  end if;
  perform siga_notes_private.assert_source_unchanged(v_user);
  if jsonb_typeof(p_request) is distinct from 'object' then raise exception 'Solicitud inválida'; end if;
  if exists (select 1 from jsonb_object_keys(p_request) k where k not in ('request_id','reason','changes'))
    or jsonb_typeof(p_request->'request_id') is distinct from 'string'
    or jsonb_typeof(p_request->'reason') is distinct from 'string'
    or nullif(btrim(p_request->>'reason'), '') is null
    or jsonb_typeof(p_request->'changes') is distinct from 'array' then
    raise exception 'Solicitud incompleta';
  end if;
  if jsonb_array_length(p_request->'changes') not between 1 and 500 or octet_length(p_request::text) > 1048576 then
    raise exception 'Tamaño de solicitud inválido';
  end if;
  v_request := (p_request->>'request_id')::uuid;
  v_reason := btrim(p_request->>'reason');
  perform pg_advisory_xact_lock(hashtextextended(v_user::text, 2871));
  select payload, result into v_existing, v_result from siga_notes_private.requests
    where user_id = v_user and request_id = v_request;
  if found then
    if v_existing is distinct from p_request then raise exception 'Identificador de solicitud reutilizado'; end if;
    return v_result;
  end if;
  -- Validate all objects before casting identifiers or changing anything.
  for v_change in select value from jsonb_array_elements(p_request->'changes') loop
    if jsonb_typeof(v_change) is distinct from 'object' then raise exception 'Cambio inválido'; end if;
    if exists (select 1 from jsonb_object_keys(v_change) k where k not in ('id','expected_revision','operations','create','optativa_nombre'))
      or jsonb_typeof(v_change->'id') is distinct from 'string'
      or jsonb_typeof(v_change->'expected_revision') is distinct from 'number'
      or coalesce(v_change->>'expected_revision','') !~ '^(0|[1-9][0-9]*)$'
      or jsonb_typeof(v_change->'operations') is distinct from 'array' then
      raise exception 'Cambio incompleto';
    end if;
  end loop;
  if (select count(*) from jsonb_array_elements(p_request->'changes')) <>
     (select count(distinct (value->>'id')::uuid) from jsonb_array_elements(p_request->'changes')) then
    raise exception 'Registro repetido en solicitud';
  end if;

  for v_change in select value from jsonb_array_elements(p_request->'changes') loop
    v_id := (v_change->>'id')::uuid;
    v_revision := (v_change->>'expected_revision')::integer;
    select * into v_record from public.student_note_records where id = v_id and user_id = v_user for update;
    if not found then
      if v_revision <> 0 or jsonb_typeof(v_change->'create') is distinct from 'object' then
        raise exception 'Registro no disponible o versión desactualizada' using errcode = '40001';
      end if;
      if exists (select 1 from jsonb_object_keys(v_change->'create') k where k not in ('materia','optativa_nombre'))
        or jsonb_typeof(v_change->'create'->'materia') is distinct from 'string'
        or nullif(btrim(v_change->'create'->>'materia'), '') is null
        or (v_change->'create'->>'materia') !~ '[^[:space:]]'
        or not (v_change->'create' ? 'optativa_nombre')
        or jsonb_typeof(v_change->'create'->'optativa_nombre') not in ('string','null') then
        raise exception 'Nombre de materia o metadatos inválidos';
      end if;
      if exists (select 1 from public.student_note_records where user_id = v_user
        and lower(regexp_replace(btrim(materia), '[[:space:]]+', ' ', 'g')) =
            lower(regexp_replace(btrim(v_change->'create'->>'materia'), '[[:space:]]+', ' ', 'g'))) then
        raise exception 'Ya existe una materia con nombre equivalente. No se fusionan registros.';
      end if;
      v_before := null;
      insert into public.student_note_records(id,user_id,materia,optativa_nombre)
        values (v_id,v_user,btrim(v_change->'create'->>'materia'),v_change->'create'->>'optativa_nombre');
    else
      if v_change ? 'create' then raise exception 'El registro ya existe'; end if;
      if v_record.revision <> v_revision then raise exception 'Las notas cambiaron. Recargá antes de guardar.' using errcode = '40001'; end if;
      if cardinality(v_record.issues) > 0 then raise exception 'Registro histórico pendiente de revisión; permanece intacto'; end if;
      v_before := siga_notes_private.record_state(v_id);
    end if;
    if v_change ? 'optativa_nombre' then
      if jsonb_typeof(v_change->'optativa_nombre') not in ('string','null') then raise exception 'Optativa inválida'; end if;
      update public.student_note_records set optativa_nombre = v_change->>'optativa_nombre' where id = v_id and user_id = v_user;
    end if;
    for v_op in select value from jsonb_array_elements(v_change->'operations') loop
      if jsonb_typeof(v_op) is distinct from 'object' then raise exception 'Operación inválida'; end if;
      if exists (select 1 from jsonb_object_keys(v_op) k where k not in ('kind','attempt_number','nota'))
        or jsonb_typeof(v_op->'kind') is distinct from 'string'
        or coalesce(v_op->>'kind','') not in ('set','delete')
        or jsonb_typeof(v_op->'attempt_number') is distinct from 'number'
        or coalesce(v_op->>'attempt_number','') !~ '^[1-9][0-9]*$' then raise exception 'Oportunidad incompleta'; end if;
    end loop;
    if (select count(*) from jsonb_array_elements(v_change->'operations')) <>
      (select count(distinct (value->>'attempt_number')::integer) from jsonb_array_elements(v_change->'operations')) then
      raise exception 'Oportunidad repetida';
    end if;
    for v_op in select value from jsonb_array_elements(v_change->'operations') loop
      v_number := (v_op->>'attempt_number')::integer;
      if v_op->>'kind' = 'set' then
        if jsonb_typeof(v_op->'nota') is distinct from 'number' or coalesce(v_op->>'nota','') !~ '^[1-5]$' then raise exception 'Nota inválida'; end if;
        v_grade := (v_op->>'nota')::smallint;
        insert into public.student_note_attempts(note_id,user_id,attempt_number,nota)
          values(v_id,v_user,v_number,v_grade)
        on conflict(note_id,attempt_number) do update set nota = excluded.nota, deleted_at = null, updated_at = now();
      else
        if v_op ? 'nota' then raise exception 'Una eliminación no admite nota'; end if;
        update public.student_note_attempts set deleted_at = now(), updated_at = now()
          where note_id = v_id and user_id = v_user and attempt_number = v_number and deleted_at is null;
        if not found then raise exception 'La oportunidad a eliminar no existe'; end if;
      end if;
    end loop;
    if exists (select 1 from public.student_note_attempts a
      join public.student_note_attempts b on b.note_id = a.note_id and b.attempt_number > a.attempt_number
      where a.note_id = v_id and a.nota >= 2 and a.deleted_at is null and b.deleted_at is null) then
      raise exception 'Hay oportunidades posteriores a una aprobación. No se eliminan automáticamente.';
    end if;
    update public.student_note_records set revision = revision + 1, updated_at = now() where id = v_id and user_id = v_user;
    v_after := siga_notes_private.record_state(v_id);
    insert into siga_notes_private.note_history(user_id,note_id,revision,request_id,before_state,after_state,reason)
      values(v_user,v_id,v_revision+1,v_request,v_before,v_after,v_reason);
  end loop;
  -- student_notes is intentionally NOT a writable projection: policy approval
  -- is a prerequisite to activation. Its full original remains unchanged.
  v_result := jsonb_build_object('ok', true, 'request_id', v_request);
  insert into siga_notes_private.requests values(v_user,v_request,p_request,v_result);
  return v_result;
end $$;
revoke all on function public.save_student_notes_v2(jsonb) from public, anon, authenticated;
grant execute on function public.save_student_notes_v2(jsonb) to authenticated;
commit;
