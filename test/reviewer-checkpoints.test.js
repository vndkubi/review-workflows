'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {tmpDir}=require('./helpers');
const {fixture}=require('./fixtures/reviewer-repo');
const {readJson}=require('../src/lib/util');
const c=require('../src/lib/reviewer-checkpoints');
const unit={id:'T1',chunks:[{id:'T1.1',paths:['price.js']}]};
const sources={code:()=>['const price = 2;']};
const row={id:'file:price.js',disposition:'reviewed',note:'checked price',evidence:[
  {kind:'code',path:'price.js',start_line:1,end_line:1,quote:'const price = 2;'}]};
const submission={chunk:'T1.1',coverage:[row],concerns:[]};

test('only a complete, exact, assigned group may survive a worker interruption',()=>{
  const dir=tmpDir('rv-checkpoints-');
  const save=data=>c.save(dir,'digest',unit,sources,data);
  for(const bad of [{chunk:'T2.1'},{coverage:[]},{coverage:[row,row]},{concerns:null},{extra:1},
    {coverage:[{...row,evidence:[{...row.evidence[0],quote:'forged'}]}]}])
    assert.throws(()=>save({...submission,...bad}));
  save(submission);
  save(submission);
  assert.throws(()=>save({...submission,coverage:[{...row,note:'another'}]}));
  assert.throws(()=>c.read(dir,'stale'));
  assert.deepEqual(c.read(dir,'digest'),[submission]);
  assert.throws(()=>c.validate(unit,{code:()=>['other']},submission));
  const concern={...submission,concerns:[{path:'price.js',note:'price changed'}]};
  assert.ok(c.omissions([concern],{coverage:[row],findings:[]}).length);
  assert.deepEqual(c.omissions([concern],{coverage:[{...row,disposition:'unverified'}],findings:[]}),[]);
  assert.equal(c.event({type:'item.started',item:{tool:'arw_checkpoint'}}),undefined);
  const item={server:'arw_graph',type:'mcp_tool_call',tool:'arw_checkpoint',arguments:submission,status:'completed'};
  assert.equal(c.event({type:'item.completed',item}),submission);
  assert.equal(c.event({type:'item.completed',item:{...item,status:'failed'}}),undefined);
});

test('failed atomic replacement preserves the last committed group and allows retry',()=>{
  const dir=tmpDir('rv-write-');
  c.save(dir,'digest',unit,sources,submission);
  const second={id:'T2',chunks:[{id:'T2.1',paths:['second.js']}]};
  const data={chunk:'T2.1',concerns:[],coverage:[{...row,id:'file:second.js',
    evidence:[{...row.evidence[0],path:'second.js'}]}]};
  const save=()=>c.save(dir,'digest',second,sources,data);
  const rename=fs.renameSync;
  try {
    fs.renameSync=(from,to)=>{
      if(to===c.file(dir)) throw Object.assign(Error('write interrupted'),{code:'EIO'});
      return rename(from,to);
    };
    assert.throws(save,/write interrupted/);
  } finally { fs.renameSync=rename; }
  assert.deepEqual(c.read(dir,'digest'),[submission]);
  assert.deepEqual(fs.readdirSync(dir),['checkpoints.json']);
  save();
  assert.deepEqual(c.read(dir,'digest'),[submission,data]);
  const edited=readJson(c.file(dir));
  edited.rows.shift();
  fs.writeFileSync(c.file(dir),JSON.stringify(edited));
  assert.throws(()=>c.read(dir,'digest'),/Invalid checkpoint history/);
});

test('graph relay is opt-in and cannot write or certify evidence',()=>{
  const {createHandler}=require('../src/lib/mcp-graph-server');
  for(const enabled of [false,true]) {
    const handle=createHandler({reviewer_checkpoints:enabled});
    const tools=handle({id:1,method:'tools/list'}).result.tools;
    assert.equal(tools.some(t=>t.name==='arw_checkpoint'),enabled);
    const answer=handle({id:2,method:'tools/call',params:{name:'arw_checkpoint',arguments:submission}});
    if(enabled) assert.match(answer.result.content[0].text,/separate host validation/);
    else assert.ok(answer.result.isError);
  }
});

test('manual continuation rechecks the frozen input, never relaunches accepted primary jobs or inherits approval',()=>{
  const f=fixture();
  f.env.ARW_LARGE_PR_LINES='1';
  f.env.ARW_TEST_REPLY='checkpoint-cut';
  const first=f.start('--workers','1','--max-calls','3');
  const file=name=>path.join(f.attempt,name+'.json');
  assert.ok(fs.existsSync(file('checkpoints')),first.stdout+first.stderr);
  const prior=readJson(file('result'));
  assert.equal(prior.status,'partial');
  assert.equal(prior.progress.verified,1);
  assert.equal(prior.progress.readRequests,1);
  const id='b'.repeat(32);
  const again=(...args)=>f.cli('review','--reviewer','--repo','acme/shop','--pr','7','--request-id',id,'--continue-from',f.id,...args);
  assert.notEqual(again().status,0);
  const resume=()=>again('--max-calls','8','--minutes','2');
  fs.writeFileSync(f.env.ARW_TEST_PR,JSON.stringify({...f.info,body:'changed'}));
  assert.notEqual(resume().status,0);
  fs.writeFileSync(f.env.ARW_TEST_PR,JSON.stringify(f.info));
  const bytes=fs.readFileSync(file('checkpoints'));
  fs.appendFileSync(file('checkpoints'),' ');
  assert.notEqual(resume().status,0);
  fs.writeFileSync(file('checkpoints'),bytes);
  f.env.ARW_TEST_REPLY='checkpoint-resume';
  const second=resume();
  const dir=path.join(path.dirname(f.attempt),id);
  assert.equal(second.status,0,second.stdout+second.stderr);
  const result=readJson(path.join(dir,'result.json'));
  assert.equal(result.status,'completed');
  assert.equal(result.progress.verified,1);
  assert.equal(result.previousCalls,3);
  assert.deepEqual(readJson(file('result')),prior);
  assert.equal(readJson(path.join(dir,'ledger.json')).calls.some(x=>x.label==='V0-technical'),false);
  assert.equal(resume().status,0);
});
