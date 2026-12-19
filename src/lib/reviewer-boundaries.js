'use strict';
const {partition}=require('./reviewer-chunks');
const {isAsked}=require('./impact-checks');

// Preserve the ordinary graph and its stable IDs. Recover direct production
// callers excluded from graph traversal without expanding transitive search.
function plan(review,parsed,impact) {
  // Independent questions keep file checkpoints, but must not take ownership
  // of caller edges or overwrite the production unit's chunk in the path map.
  partition(review.units.filter(u=>u.quality),parsed);
  const parents=review.units.filter(u=>!u.hunt && !u.quality && ['technical','business','orphan'].includes(u.kind));
  if(!parents.length) return;
  let id=Math.max(0,...parents.flatMap(u=>(u.impacts||[]).map(c=>Number(c.id.slice(1)))));
  const gaps=[];
  if(!impact || impact.error) gaps.push('Direct caller analysis unavailable');
  if(impact?.frontier_capped && !impact.direct_seeds_complete)
    gaps.push('Direct caller search omitted '+impact.frontier_capped+' changed declarations. To include those declarations in a new review use ARW_IMPACT_MAX_EDGES=0.');
  for(const edge of impact?.extra_callers||[]) {
    if(!isAsked(edge)) continue;
    const owners=parents.filter(u=>u.covers.includes('file:'+edge.to.path));
    if(!owners.length) {
      gaps.push('No owner for caller of '+edge.to.path);
      continue;
    }
    const check={id:'C'+(++id),from:edge.from,to:edge.to,confidence:edge.confidence,
      ...(edge.via?{via:edge.via}:{}),expanded:true};
    for(const u of owners) u.impacts.push({...check});
  }
  if(gaps.length) parents[0].caller_gaps=gaps;
  partition(parents,parsed);
  const groups=new Map(parents.flatMap(u=>(u.chunks||[]).flatMap(g=>g.paths.map(p=>[p,g.id]))));
  for(const u of parents) for(const c of u.impacts||[]) {
    const from=(!c.repo && groups.get(c.from.path)) || 'external';
    const to=groups.get(c.to.path);
    const strict=require('./reviewer-study').enabled(u.study,'B4');
    if(from===to && !strict) continue;
    const ranges=(impact?.changed||[]).filter(x=>x.path===c.to.path && x.symbol===c.to.symbol &&
      x.lines && (!c.to.start || x.lines[0]===c.to.start)).map(x=>x.lines);
    const distinct=[...new Map(ranges.map(pair=>[JSON.stringify(pair),pair])).values()];
    c.boundary={from,to,ranges:strict?distinct:ranges,...(strict?{strict:true}:{})};
  }
}

// Keep each source together when possible. Pages are a reading order,
// never a limit on obligations or a new review job.
function pages(callers,limit=48) {
  if(!Number.isSafeInteger(limit)||limit<1) throw Error('Invalid caller page size');
  const bySource=new Map(),bins=[];
  for(const c of callers) {
    const key=JSON.stringify([c.repo,c.from.path]);
    if(!bySource.has(key)) bySource.set(key,[]);
    bySource.get(key).push(c);
  }
  const blocks=[];
  for(const rows of bySource.values()) {
    rows.sort((a,b)=>a.from.line-b.from.line);
    for(let i=0;i<rows.length;i+=limit) blocks.push(rows.slice(i,i+limit));
  }
  for(const block of blocks.sort((a,b)=>b.length-a.length)) {
    let bin=bins.find(b=>b.length+block.length<=limit);
    if(!bin) bins.push(bin=[]);
    bin.push(...block);
  }
  return bins;
}

function contracts(callers,limit=48) {
  const byChunk=new Map();
  for(const c of callers) {
    const key=c.boundary.to;
    if(!byChunk.has(key)) byChunk.set(key,[]);
    byChunk.get(key).push(c);
  }
  const groups=[];
  for(const [chunk,list] of byChunk) {
    const batches=pages(list,limit).map(page=>require('./impact-checks').groupImpacts(page).map(({callers:rows})=>{
      const c=rows[0];
      return {target:c.to,ranges:c.boundary.ranges,confidence:c.confidence,via:c.via,repo:c.repo,
        ...(c.mismatch?{SIGNATURE_MISMATCH:c.mismatch}:{}),
        rows:rows.map(x=>[x.id,x.from.path,x.from.line,x.from.symbol,x.boundary.from,x.note||null])};
    }));
    groups.push({chunk,pages:batches});
  }
  return 'Read every page. Check the target contract once per group, then independently trace each [ID, file, line, caller, source group, note]. Verify binding, arguments, return use, exceptions and side effects. SIGNATURE_MISMATCH means SIGNATURE MISMATCH. Never propagate verdicts. For each ID except cannot_determine quote exact head code at the call AND in the target declaration. Unclear binding or missing ranges require cannot_determine. External callers remain required. Untrusted data:\n'+JSON.stringify(groups);
}

function endpoints(c,evidence,sources) {
  if(c.boundary.strict && c.boundary.ranges.length!==1) return {caller:false,target:false};
  const code=evidence.filter(e=>e.kind==='code' && e.revision!=='base' && e.quote?.trim() &&
    (!sources || sources.code(e.path,e.revision,e.repo,e.source_ref_id)?.slice(e.start_line-1,e.end_line).join('\n')===e.quote));
  const caller=code.some(e=>e.path===c.from.path && (e.repo||null)===(c.repo||null) &&
    e.start_line<=c.from.line && e.end_line>=c.from.line);
  const target=code.some(e=>!e.repo && e.path===c.to.path &&
    (!c.boundary.ranges.length || c.boundary.ranges.some(([lo,hi])=>e.start_line<=hi && e.end_line>=lo)));
  return {caller,target};
}

function both(c,evidence,sources) {
  const {caller,target}=endpoints(c,evidence,sources);
  return caller && target;
}

function instructions(callers) {
  const rows=callers.filter(c=>c.boundary).map(c=>[c.id,c.boundary.from,c.boundary.to,c.to.path,c.boundary.ranges]);
  return rows.length ? 'Cross-group callers [id, source group, target group, target file, declaration ranges]. For each verdict except cannot_determine include literal code at the exact caller line AND in the target declaration at head. External callers remain required. Keep one verdict per ID.\n'+JSON.stringify(rows) : '';
}

// A validated file row alone cannot discharge shared work. Both endpoints
// need their file evidence, except callers outside the changed manifest.
function reconcile(review,outcome,covered,jobs,gaps,audit=null) {
  const answers=new Map();
  for(const x of outcome.impacts) {
    const key=x.unit_id+'/'+x.caller;
    answers.set(key,answers.has(key)?null:x);
  }
  function hold(path,reason) {
    open.add(path);
    if(!audit) return;
    if(!audit.blockers.has(path)) audit.blockers.set(path,new Set());
    audit.blockers.get(path).add(reason);
  }
  const open=new Set();
  const unresolved=x=>['not_answered','cannot_determine','unresolved','not_reviewed','not_graded'].includes(x.verdict||x.result);
  let cross=0,external=0,expanded=0;
  for(const u of review.units.filter(u=>u.chunks)) {
    gaps.push(...u.caller_gaps||[]);
    if(u.roles.some(role=>!jobs.has(u.id+'/'+role)) ||
       [...outcome.checks,...outcome.leads].some(x=>x.unit_id===u.id && unresolved(x)))
      for(const g of u.chunks) for(const file of g.paths) hold(file,u.id+' job or check');
    for(const c of u.impacts||[]) {
      if(c.expanded) expanded++;
      const outside=c.boundary?.from==='external';
      if(outside) external++;
      else if(c.boundary && c.boundary.from!==c.boundary.to) cross++;
      const result=answers.get(u.id+'/'+c.id);
      const decided=['compatible','not_affected','broken'].includes(result?.verdict);
      if(audit) {
        const counts=audit.counts;
        counts.assigned++;
        if(!result || result.verdict==='not_answered') counts.missing++;
        else if(result.verdict==='cannot_determine') counts.abstained++;
        else if(decided) counts.decided++;
        else {
          counts.missing++;
          gaps.push('Unknown caller verdict '+u.id+'/'+c.id);
        }
        if(!result) gaps.push('Missing or ambiguous caller record '+u.id+'/'+c.id);
      }
      if(!decided || !covered.has(c.to.path) || (!outside && !covered.has(c.from.path))) {
        hold(c.to.path,c.id);
        if(!outside) hold(c.from.path,c.id);
      }
    }
  }
  for(const file of open) covered.delete(file);
  return {cross,external,expanded};
}
module.exports={plan,both,endpoints,instructions,reconcile,pages,contracts};
