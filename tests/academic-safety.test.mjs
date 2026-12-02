import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { PGlite } from '@electric-sql/pglite';

const source=async path=>readFile(new URL(`../${path}`,import.meta.url),'utf8');
const moduleURL=code=>'data:text/javascript;base64,'+Buffer.from(ts.transpileModule(code,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2020}}).outputText).toString('base64');
const notesURL=moduleURL(await source('src/lib/finalNotesModel.ts'));
const originalsURL=moduleURL((await source('src/lib/originalAcademicRead.ts')).replace('"./finalNotesModel"',JSON.stringify(notesURL)));
const repoURL=moduleURL((await source('src/lib/academicPersistence.ts')).replace('"./originalAcademicRead"',JSON.stringify(originalsURL)));
const repo=await import(repoURL);
const model=await import(moduleURL((await source('src/lib/processCompatibility.ts')).replace('"./academicPersistence"',JSON.stringify(repoURL))));
const uid='10000000-0000-0000-0000-000000000001';
const other='10000000-0000-0000-0000-000000000002';
const id=n=>`20000000-0000-0000-0000-${String(n).padStart(12,'0')}`;
const rows=[{rid:'p1',label:'Parcial 1',peso:40,min:50,pct:75,children:[]}];
const legacy={id:'fisica|2',nombre:'Física',semestre:2,withLab:false,rows,unknown:{preserve:true}};
const course={id:id(1),user_id:uid,materia:'Física',semestre:'2',firma:null,tipos:[]};
const process={id:id(10),user_id:uid,materia:'fisica',process_data:legacy};
const request=changes=>({request_id:crypto.randomUUID(),changes});
const cdata=(name='Física')=>({materia:name,semestre:'2',firma:null,tipos:[]});

test('legacy pipe IDs, unknown fields and out-of-course processes survive reconciliation',()=>{
 const result=model.reconcileProcesses([course],[process],()=>[]);
 assert.equal(result.length,1); assert.equal(result[0].originalId,'fisica|2');
 assert.deepEqual(result[0].rows,rows);
 const changed=model.processDataForSave(result[0],[{...rows[0],pct:80}]);
 assert.equal(changed.id,legacy.id); assert.deepEqual(changed.unknown,legacy.unknown);
 assert.deepEqual(model.reconcileProcesses([], [process],()=>[])[0].stored,process);
});
test('duplicates and incompatible historical JSON are retained and read-only',()=>{
 const result=model.reconcileProcesses([course,{...course,id:id(2)}],[process,{...process,id:id(11)}],()=>[]);
 assert.equal(result.length,2); assert.ok(result.every(p=>p.warning));
 assert.notEqual(result[0].id,result[1].id);
 const old={...process,process_data:{...legacy,rows:undefined,scores:{p1:30}}};
 const historical=model.reconcileProcesses([course],[old],()=>[])[0];
 assert.deepEqual(historical.stored,old); assert.ok(historical.warning);
 assert.throws(()=>model.processDataForSave(historical,[]));
 assert.equal(model.processSemester('OPT'),5); assert.equal(model.processSemester('COMPLE'),5);
});
test('course patch includes only modified rows, rejects implicit removal and new duplicates',()=>{
 const draft={id:course.id,materia:'Física',semestre:'2',firma:'',tipos:[]};
 assert.deepEqual(repo.courseChanges([course],[draft]),[]);
 const changes=repo.courseChanges([course],[{...draft,firma:'SI'}]);
 assert.equal(changes.length,1); assert.equal(changes[0].id,course.id); assert.deepEqual(changes[0].expected,course);
 assert.throws(()=>repo.courseChanges([course],[]),/eliminan/);
 assert.throws(()=>repo.courseChanges([course],[draft,{...draft,id:undefined,materia:' FISICA '}]),/duplicada/);
 const spaced={...course,materia:' Física ',semestre:' 2 '};
 const spacedDraft={...draft,materia:' Física ',semestre:' 2 '};
 assert.deepEqual(repo.courseChanges([spaced],[spacedDraft]),[]);
 assert.equal(repo.courseChanges([spaced],[{...spacedDraft,firma:'SI'}])[0].data.materia,' Física ');
 assert.deepEqual(repo.courseChanges([{...course,materia:''}],[{...draft,materia:''}]),[]);
});
test('authentication failures never become empty successful loads',async()=>{
 await assert.rejects(repo.readAcademic({auth:{getUser:async()=>({data:{user:null},error:{message:'offline'}})}},uid),/carga/);
 await assert.rejects(repo.readAcademic({auth:{getUser:async()=>{throw new Error('network');}}},uid),/network/);
});
test('transport retries keep original payload even if draft changes',()=>{
 const a=repo.pendingRequest(null,[{kind:'course',id:id(1),expected:null,data:cdata()}]);
 assert.equal(repo.pendingRequest(a,[{kind:'course',id:id(2),expected:null,data:cdata('Otra')}]),a);
});
test('cycle retains its original RPC; CourseManager and Process have no direct destructive writes',async()=>{
 const code=await source('src/lib/configureNewCycle.ts');
 const body=code.slice(code.indexOf('export async function configureNewCycle('));
 assert.ok(body.includes('supabase.rpc("configure_new_cycle"'));
 for(const file of ['src/components/CourseManager.tsx','src/app/proceso/page.tsx']) {
   const code=await source(file); assert.ok(!code.includes('.delete()')); assert.ok(!code.includes('.insert('));
 }
});

test('SQL transactions, overlapping requests and legacy protection (synthetic PostgreSQL WASM)',async t=>{
 const db=new PGlite();
 try {
   await db.exec(`create role anon; create role authenticated; create schema auth;
     create function auth.uid() returns uuid language sql as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
     grant usage on schema auth to authenticated; grant execute on function auth.uid() to authenticated;
     create table student_courses(id uuid primary key,user_id uuid not null,materia text,semestre text,firma text,tipos text[],extra jsonb);
     create table student_processes(id uuid primary key,user_id uuid not null,materia text,process_data jsonb,updated_at timestamptz,extra jsonb);
     create table student_classes(id uuid primary key,user_id uuid not null,materia text,tipo text,seccion text,day_id integer,inicio time,fin time,prof text);
     create function configure_new_cycle(jsonb,jsonb,text,text,boolean,boolean) returns void language sql as $$select$$;
     grant insert,update,delete on student_courses,student_processes,student_classes to authenticated;`);
   await db.query('insert into student_courses values($1,$2,$3,$4,null,$5,$6)',[course.id,uid,course.materia,'2',[],{keep:true}]);
   await db.query('insert into student_processes values($1,$2,$3,$4,now(),$5)',[process.id,uid,'fisica',legacy,{preserve:'all columns'}]);
   // Eight synthetic owners with existing duplicates: never cleaned or fused.
   for(let n=0;n<8;n++) for(let j=0;j<2;j++) await db.query('insert into student_courses values($1,$2,$3,$4,null,$5,null)',[id(100+n*2+j),`30000000-0000-0000-0000-${String(n+1).padStart(12,'0')}`,'Duplicada','1',[]]);
   const duplicates=(await db.query("select to_jsonb(c) as row from student_courses c where materia='Duplicada' order by id")).rows;
   const phase=async name=>db.exec(await source(`supabase/academic-review/${name}.sql`));
   await phase('01_safe_persistence');
   const auth=async()=>db.exec(`reset role; set request.jwt.claim.sub='${uid}'; set role authenticated`);
   const admin=async()=>db.exec('reset role');
   const save=async q=>(await db.query('select save_academic_changes_v1($1::jsonb) as result',[q])).rows[0].result;
   const read=async()=>(await db.query('select read_academic_records_v1() as result')).rows[0].result;
   await auth();
   await t.test('closed gate and mandatory old-client cutoff',async()=>{
     await assert.rejects(save(request([{kind:'course',id:id(2),expected:null,data:cdata('Nueva')}])),/mantenimiento/);
     await admin(); await db.exec('update siga_academic_private.control set writes_enabled=true'); await auth();
     await assert.rejects(save(request([{kind:'course',id:id(2),expected:null,data:cdata('Nueva')}])),/antiguos/);
     await admin(); await phase('02_legacy_write_cutoff'); await auth();
     await assert.rejects(db.exec('delete from student_processes'),/permission denied/);
     await assert.rejects(db.exec("select configure_new_cycle('[]','[]','x','y',false,false)"),/permission denied/);
   });
   await t.test('two concurrent submissions of same new subject produce one record',async()=>{
     const results=await Promise.allSettled([save(request([{kind:'course',id:id(2),expected:null,data:cdata('Nueva')}])),save(request([{kind:'course',id:id(3),expected:null,data:cdata(' NUEVA ')}]))]);
     assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
     assert.equal((await read()).courses.filter(c=>c.materia==='Nueva').length,1);
   });
   await t.test('two stale edits cannot overwrite each other; stable IDs and unknown columns survive',async()=>{
     const before=(await read()).courses.find(c=>c.id===course.id);
     const results=await Promise.allSettled(['SI','NO'].map(firma=>save(request([{kind:'course',id:course.id,expected:before,data:{...cdata(),firma}}]))));
     assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
     const after=(await read()).courses.find(c=>c.id===course.id); assert.deepEqual(after.extra,before.extra);
   });
   await t.test('lost response after commit is recovered by idempotent retry',async()=>{
     const before=(await read()).processes[0];
     const req=request([{kind:'process',id:before.id,expected:before,data:{...before.process_data,rows:[{...rows[0],pct:80}]}}]);
     let first=true;
     const client={rpc:async(_name,{p_request})=>{const data=await save(p_request);if(first){first=false;throw new Error('connection lost after commit');}return {data,error:null};}};
     await assert.rejects(repo.writeAcademic(client,req),/connection lost/);
     await repo.writeAcademic(client,req);
     const after=(await read()).processes[0]; assert.equal(after.process_data.id,'fisica|2'); assert.deepEqual(after.extra,before.extra);
     await admin(); assert.equal((await db.query('select count(*)::int as n from siga_academic_private.history where request_id=$1',[req.request_id])).rows[0].n,1); await auth();
   });
   await t.test('connection loss before sending leaves data unchanged and retry commits once',async()=>{
     const before=await read();
     const req=request([{kind:'course',id:id(45),expected:null,data:cdata('Conexion')}]);
     await assert.rejects(repo.writeAcademic({rpc:async()=>{throw new Error('offline before send');}},req),/offline/);
     assert.deepEqual(await read(),before);
     await save(req); await save(req);
     assert.equal((await read()).courses.filter(c=>c.id===id(45)).length,1);
   });
   await t.test('unchanged process does not create an update or an audit event',async()=>{
     const before=(await read()).processes[0];
     const req=request([{kind:'process',id:before.id,expected:before,data:before.process_data}]);
     await save(req); assert.deepEqual((await read()).processes[0],before);
     await admin(); assert.equal((await db.query('select count(*)::int as n from siga_academic_private.history where request_id=$1',[req.request_id])).rows[0].n,0); await auth();
   });
   await t.test('later failure rolls back earlier row and audit; another student cannot mutate IDs',async()=>{
     const before=await read();
     await assert.rejects(save(request([{kind:'course',id:id(40),expected:null,data:cdata('Rollback')},{kind:'process',id:before.processes[0].id,expected:null,data:legacy}])));
     assert.deepEqual(await read(),before);
     await admin(); await db.exec(`set request.jwt.claim.sub='${other}'; set role authenticated`);
     await assert.rejects(save(request([{kind:'process',id:before.processes[0].id,expected:before.processes[0],data:legacy}])));
     await auth(); assert.deepEqual(await read(),before);
   });
   await t.test('class submission retries and simultaneous requests do not duplicate schedule',async()=>{
     const data={materia:'Física',tipo:'T',seccion:'A',day_id:1,inicio:'08:00',fin:'09:00',prof:null};
     await Promise.all([save(request([{kind:'class',id:id(50),expected:null,data}])),save(request([{kind:'class',id:id(51),expected:null,data}]))]);
     await admin(); assert.equal((await db.query('select count(*)::int as n from student_classes')).rows[0].n,1); await auth();
   });
   await t.test('legacy duplicate owners remain byte-for-byte unchanged and audit cannot be erased',async()=>{
     await admin(); await db.exec("set request.jwt.claim.sub='30000000-0000-0000-0000-000000000001'; set role authenticated");
     const duplicate=(await read()).courses[0];
     await assert.rejects(save(request([{kind:'course',id:duplicate.id,expected:duplicate,data:{...cdata('Duplicada'),firma:'SI'}}])),/duplicada/);
     await admin(); assert.deepEqual((await db.query("select to_jsonb(c) as row from student_courses c where materia='Duplicada' order by id")).rows,duplicates);
     await assert.rejects(db.exec('delete from siga_academic_private.history'),/inmutable/);
     await auth(); await assert.rejects(db.exec('select * from siga_academic_private.history'),/permission denied/);
   });
 } finally { await db.close(); }
});
