'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {tmpDir}=require('./helpers');
Object.assign(process.env,{ARW_RUNS_DIR:tmpDir(),ARW_JAVA_AST:'on',ARW_IMPACT:'on',ARW_FULL_FLOW:'auto'});
// Exercise the review defaults without depending on the developer's shell.
for(const key of Object.keys(require('../src/lib/java-capabilities').settings({}))) delete process.env[key];
const {dir:cwd,base,head}=require('./fixtures/flow-v4')();
const git=require('../src/lib/git'), {parsePatch}=require('../src/lib/patch');
const args={cwd,base,head,parsed:parsePatch(git.diffPatch(cwd,base,head)),changed:git.changedFiles(cwd,base,head)};
const {buildEvidencePack}=require('../src/lib/evidence-pack');
const {analyzeImpact}=require('../src/lib/impact');
const {buildFlowSpines}=require('../src/lib/flow-spine');
let indexes;
const impact=analyzeImpact({...args,onIndexes:i=>indexes=i});
const flow=buildFlowSpines({...args,impact,indexes});
const direct=flow.flows.find(f=>f.entrypoint.label.endsWith('/direct'));
test('exclusive returns preserve both routes without a fee to negative call',()=>{
 assert.equal(direct.paths.length,2);
 assert.ok(direct.paths.every(p=>p.nodes.length===2&&p.edges.length===1));
 assert.equal(direct.chain.length,2);
 assert.ok(!flow.graph_v3.edges.some(e=>e.from.includes('PriceRule.fee')&&e.to.includes('PriceRule.negative')));
 assert.ok(!flow.graph_v4.edges.some(e=>e.from.includes('PriceRule')&&e.to.startsWith('sink:')));
});
test('a four-hop path through short methods is discoverable and a cut has a reason',()=>{
 assert.ok(flow.flows.some(f=>f.entrypoint.label.endsWith('/deep')));
 const cut=buildFlowSpines({...args,impact,indexes,maxHops:3});
 assert.ok(cut.coverage.gaps.some(g=>g.reason==='DEPTH_LIMIT'));
 assert.equal(cut.flows.some(f=>f.entrypoint.label.endsWith('/deep')),false);
});
test('boundary impact distinguishes consumed, discarded and guarded returns',{skip:require('../src/lib/java-ast').javaVersion()<11},()=>{
 const pack=buildEvidencePack(args);
 const business=require('../src/lib/java-business');
 const units=[{covers:['file:PriceRule.java']},{covers:['file:Unrelated.java']}];
 business.attach(units,pack.java_evidence);
 assert.match(business.prompt(units[0]),/BOUNDARY_CHANGE/);
 assert.doesNotMatch(business.prompt(units[1]),/BOUNDARY_CHANGE/);
 for(const [name,expected] of Object.entries({direct:'DATA_DEPENDENT',ignore:'RETURN_UNUSED',guard:'BOUNDARY_EXCLUDED',deep:'DATA_DEPENDENT'})){
   const f=pack.flows.flows.find(x=>x.entrypoint.label.endsWith('/'+name));
   assert.equal(f.paths.find(p=>p.nodes.at(-1).symbol==='PriceRule.fee').impact.relation,expected);
 }
});

test('graph validator rejects broken provenance, dangling endpoints and unrelated hops',()=>{
 const {validate}=require('../src/lib/graph/program');
 const copy=structuredClone(flow.graph_v4);
 const edge=copy.edges.find(e=>e.id===direct.paths[0].edges[0]);
 edge.to='unindexed';
 edge.evidence.revision=base;
 assert.deepEqual(new Set(validate(copy,direct.paths)),new Set(['DANGLING_EDGE','UNVERIFIED_EDGE','PATH_EDGE_UNVERIFIED']));
});
test('MCP v4 navigation is limited to the manifest snapshot',()=>{
 const fs=require('node:fs'),path=require('node:path');
 const file=path.join(tmpDir(),'graph.json');
 fs.writeFileSync(file,JSON.stringify(flow));
 const handle=require('../src/lib/mcp-graph-server').createHandler({flow_graph_json:file,head_sha:head});
 const tools=handle({id:1,method:'tools/list'}).result.tools.filter(t=>t.name.startsWith('arw_graph_'));
 assert.equal(tools.length,9);
 assert.ok(tools.every(t=>t.annotations.readOnlyHint));
 const answer=handle({id:2,method:'tools/call',params:{name:'arw_graph_symbol',arguments:{query:'PriceRule.fee',sha:base}}});
 const r=JSON.parse(answer.result.content[0].text);
 assert.equal(r.revision,head);
 assert.equal(r.nodes.length,1);
});
test('the frozen PR wins over stale root files and rejects tampering',t=>{
 const fs=require('node:fs'),path=require('node:path');
 const {freezeContext,revisionDir,staticEvidence}=require('../src/lib/freeze');
 const {execute}=require('../src/lib/graph/explorer');
 const repo='local/fixture',pr=1,runDir=require('../src/lib/runs').prDir(repo,pr);
 const ctx=freezeContext({runDir,checkout:cwd,base,head,changed:args.changed,reviewable:['PriceRule.java'],
   patch:git.diffPatch(cwd,base,head),review:{units:[]},inputs:[{id:'flow-graph',kind:'evidence',content:JSON.stringify(flow)},
     {id:'static',kind:'evidence',content:JSON.stringify({impact})}]});
 for(const id of ['flow-graph','static']) fs.writeFileSync(path.join(runDir,id+'.json'),'{}');
 assert.equal(execute('symbol',{repo,pr,query:'PriceRule.fee'}).total,1);
 const original=fs.readFileSync;
 const reads=t.mock.method(fs,'readFileSync',function(...args){return original.apply(this,args);});
 assert.equal(staticEvidence(runDir).impact.edges.length,impact.edges.length);
 assert.equal(reads.mock.calls.filter(c=>String(c.arguments[0]).endsWith('static.txt')).length,1);
 reads.mock.restore();
 for(const id of ['flow-graph','static']) fs.writeFileSync(path.join(revisionDir(runDir,ctx.context_id),'inputs',id+'.txt'),'{}');
 assert.throws(()=>execute('symbol',{repo,pr}),/digest/);
 assert.throws(()=>staticEvidence(runDir),/snapshot/);
});
test('javac separates overloads of equal arity in Impact and Flow',{skip:require('../src/lib/java-ast').javaVersion()<11},()=>{
 const {write,sh}=require('./helpers');
 const cwd=tmpDir();
 sh(cwd,['init','-q']);
 write(cwd,'Rule.java','class Rule {\n int fee(int i) { return i; }\n int fee(String i) { return 7; }\n}\n');
 write(cwd,'Api.java','@interface GetMapping { String value(); }\nclass Api {\n Rule rule=new Rule();\n @GetMapping("/int")\n int number() { return rule.fee(1); }\n @GetMapping("/string")\n int text() { return rule.fee("a"); }\n}\n');
 sh(cwd,['add','Rule.java','Api.java']);sh(cwd,['commit','-qm','base']);
 const base=git.revParse(cwd,'HEAD');
 write(cwd,'Rule.java','class Rule {\n int fee(int i) { return i+1; }\n int fee(String i) { return 7; }\n}\n');
 sh(cwd,['commit','-qam','head']);
 const head=git.revParse(cwd,'HEAD');
 const pack=buildEvidencePack({cwd,base,head,parsed:parsePatch(git.diffPatch(cwd,base,head)),changed:git.changedFiles(cwd,base,head)});
 assert.deepEqual(pack.impact.edges.filter(e=>e.level===1).map(e=>e.from.symbol),['Api.number']);
 assert.deepEqual(pack.flows.flows.map(f=>f.entrypoint.symbol),['Api.number']);
});
