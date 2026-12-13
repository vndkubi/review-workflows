'use strict';
const fs=require('node:fs'),path=require('node:path');
const {sha256,writeJsonAtomic,readJsonIfExists}=require('../util');
const {RUNS,prDir}=require('../runs');
const freeze=require('../freeze');
const git=require('../git');
const {query}=require('./query');
const {validate}=require('./program');
const {isTestPath,detectEntrypoint}=require('../flow-spine');
const hash=x=>sha256(JSON.stringify(x));
function readFlow(dir,legacy=false) {
  if(fs.existsSync(path.join(dir,'review','context.json'))) {
    const ctx=freeze.loadContext(dir);
    const input=ctx.inputs.find(x=>x.id==='flow-graph');
    if(input) {
      const content=freeze.readInput(dir,ctx,input.id);
      if(sha256(content)!==input.sha256) throw Error('Flow snapshot digest mismatch');
      const flow=JSON.parse(content);
      if(flow?.graph_v4&&(flow.graph_v4.revision!==ctx.source.head_sha||validate(flow.graph_v4,
        [...flow.flows,...flow.witness_flows].flatMap(f=>f.paths)).length)) throw Error('Invalid frozen graph');
      return flow;
    }
  }
  if(legacy) return readJsonIfExists(path.join(dir,'flow-graph.json'),null);
  throw Error('Frozen v4 graph unavailable. Refresh this review.');
}
function identity(repo,sha) {
  if(!/^[\w.-]+\/[\w.-]+$/.test(repo)||!Object.hasOwn(require('../github').reposConfig().repos,repo)) throw Error('Unknown repository');
  if(!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw Error('Full commit SHA required');
  const key=hash([repo,sha,freeze.toolDigest(),process.env.ARW_JAVA_AST,process.env.ARW_JAVA_AST_MAX_FILES,process.env.ARW_JAVA_HOME]);
  return path.join(RUNS,'cache','program-graph',key+'.json');
}
function checkout(repo) {return require('../github').sourceCheckoutFor(repo).checkout;}
function load({repo,sha,pr}) {
  if(pr) {
    if(!/^[\w.-]+\/[\w.-]+$/.test(repo)||!/^[1-9]\d*$/.test(pr)) throw Error('Invalid PR');
    const graph=readFlow(prDir(repo,pr))?.graph_v4;
    if(!graph) throw Error('No frozen graph for this PR');
    return graph;
  }
  const file=identity(repo,sha);
  const data=readJsonIfExists(file,null);
  if(!data) throw Error('Index this revision first');
  if(validate(data.graph).length||data.digest!==hash(data.graph)||data.graph.repo!==repo||data.graph.revision!==sha) throw Error('Invalid cached graph');
  return data.graph;
}
function index(repo,sha) {
  const file=identity(repo,sha),cwd=checkout(repo);
  if(git.revParse(cwd,sha+'^{commit}')!==sha) throw Error('Unknown commit');
  const files=[...git.treeEntries(cwd,sha)].filter(([f])=>/\.(java|py|tsx?|jsx?|mjs|cjs|go|kts?|swift|rs)$/i.test(f));
  const nodes=[],edges=[],details={},gaps=[],byMethod=new Map(),methods=[],seen=new Set();
  const graph={schema_version:'4.0',repo,scope:'REPOSITORY',revision:sha,nodes,edges,details};
  const eligible=files.filter(([f,v])=>v.bytes<=1024*1024&&!/[\r\n\\:]/.test(f)).map(([f])=>f);
  if(eligible.length<files.length) gaps.push({reason:'INDEX_SCOPE_LIMIT',skipped:files.length-eligible.length});
  const java=eligible.filter(f=>f.endsWith('.java'));
  let analysis,types;
  if(process.env.ARW_JAVA_AST!=='off'&&java.length&&java.length<=Number(process.env.ARW_JAVA_AST_MAX_FILES||8000)) {
    try {
      const ast=require('../java-diff').snapshot(cwd,sha,java,tmp=>require('../java-ast').javaCallGraph(tmp,java,{
        classpath:'',env:{...process.env,ARW_INDEX_CACHE:'off',ARW_JAVA_CAPABILITIES:'on',ARW_JAVA_ANALYSIS_LEVEL:'diff'}}));
      analysis=ast.analysis;
      types=ast.types;
      if(analysis?.gaps.length||ast.parseErrors?.length) gaps.push({reason:'SEMANTIC_PARTIAL',count:analysis?.gaps.length,parseErrors:ast.parseErrors?.length});
    } catch { gaps.push({reason:'JAVA_SNAPSHOT_FAILED'}); }
  }
  if(java.length&&!analysis) gaps.push({reason:'JAVA_AST_UNAVAILABLE'});
  function add(file,symbol,line,end,text) {
    const id=hash([file,symbol,line]).slice(0,24);
    if(seen.has(id)) return nodes.find(n=>n.id===id);
    seen.add(id);
    const [owner,name]=symbol.split('(')[0].split('#');
    const ep=detectEntrypoint(file,text,line,end,{owner:owner.split('.').at(-1),name,symbol});
    const n={id,path:file,symbol,line,end,kind:ep?'ENTRYPOINT':'METHOD',test:isTestPath(file)};
    nodes.push(n);
    return n;
  }
  function link(a,b,line,origin,resolution) {
    const id=hash([sha,a.id,b.id,line,origin]).slice(0,24);
    if(seen.has(id)) return;
    seen.add(id);
    edges.push({id,from:a.id,to:b.id,kind:origin==='javac-subtype'?'DISPATCHES_TO':'CALLS',origin,resolution,execution:'UNKNOWN',evidence:{revision:sha,path:a.path,line}});
  }
  const decls=new Map();
  for(const f of analysis?.facts||[]) if(f.kind==='DECLARATION'&&!f.symbol) {
    if(!decls.has(f.file)) decls.set(f.file,[]);
    decls.get(f.file).push(f);
  }
  const indexes=[];
  for(let i=0;i<eligible.length;i+=100) {
    const batch=eligible.slice(i,i+100),blobs=git.readBlobs(cwd,sha,batch);
    for(const file of batch) {
      const text=blobs.get(file);
      if(text==null) {gaps.push({reason:'BLOB_UNAVAILABLE',file});continue;}
      for(const f of decls.get(file)||[]) {
        const n=add(file,f.method,f.line,f.end,text);
        if(f.abstract) n.kind='ABSTRACT';
        else if(f.context_kind?.endsWith('INITIALIZER'))n.kind=f.context_kind;
        byMethod.set(f.method,byMethod.has(f.method)?null:n);
      }
      const idx=require('../impact').indexFile(file,text);
      if(!idx) continue;
      indexes.push(idx);
      for(const m of idx.methods) {
        if(decls.get(file)?.some(f=>f.method.includes('#'+m.name+'(')&&f.line<=m.start&&f.end>=m.start)) continue;
        methods.push({index:idx,...m,path:file,node:add(file,(m.owner||'')+'#'+m.name,m.start,m.end,text)});
      }
    }
  }
  // Index implementations by erased signature under each transitive parent.
  const dispatch=new Map();
  for(const [signature,n] of byMethod) {
    if(!n||n.kind==='ABSTRACT') continue;
    const [owner,method]=signature.split('#');
    const queue=[...(types?.get(owner)?.supers||[])],visited=new Set();
    while(queue.length) {
      const ancestor=queue.pop();
      if(visited.has(ancestor)) continue;
      visited.add(ancestor);
      const key=ancestor+'#'+method;
      if(!dispatch.has(key)) dispatch.set(key,[]);
      dispatch.get(key).push(n);
      queue.push(...(types.get(ancestor)?.supers||[]));
    }
  }
  let unresolved=0;
  for(const f of analysis?.facts||[]) {
    const a=byMethod.get(f.method);
    if(!a) {unresolved++;continue;}
    (details[a.id]??=[]).push(f);
    if(f.kind!=='CALL') continue;
    const b=byMethod.get(f.target);
    if(b&&f.resolution==='RESOLVED') {
      link(a,b,f.line,'javac','RESOLVED');
      if(!f.staticCall&&b.kind==='ABSTRACT') {
        const options=dispatch.get(f.target)||[];
        for(const impl of options) link(a,impl,f.line,'javac-subtype','CANDIDATE');
        if(options.length!==1) gaps.push({reason:'AMBIGUOUS_DISPATCH',at:a.id,line:f.line,count:options.length});
      }
    }
    else unresolved++;
  }
  if(unresolved) gaps.push({reason:'EXTERNAL_OR_UNRESOLVED',count:unresolved});
  if(methods.length) {
    gaps.push({reason:'STRUCTURAL_FALLBACK',count:methods.length});
    const gi=require('./graph-index');
    const ctx={gaps,inverted:gi.buildInvertedIndex(indexes),hierarchyMaps:gi.buildHierarchyMaps(indexes),returnTypes:gi.buildMethodReturnTypes(indexes)};
    const owners=new Map(nodes.map(n=>[n.path+'@'+n.line,n]));
    for(const m of methods) for(const site of require('../impact').callSites(m,indexes,null,null,ctx)) {
      const a=owners.get(site.file+'@'+site.caller?.start);
      if(a&&site.confidence!=='name-only') link(a,m.node,site.line,site.confidence,'CANDIDATE');
    }
  }
  graph.data_edges=require('./program').dataEdges(details,analysis);
  graph.coverage={status:gaps.length?'PARTIAL':'COMPLETE_WITHIN_SCOPE',files:eligible.length,gaps};
  const errors=validate(graph);
  if(errors.length) throw Error(errors.join(', '));
  writeJsonAtomic(file,{digest:hash(graph),graph});
  return {repo,revision:sha,nodes:nodes.length,edges:edges.length,coverage:graph.coverage};
}
function execute(action,args) {
  if(action==='index') return index(args.repo,args.sha);
  if(action==='diff') {
    const before=load({repo:args.repo,sha:args.base}),after=load({repo:args.repo,sha:args.head||args.sha});
    const changes=require('../java-diff').compare(...[before,after].map(g=>{
      const facts=Object.values(g.details).flat();
      return {facts,summaries:facts.filter(f=>f.kind==='DECLARATION'&&!f.symbol)};
    }),
      new Set([...before.nodes,...after.nodes].map(n=>n.path)));
    return {...changes,coverage:[before.coverage,after.coverage],base:before.revision,head:after.revision};
  }
  const graph=load(args);
  if(action==='source') {
    const n=graph.nodes.find(n=>n.id===args.symbol);
    if(!n||!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(graph.revision)) throw Error('Missing pinned node');
    const cwd=args.pr?freeze.loadContext(prDir(args.repo,args.pr)).source.checkout:checkout(args.repo);
    const text=git.readBlobs(cwd,graph.revision,[n.path]).get(n.path);
    if(text==null) throw Error('Source unavailable');
    const start=Math.max(1,n.line-3);
    return {revision:graph.revision,start,path:n.path,lines:text.split(/\r?\n/).slice(start-1,start+38)};
  }
  return query(graph,action,args);
}
module.exports={execute,load,readFlow,identity};
