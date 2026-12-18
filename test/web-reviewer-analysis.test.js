'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {classify,explain}=require('../src/web/reviewer-gaps');

test('Quality & cost still renders after the main dashboard defines reviewQuality',async()=>{
  const vm=require('node:vm');
  const row={id:'a'.repeat(32),repo:'acme/shop',pr:1,head:'abc',files:[1,1],callers:[0,0],
    checks:[1,1],gaps:[],usage:{tokens:1234,byTask:[]}};
  const ctx=vm.createContext({
    api:async(_,url)=>url.endsWith('comparisons')?{attempts:[row]}:{row,quality:{assessed:0,total:0,graded:0}},
    $main:{},h:(tag,props,...children)=>({tag,children,value:''}),
    put:(el,...children)=>Object.assign(el,{children}),fmtTime:String,fmtNum:String,fmtMs:String,statusBadge:String
  });
  vm.runInContext(require('node:fs').readFileSync(require.resolve('../src/web/public/analysis.js'),'utf8'),ctx);
  vm.runInContext('function reviewQuality() { return null; }',ctx);
  await vm.runInContext('renderReviewAnalysis("'+row.id+'/quality")',ctx);
  assert.match(JSON.stringify(ctx.$main),/Total tokens.*1234/);
});

const {tmpDir}=require('./helpers');
const annotations=require('../src/web/reviewer-assessments');
const current={repo:'acme/shop',pr:1,id:'a'.repeat(32),head:'abc',digest:'digest',findings:[{id:'F1',title:'Original'}]};
function request(row,a,changes={}) {
  return {version:a.version,attempt:row.id,digest:row.digest,head:row.head,id:'F1',hash:a.hashes.F1,action:'assess',
    label:'Confirmed',note:'This is a test',...changes};
}
test('local labels bind to review, SHA and exact finding, without creating a gate',()=>{
  const root=tmpDir('assessment-');
  const a=annotations.read(root,current),original=structuredClone(current);
  const saved=annotations.save(root,current,request(current,a));
  assert.deepEqual(current,original);
  assert.equal(annotations.read(root,current).entries[0].label,'Confirmed');
  for (const field of ['repo','pr','id','digest','head']) {
    const changed={...current,[field]:'different'};
    assert.equal(annotations.read(root,changed).entries.length,0);
    assert.throws(()=>annotations.save(root,changed,request(current,saved)),{status:409});
  }
  assert.throws(()=>annotations.read(root,{...current,findings:[{id:'F1',title:'Changed'}]}),{status:409});
  assert.throws(()=>annotations.save(root,current,request(current,a)),{status:409});
  assert.throws(()=>annotations.save(root,current,request(current,saved,{label:'approved'})),{status:400});
  assert.throws(()=>annotations.save(root,current,request(current,saved,{hash:'other'})),{status:409});
  assert.deepEqual(require('node:fs').readdirSync(root),['review-assessments']);
  assert.deepEqual(annotations.save(root,current,request(current,saved,{action:'clear'})).entries,[]);
});
test('missed findings need evidence, deduplicate and can be removed by ID and hash',()=>{
  const root=tmpDir('missed-');
  const a=annotations.read(root,current);
  const record={action:'missed',title:'A missing case'};
  assert.throws(()=>annotations.save(root,current,request(current,a,{...record,note:' '})),{status:400});
  const b=annotations.save(root,current,request(current,a,record));
  assert.equal(annotations.read(root,current).missed.length,1);
  assert.throws(()=>annotations.save(root,current,request(current,b,record)),{status:409});
  const {id,hash}=b.missed[0];
  const c=annotations.save(root,current,request(current,b,{action:'remove-missed',id,hash}));
  assert.equal(c.missed.length,0);
});

const {cost,quality,timeline}=require('../src/web/reviewer-analysis');
test('precision excludes other labels and missed findings, decision time requires a recorded gate',()=>{
  const row={findings:[1,2,3,4],started:'2026-01-01T00:00:00Z',decision:'NOT_RECORDED',decisionAt:null};
  const a={entries:[],missed:[]};
  assert.equal(quality(row,a).precision,null);
  assert.equal(quality(row,a).timeToDecision,null);
  a.entries=['Confirmed','False positive','Needs evidence','Valid suggestion'].map(label=>({label}));
  a.missed.push({title:'Unreported'});
  const q=quality({...row,decision:'changes_requested',decisionAt:'2026-01-01T00:01:00Z'},a);
  assert.equal(q.precision,0.5);
  assert.equal(q.graded,2);
  assert.equal(q.missed,1);
  assert.equal(q.timeToDecision,60000);
});
test('usage includes cache and reasoning once and separates the observed final wait from worker time',()=>{
  const call=(label,start,end)=>({label,status:'returned',elapsed_ms:end-start,at:new Date(start).toISOString(),
    finished:new Date(end).toISOString(),usage:{input_tokens:100,cached_input_tokens:80,output_tokens:12,reasoning_output_tokens:8}});
  const calls=[call('T1',0,60),call('T2',0,70),call('T1',62,90),call('synthesis',95,100)];
  const u=cost({calls},{t:[{...calls[2],mode:'repair'}]});
  assert.deepEqual([u.tokens,u.fresh,u.cached,u.output,u.reasoning,u.worker],[448,80,320,48,32,163]);
  assert.deepEqual(u.critical,{last:'T1',lastMs:28,solo:20,barrier:5,synthesis:5});
  assert.equal(u.byTask[0].tokens,224);
  assert.equal(u.byTask[0].repairTokens,112);
  assert.equal(u.repairTokens,112);
  assert.equal(timeline(calls.slice(0,3)),null);
  calls[0].status='timeout';
  calls[0].usage={input_tokens:0,output_tokens:0};
  const partial=cost({calls});
  assert.equal(partial.tokens,null);
  assert.equal(partial.known,336);
  assert.equal(partial.fresh,60);
  assert.equal(partial.byTask.find(t=>t.label==='T1').tokens,null);
});


test('guidance distinguishes task, packet, dependency, environment, snapshot and human gaps',()=>{
  for(const [text,category] of [
    ['No test or evidence','Missing evidence'],['Unknown_evidence_id','Invalid packet'],
    ['NO_PROGRESS','Task failure'],['External clients','External dependency'],
    ['environment_blocked','Environment blocked'],['PR changed: target','Stale snapshot'],
    ['Requires clarification','Human decision']]) assert.equal(classify(text),category);
});
test('group all messages once and keep two independent compatibility questions and evidence',()=>{
  const row={tasks:[{unit_id:'T3',role:'technical',status:'INCONCLUSIVE',error:'NO_PROGRESS'}],
    gaps:['Unresolved obligation: T1/CK-CP-4/cannot_determine','Unresolved obligation: T2/CK-CP-4/cannot_determine',
      'T3/technical is INCONCLUSIVE','Unresolved obligation: T3/C2/not_answered'],
    unresolved:['external callers','external MCP binder'].map((note,i)=>({unit_id:'T'+(i+1),viewpoint:'CK-CP-4',note,evidence:[i]}))};
  const orig=structuredClone(row);
  const groups=explain(row);
  assert.deepEqual(groups.map(g=>g.items.length),[1,1,2]);
  assert.match(groups[0].action,/downstream/);
  assert.match(groups[1].action,/binder/);
  assert.deepEqual(groups[1].evidence,[1]);
  assert.deepEqual(row,orig);
});
