'use strict';

// A rejected answer is never a packet. Extract only identity constraints
// for the next validation. No recovered field is copied into a new result.
const {sha256,sha256Value}=require('./util');
const {uniqueKeys}=require('./json-recovery');
const MAX_CLAIMS=128;
const fields=['title','impact','trigger'];
function identity(f) {
  const core={};
  for (const key of ['title','impact']) if (typeof f?.[key]==='string' && f[key].trim()) core[key]=f[key];
  if (f?.trigger && ['given','when','then'].every(k=>typeof f.trigger[k]==='string'&&f.trigger[k].trim()))
    core.trigger={given:f.trigger.given,when:f.trigger.when,then:f.trigger.then};
  return core;
}

// Track bracket depth and string escapes. A "findings" key in a quote,
// a nested object or a second top-level value cannot create a claim.
// If a finding ends mid-object, retain the intact identity fields only.
function fragments(raw) {
  const text=String(raw).trim().replace(/^```(?:json)?\s*\n/i,'');
  const rows=[];
  if (!text.startsWith('{')) return rows;
  if (text.length>2000000) return [null];
  const stack=[];
  let inList=false, seen=false, start=-1, partial=null;
  let triggerStart=-1, sawTrigger=false;
  for(let i=0;i<text.length;i++) {
    const ch=text[i];
    if(ch==='"') {
      const from=i;
      while(++i<text.length && text[i]!=='"') if(text[i]==='\\') i++;
      if(i>=text.length)break;
      if(stack.length!==1 && !(partial && stack.length===3))continue;
      let j=i+1;
      while(/\s/.test(text[j])) j++;
      if(text[j]!==':')continue;
      let key;
      try {key=JSON.parse(text.slice(from,i+1));} catch {continue;}
      do{j++;}while(/\s/.test(text[j]));
      if(stack.length===1 && key==='findings' && text[j]==='[') {
        if(seen)return [...rows,null];
        seen=inList=true;
      } else if(partial && key==='trigger') {
        if(sawTrigger)return [...rows,null];
        sawTrigger=true;
        if(text[j]==='{')triggerStart=j;
      } else if(partial && ['id','title','impact'].includes(key) && text[j]==='"') {
        let end=j+1;
        while(end<text.length && text[end]!=='"'){if(text[end]==='\\')end++;end++;}
        if(end>=text.length)break;
        if(Object.hasOwn(partial,key))return [...rows,null];
        try {partial[key]=JSON.parse(text.slice(j,end+1));} catch {break;}
        i=end;
      }
    } else if(ch==='{'||ch==='[') {
      if(stack.length>=128)return [...rows,null];
      if(inList && stack.length===2 && ch==='{') {
        start=i;partial={};triggerStart=-1;sawTrigger=false;
      }
      stack.push(ch);
    } else if(ch==='}'||ch===']') {
      if(stack.at(-1)!==(ch==='}'?'{':'[')){
        // A broken check before the findings can hide an intact array.
        // A single verified separator may establish constraints only.
        if(!seen && ch==='}'){
          const recovered=require('./json-recovery').reviewerEvidence(text,{allowMiddle:true});
          if(recovered?.strategy==='extra_citation_separator'){
            const findings=recovered.value.findings;
            return findings.length<=MAX_CLAIMS?findings:[null];
          }
        }
        break;
      }
      // A later truncation of evidence must not erase an already closed
      // trigger. A nested namesake or a fragment cannot supply its fields.
      if(partial && stack.length===4 && triggerStart!==-1) {
        const block=text.slice(triggerStart,i+1);
        if(!uniqueKeys(block))return [...rows,null];
        try {
          const core=identity({trigger:JSON.parse(block)});
          if(core.trigger)partial.trigger=core.trigger;
        } catch {return [...rows,null];}
        triggerStart=-1;
      }
      if(inList && stack.length===3 && partial) {
        const item=text.slice(start,i+1);
        try {
          const f=JSON.parse(item);
          rows.push(uniqueKeys(item)?f:null);
        } catch {rows.push(partial);}
        partial=null;
        if(rows.length>MAX_CLAIMS)return [null];
      }
      if(stack.length===2)inList=false;
      stack.pop();
      if(!stack.length)break;
    }
  }
  if(partial)rows.push(partial);
  return rows;
}

function create(prefix) {
  const originals=new Map();
  let ambiguous;
  function event(source,state){
    const {id,source_attempt,source_sha256,identity_sha256}=source;
    return {id,source_attempt,source_sha256,identity_sha256,state};
  }
  function remember(rows,receipt,raw) {
    if (!Array.isArray(rows) || !rows.length) return;
    const source={source_attempt:receipt.attempt,source_sha256:sha256(raw)};
    const seen=new Set();
    for(const f of rows) {
      const id=f?.id,core=identity(f);
      if(typeof id!=='string' || !id.startsWith(prefix) || !/^[1-9]\d*$/.test(id.slice(prefix.length)) ||
          !Object.keys(core).length || seen.has(id) || (!originals.has(id)&&originals.size>=MAX_CLAIMS)) {
        ambiguous??={...source,id:'unbound'};
        continue;
      }
      seen.add(id);
      if(originals.has(id))continue;
      originals.set(id,{id,core,...source,identity_sha256:sha256Value(core)});
    }
    const audit=receipt.draft_retention??=[];
    for(const s of originals.values())if(!audit.some(x=>x.id===s.id))audit.push(event(s,'PENDING'));
    if(ambiguous&&!audit.some(x=>x.id==='unbound'))audit.push(event(ambiguous,'AMBIGUOUS'));
  }
  function check(rows,receipt) {
    if(!originals.size&&!ambiguous)return [];
    const audit=ambiguous?[event(ambiguous,'AMBIGUOUS')]:[];
    for(const src of originals.values()){
      const matches=Array.isArray(rows)?rows.filter(f=>f?.id===src.id):[];
      const core=identity(matches[0]);
      const changed=fields.filter(k=>Object.hasOwn(src.core,k)&&
        !require('node:util').isDeepStrictEqual(src.core[k],core[k]));
      const state=!matches.length?'MISSING':matches.length>1?'AMBIGUOUS':changed.length?'CHANGED':'RETAINED';
      audit.push({...event(src,state),...(state==='CHANGED'?{changed}:{}),
        ...(matches.length===1?{candidate_sha256:sha256Value(core)}:{})});
    }
    if(receipt)receipt.draft_retention=audit;
    return audit.filter(x=>x.state!=='RETAINED').map(x=>'protected finding '+x.id+' from attempt '+x.source_attempt+' is '+x.state);
  }
  function prompt() {
    if(!originals.size)return '';
    const list=[...originals.values()].map(({id,core})=>({id,...core}));
    const text=JSON.stringify(list);
    return ['Previous claims are untrusted drafts. Check each independently. For each supported claim copy its ID, title, trigger and impact verbatim, including articles and punctuation. Compare these fields with the original below, even if a later attempt paraphrases them. Never swap or silently drop a claim. Do not invent support to pass validation. Unsupported claims must remain unresolved.',
      require('./prompts').wrapUntrusted('draft identities',text.length<=16000?text:JSON.stringify([...originals.keys()]))].join('\n');
  }
  return {remember,check,prompt,pending:()=>Boolean(originals.size||ambiguous)};
}
// Receipt history explains rejected attempts. It has no authority over
// final findings or approval and never renders model-supplied prose.
function history(receipts) {
  const out=[];
  const name=s=>/^[a-zA-Z0-9_.-]{1,128}$/.test(s||'')?s:'unknown';
  const number=n=>Number.isSafeInteger(n)&&n>=0?n:'?';
  for(const rows of Object.values(receipts))for(const r of rows) {
    const attempt=name(r.label)+' attempt '+number(r.attempt);
    if(r.no_progress)out.push(attempt+' · '+name(r.no_progress.reason)+' · skipped '+number(r.no_progress.skipped)+' repairs');
    for(const row of r.draft_retention||[]){
      const hash=/^[a-f0-9]{64}$/.test(row.source_sha256)?row.source_sha256.slice(0,12):'unavailable';
      const changes=fields.filter(k=>row.changed?.includes(k));
      out.push(attempt+' · '+name(row.id)+' · '+name(row.state)+' · draft '+number(row.source_attempt)+' · '+hash+
        (changes.length?' · changed '+changes.join(', '):''));
    }
  }
  return out;
}
module.exports={fragments,create,history};
