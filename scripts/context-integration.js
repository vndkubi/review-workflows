'use strict';
// Run the same small PR in fresh processes. One shared repository gives all
// variants the exact same base/head. No checkout or configuration from runs/.
const fs=require('node:fs');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {tmpDir,makeRepo}=require('../test/helpers');
const {sha256Value}=require('../src/lib/util');
const {performance}=require('node:perf_hooks');

async function run(mode,repo) {
  const dir=tmpDir('arw-trial-');
  Object.assign(process.env,{ARW_RUNS_DIR:dir,ARW_ENV_FILE:path.join(dir,'empty.env'),
    ARW_WT_DIR:path.join(dir,'wt'),ARW_REPOS_FILE:path.join(dir,'repos.json'),ARW_SMALL_PR:'off',
    ARW_PLAIN_REVIEW:'off',ARW_HOTSPOT_VOTE:'off',ARW_HOTSPOT_REHUNT:'off',ARW_GRAPH_MCP:'off',
    ARW_GRAPH_PLANNER:'off',ARW_CONTEXT_SPLIT:'auto',ARW_CONTEXT_GUARD:'enforce',
    ARW_CONTEXT_MAX_INPUT_TOKENS:'128000',ARW_CONTEXT_WINDOW_TOKENS:'0',
    ARW_COVERAGE_EVIDENCE:mode==='legacy'?'off':'shadow',
    ARW_CONTEXT_TELEMETRY:mode==='legacy'?'off':'observe',
    ARW_SPLIT_PLANNER:mode==='legacy'?'legacy':'delivery',
    ARW_BUDGET_FORECAST:mode==='legacy'?'off':'observe',
    ARW_SEMANTIC_INDEX:mode==='legacy'?'off':'lazy',
    ARW_TOKEN_ESTIMATOR:mode==='legacy'?'legacy':'calibrated',
    ARW_PROMPT_PREFIX:mode==='all'?'stable':'legacy',ARW_SEMANTIC_SELECTION:mode==='all'?'shadow':'legacy',
    ARW_SPLIT_REUSE:mode==='all'?'shadow':'off',ARW_SEAM_BATCHING:mode==='all'?'experimental':'off'});
  const fake=require('../test/fixtures/fake-review-executor');
  const {reviewPr}=require('../src/lib/pr-review');
  const start=performance.now(),before=process.cpuUsage();
  let calls=0,bytes=0;
  const executor=async args=>{calls++;bytes+=Buffer.byteLength(args.prompt);return fake(args);};
  const {validation:v}=await reviewPr({repo:'fixture/context',pr:1,executor,prIntent:false,
    prepared:{info:{title:'Small trial',body:'',headRefName:'test',baseRefName:'main',url:null},
      base:repo.base,head:repo.head,checkout:repo.dir},skipRebuttals:true,skipSynthesis:true});
  const cpu=process.cpuUsage(before);
  console.log(JSON.stringify({mode,ms:Math.round(performance.now()-start),cpu_ms:(cpu.user+cpu.system)/1000,
    rss_kib:process.resourceUsage().maxRSS,calls,bytes,complete:v.complete,
    signature:sha256Value([v.status,v.gaps,v.jobs.map(j=>[j.unit_id,j.role,j.status]),v.findings.map(f=>f.id)])}));
}

function compare(mode) {
  const repo=makeRepo(),rows=[];
  for(let n=0;n<3;n++) for(const variant of n%2?[mode,'legacy']:['legacy',mode]) {
    const text=execFileSync(process.execPath,[__filename,'worker',variant,JSON.stringify(repo)],{encoding:'utf8',stdio:['ignore','pipe','inherit']});
    rows.push(JSON.parse(text.trim().split('\n').at(-1)));
  }
  const median=(variant,k)=>rows.filter(r=>r.mode===variant).map(r=>r[k]).sort((a,b)=>a-b)[1];
  const result={node:process.version,base:repo.base,head:repo.head,rows,
    quality:rows.every(r=>r.complete && r.signature===rows[0].signature)?'PASS':'QUALITY_BLOCKED',
    wall_ratio:median(mode,'ms')/median('legacy','ms'),rss_ratio:median(mode,'rss_kib')/median('legacy','rss_kib')};
  console.log(JSON.stringify(result));
  if(result.quality!=='PASS')process.exitCode=1;
}
if(process.argv[2]==='worker') run(process.argv[3],JSON.parse(process.argv[4])).catch(e=>{console.error(e);process.exitCode=1;});
else compare(process.argv[2]==='all'?'all':'B');
