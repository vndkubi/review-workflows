'use strict';
// One scorecard per PR, repeat and arm. Alternate arm order at each pair.
// A stopped pair cannot silently change the sample or the denominator.
const fs = require('node:fs');
const path = require('node:path');
const {sha256,writeJsonAtomic} = require('../src/lib/util');
const {toolDigest} = require('../src/lib/freeze');
const {pair} = require('./java-fast-causal');
const {trace,adjudication} = require('./java-pilot-report');
const stats = require('../src/lib/eval-stats');
const {quality} = require('../src/lib/java-pilot');
const {audit} = require('./hypothesis-audit');
const sum = (rows,key) => rows.reduce((n,r)=>n+r[key],0);
const ratio = (a,b) => b ? a/b : null;

function summarize(rows,repeat) {
  const cases=rows.map(r=>r.score);
  const times=cases.map(c=>c.wall_ms).sort((a,b)=>a-b);
  const p=q=>times[Math.ceil(q*times.length)-1];
  const pending=sum(rows,'pending');
  const q=quality(cases);
  const groups=rows.flatMap(r=>r.groups);
  const tp=groups.filter(v=>v==='tp').length;
  const clean=rows.filter(r=>r.score.clean);
  return {...q,full:q.full/repeat,positive:q.positive/repeat,roots:q.roots/repeat,
    recall:ratio(sum(cases,'found'),sum(cases,'expected')),pending,
    precision:pending?null:ratio(tp,groups.length),
    finding_precision:pending?null:ratio(sum(rows,'tp'),sum(rows,'tp')+sum(rows,'fp')),
    fp:groups.length-tp,serious_fp:sum(rows,'serious_fp'),
    clean_fp:pending?null:ratio(clean.filter(r=>r.fp).length,clean.length),
    alarms:clean.filter(r=>r.score.clean_alarm).length,
    tokens:cases.reduce((n,c)=>n+c.cost.input_tokens,0),wall_ms:sum(cases,'wall_ms'),p50_ms:p(.5),p95_ms:p(.95),
    activated:rows.filter(r=>r.sites>0).length,hinted:rows.filter(r=>r.hints>0).length,
    calls:sum(rows,'calls'),repairs:sum(rows,'repairs'),prompt_bytes:sum(rows,'prompt_bytes'),
    linked_matches:sum(rows,'linked'),first_attempt_rate:ratio(sum(rows,'first'),sum(rows,'sites')),
    obligations:sum(rows,'sites'),unresolved:sum(rows,'unresolved'),max_sites:Math.max(...rows.map(r=>r.sites)),
    stability:stats.stability(Array.from({length:repeat},(_,i)=>rows.filter(r=>r.repeat===i+1).map(r=>r.score)))};
}

function decide(a,b,{lost,missing,hints,holdout,ci}) {
  if (missing.length || a.precision==null || b.precision==null || (hints ? !b.hinted : !b.activated)) return 'INCONCLUSIVE';
  if (lost || b.recall<a.recall || b.macro<a.macro || b.root_recall<a.root_recall ||
      b.precision<a.precision || b.finding_precision<a.finding_precision || b.clean_fp>a.clean_fp ||
      b.alarms>a.alarms || b.serious_fp>a.serious_fp) return 'REGRESSION';
  if (b.tokens>a.tokens*1.15 || b.wall_ms>a.wall_ms*1.2 || b.p95_ms>a.p95_ms*1.2) return 'OVER_BUDGET';
  if (holdout) return ci?.lo>0 && b.root_recall>a.root_recall ? 'HOLDOUT_SUPPORTED' : 'INCONCLUSIVE';
  const gain=hints ? b.fp<a.fp || b.recall>a.recall || b.root_recall>a.root_recall :
    b.recall>=.875 && b.recall>a.recall && b.macro>=.75 && b.macro>a.macro && b.full>=3 && b.root_recall>a.root_recall;
  return gain?'PILOT_IMPROVED':'NO_MEASURED_GAIN';
}

function row(ev,card,repeat,answers,missing) {
  const score=card.cases[0];
  const info=trace(ev,card,score,answers,missing);
  const details=audit(path.join(ev.evalDir(),'runs',card.id),score);
  const groups=new Map();
  let pending=0,tp=0,fp=0,serious_fp=0;
  for (const f of score.details.findings) {
    const a=answers.get(JSON.stringify([card.id,score.id,f.id]));
    if (!['tp','fp'].includes(a?.value)) {pending++;continue;}
    const key=a.group || a.id;
    if (groups.has(key) && groups.get(key)!==a.value) missing.push('Conflicting group '+key);
    groups.set(key,a.value);
    if (a.value==='tp') tp++;
    else {
      fp++;
      if (f.verdict==='tp') missing.push('Disputed expected label '+a.id);
      if (['P1','P2'].includes(f.severity)) serious_fp++;
    }
  }
  const read=name=>JSON.parse(fs.readFileSync(path.join(ev.evalDir(),'runs',card.id,info.revision,name),'utf8'));
  const units=info?read('units.json').units:[];
  const verdicts=info?read('validation.json').hypotheses||[]:[];
  const sites=units.flatMap(u=>u.obligations||[]).length;
  if (sites!==verdicts.length || score.verification_gaps!==0 || !score.evidence?.final ||
      score.evidence.final.fabricated!==0 || score.evidence.final.unchecked!==0 ||
      !score.cost?.input_tokens || !score.wall_ms) missing.push('Incomplete evidence or metrics '+card.id);
  return {id:card.id,score,repeat,details,calls:details.calls,repairs:details.repairs,prompt_bytes:details.prompt_bytes,
    first:details.first_attempt_accepted,linked:details.linked_labels.length,groups:[...groups.values()],tp,fp,serious_fp,pending,sites,
    unresolved:verdicts.filter(v=>['cannot_determine','not_answered'].includes(v.verdict)).length,
    hints:units.flatMap(u=>u.approved_hints||[]).length};
}

function compare(ev,left,right,tool) {
  const card=rows=>({tool_sha256:tool,cases:rows.map(r=>({...r.score,repeat:r.repeat}))});
  const stats=ev.pairedStats(card(left),card(right));
  // General eval precision uses not_expected labels. Use independent blind
  // verdicts for this interval, with each PR and its repeats sampled together.
  const grouped=rows=>[...new Set(rows.map(r=>r.score.id))].sort().map(id=>
    rows.filter(r=>r.score.id===id).flatMap(r=>r.groups));
  const metric=groups=>{
    const labels=groups.flat();
    return labels.length ? labels.filter(v=>v==='tp').length/labels.length : NaN;
  };
  if (![...left,...right].some(r=>r.pending)) {
    stats.blind_precision_diff=require('../src/lib/eval-stats').bootstrapDiff(grouped(left),grouped(right),metric);
  }
  const changes=left.map(({score:a,repeat},i)=>{
    const b=right[i].score;
    const hits=c=>c.details.expected.filter(e=>e.found).map(e=>e.id);
    return {id:a.id,repeat,rescued:hits(b).filter(x=>!hits(a).includes(x)),lost:hits(a).filter(x=>!hits(b).includes(x))};
  });
  const sensitivity=[...new Set(changes.map(c=>c.id))].map(id=>{
    const tokens=rows=>rows.filter(r=>r.score.id!==id).reduce((n,r)=>n+r.score.cost.input_tokens,0);
    return {omit:id,token_delta:tokens(right)/tokens(left)-1};
  });
  return {stats,changes,sensitivity};
}

async function main(args,ev,cells,rows) {
  const phase=args._[0], trial=args.trial;
  if (typeof trial!=='string' || !/^[a-zA-Z0-9_]{1,32}$/.test(trial) ||
      ['run','report','resume'].filter(k=>args[k]).length>1) throw Error('Use --trial ID [--run | --resume | --report --judgements DIR]');
  if (process.env.ARW_EXECUTOR_MODULE || (process.env.ARW_EXECUTOR && process.env.ARW_EXECUTOR!=='codex')) throw Error('Codex required');
  const holdout=phase.startsWith('holdout');
  const repeat=holdout?3:Number(args.repeat||1);
  if (![1,3].includes(repeat)) throw Error('Use 1 or 3 repeats');
  const label='java-'+phase+'-'+trial;
  const tool=toolDigest(), corpus=ev.corpusDigest(rows);
  const git=require('../src/lib/git');
  for (const c of rows) {
    if (!c.base || !c.head || git.mergeBase(c.repo,c.base,c.head)!==c.base) throw Error('Unpinned revision '+c.id);
  }
  if (cells.some(c=>c.env.ARW_FEEDBACK_HINTS==='on') && !process.env.ARW_FEEDBACK_HINTS_FILE)
    throw Error('INSUFFICIENT_FEEDBACK: no approved snapshot');
  const flags=cells.map(c=>require('../src/lib/java-capabilities').settings({...process.env,...c.env}));
  if (cells.some(c=>c.env.ARW_FEEDBACK_HINTS==='on')) {
    const {hints}=require('../src/lib/judgements').snapshot(process.env);
    if (!hints.some(h=>!h.disabled && rows.some(c=>h.scope==='*' || h.scope===c.java_eval.repository)))
      throw Error('INSUFFICIENT_FEEDBACK');
    for (const hint of hints.filter(h=>!h.disabled)) {
      if (hint.sources.some(s=>rows.some(c=>
        [s.head,s.base].includes(c.head) || [s.head,s.base].includes(c.base) ||
        (s.repo===c.java_eval.repository && String(s.pr)===String(c.source.pr)))))
        throw Error('Feedback overlaps benchmark revisions or PRs');
    }
    const holdouts=ev.loadCases().filter(c=>c.java_eval?.split==='holdout');
    if (hints.some(h=>h.sources.some(s=>holdouts.some(c=>c.java_eval.repository===s.repo)))) throw Error('Holdout leakage in hints');
  }
  const digest=sha256(JSON.stringify([tool,corpus,flags,repeat,cells,process.env.ARW_JAVA_HOME]));
  console.log(label,rows.length,'PRs',repeat,'repeat(s)',digest);
  if (!args.run && !args.resume && !args.report) return;
  const file=path.join(ev.evalDir(),label);
  if (args.run) fs.writeFileSync(file+'.manifest',digest,{flag:'wx'});
  if (fs.readFileSync(file+'.manifest','utf8')!==digest) throw Error('Trial fingerprint changed');
  process.env.ARW_EVAL_QUOTA_WAIT_HOURS='0';
  const runs=[];
  for (let n=1;n<=repeat;n++) for (const [i,c] of rows.entries()) {
    if (flags.some(f=>f.hints_sha256 && f.hints_sha256!==require('../src/lib/judgements').snapshot(process.env).digest))
      throw Error('Approved hints changed during trial');
    const order=(n+i)%2 ? cells : [...cells].reverse();
    const prefix=label+'-r'+n+'-p'+i;
    const exists=ev.listRuns().some(r=>r.label?.startsWith(prefix+'-'));
    const mode=args.report?'report':args.resume && exists?'resume':'run';
    const cards=await pair(ev,order,c,tool,prefix,mode);
    const first=cards[0].cases[0].inputs;
    for (const [j,card] of cards.entries()) {
      const inputs=card.cases[0].inputs;
      if (inputs.base!==c.base || inputs.head!==c.head || !inputs.diff_sha256 ||
          inputs.labels_sha256!==sha256(JSON.stringify([c.expected,c.not_expected,c.clean])) ||
          (inputs.diff_sha256!==first.diff_sha256 && !(inputs.comparable_sha256 && inputs.comparable_sha256===first.comparable_sha256)))
        throw Error('Mismatched pair '+c.id);
      runs.push({arm:order[j].name,card,repeat:n});
    }
  }
  const ids=runs.map(r=>r.card.id);
  const trialDigest=sha256(JSON.stringify(['hypothesis-rubric-v1',digest,runs.map(r=>r.card)]));
  const answers=args.judgements?adjudication(ev,ids,path.resolve(args.judgements),trialDigest):new Map();
  const missing=[],data={},summary={},comparisons={};
  for (const {name} of cells) {
    data[name]=runs.filter(r=>r.arm===name).map(r=>row(ev,r.card,r.repeat,answers,missing));
    summary[name]=summarize(data[name],repeat);
  }
  for (const key of ['AB','AC','BD','CD','AD']) {
    const [a,b]=key;
    if (!data[a] || !data[b]) continue;
    const x=compare(ev,data[a],data[b],tool);
    x.decision=decide(summary[a],summary[b],{missing,lost:x.changes.some(c=>c.lost.length),
      hints:key==='AC'||key==='BD',holdout,ci:x.stats.recall_diff});
    comparisons[key]=x;
  }
  const {A,B,C,D}=summary;
  const interaction=D?(D.recall-B.recall)-(C.recall-A.recall):null;
  const per_case=Object.fromEntries(Object.entries(data).map(([arm,entries])=>
    [arm,entries.map(r=>({run:r.id,repeat:r.repeat,...r.details,pending:r.pending,tp:r.tp,fp:r.fp}))]));
  writeJsonAtomic(file+'.json',{digest,ids,missing,summary,comparisons,interaction,per_case,rollout:false});
  const lines=['# '+label,'',...Object.entries(summary).map(([k,v])=>k+' · recall '+v.recall+' · precision '+(v.precision??'pending')+' · tokens '+v.tokens),
    '',...Object.entries(comparisons).map(([k,v])=>k+' '+v.decision),...missing];
  fs.writeFileSync(file+'.md',lines.join('\n')+'\n');
  console.log(lines.join('\n'));
}
module.exports={main,summarize,decide,compare};
