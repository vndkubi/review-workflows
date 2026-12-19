'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'arw-p1-'));
Object.assign(process.env,{ARW_RUNS_DIR:root,ARW_LARGE_PR_LINES:'2000',ARW_LARGE_PR_FILES:'60'});
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
const {matrix,probe,tx}=require('./fixtures/phase1-quality');
const q=require('../src/lib/quality'),work=require('../src/lib/reviewer-work');
test('large and normal reviews retain every requested ID and exactly one owner',()=>{
  const {cells,boundary}=matrix();
  assert.deepEqual(boundary.map(x=>x.size.large),[false,true,false,true]);
  for(const cell of [...cells,...boundary])for(const j of cell.jobs){
    assert.deepEqual([...j.assigned].sort(),[...j.required].sort());
    assert.deepEqual(j.assembled,j.required);
    assert.equal(j.firstError,undefined);
    if(j.unit==='T1'&&cell.size.large)assert.equal(j.route,'records');
  }
});
test('caller, check, lead and hypothesis ownership survives resume and missing records stay open',()=>{
  const u={id:'T1',kind:'technical',roles:['technical'],study:'B7.1',covers:['file:a.ts'],
    chunks:[{paths:['a.ts'],lines:1}],impacts:[{id:'C1',from:{path:'b.ts'},to:{path:'a.ts'}}],
    checks:['CK-TX-2'],obligations:[{id:'H1'}],leads:[{id:'L1'}]};
  const owners=work.plan(u);
  assert.deepEqual(owners.flatMap(o=>o.keys),['file:a.ts','C1','CK-TX-2','L1','H1','flow']);
  const src={context:{context_digest:'c'.repeat(64)},code:()=>['const a = 1;']};
  const db=()=>require('../src/lib/reviewer-records').open(root,owners[0],u,src);
  const row={kind:'file',value:{id:'file:a.ts',disposition:'reviewed',note:'Read export',evidence:[
    {kind:'code',path:'a.ts',start_line:1,end_line:1,quote:'const a = 1;'}]}};
  assert.equal(db().submit([row]).accepted,1);
  assert.deepEqual(db().pending(),[]);
  assert.deepEqual(db().records(),[row]);
  const result=require('../src/lib/reviewer-assemble').assemble(u,src,db().records());
  assert.deepEqual(result.missing,['C1','CK-TX-2','L1','H1']);
  assert.equal(result.packet.viewpoint_verdicts[0].verdict,'cannot_determine');
  assert.ok(result.errors.length);
});
test('extra callers belong to technical work while Q3 retains both files and Q7 needs the old revision',()=>{
  const units=['a.ts','b.ts'].map((p,i)=>({kind:'technical',id:'T'+i,covers:['file:'+p],impacts:[]}));
  const edge={level:1,from:{path:'a.ts',line:1},to:{path:'b.ts',symbol:'b'},confidence:'resolved'};
  const extra=q.plan(units,[edge],['b.ts']);
  require('../src/lib/reviewer-boundaries').plan({units:[...units,...extra]},[],{extra_callers:[edge]});
  assert.equal(units[1].impacts.length,1);
  const cross=extra.find(u=>u.quality.includes('Q3'));
  assert.equal(work.recordUnit(cross),false);
  assert.deepEqual(cross.chunks.flatMap(c=>c.paths).sort(),['a.ts','b.ts']);
  const head=path=>({kind:'code',path}),a=head('a.ts'),b=head('b.ts');
  const row=(id,...evidence)=>({id:'viewpoint:'+id,disposition:'reviewed',evidence});
  assert.equal(q.supports(cross,row('Q3',a)),false);
  assert.ok(q.supports(cross,row('Q3',a,b)));
  assert.equal(q.supports(extra[0],row('Q7',a)),false);
  assert.ok(q.supports(extra[0],row('Q7',a,{...a,revision:'base'})));
  assert.ok(q.supports(extra[1],row('Q7',b)));
  assert.equal(q.inspect([cross],[]).rows.some(r=>r.verified),false);
});
test('two changed writes require both site quotes, including inside a wrapper',()=>{
  for(const kind of ['direct','wrapper']){
    for(const which of ['one','declaration','wide'])assert.match(tx(kind,which).errors.join(),/must quote each/);
    assert.deepEqual(tx(kind,'two').errors,[]);
    assert.deepEqual(tx(kind,'none','cannot_determine').errors,[]);
  }
  assert.ok(tx('missing','two').errors.length);
});
test('36 valid declaration rows cannot attest to behavior or execution',()=>{
  const rows=probe('B7.1','full',30,300).jobs[1].audit;
  assert.equal(rows.length,36);
  for(const r of rows){
    assert.equal(r.quote,'EXACT');
    assert.equal(r.scope,'COVERED');
    assert.equal(r.reasoning,'UNVERIFIED');
    assert.equal(r.execution,'NOT_EXECUTED');
  }
});
test('CLI with a forced large price change completes in both studies',()=>{
  for(const r of require('./fixtures/phase1-cli').cliCases()){
    assert.equal(r.exit,0,JSON.stringify(r.errors));
    assert.equal(r.status,'EXECUTED_PASS');
    if(r.mode==='deep')assert.equal(r.rows.filter(x=>x.verified).length,7);
  }
});
