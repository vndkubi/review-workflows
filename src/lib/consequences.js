'use strict';
// Opt-in, owner-mapped obligations. A location is a question, never a finding.
// Keys in effects are alternative adverse outcomes, not conjunctive causes.
const {sha256,sha256Value}=require('./util');
const chain=['invariant','entry','caller','change','write','receiver'];
const effects={
  boundary:['below','equal','above'],
  transaction:['after_first_write','after_second_write','rollback','compensation'],
  retry:['response_lost','same_key','different_key'],
  concurrency:['overlap','write_failure','consumer_effect','cancellation','completion_order'],
  compatibility:['old_old','old_new','new_old','new_new','rollback_new_data','flag_off','flag_on'],
  capacity:['timeout','nested_retries','load_limit']
};
const questions={
  boundary:'Compare one step below, at and above the threshold in the approved units. Discuss rounding in those reasons. Never add a rounding key.',
  transaction:'State what is durable after failure at each write, rollback and compensation. Check effective transaction configuration, proxy and commit boundaries.',
  retry:'Trace a committed request with lost acknowledgement. Compare same key replay with distinct keys and identical payloads. Cite the receiving contract.',
  concurrency:'For overlap, supported means concurrent scheduling is feasible, refuted means proven sequential. Overlap alone is not a defect. A racing write requires overlap. Separate failure at write from later consumption. Check cancellation and completion order. Empty consumption cannot refute a write failure.',
  compatibility:'Use writer then reader order. Check four version pairs, rollback with new stored data, flags on and off. Cite the contract for an unsupported pair.',
  capacity:'Compare deadlines and multiplied attempt bounds with measured or configured load and capacity. Source alone cannot establish overload.'
};
const hash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const paths=value=>Array.isArray(value)&&value.length&&value.every(p=>typeof p==='string'&&p.trim());
function checkManifest(m,repo,checklist,rules){
  if(m?.repo!==repo||typeof m.owner!=='string'||!m.owner.trim()||!Array.isArray(m.rules)||!Array.isArray(m.scenarios))
    throw Error('Invalid assurance owner, repository or lists');
  if(checklist==null||m.checklist_sha256!==sha256(checklist))throw Error('Missing or changed approved checklist for '+repo);
  const seen=new Set();
  for(const r of m.rules){
    const actual=rules.find(a=>a.id===r.id);
    if(!actual||seen.has(r.id)||actual.source!==r.source||typeof r.security!=='boolean'||actual.security!==r.security||
       !paths(r.paths)||sha256Value(actual.paths)!==sha256Value(r.paths))
      throw Error('Rule does not match approved checklist: '+r.id);
    seen.add(r.id);
  }
  for(const s of m.scenarios){
    if(typeof s.id!=='string'||!/^[A-Za-z][\w-]{0,63}$/.test(s.id)||seen.has(s.id)||!Object.hasOwn(effects,s.family)||
       !paths(s.paths)||!['P1','P2'].includes(s.priority)||!s.refs?.change||s.refs.change.revision==='base')
      throw Error('Invalid or duplicate consequence mapping');
    if(s.surface!==undefined&&(s.family!=='compatibility'||s.surface!=='compiled_client'))
      throw Error('Invalid consequence surface');
    if(s.excluded!==undefined&&(s.family!=='compatibility'||!Array.isArray(s.excluded)||
      s.excluded.some(k=>!effects.compatibility.includes(k)||!s.refs[k])))throw Error('Invalid compatibility exclusion');
    seen.add(s.id);
    for(const [key,r] of Object.entries(s.refs)){
      if(![...chain,...effects[s.family]].includes(key)||!Number.isSafeInteger(r?.line)||r.line<1||!hash(r.hash)||
         typeof r.path!=='string'||!r.path.trim()||/(^\/|\\|:|(^|\/)\.\.(\/|$)|[\r\n])/.test(r.path)||
         r.repo!==undefined||!['reviewed','base',undefined].includes(r.revision)||
         (r.spec&&(key!=='invariant'||r.path!=='spec'||!hash(s.spec_digest)))||
         (key==='invariant'&&!r.spec&&r.revision!=='base'))
        throw Error('Invalid frozen reference '+s.id+'/'+key);
    }
  }
  return m;
}
function attach(units,parsed,manifest,identity){
  if(!manifest)return;
  const glob=require('./project-policy').globRegex;
  const owners=units.filter(u=>['technical','business','orphan'].includes(u.kind)&&!u.plain&&!u.hunt);
  const filesFor=row=>{
    const filters=row.paths.map(glob);
    return parsed.filter(f=>[f.path,f.old_path].some(p=>p&&filters.some(re=>re.test(p))));
  };
  const owns=(u,f)=>[f.path,f.old_path].some(p=>p&&u.covers.includes('file:'+p));
  for(const u of owners)u.required_policy=[];
  for(const r of manifest.rules)for(const f of filesFor(r)){
    const matches=owners.filter(u=>owns(u,f));
    if(!matches.length)throw Error('Required rule lacks a review unit: '+r.id);
    for(const u of matches){
      if(!u.required_policy.some(x=>x.id===r.id))u.required_policy.push({id:r.id,source:r.source,security:r.security});
      if(!u.checks.includes(r.id))u.checks.push(r.id);
    }
  }
  for(const s of manifest.scenarios){
    const files=filesFor(s);
    if(!files.length)continue;
    const site=s.refs.change;
    const owner=owners.find(u=>u.covers.includes('file:'+site.path))||owners.find(u=>files.some(f=>owns(u,f)));
    if(!owner)throw Error('Consequence lacks a review unit: '+s.id);
    const refs=structuredClone(s.refs);
    // A moved anchor or mismatched authority stays an explicit gap.
    if(!owner.covers.includes('file:'+site.path))delete refs.change;
    if(identity.conflict||s.conflict||refs.invariant?.spec&&(!identity.approved||identity.specDigest!==s.spec_digest))
      delete refs.invariant;
    // A decimal run in the generated suffix can mask the entire obligation.
    // Split only these suffixes, keeping every digit and normal IDs stable.
    const suffix=sha256Value([identity.head_sha,s]).slice(0,16);
    const id='FLOW-'+s.id+'-'+(/\d{12}/.test(suffix) ? suffix.slice(0,8)+'_'+suffix.slice(8) : suffix);
    (owner.obligations||=[]).push({id,rule:'CONSEQUENCE',family:s.family,priority:s.priority,
      path:site.path,line:site.line,refs,spec_digest:s.spec_digest,independent:s.independent===true,excluded:s.excluded||[],
      ...(s.surface?{surface:s.surface}:{}),required_checks:[...chain,...effects[s.family]]});
  }
}
// Draft aliases are local to the frozen assignment. No search, fuzzy
// matching, inference of indices or change to a model decision.
function pins(rows,sources){
  const result=new Map();
  let n=0;
  for(const o of rows.filter(o=>o.rule==='CONSEQUENCE')){
    const prefix='F'+(++n)+'.';
    for(const key of o.required_checks){
      const r=o.refs[key];
      if(!r)continue;
      let evidence;
      if(sources){
        const quote=(r.spec?sources.input(r.path):sources.code(r.path,r.revision))?.[r.line-1];
        if(typeof quote!=='string'||!quote.trim())continue;
        evidence={kind:r.spec?'input':'code',path:r.path,start_line:r.line,end_line:r.line,quote};
        if(!r.spec&&r.revision)evidence.revision=r.revision;
        if(!matches(o,key,evidence,sources))continue;
      }
      result.set(prefix+key,{o,key,evidence});
    }
  }
  return result;
}
function allow(schema,rows){
  const table=pins(rows);
  if(!table.size)return;
  for(const [def,keys] of [['hypothesisVerdict',[...table.keys()]],['finding',[...table.keys()].filter(k=>k.endsWith('.change'))]]){
    if(!keys.length)continue;
    const a=schema.$defs[def].properties.evidence;
    a.items={anyOf:[a.items,{type:'object',required:['anchor'],additionalProperties:false,properties:{anchor:{enum:keys}}}]};
  }
}
// A numbered draft can repeat a citation already expanded in its own
// FLOW. Only transport code from the supported execution path. Never
// infer a new link, substitute the change pin or copy an authority.
function repeatableCode(packet,table){
  const repeats=new Set(),verdicts=packet.hypothesis_verdicts;
  if(!Array.isArray(verdicts))return repeats;
  for(const [anchor,{o,key,evidence}] of table){
    if(!['entry','caller','write','receiver'].includes(key)||evidence.kind!=='code')continue;
    const rows=verdicts.filter(v=>v?.id===o.id);
    const v=rows[0];
    if(rows.length!==1||!Array.isArray(v.checks)||!Array.isArray(v.evidence))continue;
    const checks=v.checks.filter(c=>c?.id===key),c=checks[0];
    if(checks.length!==1||c.result!=='supported'||!Array.isArray(c.evidence_indices))continue;
    if(c.evidence_indices.some(j=>Number.isSafeInteger(j)&&j>=0&&
      require('node:util').isDeepStrictEqual(v.evidence[j],evidence)))repeats.add(anchor);
  }
  return repeats;
}
function expand(packet,rows,sources,{numbered=false}={}){
  if(!sources||!rows.length)return [];
  const table=pins(rows,sources),changed=[];
  if(!table.size)return changed;
  for(const section of ['hypothesis_verdicts','findings']){
    if(!Array.isArray(packet?.[section]))continue;
    const repeats=numbered&&section==='findings'?repeatableCode(packet,table):null;
    for(const [i,v] of packet[section].entries()){
      if(!Array.isArray(v?.evidence))continue;
      for(const [j,e] of v.evidence.entries()){
        // A numbered reply can echo both representations of one pin.
        // Compare the raw snapshot before any indentation normalization.
        // An extra or conflicting field stays invalid for the validator.
        if(numbered&&section==='hypothesis_verdicts'&&e&&Object.hasOwn(e,'anchor')&&Object.keys(e).length>1){
          const {anchor,...snapshot}=e,ref=table.get(anchor);
          if(ref&&v.id===ref.o.id&&Array.isArray(v.checks)&&v.checks.some(c=>c?.id===ref.key&&
              Array.isArray(c.evidence_indices)&&c.evidence_indices.includes(j))&&
              require('node:util').isDeepStrictEqual(snapshot,ref.evidence)){
            v.evidence[j]=snapshot;
            changed.push('$.'+section+'['+i+'].evidence['+j+']: exact duplicate '+anchor);
          }
          continue;
        }
        // Legacy single-line citations sometimes omit indentation. Never
        // relocate, change a revision or infer indentation in other languages.
        if(section==='hypothesis_verdicts'&&e?.kind==='code'&&!e.repo&&
            typeof e.quote==='string'&&/^\S/.test(e.quote)&&/\.java$/.test(e.path)&&e.start_line===e.end_line){
          const pin=[...table.values()].find(({o,key,evidence:a})=>
            o.id===v.id&&a.kind==='code'&&a.path===e.path&&a.start_line===e.start_line&&
            (a.revision||'reviewed')===(e.revision||'reviewed')&&a.quote!==e.quote&&
            a.quote.replace(/^[ \t]+/,'')===e.quote&&Array.isArray(v.checks)&&
            v.checks.some(c=>c?.id===key&&Array.isArray(c.evidence_indices)&&c.evidence_indices.includes(j)));
          if(pin&&sources.code(e.path,e.revision).filter(s=>s.replace(/^[ \t]+/,'')===e.quote).length===1){
            e.quote=pin.evidence.quote;
            changed.push('$.'+section+'['+i+'].evidence['+j+']: restored pinned indentation');
          }
        }
        const ref=table.get(e?.anchor);
        if(!ref||Object.keys(e).length!==1)continue;
        const repeat=repeats?.has(e.anchor);
        if(section==='findings'?ref.key!=='change'&&!repeat:v.id!==ref.o.id)continue;
        v.evidence[j]={...ref.evidence};
        changed.push('$.'+section+'['+i+'].evidence['+j+']: '+(repeat?'repeated FLOW ':'exact ')+e.anchor);
      }
    }
  }
  return changed;
}
function describe(rows,sources){
  const table=pins(rows,sources);
  return rows.filter(o=>o.rule==='CONSEQUENCE').map((o,i)=>{
    const prefix='F'+(i+1)+'.';
    return {id:o.id,rule:o.rule,family:o.family,surface:o.surface,priority:o.priority,excluded:o.excluded,required_checks:o.required_checks,
      refs:Object.fromEntries(o.required_checks.map(k=>{
        const anchor=prefix+k,ref=table.get(anchor);
        if(!ref)return [k,'unknown (no verified reference)'];
        const r=o.refs[k];
        return [k,{anchor,path:r.path,line:r.line,revision:r.spec?'spec':r.revision||'reviewed',quote:ref.evidence.quote}];
      }))};
  });
}
function instructions(rows){
  const families=[...new Set(rows.filter(o=>o.rule==='CONSEQUENCE').map(o=>o.family))];
  if(!families.length)return '';
  return ['FLOW obligations use the existing hypothesis verdict. Trace the invariant and entry → caller → change → write → receiver. For these six checks supported means grounded, otherwise use unknown. For each remaining check supported means an adverse outcome, refuted means a demonstrated guard or contract exclusion. Explain resulting state and counter-evidence at each point.',
    'Use the exact full line at the corresponding refs key, with its revision. A spec reference requires approved input spec. Missing, inaccessible, conflicting or stale data means unknown. Do not request additional access. Any unknown keeps the verdict cannot_determine. Otherwise any adverse outcome requires supported and a linked finding. All protected means refuted. Static evidence is not execution.',
    ...families.map(f=>f+' — '+questions[f]),
    ...rows.filter(o=>o.surface==='compiled_client').map(o=>o.id+' only: this is a conditional linkage test. Writer = client compiled against the indicated version, reader = library loaded at runtime. Stored data = compiled client artifact retained during library rollback. Check old client on new library with the mapped product option off and on. Inspect declarations, generated members, overloads and call sites. Judge whether each hypothetical pairing would link. Report any conditional failure with its exact preconditions. Separately state uncertainty about actual deployment, release policy and real impact. Never infer those from a linkage result or conflate unknown adoption with unknown linkage.')].join('\n');
}
// Diagnostic groups never grant permission to edit a draft. In particular,
// an unexpected condition name must not create a new repair path.
function diagnostics(unit,errors,packet){
  return errors.map((msg,index)=>{
    const o=unit.obligations?.find(o=>o.rule==='CONSEQUENCE'&&msg.startsWith(o.id+': '));
    if(o){
      const reason=msg.slice(o.id.length+2),name=reason.match(/^(?:missing exact source for |unexpected condition )(\S+)$/)?.[1];
      const key=o.required_checks.includes(name)?name:null;
      const code=key?(o.refs[key]?'PIN_MISMATCH':'PIN_MISSING'):name?'UNASSIGNED_KEY':'FLOW';
      return {index,owner:o.id,key,code,group:o.id+'/'+(key||code)};
    }
    const caller=/^\$\.impact_verdicts\[(\d+)\]/.exec(msg);
    const id=caller&&packet?.impact_verdicts?.[+caller[1]]?.caller;
    const owner=unit.impacts?.find(c=>c.id===id)?.id||null;
    const code=caller?'CALLER':/^\$\.findings\[\d+\]\.evidence_links:/.test(msg)?'GRAPH_LINK':'PACKET';
    return {index,owner,code,group:owner||code};
  });
}
function matches(o,key,ev,sources){
  const r=o.refs[key];
  if(!r||!ev||ev.repo||ev.path!==r.path||ev.start_line!==r.line||ev.end_line!==r.line||sha256(ev.quote)!==r.hash)return false;
  if(r.spec)return ev.kind==='input'&&sources?.context?.inputs?.some(i=>i.id==='spec'&&i.kind==='requirement'&&i.sha256===o.spec_digest)&&
    sources.input('spec')?.[r.line-1]===ev.quote;
  return ev.kind==='code'&&(ev.revision||'reviewed')===(r.revision||'reviewed')&&
    sources.code(r.path,r.revision)?.[r.line-1]===ev.quote;
}
function ready(o,sources){
  if(!o.independent||!sources)return false;
  return o.required_checks.every(key=>{
    const r=o.refs[key];
    if(!r)return false;
    const line=(r.spec?sources.input(r.path):sources.code(r.path,r.revision))?.[r.line-1];
    return typeof line==='string'&&matches(o,key,{kind:r.spec?'input':'code',path:r.path,revision:r.revision,
      start_line:r.line,end_line:r.line,quote:line},sources);
  });
}
function validate(o,v,packet,sources,fail){
  const remaining=new Set(o.required_checks);
  for(const c of v.checks){
    if(!remaining.delete(c.id))fail('unexpected condition '+c.id);
    if(!c.reason.trim()||c.evidence_indices.some(i=>!v.evidence[i]))fail('explain '+c.id+' with valid evidence indices');
    if(c.result==='unknown')continue;
    if(o.excluded.includes(c.id)&&c.result!=='refuted')fail('respect the pinned contract exclusion for '+c.id);
    if(chain.includes(c.id)&&c.result!=='supported')fail('unresolved path requires unknown');
    if(!c.evidence_indices.some(i=>matches(o,c.id,v.evidence[i],sources)))fail('missing exact source for '+c.id);
  }
  if(remaining.size)fail('missing checks '+[...remaining]);
  if(![v.trigger,v.counter_evidence,v.impact].every(s=>s.trim()))fail('explain trigger, counter-evidence and impact');
  const open=v.checks.some(c=>c.result==='unknown');
  const overlap=v.checks.find(c=>c.id==='overlap');
  if(overlap?.result==='refuted'&&v.checks.some(c=>c.id==='write_failure'&&c.result==='supported'))
    fail('racing write requires feasible overlap');
  const adverse=v.checks.some(c=>!chain.includes(c.id)&&c.id!=='overlap'&&c.result==='supported');
  const expected=open?'cannot_determine':adverse?'supported':'refuted';
  if(v.verdict!==expected)fail('expected '+expected+' from conditions');
  if(expected==='supported'){
    if(!v.finding_ids.length||v.finding_ids.some(id=>!packet.findings.some(f=>f.id===id&&
        f.evidence.some(e=>matches(o,'change',e,sources)))))fail('link a finding quoting the exact change');
  }else if(v.finding_ids.length)fail('only supported may link findings');
}
module.exports={checkManifest,attach,instructions,ready,validate,allow,expand,describe,diagnostics,matches};
