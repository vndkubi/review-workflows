'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {scenario}=require('./fixtures/phase2');
const recovery=require('../src/lib/json-recovery');
test('missing code object openers are recoverable only at consecutive evidence slots on one finding',()=>{
  const p=JSON.parse(raw()),f=p.findings[0],e=f.evidence[0];
  assert.equal(e.kind,'code');
  const sequence=[e,e,e].map(x=>({kind:x.kind,...x}));
  f.verification.evidence=sequence;
  const bad=xs=>JSON.stringify(xs).replaceAll('},{"kind":"code"','}, "kind":"code"');
  const broken=bad(p),r=recovery.citationOpeners(broken);
  assert.equal(r?.inserted_chars,2);
  assert.deepEqual(r?.value,p);
  for(const invalid of [JSON.stringify(p),broken+'{}',broken.replace('"summary":','"summary":"","summary":'),
    bad({findings:[{other:sequence}]}),bad({evidence:sequence}),bad({findings:[f,f]}),
    bad({findings:[{verification:{evidence:[e,e,e,e]}}]}),broken.replaceAll('"quote":','"fake":')])
    assert.equal(recovery.citationOpeners(invalid),null);
});
test('boundary probe resolves draft citations on a copy, never adopts the probe or an invalid selection',()=>{
  const p=JSON.parse(raw()),f=p.findings[0];
  f.verification.evidence=['E0'];
  const broken=JSON.stringify(p).replace('},"impact":',',"impact":');
  const expand=q=>{const g=q.findings[0];if(g.verification.evidence[0]==='E0')g.verification.evidence=[g.evidence[0]];};
  assert.equal(recovery.findingBoundary(broken),null);
  assert.deepEqual(recovery.findingBoundary(broken,expand)?.value,p);
  assert.equal(recovery.findingBoundary(broken.replace('"E0"','"E10"'),expand),null);
});
const raw=()=>{const p=scenario('boundary','risk',false).answer('x');
  const f=p.findings[0],v=f.verification;delete f.verification;delete f.items; f.verification=v; f.items=[];
  f.trigger.then='Braces }} and escaped ","impact":" are content';
  return JSON.stringify({findings:p.findings,summary:p.summary,recommendation:p.recommendation});
};
for(const key of ['impact','items'])test('one missing delimiter before finding '+key+' restores the literal object only',()=>{
  const input=raw(),broken=input.replace('},"'+key+'":',',"'+key+'":');
  assert.throws(()=>JSON.parse(broken));
  const fixed=recovery.findingBoundary(broken);
  assert.deepEqual(fixed.value,JSON.parse(input));
  assert.equal(fixed.inserted_chars,1);
  for(const invalid of [input,broken+'{}',broken+'}',broken.slice(0,-1),broken.replace('"summary":','"summary":"","summary":'),
    broken.replace('"trigger":','"other":'),broken.replace('"given":','"then":"x","given":'),broken.replace('},"verification":',',"verification":'),
    '{"elsewhere":'+broken+'}',broken.replace('"findings":[','"other":[')])assert.equal(recovery.findingBoundary(invalid),null);
});
