'use strict';
const { scriptedExecutor } = require('../helpers');
const { runModelJob } = require('../../src/lib/driver');
const { packetPrompt } = require('../../src/lib/prompts');
const { validatePacket } = require('../../src/lib/validate');
const { outputSchema } = require('../../src/lib/schema');

// Always answer from the fixture, independently of what the prompt requests.
async function repairCase(runDir, size, missing, omitSummary, invalid = null) {
  const covers = Array.from({length:size}, (_,i) => 'file:f'+i+'.js');
  const unit = {id:'B1',kind:'business',desc:'checkout',roles:['technical'],covers,depends_on:[],checks:[],impacts:[]};
  const context = {context_id:'c0ffee',context_digest:'a'.repeat(64),inputs:[],
    source:{checkout:runDir,reviewable:covers.map(id=>id.slice(5)),changed:[]}};
  const sources = {context,code:()=>['return total;'],inputIds:()=>[],policyText:()=>''};
  const coverage = covers.map(id=>({id,disposition:'reviewed',note:'read return',
    evidence:[{kind:'code',path:id.slice(5),start_line:1,end_line:1,quote:'return total;'}]}));
  const evidence = coverage[0].evidence;
  const finding = {id:'B1-technical-F1',severity:'P2',confidence:'LIKELY',title:'Incorrect amount',
    asis:'Amount returned',tobe:'Discount applied',impact:'Overcharge',
    authority:{kind:'inferred',id:'engineering-judgement',source:evidence[0]},items:[],
    trigger:{given:'member',when:'checkout',then:'full price'},evidence,
    verification:{method:'inspected',detail:'read the calculation',evidence:[]},
    fix:{kind:'not_code',asis:'',tobe:'',reason:'policy decision'}};
  const expected = {schema_version:'1.0',context_digest:context.context_digest,unit_id:unit.id,
    role:'technical',dependency_refs:[],coverage,summary:'checked',item_verdicts:[],viewpoint_verdicts:[],
    impact_verdicts:[],findings:[finding],recommendation:'findings'};
  const draft = {...expected,coverage:coverage.slice(0,size-missing)};
  const patch = {};
  if (missing) patch.coverage = coverage.slice(size-missing);
  if (omitSummary) {
    delete draft.summary;
    patch.changes = [{path:'/summary',value:expected.summary}];
  }
  const executor = scriptedExecutor((prompt,opts,i)=>{
    if (!i) return JSON.stringify(draft);
    if (i===1 && invalid) {
      const bad = structuredClone(patch);
      if (invalid==='quote') bad.coverage[0].evidence[0].quote='fabricated';
      else bad.coverage[0].id = invalid==='existing' ? covers[0] : 'file:outside.js';
      return JSON.stringify(bad);
    }
    return JSON.stringify(patch);
  });
  const receipts = {};
  const env = {runDir,context,executor,log:()=>{},receipts,flushReceipts:()=>{},sources,verify:()=>[]};
  const role = 'technical';
  const result = await runModelJob(env,{unit,packetRole:role,model:'flash',label:'B1-technical',
    outRel:'packet.json',outputSchema:outputSchema('review','packet'),
    buildPrompt:(repair,opts)=>packetPrompt(runDir,context,{unit,role,dependencyRefs:[],packetPaths:[],repair,...opts}),
    validate:p=>validatePacket(p,{sources,unit,role,items:[],expectedDependencyRefs:[]})});
  return {result,expected,patch,calls:executor.calls,receipts:receipts['packet.json']};
}

module.exports = {repairCase};
