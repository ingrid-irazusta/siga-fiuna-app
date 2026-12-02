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
const {reconcileProcesses}=await import(url((await source('processCompatibility')).replace('"./academicPersistence"',JSON.stringify(repoURL))));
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
