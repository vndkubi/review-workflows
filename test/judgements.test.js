'use strict';
const {tmpDir}=require('./helpers');
const fs=require('node:fs');
const path=require('node:path');
const test=require('node:test');
const assert=require('node:assert/strict');
process.env.ARW_RUNS_DIR=tmpDir('arw-local-feedback-');
const j=require('../src/lib/judgements');
const {writeJsonAtomic}=require('../src/lib/util');

function fixture(pr) {
  const dir=path.join(process.env.ARW_RUNS_DIR,'prs','owner__repo__'+pr);
  const rev=path.join(dir,'review','revisions','0123456789abcdef');
  fs.mkdirSync(path.join(rev,'packets','technical'),{recursive:true});
  writeJsonAtomic(path.join(dir,'run.json'),{identity:{repo:'owner/repo',pr}});
  writeJsonAtomic(path.join(dir,'review','context.json'),{context_id:'0123456789abcdef'});
  writeJsonAtomic(path.join(rev,'context.json'),{source:{base_sha:'base'+pr,head_sha:'head'+pr}});
  writeJsonAtomic(path.join(rev,'validation.json'),{
    jobs:[{status:'EXECUTED_PASS',unit_id:'V0',role:'technical'}],
    hypotheses:[{id:'H01-1',rule:'H01',finding_ids:['F1']}]});
  writeJsonAtomic(path.join(rev,'packets','technical','V0.json'),{findings:[{id:'F1',evidence:[]}]});
  return dir;
}

test('only current cross-PR assessments can yield a human-approved reminder',()=>{
  const run=dir=>args=>j.command({_:args,reason:'private feedback',finding:'F1',label:'false_positive'},()=>dir);
  const a=run(fixture(1));
  a(['record']);
  assert.deepEqual(a(['propose']),[]);
  const b=run(fixture(2));
  b(['record']);
  const [proposal]=b(['propose']);
  assert.equal(proposal.rows.length,2);
  const approved=j.command({_:['approve',proposal.id],text:'Check serialization.'});
  const env={ARW_FEEDBACK_HINTS_FILE:approved.target};
  const hints=j.eligible({repo:'owner/repo',pr:3},env,j.snapshot(env).digest);
  assert.equal(hints.length,1);
  assert.ok(!JSON.stringify(hints).includes('private feedback'));
  assert.equal(j.eligible({repo:'owner/repo',pr:1},env,j.snapshot(env).digest).length,0);
  b(['disable',proposal.id]);
  assert.equal(j.eligible({repo:'owner/repo',pr:3},env,j.snapshot(env).digest).length,0);
  assert.throws(()=>b(['approve',proposal.id]));
});
