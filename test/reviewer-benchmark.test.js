'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const tmp=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'task-benchmark-'));
process.env.ARW_RUNS_DIR=tmp;
test.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
const b=require('../src/lib/reviewer-benchmark');
const opts={repo:'a/b',pr:1,source:'a'.repeat(32),requestId:'b'.repeat(32),tasks:['T1.1'],workers:4,unbounded:true};
test('benchmark requires one explicit valid selection pinned to its source',()=>{
  const spec=b.request(opts),info={source:opts.source,tasks:[{id:'T1.1'}]};
  assert.deepEqual(b.selection(spec,info),info.tasks);
  assert.equal(spec.study,'B7.1');
  assert.equal(b.request({...opts,study:'B7.2'}).study,'B7.2');
  assert.equal(b.request({...opts,study:'B7.3'}).study,'B7.3');
  assert.equal(b.request({...opts,study:'B7.4'}).study,'B7.4');
  assert.equal(b.request({...opts,study:'B7.5'}).study,'B7.5');
  for(const study of ['A1','B7','B7.6',null]) assert.throws(()=>b.request({...opts,study}));
  for(const change of [{tasks:[]},{tasks:['T1.1','T1.1']},{tasks:['../x']},{source:'../x'},{workers:9},{unbounded:false}])
    assert.throws(()=>b.request({...opts,...change}));
  assert.throws(()=>b.selection(spec,{...info,source:'c'.repeat(32)}));
  assert.throws(()=>b.selection(spec,{...info,tasks:[]}));
  assert.throws(()=>b.folder('../'));
});
test('integration benchmark does not disclose previous findings or notes',()=>{
  const row={kind:'file',value:{id:'file:f',disposition:'unverified'}};
  assert.deepEqual(b.unresolved([{kind:'finding',value:{title:'secret'}},
    {kind:'file',value:{...row.value,note:'secret'}},{kind:'caller',value:{verdict:'compatible'}}]),[row]);
});

test('a missing benchmark is waiting, never a passing review',()=>{
  assert.deepEqual(b.progress(require('../src/lib/reviewer-session').newId()),{status:'waiting',tasks:[]});
});
test('benchmark refuses a different model before dispatch',async()=>{
  await assert.rejects(b.run(opts,{review:'other'}),/gpt-6-luna/);
});

test('progress separates open findings, saved obligations, unknown usage and final outcomes',()=>{
  const spec=b.request(opts),dir=b.folder(spec.id),context='1234567890abcdef';
  assert.equal(dir,path.join(tmp,'benchmarks',spec.id));
  const {writeJsonAtomic}=require('../src/lib/util');
  const rev=path.join(dir,'review','revisions',context);
  const task={id:'T1.1',type:'file',count:3};
  const started='2026-12-17T01:01:00Z';
  const meta={spec,context,started,status:'running',tasks:[task],executorOverride:true};
  writeJsonAtomic(path.join(dir,'benchmark.json'),meta);
  writeJsonAtomic(path.join(dir,'ledger.json'),{calls:[
    {label:'T1-b7-1',status:'returned',usage:{input_tokens:55,output_tokens:9}},
    {label:'T1-b7-1',status:'reserved',usage:null}]});
  writeJsonAtomic(path.join(rev,'b7','T1.1.json'),{possibleDuplicates:[{ids:['F1','F2'],draft:true}],pending:['x'],rejected:[['r',{draft:'private'}]],
    diagnostics:[{message:'review this'}],records:[{kind:'finding',value:{id:'T1-technical-F1001',title:'A',severity:'P2'}}]});
  assert.equal(b.progress(spec.id).study,'B7.1');
  assert.equal(b.progress(spec.id).executorOverride,true);
  const row=b.progress(spec.id).tasks[0];
  assert.equal(row.status,'running');
  assert.deepEqual(row.possibleDuplicates,[{ids:['F1','F2'],draft:true}]);
  assert.equal(row.saved,2);
  assert.equal(row.rejected,1);
  assert.equal(row.findings.length,1);
  assert.equal(row.metrics.total_tokens,null);
  assert.equal(row.metrics.known_tokens,64);
  assert.equal(row.active,true);
  assert.ok(!JSON.stringify(row).includes('private'));
  writeJsonAtomic(path.join(rev,'jobs.json'),{'T1.1':{status:'INCONCLUSIVE',errors:['NO_PROGRESS']}});
  writeJsonAtomic(path.join(dir,'benchmark.json'),{...meta,status:'incomplete',ended:'2026-12-17T01:02:00Z'});
  const final=b.progress(spec.id);
  assert.equal(final.elapsed,60000);
  assert.equal(final.tasks[0].status,'INCONCLUSIVE');
  assert.deepEqual(final.tasks[0].errors,['NO_PROGRESS']);
});

test('B7.5 benchmarks sealed technical packets independently of prior answers',()=>{
  const source=opts.source,unit={id:'T1',roles:['technical'],kind:'technical',covers:['file:f'],checks:['CK-1'],impacts:[{id:'C1'}]};
  const spec=b.request({...opts,study:'B7.5',tasks:['T1']});
  assert.equal(b.request({...opts,study:'B7.5.1',tasks:['T1']}).study,'B7.5.1');
  assert.throws(()=>b.request({...opts,study:'B7.5.1',tasks:['T1','T1.1']}));
  const tasks=b.packetTasks([unit,{...unit,id:'T2',depends_on:['T1']},{...unit,id:'T3',chunks:[{}]},
    {...unit,id:'T4',vote:true},{...unit,id:'T5',hunt:true},{...unit,id:'V0',kind:'viewpoint'}]);
  assert.deepEqual(tasks,[{id:'T1',type:'packet',count:3}]);
  assert.deepEqual(b.selection(spec,{source,tasks}),tasks);
  assert.throws(()=>b.request({...opts,tasks:['T1']}));
  assert.throws(()=>b.request({...opts,study:'B7.5',tasks:['T1','T2.2']}));
  const dir=b.folder(spec.id),context='abcdef1234567890',rev=path.join(dir,'review','revisions',context);
  const {writeJsonAtomic}=require('../src/lib/util');
  writeJsonAtomic(path.join(dir,'benchmark.json'),{spec,context,tasks,started:'2026-12-18T01:02:00Z'});
  writeJsonAtomic(path.join(dir,'ledger.json'),{calls:[{label:'T1-technical',status:'returned'}]});
  writeJsonAtomic(path.join(rev,'packets/technical/T1.json'),{findings:[{id:'F',severity:'P2',title:'Check'}]});
  assert.equal(b.progress(spec.id).tasks[0].saved,0);
  writeJsonAtomic(path.join(rev,'jobs.json'),{T1:{status:'EXECUTED_PASS'}});
  const t=b.progress(spec.id).tasks[0];
  assert.equal(t.saved,3);
  assert.equal(t.metrics.attempts,1);
  assert.equal(t.findings[0].title,'Check');
});
