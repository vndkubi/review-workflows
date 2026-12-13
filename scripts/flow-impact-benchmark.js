'use strict';
// Offline replay only. Reuse historical impact evidence and re-index the
// files named there at the original head. Never run a reviewed build.
const fs=require('node:fs'),path=require('node:path');
const git=require('../src/lib/git');
const {indexAll}=require('../src/lib/impact');
const {buildFlowSpines}=require('../src/lib/flow-spine');
const {validate}=require('../src/lib/graph/program');
const {parsePatch}=require('../src/lib/patch');
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const flows=g=>[...g.flows,...g.witness_flows];
function audit(graph,impact) {
  const old=flows(graph);
  const calls=new Set(impact.edges.filter(e=>!e.repo).map(e=>JSON.stringify([e.from.path,e.from.symbol,e.to.path,e.to.symbol])));
  let adjacent=0,notInImpact=0;
  for(const f of old) for(const [i,n] of f.chain.entries()) if(i>0) {
    const prev=f.chain[i-1];
    adjacent++;
    if(!calls.has(JSON.stringify([prev.path,prev.symbol,n.path,n.symbol]))) notInImpact++;
  }
  return {flows:old.length,adjacent,notInImpact};
}
function replay(root,id,mode,corpus) {
  const prs=path.join(root,'cases',id,'runs','prs');
  const dirs=fs.readdirSync(prs);
  if(dirs.length!==1) throw Error('Expected a single review');
  const dir=path.join(prs,dirs[0]);
  const old=read(path.join(dir,'flow-graph.json')), {impact}=read(path.join(dir,'static.json'));
  const baseline=audit(old,impact);
  if(mode==='audit') return {id,baseline};
  const {repo:cwd,base,head}=read(path.join(corpus,id+'.json'));
  const identity=read(path.join(dir,'run.json')).identity;
  if(identity.head_sha!==head||identity.base_sha!==base||![head,base].every(x=>/^[0-9a-f]{40}$/.test(x)&&git.revParse(cwd,x)===x)) throw Error('Revision mismatch');
  const files=[...new Set([...impact.changed.map(c=>c.path),...impact.edges.filter(e=>!e.repo).flatMap(e=>[e.from.path,e.to.path]),
    ...flows(old).flatMap(f=>f.files||[])])].filter(f=>/\.(java|py|tsx?|jsx?|mjs|cjs|go|kts?|swift|rs)$/i.test(f));
  const start=performance.now();
  const {indexes,index}=indexAll(cwd,{...process.env,ARW_INDEX_CACHE:'off'},{files,rev:head});
  const parsed=parsePatch(git.diffPatch(cwd,base,head));
  const current=buildFlowSpines({cwd,base,head,impact,indexes,parsed});
  const paths=flows(current).flatMap(f=>f.paths);
  const errors=validate(current.graph_v4,paths);
  return {id,baseline,files:index.indexed,skipped:index.skipped.count,flows:flows(current).length,paths:paths.length,
    errors,gaps:[...new Set(current.coverage.gaps.map(g=>g.reason))],ms:Math.round(performance.now()-start)};
}
function main([mode,root,corpus='evals/java-study/corpus/cases']) {
  if(['fixtures','correctness'].includes(mode)){
    require('node:child_process').execFileSync(process.execPath,['scripts/test.js','test/graph-contract.test.js','test/flow-v4.test.js','test/explorer.test.js'],{stdio:'inherit'});
    return;
  }
  if(!['audit','replay','compare'].includes(mode)||!root) throw Error('Expected audit|replay|compare RUN_DIR [CASE_DIR]');
  const rows=fs.readdirSync(path.join(root,'cases'),{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>{
    try {return replay(root,d.name,mode,corpus);} catch(e) {return {id:d.name,error:e.message};}
  });
  const sum=fn=>rows.reduce((s,r)=>s+(fn(r)||0),0);
  const summary={cases:rows.length,blocked:sum(r=>Number(!!r.error)),oldFlows:sum(r=>r.baseline?.flows),oldAdjacent:sum(r=>r.baseline?.adjacent),
    oldAbsentFromImpact:sum(r=>r.baseline?.notInImpact)};
  if(mode!=='audit') Object.assign(summary,{flows:sum(r=>r.flows),paths:sum(r=>r.paths),invalid:sum(r=>r.errors?.length),
    partial:sum(r=>Number(!!r.gaps?.length)),ms:sum(r=>r.ms)});
  console.log(JSON.stringify({mode,scope:'archived impact and listed files only',summary,rows},null,2));
  if(!rows.length||summary.blocked||summary.invalid) process.exitCode=1;
}
if(require.main===module) main(process.argv.slice(2));
module.exports={audit,replay};
