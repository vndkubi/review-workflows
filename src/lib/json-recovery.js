'use strict';

function mode(env=process.env) {
  return ['shadow','on'].includes(env.ARW_JSON_RECOVERY) ? env.ARW_JSON_RECOVERY : 'off';
}

// Only called after the normal parser rejects the response. No rewriting
// inside the first object, even for whitespace or escaped strings.
function recover(text) {
  let s=String(text||'').replace(/^\uFEFF/,'').trim();
  const fence=s.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/);
  if (fence) s=fence[1].trim();
  return scan(s,false);
}

// After a code citation only an array delimiter is legal. Accept a
// single extra brace before ] or the same damaged separator in a
// citation and its verification copy. Never combine recovery modes.
function reviewerEvidence(text,{allowMiddle=false}={}) {
  return scan(String(text || '').trim(),true,false,false,allowMiddle);
}

function citationLevel(stack,allowMiddle) {
  const field = i => stack[i] && [...stack[i]].at(-1);
  if(allowMiddle && stack.length===4 && stack[1]===null && field(2)==='evidence' && stack[3]===null &&
      ['coverage','viewpoint_verdicts','impact_verdicts','item_verdicts','lead_verdicts'].includes(field(0)))return field(0);
  if (stack[1] !== null || field(0) !== 'findings') return null;
  if (stack.length === 4 && field(2) === 'evidence' && stack[3] === null) return 'primary';
  if (stack.length === 5 && field(2) === 'verification' && field(3) === 'evidence' && stack[4] === null) return 'verification';
  return null;
}

// Seen on apache/camel#32135. Join a complete evidence array only to
// the exact runtime metadata suffix. Scan the joined object for duplicate
// keys, including escaped spellings. Never discard a field or a second value.
function rebuttal(text, known) {
  if (!known) return null;
  const s=String(text).trim();
  const suffix=','+JSON.stringify(known).slice(1);
  if (!s.endsWith(']}'+suffix)) return null;
  const joined=s.slice(0,-suffix.length-1)+suffix;
  return scan(joined,false,true);
}

function scan(s, evidenceOnly, joined=false, whole=false,allowMiddle=false) {
  if (!s.startsWith('{')) return null;
  const stack=[];
  let extra=-1, lastObject=-1;
  const pair=[];
  try {
    for (let i=0;i<s.length;i++) {
      const c=s[i];
      if (c==='"') {
        const start=i;
        while (++i<s.length && s[i]!=='"') if (s[i]==='\\') i++;
        if (i>=s.length) return null;
        let j=i+1;
        while (j<s.length && /\s/.test(s[j])) j++;
        if (s[j]===':') {
          const keys=stack.at(-1), key=JSON.parse(s.slice(start,i+1));
          if (!keys || keys.has(key)) return null;
          keys.add(key);
        }
      } else if (c==='{' || c==='[') {
        if (stack.length>=128) return null;
        if (c==='{') lastObject=i;
        stack.push(c==='{'?new Set():null);
      } else if (c==='}' || c===']') {
        if (evidenceOnly && extra<0 && c==='}' && s[i-1]==='}' && stack.at(-1)===null) {
          const level=citationLevel(stack,allowMiddle);
          if (!pair.length && s[i+1]===']' && level==='primary') {
            extra=i;
            continue;
          }
          if (level && pair.length<2 && s.slice(i+1,i+3)===',{') {
            const text=s.slice(lastObject,i), ev=JSON.parse(text);
            if (ev.kind!=='code' || typeof ev.quote!=='string') return null;
            if (pair.length && (pair[0].owner!==stack[2] || pair[0].level===level || pair[0].text!==text)) return null;
            pair.push({owner:stack[2],level,text,at:i});
            continue;
          }
        }
        if ((stack.pop()===null)!==(c===']')) return null;
        if (!stack.length) {
          if (whole) return i===s.length-1;
          if (evidenceOnly) {
            if (i!==s.length-1) return null;
            if (pair.length===2) {
              const [a,b]=pair;
              const value=JSON.parse(s.slice(0,a.at)+s.slice(a.at+1,b.at)+s.slice(b.at+1));
              return {value,removed_chars:2,strategy:'paired_evidence_braces'};
            }
            if (allowMiddle && pair.length===1 && extra<0) {
              const {at,level}=pair[0],left=s.slice(0,at),right=s.slice(at+1);
              const value=JSON.parse(left+right),probe=JSON.parse(left+',null'+right);
              if (!Array.isArray(value.findings)) return null;
              const section=level==='primary'||level==='verification'?'findings':level;
              if(!Array.isArray(value[section]))return null;
              const array=f=>level==='verification'?f?.verification?.evidence:f?.evidence;
              for(const [j,f] of value[section].entries()) {
                const xs=array(f), ys=array(probe[section][j]);
                if(!Array.isArray(xs) || xs.length+1!==ys?.length || xs.includes(null))continue;
                const i=ys.indexOf(null);
                if (i<1 || i>=xs.length || [xs[i-1],xs[i]].some(e=>e?.kind!=='code' ||
                    require('./schema').validateAgainst('review',e,'evidence').length))return null;
                return {value,removed_chars:1,strategy:'extra_citation_separator'};
              }
              return null;
            }
            if (extra<0) return null;
            const left=s.slice(0,extra), right=s.slice(extra+1);
            const value=JSON.parse(left+right);
            // Locate the affected array using a separate parse. Only the
            // untouched original bytes minus the extra brace are returned.
            const probe=JSON.parse(left+',null'+right);
            if (!Array.isArray(value.findings)) return null;
            const hit=value.findings.findIndex((f,j)=>Array.isArray(f?.evidence) &&
              probe.findings[j].evidence?.length===f.evidence.length+1);
            const last=value.findings[hit]?.evidence?.at(-1);
            if (last?.kind!=='code' || typeof last.quote!=='string') return null;
            return {value,removed_chars:1,strategy:'extra_evidence_brace'};
          }
          if (joined) {
            if (i!==s.length-1) return null;
            const value=JSON.parse(s);
            if (!Array.isArray(value.evidence) || !value.evidence.length) return null;
            return {value,removed_chars:1,strategy:'rebuttal_metadata'};
          }
          const tail=s.slice(i+1).replace(/[ \r\n\t]/g,'');
          if (!/^[}\]]{1,8}$/.test(tail)) return null;
          return {value:JSON.parse(s.slice(0,i+1)),removed_chars:tail.length};
        }
      }
    }
  } catch { return null; }
  return null;
}
// Only after JSON.parse succeeds. The parser collapses duplicate keys,
// so inspect the original spellings (including escaped keys) as well.
function uniqueKeys(s){return scan(s,false,false,true)===true;}
// Repeatedly missing the same delimiter can bury all later findings.
// Require every insertion to land on an actual trigger, checked on a
// second parse. Unresolved evidence still goes through the normal loop.
function repeatedTriggers(s){
  const offsets=[];
  for(const m of s.matchAll(/"\s*(?=,\s*"impact"\s*:)/g)){
    if(offsets.length>=8)return null;
    offsets.push(m.index+m[0].length);
  }
  if(offsets.length<2)return null;
  try {
    let text=s,probe=s;
    for(const at of [...offsets].reverse()){
      text=text.slice(0,at)+'}'+text.slice(at);
      probe=probe.slice(0,at)+',"__arw_boundary":true}'+probe.slice(at);
    }
    if(!uniqueKeys(text) || !uniqueKeys(probe))return null;
    const value=JSON.parse(text),check=JSON.parse(probe);
    if(!Array.isArray(value.findings))return null;
    let count=0;
    for(const [i,f] of value.findings.entries()){
      if(!check.findings[i]?.trigger?.__arw_boundary)continue;
      if(typeof f?.id!=='string'||typeof f.title!=='string'||typeof f.impact!=='string'||
          require('./schema').validateAgainst('review',f.trigger,'trigger').length)return null;
      count++;
    }
    if(count===offsets.length)return {value,strategy:'close_finding_triggers',inserted_chars:count,offsets,removed_chars:0};
  }catch{/* a second kind of damage is not recoverable */}
  return null;
}
// Only for an otherwise intact final finding. A closed trigger must
// precede impact, or a closed verification must precede items. Verify
// the exact boundary with a separate probe. Never return the probe.
function findingBoundary(raw,expand=null){
  const s=String(raw||'').trim();
  if(!s.startsWith('{')||!s.endsWith('}')||s.length>500000)return null;
  try{JSON.parse(s);return null;}catch{/* only rejected syntax */}
  const multiple=repeatedTriggers(s);
  if(multiple)return multiple;
  let result=null,tries=0;
  for(const m of s.matchAll(/,\s*"(impact|items)"\s*:/g)){
    if(++tries>32)return null;
    const left=s.slice(0,m.index),right=s.slice(m.index);
    // A duplicated closer can strand the rest of the finding in the
    // findings array. Probe the very same field as for a missing closer.
    const extra=left.endsWith('}}'),body=extra?left.slice(0,-2):left;
    const joined=body+'}'+right;
    if(!uniqueKeys(joined))continue;
    let value,probe;
    try{
      value=JSON.parse(joined);
      probe=JSON.parse(body+',"__arw_boundary":true}'+right);
    }catch{continue;}
    const key=m[1]==='impact'?'trigger':'verification';
    if(!Array.isArray(value.findings)||probe.findings.at(-1)?.[key]?.__arw_boundary!==true)continue;
    const candidate=expand?structuredClone(value):value;
    if(expand)try{expand(candidate);}catch{return null;}
    const f=candidate.findings.at(-1);
    if(!Object.hasOwn(f,m[1])||require('./schema').validateAgainst('review',f,'finding').length)continue;
    if(result)return null;
    result=extra?{value,strategy:'extra_finding_'+key,removed_chars:1,offset:m.index-1}:
      {value,strategy:'close_finding_'+key,removed_chars:0,inserted_chars:1,offset:m.index};
  }
  return result;
}
// A literal code quote immediately followed by a numbered source cannot
// be an object member. Prove the boundary by inserting a null slot in a
// separate parse. Both original slots must validate on an expanded copy.
function citationCloser(raw,expand,sources=null){
  const s=String(raw||'').trim();
  if(!expand||!s.startsWith('{')||!s.endsWith('}')||s.length>500000)return null;
  try{JSON.parse(s);return null;}catch{/* syntax errors only */}
  const boundary=/"quote"\s*:\s*"(?:[^"\\]|\\.)*["}](?=\s*,\s*"(?:[DB]\d+|D@[A-Za-z0-9_.-]{1,96}):\d+(?:-\d+)?"\s*[,\]])/g;
  if(!boundary.test(s))return null;
  const end=boundary.lastIndex,missingQuote=s[end-1]==='}',offset=missingQuote?end-1:end;
  if(boundary.test(s))return null;
  const left=s.slice(0,offset)+(missingQuote?'"}':'}'),right=s.slice(end);
  if(!uniqueKeys(left+right))return null;
  try{
    const value=JSON.parse(left+right),probe=JSON.parse(left+',null'+right);
    if(!Array.isArray(value.findings))return null;
    for(const [i,f] of value.findings.entries()){
      const xs=f?.evidence,ys=probe.findings[i]?.evidence;
      if(!Array.isArray(xs)||xs.includes(null)||ys?.length!==xs.length+1)continue;
      const j=ys.indexOf(null);
      if(j<1||j>=xs.length||xs[j-1]?.kind!=='code'||typeof xs[j]!=='string'||
        require('./schema').validateAgainst('review',xs[j-1],'evidence').length)return null;
      const candidate=structuredClone(value);
      expand(candidate);
      const checked=candidate.findings[i];
      if(checked.evidence?.[j]?.kind!=='code'||
        require('./schema').validateAgainst('review',checked,'finding').length)return null;
      if(missingQuote){
        // A brace can be code or syntax. Do not infer which on shape
        // alone, or accept whitespace normalization or fuzzy boundaries.
        const e=xs[j-1];
        if(!sources||e.repo!==undefined||e.source_ref_id!==undefined||!e.quote.trim()||
          e.start_line<1||e.end_line<e.start_line||e.end_line-e.start_line>=200||
          /[\\:\0\r\n]/.test(e.path)||e.path.split('/').some(p=>!p||p==='.'||p==='..'))return null;
        const lines=sources.code(e.path,e.revision);
        if(!lines||e.end_line>lines.length||lines.slice(e.start_line-1,e.end_line).join('\n')!==e.quote)return null;
        return {value,strategy:'close_code_quote',offset,inserted_chars:1,removed_chars:0};
      }
      return {value,strategy:'close_code_citation',offset,inserted_chars:1,removed_chars:0};
    }
  }catch{return null;}
  return null;
}
// A complete object followed by a bare "kind":"code" in an evidence
// array. Only insert the omitted opener. A separate parse identifies the
// exact affected slots without interpreting text inside quotes.
function citationOpeners(raw,expand=null,allowVerdicts=false){
  const s=String(raw||'').trim();
  if(!s.startsWith('{')||!s.endsWith('}')||s.length>500000)return null;
  try{JSON.parse(s);return null;}catch{/* syntax errors only */}
  const offsets=[];
  for(const m of s.matchAll(/}\s*,\s*(?="kind"\s*:\s*"code"\s*,)/g)){
    if(offsets.length>=2)return null;
    offsets.push(m.index+m[0].length);
  }
  if(!offsets.length)return null;
  try{
    let text=s,probe=s;
    for(const at of [...offsets].reverse()){
      text=text.slice(0,at)+'{'+text.slice(at);
      probe=probe.slice(0,at)+'{"__arw_open":true,'+probe.slice(at);
    }
    if(!uniqueKeys(text))return null;
    const value=JSON.parse(text),check=JSON.parse(probe);
    if(!Array.isArray(value.findings) || s.includes('"__arw_open"'))return null;
    if(allowVerdicts){
      for(const [section,def] of Object.entries({viewpoint_verdicts:'viewpointVerdict',
        impact_verdicts:'impactVerdict',item_verdicts:'itemVerdict',lead_verdicts:'leadVerdict'})){
        if(!Array.isArray(value[section]))continue;
        for(const [i,row] of value[section].entries()){
          const xs=row?.evidence,ys=check[section][i]?.evidence;
          if(!Array.isArray(xs)||xs.length!==ys?.length)continue;
          const indices=ys.flatMap((e,j)=>e?.__arw_open===true?[j]:[]);
          if(!indices.length)continue;
          if(indices.length!==offsets.length||indices[0]<1||
            indices.some((j,n)=>j!==indices[0]+n||xs[j]?.kind!=='code'||
              require('./schema').validateAgainst('review',xs[j],'evidence').length))return null;
          const candidate=expand?structuredClone(value):value;
          if(expand)expand(candidate);
          if(require('./schema').validateAgainst('review',candidate[section][i],def).length)return null;
          return {value,strategy:'open_verdict_citation',inserted_chars:offsets.length,offsets,removed_chars:0};
        }
      }
    }
    for(const [i,f] of value.findings.entries()){
      for(const [xs,ys] of [[f.evidence,check.findings[i].evidence],
        [f.verification?.evidence,check.findings[i].verification?.evidence]]){
        if(!Array.isArray(xs)||xs.length!==ys?.length||xs.includes(null))continue;
        const indices=ys.flatMap((x,j)=>x?.__arw_open===true?[j]:[]);
        if(!indices.length)continue;
        if(indices.length!==offsets.length||indices[0]<1||
          indices.some((j,n)=>j!==indices[0]+n||xs[j]?.kind!=='code'||
            require('./schema').validateAgainst('review',xs[j],'evidence').length))return null;
        const candidate=expand?structuredClone(value):value;
        if(expand)expand(candidate);
        if(require('./schema').validateAgainst('review',candidate.findings[i],'finding').length)return null;
        return {value,strategy:'open_code_citation',inserted_chars:offsets.length,offsets,removed_chars:0};
      }
    }
  }catch{return null;}
  return null;
}
module.exports={mode,recover,reviewerEvidence,rebuttal,uniqueKeys,findingBoundary,citationOpeners,citationCloser};
