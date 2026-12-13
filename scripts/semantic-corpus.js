'use strict';
// A separate process per case gives an independent peak RSS. No checkout,
// project build, git filters or model jobs. Compile both sides with one JDK.
const fs=require('node:fs'),path=require('node:path');
const {execFileSync}=require('node:child_process');
const {sha256,writeJsonAtomic}=require('../src/lib/util');
const git=require('../src/lib/git');
const {snapshot,compare}=require('../src/lib/java-diff');
const {javaCallGraph,resolveJava}=require('../src/lib/java-ast');
const {analyze}=require('../src/lib/behavior');
const {toolDigest}=require('../src/lib/freeze');
const args=process.argv.slice(2);
const option=(name,d)=>args.includes('--'+name)?args[args.indexOf('--'+name)+1]:d;
const read=p=>JSON.parse(fs.readFileSync(p,'utf8'));
const limit=128;
function measure(c){
  const {repo,head,base}=c;
  if(![base,head].every(s=>/^[a-f0-9]{40}$/.test(s))||git.mergeBase(repo,base,head)!==base)throw Error('Invalid revisions');
  const start=performance.now();
  const files=git.changedFiles(repo,base,head).filter(f=>f.path.endsWith('.java'));
  const changed=files.map(f=>f.path);
  const rename=new Map(files.filter(f=>f.old_path).map(f=>[f.old_path,f.path]));
  const scoped=new Set([...changed,...rename.keys()]);
  const trees=[base,head].map(sha=>git.treeEntries(repo,sha));
  // Support files are selected symmetrically. Prefer types named by changed source.
  const names=new Set(),allocated=new Set();
  const patch=require('../src/lib/patch').parsePatch(git.diffPatch(repo,base,head));
  for(const [i,sha] of [base,head].entries()){
    const paths=[...scoped].filter(f=>trees[i].has(f)&&!/[\r\n]/.test(f));
    for(const [file,text] of git.readBlobs(repo,sha,paths)){
      const lines=(text||'').split('\n');
      const chunks=patch.find(f=>(i?f.path:f.old_path)===file)?.hunks||[];
      const nearby=chunks.map(h=>{
        const start=i?h.new_start:h.old_start;
        return lines.slice(Math.max(0,start-32),start+h.lines.length).join('\n');
      }).join('\n');
      for(const m of nearby.matchAll(/\bnew\s+(\w+)\s*\([^;{}]*\)\s*\{/g))allocated.add(m[1]);
      for(const name of (text||'').match(/\b[A-Z]\w*/g)||[])names.add(name);
    }
  }
  const java=[...new Set(trees.flatMap(t=>[...t.keys()]))].filter(f=>!f.includes('/archetype-resources/')&&f.endsWith('.java')&&!/[\r\n]/.test(f));
  // Anonymous class fields frequently belong to an ancestor. Select the type
  // closure before unrelated support types, using source only as a search hint.
  for(let depth=0;depth<8&&scoped.size<limit;depth++){
    const frontier=java.filter(f=>!scoped.has(f)&&allocated.has(path.basename(f,'.java'))).sort().slice(0,limit-scoped.size);
    if(!frontier.length)break;
    for(const f of frontier)scoped.add(f);
    for(const [i,sha] of [base,head].entries()){
      for(const text of git.readBlobs(repo,sha,frontier.filter(f=>trees[i].has(f))).values())
        for(const m of (text||'').matchAll(/\bclass\s+\w+\s+extends\s+([\w.]+)/g))allocated.add(m[1].split('.').pop());
    }
  }
  const support=java.filter(f=>names.has(path.basename(f,'.java'))&&!scoped.has(f));
  support.sort((a,b)=>Number(a.includes('/test/'))-Number(b.includes('/test/'))||a.localeCompare(b,'en'));
  for(const f of support){if(scoped.size>=limit)break;scoped.add(f);}
  const selection_ms=Math.round(performance.now()-start);
  function index(sha,tree){
    const paths=[...scoped].filter(f=>tree.has(f)).sort();
    if(!paths.length)return {analysis:{facts:[],summaries:[],gaps:[]},ms:0};
    const ast=snapshot(repo,sha,paths,dir=>javaCallGraph(dir,paths));
    if(!ast.analysis||ast.parseErrors.length||ast.analysis.gaps.some(g=>/analysis failed|attribution incomplete/.test(g)))
      throw Error(ast.error||ast.analysis?.gaps.find(g=>/analysis failed|attribution incomplete/.test(g))||'Incomplete Java parse '+JSON.stringify(ast.parseErrors.slice(0,3)));
    return ast;
  }
  const before=index(base,trees[0]),after=index(head,trees[1]);
  const t=performance.now(),a=after.analysis;
  const semantic=compare(before.analysis,a,new Set(changed),rename);
  const diff_ms=performance.now()-t;
  const mapping=semantic.gaps;
  semantic.gaps=[...mapping,...before.analysis.gaps,...a.gaps];
  const s=performance.now();
  const b=analyze({cwd:repo,repo:c.id,head,base,analysis:a,previous:before.analysis,indexed:[...scoped],jdkHome:after.jdkHome,semantic,changed});
  const behavior_ms=performance.now()-s;
  const counts={};
  for(const f of a.facts)counts[f.kind]=(counts[f.kind]||0)+1;
  return {observations:(b.assessments||[]).map(({change_id,status,scope,reason,observable_id,attribution})=>({change_id,status,scope,reason,observable_id,attribution})),
    observable_coverage:b.coverage,observable_kinds:[...new Set((b.observables||[]).map(x=>x.kind))],selection_ms,index_ms:before.ms+after.ms,diff_ms,behavior_ms,total_ms:Math.round(performance.now()-start),
    peak_node_rss_kb:process.resourceUsage().maxRSS,files:scoped.size,scope_hash:sha256(JSON.stringify([...scoped].sort())),
    support_errors:[...(before.parseErrors||[]),...(after.parseErrors||[])].map(e=>e.file),methods:a.summaries.length,initializers:a.summaries.filter(x=>x.context_kind?.endsWith('INITIALIZER')).length,
    counts,mapping,semantic_gaps:semantic.gaps.length,changes:semantic.changes,
    callers:b.impacts.length,readers:b.readers?.length||0,behavior_changes:b.changes.length,
    gaps:[...new Set(b.gaps.map(g=>g.reason))],bytes:Buffer.byteLength(JSON.stringify(b))};
}
function corpus(){
  const output=option('output'),split=option('split','development');
  const dir=path.resolve(process.env.ARW_EVAL_DIR||'evals/java-study','corpus','cases');
  const tool=toolDigest(),jdk=resolveJava({env:process.env});
  const config={expansion:process.env.ARW_BEHAVIOR_EXPAND||'off',jdk:jdk.version,java:jdk.bin,level:'diff',limit,behavior:require('../src/lib/behavior').settings(),
    harness:sha256(fs.readFileSync(__filename)),node:process.version};
  const cases=fs.readdirSync(dir).filter(n=>n.endsWith('.json')).sort().map(n=>path.join(dir,n))
    .map(file=>({file,c:read(file)})).filter(({c})=>c.java_eval?.verified&&c.java_eval.split===split&&(!option('case')||option('case')===c.id));
  const key=sha256(JSON.stringify([tool,config,split,cases.map(({c})=>[c.id,c.repo,c.base,c.head])]));
  const result=fs.existsSync(output)?read(output):{key,split,tool,config,scope:'changed Java plus referenced types, pinned snapshots',rows:[]};
  if(result.key!==key||!cases.length)throw Error('No cases or incompatible checkpoint');
  for(const {file,c} of cases){
    if(result.rows.some(r=>r.id===c.id&&!r.blocked))continue;
    if(toolDigest()!==tool)throw Error('Tool changed');
    const row={id:c.id,base:c.base,head:c.head};
    try{
      Object.assign(row,JSON.parse(execFileSync(process.execPath,[__filename,'one',file],{encoding:'utf8',windowsHide:true,maxBuffer:64*1024*1024})));
    }catch(err){row.blocked=true;row.reason=err.message.slice(0,800);}
    if(toolDigest()!==tool)throw Error('Tool changed');
    result.rows=result.rows.filter(r=>r.id!==c.id).concat(row);
    writeJsonAtomic(output,result);
    console.log(c.id,row.blocked?'blocked':row.changes.length,row.total_ms);
  }
  if(result.rows.some(r=>r.blocked))process.exitCode=1;
}
if(require.main===module){
  Object.assign(process.env,{ARW_INDEX_CACHE:'off',GIT_NO_LAZY_FETCH:'1',ARW_JAVA_CLASSPATH:'',ARW_BEHAVIORAL_IMPACT:'shadow',ARW_JAVA_ANALYSIS_LEVEL:'diff'});
  if(args[0]==='one')console.log(JSON.stringify(measure(read(args[1]))));
  else corpus();
}
