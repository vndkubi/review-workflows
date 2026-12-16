'use strict';
const budget=require('./context-budget');
const {compact,hybrid}=require('./context-compaction');

function locateSemantic(prompt,unit,options={}) {
  const facts=unit?.java_review?.semantic;
  if (!facts?.length) return {status:'absent',tokens:0};
  const presentation=options?.config?.semantic_presentation ?? process.env.ARW_SEMANTIC_PRESENTATION ?? 'legacy';
  const {text:section,view}=require('./java-business').promptWithView(unit,process.env,presentation);
  if (!view) return {status:'absent',tokens:0};
  const lfStart=prompt.indexOf(section);
  const lfDup=lfStart>=0 && prompt.lastIndexOf(section)!==lfStart;
  const sectionCrlf=section.includes('\n') ? section.replace(/\n/g,'\r\n') : null;
  const crlfStart=sectionCrlf && prompt.includes('\r\n') ? prompt.indexOf(sectionCrlf) : -1;
  const crlfDup=crlfStart>=0 && prompt.lastIndexOf(sectionCrlf)!==crlfStart;
  if (lfStart<0 && crlfStart<0) return {status:'absent',tokens:0,view,section,presentation};
  if ((lfStart>=0 && crlfStart>=0) || lfDup || crlfDup) {
    return {status:'ambiguous',tokens:null,view,section,presentation};
  }
  const useCrlf=lfStart<0;
  const matchedSection=useCrlf ? sectionCrlf : section;
  const matchedView=useCrlf ? view.text.replace(/\n/g,'\r\n') : view.text;
  const start=useCrlf ? crlfStart : lfStart;
  const pos=matchedSection.indexOf(matchedView);
  if (pos<0 || matchedSection.lastIndexOf(matchedView)!==pos) {
    return {status:'ambiguous',tokens:null,view,section,presentation};
  }
  return {
    status:'found',offset:start+pos,matchLength:matchedView.length,newline:useCrlf?'\r\n':'\n',
    tokens:Math.ceil(Buffer.byteLength(matchedView,'utf8')/3),view,section,presentation,
  };
}

function measureSemantic(prompt,unit,options={}) {
  return locateSemantic(prompt,unit,options).tokens;
}

function flattenImpacts(prompt,unit) {
  const callers=unit?.impacts;
  if (!callers?.length || !callers.every(c=>c && c.from && c.to)) return null;
  const {renderImpactChecks,impactLine}=require('./impact-checks');
  const grouped=renderImpactChecks(callers);
  const flat=callers.map(c=>`- ${impactLine(c)}`).join('\n');
  if (grouped===flat) return null;
  const lfStart=prompt.indexOf(grouped);
  const lfDup=lfStart>=0 && prompt.lastIndexOf(grouped)!==lfStart;
  const groupedCrlf=grouped.includes('\n') ? grouped.replace(/\n/g,'\r\n') : null;
  const crlfStart=groupedCrlf && prompt.includes('\r\n') ? prompt.indexOf(groupedCrlf) : -1;
  const crlfDup=crlfStart>=0 && prompt.lastIndexOf(groupedCrlf)!==crlfStart;
  if ((lfStart<0 && crlfStart<0) || (lfStart>=0 && crlfStart>=0) || lfDup || crlfDup) return null;
  const useCrlf=lfStart<0;
  const start=useCrlf ? crlfStart : lfStart;
  const matchedLen=useCrlf ? groupedCrlf.length : grouped.length;
  const replacement=useCrlf ? flat.replace(/\n/g,'\r\n') : flat;
  return prompt.slice(0,start)+replacement+prompt.slice(start+matchedLen);
}

// Transform only trusted runtime sections, never arbitrary JSON from source or PR text.
function candidates(prompt,unit,options={}) {
  const facts=unit?.java_review?.semantic;
  const base={prompt,delivery:'inline'};
  const list=[base];
  const flattened=flattenImpacts(prompt,unit);
  let seed=prompt;
  if (flattened && budget.measure(flattened,options).estimated_input_tokens<budget.measure(prompt,options).estimated_input_tokens) {
    seed=flattened;
    list.push({prompt:flattened,delivery:'inline',impacts_flattened:true});
  }
  if (!facts?.length) return list;
  const found=locateSemantic(seed,unit,options);
  if (found.status!=='found') return list;
  const {offset,matchLength,newline,tokens}=found;
  const add=(text,delivery)=>{
    const rendered=newline==='\r\n' ? text.replace(/\n/g,'\r\n') : text;
    const next=seed.slice(0,offset)+rendered+seed.slice(offset+matchLength);
    if (budget.measure(next,options).estimated_input_tokens<budget.measure(list.at(-1).prompt,options).estimated_input_tokens)
      list.push({prompt:next,delivery,semantic_tokens:Math.ceil(Buffer.byteLength(rendered,'utf8')/3)});
  };
  base.semantic_tokens=tokens;
  if (list.length>1) list[1].semantic_tokens=tokens;
  add(compact(facts),'compact');
  if (options?.hybrid) add(hybrid(facts),'hybrid');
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
module.exports={candidates,prepare,measureSemantic};
