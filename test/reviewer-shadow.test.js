'use strict';
// Seen on appsmithorg/appsmith#21720. Shadow classified V0_4 as
// invalid even though the same response passed with recovery enabled.
const test = require('node:test');
const assert = require('node:assert/strict');
const {tmpDir,scriptedExecutor} = require('./helpers');
process.env.ARW_RUNS_DIR = tmpDir('reviewer-shadow-');
Object.assign(process.env,{ARW_EXECUTOR:'codex',CODEX_OUTPUT_SCHEMA:'0',ARW_PACKET_COMPLETION:'targeted'});
const {runModelJob} = require('../src/lib/driver');
const {validatePacket} = require('../src/lib/validate');

test('shadow applies the reviewer checks to a private candidate, never to the repair loop',async()=>{
  const code=n=>({kind:'code',path:'x.js',start_line:n,end_line:n,quote:'return total;'});
  const ctx={context_digest:'b'.repeat(64),context_id:'012abc',source:{checkout:'.'},inputs:[{id:'reviewer-snapshot'}]};
  const unit={id:'T1',roles:['technical'],hunt:true,kind:'viewpoint',checks:[],impacts:[],depends_on:[],
    covers:['viewpoint:V0','file:x.js'],evidence_contract:{mode:'required',repo:'x/y',refs:[{id:'EG-1',path:'z.js',line:1}]}};
  const sources={context:ctx,code:()=>['return total;','return total;'],inputIds:()=>[],policyText:()=>''};
  const sentence='A surcharge is charged on a discounted item';
  const f={id:'T1-technical-F1',severity:'P2',confidence:'LIKELY',title:'Incorrect amount',
    asis:'Amount returned',tobe:'Discount applied',impact:'Overcharge',
    authority:{kind:'inferred',id:'engineering-judgement',source:code(1)},
    trigger:{given:'member',when:'checkout',then:'full price'},
    verification:{method:'inspected',detail:'read calculation',evidence:[code(1),code(2)]},
    evidence:[code(1),code(2)],fix:{kind:'not_code',asis:'',tobe:'',reason:'policy decision'},
    evidence_links:{sources:[{evidence_index:0,role:'trigger'},{evidence_index:1,role:'impact'}],
      supports:[sentence],counter_evidence:[],graph_status:'NOT_APPLICABLE',limitations:[]}};
  const draft={schema_version:'1.0',context_digest:ctx.context_digest,unit_id:unit.id,role:'technical',dependency_refs:[],
    coverage:[{id:'viewpoint:V0',disposition:'reviewed',note:'read return',evidence:[code(1)]}],summary:'checked',
    item_verdicts:[],viewpoint_verdicts:[],impact_verdicts:[],recommendation:'findings',findings:[f]};
  const validate=p=>validatePacket(p,{sources,unit,role:'technical',items:[],expectedDependencyRefs:[]});
  for (const bad of [false,true]) for(const mode of ['off','on','shadow']){
    const raw=JSON.stringify(draft).replaceAll('},{"kind":"code"','}},{"kind":"code"')
      .replace(sentence,bad?'EG-unknown':sentence);
    const executor=scriptedExecutor(()=>raw);
    executor.reviewAdmission=()=>executor.calls.length?'NO_PROGRESS':null;
    const env={runDir:tmpDir('rv-probe-'),reviewer:true,context:{...ctx,execution:{json_recovery:mode}},
      executor,sources,receipts:{},verify:()=>[],flushReceipts:()=>{},log:()=>{}};
    const job=await runModelJob(env,{unit,packetRole:'technical',label:'T1-technical',outRel:'p.json',
      model:'local',buildPrompt:()=>'review',validate});
    const receipt=env.receipts['p.json'][0];
    const accepted=mode==='on'&&!bad;
    assert.equal(executor.calls.length,1);
    assert.equal(job.status==='EXECUTED_PASS',accepted,JSON.stringify(receipt.errors));
    assert.equal(Boolean(receipt.output_sha256),accepted);
    if(mode==='off')assert.equal(receipt.json_recovery,undefined);
    else{
      assert.equal(receipt.json_recovery.strategy,'paired_evidence_braces');
      assert.equal(receipt.json_recovery.validation_passed,!bad,mode+' validation');
      assert.equal(receipt.json_recovery.model_retry_avoided,accepted);
    }
    if(mode==='shadow')assert.equal(receipt.filled_fields,undefined);
    if(accepted){
      assert.deepEqual(job.value.findings[0].items,[]);
      assert.deepEqual(job.value.findings[0].evidence_links.limitations,['Unlinked supports: '+sentence]);
      assert.deepEqual(job.value.findings[0].evidence,f.evidence);
    }
  }
});
