-- READ ONLY. Use AFTER phases 1-3, BEFORE accepting any student writes.
select copied_at,verified_at,writes_enabled,origin_policy,source_rows,source_grades,
  backup_reference is not null as backup_documented,
  restore_test_reference is not null as restore_documented
from siga_notes_private.rollout;

select count(*) as origin_differences
from public.student_notes s full join siga_notes_private.legacy_snapshot h on s.id=h.source_id
where s.id is null or h.source_id is null or to_jsonb(s) is distinct from h.original;

select count(*) as original_records,count(distinct user_id) as original_users
from siga_notes_private.legacy_snapshot;
select count(*) as new_records,count(distinct user_id) as new_users from public.student_note_records;
select count(*) as opportunities,count(distinct user_id) as users_with_grades
from public.student_note_attempts where deleted_at is null;
select issue,count(*) as records from public.student_note_records r
cross join unnest(r.issues) issue group by issue;

with expected as (
 select h.source_id,h.user_id,n as number,(h.original->>('nota'||n))::smallint as grade
 from siga_notes_private.legacy_snapshot h cross join generate_series(1,6) n
 where h.original->>('nota'||n) is not null
)
select count(*) as opportunity_differences from expected e
full join public.student_note_attempts a on a.note_id=e.source_id and a.attempt_number=e.number
where e.source_id is null or a.note_id is null or e.user_id<>a.user_id
  or e.grade is distinct from a.nota or a.deleted_at is not null;

select count(*) as unidentified_opportunities from public.student_note_attempts a
join public.student_note_records r on r.id=a.note_id
where r.materia='' and a.deleted_at is null;

select
  has_table_privilege('authenticated','public.student_note_records','INSERT') as direct_record_insert,
  has_table_privilege('authenticated','public.student_note_attempts','UPDATE') as direct_attempt_update,
  has_table_privilege('authenticated','public.student_note_attempts','DELETE') as direct_attempt_delete;
