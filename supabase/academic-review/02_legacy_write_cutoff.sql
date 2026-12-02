-- REVIEW ONLY. Requires explicit authorization and dependency inventory.
-- No data changes. Does NOT enable the new writer.
begin;
revoke insert,update,delete,truncate on public.student_courses, public.student_processes, public.student_classes from public,anon,authenticated;
do $$
declare f record;
begin
 for f in select oid::regprocedure as signature from pg_proc where pronamespace='public'::regnamespace and proname='configure_new_cycle' loop
   execute format('revoke execute on function %s from public,anon,authenticated',f.signature);
 end loop;
end $$;
commit;
