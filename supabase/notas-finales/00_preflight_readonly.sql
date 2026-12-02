-- READ ONLY. Run against the intended project as an administrator.
-- Do not paste personal rows or individual grades into issue reports.
select current_database(), current_user,
  to_regclass('public.student_note_attempts') as attempts,
  to_regprocedure('public.save_student_note_attempts(jsonb)') as retired_rpc;

select column_name, data_type, udt_name, is_nullable, column_default
from information_schema.columns where table_schema='public' and table_name='student_notes'
order by ordinal_position;
select conname, convalidated, pg_get_constraintdef(oid)
from pg_constraint where conrelid='public.student_notes'::regclass or confrelid='public.student_notes'::regclass;
select indexname,indexdef from pg_indexes where schemaname='public' and tablename='student_notes';
select tgname,tgenabled,pg_get_triggerdef(oid) from pg_trigger
where tgrelid='public.student_notes'::regclass and not tgisinternal;
select evtname,evtevent,evtenabled,evtfoid::regprocedure from pg_event_trigger;
select policyname,roles,cmd,qual,with_check from pg_policies
where schemaname='public' and tablename='student_notes';
select grantee,privilege_type from information_schema.role_table_grants
where table_schema='public' and table_name='student_notes';

select count(*) as records,count(distinct user_id) as users,
  count(*) filter(where materia='') as blank_subjects,
  count(*) filter(where user_id is null or id is null or materia is null) as null_identity
from public.student_notes;
with grades as (
  select user_id,materia,to_jsonb(s)->>('nota'||n) as grade
  from public.student_notes s cross join generate_series(1,6) n
)
select count(*) filter(where grade is not null) as grades,
  count(distinct user_id) filter(where grade is not null) as users_with_grades,
  count(*) filter(where grade is not null and materia='') as unidentified_grades,
  count(*) filter(where grade is not null and grade !~ '^[1-5]$') as invalid_format
from grades;

select count(*) as normalized_collision_groups from (
  select user_id,lower(regexp_replace(btrim(materia),'[[:space:]]+',' ','g'))
  from public.student_notes where btrim(materia)<>''
  group by user_id,lower(regexp_replace(btrim(materia),'[[:space:]]+',' ','g')) having count(*)>1
) conflicts;

-- Full-row fingerprint is an additional comparison, NOT a recoverable backup.
select count(*) as records,
  md5(string_agg(to_jsonb(s)::text,E'\n' order by id)) as full_origin_fingerprint
from public.student_notes s;

-- If auth.users is readable, verify ownership links without exposing identities.
select count(*) as notes_without_auth_user from public.student_notes s
where not exists(select 1 from auth.users u where u.id=s.user_id);
