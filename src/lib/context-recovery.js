'use strict';
const budget=require('./context-budget');
const {compact,hybrid}=require('./context-compaction');

// Transform only the trusted Java section, never arbitrary JSON from source or PR text.
function candidates(prompt,unit,options) {
  const facts=unit?.java_review?.semantic;
  const base={prompt,delivery:'inline'};
  const list=[base];
  if (!facts?.length) return list;
  const section=require('./java-business').prompt(unit);
  const raw=JSON.stringify(facts);
  const start=prompt.indexOf(section);
  if (start<0 || prompt.lastIndexOf(section)!==start || !section.includes(raw)) return list;
  const offset=start+section.indexOf(raw);
  const add=(text,delivery)=>{
    const next=prompt.slice(0,offset)+text+prompt.slice(offset+raw.length);
    if (budget.measure(next,options).estimated_input_tokens<budget.measure(list.at(-1).prompt,options).estimated_input_tokens)
      list.push({prompt:next,delivery,semantic_tokens:Math.ceil(Buffer.byteLength(text)/3)});
  };
  base.semantic_tokens=Math.ceil(Buffer.byteLength(raw)/3);
  add(compact(facts),'compact');
  if (options.hybrid) add(hybrid(facts),'hybrid');
  return list;
}

function prepare(prompt,unit,options,force=false) {
  const cfg=options.config;
  const before=budget.measure(prompt,options);
  if (cfg.context_guard!=='enforce' || (!force && !before.blocked && cfg.semantic_delivery==='inline')) return null;
  const list=candidates(prompt,unit,options).slice(1);
  if (!list.length) return null;
  const next=list.find(x=>!budget.measure(x.prompt,options).blocked && (cfg.semantic_delivery!=='hybrid' || x.delivery==='hybrid')) || list.at(-1);
  return {...next,original_tokens:before.estimated_input_tokens};
}
module.exports={candidates,prepare};
