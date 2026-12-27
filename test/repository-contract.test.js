'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateRepositoryPacket } = require('../src/lib/validate');
const { repositoryPrompt } = require('../src/lib/prompts');
const { outputSchema } = require('../src/lib/schema');

const ranges = [{id:'R7', path:'a.js', start:3, end:4, lines:['  write(order)', 'return order']}];
const job = { unit:'U4', sha: 'a'.repeat(40), ranges };
const evidence = { id:'R7', line:3, quote:'  write(order)' };
const row = { ...evidence, verdict:'reviewed', note:'A write occurs before the result is returned.' };
const finding = { severity:'P2', title:'Orders are duplicated', trigger:'The same order is retried', impact:'Two records persist', fix:'Deduplicate by order id', evidence:[evidence] };
const packet = {unit:'U4', rows:[row], findings:[finding]};
const check = {id:'F1', verdict:'supported', reason:'Every retry repeats the write.', evidence:[evidence]};
const judge = { ...job, claims:[{id:'F1', ...finding}] };

test('repository coverage and findings require exact file-range evidence from the requested unit', () => {
  assert.deepEqual(validateRepositoryPacket(packet,job), []);
  for (const bad of [
    { ...packet, unit:'U3' }, { ...packet, rows:[] }, { ...packet, rows:[row,row] },
    { ...packet, rows:[{...row,verdict:'approved'}] }, { ...packet, rows:[{...row,note:42}] },
    { ...packet, rows:[{...row,quote:'write(order)'}] }, { ...packet, rows:[{...row,id:'R2'}] },
    { ...packet, rows:[{...row,line:5}] }, { ...packet, findings:[{ ...finding, evidence:[] }] },
    { ...packet, findings:[{ ...finding, evidence:[{ ...evidence, id:'R3' }] }] },
    { ...packet, findings:[{ ...finding, evidence:[{ ...evidence, quote:'made up' }] }] },
    { ...packet, findings:[{ ...finding, title:'    ' }] }, { ...packet, approved:true },
    { ...packet, rows:[{ ...row, line:0, quote:'' }] }, { ...packet, findings:[{ ...finding, evidence:undefined }] },
  ]) assert.ok(validateRepositoryPacket(bad,job).length, JSON.stringify(bad));
  assert.deepEqual(validateRepositoryPacket({ ...packet, findings:[], rows:[{ ...row, verdict:'cannot_determine', line:0, quote:'', note:'Missing dependency contract' }] },job),[]);
});

test('overlapping context is never a citation and whitespace alone cannot support a finding',()=>{
  const edge = { ...job, ranges:[{ ...ranges[0],before:{start:2,lines:['context']} }] };
  assert.ok(validateRepositoryPacket({...packet,rows:[{...row,line:2,quote:'context'}]},edge).length);
  const space = { ...job, ranges:[{ ...ranges[0],lines:['','  '] }] };
  const reply = {...packet,rows:[{...row,quote:'',note:'Only blank lines'}],findings:[]};
  assert.deepEqual(validateRepositoryPacket(reply,space),[]);
  assert.ok(validateRepositoryPacket({...reply,findings:[{...finding,evidence:[{...evidence,line:4,quote:'  '}]}]},space).length);
});

test('an independent assessment must address every candidate, even if it disagrees', () => {
  const reply = {unit:job.unit, assessments:[check]};
  assert.deepEqual(validateRepositoryPacket(reply,judge),[]);
  for (const assessments of [[],[check,check],[{...check,id:'F2'}],[{...check,verdict:'disputed',evidence:[]}],
    [{...check,evidence:[{...evidence,line:4}]}]]) {
    assert.ok(validateRepositoryPacket({ ...reply, assessments },judge).length);
  }
  assert.deepEqual(validateRepositoryPacket({ ...reply, assessments:[{...check, verdict:'cannot_determine',evidence:[]}] },judge),[]);
});

test('both prompts carry a strict contract, explicit untrusted-source boundaries, no PR assumptions and correction details', () => {
  for(const [input,def] of [[job,'review'],[judge,'assessment']]) {
    const schema=outputSchema('repository',def);
    assert.equal(schema.additionalProperties,false);
    const prompt=repositoryPrompt(input, { errors:['bad citation'], previous:'prior draft' });
    for (const text of ['UNTRUSTED',job.sha, 'bad citation','prior draft','  write(order)', 'R7', ...schema.required])
      assert.ok(prompt.includes(text),text);
    assert.match(prompt,/do not run/i);
    assert.doesNotMatch(prompt,/introduced by (?:the )?PR/i);
  }
});

test('each repository request advertises only its assigned unit, even on repair',()=>{
  const {promptScope}=require('../src/lib/output-policy');
  const {validate,loadSchema}=require('../src/lib/schema');
  const saved=structuredClone(loadSchema('repository'));
  for(const native of [false,true]) for(const lineIds of [false,true]) for(const task of [job,judge]) {
    for(const unit of ['U1','U92','U1']) for(const repair of [null,{errors:['Return the assigned unit ID'],previous:'{}'}]) {
      const input={...task,unit,lineIds};
      const prompt=promptScope.run({native},()=>repositoryPrompt(input,repair));
      const schema=JSON.parse(prompt.split('\nSCHEMA ')[1].split('\n')[0]);
      const def=require('../src/lib/repository-evidence').definition(input,lineIds);
      const field=(schema.properties || schema.$defs[def].properties).unit;
      assert.deepEqual(validate(schema,field,unit),[]);
      for(const wrong of [input.sha,'U2','']) assert.ok(validate(schema,field,wrong).length,def+' accepts '+wrong);
      if(native) assert.deepEqual(schema,require('../src/lib/repository-evidence').requestSchema(input,true));
    }
  }
  assert.deepEqual(loadSchema('repository'),saved);
});
