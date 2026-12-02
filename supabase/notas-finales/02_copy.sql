-- PHASE 2. Review backup/restore evidence and preflight BEFORE this phase.
-- Reads and locks the legacy table; never updates or deletes its rows.
begin;
lock table public.student_notes in share mode;
do $$
begin
  perform 1 from siga_notes_private.rollout where singleton for update;
  if exists (select 1 from siga_notes_private.rollout where copied_at is not null or writes_enabled)
    or exists (select 1 from public.student_note_records)
    or exists (select 1 from siga_notes_private.legacy_snapshot) then
    raise exception 'La copia ya existe o el destino no está vacío. No se reimporta automáticamente.';
  end if;
  if exists (select 1 from public.student_notes where id is null or user_id is null or materia is null) then
    raise exception 'Origen con identidad o materia NULL: requiere revisión, no se descarta.';
  end if;
  if exists (select id from public.student_notes group by id having count(*) > 1) then
    raise exception 'IDs de origen duplicados';
  end if;
  if exists (select 1 from public.student_notes s cross join generate_series(1,6) n
    where to_jsonb(s)->>('nota' || n) is not null
      and to_jsonb(s)->>('nota' || n) !~ '^[1-5]$') then
    raise exception 'Notas fuera del formato entero 1..5: no se convierten ni omiten';
  end if;
end $$;

insert into siga_notes_private.legacy_snapshot(source_id, user_id, original)
select id, user_id, to_jsonb(s) from public.student_notes s;

insert into public.student_note_records(id, user_id, source_id, materia, optativa_nombre)
select id, user_id, id, materia, to_jsonb(s)->>'optativa_nombre' from public.student_notes s;

insert into public.student_note_attempts(note_id, user_id, attempt_number, nota)
select s.id, s.user_id, n, (to_jsonb(s)->>('nota' || n))::smallint
from public.student_notes s cross join generate_series(1,6) n
where to_jsonb(s)->>('nota' || n) is not null;

-- Classify without changing names, numbers, or values. Exceptional records are
-- read-only until an individually authorized resolution workflow is provided.
update public.student_note_records r set issues = array_remove(array[
  case when btrim(r.materia) = '' then 'missing_subject' end,
  case when btrim(r.materia) <> '' and exists (
    select 1 from public.student_note_records other where other.user_id = r.user_id and other.id <> r.id
      and lower(regexp_replace(btrim(other.materia), '[[:space:]]+', ' ', 'g')) =
          lower(regexp_replace(btrim(r.materia), '[[:space:]]+', ' ', 'g'))
  ) then 'ambiguous_subject' end,
  case when exists (select 1 from public.student_note_attempts a
    join public.student_note_attempts b on b.note_id = a.note_id and b.attempt_number > a.attempt_number
    where a.note_id = r.id and a.nota >= 2) then 'historical_sequence' end
], null);

update siga_notes_private.rollout set copied_at = now(),
  source_rows = (select count(*) from public.student_notes),
  source_grades = (select count(*) from public.student_note_attempts)
where singleton;
commit;
