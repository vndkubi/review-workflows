'use strict';
// Read original scorecards and packets. Never re-label or re-run a PR.
const path = require('node:path');
const fs = require('node:fs');
const {sha256,readJson,readJsonIfExists,writeJsonAtomic} = require('../src/lib/util');
const {planDigest} = require('../src/lib/freeze');
const {receiptsOf} = require('../src/lib/eval-measure');
const {adjudication} = require('./java-pilot-report');

function audit(root,score) {
  const dir=path.resolve(root,score.run_dir || '.');
  if (!dir.startsWith(root+path.sep)) throw Error('Invalid case path');
  const pointer=readJson(path.join(dir,'review','context.json'));
  if (!/^[a-f0-9]+$/.test(pointer.context_id)) throw Error('Invalid context id');
  const rev=path.join(dir,'review','revisions',pointer.context_id);
  const load=name=>readJson(path.join(rev,name+'.json'));
  const context=load('context'),plan=load('units'),v=load('validation');
  if (planDigest(plan)!==context.plan_sha256 || context.context_digest!==pointer.context_digest ||
      v.context_digest!==context.context_digest || v.drift?.length ||
      context.source.head_sha!==score.inputs.head || context.source.base_sha!==score.inputs.base)
    throw Error('Mismatched audit artifacts');
  const receipts=receiptsOf(dir);
  const rows=v.hypotheses||[];
  const shown=new Set(score.details.findings.map(f=>f.id));
  const visible=rows.flatMap(r=>(r.finding_ids||[]).filter(id=>shown.has(id)));
  const first=rows.filter(r=>receipts.some(x=>x.label===r.unit_id+'-'+r.role &&
    x.attempt===1 && !x.validation_errors?.length && !x.error_class && r.verdict!=='not_answered'));
  const expected=score.details.expected;
  return {
    id:score.id,context_id:pointer.context_id,status:v.status,gaps:v.gaps,
    sites:plan.units.flatMap(u=>u.obligations||[]).length,
    hint_ids:[...new Set(plan.units.flatMap(u=>(u.approved_hints||[]).map(h=>h.id)))],
    first_attempt_accepted:first.length, linked_findings:[...new Set(visible)],
    matched_labels:expected.filter(e=>e.found).map(e=>e.id),
    linked_labels:expected.filter(e=>e.found && e.by.some(id=>visible.includes(id))).map(e=>e.id),
    verdicts:rows.map(r=>({id:r.id,unit:r.unit_id,verdict:r.verdict,line:r.line,
      checks:(r.checks||[]).map(c=>[c.id,c.result])})),
    wall_ms:score.wall_ms,calls:receipts.length,repairs:receipts.filter(r=>r.mode==='repair').length,
    prompt_bytes:receipts.reduce((n,r)=>n+(r.prompt_bytes||0),0),input_tokens:score.cost.input_tokens,
    output_tokens:score.cost.output_tokens,cached_tokens:score.cost.cached_input_tokens,
    error_classes:receipts.filter(r=>r.error_class).map(r=>r.error_class),
  };
}

function inspect(ev,cards) {
  return cards.map(card=>({
    id:card.id,tool:card.tool_sha256,corpus:card.corpus_sha256,config:card.config_sha256,
    stopped:card.stopped,finished:!!card.finished_at,
    cases:card.cases.map(c=>{
      try {return audit(path.join(ev.evalDir(),'runs',card.id),c);}
      catch(err) {return {id:c.id,status:'INCONCLUSIVE',reason:err.message};}
    }),
  }));
}

// Coordinator keeps key.json private. A blind judge edits labels.json and
// reasons.json only. Root mapping is performed separately after blind review.
function fastAnswers(ev,cards,dir) {
  if (cards.length!==2 || !cards[0].label?.endsWith('-A') ||
      cards[1].label!==cards[0].label.slice(0,-1)+'B' ||
      cards.some(c=>c.stopped || !c.finished_at || c.cases.length!==1) ||
      cards[0].tool_sha256!==cards[1].tool_sha256 || cards[0].corpus_sha256!==cards[1].corpus_sha256)
    throw Error('Expected a completed A/B pair in order');
  const key=sha256(JSON.stringify(cards));
  const answers=adjudication(ev,cards.map(c=>c.id),dir,'fast-v1-'+key);
  const reasonsFile=path.join(dir,'reasons.json');
  if (!fs.existsSync(reasonsFile)) writeJsonAtomic(reasonsFile,Object.fromEntries([...answers.values()].map(a=>[a.id,''])));
  const reasons=readJson(reasonsFile), roots=readJsonIfExists(path.join(dir,'roots.json'),{});
  const result={A:{},B:{}};
  let pending=0;
  cards.forEach((card,i)=>{
    const score=card.cases[0];
    for (const f of score.details.findings) {
      const a=answers.get(JSON.stringify([card.id,score.id,f.id]));
      const reason=reasons[a?.id];
      if (!['tp','fp'].includes(a?.value) || typeof reason!=='string' || !reason.trim()) {
        pending++;
        continue;
      }
      result[i?'B':'A'][f.id]={value:a.value,reason,root:roots[a.id]||null};
    }
  });
  const file=path.join(dir,'judgements.json');
  const prior=readJsonIfExists(file,{});
  writeJsonAtomic(file,{...prior,[key]:result});
  return {file,pending};
}

if (require.main===module) {
  const {parseArgs,loadEnv}=require('../src/lib/util');
  loadEnv();
  const args=parseArgs(process.argv.slice(2));
  const ev=require('../src/lib/eval');
  if (!args._.length || args._.some(id=>!/^[a-zA-Z0-9_-]+$/.test(id))) throw Error('Pass scorecard IDs [--blind external-dir]');
  const cards=args._.map(id=>ev.loadRun(id));
  console.log(JSON.stringify(inspect(ev,cards),null,2));
  if (args.blind) console.log(fastAnswers(ev,cards,path.resolve(args.blind)));
}
module.exports={audit,inspect,fastAnswers};
