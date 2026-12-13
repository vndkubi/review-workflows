'use strict';
// Offline only. Analyze pinned source once per case, then alternate the order
// of the behavior-only passes. No executors or writes to historical runs.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFileSync}=require('node:child_process');
const args=process.argv.slice(2),mode=args[0];
const opt=(k,d)=>args.includes('--'+k)?args[args.indexOf('--'+k)+1]:d;
if(mode==='observable-fixtures'){
 execFileSync(process.execPath,[require.resolve('./observable-fixtures')],{stdio:'inherit'});
 return;
}
if(['observable-corpus','observable-compare','observable-report'].includes(mode)){
 require('./observable-report').main(mode,opt);
 return;
}
if(mode==='corpus'&&opt('output')){
 const child=require('node:child_process').spawnSync(process.execPath,[require.resolve('./semantic-corpus'),...args],{stdio:'inherit'});
 if(child.error)throw child.error;
 process.exit(child.status??1);
}
if(mode==='compare-results'){
 const load=name=>JSON.parse(fs.readFileSync(opt(name),'utf8'));
 const result=require('./compare-semantic').compareResults(load('baseline'),load('candidate'));
 const text=JSON.stringify(result,null,2)+'\n';
 if(opt('output'))fs.writeFileSync(opt('output'),text,{flag:'wx'});
 else process.stdout.write(text);
 if(result.rows.some(r=>r.blocked))process.exitCode=1;
 return;
}
if(mode==='fixtures'){
 execFileSync(process.execPath,['scripts/test.js','test/behavior-matrix.test.js','test/flow-v4.test.js'],{stdio:'inherit'});
 process.exit(0);
}
if(!['corpus','compare','smoke'].includes(mode))throw Error('Expected fixtures | smoke | corpus | compare | compare-results');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'arw-behavior-'));
process.env.ARW_RUNS_DIR=tmp;
const git=require('../src/lib/git'),{parsePatch}=require('../src/lib/patch');
const {buildEvidencePack}=require('../src/lib/evidence-pack');
const {analyze}=require('../src/lib/behavior');
const split=opt('split','development'),rows=[];
const levels=mode==='compare'?[opt('baseline','off'),opt('candidate','shadow')]:['shadow'];
const repeat=Number(opt('repeat','1'));
if(!Number.isSafeInteger(repeat)||repeat<1)throw Error('Invalid repeat');
function measure(c){
 const {repo,head,base}=c;
 if(![head,base].every(x=>/^[a-f0-9]{40}$/.test(x))||git.mergeBase(repo,base,head)!==base)throw Error('Invalid pinned inputs');
 // Corpus mirrors may contain only objects, or have another revision checked out.
 // Give the source indexer its own tracked tree at exactly the requested commit.
 const cwd=fs.mkdtempSync(path.join(tmp,'tree-'));
 try{
 const run=(args)=>execFileSync('git',['-c','core.longpaths=true','-c','core.hooksPath='+path.join(tmp,'no-hooks'),...args],
   {encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,GIT_LFS_SKIP_SMUDGE:'1',GIT_NO_LAZY_FETCH:'1'}});
 run(['clone','--shared','--local','--no-checkout','--',path.resolve(repo),cwd]);
 run(['-C',cwd,'checkout','--detach',head]);
 if(git.revParse(cwd,'HEAD')!==head)throw Error('Wrong benchmark revision');
 const changed=git.changedFiles(cwd,base,head),parsed=parsePatch(git.diffPatch(cwd,base,head));
 const files=changed.map(f=>f.path);
 for(let i=0;i<repeat;i++){
   let analysis;
   const start=performance.now();
   const pack=buildEvidencePack({cwd,head,base,changed,parsed,onAnalysis:a=>{analysis=a;}});
   const packMs=performance.now()-start;
   for(const level of (i%2?levels.slice().reverse():levels)){
     const t=performance.now();
     const b=analyze({analysis,semantic:pack.java_evidence?.semantic,cwd,repo:c.id,base,head,changed:files},{...process.env,ARW_BEHAVIORAL_IMPACT:level});
     const elapsed=performance.now()-t;
     rows.push({id:c.id,base,head,iteration:i,level,pack_ms:Math.round(packMs),analysis_ms:Math.round(elapsed),
       overhead_pct:Math.round(1000*elapsed/packMs)/10,nodes:pack.flows?.graph_v4?.nodes.length,edges:pack.flows?.graph_v4?.edges.length,
       engine:pack.impact?.engine,ast_error:pack.impact?.ast_error||pack.impact?.error,summaries:b?.summaries.length,changes:b?.changes.length,callers:b?.impacts.length,exclusions:b?.impacts.filter(x=>x.feasibility==='EXCLUDED').length,
       gaps:[...new Set((b?.gaps||[]).map(x=>x.reason))],bytes:b?Buffer.byteLength(JSON.stringify(b)):0,peak_node_rss_kb:process.resourceUsage().maxRSS});
   }
 }
 }finally{fs.rmSync(cwd,{recursive:true,force:true,maxRetries:3});}
}
try{
 if(mode==='smoke'){
   const {dir,base,head}=require('../test/fixtures/flow-v4')();
   measure({id:'flow-v4',repo:dir,base,head});
 }else{
   const dir=path.resolve(process.env.ARW_EVAL_DIR||'evals/java-study','corpus','cases');
   for(const name of fs.readdirSync(dir).filter(n=>n.endsWith('.json')).sort()){
     const c=JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));
     if(opt('case')&&c.id!==opt('case'))continue;
     if(!c.java_eval?.verified||c.java_eval.split!==split)continue;
     try{measure(c);}catch(err){rows.push({id:c.id,blocked:true,reason:err.message.split('\n')[0]});}
   }
 }
 console.log(JSON.stringify({mode,split,tool:require('../src/lib/freeze').toolDigest(),scope:'shared evidence pack plus local analysis only, no related repositories or model calls',rows},null,2));
 if(!rows.length||rows.some(x=>x.blocked||x.gaps?.includes('SEMANTIC_UNAVAILABLE')))process.exitCode=1;
}finally{fs.rmSync(tmp,{recursive:true,force:true});}
