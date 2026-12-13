'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {tmpDir}=require('./helpers');
const audit=require('../scripts/hypothesis-audit');
const {fastAnswers}=audit;
const {writeJsonAtomic,readJson}=require('../src/lib/util');

test('blind fast review requires a reason, keeps roots separate and refuses changed scores',t=>{
  const root=tmpDir('blind-fast-'),dir=path.join(root,'pack');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const cards=['A','B'].map(id=>({id,label:'trial-'+id,tool_sha256:'same',corpus_sha256:'same',finished_at:'ok',
    cases:[{id:'case',details:{findings:id==='A'?[]:[{id:'F'}]}}]}));
  const ev={blindExport(ids,{out}){
    fs.mkdirSync(out);
    writeJsonAtomic(path.join(out,'key.json'),{B001:{case:'case',run:'B',finding:'F'}});
    writeJsonAtomic(path.join(out,'items.json'),[{blind_id:'B001'}]);
    writeJsonAtomic(path.join(out,'labels.json'),{B001:'tp'});
  }};
  assert.equal(fastAnswers(ev,cards,dir).pending,1);
  writeJsonAtomic(path.join(dir,'reasons.json'),{B001:'Reviewed evidence independently'});
  writeJsonAtomic(path.join(dir,'roots.json'),{B001:'E1'});
  const result=fastAnswers(ev,cards,dir);
  assert.equal(result.pending,0);
  assert.equal(Object.values(readJson(result.file))[0].B.F.root,'E1');
  cards[0].changed=true;
  assert.throws(()=>fastAnswers(ev,cards,dir),/scorecards changed/);
  assert.throws(()=>fastAnswers(ev,cards.reverse(),dir),/completed/);
});

test('H01 records unresolved writes, safe operators and isolated state as questions only',()=>{
  const h=require('../src/lib/hypotheses');
  for (const [operator,origins] of [['flatMap',[['X.java',2,'ArrayList']]],['concatMap',[['X.java',2,'ArrayList']]],['flatMap',[]]]) {
    const unit={roles:['technical'],java_review:{ids:['JV05'],semantic:[
      {kind:'MUTATION',file:'X.java',line:4,callback:{operator,resolution:'UNRESOLVED'},origins}]}};
    h.attach([unit],{head_sha:'a'},{ARW_HYPOTHESIS_REVIEW:'on'});
    assert.equal(h.assigned(unit,'technical').length,origins.length);
    assert.ok(h.matrix([unit],[]).every(r=>r.verdict==='not_answered'));
  }
});

test('blind precision resamples PRs and suppresses intervals with pending answers',()=>{
  const {compare}=require('../scripts/hypothesis-matrix');
  const ev={pairedStats:()=>({})};
  const rows=['a','b'].map((id,i)=>({score:{id,cost:{input_tokens:10},details:{expected:[]}},repeat:1,groups:i?['fp']:[],pending:0}));
  const right=rows.map(r=>({...r,groups:r.groups.map(()=>'tp')}));
  const x=compare(ev,rows,right,'tool');
  assert.equal(x.stats.blind_precision_diff.lo,1);
  assert.ok(x.stats.blind_precision_diff.n<10000);
  right[0].pending=1;
  assert.equal(compare(ev,rows,right,'tool').stats.blind_precision_diff,undefined);
});
