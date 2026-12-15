'use strict';
// Run the same small PR in fresh processes. One shared repository gives all
// variants the exact same base/head. No checkout or configuration from runs/.
const fs=require('node:fs');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {tmpDir,makeRepo}=require('../test/helpers');
const {sha256Value}=require('../src/lib/util');
const {performance}=require('node:perf_hooks');

async function run(mode,repo,split=false) {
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
  let calls=0,bytes=0,prefix=[];
  const executor=async args=>{
    calls++;
    bytes+=Buffer.byteLength(args.prompt);
    if(/^UNIT: {"id":"T1",/m.test(args.prompt)) {
      if(split) return {ok:false,error_class:'context_overflow',usage:{input_tokens:123}};
      const buf=Buffer.from(args.prompt);
      // Compare only full 256-byte blocks between repeated fixture runs.
      for(let k=0;k+256<=buf.length;k+=256) prefix.push(sha256Value(buf.subarray(k,k+256).toString('base64')));
    }
    return fake(args);
  };
  const {validation:v}=await reviewPr({repo:'fixture/context',pr:1,executor,prIntent:false,
    prepared:{info:{title:'Small trial',body:'',headRefName:'test',baseRefName:'main',url:null},
      base:repo.base,head:repo.head,checkout:repo.dir},skipRebuttals:true,skipSynthesis:true});
  const cpu=process.cpuUsage(before);
  if(split) {
    console.log(dir);
    if(!v.complete || !v.context_coverage?.length || v.context_coverage.some(r=>r.missing)) process.exitCode=1;
  }
  console.log(JSON.stringify({mode,ms:Math.round(performance.now()-start),cpu_ms:(cpu.user+cpu.system)/1000,
    prefix,rss_kib:process.resourceUsage().maxRSS,calls,bytes,complete:v.complete,
    signature:sha256Value([v.status,v.gaps,v.jobs.map(j=>[j.unit_id,j.role,j.status]),v.findings.map(f=>f.id)])}));
}

function compare(mode) {
  const repo=makeRepo(),rows=[];
  for(let n=0;n<3;n++) for(const variant of n%2?[mode,'legacy']:['legacy',mode]) {
    const text=execFileSync(process.execPath,[__filename,'worker',variant,JSON.stringify(repo)],{encoding:'utf8',stdio:['ignore','pipe','inherit']});
    rows.push(JSON.parse(text.trim().split('\n').at(-1)));
  }
  const median=(variant,k)=>rows.filter(r=>r.mode===variant).map(r=>r[k]).sort((a,b)=>a-b)[1];
  const shared=variant=>{
    const group=rows.filter(r=>r.mode===variant);
    let i=0;
    while(group[0].prefix[i] && group.every(r=>r.prefix[i]===group[0].prefix[i])) i++;
    return i*256;
  };
  const prefix_bytes=[shared('legacy'),shared(mode)];
  for(const r of rows) delete r.prefix;
  const result={prefix_bytes,node:process.version,base:repo.base,head:repo.head,rows,
    quality:rows.every(r=>r.complete && r.signature===rows[0].signature)?'PASS':'QUALITY_BLOCKED',
    wall_ratio:median(mode,'ms')/median('legacy','ms'),rss_ratio:median(mode,'rss_kib')/median('legacy','rss_kib')};
  console.log(JSON.stringify(result));
  if(result.quality!=='PASS')process.exitCode=1;
}
if(process.argv[2]==='split') run('all',makeRepo(),true);
else if(process.argv[2]==='worker') run(process.argv[3],JSON.parse(process.argv[4])).catch(e=>{console.error(e);process.exitCode=1;});
else compare(process.argv[2]==='all'?'all':'B');
