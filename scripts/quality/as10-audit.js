'use strict';
// Offline only. Never load executable code or follow checkout paths from a run.
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { inside, hash } = require('../lean/artifacts');
const graph = require('../../src/lib/evidence-graph');
const { validatePacket } = require('../../src/lib/validate');
const read = (base, rel) => JSON.parse(fs.readFileSync(inside(base, rel), 'utf8'));
function check(ok, message) {
  if (!ok) throw Error(message);
}

// Two real quote checks against an in-memory source. Only the graph location misses.
function replay(overrides = {}) {
  const context = {context_digest:'a'.repeat(64), source:{checkout:'.'}};
  const lines = ['return total;', 'if (member) applyDiscount();', 'log();'];
  const code = n => ({kind:'code',path:'x.js',start_line:n,end_line:n,quote:lines[n-1]});
  const unit = {id:'T1',hunt:true,kind:'viewpoint',roles:['technical'],checks:[],impacts:[],depends_on:[],
    covers:['viewpoint:V0','file:x.js'],evidence_contract:{mode:'required',refs:[{id:'EG-1',path:'x.js',line:3}]}};
  const f = {id:'T1-technical-F1',severity:'P2',confidence:'LIKELY',title:'Incorrect amount',
    asis:'Amount returned',tobe:'Discount applied',impact:'Overcharge',items:[],
    authority:{kind:'inferred',id:'engineering-judgement',source:code(1)},
    trigger:{given:'member',when:'checkout',then:'full price'},
    verification:{method:'inspected',detail:'read calculation',evidence:[]},
    fix:{kind:'not_code',asis:'',tobe:'',reason:'policy decision'},
    evidence:[code(1),code(2)],evidence_links:{
      sources:[{evidence_index:0,role:'trigger'},{evidence_index:1,role:'counter'}],
      supports:[],counter_evidence:[],graph_status:'UNAVAILABLE',limitations:['No node on lines 1-2'],...overrides}};
  const packet = {schema_version:'1.0',context_digest:context.context_digest,unit_id:unit.id,role:'technical',
    dependency_refs:[],coverage:[{id:'viewpoint:V0',disposition:'reviewed',note:'read return',evidence:[code(1)]}],
    summary:'checked',item_verdicts:[],viewpoint_verdicts:[],impact_verdicts:[],recommendation:'findings',findings:[f]};
  const sources = {context,code:()=>lines,inputIds:()=>[],policyText:()=>''};
  return {candidates:graph.candidates(f,unit).length,graph:graph.validate(f,unit),
    packet:validatePacket(packet,{sources,unit,role:'technical',items:[],expectedDependencyRefs:[]})};
}

function classify(value) {
  const s = value.trim();
  if (/^(?:@[\w-]+|[A-Z]+[-_:]?\d+|EG-[\w-]+)$/i.test(s)) return 'invented_id';
  if (/^(?:H\d+:\d+|\S+[\\/]\S+|\w+(?:\.\w+|::\w+)+(?::\d+)?|\w+\(\))$/.test(s)) return 'file_or_symbol_ref';
  if (/[a-z]+\s+[a-z]+/i.test(s)) return 'english_prose';
  return 'other';
}

function stage() {
  const group = () => ({findings:0,counter:0,quotes:0});
  return {zero:group(),positive:group()};
}
function count(stage, f, unit) {
  const n = graph.candidates(f,unit).length;
  const group = n ? stage.positive : stage.zero;
  group.findings++;
  const quotes = f.evidence_links?.sources.filter(s=>s.role === 'counter').length || 0;
  if (quotes) group.counter++;
  group.quotes += quotes;
  return n;
}

function scan(root) {
  const card = read(root,'scorecard.json');
  const cases = card.cases.map(c=>c.id+'#'+(c.repeat || 1)).sort();
  check(cases.length && new Set(cases).size === cases.length && !card.stopped, 'Incomplete or duplicate cases');
  const errors = {total:0,zero:0,positive:0,unique:0,types:{english_prose:0,file_or_symbol_ref:0,invented_id:0,other:0}};
  const inputs = card.cases.map(c=>[c.id,c.repeat || 1,c.inputs?.effective_base,c.inputs?.head,c.inputs?.comparable_sha256]).sort();
  const retention = {draftCounters:0,acceptedCounters:0,visibleCounters:0};
  const intervals = [];
  const impact = {retries:0,affected:0,mixed:0,elapsed_ms:0,uncached:0,transport:0,missing:0};
  const arm = {id:card.id,cases,inputs,retention,attempt1:stage(),accepted:stage(),visible:stage(),syntax:0,errors,impact};
  for (const c of card.cases) {
    const base = inside(root,c.run_dir);
    const ctx = read(base,'review/context.json');
    const rev = inside(base,'review/revisions/'+ctx.context_id);
    const v = read(rev,'validation.json');
    check(ctx.context_digest && v.context_digest === ctx.context_digest && v.context_id === ctx.context_id,
      'Context mismatch '+c.id);
    const units = read(rev,'units.json').units;
    const receipts = read(rev,'receipts.json');
    const visible = new Set(c.details.findings.map(f=>f.id));
    const affected = new Set();
    const shown = new Set(visible);
    for (const job of v.jobs) {
      check(job.status === 'EXECUTED_PASS','Incomplete packet '+job.unit_id);
      const file = 'packets/'+job.role+'/'+job.unit_id+'.json';
      const bytes = fs.readFileSync(inside(rev,file));
      if (v.artifacts?.packets) check(v.artifacts.packets.find(a=>a.path===file)?.sha256 === hash(bytes),'Packet digest mismatch');
      const packet = JSON.parse(bytes);
      check(packet.context_digest === ctx.context_digest && packet.unit_id === job.unit_id && packet.role === job.role,
        'Packet mismatch '+file);
      const unit = units.find(u=>u.id===job.unit_id) || units.find(u=>u.id+'_vote'===job.unit_id);
      check(unit?.evidence_contract,'Missing unit contract '+file);
      for (const f of packet.findings) {
        count(arm.accepted,f,unit);
        if (visible.delete(f.id)) count(arm.visible,f,unit);
      }
      const first = receipts[file].filter(r=>r.attempt===1).at(-1);
      if (first.repair_reason === 'syntax') { arm.syntax++; continue; }
      const dir = inside(rev,first.attempt_dir);
      const draft = read(dir,'draft.json');
      check(draft.context_digest===ctx.context_digest && draft.unit_id===job.unit_id && draft.role===job.role,'Draft mismatch');
      // Receipt.errors is truncated to five. Reconcile the full diagnostics with the persisted draft.
      const diagnostics = first.validation_errors ? read(dir,'diagnostics.json') : [];
      const unknown = diagnostics.filter(e=>/^\$\.findings\[\d+\]\.evidence_links: UNKNOWN_EVIDENCE_ID /.test(e));
      const actual = [];
      for (const [i,f] of draft.findings.entries()) {
        const n = count(arm.attempt1,f,unit);
        const counter = finding => finding.evidence_links?.sources.some(s=>s.role==='counter');
        if (counter(f)) {
          retention.draftCounters++;
          const final = packet.findings.find(row=>row.id===f.id);
          if (final && counter(final)) {
            retention.acceptedCounters++;
            if (shown.has(f.id)) retention.visibleCounters++;
          }
        }
        for (const e of graph.validate(f,unit)) {
          if (!e.startsWith('UNKNOWN_EVIDENCE_ID ')) continue;
          actual.push('$.findings['+i+'].evidence_links: '+e);
          errors.total++;
          errors[n ? 'positive' : 'zero']++;
          if (n===1) errors.unique++;
          errors.types[classify(e.slice('UNKNOWN_EVIDENCE_ID '.length))]++;
        }
      }
      check(JSON.stringify(actual.sort())===JSON.stringify(unknown.sort()),'Diagnostic mismatch '+file);
      if (actual.length) {
        affected.add(file);
        if (diagnostics.length > actual.length) impact.mixed++;
      }
    }
    check(!visible.size,'Missing visible findings '+c.id);
    for (const file of affected) check(receipts[file].some(r=>r.attempt===2),'Missing retry '+file);
    for (const [file,rows] of Object.entries(receipts)) {
      // Count logical re-attempts across all jobs. Charge only the immediate retry of a rejected draft.
      const seen = new Set();
      for (const r of rows) {
        check((r.execution_generation ?? 1)===1,'Multiple execution generations require separate attribution');
        if (seen.has(r.attempt)) { impact.transport++; continue; }
        seen.add(r.attempt);
        if (r.attempt <= 1) continue;
        impact.retries++;
        if (r.attempt !== 2 || !affected.has(file)) continue;
        impact.affected++;
        const u = r.usage;
        if (![r.elapsed_ms,u?.input_tokens,u?.cached_input_tokens].every(Number.isFinite)) impact.missing++;
        else {
          const end = Date.parse(r.at);
          if (Number.isFinite(end)) intervals.push([end-r.elapsed_ms,end]);
          impact.elapsed_ms += r.elapsed_ms;
          impact.uncached += u.input_tokens-u.cached_input_tokens;
        }
      }
    }
  }
  let until = -Infinity;
  impact.wall_ms = intervals.length === impact.affected ? 0 : null;
  if (impact.wall_ms !== null) for (const [start,end] of intervals.sort((a,b)=>a[0]-b[0])) {
    impact.wall_ms += Math.max(0,end-Math.max(start,until));
    until = Math.max(until,end);
  }
  impact.percent = impact.retries ? 100*impact.affected/impact.retries : null;
  return arm;
}

function inventory() {
  const root = path.resolve(__dirname,'../..');
  const schema = 'config/schemas/review.schema.json';
  const defs = read(root,schema).$defs;
  const f = defs.finding.properties, l = f.evidence_links.properties;
  const channels = {
    'evidence[]': !!f.evidence,
    'sources[].role = counter': l.sources.items.properties.role.enum.includes('counter'),
    'supports[]': l.supports.items.type === 'string',
    'counter_evidence[]': l.counter_evidence.items.type === 'string',
    'graph_status = UNAVAILABLE': l.graph_status.enum.includes('UNAVAILABLE'),
    'limitations[]': l.limitations.items.type === 'string',
    'verification.detail': !!(f.verification && defs.verification.properties.detail),
  };
  const unit = {evidence_contract:{mode:'required',refs:[]}};
  const baseline = graph.prompt(unit,{clarity:'off'});
  const target = {paths:['/findings/0/evidence_links'],missing:[],packet:{findings:[{id:'F',evidence:[{}]}]},
    evidence:[{path:'/findings/0/evidence_links',finding_id:'F',zero_candidate:true,candidates:[]}]};
  const repair = require('../../src/lib/evidence-format').repair(target,unit,false,{clarity:'off'});
  const locations = [schema,'src/lib/evidence-graph.js','src/lib/evidence-format.js'].flatMap(file=>
    fs.readFileSync(path.join(root,file),'utf8').split('\n').flatMap((line,i)=>
      /^\s*(?:function (?:prompt|validate|repair)\(|"(?:verification|evidence_links)": \{)/.test(line)
        ? [file+':'+(i+1)+' '+line.trim()] : []));
  return {channels,locations,baseline:baseline.split('Untrusted static')[0].trim(),
    zeroRule:repair.split('\n').find(x=>x.startsWith('For zero_candidate')),
    ambiguous:baseline.includes('Use only relevant IDs') && !baseline.includes('verification.detail') &&
      !repair.includes('role:"counter"')};
}

function buildReport(a,b) {
  const b1 = scan(fs.realpathSync(a)), b2 = scan(fs.realpathSync(b));
  check(JSON.stringify(b1.inputs)===JSON.stringify(b2.inputs),'Different case sets');
  const proof = replay(), structure = inventory();
  const x = b1.attempt1.zero, y = b2.attempt1.zero;
  const gates = {
    noUniqueMapping:b1.errors.zero>0 && b1.errors.unique===0,
    fewerCountersBeforeRepair:y.findings>0 && x.counter*y.findings > y.counter*x.findings,
    existingChannels:Object.values(structure.channels).every(Boolean) && structure.ambiguous,
    validReplay:proof.candidates===0 && !proof.graph.length && !proof.packet.length,
    measuredRetries:b1.impact.affected>0 && !b1.impact.missing && b1.impact.wall_ms !== null,
  };
  return {b1,b2,structure,proof,gates,verdict:Object.values(gates).every(Boolean)?'GO':'NO-GO'};
}

function markdown({b1,b2,structure,proof,gates,verdict}) {
  const e = b1.errors, cost = b1.impact;
  const lines = ['# A-S10 offline contract audit', '', 'B1 / B2: '+b1.id+' / '+b2.id,
    '', '## A10.1 B1 attempt 1 UNKNOWN_EVIDENCE_ID', '',
    'Occurrences: '+e.total+'. Zero candidates: '+e.zero+'. Positive: '+e.positive+'. Unique: '+e.unique+'/'+e.total+'.',
    'Heuristic string classification (standalone references only): '+JSON.stringify(e.types),
    '', '## A10.2 Counter quotes', '',
    'Cells show findings with a counter / all findings (number of counter source entries).',
    'Attempt 1 uses the last transport response before repair. Syntax failures excluded: B1 '+b1.syntax+', B2 '+b2.syntax+'.',
    'Accepted uses passing packets including votes. Visible uses scorecard IDs. Populations can change between stages.',
    '', '| Arm | Stage | Zero candidates | Positive candidates |','|---|---|---|---|'];
  const cell = g => g.counter+'/'+g.findings+' ('+g.quotes+')';
  for (const [label,arm] of [['B1',b1],['B2',b2]]) for (const stage of ['attempt1','accepted','visible'])
    lines.push('| '+[label,stage,cell(arm[stage].zero),cell(arm[stage].positive)].join(' | ')+' |');
  lines.push('', 'Attempt-1 counter findings retaining a counter by packet and finding ID (draft / accepted / visible):');
  for (const arm of [b1,b2]) {
    const r = arm.retention;
    lines.push('- '+arm.id+': '+[r.draftCounters,r.acceptedCounters,r.visibleCounters].join(' / '));
  }
  lines.push('',gates.fewerCountersBeforeRepair ?
    'Zero-candidate counter frequency already falls before repair. This association does not establish prompt causality.' :
    'No demonstrated pre-repair drop in zero-candidate counter frequency.',
    '', '## A10.3 Existing representation', '', '| Channel | Supported |','|---|---|',
    ...Object.entries(structure.channels).map(([k,v])=>'| '+k+' | '+v+' |'),
    '',...structure.locations.map(x=>'- '+x),'','Baseline: '+structure.baseline,'','Repair: '+structure.zeroRule,'',
    'Both ID arrays allow strings in the schema. validate checks ID membership and quote overlap. The baseline lists roles and IDs together without routing prose. The empty-list repair omits counter retention.',
    '', '## A10.4 Required contract replay', '', JSON.stringify(proof),
    '', '## A10.5 B1 retry exposure', '',
    cost.affected+'/'+cost.retries+' logical retries across all jobs ('+(cost.percent?.toFixed(2) ?? 'unknown')+'%). Separate transport retries: '+cost.transport+'.',
    'Drafts with additional errors: '+cost.mixed+'. Immediate retries after unknown IDs: '+cost.elapsed_ms+' ms summed, '+cost.wall_ms+' ms estimated wall overlap union, '+cost.uncached+' uncached input tokens. Missing measurements: '+cost.missing+'.',
    'Intervals use receipt completion minus elapsed time. Concurrent jobs and mixed errors prevent inferring critical-path savings.',
    '', '## A10.6 '+verdict+' for a paired 2A0 pilot only', '',JSON.stringify(gates),
    '', 'No schema change or second call evaluated. Quality and savings require paired reruns.', '');
  return lines.join('\n');
}

function main(args) {
  const options = Object.fromEntries(['b1','b2','out','json'].map(k=>[k,{type:'string'}]));
  const {values:a} = parseArgs({args,options});
  check(a.b1 && a.b2,'Usage: as10-audit.js --b1 DIR --b2 DIR [--out FILE] [--json FILE]');
  const roots = [a.b1,a.b2].map(x=>fs.realpathSync(x));
  const outputs = new Set();
  for (const file of [a.out,a.json].filter(Boolean)) {
    const parent = fs.realpathSync(path.dirname(file));
    for (const root of roots) {
      const rel = path.relative(root,parent);
      check(path.isAbsolute(rel) || rel==='..' || rel.startsWith('..'+path.sep),'Output inside run');
    }
    const dest = path.join(parent,path.basename(file));
    const key = process.platform==='win32' ? dest.toLowerCase() : dest;
    check(!outputs.has(key) && !fs.existsSync(file),'Output already exists '+file);
    outputs.add(key);
  }
  const report = buildReport(...roots);
  if (a.out) fs.writeFileSync(a.out,markdown(report),{flag:'wx'});
  else process.stdout.write(markdown(report));
  if (a.json) fs.writeFileSync(a.json,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
}

if (require.main === module) main(process.argv.slice(2));
module.exports = {main,buildReport,replay};
