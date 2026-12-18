'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {coverage}=require('../src/lib/reviewer-snapshot');
const boundaries=require('../src/lib/reviewer-boundaries');
const edge=(file,line)=>({from:{path:file,line},to:{path:'api.js',symbol:'api'},confidence:'resolved',level:1});
function plan(frontier_capped=0){
  const a={id:'T1',kind:'technical',roles:['technical'],covers:['file:api.js'],impacts:[{id:'C1',...edge('user.js',2)}]};
  const b={id:'T2',kind:'technical',roles:['technical'],covers:['file:user.js'],impacts:[]};
  const review={units:[a,b]};
  const impact={edges:[edge('user.js',2)],extra_callers:[edge('external.js',7)],changed:[{path:'api.js',symbol:'api',lines:[3,4]}]};
  boundaries.plan(review,[],{...impact,frontier_capped});
  return review;
}
test('preserve existing caller IDs and add a separate verdict per external call',()=>{
  const review=plan();
  assert.deepEqual(review.units[0].chunks[0].callers,['C1','C2']);
  const [c,e]=review.units[0].impacts;
  assert.equal(c.boundary.from,'T2.1');
  assert.equal(e.boundary.from,'external');
  const cite=(path,n)=>({kind:'code',path,start_line:n,end_line:n,quote:'api()'});
  const ev=[cite('user.js',2),cite('api.js',3)];
  assert.ok(boundaries.both(c,ev));
  assert.ok(!boundaries.both(c,[ev[0]]));
  assert.ok(!boundaries.both(c,[ev[0],cite('api.js',5)]));
  assert.ok(!boundaries.both(c,[cite('user.js',1),ev[1]]));
  assert.ok(!boundaries.both(c,[{...ev[0],revision:'base'},ev[1]]));
});
test('a caller gap keeps both touched files open even if the two packets reviewed each file',()=>{
  const review=plan();
  const files=[{path:'api.js'},{path:'user.js'}];
  const packets=review.units.map(u=>({unit_id:u.id,role:'technical',packet:{coverage:[{id:u.covers[0],disposition:'reviewed'}]}}));
  const summary={items:[],checks:[],leads:[],impacts:[{unit_id:'T1',caller:'C1',verdict:'cannot_determine'},{unit_id:'T1',caller:'C2',verdict:'compatible'}]};
  assert.equal(coverage(files,review,packets,summary).reviewed,0);
  summary.impacts[0].verdict='compatible';
  assert.equal(coverage(files,review,packets,summary).reviewed,2);
  const capped=coverage(files,plan(317),packets,summary);
  assert.equal(capped.reviewed,2);
  assert.match(capped.gaps.join(' '),/317/);
  summary.checks.push({unit_id:'T1',viewpoint:'CK-X',verdict:'not_answered'});
  assert.equal(coverage(files,review,packets,summary).reviewed,1);
  assert.equal(coverage(files,review,packets.slice(0,1),{...summary,checks:[]}).reviewed,0);
});
