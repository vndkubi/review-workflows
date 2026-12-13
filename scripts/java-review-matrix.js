'use strict';
// Read-only unless --run is explicit. Ground truth is supplied by a human,
// never inferred from framework names, repository names or model output.
const families = ['core', 'javax', 'jakarta', 'spring'];
function prepare(cases, phase) {
  if (phase === 'pilot-improvement') phase = 'pilot';
  if (!['pilot','development','holdout'].includes(phase)) throw new Error('expected pilot, development or holdout');
  const eligible = cases.filter(c => !c.errors?.length && c.java_eval?.verified === true &&
    (c.source?.pr || c.source?.pr_url) && families.includes(c.java_eval.family));
  const splits = new Map(), prs = new Set(), selected = [], gaps = [];
  for (const c of eligible) {
    const split = c.java_eval.split;
    const repo = (c.java_eval.repository || c.repo).replace(/\\/g,'/').toLowerCase();
    if (!['development','holdout'].includes(split)) throw new Error('missing split: ' + c.id);
    if (splits.has(repo) && splits.get(repo) !== split) throw new Error('repository leakage: ' + repo);
    splits.set(repo,split);
    const pr = repo + '#' + (c.source.pr || c.source.pr_url);
    if (prs.has(pr)) throw new Error('repeated PR: ' + pr);
    prs.add(pr);
  }
  for (const family of families) {
    const rows = eligible.filter(c=>c.java_eval.family===family);
    for (const split of ['development','holdout']) {
      if (phase === 'pilot' && split === 'holdout') continue;
      const pool = rows.filter(c=>c.java_eval.split===split).sort((a,b)=>a.id.localeCompare(b.id));
      const positive = pool.filter(c=>!c.clean && c.expected?.some(e=>!e.excluded));
      const clean = pool.filter(c=>c.clean && !c.expected?.some(e=>!e.excluded));
      const n = phase === 'pilot' ? 1 : 3, m = phase === 'pilot' ? 1 : 2;
      if (positive.length<n || clean.length<m) gaps.push(family+' '+split+' positive '+positive.length+'/'+n+' clean '+clean.length+'/'+m);
      if (phase === 'pilot' || phase === split) selected.push(...positive.slice(0,n),...clean.slice(0,m));
    }
  }
  if (gaps.length) throw new Error('Incomplete verified Java corpus\n'+gaps.join('\n'));
  return selected;
}
function cells(phase) {
  const arms = {'fast-hypothesis':'AB','pilot-hypothesis':'AB','pilot-feedback':'AC','pilot-combined':'ABCD','holdout-hypothesis':'AB'};
  if (Object.hasOwn(arms,phase)) {
    const base=cells('pilot-improvement')[0].env;
    return [...arms[phase]].map(name=>({name,config:'multi-agent',env:{
      ...base,ARW_JAVA_ANALYSIS_LEVEL:'diff',ARW_JAVA_SEMANTIC_CONTEXT:'on',
      ARW_HYPOTHESIS_REVIEW:'BD'.includes(name)?'on':'off',
      ARW_HYPOTHESIS_RULES:phase==='fast-hypothesis'?'H01':process.env.ARW_HYPOTHESIS_RULES||'H01',
      ARW_FEEDBACK_HINTS:'CD'.includes(name)?'on':'off',ARW_KNOWLEDGE_BANK:'off',
      ARW_PLAIN_REVIEW:'off',ARW_SMALL_PR:'off',ARW_INDEX_CACHE:'off',
    }}));
  }
  if (phase === 'fast-write') {
    const base = cells('fast-causal')[1].env;
    return ['off','on'].map((value,i)=>({name:i?'B':'A',config:'multi-agent',env:{...base,ARW_JAVA_WRITE_FAILURE:value}}));
  }
  if (phase === 'fast-causal') {
    const base = cells('pilot-improvement')[1].env;
    return ['off','on'].map((value,i)=>({name:i?'B':'A',config:'multi-agent',env:{...base,ARW_JAVA_CAUSAL_TRACE:value}}));
  }
  const improvement = phase === 'pilot-improvement';
  const steps = improvement ? [3,5] : phase === 'holdout' ? [0,4] : phase === 'pilot' ? [0,3] : [0,1,2,3];
  return steps.map(i=>({
    name:i===5?'E3plus':'E'+i, config:'multi-agent',
    env:{
      ...(improvement ? {CODEX_EFFORT:'max'} : {}),
      CODEX_MODEL:'gpt-6-luna', CODEX_REVIEW_MODEL:'gpt-6-luna', CODEX_PLAN_MODEL:'gpt-6-luna', CODEX_JUDGE_MODEL:'gpt-6-luna',
      ARW_JAVA_CAUSAL_TRACE:'off', ARW_JAVA_WRITE_FAILURE:'off',
      ARW_JAVA_ANALYSIS_LEVEL:'legacy', ARW_JAVA_SEMANTIC_CONTEXT:'off',
      ARW_JAVA_ASYNC_ORDERING:i===5?'on':'off', ARW_JAVA_REBUTTAL_FOLLOWUP:i===5?'on':'off',
      ARW_JAVA_CAPABILITIES:i>=1?'on':'off', ARW_JAVA_SEMANTIC_GRAPH:i>=2?'on':'off', ARW_JAVA_BUSINESS_CHECKS:i>=3?'on':'off',
    },
  }));
}
// Scope the existing paired comparison by family. Keep partial and mismatched
// repeats in the exclusion list and never infer a rollout decision.
function summarize(ev, rows, aId, bId, repeat) {
  const a = ev.scoredNow(aId), b = ev.scoredNow(bId);
  const pairs = ev.compare(aId,bId);
  const key = s => s.id + '/' + (s.repeat || 1);
  const eligible = new Set(pairs.rows.filter(s=>!s.excluded).map(key));
  const exclusions = pairs.rows.filter(s=>s.excluded).map(s=>({case:key(s),reason:s.excluded}));
  const summary = { baseline:aId, candidate:bId, exclusions, groups:{} };
  for (const family of ['overall', ...families]) {
    const selected = rows.filter(c=>family==='overall' || c.java_eval.family===family);
    const ids = new Set(selected.map(c=>c.id));
    const filter = card => ({...card, cases:card.cases.filter(s=>ids.has(s.id) && eligible.has(key(s)))});
    const left = filter(a), right = filter(b);
    const metrics = card => {
      const t = ev.aggregate(card.cases);
      return {
        completed:t.completed, quality:t.quality, recall:t.recall, precision:t.precision, unlabelled:t.unlabelled,
        clean_alarm_rate:t.clean_false_alarm_rate, evidence:t.evidence.final,
        tokens_per_completed:t.completed ? t.input_tokens/t.completed : null,
        p95_ms:t.wall_ms.p95,
      };
    };
    summary.groups[family] = {
      planned:ids.size*repeat, baseline:metrics(left), candidate:metrics(right),
      paired:ev.pairedStats(left,right),
      newly_found:pairs.rows.filter(r=>ids.has(r.id) && r.newly_found?.length).map(r=>({case:key(r),labels:r.newly_found})),
      newly_missed:pairs.rows.filter(r=>ids.has(r.id) && r.newly_missed.length).map(r=>({case:key(r),labels:r.newly_missed})),
    };
  }
  return summary;
}

async function main() {
  const { loadEnv, parseArgs } = require('../src/lib/util');
  loadEnv();
  const args = parseArgs(process.argv.slice(2), ['run','resume','clean','report']);
  const phase = args._[0] || 'pilot';
  const ev = require('../src/lib/eval'), git = require('../src/lib/git');
  if (phase === 'fast-causal' || phase === 'fast-write' || phase === 'fast-hypothesis') return require('./java-fast-causal').main(args,ev,cells(phase));
  if (args.clean) throw new Error('--clean requires fast-causal or fast-write');
  const all = ev.loadCases();
  console.log('Local cases passing validation: '+all.filter(c=>!c.errors.length).length+'/'+all.length);
  const experiment=['pilot-hypothesis','pilot-feedback','pilot-combined','holdout-hypothesis'].includes(phase);
  const rows = prepare(all,experiment ? phase.startsWith('holdout')?'holdout':'pilot' : phase);
  if (experiment) return require('./hypothesis-matrix').main(args,ev,cells(phase),rows);
  const only = rows.map(c=>c.id);
  if (phase === 'pilot-improvement') {
    if (new Set(only).size !== 8 || all.length !== 8) throw new Error('use an isolated directory with exactly eight verified cases');
    for (const c of rows) {
      if (![c.base,c.head].every(s=>/^[a-f0-9]{40}$/.test(s)) || git.mergeBase(c.repo,c.base,c.head)!==c.base)
        throw new Error('pin effective base and head: '+c.id);
    }
    console.log('Corpus SHA256: '+ev.corpusDigest(all));
  }
  for (const c of rows) console.log(c.java_eval.family,c.id,git.mergeBase(c.repo,c.base,c.head),c.head);
  const repeat = phase==='holdout'?3:1;
  if (args.baseline || args.candidate) {
    if (!args.baseline || !args.candidate) throw new Error('expected --baseline and --candidate');
    console.log(JSON.stringify(summarize(ev,rows,args.baseline,args.candidate,repeat),null,2));
    return;
  }
  if (args.resume && (phase !== 'pilot-improvement' || args.run)) throw new Error('use pilot-improvement --resume alone');
  if (!args.resume && args.run !== true) return;
  const budget = {};
  for (const k of ['calls','hours','usd']) {
    const value = args['budget'+k[0].toUpperCase()+k.slice(1)];
    if (value == null) continue;
    if (!(Number(value)>0) || !Number.isFinite(Number(value))) throw new Error('invalid budget '+k);
    budget[k] = Number(value);
  }
  if (phase==='pilot-improvement') {
    if (process.env.ARW_EXECUTOR_MODULE || (process.env.ARW_EXECUTOR && process.env.ARW_EXECUTOR !== 'codex')) throw new Error('pilot requires Codex');
    const previous=ev.listRuns().filter(c=>c.label?.startsWith('java-pilot-improvement-'));
    if (args.resume) {
      if (!previous.length || Object.keys(budget).length) throw new Error('resume requires an existing pilot and no new budget');
      for (const cell of cells(phase)) {
        const matching=previous.filter(c=>c.label==='java-'+phase+'-'+cell.name);
        if (matching.length>1) throw new Error('ambiguous cell '+cell.name);
        let card;
        if (matching.length) {
          const original=matching[0];
          if (!original.finished_at) throw new Error('cell may still be active: '+original.id);
          if (original.corpus_sha256!==ev.corpusDigest(all) || original.tool_sha256!==require('../src/lib/freeze').toolDigest()) throw new Error('pilot drift');
          Object.assign(process.env,cell.env);
          ({card}=await ev.resumeEval(original.id,{log:console.log}));
        } else {
          if (cell.name!=='E3plus') throw new Error('missing baseline');
          const next=await ev.runMatrix({cells:[cell],only,repeat,label:'java-'+phase,log:console.log});
          card=next.cells[0].card;
        }
        if (card.stopped || card.cases.length!==8 || card.cases.some(s=>!s.complete)) throw new Error('incomplete cell: '+card.id);
      }
      return;
    }
    if (previous.length) {
      throw new Error('existing improvement run: resume incomplete cases instead of starting another pilot');
    }
  }
  const result = await ev.runMatrix({cells:cells(phase),only,repeat,label:'java-'+phase,budget,log:console.log});
  console.log(result.summary || result.cells.map(c=>c.card.id));
  if (result.stopped || result.cells.some(c=>c.card.cases.length!==repeat*only.length || c.card.cases.some(s=>!s.complete))) process.exitCode=2;
}
if (require.main === module) main().catch(err=>{console.error(err.message);process.exitCode=2;});
module.exports = {prepare,cells,summarize};
