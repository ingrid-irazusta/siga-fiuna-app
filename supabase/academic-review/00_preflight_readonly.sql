-- Run manually only in an authorized inspection. No personal data is returned.
select version(), current_setting('server_encoding');
select table_schema,table_name,column_name,data_type,udt_name,is_nullable,column_default
from information_schema.columns where table_schema='public' and table_name in
('student_courses','student_processes','student_classes','student_exams','user_profiles')
order by table_name,ordinal_position;
select conrelid::regclass as relation,conname,pg_get_constraintdef(oid) as definition
from pg_constraint where conrelid in (to_regclass('public.student_courses'),to_regclass('public.student_processes'),to_regclass('public.student_classes'))
or confrelid in (to_regclass('public.student_courses'),to_regclass('public.student_processes'));
select schemaname,tablename,indexname,indexdef from pg_indexes where schemaname='public' and tablename in ('student_courses','student_processes','student_classes');
select tgrelid::regclass as relation,tgname,pg_get_triggerdef(oid),pg_get_functiondef(tgfoid)
from pg_trigger where not tgisinternal and tgrelid in (to_regclass('public.student_courses'),to_regclass('public.student_processes'),to_regclass('public.student_classes'));
select tablename,policyname,roles,cmd,qual,with_check from pg_policies where schemaname='public' and tablename in ('student_courses','student_processes','student_classes');
select grantee,table_name,privilege_type from information_schema.table_privileges where table_schema='public' and table_name in ('student_courses','student_processes','student_classes');
select grantee,table_name,column_name,privilege_type from information_schema.column_privileges where table_schema='public' and table_name in ('student_courses','student_processes','student_classes');
select p.oid::regprocedure,pg_get_functiondef(p.oid) from pg_proc p join pg_namespace n on n.oid=p.pronamespace
where p.prokind='f' and n.nspname not in ('pg_catalog','information_schema')
and (p.proname='configure_new_cycle' or p.prosrc ilike '%student_processes%' or p.prosrc ilike '%student_courses%' or p.prosrc ilike '%student_classes%');
