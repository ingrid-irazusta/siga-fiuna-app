import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// In-memory WASM PostgreSQL. Never reads env, credentials, or network endpoints.
const u1='10000000-0000-0000-0000-000000000001', u2='10000000-0000-0000-0000-000000000002';
const id=n=>`20000000-0000-0000-0000-${String(n).padStart(12,'0')}`;
const request=(changes,reason='Prueba sintética')=>({request_id:crypto.randomUUID(),reason,changes});
const set=(n,nota)=>({kind:'set',attempt_number:n,nota});
const change=(n,revision,operations,extra={})=>({id:id(n),expected_revision:revision,operations,...extra});
const phase=async(db,name)=>db.exec(await readFile(new URL(`../supabase/notas-finales/${name}.sql`,import.meta.url),'utf8'));

test('migration and RPC protect synthetic historical data',async t=> {
  const db=new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated;
      create schema auth;
      create function auth.uid() returns uuid language sql as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
      grant usage on schema auth to authenticated;
      grant execute on function auth.uid() to authenticated;
      create table public.student_notes(id uuid primary key,user_id uuid not null,materia text not null,
        nota1 integer,nota2 integer,nota3 integer,nota4 integer,nota5 integer,nota6 integer,
        optativa_nombre text,extra_metadata jsonb,unique(user_id,materia));`);
    const fixtures=[
      [1,u1,'',1,null,null,3,null,null,null], [2,u2,'',null,null,null,null,null,null,null],
      [3,u1,'Física',1,null,null,null,null,null,null], [4,u1,' física ',2,null,null,null,null,null,null],
      [5,u1,'Secuencia',3,null,1,null,null,null,null],
      [6,u1,'Matemática',1,1,1,1,1,1,null],
      [7,u1,'Optativa',null,null,null,null,null,null,'Robótica'],
      [8,u2,'Matemática',1,null,null,null,null,null,null],
      [9,u1,'Incompleta',null,null,1,null,null,null,null],
    ];
    for(const [n,u,name,...values] of fixtures) await db.query(
      'insert into student_notes values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
      [id(n),u,name,...values,{preserve:'exact',synthetic:true}]);
    const original=(await db.query('select to_jsonb(s) as row from student_notes s order by id')).rows;
    await phase(db,'01_structure'); await phase(db,'02_copy'); await phase(db,'03_verify'); await phase(db,'04_save_rpc'); await phase(db,'05_history_recovery');
    const auth=async(user=u1)=>{await db.exec('reset role');await db.query("select set_config('request.jwt.claim.sub',$1,false)",[user]);await db.exec('set role authenticated');};
    const admin=async()=>db.exec('reset role');
    const save=async payload=>db.query('select public.save_student_notes_v2($1::jsonb) as result',[JSON.stringify(payload)]);
    const read=async()=> (await db.query('select public.read_student_notes_v2() as result')).rows[0].result;

    await t.test('copy preserves every row, full metadata, two unidentified grades and original opportunity numbers',async()=> {
      assert.deepEqual((await db.query('select to_jsonb(s) as row from student_notes s order by id')).rows,original);
      const copied=await db.query('select original as row from siga_notes_private.legacy_snapshot order by source_id');
      assert.deepEqual(copied.rows,original);
      assert.equal((await db.query('select count(*)::int as n from student_note_attempts')).rows[0].n,14);
      const issues=(await db.query('select issues from student_note_records where id=$1',[id(1)])).rows[0].issues;
      assert.ok(issues.includes('missing_subject'));
      await auth(); const state=await read(); assert.equal(state.writable,false);
      assert.equal(state.records.find(r=>r.id===id(1)).attempts.length,2);
      assert.equal(state.records.find(r=>r.id===id(9)).attempts[0].attemptNumber,3);
      assert.ok(!state.records.some(r=>r.id===id(8)));
    });
    await t.test('gate, direct permissions and RLS cannot be bypassed by authenticated clients',async()=> {
      await assert.rejects(save(request([change(6,0,[set(7,1)])])),/mantenimiento/);
      await assert.rejects(db.exec(`insert into student_note_attempts values('${id(6)}','${u1}',7,1,null,now())`),/permission denied/);
      await assert.rejects(db.exec('select * from siga_notes_private.legacy_snapshot'),/permission denied/);
      await admin();
      await assert.rejects(db.exec('update siga_notes_private.rollout set writes_enabled=true'),/check constraint/);
      // Synthetic administrative approval only. No production credentials.
      await db.exec(`create trigger student_notes_frozen_after_cutover before insert or update or delete or truncate
        on public.student_notes for each statement execute function siga_notes_private.reject_mutation();
        alter table public.student_notes enable always trigger student_notes_frozen_after_cutover;`);
      await db.exec("update siga_notes_private.rollout set origin_policy='immutable',backup_reference='synthetic backup',restore_test_reference='synthetic restore',writes_enabled=true");
      await auth();
    });
    await t.test('exceptions cannot be changed or arbitrarily assigned',async()=> {
      for(const n of [1,3,4,5]) await assert.rejects(save(request([change(n,0,[set(1,1)])])),/revisión/);
      await assert.rejects(save(request([change(80,0,[],{create:{materia:'',optativa_nombre:null}})])),/inválidos/);
      await assert.rejects(save(request([change(80,0,[],{create:{materia:'\t\n',optativa_nombre:null}})])),/inválidos/);
      await assert.rejects(save(request([change(80,0,[],{create:{materia:' FÍSICA ',optativa_nombre:null}})])),/equivalente/);
    });
    await t.test('more than six opportunities, omission, corrections, explicit tombstones, optativa and idempotent retry',async()=> {
      const first=request([change(6,0,[set(7,1),set(8,1),set(9,1)])]);
      await save(first); await save(first);
      assert.equal((await read()).records.find(r=>r.id===id(6)).attempts.length,9);
      await save(request([change(6,1,[set(9,2)]),change(7,0,[],{optativa_nombre:'Sistemas'})]));
      await save(request([change(6,2,[{kind:'delete',attempt_number:9}])]));
      const state=await read();
      assert.equal(state.records.find(r=>r.id===id(6)).attempts.length,8);
      assert.equal(state.records.find(r=>r.id===id(7)).optativa_nombre,'Sistemas');
      await admin();
      assert.equal((await db.query('select nota,deleted_at from student_note_attempts where note_id=$1 and attempt_number=9',[id(6)])).rows[0].nota,2);
      assert.equal((await db.query('select count(*)::int n from siga_notes_private.note_history')).rows[0].n,4);
      await auth();
    });
    await t.test('concurrent stale revision and cross-user IDs fail without affecting any record',async()=> {
      await assert.rejects(save(request([change(6,1,[set(10,1)])])),/cambiaron/);
      await assert.rejects(save(request([change(8,0,[set(2,1)])])),/no disponible/);
      assert.equal((await read()).records.find(r=>r.id===id(6)).revision,3);
    });
    await t.test('incomplete and malformed payloads cannot clear existing notes',async()=> {
      for(const value of [null,{}, {changes:[]},request([{id:id(6),expected_revision:3}]),request([change(6,3,[{kind:'set',attempt_number:8}])]),request([change(6,3,[set(8,1.5)])]),request([change(6,3,[set(8,1),set(8,2)])])])
        await assert.rejects(save(value));
      assert.equal((await read()).records.find(r=>r.id===id(6)).attempts.length,8);
    });
    await t.test('failure later in a batch rolls back grades, revisions and audit',async()=> {
      await assert.rejects(save(request([change(7,1,[],{optativa_nombre:'NO PERSISTIR'}),change(6,3,[set(1,2)])])),/posteriores/);
      assert.equal((await read()).records.find(r=>r.id===id(7)).optativa_nombre,'Sistemas');
      await admin();
      assert.equal((await db.query('select count(*)::int n from siga_notes_private.note_history')).rows[0].n,4);
      assert.deepEqual((await db.query('select to_jsonb(s) as row from student_notes s order by id')).rows,original);
      await assert.rejects(db.exec('update public.student_notes set materia=materia'),/inmutable/);
      await assert.rejects(db.exec('update siga_notes_private.legacy_snapshot set original=original'),/inmutable/);
      await assert.rejects(db.exec('delete from siga_notes_private.note_history'),/inmutable/);
      await auth(''); await assert.rejects(read(),/Autenticación/);
    });
    await t.test('new records, two owners and RLS reads remain isolated without changing the origin',async()=> {
      await auth(u2);
      await save(request([change(80,0,[set(3,1),set(7,1)],{create:{materia:'Nueva sintética',optativa_nombre:null}})]));
      assert.equal((await read()).records.find(r=>r.id===id(80)).attempts.length,2);
      await auth(u1);
      assert.ok(!(await read()).records.some(r=>r.id===id(80)));
      await admin();
      // Exercise actual RLS separately from privilege denial, then restore ACL.
      await db.exec('grant select on public.student_note_records,public.student_note_attempts to authenticated');
      await auth(u1);
      assert.ok((await db.query('select user_id from public.student_note_records')).rows.every(r=>r.user_id===u1));
      assert.ok((await db.query('select user_id from public.student_note_attempts')).rows.every(r=>r.user_id===u1));
      await admin();
      await db.exec('revoke select on public.student_note_records,public.student_note_attempts from authenticated');
      assert.deepEqual((await db.query('select to_jsonb(s) as row from student_notes s order by id')).rows,original);
    });
    await t.test('audited recovery restores a deleted grade, preserves the source and rejects stale or foreign history', async()=> {
      await auth(u1);
      const history=async(n)=>(await db.query('select public.read_student_note_history_v2($1) as result',[id(n)])).rows[0].result;
      const h=await history(6);
      assert.equal(h.verified,true);
      const last=h.entries[0]; assert.equal(last.revision,3);
      const recoveryId=crypto.randomUUID();
      const restore=()=>db.query('select public.restore_student_note_change_v2($1,$2,$3,$4)',[last.id,3,recoveryId,'Recuperación sintética']);
      await restore(); await restore();
      let state=(await read()).records.find(r=>r.id===id(6));
      assert.equal(state.revision,4); assert.equal(state.attempts.find(a=>a.attemptNumber===9).nota,2);
      assert.equal((await history(6)).verified,true);
      assert.match((await history(6)).entries[0].reason,/Recuperación del cambio/);
      await assert.rejects(db.query('select public.restore_student_note_change_v2($1,$2,$3,$4)',[last.id,4,crypto.randomUUID(),'stale']),/último cambio/);
      // Reverting the recovery re-applies the explicit deletion, not a history rewrite.
      const recovery=(await history(6)).entries[0];
      await db.query('select public.restore_student_note_change_v2($1,$2,$3,$4)',[recovery.id,4,crypto.randomUUID(),'Compensación sintética']);
      assert.ok(!(await read()).records.find(r=>r.id===id(6)).attempts.some(a=>a.attemptNumber===9));
      // Also recover a correction of metadata.
      const opt=(await history(7)).entries[0];
      await db.query('select public.restore_student_note_change_v2($1,$2,$3,$4)',[opt.id,1,crypto.randomUUID(),'Restaurar optativa']);
      assert.equal((await read()).records.find(r=>r.id===id(7)).optativa_nombre,'Robótica');
      await auth(u2);
      await assert.rejects(history(6),/no disponible/);
      await assert.rejects(db.query('select public.restore_student_note_change_v2($1,$2,$3,$4)',[last.id,3,crypto.randomUUID(),'foreign']),/no disponible/);
      await admin();
      assert.deepEqual((await db.query('select to_jsonb(s) as row from student_notes s order by id')).rows,original);
      await db.exec('update siga_notes_private.rollout set writes_enabled=false');
      await auth(u1);
      const latest=(await history(6)).entries[0];
      await assert.rejects(db.query('select public.restore_student_note_change_v2($1,$2,$3,$4)',[latest.id,5,crypto.randomUUID(),'paused']),/mantenimiento/);
    });
  } finally { await db.close(); }
});

test('verification rejects source drift; invalid copy aborts instead of skipping values',async()=> {
  const db=new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create schema auth;
      create function auth.uid() returns uuid language sql as $$ select '${u1}'::uuid $$;
      create table public.student_notes(id uuid primary key,user_id uuid,materia text,nota1 numeric,extra text);
      insert into public.student_notes values('${id(1)}','${u1}','Materia',1.5,'original');`);
    await phase(db,'01_structure');
    await assert.rejects(phase(db,'02_copy'),/formato/); await db.exec('rollback');
    assert.equal((await db.query('select count(*)::int n from siga_notes_private.legacy_snapshot')).rows[0].n,0);
    await db.exec('update student_notes set nota1=1'); // Synthetic fixture correction only.
    await phase(db,'02_copy');
    await db.exec("update student_notes set extra='changed'");
    await assert.rejects(phase(db,'03_verify'),/origen cambió/); await db.exec('rollback');
    assert.equal((await db.query('select verified_at from siga_notes_private.rollout')).rows[0].verified_at,null);
    await db.exec("update student_notes set extra='original'");
    await phase(db,'03_verify');
    await db.exec("update student_notes set extra='changed again'");
    const current=(await db.query('select public.read_student_notes_v2() as state')).rows[0].state;
    assert.equal(current.archive_warning,true);
    assert.equal(current.writable,false);
    assert.equal(current.records[0].attempts[0].nota,1);
  } finally { await db.close(); }
});

test('retired migration fails before creating its unsafe schema', async()=> {
  const db=new PGlite();
  try {
    await assert.rejects(db.exec(await readFile(new URL('../supabase/migrations/20260801120000_create_student_note_attempts.sql',import.meta.url),'utf8')),/retirada/);
    await db.exec('rollback');
    assert.equal((await db.query("select to_regclass('public.student_note_attempts') as name")).rows[0].name,null);
  } finally { await db.close(); }
});
