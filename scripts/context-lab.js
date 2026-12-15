'use strict';
// Offline comparisons. No executor, credentials, network, or writes to runs/.
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const {execFileSync}=require('node:child_process');
const {settings,measure}=require('../src/lib/context-budget');
const split=require('../src/lib/context-split');
const coverage=require('../src/lib/coverage-ledger');
const {sha256Value}=require('../src/lib/util');
const config=settings({ARW_CONTEXT_SPLIT:'auto',ARW_CONTEXT_GUARD:'enforce'});
const root={id:'T1',roles:['technical'],required:true,kind:'technical',depends_on:[],covers:['file:a','file:b']};
const data={anchors:[],edges:[['a','b']]};
const review={...split.expand({units:[root]},data,config,['T1']),context_data:data};
function runCoverage(mode) {
  return ['clean','child','seam','missing'].map(scenario=>{
    const packets=review.units.flatMap((u,i)=>{
      if (scenario==='missing' && u.kind==='seam') return [];
      const gap=(scenario==='child' && i===0)||(scenario==='seam' && u.kind==='seam');
      const rows=u.covers.map(id=>({id,disposition:gap?'unverified':'reviewed',note:'fixture',evidence:gap?[]:[{kind:'code',path:id.slice(5)}]}));
      return [{unit_id:u.id,role:'technical',packet:{coverage:rows}}];
    });
    const row=coverage.ledger(review,packets,mode)[0];
    return {scenario,complete:row.missing===0,validated:row.validated,required:row.required};
  });
}
function pair(a,b,n=30) {
  const stats=[[],[]],cpu=[0,0];
  for(let i=-5;i<n;i++) for(const k of i%2?[1,0]:[0,1]) {
    const before=process.cpuUsage(),start=performance.now();
    (k?b:a)();
    const elapsed=performance.now()-start,used=process.cpuUsage(before);
    if(i>=0){stats[k].push(elapsed);cpu[k]+=used.system+used.user;}
  }
  return stats.map((v,k)=>{
    v.sort((a,b)=>a-b);
    const q=f=>+v[Math.ceil(v.length*f)-1].toFixed(4);
    return {samples:n,p50_ms:q(.5),p95_ms:q(.95),...(n>=100?{p99_ms:q(.99)}:{}),cpu_ms:cpu[k]/1000};
  });
}
function main() {
  const phase=process.argv[2]||'baseline';
  if(!['baseline','A','B','C','integrated'].includes(phase)) throw Error('Unknown phase');
  const dir=path.resolve(process.env.ARW_LAB_DIR||path.join(os.tmpdir(),'arw-context-lab'));
  fs.mkdirSync(dir,{recursive:true});
  const commit=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  const input='abc'.repeat(128000);
  const output={phase,commit,node:process.version,at:new Date().toISOString(),config,
    fixture:sha256Value({root,data}),baseline:runCoverage('off'),candidate:runCoverage('enforce'),
    accounting:pair(()=>measure(input,{config}),()=>measure(input,{config}),100),
    model_quality:'NOT_RUN',peak_rss_kib:process.resourceUsage().maxRSS};
  const expected=[true,false,false,false];
  const actual=output.candidate.map(x=>x.complete);
  output.coverage_gate=actual.every((x,i)=>x===expected[i])?'PASS':'QUALITY_BLOCKED';
  if (phase!=='baseline' && output.coverage_gate!=='PASS') process.exitCode=1;
  const lines=['# ARW offline / '+phase,'','Commit '+commit,'','|Scenario|Before complete|After complete|','|---|---|---|',
    ...output.baseline.map((v,i)=>'|'+v.scenario+'|'+v.complete+'|'+output.candidate[i].complete+'|'),
    '', 'Coverage gate '+output.coverage_gate, '', 'Model quality NOT_RUN'];
  if (phase==='B'||phase==='integrated') {
    output.performance=require('./context-trials').runB();
    lines.push('','|Cap|Hybrid|Legacy jobs|Delivery jobs|Max estimated Java tokens|','|---|---|---|---|---|');
    for (const v of output.performance.plans)
      lines.push('|'+[v.cap,v.hybrid,v.before.jobs,v.after.jobs,v.after.max_java].join('|')+'|');
    lines.push('','|Facts|Queries|Scan p50 ms|Index p50 ms|Scan p95 ms|Index p95 ms|','|---|---|---|---|---|---|');
    for (const v of output.performance.lookup) for(const [count,[a,b]] of Object.entries({cold:v.cold,...v.warm}))
      lines.push('|'+[v.n,count,a.p50_ms,b.p50_ms,a.p95_ms,b.p95_ms].join('|')+'|');
    output.peak_rss_kib=process.resourceUsage().maxRSS;
  }
  if(phase==='C'||phase==='integrated') {
    output.structural=require('./context-structural').runC();
    lines.push('','|Delivery|Java bytes|Estimated tokens|Over 1M|','|---|---|---|---|');
    for(const v of output.structural.million) lines.push('|'+[v.delivery,v.prompt_bytes,v.estimated_input_tokens,v.blocked].join('|')+'|');
    lines.push('','|Leaves|Seam jobs before|Batched jobs|Same obligations|','|---|---|---|---|');
    for(const v of output.structural.pairs) lines.push('|'+[v.n,v.before,v.after,v.obligations].join('|')+'|');
  }
  fs.writeFileSync(path.join(dir,phase+'.json'),JSON.stringify(output,null,2));
  fs.writeFileSync(path.join(dir,phase+'.md'),lines.join('\n')+'\n');
  console.log(JSON.stringify(output));
}
module.exports={pair,runCoverage};
if(require.main===module) main();
