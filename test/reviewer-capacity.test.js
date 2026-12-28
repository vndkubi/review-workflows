'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {tmpDir}=require('./helpers');
process.env.ARW_RUNS_DIR=tmpDir('review-study-');
const session=require('../src/lib/reviewer-session');
const request={repo:'acme/example',pr:7,requestId:session.newId()};

// #21720: a capped, partial attempt must not become the cost baseline.
test('study requires an explicit grant, preserves ordinary limits and fences retries',async()=>{
  assert.equal(session.request(request).maxCalls,32);
  const opts={...request,study:'A1',unbounded:true};
  const spec=session.request(opts);
  assert.deepEqual([spec.maxCalls,spec.minutes,spec.workers],[null,null,4]);
  for(const patch of [{study:'A2'},{study:undefined},{minutes:30},{inputBudget:1},{maxCalls:1},{unbounded:'true'}])
    assert.throws(()=>session.request({...opts,...patch}));
  assert.equal(session.request({...request,study:'B6'}).minutes,30);
  await session.start(opts,{},async(active,dir)=>{
    assert.equal(active.deadline,null);
    const b=session.limits(active,dir,()=>Number.MAX_SAFE_INTEGER);
    for(let i=0;i<33;i++) await b.invoke('p'+i,async o=>({ok:o.timeoutMs>0,mcp_calls:1}),{});
    await b.invoke('p0',async()=>({ok:false}),{});
    assert.equal(b.check('p0'),'NO_PROGRESS');
    assert.equal(b.ledger.calls[0].mcp_calls,1);
    return {status:'failed',reason:'fixture'};
  });
});

test('study records elapsed time, retries and missing counters separately',()=>{
  const {metrics}=require('../src/lib/reviewer-study');
  const call={label:'a',status:'returned',elapsed_ms:50,mcp_calls:2,usage:{input_tokens:12,cached_input_tokens:8,output_tokens:5,reasoning_output_tokens:3}};
  const m=metrics([call],{plan:5});
  assert.deepEqual([m.total_tokens,m.fresh_input,m.worker_ms,m.mcp_calls],[17,4,50,2]);
  const partial=metrics([call,{label:'a',status:'failed'}],{});
  assert.deepEqual([partial.total_tokens,partial.retries,partial.failed,partial.known_tokens],[null,1,1,17]);
});

test('B1 warms only pinned blobs, handles CRLF, absent, duplicate and unsafe paths',()=>{
  const {dir,head,base}=require('./helpers').makeRepo();
  const git=require('../src/lib/git');
  const f=git.git(dir,['ls-tree','-r','--name-only',head]).split('\n')[0];
  assert.equal(git.warmBlobs(dir,'HEAD',[f]),0);
  assert.equal(git.warmBlobs(dir,head,[f,f,'missing','foo\n'+head+':'+f]),1);
  assert.equal(git.warmBlobs(dir,head,[f]),0);
  assert.equal(git.showFile(dir,head,f),git.git(dir,['show',head+':'+f]));
  assert.equal(git.showFile(dir,base,f),git.git(dir,['show',base+':'+f],{allowFail:true}));
  assert.equal(git.showFile(dir,head,'missing'),null);
});

test('B2 returns exact ordered frozen diffs, explicit errors and lossless bounded continuations',()=>{
  const fs=require('node:fs'),file=require('node:path').join(tmpDir('diff-'),'patch');
  const large='diff --git a/abc b/abc\r\n--- a/abc\r\n+++ b/abc\r\n@@ -0,0 +1 @@\r\n+'+'🙂"\\'.repeat(20000)+'\r\n';
  const gone='diff --git a/a b/a\n--- a/a\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n';
  const moved='diff --git a/old b/new\nrename from old\nrename to new\n';
  fs.writeFileSync(file,large+gone+moved);
  const {sh,write}=require('./helpers'),checkout=tmpDir('diff-repo-');
  sh(checkout,['init','-q']);
  write(checkout,'a','x\n');
  write(checkout,'old','same\n');
  sh(checkout,['add','--','a','old']);
  sh(checkout,['commit','-qm','Base']);
  const base_sha=sh(checkout,['rev-parse','HEAD']);
  sh(checkout,['rm','-q','a']);
  sh(checkout,['mv','old','new']);
  write(checkout,'abc','🙂"\\'.repeat(20000)+'\r\n');
  sh(checkout,['add','--','abc']);
  sh(checkout,['commit','-qm','Head']);
  const head_sha=sh(checkout,['rev-parse','HEAD']);
  const handler=require('../src/lib/mcp-graph-server').createHandler({patch_file:file,reviewer_diffs:true,checkout,base_sha,head_sha});
  const get=(...items)=>{
    const reply=handler({id:3,method:'tools/call',params:{name:'arw_diff_batch',arguments:{items}}});
    assert.ok(Buffer.byteLength(JSON.stringify(reply))<=32768);
    return JSON.parse(reply.result.content[0].text);
  };
  const rows=get({path:'a'},{path:'old'},{path:'../escape'},{path:'ab'});
  assert.deepEqual(rows.map(x=>x.text||x.status),[gone,moved,'invalid','missing']);
  let text='',offset=0;
  do {
    const row=get({path:'abc',offset})[0];
    assert.ok(row.text && !/[\ud800-\udbff]$/.test(row.text));
    text+=row.text;
    offset=row.next;
  } while(offset);
  assert.equal(text,large);
  assert.equal(get({path:'a',offset:-1})[0].status,'invalid');
});

test('B3 references bind unit, frozen text and row, leaving findings and notes literal',()=>{
  const refs=require('../src/lib/reviewer-refs');
  const unit={id:'T1',study:'B3',chunks:[{paths:['src/x']}],impacts:[]};
  const start={path:'src/x',line:1,text:'π  ',revision:'reviewed'};
  const view=refs.view(unit,'ctx',[start]);
  const id=view.starts[0].ref;
  const packet={coverage:[{id:'file:src/x',note:'memo',evidence:[id]}],findings:[{id:'keep'}]};
  const decode=(p,v=view,text=start.text)=>refs.decode(p,v,{code:()=>[text]});
  assert.throws(()=>decode(structuredClone(packet),refs.view({...unit,id:'T2'},'ctx',[start])));
  assert.throws(()=>decode(structuredClone(packet),refs.view(unit,'other',[start])));
  assert.throws(()=>decode(structuredClone(packet),view,'π'));
  const bad=structuredClone(packet);
  bad.coverage[0].id='file:y';
  assert.throws(()=>decode(bad));
  assert.equal(decode(packet),1);
  assert.deepEqual(packet.coverage[0].evidence,[{kind:'code',revision:'reviewed',path:'src/x',start_line:1,end_line:1,quote:'π  '}]);
  assert.equal(packet.coverage[0].note,'memo');
  assert.deepEqual(packet.findings,[{id:'keep'}]);
});

test('B6 generated excerpt labels stay distinct from payment data in source',()=>{
  const refs=require('../src/lib/reviewer-refs');
  const {redactPayment}=require('../src/lib/payment-data');
  const {loadSchema}=require('../src/lib/schema');
  // This synthetic price fixture produced a label ending in twelve digits.
  const digest='67c8268dc95e79c1c33c527674073de16e581a7ae363a2a25ff301847bc0c665';
  const unit={id:'T1',chunks:[{paths:['price.js']}]};
  const start={chunk:'T1.1',path:'price.js',revision:'reviewed',line:1,text:'export const price = 2;'};
  const table=refs.view(unit,digest,[start]);
  const id=table.starts[0].ref;
  assert.deepEqual(redactPayment(JSON.stringify(table.starts)).redactions,[]);
  const schema=structuredClone(loadSchema('review'));
  refs.allow(schema);
  for(const key of ['coverage','impactVerdict']){
    const alternatives=schema.$defs[key].properties.evidence.items.anyOf;
    const pattern=new RegExp(alternatives.find(x=>x.type==='string').pattern);
    assert.match(id,pattern);
    assert.doesNotMatch(id+'x',pattern);
  }
  const packet={coverage:[{id:'file:price.js',evidence:[id]}]};
  assert.equal(refs.decode(packet,table,{code:()=>[start.text]}),1);
  assert.equal(packet.coverage[0].evidence[0].quote,start.text);
  const sensitive={...start,text:'4111'.padEnd(16,'1')};
  const rows=refs.view(unit,digest,[sensitive]).starts;
  assert.ok(redactPayment(JSON.stringify(rows)).redactions.length);
});

test('B4 pages keep all caller IDs and require both endpoints even in the same group',()=>{
  const bd=require('../src/lib/reviewer-boundaries');
  const unit={id:'T1',study:'B4',kind:'technical',covers:['file:x'],roles:['technical'],
    impacts:Array.from({length:137},(_,i)=>({id:'C'+i,from:{path:'x',line:i+5,symbol:'call'},
      to:{path:'x',symbol:'api'},confidence:'resolved'}))};
  bd.plan({units:[unit]},[],{changed:[{path:'x',symbol:'api',lines:[1,2]}]});
  const calls=unit.impacts;
  for(const limit of [48,32]) {
    const pages=bd.pages(calls,limit);
    assert.ok(pages.every(p=>p.length<=limit));
    assert.deepEqual(pages.flat().map(c=>c.id).sort(),calls.map(c=>c.id).sort());
  }
  const cite=n=>({kind:'code',path:'x',quote:'line',start_line:n,end_line:n});
  assert.ok(!bd.both(calls[0],[cite(5)]));
  assert.ok(bd.both(calls[0],[cite(1),cite(5)]));
  assert.ok(!bd.both({...calls[0],boundary:{...calls[0].boundary,ranges:[]}},[cite(1),cite(5)]));
  assert.match(bd.contracts(calls),/C136/);
});

test('B4 identical declaration spans coalesce, different overloads remain ambiguous',()=>{
  const bd=require('../src/lib/reviewer-boundaries');
  for(const second of [1,2]){
    const edge={id:'C1',from:{path:'z',line:9},to:{path:'x',symbol:'api'}};
    const unit={id:'T1',study:'B4',kind:'technical',covers:['file:x'],impacts:[edge]};
    bd.plan({units:[unit]},[],{changed:[1,second].map(n=>({...edge.to,lines:[n,n]}))});
    assert.equal(edge.boundary.ranges.length,second);
  }
});

test('B5 permits only the missing exact endpoint on a long packet with a bound draft',()=>{
  const pc=require('../src/lib/packet-completion');
  const ctx={context_digest:'a'.repeat(64),inputs:[{id:'reviewer-snapshot'}]};
  const sources={code:path=>[path+'() ']};
  const edge={id:'C2',from:{path:'x',line:1},to:{path:'y'},boundary:{strict:true,ranges:[[1,1]]}};
  const spec={unit:{id:'T1',roles:['technical'],study:'B5',impacts:[edge],covers:['file:y']},packetRole:'technical'};
  const cite=path=>({kind:'code',path,start_line:1,end_line:1,quote:path+'() '});
  const row={caller:'C2',verdict:'compatible',note:'unchanged',evidence:[cite('x')]};
  const packet={unit_id:'T1',role:'technical',context_digest:ctx.context_digest,findings:[{id:'F1',details:'x'.repeat(65000)}],impact_verdicts:[row]};
  const errors=['$.impact_verdicts[0]: C2 needs evidence at the exact caller and target declaration, or cannot_determine'];
  const target=pc.target(packet,errors,ctx,spec,sources);
  assert.deepEqual(target?.paths,['/impact_verdicts/0/evidence']);
  const merge=(ev,context=ctx)=>pc.merge(target,{changes:[{path:target.paths[0],value:[cite('x'),ev]}]},context,spec);
  assert.deepEqual(merge(cite('y')).findings,packet.findings);
  assert.throws(()=>merge({...cite('y'),quote:'y()'}));
  assert.throws(()=>merge(cite('x')));
  assert.throws(()=>merge(cite('y'),{...ctx,context_digest:'b'.repeat(64)}));
  assert.throws(()=>pc.merge(target,{changes:[{path:'/findings/0',value:{}}]},ctx,spec));
  assert.equal(pc.target(packet,[errors[0].replace('C2','C1')],ctx,spec,sources),null);
});

test('B6 preserves the hotspot, both lanes, followups and peak concurrency',async()=>{
  const {schedule}=require('../src/lib/reviewer-study');
  const jobs=[1,2,3,4,5,6,7,8,9,10].map(i=>({kind:'w1',unit:{id:i,risk:5,effort_boost:i===1,
    ...(i%2?{chunks:[{lines:i}]}:{hunt:true}),covers:Array(i).fill('file:x')}}));
  const ordered=schedule(jobs);
  assert.deepEqual(ordered.map(x=>x.unit.id),[1,10,9,8,7,6,5,4,3,2]);
  for(const width of [4,6,8]){
    let active=0,peak=0;
    const seen=[];
    await require('../src/lib/driver').runDynamicPool(ordered,width,async(task,enqueue)=>{
      seen.push(task.unit?.id||'reply');
      peak=Math.max(peak,++active);
      if(task.unit?.id===1) enqueue({kind:'w3'});
      await new Promise(r=>setImmediate(r));
      active--;
    },true);
    assert.equal(peak,width);
    assert.equal(seen.length,11);
    assert.equal(new Set(seen).size,11);
    assert.equal(seen.slice(0,width).filter(x=>x%2).length,width/2);
  }
});

test('B6 CLI fixture expands a short reference through validation and synthesis',()=>{
  const f=require('./fixtures/reviewer-repo').fixture();
  Object.assign(f.env,{ARW_LARGE_PR_LINES:'1',ARW_TEST_REPLY:'study-ref',CODEX_OUTPUT_SCHEMA:'0',
    ARW_GRAPH_MCP:'on',ARW_MAX_CALLS:'1',ARW_MAX_INPUT_TOKENS:'1',ARW_PACKET_COMPLETION:'targeted'});
  const run=f.start('--study','B6','--unbounded');
  assert.equal(run.status,0,run.stdout+run.stderr);
  const json=name=>require('../src/lib/util').readJson(require('node:path').join(f.attempt,name+'.json'));
  const result=json('result');
  assert.equal(result.status,'completed');
  assert.match(result.scopeHash,/^[a-f0-9]{64}$/);
  assert.equal(result.measurements.study,'B6');
  assert.ok(result.measurements.phases_ms.batch>0);
  assert.equal(json('session').maxCalls,null);
  const dir='review/revisions/'+json('review/context').context_id;
  assert.ok(Object.values(json(dir+'/receipts')).flat().some(r=>r.excerpt_refs===1));
  assert.equal(json(dir+'/mcp-manifest').reviewer_diffs,true);
});

test('study fingerprint includes exact caller lines and sites across transport profiles',()=>{
  const {fingerprint}=require('../src/lib/reviewer-study');
  const snap={files:[{path:'x'}],scope:{mode:'diff-only'},remote:{head:'a',target:'b'},base:'b'};
  const unit={id:'T1',roles:['technical'],study:'A1',checks:['x'],check_sites:{x:[{path:'x',line:5}]},
    impacts:[{id:'C1',from:{path:'x',line:1},to:{path:'x',symbol:'f'}}]};
  const hash=()=>fingerprint(snap,[unit]);
  const first=hash();
  unit.study='B6';
  unit.impacts[0].boundary={from:'a',to:'a',strict:true};
  assert.equal(hash(),first);
  unit.impacts[0].from.line++;
  assert.notEqual(hash(),first);
  unit.impacts[0].from.line--;
  unit.check_sites.x[0].line++;
  assert.notEqual(hash(),first);
});
test('P6 B7 one extra attempt requires host progress and obeys the global budget',async()=>{
  const opts={...request,requestId:session.newId(),study:'B7',maxCalls:5};
  assert.throws(()=>session.request({...opts,ticket:'API-1'}));
  await session.start(opts,{},async(active,dir)=>{
    const b=session.limits(active,dir);
    const send=(n,p)=>b.invoke('T1-b7-'+n,async()=>({ok:true}),{recordProgress:p});
    await send(1,0);await send(1,0);
    await assert.rejects(send(1,0),/NO_PROGRESS/);
    await send(2,0);await send(2,1);
    await send(2,2);
    assert.equal(b.check('T1-b7-3',1,5),'BUDGET_EXHAUSTED');
    return {status:'failed',reason:'fixture'};
  });
});

test('B7.2 allows a third attempt for resolved drafts only with stable obligations and a strict subset',async()=>{
  const opts={...request,requestId:session.newId(),study:'B7.2',maxCalls:30};
  await session.start(opts,{},async(active,dir)=>{
    const b=session.limits(active,dir);
    for(const [n,keys,p,ok] of [[1,['b'],11,true],[2,['a','b'],11,false],[3,['c'],11,false],
      [4,['a'],10,false],[5,['a','b','c'],11,false],[6,undefined,11,false]]) {
      const send=(nrows,rejectedKeys)=>b.invoke('T2-b7-'+n,async()=>({ok:true}),{recordProgress:nrows,rejectedKeys});
      await send(0,[]);
      await send(11,['a','b']);
      if(ok) {
        await send(p,keys);
        await assert.rejects(send(p,[]),/NO_PROGRESS/);
      } else await assert.rejects(send(p,keys),/NO_PROGRESS/);
    }
    return {status:'failed',reason:'fixture'};
  });
});
