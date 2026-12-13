'use strict';
// Read only a selected run's local receipts. No prompt, code, path or error text is exported.
const path=require('node:path');
const {readJsonIfExists}=require('../src/lib/util');
const {jobStage}=require('../src/lib/eval-yield');

function summarize(entries) {
  const sum=(list,read)=>{
    const values=list.map(read);
    return values.length && values.every(n=>Number.isSafeInteger(n)&&n>=0) ? values.reduce((n,v)=>n+v,0) : null;
  };
  function tally(list) {
    const usage=k=>sum(list,r=>r.usage?.[k]);
    return {calls:list.length,repairs:list.filter(r=>r.mode==='repair').length,
      input_tokens:usage('input_tokens'),cached_input_tokens:usage('cached_input_tokens'),
      output_tokens:usage('output_tokens'),summed_model_ms:sum(list,r=>r.elapsed_ms),
      missing_usage:list.filter(r=>!Number.isSafeInteger(r.usage?.input_tokens)||!Number.isSafeInteger(r.usage?.output_tokens)).length,
      failed_validation:list.filter(r=>r.validation_errors>0).length};
  }
  return {total:tally(entries),stages:Object.fromEntries([...new Set(entries.map(r=>r.stage))].sort().map(stage=>
    [stage,tally(entries.filter(r=>r.stage===stage))]))};
}
function inspect(dir) {
  const entries=[];
  function collect(file,stage) {
    const data=readJsonIfExists(file,null);
    if(!data)return;
    for (const [key,list] of Object.entries(data)) {
      if (!Array.isArray(list)) throw Error('Invalid receipt list');
      for (const r of list) entries.push({...r,stage:stage(key)});
    }
  }
  const raw=readJsonIfExists(path.join(dir,'raw-review.json'));
  if (raw) {
    for(const r of raw.receipts) entries.push({...r,stage:'raw'});
  } else {
    const ticket=new Set(['research','requirements','requirements-audit','spec','analysis']);
    collect(path.join(dir,'work','receipts.json'),key=>ticket.has(key)?key:'other');
    collect(path.join(dir,'plan-work','receipts.json'),()=>'plan');
    const pointer=readJsonIfExists(path.join(dir,'review','context.json'));
    if (pointer) {
      if(!/^[a-f0-9]{16}$/.test(pointer.context_id))throw Error('Invalid context id');
      const root=path.join(dir,'review','revisions',pointer.context_id);
      const units=new Map((readJsonIfExists(path.join(root,'units.json'))?.units || []).map(u=>[u.id,u]));
      collect(path.join(root,'receipts.json'),key=>key.startsWith('advisor/')?'advisor':jobStage(key,units));
    }
  }
  if(!entries.length)throw Error('No receipts in selected run');
  return summarize(entries);
}
if(require.main===module)console.log(JSON.stringify(inspect(process.argv[2]),null,2));
module.exports={summarize,inspect};
