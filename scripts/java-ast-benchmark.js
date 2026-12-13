'use strict';
// Offline, changed-source snapshots. Never executes a reviewed project.
const fs=require('node:fs');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const git=require('../src/lib/git');
const {parsePatch}=require('../src/lib/patch');
const {snapshot,compare,select}=require('../src/lib/java-diff');
const {javaCallGraph,javaInfo}=require('../src/lib/java-ast');
const {levels}=require('../src/lib/java-analysis');
const {toolDigest}=require('../src/lib/freeze');
const {sha256}=require('../src/lib/util');
const args=process.argv.slice(2);
const opt=(name,fallback)=>args.includes('--'+name)?args[args.indexOf('--'+name)+1]:fallback;
const root=path.resolve(process.env.ARW_EVAL_DIR||'evals/java-study');
const size=x=>Buffer.byteLength(JSON.stringify(x));
function measure(c,level) {
  if(![c.base,c.head].every(x=>/^[a-f0-9]{40,64}$/.test(x))||git.mergeBase(c.repo,c.base,c.head)!==c.base)
    throw Error('Expected pinned Java base and head');
  const changes=git.changedFiles(c.repo,c.base,c.head);
  const files=changes.filter(x=>x.status!=='D'&&x.path.endsWith('.java')).map(x=>x.path);
  const env={...process.env,ARW_JAVA_CAPABILITIES:'on',ARW_JAVA_ANALYSIS_LEVEL:level,
    ARW_JAVA_SEMANTIC_GRAPH:'on',ARW_JAVA_BUSINESS_CHECKS:'on',ARW_JAVA_SEMANTIC_CONTEXT:'off',ARW_INDEX_CACHE:'off'};
  const warm=[];
  function run(rev,paths) {
    if(!paths.length) return {analysis:{facts:[],summaries:[],gaps:[],edges:[]},parseErrors:[],ms:0};
    const g=snapshot(c.repo,rev,paths,dir=>{
      if(!args.includes('--warm')) return javaCallGraph(dir,paths,{env,classpath:''});
      // Separate throwaway index for each cold/warm pair. Only the pinned
      // .java files are present. The source checkout remains read-only.
      const local={...env,ARW_INDEX_CACHE:'on',ARW_RUNS_DIR:path.join(dir,'.git','measure')};
      const invoke=(...a)=>git.git(dir,['-c','core.hooksPath='+path.join(dir,'.git','no-hooks'),
        '-c','core.autocrlf=false','-c','commit.gpgsign=false','-c','user.name=Benchmark',
        '-c','user.email=offline@example.invalid',...a]);
      invoke('init','-q','--template=');
      for(let i=0;i<paths.length;i+=32) invoke('--literal-pathspecs','add','--',...paths.slice(i,i+32));
      invoke('commit','-qm','Pinned Java input');
      const cold=javaCallGraph(dir,paths,{env:local,classpath:''});
      const hit=javaCallGraph(dir,paths,{env:local,classpath:''});
      if(!hit.cached||JSON.stringify(hit.analysis)!==JSON.stringify(cold.analysis)) throw Error('Cache miss or divergent semantic graph');
      warm.push(hit.ms);
      return cold;
    });
    if(g.error) throw Error(g.error);
    return g;
  }
  const graph=run(c.head,files);
  const a=graph.analysis||{facts:[],edges:[],summaries:[],gaps:[]};
  const count=(kind)=>a.facts.filter(f=>f.kind===kind).length;
  const calls=a.facts.filter(f=>f.kind==='CALL');
  const parsed=parsePatch(git.diffPatch(c.repo,c.base,c.head));
  const selected=select(a,parsed,files);
  let delta=[],ms=graph.ms,gaps=[...a.gaps];
  if(level==='diff') {
    const old=changes.filter(x=>x.status!=='A').map(x=>x.old_path||x.path).filter(x=>x.endsWith('.java'));
    const before=run(c.base,old);
    ms+=before.ms;
    if(before.parseErrors.length||graph.parseErrors.length||before.jdkVersion&&graph.jdkVersion&&before.jdkVersion!==graph.jdkVersion)
      throw Error('Incomplete revision comparison');
    const result=compare(before.analysis,a,new Set(changes.map(x=>x.path)),new Map(changes.map(x=>[x.old_path,x.path])));
    delta=result.changes;
    gaps.push(...before.analysis.gaps,...result.gaps);
  }
  const matched=(c.expected||[]).filter(e=>e.path&&e.lines).map(e=>({id:e.id,overlap:selected.some(f=>f.file===e.path&&
    [f.line,...f.origins.map(o=>o[1])].some(l=>l>=e.lines[0]&&l<=e.lines[1]))}));
  return {analyzed_files:files.length,parsed_files:files.length-graph.parseErrors.length,
    jdk:graph.jdkVersion,analysis_ms:ms,cache_hit:!!graph.cached,peak_memory:null,
    warm_ms:warm.length?warm.reduce((a,b)=>a+b,0):null,node_process_peak_kib:process.resourceUsage().maxRSS,
    resolved_calls:calls.filter(f=>f.resolution==='RESOLVED').length,
    unresolved_calls:calls.filter(f=>f.resolution==='UNRESOLVED').length,
    ambiguous_calls:calls.filter(f=>f.resolution==='AMBIGUOUS').length,
    alias_edges:count('ALIAS'),mutation_facts:count('MUTATION'),effect_summaries:a.summaries.filter(s=>s.sources.length).length,
    flow_edges:a.edges.length,control_flow_nodes:a.summaries.reduce((n,s)=>n+new Set(s.cfg.map(e=>e.from)).size,0),
    semantic_changes:delta.length,serialized_bytes:size(a),semantic_context_bytes:selected.length||delta.length?size([...selected,...delta]):0,
    gaps:gaps.length,selected:selected.length,overlap_only:matched,errors:graph.parseErrors.length};
}
function main() {
  if(args[0]==='fixtures') {
    const r=spawnSync(process.execPath,['scripts/test.js',...fs.readdirSync('test').filter(x=>/^java-analysis.*\.test\.js$/.test(x)).map(x=>'test/'+x)],{stdio:'inherit'});
    process.exitCode=r.status??1;
    return;
  }
  if(!['corpus','compare'].includes(args[0])) throw Error('Use fixtures, corpus or compare');
  const split=opt('split','development');
  const variants=args[0]==='compare'?[opt('baseline','legacy'),opt('candidate','diff')]:opt('levels','legacy,aliases').split(',');
  if(!variants.every(v=>levels.includes(v))) throw Error('Unknown analysis level');
  const dir=path.join(root,'corpus','cases');
  const cases=fs.readdirSync(dir).filter(f=>f.endsWith('.json')).sort().map(f=>JSON.parse(fs.readFileSync(path.join(dir,f),'utf8')))
    .filter(c=>c.java_eval?.verified===true&&c.java_eval.split===split);
  if(!cases.length) throw Error('No verified cases for '+split);
  const repeat=Number(opt('repeat','1'));
  if(!Number.isSafeInteger(repeat)||repeat<1) throw Error('Expected a positive repeat count');
  const report={tool:toolDigest(),corpus:sha256(JSON.stringify(cases)),node:process.version,jdk:javaInfo().version,
    repeat,warm:args.includes('--warm'),config:sha256(JSON.stringify([variants,split,repeat,args.includes('--warm'),javaInfo()])),
    split,variants,scope:'changed Java files only, cold, no classpath; overlap does not measure recall',rows:[]};
  const out=path.join(root,'ast-benchmarks');
  fs.mkdirSync(out,{recursive:true});
  const prefix=path.join(out,Date.now()+'-'+process.pid);
  for(let trial=1;trial<=repeat;trial++) for(const c of cases) for(const level of trial%2?variants:[...variants].reverse()) {
    const row={id:c.id,base:c.base,head:c.head,level,trial};
    try { Object.assign(row,measure(c,level)); }
    catch(e) { row.error=e.message; process.exitCode=1; }
    report.rows.push(row);
    console.log(c.id,level,row.error||[row.analysis_ms,row.mutation_facts,row.semantic_changes,row.gaps].join(' '));
  }
  if(report.tool!==toolDigest()) {report.drift=true;process.exitCode=1;}
  report.timing=Object.fromEntries(variants.map(level=>{
    const rows=report.rows.filter(r=>r.level===level&&!r.error&&!r.errors);
    const timing=key=>{
      const values=rows.map(r=>r[key]).filter(Number.isFinite).sort((a,b)=>a-b);
      return {n:values.length,p50:values[Math.ceil(values.length/2)-1]??null,p95:values.length>=20?values[Math.ceil(values.length*.95)-1]:null};
    };
    return [level,{cold:timing('analysis_ms'),warm:timing('warm_ms')}];
  }));
  fs.writeFileSync(prefix+'.json',JSON.stringify(report,null,2),{flag:'wx'});
  fs.writeFileSync(prefix+'.md',['# Java AST benchmark',report.scope,'','| Case | Level | ms | Mutations | Changes | Gaps | Status |','|---|---|---:|---:|---:|---:|---|',
    ...report.rows.map(r=>'| '+[r.id,r.level,r.analysis_ms,r.mutation_facts,r.semantic_changes,r.gaps,r.error|| (r.gaps||r.errors?'partial':'completed')].join(' | ')+' |')].join('\n'),{flag:'wx'});
  console.log(prefix+'.json');
}
if(require.main===module) main();
module.exports={measure};
