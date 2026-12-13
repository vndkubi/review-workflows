'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const fixture=require('../test/fixtures/observable');
const {javaCallGraph,resolveJava}=require('../src/lib/java-ast');
const {compare}=require('../src/lib/java-diff');
const {analyze}=require('../src/lib/behavior');
const expected='a9fbdf5406750f90110cb65b7a2d3a0fdf8c5d912eaebc18c8208506b2f2e5e6';
function evaluate(){
  assert.equal(fixture.digest,expected);
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'arw-oracle-'));
  const jdk=resolveJava({env:process.env});
  const javac=jdk.bin.replace(/java(\.exe)?$/,'javac$1');
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:tmp,TMP:tmp,LANG:'C'};
  function run(side){
    const cwd=path.join(tmp,side);
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd,'Runner.java'),fixture.source(side));
    const opts={cwd,encoding:'utf8',timeout:10000,windowsHide:true,env};
    execFileSync(javac,['-proc:none','-classpath',cwd,'Runner.java'],{...opts,timeout:60000});
    const runs=Array.from({length:3},()=>execFileSync(jdk.bin,['-cp',cwd,'Runner'],opts));
    assert.ok(runs.every(r=>r===runs[0]),'CONFLICTING_EVIDENCE');
    const graph=javaCallGraph(cwd,['Runner.java'],{classpath:'',env:{...process.env,ARW_INDEX_CACHE:'off',ARW_JAVA_ANALYSIS_LEVEL:'diff'}});
    assert.ok(graph.analysis,graph.error);
    assert.deepEqual(graph.parseErrors,[]);
    const lines=runs[0].trim().split(/\r?\n/);
    assert.equal(lines.length,200);
    return {lines,analysis:graph.analysis};
  }
  try{
    const base=run('before'),head=run('after');
    const semantic=compare(base.analysis,head.analysis,new Set(['Runner.java']));
    const result=analyze({previous:base.analysis,analysis:head.analysis,semantic,
      fixture:true,boundary:{facts:[],prior:[],links:[]}}, {ARW_BEHAVIORAL_IMPACT:'shadow'});
    const rows=fixture.cases.map(({id,group,label,split},i)=>{
      const a=base.lines.slice(2*i,2*i+2),b=head.lines.slice(2*i,2*i+2);
      const changed=a.some((x,j)=>x!==b[j]);
      if(label!=='UNKNOWN')assert.equal(changed,label==='DIFFERENT',id);
      const change=semantic.changes.find(c=>c.field&&c.method.startsWith(id));
      const assessment=result.assessments?.find(x=>x.change_id===change?.id);
      const status=assessment?.status||'MISSING';
      const matches=label==='UNKNOWN'?status==='UNKNOWN':label==='EQUAL'?status==='EXCLUDED_IN_SCOPE':
        ['STATIC_DIFFERENCE','CONDITIONAL_IMPACT'].includes(status);
      const names={DATABASE:'store',EVENT:'publish',HTTP:'send',UI_VISIBILITY:'render',USER_ACTION:'enable',
        CONFIGURATION:'configure',SCHEDULE:'enqueue'};
      if(matches&&label!=='UNKNOWN'){
        const expected=side=>id+' '+assessment.inputs[0]+' '+assessment[side].map(({kind,value})=>
          kind==='RETURN'?'return:'+value:kind==='EXCEPTION'?'throw:'+value.split('.').pop():names[kind]+'='+value+'|').join('');
        const index=Number(assessment.inputs[0]);
        assert.equal(a[index],expected('base'));
        assert.equal(b[index],expected('head'));
      }
      return {id,group,split,label,changed,status,matches,execution:'FIXTURE_CONFIRMED',base:a,head:b};
    });
    return {digest:expected,rows};
  }finally{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3});}
}
if(require.main===module){
  const result=evaluate();
  console.log(JSON.stringify(result,null,2));
  if(result.rows.some(r=>!r.matches))process.exitCode=1;
}
module.exports={evaluate};
