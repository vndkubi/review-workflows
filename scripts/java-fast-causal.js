'use strict';

// Keep the targeted experiment independent of the eight-case pilot.
const fs = require('node:fs');
const path = require('node:path');
const {sha256,writeJsonAtomic} = require('../src/lib/util');
const {toolDigest} = require('../src/lib/freeze');
const {trace} = require('./java-pilot-report');

const target = 'appsmith-8f40fd07';
const control = 'jersey-clean-5698';

function select(ev, clean) {
  const id = clean ? control : target;
  const rows = ev.loadCases({only:[id]});
  const c = rows[0];
  if (rows.length!==1 || c.id!==id || c.errors.length || !c.java_eval?.verified ||
      c.java_eval.split!=='development' || c.ground_truth_confidence!=='confirmed' ||
      Boolean(c.clean)!==clean || (clean ? c.expected.length : !c.expected.some(e=>e.id==='E1' && !e.excluded)) ||
      ![c.base,c.head].every(x=>/^[a-f0-9]{40}$/.test(x)) ||
      require('../src/lib/git').mergeBase(c.repo,c.base,c.head)!==c.base)
    throw Error('Expected verified pinned development case '+id);
  return c;
}

function checkCell(ev,card,cell,c,tool,label) {
  const env = {...process.env,...cell.env};
  const flags = require('../src/lib/java-capabilities').settings(env);
  if (card.label!==label+'-'+cell.name || card.tool_sha256!==tool ||
      card.corpus_sha256!==ev.corpusDigest([c]) || card.executor!=='codex' ||
      card.config!==cell.config || card.model!=='gpt-6-luna' || card.judge_model!==card.model ||
      card.effort!=='max' || card.repeat!==1 || card.planned_cases?.length!==1 ||
      card.planned_cases[0]!==c.id || !require('node:util').isDeepStrictEqual(card.java_features,flags) ||
      card.config_sha256!==ev.configDigest(ev.resolveConfigFlags(cell.config),flags,[c],env))
    throw Error('Fast pilot fingerprint mismatch: '+card.id);
}

function verdict(a,b,clean,judgements={}) {
  if ([a,b].some(x=>!x?.complete || x.status!=='EXECUTED_PASS' || x.gap ||
      x.verification_gaps==null || !x.evidence?.final || !(x.wall_ms>0) || !(x.cost?.input_tokens>0)))
    return 'INCONCLUSIVE';
  if ([a,b].some(x=>x.verification_gaps!==0 || x.evidence.final.fabricated!==0 || x.evidence.final.unchecked!==0))
    return 'REGRESSION';
  const hit = x=>x.details.expected.find(e=>e.id==='E1')?.found;
  if (!clean && hit(a) && !hit(b)) return 'REGRESSION';
  if (b.cost.input_tokens*100>a.cost.input_tokens*115 || b.wall_ms*100>a.wall_ms*120) return 'OVER_BUDGET';
  if (!clean && (hit(a)!==false || hit(b)!==true)) return 'NO_MEASURED_GAIN';
  for (const [side,x] of [['A',a],['B',b]]) {
    for (const f of x.details.findings) {
      const answer = judgements[side]?.[f.id];
      if (!['tp','fp'].includes(answer?.value) || !answer.reason?.trim()) return 'PENDING_REVIEW';
      if (side==='B' && answer.value==='fp') return 'REGRESSION';
    }
  }
  if (clean) return 'FAST_PILOT_PASSED';
  const matched = b.details.expected.find(e=>e.id==='E1').by;
  return b.details.findings.some(f=>matched.includes(f.id) && judgements.B[f.id].root==='E1')
    ? 'TARGET_VERIFIED' : 'PENDING_REVIEW';
}

function report(ev,c,cards,clean,answers) {
  const missing = [];
  const writePilot = cards[1].java_features?.ARW_JAVA_WRITE_FAILURE==='on';
  const hPilot = cards[1].java_features?.ARW_HYPOTHESIS_REVIEW==='on';
  const activation = [];
  const plans = [];
  const traces = [];
  const rows = cards.map((card,index)=>{
    const x = card.cases[0];
    if (!card.finished_at || card.stopped || card.cases.length!==1 || x.id!==c.id ||
        x.inputs?.base!==c.base || x.inputs.head!==c.head || !x.inputs.diff_sha256 ||
        x.inputs.labels_sha256!==sha256(JSON.stringify([c.expected,c.not_expected,c.clean])))
      throw Error('Incomplete or mismatched pair: '+card.id);
    const recorded = trace(ev,card,x,new Map(),missing);
    if (recorded) {
      const file = path.join(ev.evalDir(),'runs',card.id,recorded.revision,'units.json');
      const units = JSON.parse(fs.readFileSync(file,'utf8')).units;
      const chains = units.flatMap(u=>u.java_review?.causal || []);
      if (hPilot) {
        plans.push(units.map(({obligations,...rest})=>rest));
        const sites=units.flatMap(u=>u.obligations || []);
        const validation=JSON.parse(fs.readFileSync(path.join(path.dirname(file),'validation.json'),'utf8'));
        const answers=validation.hypotheses || [];
        const hit=x.details.expected.find(e=>e.id==='E1');
        if (index && !clean && hit?.found && !answers.some(v=>v.rule==='H01' &&
            v.verdict==='supported' && v.finding_ids?.some(id=>hit.by.includes(id))))
          missing.push('Expected match not linked to supported H01');
        activation.push({sites:sites.length,verdicts:answers.map(v=>[v.id,v.verdict])});
        if (!index && sites.length) missing.push('Unexpected baseline activation');
        const e=c.expected.find(e=>e.id==='E1');
        if (index && !clean && !sites.some(o=>o.rule==='H01' && o.path===e.path &&
            o.related.some(([file,line])=>file===e.path && line>=e.lines[0] && line<=e.lines[1]) &&
            answers.some(v=>v.id===o.id && v.verdict!=='not_answered'))) missing.push('Target H01 missing');
      }
      if (writePilot) traces.push(units.map(u=>[u.id,u.java_review?.causal || []]));
      if (!writePilot && !index && chains.length) missing.push('Unexpected trace in control');
      if (!hPilot && (index || writePilot) && !clean && !chains.some(t=>t.file===c.expected.find(e=>e.id==='E1').path &&
          t.declaration && t.mutation && t.consumer)) missing.push('Target trace missing');
    }
    return x;
  });
  const [a,b] = rows.map(x=>x.inputs);
  if (hPilot && !require('node:util').isDeepStrictEqual(plans[0],plans[1])) missing.push('Non-hypothesis unit inputs differ');
  if (writePilot && !require('node:util').isDeepStrictEqual(traces[0],traces[1])) missing.push('Causal inputs differ');
  if (a.diff_sha256!==b.diff_sha256 && !(a.comparable_sha256 && a.comparable_sha256===b.comparable_sha256))
    missing.push('patch mismatch');
  const ids = cards.map(card=>card.id);
  const key = sha256(JSON.stringify(cards));
  const review = answers[key] || {};
  const metrics = rows.map(x=>({
    input_tokens:x.cost?.input_tokens, wall_ms:x.wall_ms, gaps:x.verification_gaps,
    matches:x.details?.expected, findings:x.details?.findings?.map(f=>f.id),
  }));
  const delta = field=>metrics[0][field]>0 ? metrics[1][field]/metrics[0][field]-1 : null;
  const change = {input_tokens:delta('input_tokens'),wall_ms:delta('wall_ms')};
  return {ids,key,metrics,change,missing,...(hPilot?{activation}:{}),decision:missing.length?'INCONCLUSIVE':verdict(...rows,clean,review),
    rollout:false};
}

async function pair(ev,cells,c,tool,label,mode) {
  const previous = ev.listRuns().filter(r=>r.label?.startsWith(label+'-'));
  if (mode==='run' && previous.length) throw Error('Trial exists. Use --resume or select a fresh --trial');
  if (mode==='resume' && !previous.length) throw Error('No trial to resume');
  const cards = [];
  for (const cell of cells) {
    const matches = previous.filter(r=>r.label===label+'-'+cell.name);
    if (matches.length>1 || (!matches.length && (mode==='report' || (mode==='resume' && !cards.length))))
      throw Error('Missing or ambiguous cell '+cell.name);
    if (toolDigest()!==tool || ev.corpusDigest(ev.loadCases({only:[c.id]}))!==ev.corpusDigest([c]))
      throw Error('Tool or corpus drift');
    let card;
    if (matches.length) {
      card = ev.loadRun(matches[0].id);
      checkCell(ev,card,cell,c,tool,label);
      if (!card.finished_at) throw Error('Cell may still be active: '+card.id);
      if (mode==='resume' && (card.stopped || !card.cases[0] || card.cases[0].status==='NO_RESULT')) {
        const saved = {...process.env};
        try {
          Object.assign(process.env,cell.env);
          ({card}=await ev.resumeEval(card.id,{log:console.log}));
        } finally {
          for (const k of Object.keys(cell.env)) {
            if (saved[k]===undefined) delete process.env[k];
            else process.env[k]=saved[k];
          }
        }
      }
    } else {
      const result = await ev.runMatrix({cells:[cell],only:[c.id],label,log:console.log});
      card = result.cells[0].card;
    }
    checkCell(ev,card,cell,c,tool,label);
    console.log(cell.name,card.id);
    const scoredGap = cell.env.ARW_HYPOTHESIS_REVIEW==='on' && card.cases[0]?.status==='EXECUTED_FAIL' &&
      card.cases[0].verification_gaps>0;
    if (card.stopped || (!scoredGap && (!card.cases[0]?.complete || card.cases[0].status!=='EXECUTED_PASS')))
      throw Error('INCONCLUSIVE: '+(card.stopped || card.id));
    cards.push(card);
  }
  return cards;
}

async function main(args,ev,cells) {
  if (args._.length!==1 || Object.keys(args).some(k=>!['_','clean','run','resume','trial','judgements','report'].includes(k)) ||
      ['clean','run','resume','report'].some(k=>args[k]!==undefined && args[k]!==true) ||
      [args.run,args.resume,args.report].filter(Boolean).length>1)
    throw Error('fast-causal or fast-write [--trial ID] [--clean] [--run | --resume | --report] [--judgements FILE]');
  const trial = args.trial ?? 'default';
  if (typeof trial!=='string' || !/^[A-Za-z0-9_]{1,32}$/.test(trial)) throw Error('Invalid trial ID');
  const tool = toolDigest();
  const prefix = 'java-'+args._[0]+'-'+trial+'-';
  const mode = args.run?'run':args.resume?'resume':args.report?'report':null;
  const clean = args.clean===true;
  const c = select(ev,clean);
  console.log(prefix,c.id,c.base,c.head,tool);
  if (!mode) return;
  if (process.env.ARW_EXECUTOR_MODULE || (process.env.ARW_EXECUTOR && process.env.ARW_EXECUTOR!=='codex'))
    throw Error('Fast pilot requires Codex');
  process.env.ARW_EVAL_QUOTA_WAIT_HOURS='0';
  const answers = args.judgements ? JSON.parse(fs.readFileSync(args.judgements,'utf8').replace(/^\uFEFF/,'')) : {};
  if (clean) {
    const app = select(ev,false);
    const prior = await pair(ev,cells,app,tool,prefix+'target','report');
    const gate = report(ev,app,prior,false,answers);
    if (gate.decision!=='TARGET_VERIFIED') throw Error('Clean run blocked: '+gate.decision);
  }
  const label = prefix+(clean?'clean':'target');
  const ordered=clean && args._[0]==='fast-hypothesis' ? [...cells].reverse() : cells;
  const cards = await pair(ev,ordered,c,tool,label,mode);
  if (ordered!==cells) cards.reverse();
  const result = report(ev,c,cards,clean,answers);
  if (args._[0]==='fast-hypothesis') {
    const md=['# '+label,'',result.decision,'',...result.metrics.map((m,i)=>cells[i].name+' · '+m.input_tokens+' input tokens · '+m.wall_ms+' ms · gaps '+m.gaps+' · '+(result.activation[i]?.sites??'?')+' hypotheses'),'',...result.missing];
    fs.writeFileSync(path.join(ev.evalDir(),label+'.md'),md.join('\n')+'\n');
  }
  const file = path.join(ev.evalDir(),label+'.json');
  writeJsonAtomic(file,result);
  console.log(result.decision,file);
  if (['INCONCLUSIVE','REGRESSION','OVER_BUDGET'].includes(result.decision)) process.exitCode=2;
}
module.exports = {pair,main,verdict,report,checkCell,select};
