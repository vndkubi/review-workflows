'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {compact,decode,variants}=require('../scripts/lean/compact');
const {measure,simulate}=require('../scripts/lean/replay');
const {overlap,span,contribution,timeline}=require('../scripts/lean/profile');
const {decide}=require('../scripts/lean-benchmark');
const {collect}=require('../scripts/lean/artifacts');
const file='src/some long folder/Đường dẫn/Test.java';
const text=[file+':1: foo',file+'-2- --','--',file+':9: @0:1: FILE x'].join('\n');

test('both compact formats keep order, context, Unicode and source delimiters',()=>{
  for (const format of variants) {
    const result=compact(text,format);
    assert.equal(result.format,format);
    assert.equal(decode(result),text);
    for (const raw of ['',text+'\r\n',text+'\n(truncated at 12288)','(no matches)',
      'a:1:x','"a":1:x',text.replaceAll('src/','src-123-dir/')])
      assert.equal(compact(raw,format).format,'original');
  }
});
test('MCP baseline counts all text and skips errors and unrelated tools',()=>{
  const tool='arw_scoped_grep';
  const calls=[{tool,text,group:1},{tool,text,error:true,group:2},{tool:'other',text,group:2}];
  const x=measure([{c:{id:'a'},jobs:[{calls}]}],{chars:s=>s.length});
  assert.equal(x.grep_responses,1);
  assert.equal(x.summary.bytes.original.total,3*Buffer.byteLength(text));
  assert.equal(x.summary.chars.grouped.simulated.retained,2*compact(text,'grouped').text.length+2*text.length);
  assert.equal(simulate([{}],()=>1),null);
});
test('wall coverage merges intervals and separates repair attempts',()=>{
  assert.deepEqual(span([{start:0,end:20},{start:5,end:15},{start:20,end:25}]),{ms:25,peak:2});
  const jobs=[1,2].map(attempt=>({job:'T1',r:{attempt,at:new Date(100*attempt).toISOString(),
    elapsed_ms:100,usage:{}},calls:[]}));
  const t=timeline({jobs,c:{wall_ms:300},phases:{}});
  assert.equal(t.repair_union_delta_ms,100);
  assert.equal(t.fixed_start_savings_ms[20],20);
});
test('same bytes on other paths or revisions are distinct',()=>{
  const call={tool:'arw_read_lines',args:{path:file},text:'  3| foo\n  4| bar'};
  const o=overlap([{job:'a',calls:[call,call]},{job:'b',calls:[call,
    {...call,args:{path:file,revision:'base'}},{...call,args:{path:'other'}}]}]);
  assert.deepEqual([o.within,o.cross,o.distinct,o.read_lines],[2,2,6,10]);
  assert.equal(o.pairs[0].rows,1/3);
});
test('one root with two stages is shared, withdrawn and alias-only labels are misses',()=>{
  const expected=['T1','T1_vote','T1'].map((unit,i)=>({id:i,found:i<2,by:[unit+'-technical-F1'],
    root_cause_id:i<2?'same':'lost',aliased_by:['x'],withdrawn_by:['x']}));
  const x=contribution({c:{details:{expected,findings:[]}},units:new Map([['T1',{kind:'technical'}]])});
  assert.deepEqual(x.roots.map(r=>r.stages),[['technical','vote'],[]]);
});
test('missing tokenizer, missing integration and mismatches cannot pass',()=>{
  const data={summary:{},local:{ms:{dictionary:{n:1},grouped:{n:1}}}};
  const repos=new Map([1,2,3,4].map(i=>[i,i]));
  const status=()=>decide(data,repos,[]).dictionary.status;
  assert.equal(status(),'INCONCLUSIVE');
  const fixture=n=>({total:4*n,grep:4*n,by_case:[...repos.keys()].map(i=>({case:i,total:n,grep:n}))});
  const result={original:fixture(100),dictionary:fixture(60),grouped:fixture(90)};
  data.summary={o200k_base:result,cl100k_base:result};
  assert.equal(status(),'INCONCLUSIVE');
  const ms={original:{n:1,p95:2},dictionary:{n:1,p95:2},grouped:{n:1,p95:2}};
  data.local.ms=ms;
  data.git={anchors:{unchecked:0,fabricated:0},first:ms,repeat:ms,mismatches:1};
  assert.equal(status(),'INCONCLUSIVE');
  data.git.mismatches=0;
  assert.equal(status(),'OFFLINE_CANDIDATE');
  assert.equal(decide(data,repos,[]).grouped.status,'NO_GO');
});
test('reject run paths before opening any artifacts',async()=>{
  await assert.rejects(collect('.', ['../x']),/Invalid run ID/);
});
