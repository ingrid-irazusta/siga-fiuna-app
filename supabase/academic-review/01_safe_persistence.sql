-- REVIEW ONLY. Not an automatic migration. Never enables production writes.
-- Requires verified UUID primary keys id, user_id and the existing application columns.
begin;
do $$
declare relation text; relation_id regclass;
begin
 if current_setting('server_encoding') <> 'UTF8' then raise exception 'Se requiere UTF8'; end if;
 foreach relation in array array['student_courses','student_processes','student_classes'] loop
   relation_id:=to_regclass('public.'||relation);
   if relation_id is null then raise exception 'Falta tabla %',relation; end if;
   if (select count(*) from pg_attribute where attrelid=relation_id and attname in ('id','user_id') and atttypid='uuid'::regtype and not attisdropped)<>2 then raise exception 'Identidades incompatibles en %',relation; end if;
   if not exists(select 1 from pg_constraint c join pg_attribute a on a.attrelid=c.conrelid and a.attnum=c.conkey[1] where c.conrelid=relation_id and c.contype='p' and cardinality(c.conkey)=1 and a.attname='id') then raise exception 'Clave primaria id requerida en %',relation; end if;
 end loop;
 if not exists(select 1 from pg_attribute where attrelid='public.student_processes'::regclass and attname='process_data' and atttypid='jsonb'::regtype and not attisdropped) then raise exception 'process_data debe ser JSONB: revisar esquema antes de adaptar'; end if;
end $$;
create schema siga_academic_private;
revoke all on schema siga_academic_private from public, anon, authenticated;
create table siga_academic_private.control(singleton boolean primary key default true check(singleton), writes_enabled boolean not null default false);
insert into siga_academic_private.control values(true,false);
create table siga_academic_private.requests(user_id uuid not null, request_id uuid not null, payload jsonb not null, response jsonb not null, primary key(user_id,request_id));
create table siga_academic_private.history(
  event_id bigint generated always as identity primary key,
  user_id uuid not null, request_id uuid not null, kind text not null, record_id uuid not null,
  before_state jsonb, after_state jsonb not null, recorded_at timestamptz not null default clock_timestamp()
);
create function siga_academic_private.immutable() returns trigger language plpgsql set search_path=pg_catalog as $$
begin raise exception 'Historial inmutable'; end $$;
create trigger immutable_history before update or delete or truncate on siga_academic_private.history for each statement execute function siga_academic_private.immutable();
create trigger immutable_requests before update or delete or truncate on siga_academic_private.requests for each statement execute function siga_academic_private.immutable();
alter table siga_academic_private.history enable row level security;
alter table siga_academic_private.requests enable row level security;
alter table siga_academic_private.control enable row level security;

create function siga_academic_private.name_key(value text) returns text language sql immutable set search_path=pg_catalog as $$
 select lower(regexp_replace(regexp_replace(normalize(btrim(coalesce(value,'')),NFD), U&'[\0300-\036f]','','g'),'\s+',' ','g'))
$$;
create function siga_academic_private.type_key(value text) returns text language sql immutable set search_path=pg_catalog as $$
 select case siga_academic_private.name_key(value) when 'teoria' then 't' when 'teo' then 't' when 'practica' then 'p' when 'prac' then 'p' when 'laboratorio' then 'lab' else siga_academic_private.name_key(value) end
$$;
create function siga_academic_private.section_key(value text) returns text language sql immutable set search_path=pg_catalog as $$
 select case when siga_academic_private.name_key(value) in ('-','—','–') then '' else siga_academic_private.name_key(value) end
$$;
create function siga_academic_private.valid_rows(value jsonb) returns boolean language plpgsql immutable set search_path=pg_catalog as $$
declare r jsonb; c jsonb;
begin
 if jsonb_typeof(value) is distinct from 'array' then return false; end if;
 for r in select * from jsonb_array_elements(value) loop
   if jsonb_typeof(r) is distinct from 'object' or jsonb_typeof(r->'rid') is distinct from 'string' or jsonb_typeof(r->'label') is distinct from 'string' then return false; end if;
   if jsonb_typeof(r->'peso') is distinct from 'number' or jsonb_typeof(r->'pct') is distinct from 'number' or jsonb_typeof(r->'min') is distinct from 'number' then return false; end if;
   if (r->>'peso')::numeric not between 0 and 999 or (r->>'pct')::numeric not between 0 and 100 or (r->>'min')::numeric not between 0 and 100 then return false; end if;
   if r ? 'children' then
     if jsonb_typeof(r->'children') is distinct from 'array' then return false; end if;
     for c in select * from jsonb_array_elements(r->'children') loop
       if jsonb_typeof(c) is distinct from 'object' or jsonb_typeof(c->'rid') is distinct from 'string' or jsonb_typeof(c->'label') is distinct from 'string' or jsonb_typeof(c->'peso') is distinct from 'number' or jsonb_typeof(c->'pct') is distinct from 'number' then return false; end if;
       if (c->>'peso')::numeric not between 0 and 999 or (c->>'pct')::numeric not between 0 and 100 then return false; end if;
     end loop;
   end if;
 end loop;
 return true;
end $$;

create function public.read_academic_records_v1() returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare u uuid:=auth.uid();
begin
 if u is null then raise exception 'Autenticacion requerida'; end if;
 return jsonb_build_object('user_id',u,'writable',(select writes_enabled from siga_academic_private.control where singleton),
   'courses',coalesce((select jsonb_agg(to_jsonb(c) order by c.id) from public.student_courses c where c.user_id=u),'[]'::jsonb),
   'processes',coalesce((select jsonb_agg(to_jsonb(p) order by p.id) from public.student_processes p where p.user_id=u),'[]'::jsonb));
end $$;

create function public.save_academic_changes_v1(p_request jsonb) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare u uuid:=auth.uid(); rid uuid; op jsonb; d jsonb; old jsonb; saved jsonb; expected jsonb;
 ident uuid; kind text; response jsonb; prior siga_academic_private.requests%rowtype;
 result jsonb:='[]'; enabled boolean; duplicate_id uuid; legacy oid; relation text;
begin
 if u is null then raise exception 'Autenticacion requerida'; end if;
 select writes_enabled into enabled from siga_academic_private.control where singleton for share;
 if enabled is distinct from true then raise exception 'Guardado cerrado por mantenimiento'; end if;
 -- Old clients must be stopped BEFORE enabling this protocol, including PUBLIC grants.
 foreach relation in array array['public.student_courses','public.student_processes','public.student_classes'] loop
   if has_table_privilege('authenticated',relation,'INSERT,UPDATE,DELETE') or has_any_column_privilege('authenticated',relation,'INSERT,UPDATE') then raise exception 'Corte de clientes antiguos pendiente'; end if;
 end loop;
 legacy:=to_regprocedure('public.configure_new_cycle(jsonb,jsonb,text,text,boolean,boolean)');
 if legacy is not null and has_function_privilege('authenticated',legacy,'EXECUTE') then raise exception 'Ciclo destructivo todavia habilitado'; end if;
 perform pg_advisory_xact_lock(hashtextextended(u::text,69421));
 if jsonb_typeof(p_request) is distinct from 'object' or jsonb_typeof(p_request->'changes') is distinct from 'array' then raise exception 'Solicitud invalida'; end if;
 rid:=(p_request->>'request_id')::uuid;
 if rid is null or jsonb_array_length(p_request->'changes') not between 1 and 100 then raise exception 'Solicitud incompleta'; end if;
 select * into prior from siga_academic_private.requests where user_id=u and request_id=rid;
 if found then
   if prior.payload is distinct from p_request then raise exception 'Identificador de solicitud reutilizado'; end if;
   return prior.response;
 end if;
 for op in select * from jsonb_array_elements(p_request->'changes') loop
   kind:=op->>'kind'; ident:=(op->>'id')::uuid; d:=op->'data'; expected:=nullif(op->'expected','null'::jsonb); old:=null; saved:=null;
   if ident is null or jsonb_typeof(d) is distinct from 'object' or not(op ? 'expected') then raise exception 'Operacion incompleta'; end if;
   if kind='course' then
     select to_jsonb(c) into old from public.student_courses c where c.id=ident and c.user_id=u for update;
     if old is distinct from expected then raise exception 'Conflicto de version. Recarga antes de editar.' using errcode='40001'; end if;
     if siga_academic_private.name_key(d->>'materia')='' or jsonb_typeof(d->'tipos') is distinct from 'array' then raise exception 'Materia invalida'; end if;
     if exists(select 1 from jsonb_array_elements(d->'tipos') t where jsonb_typeof(t) <> 'string') then raise exception 'Tipos invalidos'; end if;
     if exists(select 1 from public.student_courses c where c.user_id=u and c.id<>ident and siga_academic_private.name_key(c.materia)=siga_academic_private.name_key(d->>'materia')) then raise exception 'Materia duplicada o ambigua. No se modifico.'; end if;
     if old is null then
       insert into public.student_courses(id,user_id,materia,semestre,firma,tipos)
       values(ident,u,btrim(d->>'materia'),d->>'semestre',d->>'firma',array(select jsonb_array_elements_text(d->'tipos')));
     else
       update public.student_courses set materia=d->>'materia',semestre=d->>'semestre',firma=d->>'firma',tipos=array(select jsonb_array_elements_text(d->'tipos')) where id=ident and user_id=u;
     end if;
     select to_jsonb(c) into saved from public.student_courses c where c.id=ident and c.user_id=u;
   elsif kind='process' then
     select to_jsonb(p) into old from public.student_processes p where p.id=ident and p.user_id=u for update;
     if old is distinct from expected then raise exception 'Conflicto de version. Recarga antes de editar.' using errcode='40001'; end if;
     if not siga_academic_private.valid_rows(d->'rows') or jsonb_typeof(d->'id') is distinct from 'string' or siga_academic_private.name_key(d->>'nombre')='' then raise exception 'Proceso invalido o historico no convertible'; end if;
     if exists(select 1 from public.student_processes p where p.user_id=u and p.id<>ident and (
       p.process_data->>'id'=d->>'id' or (siga_academic_private.name_key(p.process_data->>'nombre')=siga_academic_private.name_key(d->>'nombre') and p.process_data->>'semestre'=d->>'semestre')
     )) then raise exception 'Proceso duplicado o identificacion ambigua'; end if;
     if old is null then
       if (select count(*) from public.student_courses c where c.user_id=u and siga_academic_private.name_key(c.materia)=siga_academic_private.name_key(d->>'nombre'))<>1 then raise exception 'Materia inexistente o ambigua'; end if;
       insert into public.student_processes(id,user_id,materia,process_data,updated_at) values(ident,u,siga_academic_private.name_key(d->>'nombre'),d,clock_timestamp());
     else
       if (d-'rows') is distinct from ((old->'process_data')-'rows') then raise exception 'La identidad y los campos historicos no se reemplazan'; end if;
       if d=old->'process_data' then result:=result||jsonb_build_array(old); continue; end if;
       update public.student_processes set process_data=d,updated_at=clock_timestamp() where id=ident and user_id=u;
     end if;
     select to_jsonb(p) into saved from public.student_processes p where p.id=ident and p.user_id=u;
   elsif kind='class' then
     if expected is not null or siga_academic_private.name_key(d->>'materia')='' or coalesce(d->>'tipo','') not in ('T','P','LAB') or (d->>'day_id')::integer not between 1 and 6 or d->>'day_id' is null then raise exception 'Clase invalida'; end if;
     if d->>'inicio' is null or d->>'fin' is null or (d->>'inicio')::time >= (d->>'fin')::time then raise exception 'Horario invalido'; end if;
     if (select count(*) from public.student_courses c where c.user_id=u and siga_academic_private.name_key(c.materia)=siga_academic_private.name_key(d->>'materia'))<>1 then raise exception 'Materia inexistente o ambigua'; end if;
     select c.id into duplicate_id from public.student_classes c where c.user_id=u
       and siga_academic_private.name_key(c.materia)=siga_academic_private.name_key(d->>'materia')
       and siga_academic_private.type_key(c.tipo)=siga_academic_private.type_key(d->>'tipo') and siga_academic_private.section_key(c.seccion)=siga_academic_private.section_key(d->>'seccion')
       and c.day_id=(d->>'day_id')::integer and c.inicio=(d->>'inicio')::time and c.fin=(d->>'fin')::time order by c.id limit 1;
     if duplicate_id is not null then
       select to_jsonb(c) into saved from public.student_classes c where c.id=duplicate_id;
       result:=result||jsonb_build_array(saved); continue;
     end if;
     insert into public.student_classes(id,user_id,materia,tipo,seccion,day_id,inicio,fin,prof)
       values(ident,u,btrim(d->>'materia'),d->>'tipo',d->>'seccion',(d->>'day_id')::integer,(d->>'inicio')::time,(d->>'fin')::time,d->>'prof');
     select to_jsonb(c) into saved from public.student_classes c where c.id=ident and c.user_id=u;
   else raise exception 'Operacion desconocida'; end if;
   insert into siga_academic_private.history(user_id,request_id,kind,record_id,before_state,after_state) values(u,rid,kind,ident,old,saved);
   result:=result||jsonb_build_array(saved);
 end loop;
 response:=jsonb_build_object('ok',true,'request_id',rid,'rows',result);
 insert into siga_academic_private.requests values(u,rid,p_request,response);
 return response;
end $$;
revoke all on all tables in schema siga_academic_private from public,anon,authenticated;
revoke all on all functions in schema siga_academic_private from public,anon,authenticated;
revoke all on function public.read_academic_records_v1() from public,anon,authenticated;
revoke all on function public.save_academic_changes_v1(jsonb) from public,anon,authenticated;
grant execute on function public.read_academic_records_v1() to authenticated;
grant execute on function public.save_academic_changes_v1(jsonb) to authenticated;
commit;
