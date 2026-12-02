-- DIAGNOSTIC ONLY. Execute each numbered block separately, in order.
-- No migrations, DML, role changes or application RPC calls.
-- Do not share personal data or credentials. Blocks 9-10 return aggregates only.

-- 1. Environment and existence. STOP if a required application table is absent.
select version() as postgres_version, current_database() as database_name,
       current_user as execution_role, current_setting('server_encoding') as encoding;
select n.nspname as schema_name,c.relname,c.relkind,c.relrowsecurity,c.relforcerowsecurity
from pg_class c join pg_namespace n on n.oid=c.relnamespace
where (n.nspname='public' and c.relname in ('student_courses','student_processes','student_classes','student_exams','user_profiles'))
   or (n.nspname='auth' and c.relname='users')
   or n.nspname in ('siga_academic_private','supabase_migrations')
order by 1,2;

-- 2. Exact columns/types/defaults. STOP before 9-10 if their columns do not exist.
select table_schema,table_name,column_name,data_type,udt_schema,udt_name,
       is_nullable,column_default,is_identity,is_generated
from information_schema.columns
where table_schema='public' and table_name in
 ('student_courses','student_processes','student_classes','student_exams','user_profiles')
order by table_name,ordinal_position;

-- 3. All constraints, including INCOMING foreign keys and cascades.
select c.conrelid::regclass as source_table,c.conname,c.contype,c.convalidated,
       c.condeferrable,c.condeferred,pg_get_constraintdef(c.oid) as definition
from pg_constraint c
where c.conrelid in (to_regclass('public.student_courses'),to_regclass('public.student_processes'),to_regclass('public.student_classes'),to_regclass('public.student_exams'))
   or c.confrelid in (to_regclass('public.student_courses'),to_regclass('public.student_processes'),to_regclass('public.student_classes'),to_regclass('public.student_exams'))
order by 1,2;

-- 4. Unique, partial and expression indexes, including validity.
select i.indrelid::regclass as table_name,i.indexrelid::regclass as index_name,
       i.indisunique,i.indisprimary,i.indisvalid,i.indisready,pg_get_indexdef(i.indexrelid) as definition
from pg_index i where i.indrelid in
 (to_regclass('public.student_courses'),to_regclass('public.student_processes'),to_regclass('public.student_classes'),to_regclass('public.student_exams'))
order by 1,2;

-- 5. Triggers and their implementation. Inspect definitions privately first.
select t.tgrelid::regclass as table_name,t.tgname,t.tgenabled,
       pg_get_triggerdef(t.oid) as trigger_definition,
       t.tgfoid::regprocedure as trigger_function,pg_get_functiondef(t.tgfoid) as function_definition
from pg_trigger t where not t.tgisinternal and t.tgrelid in
 (to_regclass('public.student_courses'),to_regclass('public.student_processes'),to_regclass('public.student_classes'),to_regclass('public.student_exams'))
order by 1,2;

-- 6. RLS and explicit table/column grants. Empty results may reflect visibility.
select schemaname,tablename,policyname,permissive,roles,cmd,qual,with_check
from pg_policies where schemaname='public' and tablename in
 ('student_courses','student_processes','student_classes','student_exams') order by tablename,policyname;
select grantee,table_name,privilege_type,is_grantable from information_schema.table_privileges
where table_schema='public' and table_name in ('student_courses','student_processes','student_classes','student_exams') order by 2,1,3;
select grantee,table_name,column_name,privilege_type from information_schema.column_privileges
where table_schema='public' and table_name in ('student_courses','student_processes','student_classes','student_exams') order by 2,1,3,4;

-- 7. Effective privileges/inheritance: grants alone are insufficient.
select r.rolname,c.oid::regclass as table_name,r.rolsuper,r.rolbypassrls,
 has_table_privilege(r.oid,c.oid,'SELECT') as can_select,
 has_table_privilege(r.oid,c.oid,'INSERT') as can_insert,
 has_table_privilege(r.oid,c.oid,'UPDATE') as can_update,
 has_table_privilege(r.oid,c.oid,'DELETE') as can_delete,
 has_table_privilege(r.oid,c.oid,'TRUNCATE') as can_truncate,
 has_any_column_privilege(r.oid,c.oid,'INSERT') as any_column_insert,
 has_any_column_privilege(r.oid,c.oid,'UPDATE') as any_column_update
from pg_roles r cross join pg_class c
where r.rolname in ('anon','authenticated','service_role') and c.oid in
 (to_regclass('public.student_courses'),to_regclass('public.student_processes'),to_regclass('public.student_classes'),to_regclass('public.student_exams'))
order by 1,2;
select member.rolname as member, parent.rolname as granted_role,m.admin_option
from pg_auth_members m join pg_roles member on member.oid=m.member join pg_roles parent on parent.oid=m.roleid
order by 1,2;

-- 8. Functions/views/publication dependencies and available job/history catalogs.
-- Text search is not a complete inventory of dynamic SQL or external clients.
select n.nspname,p.oid::regprocedure as function_name,p.prosecdef,
 pg_get_userbyid(p.proowner) as owner,p.proconfig,
 pg_get_functiondef(p.oid) as definition
from pg_proc p join pg_namespace n on n.oid=p.pronamespace
where p.prokind='f' and n.nspname not in ('pg_catalog','information_schema')
and (p.proname in ('configure_new_cycle','read_academic_records_v1','save_academic_changes_v1')
 or p.prosrc ~* 'student_(courses|processes|classes|exams)') order by 1,2;
select p.oid::regprocedure as function_name,r.rolname,has_function_privilege(r.oid,p.oid,'EXECUTE') as can_execute
from pg_proc p join pg_namespace n on n.oid=p.pronamespace cross join pg_roles r
where n.nspname='public' and p.proname in ('configure_new_cycle','read_academic_records_v1','save_academic_changes_v1')
and r.rolname in ('anon','authenticated','service_role') order by 1,2;
select schemaname,viewname,definition from pg_views where schemaname not in ('pg_catalog','information_schema')
and definition ~* 'student_(courses|processes|classes|exams)';
select pubname,schemaname,tablename from pg_publication_tables where schemaname='public'
and tablename in ('student_courses','student_processes','student_classes','student_exams');
select table_schema,table_name from information_schema.tables
where table_schema in ('cron','supabase_migrations') or
 (table_schema not in ('pg_catalog','information_schema') and table_name ~* '(audit|history|historial|archive|backup)') order by 1,2;

-- 9. Aggregate baseline. Only after blocks 1-2 confirm these tables/columns.
select 'student_courses' as table_name,count(*) as rows,count(distinct user_id) as users,
 count(*) filter(where id is null) as missing_id,count(*) filter(where user_id is null) as missing_user from public.student_courses
union all select 'student_processes',count(*),count(distinct user_id),count(*) filter(where id is null),count(*) filter(where user_id is null) from public.student_processes
union all select 'student_classes',count(*),count(distinct user_id),count(*) filter(where id is null),count(*) filter(where user_id is null) from public.student_classes;
with exact_groups as (
 select user_id,materia,semestre,count(*) as n from public.student_courses group by user_id,materia,semestre having count(*)>1
), normalized_groups as (
 select user_id,lower(regexp_replace(regexp_replace(normalize(btrim(coalesce(materia,'')),NFD),U&'[\0300-\036f]','','g'),'\s+',' ','g')) as name_key,
 count(*) as n from public.student_courses group by 1,2 having count(*)>1
)
select 'exact_name_and_semester' as criterion,count(*) as groups,count(distinct user_id) as users,coalesce(sum(n-1),0) as excess_rows from exact_groups
union all select 'normalized_name_without_semester',count(*),count(distinct user_id),coalesce(sum(n-1),0) from normalized_groups;

-- 10. JSON compatibility, logical references and statistics, not individual grades.
-- Requires process_data JSON or JSONB; UUID auth.users.id must be confirmed in 1.
select jsonb_typeof(process_data::jsonb) as document_type,
 jsonb_typeof(process_data::jsonb->'rows') as rows_type,
 count(*) as records,count(distinct user_id) as users
from public.student_processes group by 1,2 order by 1,2;
select count(*) filter(where process_data->>'id' like '%|%') as old_pipe_ids,
 count(*) filter(where nullif(process_data->>'id','') is null) as missing_logical_ids,
 count(*) filter(where nullif(process_data->>'nombre','') is null) as missing_json_subject
from public.student_processes;
select 'student_courses' as table_name,count(*) as rows_without_user from public.student_courses c
where not exists(select 1 from auth.users u where u.id=c.user_id)
union all select 'student_processes',count(*) from public.student_processes p
where not exists(select 1 from auth.users u where u.id=p.user_id);
select relname,n_tup_ins,n_tup_upd,n_tup_del from pg_stat_user_tables
where schemaname='public' and relname in ('student_courses','student_processes','student_classes','student_exams');
select stats_reset from pg_stat_database where datname=current_database();
