'use strict';
// Offline only. Never load a run as an executable review or refresh its context.
const fs = require('node:fs');
const path = require('node:path');
const {findingClusters} = require('../../src/lib/cluster');
const {excludedFindingRanges} = require('../../src/lib/prompts');
const {recover} = require('../../src/lib/json-recovery');
const runsRoot = path.resolve(__dirname,'../../evals/runs');
const defaults = ['20261215-201955Z-p3b-b1-json-recovery','20261216-022111Z-m3-w1-off',
  '20261216-031900Z-m3-w1-2a0'].map(name=>path.join(runsRoot,name));
const usage = 'node scripts/quality/w3-replay.js [--run DIR ...] [--format json|md] [--out-dir DIR] [--strict] [--help]';
const real = fs.realpathSync.native;

function parseArgs(argv) {
  const options = {runs:[],format:'md'};
  for (let i=0; i<argv.length; i++) {
    const flag = argv[i];
    if (flag === '--help') return {help:true};
    if (flag === '--strict') { options.strict = true; continue; }
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw Error(usage);
    if (flag === '--run') options.runs.push(value);
    else if (flag === '--out-dir') options.out = value;
    else if (flag === '--format' && ['json','md'].includes(value)) options.format = value;
    else throw Error(usage);
  }
  if (!options.runs.length) options.runs = defaults;
  return options;
}

function inside(root, file) {
  const rel = path.relative(root,file);
  return rel !== '..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel);
}

// Check both lexical containment and junction/symlink destinations.
function source(root, ...parts) {
  const file = path.resolve(root,...parts);
  if (!inside(root,file) || !inside(root,real(file))) throw Error('Artifact outside input: '+file);
  return file;
}
function directories(root,...parts) {
  return fs.readdirSync(source(root,...parts),{withFileTypes:true}).filter(x=>x.isDirectory()).map(x=>x.name).sort();
}
function read(root,...parts) {
  return fs.readFileSync(source(root,...parts),'utf8');
}
function json(root,...parts) {
  return JSON.parse(read(root,...parts));
}
function outputDirectory(out, runs) {
  const protectedDirs = [...runs.map(r=>real(r)),fs.existsSync(runsRoot)?real(runsRoot):runsRoot];
  const check = dir => {
    if (protectedDirs.some(root=>inside(root,dir))) throw Error('Protected replay input: '+dir);
  };
  let dir = path.resolve(out);
  check(dir);
  const missing = [];
  while (!fs.existsSync(dir)) {
    if (path.dirname(dir) === dir) throw Error('No output ancestor');
    missing.unshift(path.basename(dir));
    dir = path.dirname(dir);
  }
  dir = real(dir);
  check(dir);
  for (const name of missing) {
    dir = path.join(dir,name);
    check(dir);
    fs.mkdirSync(dir);
    dir = real(dir);
    check(dir);
  }
  return dir;
}

const location = e => e.path+':'+e.start_line+'-'+e.end_line;
function classifyOverlap(finding, candidate, prompt, initial = prompt) {
  const unknown = {classification:'UNKNOWN'};
  if (!finding || !candidate || !Array.isArray(candidate.evidence) || !prompt) return unknown;
  const ranges = excludedFindingRanges(finding);
  const first = finding.evidence.find(e=>e?.kind==='code');
  const visible = first && !first.repo && first.revision!=='base' ? location(first) : null;
  if (visible && !initial?.includes(visible)) return unknown;
  const hits = new Set();
  let exact = false;
  for (const e of candidate.evidence.filter(e=>e?.kind==='code')) {
    if (e.repo || e.revision==='base') return unknown;
    const matches = ranges.filter(r=>r.path===e.path && e.start_line<=r.end_line && r.start_line<=e.end_line);
    if (!matches.length) return unknown;
    for (const r of matches) hits.add(location(r));
    if (location(e)===visible) exact = true;
  }
  if (!hits.size) return unknown;
  const a = hits.has(visible);
  return {
    classification:a ? (hits.size>1?'MIXED':'A_ONLY') : 'B_ONLY',
    first_code:visible, exact_first_code_match:exact, overlaps:[...hits],
    visible_in_initial_prompt:ranges.map(location).filter(s=>initial.includes(s)),
    visible_in_attempt_prompt:ranges.map(location).filter(s=>prompt.includes(s)),
  };
}

function reason(error) {
  if (/FINDING_STANDS cannot rely solely/.test(error)) return 'STANDS_OVERLAP';
  if (/FINDING_WITHDRAWN requires substantive/.test(error)) return 'WITHDRAWN_COUNTER_EVIDENCE';
  if (/invalid JSON|not one JSON object/i.test(error)) return 'INVALID_JSON';
  if (/quote not found|quote mismatch/i.test(error)) return 'QUOTE_MISMATCH';
  if (/does not exist at|path not found/i.test(error)) return 'PATH_NOT_FOUND';
  if (/GATES/.test(error)) return 'GATES_MISMATCH';
  if (/schema|must be|required property|unexpected property/i.test(error)) return 'SCHEMA';
  if (/context_overflow/i.test(error)) return 'CONTEXT_OVERFLOW';
  if (/environment_blocked|usage limit/i.test(error)) return 'ENVIRONMENT_BLOCKED';
  return error ? 'OTHER_VALIDATION' : 'UNKNOWN';
}

function timeline(lines, units, packets, validation, gap) {
  const rank = {viewpoint:0,business:1,technical:1,flow:1,orphan:2};
  const order = [...units].sort((a,b)=>rank[a.kind]-rank[b.kind] || (b.risk||0)-(a.risk||0))
    .flatMap(u=>u.roles.map(role=>u.id+'-'+role));
  for (const label of packets.keys()) if (!order.includes(label)) order.push(label);
  const accepted = new Set(), queued = new Map(), started = new Set(), completed = new Set();
  const events = [], calls = new Map(), open = new Map();
  const sweep = new Set();
  let postW2 = false;
  let clusters = [], lastTime = -Infinity;
  for (const [index,line] of lines.entries()) {
    const at = line.split(' ')[0], stamp = {at,line:index+1};
    if (line.trim()) {
      const time = Date.parse(at);
      if (!(time>=lastTime)) gap('Unproven event order at driver.log:'+stamp.line);
      else lastTime = time;
    }
    const q = line.match(/W3 stream queued rebuttal-(\S+)/);
    if (q) queued.set(q[1],stamp);
    if (/ W3 \d+ cluster\(s\) need a rebuttal/.test(line)) postW2 = true;
    const start = line.match(/ start rebuttal-(\S+) attempt=(\d+)/);
    if (start) {
      const id = start[1];
      started.add(id);
      if (postW2) sweep.add(id);
      if (!calls.has(id)) calls.set(id,[]);
      const call = {...stamp,attempt:Number(start[2])};
      calls.get(id).push(call);
      open.set(id,call);
    }
    const end = line.match(/ (accepted|rejected|invalid JSON|process failure|blocked) rebuttal-([^:\s]+)/);
    if (end) {
      if (end[1]==='accepted') completed.add(end[2]);
      const call = open.get(end[2]);
      if (call) { call.end = stamp; open.delete(end[2]); }
    }
    const label = line.match(/ accepted (\S+)$/)?.[1];
    if (!packets.has(label)) continue;
    if (accepted.has(label)) { gap('Repeated packet '+label); continue; }
    accepted.add(label);
    const ready = order.filter(k=>accepted.has(k) && packets.get(k).siblings.every(s=>accepted.has(s)));
    const previous = clusters;
    clusters = findingClusters(ready.flatMap(k=>packets.get(k).entries));
    for (const c of clusters) {
      const parents = previous.filter(p=>p.members.some(id=>c.members.includes(id)));
      if (parents.length < 2) continue;
      const targets = [...queued.keys()].filter(id=>c.members.includes(id));
      // A prior merge can have multiple targets. Count its parent once.
      const redundant = set => Math.max(0,parents.filter(p=>p.members.some(id=>
        targets.includes(id) && set.has(id))).length-1);
      events.push({...stamp,bridge:label,parents:parents.map(p=>p.members),members:c.members,
        targets:targets.map(id=>({id,queued:queued.get(id),started:started.has(id),completed:completed.has(id)})),
        queued_redundancy:redundant(queued),started_redundancy:redundant(started),completed_redundancy:redundant(completed)});
    }
  }
  const key = c=>JSON.stringify([...c.members].sort());
  const actual = new Set(clusters.map(key));
  const matched = validation.clusters.filter(c=>actual.has(key(c))).length;
  if (accepted.size!==packets.size || matched!==clusters.length || matched!==validation.clusters.length)
    gap('Unproven packet order or final cluster mismatch');
  return {events,calls,matched,queued,sweep};
}

function cost(receipt, gap) {
  const u = receipt.usage;
  const valid = !receipt.missing_usage && Number.isSafeInteger(u?.input_tokens) && Number.isSafeInteger(u?.cached_input_tokens) &&
    u.cached_input_tokens>=0 && u.input_tokens>=u.cached_input_tokens;
  if (!valid) gap('Missing or invalid usage '+receipt.receipt_id);
  const elapsed = receipt.elapsed_ms;
  if (!Number.isFinite(elapsed) || elapsed<0) gap('Invalid elapsed '+receipt.receipt_id);
  return {uncached_input:valid?u.input_tokens-u.cached_input_tokens:null,
    elapsed_ms:Number.isFinite(elapsed) && elapsed>=0?elapsed:null};
}

function attemptOverlap(dir, finding, previous, first) {
  const raw = read(dir,previous.attempt_dir,'raw-candidate.txt');
  const candidate = previous.json_recovery?.parse_recovered ? recover(raw)?.value : JSON.parse(raw);
  return classifyOverlap(finding,candidate,read(dir,previous.attempt_dir,'prompt.txt'),read(dir,first.attempt_dir,'prompt.txt'));
}

function inspectRevision(dir, lines, gap) {
  let proven = true;
  const timelineGap = reason => { proven = false; gap(reason); };
  const validation = json(dir,'validation.json');
  const units = json(dir,'units.json').units;
  const receipts = json(dir,'receipts.json');
  const packets = new Map(), findings = new Map();
  for (const {unit_id,role,status} of validation.jobs) {
    if (status!=='EXECUTED_PASS') { timelineGap('Incomplete packet '+unit_id+'/'+role); continue; }
    const packet = json(dir,'packets',role,unit_id+'.json');
    const roles = units.find(u=>u.id===unit_id)?.roles || [role];
    const entries = packet.findings.map(finding=>({finding,voter:unit_id+'/'+role}));
    for (const {finding} of entries) findings.set(finding.id,finding);
    packets.set(unit_id+'-'+role,{siblings:roles.map(r=>unit_id+'-'+r),entries});
  }
  const {calls,matched,events,queued,sweep} = timeline(lines,units,packets,validation,timelineGap);
  const jobs = [], retries = [], seen = new Set(), costs = new Map();
  const attemptDirs = new Set(directories(dir,'attempts').filter(name=>name.startsWith('rebuttal-')).map(name=>'attempts/'+name));
  for (const [file,rows] of Object.entries(receipts)) {
    const id = file.match(/^rebuttals\/([^/]+)\.json$/)?.[1];
    if (!id) continue;
    const log = calls.get(id) || [];
    if (log.length!==rows.length || !rows.length) timelineGap('Attempt count mismatch '+id);
    if (!findings.has(id)) gap('Missing finding '+id);
    try {
      if (json(dir,file).finding_id!==id) gap('Rebuttal ID mismatch '+id);
    } catch (err) { gap(err.message); }
    const generations = new Map();
    for (const [index,row] of rows.entries()) {
      const generation = row.execution_generation ?? 1;
      if (!generations.has(generation)) generations.set(generation,[]);
      const group = generations.get(generation);
      const call = log[index];
      if (row.label!=='rebuttal-'+id || !row.receipt_id || seen.has(row.receipt_id) ||
          call?.attempt!==row.attempt || !call?.end || !row.attempt_dir?.startsWith('attempts/rebuttal-'))
        timelineGap('Receipt/log mismatch '+row.receipt_id);
      seen.add(row.receipt_id);
      if (!attemptDirs.delete(row.attempt_dir)) gap('Missing or repeated attempt directory '+row.attempt_dir);
      if (group.length && row.attempt !== group.at(-1).attempt+1 && !row.transport_retry)
        gap('Non-contiguous attempts '+row.receipt_id);
      const metrics = cost(row,gap);
      costs.set(row,metrics);
      const previous = group.at(-1);
      if (previous) {
        const reasons = [...new Set((previous.errors || []).map(reason))];
        if (!reasons.length) {
          const failure = previous.error_class;
          if (failure==='context_overflow') reasons.push('CONTEXT_OVERFLOW');
          else if (['auth','billing','quota','config','integrity'].includes(failure)) reasons.push('ENVIRONMENT_BLOCKED');
          else reasons.push(failure ? 'TRANSPORT':'UNKNOWN');
        }
        const primary = reasons.includes('STANDS_OVERLAP')?'STANDS_OVERLAP':reasons[0];
        let overlap;
        if (primary==='STANDS_OVERLAP') {
          try { overlap = attemptOverlap(dir,findings.get(id),previous,group[0]); }
          catch (err) { gap(err.message); overlap = {classification:'UNKNOWN'}; }
          if (overlap.classification==='UNKNOWN') gap('Unproven overlap '+previous.receipt_id);
        }
        if (primary==='UNKNOWN') gap('Unknown retry '+row.receipt_id);
        const start = Date.parse(call?.at), end = Date.parse(call?.end?.at);
        if (!(end>=start)) gap('Missing retry timestamps '+row.receipt_id);
        retries.push({finding_id:id,generation,attempt:row.attempt,receipt_id:row.receipt_id,
          rejected_attempt:previous.attempt_dir,rejection_line:log[index-1]?.end?.line,
          primary_reason:primary,reasons,overlap,...metrics,start,end});
      }
      group.push(row);
    }
    for (const [generation,group] of generations) {
      if (group[0].attempt!==1) gap('Incomplete generation '+id);
      const groupCosts = group.map(row=>costs.get(row));
      const streamed = queued.has(id) && generation===1;
      const cluster = validation.clusters.find(c=>c.members.includes(id));
      const post_w2_fallback = !streamed && sweep.has(id) && Boolean(cluster?.members.some(other=>queued.has(other)));
      jobs.push({finding_id:id,generation,attempts:group.length,streamed,post_w2_fallback,
        uncached_input:sum(groupCosts,'uncached_input'),elapsed_ms:sum(groupCosts,'elapsed_ms'),
        recovered:group.filter(x=>x.json_recovery?.validation_passed).length});
    }
  }
  for (const unmatched of attemptDirs) gap('Unmatched attempt '+unmatched);
  for (const id of calls.keys()) if (!jobs.some(j=>j.finding_id===id)) timelineGap('Missing receipts '+id);
  const files = fs.existsSync(path.join(dir,'rebuttals')) ? fs.readdirSync(source(dir,'rebuttals')) : [];
  for (const file of files)
    if (file.endsWith('.json') && !receipts['rebuttals/'+file]) gap('Unmatched rebuttal '+file);
  for (const event of events) event.status = proven ? 'CONFIRMED' : 'UNPROVEN';
  return {jobs,retries,events,matched,final:validation.clusters.length,packets:packets.size};
}

function wall(rows) {
  let last = 0, total = 0;
  for (const {start,end} of [...rows].sort((a,b)=>a.start-b.start)) {
    if (!(end>=start)) return null;
    total += Math.max(0,end-Math.max(last,start));
    last = Math.max(end,last);
  }
  return total;
}
function sum(rows,key) {
  return rows.some(r=>r[key]==null)?null:rows.reduce((n,r)=>n+r[key],0);
}
function summarize(cases) {
  const jobs = cases.flatMap(c=>c.jobs), retries = cases.flatMap(c=>c.retries);
  const overlap = retries.filter(r=>r.overlap), events = cases.flatMap(c=>c.events).filter(e=>e.status==='CONFIRMED');
  const count = kind=>overlap.filter(r=>r.overlap.classification===kind).length;
  const reasons = {};
  for (const r of retries) reasons[r.primary_reason] = (reasons[r.primary_reason] || 0)+1;
  return {
    cases:cases.length,w1_packets:sum(cases,'packets'),w3_jobs:jobs.length,attempts:sum(jobs,'attempts'),
    w3_uncached_input:sum(jobs,'uncached_input'),w3_elapsed_ms:sum(jobs,'elapsed_ms'),
    post_w2_fallback:jobs.filter(j=>j.post_w2_fallback).length,
    successful_recoveries:sum(jobs,'recovered'),retries:retries.length,reasons,
    retries_with_usage:retries.filter(r=>r.uncached_input!==null).length,
    retry_uncached_input:sum(retries,'uncached_input'),retry_elapsed_ms:sum(retries,'elapsed_ms'),
    retry_wall_ms:sum(cases.map(c=>({ms:wall(c.retries)})),'ms'),
    overlap:{total:overlap.length,first_only:count('A_ONLY'),hidden_only:count('B_ONLY'),mixed:count('MIXED'),
      unknown:count('UNKNOWN'),retry_uncached_input:sum(overlap,'uncached_input'),retry_elapsed_ms:sum(overlap,'elapsed_ms')},
    clusters:{final:sum(cases,'final'),matched:sum(cases,'matched'),late_merges:events.length,
      redundant_queued_jobs:sum(events,'queued_redundancy'),redundant_started_jobs:sum(events,'started_redundancy'),
      redundant_completed_jobs:sum(events,'completed_redundancy')},
  };
}

function replay(inputs) {
  const roots = inputs.map(r=>real(r));
  if (roots.some((r,i)=>roots.slice(0,i).some(other=>path.relative(r,other)===''))) throw Error('Duplicate input run');
  const cases = [], gaps = [], runs = [];
  for (const root of roots) {
    const run = path.basename(root), before = cases.length;
    for (const name of directories(root,'cases')) {
      if (!fs.existsSync(path.join(root,'cases',name,'runs','prs'))) {
        gaps.push({run,case:name,reason:'Missing PR evidence'});
        continue;
      }
      const prs = source(root,'cases',name,'runs','prs');
      for (const pr of directories(prs)) {
        const review = source(prs,pr,'review');
        const logFile = path.join(review,'driver.log');
        const lines = fs.existsSync(logFile) ? read(review,'driver.log').split(/\r?\n/) : [];
        if (!lines.length) gaps.push({run,case:name,pr,reason:'Missing driver.log'});
        const revisions = directories(review,'revisions');
        for (const context of revisions) {
          const ref = {run,case:name,pr,context};
          const gap = reason=>gaps.push({...ref,reason});
          const selected = [];
          let active = revisions.length===1;
          for (const line of lines) {
            const batch = line.match(/batch start context=(\S+)/);
            if (batch) active = batch[1]===context;
            if (active) selected.push(line);
            else selected.push('');
          }
          try {
            const data = inspectRevision(source(review,'revisions',context),selected,gap);
            cases.push({...ref,...data});
          } catch (err) { gap(err.message); }
        }
        if (!revisions.length) gaps.push({run,case:name,reason:'No revisions'});
      }
    }
    if (before===cases.length) gaps.push({run,reason:'No readable cases'});
    runs.push({run,...summarize(cases.slice(before))});
  }
  const details = key=>cases.flatMap(c=>c[key].map(row=>({run:c.run,case:c.case,pr:c.pr,context:c.context,...row})));
  return {schema_version:'1.0',summary:{runs:runs.length,...summarize(cases)},runs,
    jobs:details('jobs'),retry_details:details('retries'),late_merge_events:details('events'),evidence_gaps:gaps};
}

function markdown(report) {
  const s = report.summary;
  const lines = ['# Offline W3 replay','',
    '| Run | Jobs | Attempts | Retries | Uncached retry | Executor ms | Wall ms | First | Hidden | Mixed | Unknown | Late merges | Extra starts |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'];
  for (const r of [...report.runs,{run:'Total',...s}]) {
    const o = r.overlap;
    lines.push('| '+[r.run,r.w3_jobs,r.attempts,r.retries,r.retry_uncached_input,r.retry_elapsed_ms,r.retry_wall_ms,
      o.first_only,o.hidden_only,o.mixed,o.unknown,r.clusters.late_merges,r.clusters.redundant_started_jobs]
      .map(v=>v??'UNKNOWN').join(' | ')+' |');
  }
  lines.push('',s.clusters.matched+'/'+s.clusters.final+' final clusters matched. Retry wall time merges overlapping intervals within each case.',
    '', 'Overlap retries used '+(s.overlap.retry_uncached_input??'UNKNOWN')+' uncached input tokens and '+
    (s.overlap.retry_elapsed_ms??'UNKNOWN')+' executor ms. These are observed costs.',
    '', '## Retry evidence','', ...Object.entries(s.reasons).map(([key,n])=>'- '+key+' '+n),'');
  for (const r of report.retry_details) lines.push('- '+r.run+' / '+r.case+' / '+r.context+' / '+r.rejected_attempt+
    ' (driver.log:'+r.rejection_line+') ? '+r.attempt+' '+r.reasons.join(', ')+' '+(r.overlap?.classification||'')+
    ' ? '+(r.uncached_input??'UNKNOWN')+' uncached, '+(r.elapsed_ms??'UNKNOWN')+' ms'+
    (r.overlap?' ? '+r.overlap.overlaps?.join(', '):''));
  lines.push('','## Late merges','');
  for (const e of report.late_merge_events) lines.push('- '+e.run+' / '+e.case+' / '+e.context+' driver.log:'+e.line+
    ' '+e.at+' '+e.status+' '+e.bridge+' ? '+e.members.join(', ')+' (extra starts '+e.started_redundancy+')',
    ...e.targets.map(t=>'  - '+t.id+' queued '+t.queued.at+' at driver.log:'+t.queued.line+
      ', started '+t.started+', completed '+t.completed));
  lines.push('','## Evidence gaps','');
  for (const gap of report.evidence_gaps) lines.push('- '+JSON.stringify(gap));
  if (!report.evidence_gaps.length) lines.push('None.');
  return lines.join('\n')+'\n';
}

function writeReports(out,runs,report) {
  const dir = outputDirectory(out,runs);
  const files = ['w3-replay.json','w3-replay.md'].map(name=>path.join(dir,name));
  if (files.some(file=>fs.existsSync(file))) throw Error('Refusing to overwrite replay report');
  fs.writeFileSync(files[0],JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  fs.writeFileSync(files[1],markdown(report),{flag:'wx'});
}

function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log([usage,'Repeat --run to replace the three historical defaults. Default stdout format is md.',
      '--out-dir writes both reports exclusively outside input runs. --strict fails on evidence gaps.',
      ...defaults].join('\n'));
    return;
  }
  const report = replay(options.runs);
  if (options.out) writeReports(options.out,options.runs,report);
  process.stdout.write(options.format==='json'?JSON.stringify(report,null,2)+'\n':markdown(report));
  if (options.strict && report.evidence_gaps.length) process.exitCode = 1;
}

module.exports = {parseArgs,replay,writeReports,classifyOverlap,reason,markdown};
if (require.main===module) {
  try { main(process.argv.slice(2)); }
  catch (err) { console.error(err.message); process.exitCode = 1; }
}
