-- PHASE 3. Administrative attestation. Still does NOT enable writes.
begin;
lock table public.student_notes in share mode;
lock table public.student_note_records, public.student_note_attempts in share mode;
do $$
begin
  perform 1 from siga_notes_private.rollout where singleton for update;
  if not exists (select 1 from siga_notes_private.rollout where copied_at is not null and not writes_enabled) then
    raise exception 'Fase de copia pendiente o escrituras ya habilitadas';
  end if;
  if exists (
    select 1 from public.student_notes s full join siga_notes_private.legacy_snapshot h on h.source_id = s.id
    where s.id is null or h.source_id is null or to_jsonb(s) is distinct from h.original
  ) then raise exception 'El origen cambió respecto de la copia. Detener y reconciliar sin sobrescribir.'; end if;
  if exists (
    select 1 from siga_notes_private.legacy_snapshot h full join public.student_note_records r on r.source_id = h.source_id
    where h.source_id is null or r.id is null or r.id <> h.source_id or r.user_id <> h.user_id
      or r.materia is distinct from h.original->>'materia'
      or r.optativa_nombre is distinct from h.original->>'optativa_nombre'
      or r.revision <> 0
  ) then raise exception 'Diferencias entre registros y origen'; end if;
  if exists (
    with expected as (
      select h.source_id, h.user_id, n as number, (h.original->>('nota' || n))::smallint as grade
      from siga_notes_private.legacy_snapshot h cross join generate_series(1,6) n
      where h.original->>('nota' || n) is not null
    ) select 1 from expected e full join public.student_note_attempts a
      on a.note_id = e.source_id and a.attempt_number = e.number
    where e.source_id is null or a.note_id is null or a.user_id <> e.user_id
      or a.nota is distinct from e.grade or a.deleted_at is not null
  ) then raise exception 'La copia de oportunidades no es exacta'; end if;
  update siga_notes_private.rollout set verified_at = now() where singleton;
end $$;
commit;
