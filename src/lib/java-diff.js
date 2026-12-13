'use strict';
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const git=require('./git');
const {sha256}=require('./util');

// Materialize only pinned blobs. Never checkout a worktree, run a build, or
// inherit Git filters from the reviewed repository.
function snapshot(cwd,rev,files,fn) {
  if(!/^[a-f0-9]{40,64}$/.test(rev)||git.revParse(cwd,rev)!==rev) throw Error('Missing pinned Java revision');
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'arw-ir-'));
  try {
    for(const f of files) if(!f.endsWith('.java') || /[\\:\r\n\0]/.test(f) ||
      f.split('/').some(x=>!x||x==='.'||x==='..'||/[. ]$/.test(x)||/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(x)))
      throw Error('Invalid Java snapshot path');
    const blobs=git.readBlobs(cwd,rev,files);
    for(const f of files) {
      const text=blobs.get(f);
      if(text==null||text.includes('\uFFFD')) throw Error('Missing or invalid Java source: '+f);
      const target=path.join(tmp,f);
      fs.mkdirSync(path.dirname(target),{recursive:true});
      fs.writeFileSync(target,text,{flag:'wx'});
    }
    return fn(tmp);
  } finally {fs.rmSync(tmp,{recursive:true,force:true});}
}

const categories={
  GUARD:'GUARD', RETURN_FLOW:'CONTRACT', THROW:'EXCEPTION',
  ASYNC_BOUNDARY:'ASYNC', SIDE_EFFECT:'EFFECT', WRITE:'STATE', MUTATION:'MUTATION',
};
function compare(before,after,changed,renames=new Map()) {
  const changes=[], gaps=new Set();
  function group(graph,base) {
    const groups=new Map();
    for(const f of graph.facts) {
      const file=(base&&renames.get(f.file))||f.file;
      if(!changed.has(file)||!categories[f.kind]) continue;
      const key=JSON.stringify([file,f.method,f.kind]);
      if(!groups.has(key)) groups.set(key,[]);
      groups.get(key).push(f);
    }
    return groups;
  }
  const a=group(before,true),b=group(after,false);
  const invalid=new Set([...before.summaries,...after.summaries].filter(s=>s.resolution!=='RESOLVED').map(s=>s.method));
  const token=f=>JSON.stringify([f.operation,f.condition,f.predicate,f.target,f.symbol?.replace(/@\d+$/,''),f.expression]);
  const loc=f=>f?{file:f.file,line:f.line,end:f.end,operation:f.operation,condition:f.condition,...(f.predicate?{predicate:f.predicate}:{}),target:f.target,symbol:f.symbol,expression:f.expression}:null;
  for(const key of new Set([...a.keys(),...b.keys()])) {
    const [file,method,kind]=JSON.parse(key);
    if(invalid.has(method)) {gaps.add(file+': unresolved method mapping '+method);continue;}
    const x=(a.get(key)||[]).slice(),y=(b.get(key)||[]).slice();
    // Align an unchanged suffix across insertions without treating later facts as edits.
    if(x.length!==y.length){
      let suffix=0;
      while(suffix<Math.min(x.length,y.length)&&token(x.at(-1-suffix))===token(y.at(-1-suffix)))suffix++;
      x.length-=suffix;y.length-=suffix;
    }
    const old=x.map(token),now=y.map(token);
    const reorder=JSON.stringify(old)!==JSON.stringify(now)&&JSON.stringify([...old].sort())===JSON.stringify([...now].sort());
    for(let i=0;i<Math.max(x.length,y.length);i++) {
      if(old[i]===now[i]) continue;
      let category=categories[kind]+'_'+(reorder?'REORDERED':!x[i]?'ADDED':!y[i]?'REMOVED':'CHANGED');
      if(kind==='GUARD' && x[i]&&y[i] && ['GREATER_THAN','LESS_THAN'].some(op=>
        new Set([x[i].operation,y[i].operation]).has(op)&&[x[i].operation,y[i].operation].includes(op+'_EQUAL')))
        category='BOUNDARY_CHANGE';
      changes.push({id:sha256(JSON.stringify([key,i,loc(x[i]),loc(y[i])])).slice(0,24),kind:'BEHAVIOR_CHANGE',file,method,
        category,base:loc(x[i]),head:loc(y[i]),resolution:'CANDIDATE',intent:'UNKNOWN'});
    }
  }
  return {changes,gaps:[...gaps]};
}

function diff({cwd,base,head,ast,env}) {
  if(!base||!head||git.revParse(cwd,'HEAD')!==head || !git.isClean(cwd)) throw Error('Unpinned or dirty Java head');
  const changes=git.changedFiles(cwd,base,head);
  const renames=new Map(changes.filter(c=>c.old_path).map(c=>[c.old_path,c.path]));
  const old=new Map([...renames].map(([a,b])=>[b,a]));
  const tree=git.treeEntries(cwd,base);
  const files=new Set(ast.files.map(f=>old.get(f)||f).filter(f=>tree.has(f)&&f.endsWith('.java')));
  for(const f of changes) if(f.status==='D'&&f.path.endsWith('.java')) files.add(f.path);
  if(ast.parseErrors.length) throw Error('Incomplete Java head parse');
  if(!files.size) return compare({facts:[],summaries:[]},ast.analysis,new Set(changes.map(c=>c.path)),renames);
  const baseGraph=snapshot(cwd,base,[...files],dir=>require('./java-ast').javaCallGraph(dir,[...files],{
    env:{...env,ARW_INDEX_CACHE:'off',ARW_JAVA_HOME:ast.jdkHome||env.ARW_JAVA_HOME},
    classpath:(env.ARW_JAVA_CLASSPATH||'').split(path.delimiter).filter(Boolean).map(p=>path.resolve(cwd,p)).join(path.delimiter)
  }));
  if(!baseGraph.analysis || baseGraph.jdkVersion!==ast.jdkVersion || baseGraph.parseErrors.length ||
    [...baseGraph.analysis.gaps,...ast.analysis.gaps].some(g=>/analysis failed|attribution incomplete/.test(g)))
    throw Error(baseGraph.error||'Incomplete Java revision comparison');
  const result=compare(baseGraph.analysis,ast.analysis,new Set(changes.map(c=>c.path)),renames);
  result.gaps.push(...baseGraph.analysis.gaps.map(g=>'base: '+g));
  return result;
}

function select(graph,parsed,changed) {
  const evidence=[],positions=new Map(), files=new Set(changed);
  for(const f of parsed) {
    const lines=f.hunks.flatMap(h=>h.lines.filter(x=>x.type==='+').map(x=>x.new_line));
    if(lines.length) positions.set(f.path,lines);
  }
  const index=new Map(graph.facts.map(f=>[f.id,f]));
  const allocations=new Map(graph.facts.filter(f=>f.kind==='ALLOCATION').map(f=>[f.objects[0],f]));
  const reads=new Map();
  for(const f of graph.facts) if(f.kind==='READ') for(const o of f.objects) {
    if(!reads.has(o)) reads.set(o,[]);
    reads.get(o).push(f);
  }
  for(const f of graph.facts) {
    if(!files.has(f.file)||!['MUTATION','ASYNC_BOUNDARY','SIDE_EFFECT','GUARD','WRITE','THROW'].includes(f.kind)) continue;
    const lines=positions.get(f.file);
    if(lines&&!lines.some(l=>l>=f.line&&l<=f.end)) continue;
    const src=index.get(f.source);
    const later=f.callback ? f.objects.flatMap(o=>(reads.get(o)||[]).filter(r=>r.file===f.file&&r.line>f.line).map(r=>r.line)) : [];
    evidence.push({id:f.id,kind:f.kind,file:f.file,line:f.line,operation:f.operation,condition:f.condition,
      ...(later.length?{laterSourceReads:[...new Set(later)]}:{}),
      callback:f.callback,target:f.target,resolution:f.resolution,execution:'UNKNOWN',
      origins:(f.objects||[]).map(o=>allocations.get(o)).filter(Boolean).map(a=>[a.file,a.line,a.type]),
      ...(src?{via:[src.file,src.line]}:{})});
  }
  return evidence;
}
module.exports={snapshot,compare,diff,select};
