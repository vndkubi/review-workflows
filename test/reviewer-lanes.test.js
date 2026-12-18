'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {runDynamicPool}=require('../src/lib/driver');

test('four workers start two file reviews and two hunts, refill the same lane then steal',async()=>{
  const jobs=[...'HHHHHTTT'].map((k,i)=>({kind:'w1',unit:{id:k+i,hunt:k==='H',chunks:k==='T'?[{}]:null}}));
  const starts=[],open=new Map();
  let peak=0;
  const done=runDynamicPool(jobs,4,task=>new Promise(resolve=>{
    starts.push(task.unit.id);
    open.set(task.unit.id,resolve);
    peak=Math.max(open.size,peak);
  }),true);
  const drain=()=>new Promise(r=>setImmediate(r));
  await drain();
  assert.deepEqual(starts,['H0','T5','H1','T6']);
  for(const [id,next] of [['T5','T7'],['T7','H2'],['H1','H3'],['H0','H4']]) {
    open.get(id)(); open.delete(id); await drain();
    assert.equal(starts.at(-1),next);
  }
  for(const resolve of open.values()) resolve();
  await done;
  assert.equal(peak,4);
  assert.equal(new Set(starts).size,8);
});

test('scoped excerpts preserve exact base/head whitespace, caller lines, and skip saved groups',()=>{
  const {excerpts}=require('../src/lib/reviewer-chunks');
  const unit={chunks:[{id:'T1.1',paths:['one']},{id:'T1.2',paths:['two']}],
    impacts:[{id:'C1',from:{path:'other',line:2},to:{path:'one'}}]};
  const parsed=['one','two'].map(path=>({path,old_path:path,hunks:[{lines:[
    {type:'-',old_line:3,text:'  old();  '},{type:'+',new_line:4,text:'\tnew();'}]}]}));
  const result=excerpts(unit,parsed,()=>['not this','  call(); '],['T1.2']);
  assert.deepEqual(result.map(x=>[x.path,x.revision,x.line,x.text]),[
    ['one','base',3,'  old();  '],['one','reviewed',4,'\tnew();'],['other','reviewed',2,'  call(); ']
  ]);
});
