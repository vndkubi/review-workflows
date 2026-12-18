'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {attention}=require('../src/web/reviewer-gaps');
const task=(unit_id,role='technical')=>({unit_id,role,status:'INCONCLUSIVE',error:'NO_PROGRESS'});
const row={status:'partial',decision:'NOT_RECORDED',tasks:[task('T1_vote')],
  gaps:['Unresolved obligation: T1/CK-CP-4/cannot_determine'],
  unresolved:[{unit_id:'T1',viewpoint:'CK-CP-4',note:'external callers',evidence:[{quote:'source'}]}]};

test('an inconclusive vote outside the gap list remains visible alongside external evidence',()=>{
  const before=structuredClone(row);
  const {groups,attention:a}=attention(row);
  assert.equal(groups.length,1);
  assert.match(groups[0].action,/downstream/);
  assert.deepEqual(a.standalone,[0]);
  assert.deepEqual(a.pending.map(t=>[t.index,t.groups]),[[0,[]]]);
  assert.match(a.pending[0].action,/retry/i);
  assert.deepEqual(row,before);
});

test('attach each gap once and never attribute an ambiguous check to a different role',()=>{
  const raw=['T1/technical is INCONCLUSIVE','T1/domain is INCONCLUSIVE',
    'Missing job T1/domain',...row.gaps,'unassigned','unassigned'];
  const {groups,attention:a}=attention({...row,tasks:[task('T1'),task('T1','domain')],gaps:raw});
  assert.deepEqual(a.pending.map(t=>t.groups.map(i=>groups[i].items)),[[[raw[0]]],[[raw[1],raw[2]]]]);
  assert.deepEqual(a.standalone.map(i=>groups[i].items),[row.gaps,['unassigned','unassigned']]);
  assert.deepEqual([...a.pending.flatMap(t=>t.groups),...a.standalone].sort(),groups.map((_,i)=>i));
  assert.equal(groups[a.standalone[0]].note,'external callers');
});

test('unknown task coverage, completed reviews and stale snapshots never infer a decision',()=>{
  for (const tasks of [undefined,[]]) {
    const {attention:a}=attention({...row,tasks});
    assert.equal(a.taskCount,null);
    assert.deepEqual(a.standalone,[0]);
  }
  const pass={...task('A'),status:'EXECUTED_PASS'};
  const {attention:a,groups}=attention({tasks:[pass],status:'completed',gaps:[]});
  assert.deepEqual(a,{taskCount:1,pending:[],standalone:[]});
  assert.deepEqual(groups,[]);
  assert.equal(attention({...row,gaps:['stale snapshot']}).groups[0].category,'Stale snapshot');
});

test('the default view keeps task-only failures, local labels and same-head history separate',async()=>{
  const vm=require('node:vm');
  const current={...row,id:'a'.repeat(32),repo:'acme/shop',pr:1,head:'abc',started:'2026-01-03',
    files:[2,2],callers:[0,0],checks:[1,1],usage:{calls:3,missing:1}};
  const earlier={...current,id:'b'.repeat(32),started:'2026-01-02'};
  const attempts=[current,earlier,{...earlier,id:'c'.repeat(32),head:'def'}];
  const data={row:current,...attention(current),assessments:{entries:[{label:'Confirmed'}]},
    quality:{assessed:1,total:1,missed:0}};
  const ctx=vm.createContext({
    api:async(method,url)=>{
      assert.equal(method,'GET');
      return url.endsWith('comparisons')?{attempts}:data;
    },
    $main:{},h:(tag,props,...children)=>({tag,props,children,addEventListener(){}}),
    put:(el,...children)=>Object.assign(el,{children}),fmtTime:String,statusBadge:String
  });
  vm.runInContext(require('node:fs').readFileSync(require.resolve('../src/web/public/analysis.js'),'utf8'),ctx);
  const render=async()=>{
    await vm.runInContext('renderReviewAnalysis("")',ctx);
    return JSON.stringify(ctx.$main);
  };
  const html=await render();
  for(const term of ['T1_vote','Approval unavailable','external callers','Independent precision unknown',
    'Earlier sessions on this head · 1','Missing usage']) assert.ok(html.includes(term),term);
  assert.doesNotMatch(html,/Original validation messages · 0|"tag":"button"/);
  data.row={...current,status:'completed',tasks:[],gaps:[],decision:'changes_requested'};
  Object.assign(data,attention(data.row));
  const completed=await render();
  assert.match(completed,/changes_requested/);
  assert.match(completed,/Task coverage unknown/);
  assert.doesNotMatch(completed,/Approval unavailable|T1_vote/);
});
