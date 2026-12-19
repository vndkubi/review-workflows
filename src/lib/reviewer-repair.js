'use strict';
const fs=require('node:fs'),path=require('node:path');

// The private attempt log records tool results, including failed reads.
// Missing or malformed telemetry cannot be treated as evidence.
function events(dir) {
  try {
    const file=path.join(dir,'events.jsonl');
    if(fs.statSync(file).size>16*1024*1024) return null;
    return fs.readFileSync(file,'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
  } catch { return null; }
}
function success(event) {
  const i=event?.item;
  return event?.type==='item.completed' && i?.type==='mcp_tool_call' &&
    i.server==='arw_graph' && i.status==='completed' && !i.error && i.result && !i.result.isError;
}
function *reads(history) {
  for(const event of history) {
    if(!success(event)) continue;
    const i=event.item,text=i.result.content?.[0]?.text;
    if(typeof text!=='string') continue;
    if(i.tool==='arw_read_lines') yield [i.arguments,text];
    if(i.tool==='arw_read_batch') {
      let rows;
      try { rows=JSON.parse(text)?.results; } catch { continue; }
      if(Array.isArray(rows)) for(const row of rows)
        if(row?.status==='OK') yield [i.arguments?.requests?.[row.index],row.text];
    }
  }
}
function repeatedDirectory(bad,good) {
  const a=bad.split('/'),b=good.split('/'),n=a.length-b.length;
  if(n<=0) return false;
  return b.some((part,i)=>i<b.length-1 && a[i+n]===part &&
    [...a.slice(0,i),...a.slice(i+n)].join('/')===good);
}
// One adjacent repeated directory block, never a basename or a fuzzy search.
// Stop before reading any candidate if the frozen scope is ambiguous.
function restoreViewpointPath(packet,errors,sources,{contained=false}={}) {
  if(errors.length!==1 || !sources?.code) return null;
  const m=/^\$\.viewpoint_verdicts\[(\d+)\]\.evidence\[(\d+)\]\.path: "([^"\r\n]+)" does not exist at head$/.exec(errors[0]);
  if(!m) return null;
  const row=+m[1], index=+m[2], e=packet.viewpoint_verdicts?.[row]?.evidence?.[index];
  if(e?.kind!=='code'||e.path!==m[3]||e.repo||e.source_ref_id||e.anchor||
     (e.revision && e.revision!=='reviewed')||/[\\:\0\r\n]/.test(e.path)||
     !Number.isSafeInteger(e.start_line)||!Number.isSafeInteger(e.end_line)||
     e.start_line<1||e.end_line<e.start_line||typeof e.quote!=='string'||!e.quote.trim()) return null;
  const segments=e.path.split('/');
  if(segments.some(s=>!s||s==='.'||s==='..')||sources.code(e.path)!==null) return null;
  const hits=new Set();
  for(const file of sources.context?.source?.reviewable||[]) {
    if(typeof file!=='string'||!file.endsWith('/'+segments.at(-1))) continue;
    const parts=file.split('/'), n=segments.length-parts.length;
    if(n<2||n>=parts.length) continue;
    let i=0;
    while(i<parts.length && parts[i]===segments[i]) i++;
    if(i>=n && i<parts.length && segments.slice(i-n,i).join('/')===segments.slice(i,i+n).join('/') &&
       segments.slice(i+n).join('/')===parts.slice(i).join('/')) hits.add(file);
  }
  if(hits.size!==1) return null;
  const [to]=hits, lines=sources.code(to,'reviewed');
  if(!lines || e.end_line>lines.length || e.end_line-e.start_line>=200)return null;
  const region=lines.slice(e.start_line-1,e.end_line).join('\n');
  if(region!==e.quote){
    if(!contained)return null;
    const needle='\n'+e.quote+'\n',body='\n'+lines.join('\n')+'\n';
    if(!('\n'+region+'\n').includes(needle)||body.indexOf(needle)!==body.lastIndexOf(needle))return null;
  }
  const copy=structuredClone(packet);
  copy.viewpoint_verdicts[row].evidence[index].path=to;
  return {packet:copy,origin:{row,index,from:e.path,to}};
}
function restorePath(candidate,errors,sources,history) {
  if(!history || errors.length!==1) return null;
  const match=/^\$\.evidence\[(\d+)\]\.path: "([^"\r\n]+)" does not exist at head$/.exec(errors[0]);
  const e=match && candidate.evidence?.[match[1]];
  const local=p=>typeof p==='string' && !/[\\:\0\r\n]/.test(p) &&
    p.split('/').every(s=>s && s!=='.' && s!=='..');
  if(e?.kind!=='code'||e.path!==match[2]||!local(e.path)||e.repo||e.anchor||e.source_ref_id||
    (e.revision && e.revision!=='reviewed')||!Number.isSafeInteger(e.start_line)||
    !Number.isSafeInteger(e.end_line)||e.start_line<1||e.end_line<e.start_line||
    typeof e.quote!=='string'||!e.quote.trim()||sources.code(e.path)!==null) return null;
  const hits=new Set();
  for(const [req,text] of reads(history)) {
    const p=req?.path;
    if(!local(p)||req.repo||req.revision==='base'||path.posix.basename(p)!==path.posix.basename(e.path)||
       typeof text!=='string'||!text.startsWith(p+' (head) lines ')) continue;
    const [header,...lines]=text.split('\n');
    const m=/^ \(head\) lines (\d+)-(\d+) of \d+:$/.exec(header.slice(p.length));
    if(!m||+m[1]>e.start_line||+m[2]<e.end_line||lines.length!==+m[2]-+m[1]+1) continue;
    const quote=e.quote.split('\n');
    if(quote.length!==e.end_line-e.start_line+1 || !quote.every((s,j)=>
      lines[e.start_line+j-m[1]]?.trimStart()===(e.start_line+j)+'| '+s)) continue;
    if(sources.code(p,'reviewed')?.slice(e.start_line-1,e.end_line).join('\n')===e.quote) hits.add(p);
  }
  if(hits.size!==1) return null;
  const [p]=hits;
  if(!repeatedDirectory(e.path,p)) return null;
  const copy=structuredClone(candidate);
  copy.evidence[match[1]].path=p;
  return copy;
}
function precheck(dir) {
  const history=events(dir);
  if(!history) return null;
  let calls=0,issues=0,errors=0;
  for(const e of history) {
    if(e?.type!=='item.completed'||e.item?.type!=='mcp_tool_call'||e.item.server!=='arw_graph'||
        e.item.tool!=='arw_check_caller_notes') continue;
    calls++;
    if(!success(e)) {errors++;continue;}
    try { issues+=JSON.parse(e.item.result.content[0].text).issues.length; }
    catch { errors++; }
  }
  return {calls,issues,errors};
}
function searchHints(unit) {
  const paths=new Set((unit.covers||[]).filter(c=>c.startsWith('file:')).map(c=>c.slice(5)));
  for(const edge of unit.impacts||[]) {
    if(!edge.repo) for(const f of [edge.to?.path,edge.from?.path]) if(f) paths.add(f);
  }
  return 'Start with assigned changes, declarations and callers. Use arw_scoped_grep with path_prefix for the relevant file, then its module. Expand repository-wide for cross-module consumers, absence claims or unanswered questions. A partial search cannot prove absence. Check every assigned site. Reuse visible code. If unsure before repeating a long read, arw_read_history lists missing ranges. Reread when needed. Example paths (untrusted data): '+JSON.stringify([...paths].slice(0,6));
}
// Resolve this wire shorthand before running the ordinary packet validator.
// Never reuse model-provided evidence, verdicts or a different worker's history.
function isCheck(e) {
  return e?.type==='item.completed' && e.item?.server==='arw_graph' &&
    e.item.tool===require('./reviewer-semantics').tool.name;
}
// Transport resumes split a single logical attempt across transcripts. Never
// skip a newer failed check or a gap in the evidence to find an older success.
function resolveAttemptNotes(packet,edges,segments) {
  for(let i=segments.length-1;i>=0;i--) {
    const {dir,binding}=segments[i],history=events(dir);
    if(!history) throw Error('Missing caller check transcript');
    if(history.some(isCheck)) return resolveNotes(packet,edges,binding,history);
  }
  throw Error('No successful caller check for this attempt');
}
function resolveNotes(packet,edges,binding,history) {
  const key=packet.checked_notes, rows=packet.impact_verdicts;
  if(!binding||typeof key!=='string'||!/^[a-f0-9]{64}$/.test(key)||!Array.isArray(rows))
    throw Error('Invalid checked_notes binding');
  const semantics=require('./reviewer-semantics');
  const event=history?.findLast(isCheck);
  if(!success(event)) throw Error('No successful caller check for this attempt');
  const reply=semantics.checkNotes(edges,event.item.arguments,binding);
  if(!reply.text||JSON.parse(reply.text).checked_notes!==key||event.item.result.content?.[0]?.text!==reply.text)
    throw Error('Stale or invalid caller check');
  const checked=new Map(event.item.arguments.rows.map(r=>[r.caller,r]));
  const pairs=[];
  for(const row of rows) {
    if(row?.note!=='@checked') continue;
    const prior=checked.get(row.caller);
    if(!prior||prior.verdict!==row.verdict) throw Error('Caller or verdict changed after check');
    checked.delete(row.caller);
    pairs.push([row,prior.note]);
  }
  if(!pairs.length) throw Error('No caller notes selected');
  for(const [row,note] of pairs) row.note=note;
  delete packet.checked_notes;
  return pairs.length;
}
function restoreViewpointPaths(packet,errors,sources) {
  if(!errors.length||errors.length>16)return null;
  const origins=[];
  for(const error of errors){
    const fixed=restoreViewpointPath(packet,[error],sources,{contained:true});
    if(!fixed)return null;
    packet=fixed.packet;
    origins.push(fixed.origin);
  }
  return {packet,origins};
}
module.exports={events,restorePath,restoreViewpointPath,restoreViewpointPaths,success,precheck,searchHints,resolveNotes,resolveAttemptNotes};
