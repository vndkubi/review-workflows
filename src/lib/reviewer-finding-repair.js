'use strict';
// Immutable base. The relay has no authority to write or to accept a finding.
const {sha256Value}=require('./util');
const {safeKeys}=require('./packet-completion');
const {validateEvidence,validateFinding}=require('./validate');
const fields=['id','fix','replace_evidence','append_evidence','evidence_links'];
const tool={name:'arw_repair_finding',
  description:'Repair only changed fields on a rejected draft. Repeat all corrections from the immutable original each time. Check arw_get_pending.',
  inputSchema:{type:'object',additionalProperties:false,required:['retry','base_hash','changes'],properties:{
    retry:{type:'string'},base_hash:{type:'string'},changes:{type:'object',additionalProperties:false,properties:{
      id:{type:'string'},fix:{type:'object',additionalProperties:false,properties:{asis:{type:'string'},tobe:{type:'string'},reason:{type:'string'}}},
      replace_evidence:{type:'array',items:{type:'object',additionalProperties:false,required:['index','value'],
        properties:{index:{type:'integer'},value:{type:'object'}}}},
      append_evidence:{type:'array',items:{type:'object'}},evidence_links:{type:'object'}
    }}
  }}};
function exact(ev,sources) {
  try {
    return ev?.kind==='code'&&!validateEvidence(ev,sources,'record').length&&
      sources.code(ev.path,ev.revision,ev.repo,ev.source_ref_id)?.slice(ev.start_line-1,ev.end_line).join('\n')===ev.quote;
  } catch {return false;}
}
function describe(draft,sources) {
  if(!draft||!Array.isArray(draft.evidence)) return {};
  const verified=[],invalid=[];
  draft.evidence.forEach((ev,i)=>{
    if(ev?.kind==='code') (exact(ev,sources)?verified:invalid).push(i);
  });
  return {base_hash:sha256Value(draft),verified,invalid};
}
function only(object,keys) {
  return object&&typeof object==='object'&&!Array.isArray(object)&&Object.keys(object).length>0&&
    Object.keys(object).every(k=>keys.includes(k));
}
function apply(raw,prior,sources) {
  if(!prior?.base_hash||raw.base_hash!==prior.base_hash||raw.base_hash!==sha256Value(prior.draft))
    throw Error('Unknown retry or stale draft hash');
  const c=raw.changes;
  if(!safeKeys(raw)||!only(raw,['kind','retry','base_hash','changes'])||!only(c,fields))
    throw Error('Invalid finding delta');
  const value=structuredClone(prior.draft);
  if('id' in c) value.id=c.id;
  if('fix' in c) {
    if(!only(c.fix,['asis','tobe','reason'])||!value.fix) throw Error('Invalid fix delta');
    Object.assign(value.fix,c.fix);
  }
  if('evidence_links' in c) value.evidence_links=c.evidence_links;
  if('replace_evidence' in c) {
    if(!Array.isArray(c.replace_evidence)||!c.replace_evidence.length) throw Error('Expected indexed replacements');
    const seen=new Set();
    for(const pair of c.replace_evidence) {
      if(!only(pair,['index','value'])||!Number.isSafeInteger(pair.index)||!prior.invalid.includes(pair.index)||
        seen.has(pair.index)||pair.value?.kind!=='code'||exact(value.evidence[pair.index],sources))
        throw Error('Replace only invalid code evidence by index');
      value.evidence[pair.index]=pair.value;
      seen.add(pair.index);
    }
  }
  if('append_evidence' in c) {
    if(!Array.isArray(c.append_evidence)||!c.append_evidence.length||c.append_evidence.some(e=>e?.kind!=='code'))
      throw Error('Append code evidence only');
    for(const ev of c.append_evidence) value.evidence.push(ev);
  }
  return {kind:'finding',retry:raw.retry,value};
}
// No search outside the declared span. Accept only indentation, trailing
// delimiters and at most one extra line already inside the cited range.
function recover(value,sources) {
  const edits=[];
  for(const [index,ev] of value.evidence.entries()) {
    if(ev.kind!=='code'||ev.anchor||ev.repo||!ev.quote?.trim()||ev.start_line<1||
      ev.end_line<ev.start_line||exact(ev,sources)||require('node:path').isAbsolute(ev.path)||
      ev.path.split('/').includes('..')) continue;
    const lines=sources.code(ev.path,ev.revision);
    if(!lines||ev.end_line>lines.length) continue;
    const full=lines.slice(ev.start_line-1,ev.end_line).join('\n'),q=ev.quote.trim();
    if(full.length>1000000||!full.includes(q)||full.indexOf(q)!==full.lastIndexOf(q)) continue;
    const pos=full.indexOf(q),tail=full.slice(pos+q.length);
    if(!/^[ \t]*$/.test(full.slice(0,pos))||!/^[,;]?[ \t]*(?:\n[^\n]*)?$/.test(tail)) continue;
    const next={...ev,quote:full};
    if(!exact(next,sources)) continue;
    edits.push({id:value.id,index,before:sha256Value(ev),after:sha256Value(next)});
    value.evidence[index]=next;
  }
  return edits;
}
// A checkpoint is never an accepted finding. Only stage exact code and
// independently valid fields. The complete validator still runs on submission.
function checkpoint(base,candidate,env,protect) {
  const next=structuredClone(base);
  const {sources}=env;
  for(const [i,ev] of candidate.evidence.entries()) {
    if(i<base.evidence.length) {
      if(!exact(base.evidence[i],sources)&&exact(ev,sources)) next.evidence[i]=ev;
    } else if(i===next.evidence.length&&exact(ev,sources)) next.evidence.push(ev);
  }
  // A skipped append must not shift link indexes onto a different source.
  if(candidate.evidence_links && next.evidence.length===candidate.evidence.length &&
      !require('./evidence-graph').validate({...next,evidence_links:candidate.evidence_links},env.unit).length) {
    const linked={...next,evidence_links:candidate.evidence_links};
    try {protect(base,linked,env.unit,sources);next.evidence_links=linked.evidence_links;}
    catch { /* Preserve verified roles and linked IDs. */ }
  }
  for(const field of ['asis','tobe','reason']) {
    if(candidate.fix[field]===next.fix[field]) continue;
    const trial={...next,fix:{...next.fix,[field]:candidate.fix[field]}};
    const errors=validateFinding(trial,{...env,role:'technical',items:[]});
    if(!errors.some(e=>e.startsWith('$.findings[0].fix.'+field+':'))) next.fix=trial.fix;
  }
  protect(base,next,env.unit,sources);
  return next;
}
const incrementalTool={...tool,description:'Repair a rejected draft using its latest base_hash. Check arw_get_pending after each patch. Valid fields may persist even on rejection. Read arw_get_finding again before retrying.'};
// Advisory only. Same-task entries are never votes in the synthesis cluster.
function possibleDuplicates(records,rejected) {
  const entries=records.filter(r=>r.kind==='finding').map(r=>({value:r.value,draft:false}));
  for(const issue of rejected) {
    if(!issue.shaped||!issue.verified?.length) continue;
    const {draft}=issue;
    entries.push({value:{...draft,evidence:issue.verified.map(i=>draft.evidence[i])},draft:true});
  }
  const pairs=[];
  for(let i=0;i<entries.length;i++) {
    const a=entries[i].value;
    for(let j=i+1;j<entries.length;j++) {
      const b=entries[j].value;
      if(a.id===b.id) continue;
      const overlap=a.evidence.some(x=>x.kind==='code'&&b.evidence.some(y=>y.kind==='code'&&
        x.path===y.path&&x.repo===y.repo&&x.source_ref_id===y.source_ref_id&&
        (x.revision||'reviewed')===(y.revision||'reviewed')&&x.start_line<=y.end_line&&y.start_line<=x.end_line));
      if(!overlap) continue;
      const {words,jaccard,isDuplicate}=require('./cluster');
      if(jaccard(words(a.title),words(b.title))>=0.5&&isDuplicate(a,b))
        pairs.push({ids:[a.id,b.id].sort(),draft:entries[i].draft||entries[j].draft});
    }
  }
  return pairs;
}
module.exports={tool,incrementalTool,describe,apply,exact,recover,checkpoint,possibleDuplicates};
