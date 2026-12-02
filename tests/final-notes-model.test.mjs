import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('../src/lib/finalNotesModel.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 } }).outputText;
const modelUrl = `data:text/javascript;base64,${Buffer.from(js).toString('base64')}`;
const { historicalIssues, attachCurriculum, visibleOpportunities, buildChanges, computeFinalNoteKpis, sameSavedNotes } = await import(modelUrl);
const note = (id, materia, attempts = []) => ({ id, materia, attempts, persisted: true, revision: 0, issues: [], optativaNombre: null });
const a = (attemptNumber, nota) => ({ attemptNumber, nota });

test('blank, similar and out-of-curriculum records stay distinct and visible', () => {
  const rows = attachCurriculum([note('1','', [a(2,1),a(4,3)]), note('2',' Física ', [a(1,2)]), note('3','física'), note('4','Historia', [a(1,1)])], [{materia:'Física',semestre:1}]);
  assert.equal(rows.length,4);
  assert.equal(rows[0].attempts.length,2);
  assert.ok(rows.find(r=>r.id==='1').issues.includes('missing_subject'));
  assert.ok(rows.find(r=>r.id==='2').issues.includes('ambiguous_subject'));
  assert.ok(rows.every(r=>r.semestre===0));
});
test('blocks of three, gaps and historical post-pass opportunities are preserved', () => {
  assert.deepEqual(visibleOpportunities([]),[1,2,3]);
  assert.equal(visibleOpportunities(Array.from({length:6},(_,i)=>a(i+1,1))).length,9);
  assert.deepEqual(visibleOpportunities([a(3,1)]),[1,2,3]);
  assert.deepEqual(visibleOpportunities([a(1,2),a(6,1)]),[1,2,3,4,5,6]);
  assert.ok(historicalIssues([note('1','Historia',[a(1,2),a(6,1)])])[0].issues.includes('historical_sequence'));
});
test('omission of record is not deletion; removing a grade generates explicit delete', () => {
  const old = note('1','Materia',[a(1,1),a(2,1)]);
  assert.deepEqual(buildChanges([old],[],()=> 'new'),[]);
  assert.deepEqual(buildChanges([old],[{...old,attempts:[a(1,1)]}],()=> 'new')[0].operations,[{kind:'delete',attempt_number:2}]);
  assert.deepEqual(buildChanges([old],[{...old,attempts:[a(1,1),a(2,3)]}],()=> 'new')[0].operations,[{kind:'set',attempt_number:2,nota:3}]);
});
test('missing subjects, non-integer grades, renames and silent post-pass truncation are rejected', () => {
  const old=note('1','Materia',[a(1,1),a(2,1)]);
  assert.throws(()=>buildChanges([],[note('x','',[a(1,1)])],()=> 'new'));
  assert.throws(()=>buildChanges([old],[{...old,attempts:[a(1,2),a(2,1)]}],()=> 'new'));
  assert.throws(()=>buildChanges([old],[{...old,attempts:[a(1,1.5)]}],()=> 'new'));
  assert.throws(()=>buildChanges([old],[{...old,materia:'Otra',attempts:[a(1,1)]}],()=> 'new'));
});
test('optativa changes are explicit; drafts receive stable server IDs', () => {
  const old=note('1','Optativa');
  const change=buildChanges([old],[{...old,optativaNombre:'Robótica'}],()=> 'new')[0];
  assert.equal(change.optativa_nombre,'Robótica');
  assert.deepEqual(change.operations,[]);
  const draft={...note('draft','Materia',[a(7,2)]),persisted:false};
  assert.equal(buildChanges([], [draft],()=> 'uuid')[0].id,'uuid');
});
test('Inicio and Notas Finales share all-opportunity KPI rules without merging conflicts', () => {
  const result=computeFinalNoteKpis([note('1','Materia',[a(7,2)]),note('2','',[a(1,4)]),note('3',' Física',[a(1,5)]),note('4','física',[a(1,1)])],['Materia','Física']);
  assert.equal(result.promedioStr,'3,00');
  assert.equal(result.aprobadas,1);
  assert.equal(result.pendientesRevision,3);
  const spelling = computeFinalNoteKpis([note('1','materia',[a(1,2)])],['Materia']);
  assert.equal(spelling.aprobadas,0);
  assert.equal(spelling.pendientesRevision,1);
});

const repoSource = (await readFile(new URL('../src/lib/finalNotesRepository.ts',import.meta.url),'utf8')).replace('"./finalNotesModel"', JSON.stringify(modelUrl));
const repoJs=ts.transpileModule(repoSource,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2020}}).outputText;
const { loadFinalNotes }=await import(`data:text/javascript;base64,${Buffer.from(repoJs).toString('base64')}`);
test('missing, unverified and failed v2 never query the archive, including on a fresh browser', async()=> {
  for (const response of [{error:{code:'PGRST202',message:'read_student_notes_v2 missing'}}, {data:{available:false}}, {error:{code:'42501'}}, {error:{message:'network'}}, {data:null}]) {
    await assert.rejects(loadFinalNotes({rpc:async()=>response,from:()=>assert.fail('Archive queried')},'synthetic'));
  }
});
test('v2 never resurrects deleted notes from legacy on error',async()=> {
  await assert.rejects(loadFinalNotes({rpc:async()=>({error:{code:'42501',message:'permission'}})},'synthetic'));
  const result=await loadFinalNotes({rpc:async()=>({data:{available:true,user_id:'synthetic',writable:false,records:[]}})},'synthetic');
  assert.deepEqual(result.notes,[]);
});

test('archive divergence reports warning but preserves current grades and closes writes',async()=> {
  const result=await loadFinalNotes({rpc:async()=>({data:{available:true,user_id:'synthetic',writable:true,archive_warning:true,records:[{id:'1',materia:'Materia',optativa_nombre:null,revision:2,issues:[],attempts:[a(7,3)]}]}})},'synthetic');
  assert.equal(result.notes[0].attempts[0].nota,3);
  assert.equal(result.archiveWarning,true); assert.equal(result.writable,false);
  await assert.rejects(loadFinalNotes({rpc:async()=>({data:{available:true,user_id:'other',records:[]}})},'synthetic'));
});

test('confirmed KPIs exclude drafts and revision comparison detects remote change without mutating drafts',()=> {
  const saved=[note('1','Materia',[a(1,1)])];
  const draft=structuredClone(saved); draft[0].attempts[0].nota=5;
  assert.equal(computeFinalNoteKpis(saved,['Materia']).promedioStr,'1,00');
  assert.equal(computeFinalNoteKpis(draft,['Materia']).promedioStr,'5,00');
  const remote=structuredClone(saved); remote[0].revision=1;
  assert.equal(sameSavedNotes(saved,remote),false);
  assert.equal(draft[0].attempts[0].nota,5);
  assert.equal(sameSavedNotes(saved,[...saved,{...note('draft','Otra'),persisted:false}]),true);
});

test('update signals are owner-scoped, poll visible windows, and release all listeners', async()=> {
  const text=await readFile(new URL('../src/lib/finalNotesUpdates.ts',import.meta.url),'utf8');
  const compiled=ts.transpileModule(text,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2020}}).outputText;
  const {watchFinalNotes,notifyFinalNotesChanged}=await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);
  const originals={window:globalThis.window,document:globalThis.document,BroadcastChannel:globalThis.BroadcastChannel};
  const channels=new Set(); const timers=new Map();
  class Channel {
    constructor(name){this.name=name;channels.add(this);}
    postMessage(){for(const other of channels) if(other!==this && other.name===this.name) other.onmessage?.();}
    close(){channels.delete(this);}
  }
  try {
    globalThis.window=Object.assign(new EventTarget(),{setInterval(fn,ms){assert.equal(ms,15000);const id=timers.size+1;timers.set(id,fn);return id;},clearInterval(id){timers.delete(id);}});
    globalThis.document=Object.assign(new EventTarget(),{visibilityState:'visible'});
    globalThis.BroadcastChannel=Channel;
    let calls=0;const stop=watchFinalNotes('owner',()=>calls++);
    notifyFinalNotesChanged('other');assert.equal(calls,0);
    notifyFinalNotesChanged('owner');assert.ok(calls>0);
    const before=calls;[...timers.values()][0]();assert.equal(calls,before+1);
    document.visibilityState='hidden';[...timers.values()][0]();assert.equal(calls,before+1);
    document.visibilityState='visible';document.dispatchEvent(new Event('visibilitychange'));assert.equal(calls,before+2);
    stop();const stopped=calls;notifyFinalNotesChanged('owner');window.dispatchEvent(new Event('focus'));
    assert.equal(calls,stopped);assert.equal(timers.size,0);assert.equal(channels.size,0);
  } finally {
    for(const [key,value] of Object.entries(originals)) {if(value===undefined) delete globalThis[key];else globalThis[key]=value;}
  }
});
