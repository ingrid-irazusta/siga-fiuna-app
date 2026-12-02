-- PHASE 1. Explicit administrative execution only, NEVER automatic db push.
-- No copy, no writes enabled, no changes to public.student_notes.
begin;

create schema if not exists siga_notes_private;
revoke all on schema siga_notes_private from public, anon, authenticated;

create table siga_notes_private.rollout (
  singleton boolean primary key default true check (singleton),
  copied_at timestamptz,
  verified_at timestamptz,
  writes_enabled boolean not null default false,
  origin_policy text not null default 'pending' check (origin_policy in ('pending', 'immutable')),
  backup_reference text,
  restore_test_reference text,
  source_rows bigint,
  source_grades bigint,
  check (not writes_enabled or (verified_at is not null and origin_policy = 'immutable'
    and nullif(btrim(backup_reference), '') is not null
    and nullif(btrim(restore_test_reference), '') is not null))
);
insert into siga_notes_private.rollout(singleton) values (true);

-- Full original JSON preserves columns not consumed by the application.
-- IDs are taken from the source, never derived from a subject name.
create table siga_notes_private.legacy_snapshot (
  source_id uuid primary key,
  user_id uuid not null,
  original jsonb not null,
  captured_at timestamptz not null default now()
);
create index legacy_snapshot_owner on siga_notes_private.legacy_snapshot(user_id, source_id);

create table public.student_note_records (
  id uuid primary key,
  user_id uuid not null,
  source_id uuid unique references siga_notes_private.legacy_snapshot(source_id),
  materia text not null,
  optativa_nombre text,
  revision integer not null default 0 check (revision >= 0),
  issues text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id),
  check (source_id is not null or btrim(materia) <> '')
);
create index student_note_records_owner on public.student_note_records(user_id, id);

create table public.student_note_attempts (
  note_id uuid not null,
  user_id uuid not null,
  attempt_number integer not null check (attempt_number > 0),
  nota smallint not null check (nota between 1 and 5),
  deleted_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (note_id, attempt_number),
  foreign key (note_id, user_id) references public.student_note_records(id, user_id)
);

create table siga_notes_private.note_history (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  note_id uuid not null,
  revision integer not null,
  request_id uuid not null,
  before_state jsonb,
  after_state jsonb not null,
  reason text not null check (btrim(reason) <> ''),
  recorded_at timestamptz not null default now(),
  unique(note_id, revision)
);
create table siga_notes_private.requests (
  user_id uuid not null,
  request_id uuid not null,
  payload jsonb not null,
  result jsonb not null,
  primary key(user_id, request_id)
);

create function siga_notes_private.reject_mutation() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'Registro histórico inmutable';
end $$;
create trigger legacy_snapshot_immutable before update or delete or truncate
on siga_notes_private.legacy_snapshot for each statement
execute function siga_notes_private.reject_mutation();
create trigger note_history_immutable before update or delete or truncate
on siga_notes_private.note_history for each statement
execute function siga_notes_private.reject_mutation();

alter table public.student_note_records enable row level security;
alter table public.student_note_attempts enable row level security;
-- No direct client permissions, including SELECT: the read RPC returns one
-- consistent snapshot and avoids silent row truncation through REST pagination.
revoke all on public.student_note_records, public.student_note_attempts from public, anon, authenticated;
create policy notes_owner_read on public.student_note_records for select to authenticated using (user_id = auth.uid());
create policy attempts_owner_read on public.student_note_attempts for select to authenticated using (user_id = auth.uid());
revoke all on all tables in schema siga_notes_private from public, anon, authenticated;
revoke all on all sequences in schema siga_notes_private from public, anon, authenticated;

create function siga_notes_private.record_state(p_id uuid) returns jsonb
language sql stable set search_path = pg_catalog as $$
  select to_jsonb(r) || jsonb_build_object('attempts', coalesce((
    select jsonb_agg(to_jsonb(a) order by a.attempt_number)
    from public.student_note_attempts a where a.note_id = r.id
  ), '[]'::jsonb)) from public.student_note_records r where r.id = p_id
$$;

create function siga_notes_private.assert_source_unchanged(p_user uuid) returns void
language plpgsql set search_path = pg_catalog as $$
begin
  if exists (
    select 1 from (select * from public.student_notes where user_id = p_user) s
    full join (select * from siga_notes_private.legacy_snapshot where user_id = p_user) h on h.source_id = s.id
    where s.id is null or h.source_id is null or to_jsonb(s) is distinct from h.original
  ) then raise exception 'El origen histórico cambió después de la copia. Se requiere revisión; no se oculta el conflicto.'; end if;
end $$;

create function public.read_student_notes_v2() returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare v_user uuid := auth.uid(); v_ready boolean; v_write boolean; v_archive_warning boolean := false;
begin
  if v_user is null then raise exception 'Autenticación requerida' using errcode = '28000'; end if;
  select verified_at is not null, writes_enabled into v_ready, v_write
    from siga_notes_private.rollout where singleton;
  if not v_ready then return jsonb_build_object('available', false, 'writable', false); end if;
  -- Never substitute the archive for live data. An archive incident closes
  -- writes, but leaves the independently stored current grades readable.
  begin
    perform siga_notes_private.assert_source_unchanged(v_user);
  exception when others then
    v_archive_warning := true;
    v_write := false;
  end;
  return jsonb_build_object('available', true, 'writable', v_write,
    'user_id', v_user, 'archive_warning', v_archive_warning,
    'records', coalesce((select jsonb_agg(jsonb_build_object(
      'id', r.id, 'materia', r.materia, 'optativa_nombre', r.optativa_nombre,
      'revision', r.revision, 'issues', r.issues,
      'attempts', coalesce((select jsonb_agg(jsonb_build_object(
        'attemptNumber', a.attempt_number, 'nota', a.nota) order by a.attempt_number)
        from public.student_note_attempts a where a.note_id = r.id and a.user_id = v_user and a.deleted_at is null), '[]'::jsonb)
    ) order by r.id) from public.student_note_records r where r.user_id = v_user), '[]'::jsonb));
end $$;

revoke all on all functions in schema siga_notes_private from public, anon, authenticated;
revoke all on function public.read_student_notes_v2() from public, anon, authenticated;
grant execute on function public.read_student_notes_v2() to authenticated;
commit;
