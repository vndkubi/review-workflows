'use strict';

// Opt-in transport for local, assigned hunks. The short form is never a
// packet, a proof of review, nor authority to load another source.
const {parsePatch}=require('./patch');
const selection=/^([DB][1-9]\d*|D@[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}):([1-9]\d*)(?:-([1-9]\d*))?$/;
const citation=/^E(0|[1-9]\d{0,3})$/;
// Only abbreviate a visible head when no other reviewable file could
// share that name, including on a case-insensitive checkout. Map to the
// same table entry as a number. Never construct a path from a reply.
function headNames(byKey,reviewable){
  const counts=new Map(),names=new Map();
  for(const path of reviewable){
    if(typeof path!=='string')return names;
    const name=path.split('/').at(-1).toLowerCase();
    counts.set(name,(counts.get(name)||0)+1);
  }
  for(const [key,file] of byKey){
    if(file.revision!=='reviewed'||!file.lines.size)continue;
    const name=file.path.split('/').at(-1);
    if(counts.get(name.toLowerCase())===1&&/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}$/.test(name))
      names.set('D@'+name,key);
  }
  return names;
}
function prepare(patch,unit,reviewable,limit=160000,sources=null,verification=null){
  if(!unit||unit.context_hunks||unit.plain||!Array.isArray(reviewable))return null;
  const allowed=new Set(reviewable),files=new Set(unit.covers.filter(k=>k.startsWith('file:')).map(k=>k.slice(5)));
  const byKey=new Map(),blocks=[];
  let size=0;
  const parsed=parsePatch(patch);
  for(const [i,file] of parsed.entries()){
    if(!files.has(file.path)||!allowed.has(file.path)||file.binary||!file.hunks.length)continue;
    if(verification && !require('./payment-data').allowDiff(file,verification)){
      verification.onWithheld?.();
      return null;
    }
    const head='D'+(i+1),base='B'+(i+1);
    const a={path:file.path,revision:'reviewed',lines:new Map()},b={path:file.old_path,revision:'base',lines:new Map()};
    const text=[head+' '+JSON.stringify(file.path)+' / '+base+' '+JSON.stringify(file.old_path)];
    for(const h of file.hunks){
      text.push('@@ -'+h.old_start+' +'+h.new_start+' @@');
      for(const line of h.lines){
        if(line.new_line)a.lines.set(line.new_line,line.text);
        if(line.old_line)b.lines.set(line.old_line,line.text);
        text.push(line.type+(line.new_line||line.old_line)+'|'+line.text);
      }
    }
    const block=text.join('\n');
    size+=block.length+1;
    if(size>limit)return null; // legacy dossier and tools, no partial aliases
    byKey.set(head,a);byKey.set(base,b);blocks.push(block);
  }
  if(!blocks.length)return null;
  // Optional, local and head-only. Add whole gaps for an assigned file
  // only after reserving room for ALL assigned hunks. Keep deletions on B.
  if(!unit.hunt&&sources?.code)for(const [key,f] of byKey){
    if(f.revision!=='reviewed'||!f.lines.size||size>=limit)continue;
    const lines=sources.code(f.path,'reviewed');
    if(!Array.isArray(lines)||lines.length>limit||[...f.lines].some(([i,x])=>lines[i-1]!==x))continue;
    const extra=[];
    let chars=0;
    for(let i=0;i<lines.length;i++){
      if(f.lines.has(i+1))continue;
      chars+=lines[i].length+String(i+1).length+3;
      if(chars+size>limit)break;
      extra.push(i+1);
    }
    if(!extra.length||chars+size>limit)continue;
    const block=['UNCHANGED HEAD '+key,...extra.map(i=>' '+i+'|'+lines[i-1])].join('\n');
    if(size+block.length+1>limit)continue;
    for(const i of extra)f.lines.set(i,lines[i-1]);
    blocks.push(block);size+=block.length+1;
  }
  const anchors=new Map(require('./anchors').hunkAnchors(patch).map(a=>[a.id,a]));
  return {byKey,anchors,names:headNames(byKey,reviewable),text:blocks.join('\n')};
}
function displayed(table,path,lines,lo,hi){
  if(lo<1||hi<lo||hi>lines.length)return null;
  for(const [key,f] of table.byKey){
    if(f.path!==path||f.revision!=='reviewed')continue;
    for(let i=lo;i<=hi;i++)if(!f.lines.has(i)||f.lines.get(i)!==lines[i-1])return null;
    return key+':'+lo+'-'+hi;
  }
  return null;
}
function allow(schema){
  const defs=schema.$defs;
  for(const a of [defs.evidenceList,defs.verdictEvidenceList,defs.finding.properties.evidence]){
    a.items={anyOf:[a.items,{type:'string',pattern:selection.source}]};
  }
  // Do not extend the shared evidenceList with a finding-local reference.
  defs.verification.properties.evidence={type:'array',items:{anyOf:[
    defs.evidenceList.items,{type:'string',pattern:citation.source}
  ]}};
}
function expand(table,packet,sources,flows=[]){
  // Resolve frozen changes and repeated FLOW citations before a
  // verification selects the corresponding local evidence slot.
  const changes=flows.length?require('./consequences').expand(packet,flows,sources,{numbered:!!table}):[];
  // A verification reference repeats one explicit local citation. Never
  // infer another path, repair a quote or follow chains of references.
  let remaining=128;
  function repeat(f,at){
    if(!Array.isArray(f?.evidence)||!Array.isArray(f.verification?.evidence))return;
    for(const [i,key] of f.verification.evidence.entries()){
      if(!remaining)return;
      const m=typeof key==='string'&&citation.exec(key);
      if(!m)continue;
      const e=f.evidence[Number(m[1])];
      const check=e?.kind==='input'&&e.path==='policy-policies-checklist'&&e.revision===undefined;
      if((!check&&e?.kind!=='code')||e.repo!==undefined||e.source_ref_id!==undefined||
        typeof e.quote!=='string'||e.quote.length>8192||typeof e.path!=='string'||e.path.length>2048||
        require('./schema').validateAgainst('review',e,'evidence').length)continue;
      const {start_line:lo,end_line:hi}=e;
      if(lo<1||hi<lo||hi-lo>=200)continue;
      const lines=check?sources.input?.(e.path):sources.code(e.path,e.revision);
      if(!lines||hi>lines.length)continue;
      if(check&&lines.slice(lo-1,hi).join('\n')!==e.quote)continue;
      const match=require('./validate').quoteMatchesAt(lines.slice(lo-1,hi),1,hi-lo+1,e.quote);
      if(!['exact','whitespace'].includes(match.how)){
        // A literal copy must not block normal validation of a one-line
        // range error. Both citations keep the original, uncorrected span.
        const window=lines.slice(Math.max(0,lo-2),hi+1).join('\n');
        const at=window.indexOf(e.quote);
        if(at<0||at!==window.lastIndexOf(e.quote)||(e.quote.match(/[\p{L}\p{N}]/gu)||[]).length<12)continue;
      }
      f.verification.evidence[i]={...e};
      changes.push(at+'.verification.evidence['+i+']: repeated '+key);
      remaining--;
    }
  }
  function resolve(e){
    if(typeof e!=='string')return;
    const m=selection.exec(e);
    if(!m)return;
    const named=m[1].startsWith('D@');
    const data=table.byKey.get(named?table.names?.get(m[1]):m[1]),lo=Number(m[2]),hi=Number(m[3]||m[2]);
    if(!data||!Number.isSafeInteger(hi)||hi<lo||hi-lo>=200||!data.lines.has(lo))return;
    if(named&&(data.revision!=='reviewed'||data.path.split('/').at(-1)!==m[1].slice(2)))return;
    const {path,revision}=data,lines=sources.code(path,revision);
    if(!lines||hi>lines.length)return;
    for(let i=lo;i<=hi;i++)if(!data.lines.has(i)||data.lines.get(i)!==lines[i-1])return;
    const quote=lines.slice(lo-1,hi).join('\n');
    if(quote.trim())return {kind:'code',path,revision,start_line:lo,end_line:hi,quote};
  }
  function visit(list,at,viewpoint=false){
    if(!Array.isArray(list))return;
    for(const [i,e] of list.entries()){
      let full=resolve(e);
      const m=viewpoint&&typeof e==='string'&&/^(H[1-9]\d*):([1-9]\d*)$/.exec(e);
      if(m){
        const anchor=table.anchors?.get(m[1]),line=Number(m[2]);
        if(anchor&&line>=anchor.start&&line<=anchor.end){
          const key=[...table.byKey].find(([,f])=>f.path===anchor.path&&f.revision===anchor.revision)?.[0];
          if(key)full=resolve(key+':'+line);
        }
      }
      if(!full)continue;
      list[i]=full;
      changes.push(at+'['+i+']: selected '+e);
    }
  }
  for(const section of ['coverage','impact_verdicts','item_verdicts','viewpoint_verdicts','lead_verdicts','findings']){
    if(!Array.isArray(packet?.[section]))continue;
    for(const [j,row] of packet[section].entries()){
      const at='$.'+section+'['+j+']';
      visit(row?.evidence,at+'.evidence',section==='viewpoint_verdicts');
      if(section==='findings'){
        visit(row?.verification?.evidence,at+'.verification.evidence');
        repeat(row,at);
      }
    }
  }
  return changes;
}
// A long patch separates the file headings from the answer. Restate
// addresses only, with explicit gaps. A checklist site does not prove
// that a guard exists, and an omitted guide never removes assignments.
function indexForDraft(table,unit,limit=12000){
  const files=[],head=new Map(),checks=[];
  for(const [key,file] of table.byKey){
    if(!file.lines.size)continue;
    const spans=[];
    for(const line of [...file.lines.keys()].sort((a,b)=>a-b)){
      const prev=spans.at(-1);
      if(prev && prev[1]+1===line)prev[1]=line;
      else spans.push([line,line]);
    }
    files.push([key,file.path,spans.map(([a,b])=>a===b?String(a):a+'-'+b).join(',')]);
    if(file.revision==='reviewed')head.set(file.path,{key,lines:file.lines});
  }
  for(const id of unit.checks||[]){
    const sites=unit.check_sites?.[id]||[],addresses=[];
    for(const s of sites){
      const f=head.get(s.path);
      if(!s.repo && f?.lines.has(s.line))addresses.push(f.key+':'+s.line);
    }
    checks.push([id,addresses,sites.length-addresses.length]);
  }
  const guide={files,checks};
  if(table.names?.size){
    const named={...guide,names:[...table.names]};
    if(Buffer.byteLength(JSON.stringify(named))<=limit)return named;
  }
  return Buffer.byteLength(JSON.stringify(guide))<=limit?guide:null;
}

// Navigation hints only. Return host-generated locations, never file
// text, evidence, a finding, or a decision that the contract applies.
function deliveryReferences(table){
  const out=[];
  const terms=/\b(?:(?:at[ -]+(?:most|least)|exactly)[ -]+once|once[ -]+per)\b/i;
  for(const [key,file] of table.byKey){
    if(file.revision!=='reviewed'||!/^D[1-9]\d*$/.test(key))continue;
    for(const [line,text] of file.lines)
      if(Number.isSafeInteger(line)&&line>0&&terms.test(text))out.push(key+':'+line);
  }
  return out;
}
module.exports={prepare,allow,expand,displayed,deliveryReferences,indexForDraft};
