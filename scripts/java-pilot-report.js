'use strict';
// Adjudication is a separate local artifact. Never import new positives into
// the frozen recall denominator or publish candidate quotes.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const matrix = require('./java-review-matrix');
const stats = require('../src/lib/eval-stats');
const {quality} = require('../src/lib/java-pilot');
const read = f => JSON.parse(fs.readFileSync(f,'utf8'));
const digest = obj => crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');

function verdict(a,b,missing) {
  if (missing.length || [a,b].some(x=>[x.precision,x.recall,x.macro,x.root_recall,x.p95_ms,x.tokens].some(v=>!Number.isFinite(v)))) return 'INCONCLUSIVE';
  if (b.lost || b.precision<a.precision || b.recall<a.recall || b.macro<a.macro || b.root_recall<a.root_recall ||
      b.alarms>a.alarms || b.tokens>a.tokens*1.15 || b.p95_ms>a.p95_ms*1.2 || b.invalid || b.gaps>a.gaps) return 'REGRESSION';
  if (a.invalid) return 'INCONCLUSIVE';
  return b.recall>=0.875 && b.macro>=0.75 && b.full>=3 && b.recall>a.recall && b.macro>a.macro
    ? 'PILOT_IMPROVED' : 'NO_MEASURED_GAIN';
}

function metrics(ev,card,answers,missing) {
  const totals=ev.aggregate(card.cases);
  let tp=0,fp=0,pending=0;
  const judgements=new Map();
  for (const c of card.cases) {
    if (!c.complete || c.status!=='EXECUTED_PASS' || c.gap || c.verification_gaps==null ||
        !c.evidence?.final || !c.cost?.input_tokens || !c.wall_ms) missing.push('incomplete: '+c.id);
    for (const f of c.details.findings) {
      const answer=answers.get(JSON.stringify([card.id,c.id,f.id]));
      const value=answer?.value;
      if (!['tp','fp'].includes(value)) { pending++; continue; }
      const group=JSON.stringify([c.id,answer.group || answer.id]);
      if (judgements.has(group) && judgements.get(group)!==value) missing.push('conflicting labels: '+answer.id);
      judgements.set(group,value);
      if (f.verdict==='tp' && value==='fp') missing.push('check expected match: '+answer.id);
    }
  }
  for (const v of judgements.values()) v==='tp' ? tp++ : fp++;
  if (pending) missing.push(card.id+' pending: '+pending);
  return {recall:totals.recall,...quality(card.cases),precision:pending || !tp && !fp ? null : tp/(tp+fp),tp,fp,pending,
    alarms:totals.clean_alarm_cases, tokens:totals.completed?totals.input_tokens/totals.completed:null,p95_ms:totals.wall_ms.p95,
    gaps:card.cases.reduce((s,c)=>s+(c.verification_gaps||0),0),
    followups:card.cases.reduce((s,c)=>s+(c.followup_requests||0),0),
    invalid:totals.evidence.final.fabricated+totals.evidence.final.unchecked};
}

function adjudication(ev,ids,dir,trialDigest=null) {
  const file=n=>path.join(dir,n+'.json');
  if (!fs.existsSync(dir)) {
    ev.blindExport(ids,{out:dir,allFindings:true,seed:crypto.randomInt(1,2147483647)});
    fs.writeFileSync(file('manifest'),JSON.stringify({ids,trialDigest,checksum:digest([read(file('key')),read(file('items'))])}));
  }
  const manifest=read(file('manifest')),key=read(file('key')),labels=read(file('labels'));
  if (trialDigest && manifest.trialDigest!==trialDigest) throw Error('Blind rubric or scorecards changed');
  if (digest(ids)!==digest(manifest.ids) || manifest.checksum!==digest([key,read(file('items'))])) throw Error('blind pack mismatch');
  const groups=fs.existsSync(file('groups'))?read(file('groups')):{};
  return new Map(Object.entries(key).map(([id,k])=>[JSON.stringify([k.run,k.case,k.finding]),{id,value:labels[id],group:groups[id]}]));
}

function trace(ev,card,c,answers,missing) {
  if (!c.run_dir) { missing.push('no artifacts: '+c.id); return null; }
  const root=path.join(ev.evalDir(),'runs',card.id);
  const review=path.resolve(root,c.run_dir,'review');
  if (!review.startsWith(root+path.sep)) throw Error('invalid review directory');
  try {
    const {context_id}=read(path.join(review,'context.json'));
    const revision=path.join(review,'revisions',context_id);
    const v=read(path.join(revision,'validation.json'));
    if (!v.complete || v.status!=='EXECUTED_PASS' || v.drift?.length ||
        v.jobs.some(j=>j.required && j.status!=='EXECUTED_PASS')) missing.push('validation: '+c.id);
    const files=new Set();
    const findings=v.findings.map(f=>{
      const packet='packets/'+f.role+'/'+f.unit_id+'.json';
      const rebuttal=f.rebuttal_from ? 'rebuttals/'+f.rebuttal_from+'.json' : null;
      files.add(packet);
      if (rebuttal) files.add(rebuttal);
      return {id:f.id,state:f.state,packet,rebuttal,gates:f.rebuttal_gates,
        judgement:answers.get(JSON.stringify([card.id,c.id,f.id]))};
    });
    for (const file of files) if (!fs.existsSync(path.join(revision,file))) missing.push('missing '+c.id+' '+file);
    return {revision:path.relative(root,revision),findings};
  } catch (err) {
    missing.push('invalid artifacts: '+c.id+' '+err.message);
    return null;
  }
}

function report(ev,ids,dir) {
  const missing=[], rows=ev.loadCases(), selected=matrix.prepare(rows,'pilot-improvement');
  const cards=ids.map(id=>ev.loadRun(id));
  const [a,b]=cards;
  const fingerprint=ev.corpusDigest(rows);
  const cells=matrix.cells('pilot-improvement');
  for (const [i,c] of cards.entries()) {
    if (!c.finished_at || c.stopped || c.repeat!==1 || c.cases.length!==8 ||
        c.corpus_sha256!==fingerprint || c.tool_sha256!==a.tool_sha256 || !c.tool_sha256 ||
        c.executor!=='codex' || c.model!=='gpt-6-luna' || c.judge_model!==c.model || c.effort!=='max' ||
        c.config!=='multi-agent' || c.label!=='java-pilot-improvement-'+cells[i].name ||
        Object.keys(c.java_features||{}).some(k=>!(k in cells[i].env) && !(['ARW_HYPOTHESIS_REVIEW','ARW_FEEDBACK_HINTS'].includes(k) && c.java_features[k]==='off')) ||
        Object.entries(cells[i].env).some(([k,v])=>k.startsWith('ARW_JAVA_') && (c.java_features?.[k] ?? (['ARW_JAVA_CAUSAL_TRACE','ARW_JAVA_WRITE_FAILURE'].includes(k)?'off':null))!==v))
      missing.push('invalid or incomplete cell '+c.id);
  }
  const pairs=selected.map(row=>{
    const [l,r]=cards.map(c=>c.cases.find(x=>x.id===row.id));
    const valid=l && r && ['base','head','labels_sha256'].every(k=>l.inputs?.[k] && l.inputs[k]===r.inputs?.[k]) &&
      l.inputs.base===row.base && l.inputs.head===row.head && l.inputs.diff_sha256 && r.inputs.diff_sha256 &&
      (l.inputs.diff_sha256===r.inputs.diff_sha256 || (l.inputs.comparable_sha256 && l.inputs.comparable_sha256===r.inputs.comparable_sha256));
    if (!valid) missing.push('pair mismatch '+row.id);
    const hits=x=>x?.details.expected.filter(e=>e.found).map(e=>e.id)||[];
    return {id:row.id,family:row.java_eval.family,pr:row.source.pr_url,
      rescued:hits(r).filter(x=>!hits(l).includes(x)),lost:hits(l).filter(x=>!hits(r).includes(x)),
      results:[l,r].map(x=>x && ({dir:x.run_dir,inputs:x.inputs,recall:x.recall,clean_alarm:x.clean_alarm,details:x.details}))};
  });
  const answers=missing.length?new Map():adjudication(ev,ids,dir);
  for (const p of pairs) p.results.forEach((result,i)=>{
    if (result) result.trace=trace(ev,cards[i],cards[i].cases.find(c=>c.id===p.id),answers,missing);
  });
  const [left,right]=cards.map(c=>metrics(ev,c,answers,missing));
  right.lost=pairs.reduce((n,p)=>n+p.lost.length,0);
  const positive=cards.map(c=>selected.filter(r=>!r.clean).map(r=>c.cases.find(x=>x.id===r.id)).filter(Boolean));
  const families=Object.fromEntries([...new Set(pairs.map(p=>p.family))].map(family=>{
    const ids=new Set(pairs.filter(p=>p.family===family).map(p=>p.id));
    return [family,cards.map(c=>metrics(ev,{...c,cases:c.cases.filter(x=>ids.has(x.id))},answers,[]))];
  }));
  const paired=missing.some(s=>!s.includes(' pending: ')) ? null : {
    overall:ev.pairedStats(a,b),
    macro:stats.bootstrapDiff(...positive,rs=>quality(rs).macro),
    roots:stats.bootstrapDiff(...positive,rs=>quality(rs).root_recall),
  };
  const gates = {
    tokens: left.tokens>0 && right.tokens>0 ? right.tokens<=left.tokens*1.15 : null,
    latency: left.p95_ms>0 && right.p95_ms>0 ? right.p95_ms<=left.p95_ms*1.2 : null,
    recall: right.recall>=.875 && right.recall>left.recall,
    macro: right.macro>=.75 && right.macro>left.macro,
    full: right.full>=3,
    precision: left.precision==null || right.precision==null ? null : right.precision>=left.precision,
    clean: right.alarms<=left.alarms,
    lost: !right.lost,
    evidence: !left.invalid && !right.invalid,
    coverage: right.gaps<=left.gaps,
  };
  return {ids,fingerprint,families,gates,decision:verdict(left,right,missing),missing,left,right,paired,pairs};
}
module.exports={report,verdict,metrics,trace,adjudication};

function markdown(result) {
  const {left,right,decision,missing,pairs,paired}=result;
  const fmt=x=>x==null?'—':typeof x==='number'?String(+x.toFixed(4)):String(x);
  const lines=['# Java E3 / E3+ · '+decision,'',
    'One repeat per PR. The pilot cannot authorize a rollout. Ratios are fractions. Missing precision requires blind adjudication.',
    '',...result.ids.map(id=>'- ['+id+'](runs/'+id+'/scorecard.md)'), '',
    '| Metric | E3 | E3+ | Change |','|---|---:|---:|---:|'];
  for (const [k,v] of Object.entries(left)) {
    const w=right[k];
    lines.push('| '+k+' | '+fmt(v)+' | '+fmt(w)+' | '+fmt(v==null||w==null?null:w-v)+' |');
  }
  lines.push('','## Gates','',...Object.entries(result.gates).map(([k,v])=>'- '+k+' '+(v==null?'UNKNOWN':v?'PASS':'FAIL')));
  lines.push('','| PR | Recall E3 | Recall E3+ | Rescued | Lost |','|---|---:|---:|---|---|');
  for (const p of pairs) lines.push('| ['+p.id+']('+p.pr+') | '+p.results.map(x=>fmt(x?.recall)).join(' | ')+' | '+p.rescued.join(', ')+' | '+p.lost.join(', ')+' |');
  for (const [k,ci] of Object.entries({recall:paired?.overall?.recall_diff,macro:paired?.macro,roots:paired?.roots})) {
    if (ci) lines.push('','Paired '+k+' delta (95% bootstrap) '+fmt(ci.est)+' ['+fmt(ci.lo)+', '+fmt(ci.hi)+']');
  }
  lines.push('','## Evidence by PR');
  for (const pair of pairs) {
    lines.push('', '### '+pair.id);
    pair.results.forEach((x,i)=>{
      if (!x?.trace) return;
      const dir='runs/'+result.ids[i]+'/'+x.trace.revision.replaceAll('\\','/')+'/';
      lines.push('', '['+(i?'E3+':'E3')+']('+dir+'report.md) · [validation]('+dir+'validation.json)');
      for (const e of x.details.expected) {
        lines.push('- '+e.id+' '+(e.found?'matched '+e.by.join(', '):'missed')+
          (e.near?.length?' (near '+e.near.join(', ')+')':''));
      }
      for (const f of x.trace.findings) {
        lines.push('- ['+f.id+']('+dir+f.packet+') '+f.state+(f.rebuttal?' [rebuttal]('+dir+f.rebuttal+')':''));
      }
    });
  }
  return lines.concat('',...missing.map(x=>'- '+x),'').join('\n');
}

if (require.main===module) {
  require('../src/lib/util').loadEnv();
  const ev=require('../src/lib/eval');
  const [a,b,out]=process.argv.slice(2);
  if (!a || !b || !out) throw Error('expected <E3 id> <E3plus id> <external blind directory>');
  const result=report(ev,[a,b],path.resolve(out));
  const prefix=path.join(ev.evalDir(),'improvement-'+a);
  fs.writeFileSync(prefix+'.json',JSON.stringify(result,null,2)+'\n');
  fs.writeFileSync(prefix+'.md',markdown(result));
  console.log(result.decision,prefix);
}
