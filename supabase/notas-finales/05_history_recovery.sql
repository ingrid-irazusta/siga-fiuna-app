-- Installs history/recovery only. NEVER enables writes or runs against production
-- as part of application startup. Apply only in a future authorized installation.
begin;
create function siga_notes_private.history_valid(p_id uuid) returns boolean
language sql stable set search_path = pg_catalog as $$
  select not exists (
    select 1 from (
      select revision, row_number() over(order by revision) as expected,
        before_state, lag(after_state) over(order by revision) as previous
      from siga_notes_private.note_history where note_id=p_id
    ) h where revision<>expected or (revision>1 and before_state is distinct from previous)
  ) and not exists (
    select 1 from siga_notes_private.note_history h
    join public.student_note_records r on r.id=h.note_id
    left join siga_notes_private.legacy_snapshot s on s.source_id=r.source_id
    where h.note_id=p_id and h.revision=1 and (
      (r.source_id is null and h.before_state is not null) or
      (r.source_id is not null and (
        h.before_state is null or h.before_state->>'revision' is distinct from '0' or
        h.before_state->>'materia' is distinct from s.original->>'materia' or
        h.before_state->>'optativa_nombre' is distinct from s.original->>'optativa_nombre' or
        exists (
          with expected as (
            select n as number,(s.original->>('nota'||n))::integer as grade
            from generate_series(1,6) n where s.original->>('nota'||n) is not null
          ), actual as (
            select (a->>'attempt_number')::integer as number,(a->>'nota')::integer as grade,
              a->>'deleted_at' as deleted_at from jsonb_array_elements(h.before_state->'attempts') a
          ) select 1 from expected e full join actual a using(number)
            where e.number is null or a.number is null or e.grade is distinct from a.grade or a.deleted_at is not null
        )
      ))
    )
  ) and coalesce((
    select after_state = siga_notes_private.record_state(p_id)
    from siga_notes_private.note_history where note_id=p_id order by revision desc limit 1
  ), (select revision=0 from public.student_note_records where id=p_id))
$$;

create function public.read_student_note_history_v2(p_note_id uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare v_user uuid := auth.uid();
begin
  if v_user is null then raise exception 'Autenticación requerida' using errcode='28000'; end if;
  if not exists(select 1 from public.student_note_records where id=p_note_id and user_id=v_user) then
    raise exception 'Registro no disponible';
  end if;
  return jsonb_build_object('verified', siga_notes_private.history_valid(p_note_id), 'entries', coalesce((
    select jsonb_agg(jsonb_build_object('id',h.id::text,'revision',h.revision,'reason',h.reason,
      'recorded_at',h.recorded_at,'before_state',h.before_state,'after_state',h.after_state)
      order by h.revision desc) from siga_notes_private.note_history h where h.note_id=p_note_id and h.user_id=v_user
  ), '[]'::jsonb));
end $$;

create function public.restore_student_note_change_v2(
  p_history_id bigint, p_expected_revision integer, p_request_id uuid, p_reason text
) returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  v_user uuid := auth.uid(); v_history siga_notes_private.note_history%rowtype;
  v_current public.student_note_records%rowtype; v_ops jsonb; v_change jsonb;
  v_payload jsonb; v_result jsonb; v_reason text;
begin
  if v_user is null then raise exception 'Autenticación requerida' using errcode='28000'; end if;
  if p_history_id is null or p_expected_revision is null or p_request_id is null or nullif(btrim(p_reason),'') is null then
    raise exception 'Recuperación incompleta';
  end if;
  -- Same lock ordering as normal writes and administrative pause.
  perform 1 from siga_notes_private.rollout where singleton for share;
  perform pg_advisory_xact_lock(hashtextextended(v_user::text,2871));
  select * into v_history from siga_notes_private.note_history where id=p_history_id and user_id=v_user;
  if not found then raise exception 'Registro no disponible'; end if;
  if v_history.before_state is null then raise exception 'Un alta no se elimina al recuperar; usá eliminaciones explícitas de notas'; end if;
  v_reason := format('Recuperación del cambio %s: %s',p_history_id,btrim(p_reason));
  -- Deterministic inverse of the selected revision; no arbitrary client state.
  with previous as (
    select (a->>'attempt_number')::integer as n,(a->>'nota')::integer as grade
    from jsonb_array_elements(v_history.before_state->'attempts') a where a->>'deleted_at' is null
  ), after_change as (
    select (a->>'attempt_number')::integer as n,(a->>'nota')::integer as grade
    from jsonb_array_elements(v_history.after_state->'attempts') a where a->>'deleted_at' is null
  ) select coalesce(jsonb_agg(case when p.n is null
      then jsonb_build_object('kind','delete','attempt_number',a.n)
      else jsonb_build_object('kind','set','attempt_number',p.n,'nota',p.grade) end order by coalesce(p.n,a.n)), '[]'::jsonb)
    into v_ops from previous p full join after_change a using(n) where p.grade is distinct from a.grade;
  v_change := jsonb_build_object('id',v_history.note_id,'expected_revision',p_expected_revision,'operations',v_ops);
  if v_history.before_state->'optativa_nombre' is distinct from v_history.after_state->'optativa_nombre' then
    v_change := v_change || jsonb_build_object('optativa_nombre',v_history.before_state->'optativa_nombre');
  end if;
  v_payload := jsonb_build_object('request_id',p_request_id,'reason',v_reason,'changes',jsonb_build_array(v_change));
  -- Retry is delegated to the same idempotency/gate checks as normal saves.
  if exists(select 1 from siga_notes_private.requests where user_id=v_user and request_id=p_request_id) then
    return public.save_student_notes_v2(v_payload);
  end if;
  select * into v_current from public.student_note_records where id=v_history.note_id and user_id=v_user for update;
  if not found or v_current.revision<>p_expected_revision or v_history.revision<>p_expected_revision then
    raise exception 'Solo se recupera el último cambio sobre su revisión vigente. Recargá el historial.' using errcode='40001';
  end if;
  if not siga_notes_private.history_valid(v_history.note_id) then raise exception 'Historial inconsistente. Recuperación bloqueada.'; end if;
  -- The normal writer enforces maintenance, original integrity, exceptions,
  -- revisions, sequence validation and appends a NEW immutable audit entry.
  v_result := public.save_student_notes_v2(v_payload);
  return v_result;
end $$;
revoke all on function siga_notes_private.history_valid(uuid) from public,anon,authenticated;
revoke all on function public.read_student_note_history_v2(uuid) from public,anon,authenticated;
revoke all on function public.restore_student_note_change_v2(bigint,integer,uuid,text) from public,anon,authenticated;
grant execute on function public.read_student_note_history_v2(uuid) to authenticated;
grant execute on function public.restore_student_note_change_v2(bigint,integer,uuid,text) to authenticated;
commit;
