'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {inventory}=require('../scripts/assessment-evidence');
const {score}=require('../scripts/advisor-benchmark');
const {compare}=require('../scripts/assurance-compare');
const {sha256Value}=require('../src/lib/util');

test('external evidence is scoped, sanitized and never sufficient to pass a security control',()=>{
  const scope={profile:'web',revision:'a'.repeat(40)};
  const record={scope_digest:sha256Value(scope),revision:scope.revision,control:'session',
    id:'A1',kind:'assessment',tool:'review',version:'1',owner:'owner1',report:'report1',
    configuration_digest:'b'.repeat(64),authorization:'auth1',result:'reported_pass',notes:'private text'};
  const result=rows=>inventory(scope,rows).controls.find(c=>c.control==='session');
  assert.equal(result([]).status,'UNKNOWN');
  assert.equal(result([record]).status,'PARTIAL');
  assert.ok(!JSON.stringify(result([record])).includes('private text'));
  assert.equal(result([{...record,revision:'c'.repeat(40)}]).status,'STALE');
  assert.equal(result([{...record,result:'unavailable'}]).status,'UNKNOWN');
  assert.equal(result([record,{...record,id:'A2',result:'reported_fail'}]).status,'CONTRADICTED');
  assert.throws(()=>result([{...record,authorization:null}]));
  assert.throws(()=>result([record,record]));
  assert.throws(()=>result([{...record,owner:'ghp_'+'a'.repeat(25)}]));
});

test('advisor rubric rejects broken behavior regardless of aggregate, costs include rejected items',()=>{
  const a={id:'A',correctness:2,preservation:2,simplicity:2,fit:2,verifiability:2,input_tokens:5,output_tokens:2};
  const result=score([a,{...a,id:'B',preservation:0}]);
  assert.equal(result.rejected,1);
  assert.equal(result.accepted,1);
  assert.equal(result.input_per_accepted,10);
  assert.equal(score([{...a,input_tokens:null}]).input_per_accepted,null);
  assert.equal(result.sample,'INSUFFICIENT');
});

test('paired summary rejects drift and retains missing cases in planned count',()=>{
  const a={id:'A',assurance_controls:'settings',assurance_mode:'shadow',repeat:1,planned_cases:['one'],model:'gpt-6-luna',executor:'codex',effort:'high',
    tool_sha256:'a',corpus_sha256:'b',config_sha256:'c',cases:[{id:'one',repeat:1,clean:true,complete:true,
      usage_complete:true,cost:{input_tokens:10,output_tokens:2,cached_input_tokens:7},wall_ms:100,
      details:{expected:[]},unlabelled:0,verification_gaps:0}]};
  assert.equal(compare(a,{...a,tool_sha256:'bad'}).status,'INCOMPARABLE');
  const b=compare(a,{...a,id:'B',assurance_mode:'review',cases:[]});
  assert.equal(b.status,'PARTIAL');
  assert.equal(b.after.unrun,1);
  assert.equal(b.after.input,null);
  assert.equal(b.paired,null);
});
