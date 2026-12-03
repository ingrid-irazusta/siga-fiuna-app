import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
const source=async name=>readFile(new URL(`../src/lib/${name}.ts`,import.meta.url),'utf8');
const url=code=>'data:text/javascript;base64,'+Buffer.from(ts.transpileModule(code,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2020}}).outputText).toString('base64');
const notesURL=url(await source('finalNotesModel'));
const originalURL=url((await source('originalAcademicRead')).replace('"./finalNotesModel"',JSON.stringify(notesURL)));
const {readOriginalRows,readOriginalNoteIndicators}=await import(originalURL);
const repoURL=url((await source('academicPersistence')).replace('"./originalAcademicRead"',JSON.stringify(originalURL)));
const {readAcademic}=await import(repoURL);
const {reconcileProcesses,readProcessData,processDataForSave}=await import(url((await source('processCompatibility')).replace('"./academicPersistence"',JSON.stringify(repoURL))));
const uid='synthetic-owner';
function client(tables, options={}) {
 let authCalls=0; const calls=[];
 return {calls,auth:{getUser:async()=>({data:{user:{id:options.switchUser && ++authCalls>1?'other':uid}},error:null})},
   rpc(){throw new Error('RPC must not be called');},
   from(table){
     calls.push(table); let filter;
     return {select(columns,opts){assert.equal(columns,'*'); assert.equal(opts.count,'exact');return this;},
       eq(column,value){assert.equal(column,'user_id');assert.equal(value,uid);filter=value;return this;},
       order(column){assert.equal(column,'id');return this;},
       async range(start,end){assert.equal(filter,uid);if(options.fail) return {data:null,error:{message:'network'},count:null};
         const data=tables[table]; return {data:data.slice(start,end+1),count:options.count??data.length,error:null};}}
   }};
}
const note=(id,materia='Física')=>({id,user_id:uid,materia,nota1:1,nota2:null,nota3:null,nota4:null,nota5:null,nota6:3});
test('original notes retain all six positions, unidentified records and duplicate subjects',async()=>{
 const c=client({student_notes:[note('1'),note('2'),note('3','')]});
 const snapshot=await readOriginalNoteIndicators(c,uid);
 assert.equal(snapshot.writable,false); assert.equal(snapshot.notes.length,3);
 assert.deepEqual(snapshot.notes[0].attempts,[{attemptNumber:1,nota:1},{attemptNumber:6,nota:3}]);
 assert.ok(snapshot.notes[2].issues.includes('missing_subject'));
});
test('paginated RLS-scoped reads preserve more than 500 distinct records',async()=>{
 const rows=Array.from({length:601},(_,i)=>({id:String(i),user_id:uid,materia:'Duplicada'}));
 assert.deepEqual(await readOriginalRows(client({student_courses:rows}),uid,'student_courses'),rows);
});
test('valid empty response differs from failure, partial response and session change',async()=>{
 assert.deepEqual(await readOriginalRows(client({student_courses:[]}),uid,'student_courses'),[]);
 await assert.rejects(readOriginalRows(client({}, {fail:true}),uid,'student_courses'),/lectura/);
 await assert.rejects(readOriginalRows(client({student_courses:[{id:'1',user_id:uid}]},{count:2}),uid,'student_courses'),/parcial/);
 await assert.rejects(readOriginalRows(client({student_courses:[]},{switchUser:true}),uid,'student_courses'),/Sesión/);
 await assert.rejects(readOriginalRows(client({student_courses:[{id:'1',user_id:'other'}]}),uid,'student_courses'),/cuenta/);
});
test('courses load independently, remain readonly, without querying processes or RPC',async()=>{
 const c=client({student_courses:[{id:'1',user_id:uid,materia:'Física'}]});
 const result=await readAcademic(c,uid,false); assert.equal(result.writable,false); assert.equal(result.courses.length,1);
 assert.deepEqual(c.calls,['student_courses']);
});
test('both historical logical IDs and detached processes stay visible without data mutation',async()=>{
 const rows=[{rid:'p1',label:'Parcial',peso:40,min:50,pct:75}];
 const courses=[{id:'c1',user_id:uid,materia:'Física',semestre:'2'}];
 const processes=['fisica|2','fisica-2','otra|4'].map((id,index)=>({id:'p'+index,user_id:uid,materia:index===2?'otra':'fisica',process_data:{id,nombre:index===2?'Otra':'Física',semestre:index===2?4:2,rows}}));
 const before=JSON.stringify(processes);
 const loaded=await readAcademic(client({student_courses:courses,student_processes:processes}),uid);
 const items=reconcileProcesses(loaded.courses,loaded.processes,()=>[]);
 assert.equal(items.length,3); assert.ok(items.every(item=>item.rows[0].pct===75)); assert.equal(JSON.stringify(processes),before);
});
test('malformed notes never produce a partial or zero indicator',async()=>{
 await assert.rejects(readOriginalNoteIndicators(client({student_notes:[{...note('1'),nota6:undefined}]}),uid),/incompletas/);
});

test('numeric legacy process IDs load through academic snapshot and reconciliation without mutation or writes',async()=>{
 const rows=[{rid:'p1',label:'Parcial',peso:40,min:50,pct:75}];
 const processes=[{id:123,user_id:uid,materia:'Fisica',process_data:{id:'fisica|2',nombre:'Fisica',semestre:2,rows}}];
 const before=JSON.stringify(processes);
 const c=client({student_courses:[],student_processes:processes});
 const snapshot=await readAcademic(c,uid);
 assert.equal(snapshot.writable,false);
 assert.equal(snapshot.processes[0].id,'123');
 const [item]=reconcileProcesses(snapshot.courses,snapshot.processes,()=>[]);
 assert.equal(item.id,'record:123');assert.equal(item.originalId,'fisica|2');assert.equal(item.rows[0].pct,75);
 assert.equal(JSON.stringify(processes),before);
});

test('numeric ID compatibility retains ownership, session, completeness and duplicate protections',async()=>{
 const row={id:123,user_id:uid};
 const read=(records,options={})=>readOriginalRows(client({student_processes:records},options),uid,'student_processes');
 await assert.rejects(read([{...row,user_id:'other'}]),/cuenta/);
 await assert.rejects(read([row],{switchUser:true}),/Sesión/);
 await assert.rejects(read([row],{count:2}),/parcial/);
 await assert.rejects(read([row,{...row,id:'123'}]),/repetido/);
 for(const id of [null,undefined,'',false,1.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1,{}]) {
   await assert.rejects(read([{...row,id}]),/Identificador incompatible/);
 }
 await assert.rejects(readOriginalRows(client({student_courses:[row]}),uid,'student_courses'),/Identificador incompatible/);
 const many=Array.from({length:570},(_,id)=>({id,user_id:uid}));
 assert.equal((await read(many)).length,570);
});

test('historical rows and group subinstances retain exact scores and weights, including real zero',()=>{
 const data={rows:[{rid:'p1',label:'Parcial',peso:40,min:50,pct:0},
   {rid:'g',label:'Laboratorios',peso:60,min:50,pct:80,isGroup:true,children:[{rid:'l1',label:'Laboratorio 1',peso:60,pct:80}]}]};
 const before=JSON.stringify(data);
 const read=readProcessData(data);
 assert.equal(read.unresolved,false); assert.equal(read.rows[0].pct,0);
 assert.equal(read.rows[1].children[0].pct,80); assert.equal(read.rows[1].children[0].peso,60);
 assert.equal(JSON.stringify(data),before);
 read.rows[1].children[0].pct=1;
 assert.equal(JSON.stringify(data),before,'view rows must not mutate persisted objects');
});

test('JSON-encoded documents and unambiguous numeric strings adapt only on reading',()=>{
 const data=JSON.stringify({id:'fisica|2',nombre:'Fisica',semestre:2,rows:[{rid:'p1',label:'Parcial',peso:'40',min:'50',pct:'75'}]});
 const stored={id:'p',user_id:uid,materia:'Fisica',process_data:data};
 const [item]=reconcileProcesses([], [stored],()=>[]);
 assert.equal(item.unresolved,false); assert.equal(item.rows[0].pct,75);
 assert.equal(item.originalId,'fisica|2'); assert.equal(stored.process_data,data);
 assert.throws(()=>processDataForSave(item,item.rows),/lectura/);
});

test('legacy scores/mins remain visible without guessing missing weights or score scales',()=>{
 const data={id:'fisica|2',scores:{p1:27,t1:8},mins:{p1:15},custom:{weights:{p1:40}}};
 const before=JSON.stringify(data);
 const result=readProcessData(data);
 assert.equal(result.unresolved,true); assert.deepEqual(result.rows,[]);
 assert.equal(result.data.scores.p1,27); assert.equal(result.data.mins.p1,15);
 assert.equal(JSON.stringify(data),before);
});

test('missing, malformed, conflicting and out-of-range values never become calculated zeros',()=>{
 const row={rid:'p',label:'Parcial',peso:40,min:50,pct:75};
 const cases=[null,'invalid JSON',[],{rows:[]},...['',null,undefined,false,'n/a','1,5',101,-1].map(pct=>({rows:[{...row,pct}]})),
   {rows:[row,row]}, {rows:[{...row,children:[{rid:'c',label:'Child',peso:40,pct:75}]}]},
   {rows:[row],scores:{p:12}}, {rows:[{...row,min:undefined}]},
   {rows:[{...row,isGroup:true,children:[{rid:'c',label:'Child',peso:40,pct:null}]}]}];
 for(const data of cases){const result=readProcessData(data);assert.equal(result.unresolved,true);assert.deepEqual(result.rows,[]);}
});

test('unresolved historical screen renders stored values, nested instances and unknown status',async()=>{
 const {createRequire}=await import('node:module'); const require=createRequire(import.meta.url);
 const React=require('react'); const {renderToStaticMarkup}=require('react-dom/server');
 const code=await readFile(new URL('../src/app/proceso/components/HistoricalProcessRead.tsx',import.meta.url),'utf8');
 const js=ts.transpileModule(code,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.React}}).outputText;
 const module={exports:{}};new Function('require','module','exports','React',js)(require,module,module.exports,React);
 const html=renderToStaticMarkup(React.createElement(module.exports.default,{item:{nombre:'Sintética',historicalData:{scores:{p1:27},rows:[{label:'Laboratorio',children:[{label:'Ensayo',pct:null,peso:12}]}]}}}));
 assert.match(html,/27/);assert.match(html,/12/);assert.match(html,/Ensayo/);assert.match(html,/Sin dato/);assert.match(html,/no determinables/);
 const page=await readFile(new URL('../src/app/proceso/page.tsx',import.meta.url),'utf8');
 assert.ok(page.indexOf('if (it.unresolved) return <HistoricalProcessRead')<page.indexOf('const total = calcProcessTotal(rows);',page.indexOf('{items.map((it)')));
});
