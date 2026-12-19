'use strict';
// Synthetic frozen lines, not executed applications. The scripted decisions
// are separate from the project manifest and never included in a prompt.
const {sha256}=require('../../src/lib/util');
const dims={
  boundary:['below','equal','above'],
  transaction:['after_first_write','after_second_write','rollback','compensation'],
  retry:['response_lost','same_key','different_key'],
  concurrency:['overlap','write_failure','consumer_effect','cancellation','completion_order'],
  compatibility:['old_old','old_new','new_old','new_new','rollback_new_data','flag_off','flag_on'],
  capacity:['timeout','nested_retries','load_limit']
};
const facts={
  boundary:['At 100 the discount applies.','return total > 100;','return total >= 100;','equal'],
  transaction:['Both writes commit or neither does.','a.save(x); commit(); b.save(y);','transaction(() => { a.save(x); b.save(y); });','rollback'],
  retry:['Credit once per operation key.','credit(nextId());','creditOnce(key);','same_key'],
  concurrency:['Concurrent writes must preserve all entries.','shared.add(x);','synchronizedAdd(shared,x);','overlap'],
  compatibility:['During rollback old readers must read new data.','writeV2Only(x);','writeV1AndV2(x);','rollback_new_data'],
  capacity:['All attempts must fit the configured capacity.','retry(4, () => retry(3, send));','retry(1, send);','load_limit']
};
const common=['invariant','entry','caller','change','write','receiver'];
const names=Object.keys(dims);
function scenario(family,variant,spec,{language=family==='retry'||family==='capacity'?'ts':'java',denied=false}={}){
  const [contract,risk,guard,gap]=facts[family],file='src/Service.'+language;
  const source=variant==='guard'?guard:risk;
  const keys=[...common,...dims[family]];
  const text=[contract,'entry(request);','dispatch(request);',source,'storage.save(result);','receiver.accept(result);',
    ...dims[family].map(k=>k==='load_limit'?'capacity = 100; requests = 20;':k+'(request);')];
  const refs={},evidence=[];
  for(const [i,k] of keys.entries()){
    const isSpec=k==='invariant'&&spec;
    const p=isSpec?'spec':k==='invariant'?'contract.txt':k==='receiver'&&family==='retry'?'api/Consumer.java':file;
    if((variant==='missing'&&k===gap)||(denied&&k==='receiver'))continue;
    const line=k==='invariant'?1:i+1;
    refs[k]={path:p,line,hash:sha256(text[i]),...(isSpec?{spec:true}:k==='invariant'?{revision:'base'}:{})};
    evidence.push({kind:isSpec?'input':'code',path:p,start_line:line,end_line:line,quote:text[i],
      ...(k==='invariant'&&!spec?{revision:'base'}:{})});
  }
  const input={id:'spec',kind:'requirement',sha256:sha256(contract)};
  const context={context_digest:'c'.repeat(64),source:{head_sha:'a'.repeat(40),base_sha:'b'.repeat(40)},inputs:spec?[input]:[]};
  const sources={context,inputIds:()=>spec?['spec']:[],input:()=>[contract],
    code:(p,rev)=>p==='contract.txt'&&rev==='base'?[contract]:p===file||(!denied&&p==='api/Consumer.java')?text:null};
  const plan={id:'flow1',family,paths:['src/**'],priority:'P2',independent:true,refs,...(spec?{spec_digest:input.sha256}:{})};
  const unit={id:'T1',kind:'technical',roles:['technical'],covers:['file:'+file],checks:[],required:true};
  const parsed=[{path:file,hunks:[{lines:[{type:'+',text:source,new_line:4}]}]}];
  const expected=variant==='risk'?'supported':variant==='guard'?'refuted':'cannot_determine';
  function answer(id){
    const finding='T1-technical-F1';
    const checks=keys.map(k=>{
      const idx=evidence.findIndex(e=>e.path===refs[k]?.path&&e.start_line===refs[k].line);
      const result=idx===-1?'unknown':common.includes(k)||variant==='risk'&&(k===gap||k==='write_failure')?'supported':'refuted';
      return {id:k,result,reason:idx<0?'Missing frozen source for '+k:'Compare '+k+' at the assigned line against the invariant.',evidence_indices:idx<0?[]:[idx]};
    });
    const v={id,verdict:denied?'cannot_determine':expected,trigger:'The configured input is processed.',counter_evidence:'Inspect the effective guard before claiming a violation.',
      impact:'The resulting storage state depends on the observed path.',evidence,checks,finding_ids:variant==='risk'&&!denied?[finding]:[]};
    const site=evidence.find(e=>e.path===file&&e.start_line===4);
    const f={id:finding,severity:'P2',confidence:'LIKELY',category:'defect',title:'The configured output breaks its contract',
      asis:'The current path produces inconsistent state.',tobe:'Preserve the contract across calls.',items:[],
      trigger:{given:'A configured request',when:'The handler runs',then:'Unexpected output is stored'},
      impact:v.impact,authority:{kind:'inferred',id:'engineering-judgement',source:site},
      evidence:[site],verification:{method:'inspected',detail:'Compared source and frozen rule.',evidence:[site]},
      fix:{kind:'code_change',asis:source,tobe:guard,reason:'Restore the expected outcome for this case.'}};
    return {schema_version:'1.0',unit_id:'T1',role:'technical',context_digest:context.context_digest,
      coverage:[{id:'file:'+file,disposition:'reviewed',note:'Inspect changed path',evidence:[site]}],
      summary:'Inspected synthetic source',dependency_refs:[],item_verdicts:[],impact_verdicts:[],viewpoint_verdicts:[],
      hypothesis_verdicts:[v],findings:v.finding_ids.length?[f]:[],recommendation:v.finding_ids.length?'findings':'no_findings'};
  }
  return {family,language,variant,spec,unit,plan,parsed,sources,expected:denied?'cannot_determine':expected,keys,answer};
}
const policyRules=[
  {id:'PRJ-PAY-1',source:'DEMO ADR-PAY-01',paths:['products/payments/**','shared/events/**'],security:false},
  {id:'PRJ-ORD-1',source:'DEMO ADR-ORD-02',paths:['products/orders/**','shared/events/**'],security:false},
  {id:'PRJ-DATA-1',source:'DEMO ORG-DATA-03',paths:['products/payments/**','products/orders/**','shared/events/**'],security:true}
];
const checklist=policyRules.map(r=>'- '+r.id+': Review product contract.\n  - source: '+r.source+'\n  - paths: '+r.paths.join(', ')+'\n  - security: '+r.security+'\n').join('');
const manifest={repo:'acme/commerce',owner:'fixture-owner',checklist_sha256:sha256(checklist),rules:policyRules,scenarios:[]};
const [p,o,d]=policyRules.map(r=>r.id);
const policyCases=[
  ['payments','products/payments/Charge.java','+',[p,d]],
  ['orders','products/orders/Listener.java','+',[o,d]],
  ['shared','shared/events/V2.java','+',[p,o,d]],
  ['deleted','shared/events/V1.java','-',[p,o,d]],
  ['website','website/index.html','+',[]],
  ['missing','products/payments/Charge.java','+',[],true],
  ['wrong','products/payments/Charge.java','+',[],true],
  ['drift','products/orders/Listener.java','+',[],true],
  ['moved','core/Charge.java','+',[p,d]]
];
module.exports={names,scenario,policyCases,manifest,checklist};
