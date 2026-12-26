'use strict';

// Fictional observations. Only used with a fake Git service or a simulation registry.
const {sha256,sha256Value} = require('../../src/lib/util');
const {basic,plan} = require('../../scripts/autonomous/benchmark');
const {margins} = require('../../scripts/autonomous/paired-stats');
const tree = name => sha256(name).slice(0,40);
function contract(put,changes={}) {
  const c = {schema_version:2,objective:'Fewer tokens',hypothesis:'Remove repeated lines',variable:'slicing',
    control:'full',workload:'diff-only',model:'gpt-6-luna',profile:'full',effort:'medium',
    readPolicy:sha256('read'),configuration:sha256('config'),rubric:sha256('criteria'),
    basicPrompt:sha256(basic),matching:'blind-one-to-one-v1',primary:'tokens',minimum:0.05,
    sampleRationale:'Separate pilot; fixed holdout',minCases:30,repetitions:2,
    stop:'locked sample or budget',rollback:'restore best',budget:10000,holdout:'validation',maxUses:1,
    obligations:['correctness'],fixtures:['reject-bad-approval'],
    policy:{cluster:'pr',method:'paired-percentile-v1',draws:2000,seed:42,minClusters:30,
      minPositive:10,minClean:10,stability:true,margins:{...margins}},
    ...changes};
  c.cases=Array.from({length:c.minCases},(_,j)=>({repo:'sample/project'+j,pr:String(j+1),
    revision:tree('head'+j),base:c.workload==='repository'?null:tree('base'+j),
    spec:c.workload==='approved-spec'?sha256('approved'+j):null,required:['check']}));
  c.pilot=put({kind:'pilot',tokens:c.product?.pilotTokens??0,source:'pilot.json:1',cases:[{repo:'pilot/a',pr:'p',revision:tree('pilot')}],
    model:c.model,workload:c.workload,minCases:c.minCases,policy:c.policy});
  const oracle={author:'oracle-team',partition:'holdout',rubric:c.rubric,matching:c.matching,
    cases:c.cases.map((x,j)=>({case:x,source:'oracle:'+j,expected:j<20?['critical','normal']:[],
      critical:j<20?['critical']:[]}))};
  if(c.product) Object.assign(oracle,{primary:c.primary,productSource:c.product.oracleSource,acceptance:c.product.acceptance});
  c.oracle=put(oracle);
  c.groundTruth=sha256Value(oracle);
  return c;
}

function evidence(c,identity,put,kind='simulation') {
  const schedule=plan(c,identity),runs=[],rows=[],scores=[];
  const bind = body => put({identity,kind,...body});
  for (const [n,task] of schedule.rows.entries()) {
    const {index:j,rep,arm,model,revision}=task;
    const candidate=arm==='candidate';
    const run='run'+n,blind=sha256('blind-id-'+n);
    const findings=[];
    if (j<20) {
      findings.push('critical');
      if (candidate || j%2) findings.push('normal');
    }
    if (!candidate && j%3===0 && rep===1) findings.push('extra');
    const entries=findings.map(id=>({id,path:'source.js',line:1,quote:'return 1',revision}));
    const tokens=candidate ? 3+2*(j%2) : arm==='basic' && j<10 ? 4 : 5;
    const status=!candidate && j>=20 && rep===1 ? 'failed' : 'complete';
    const receipts=[{id:run+'-1',type:'initial',model,costMicros:tokens*2,
      status:status==='complete'?'ok':'failed',usage:{input_tokens:tokens-1,output_tokens:1}}];
    const row={run,blind,task,status,elapsedMs:tokens*100,attemptCount:1,receipts};
    rows.push(row);
    const engine=arm==='basic'?'direct':'arw';
    const capture={engine,executor:'codex',source:sha256(run),revision,base:task.base,spec:task.spec,effort:c.effort,
      model,tool:sha256(task.tree),prompt:c.basicPrompt,status:status==='complete'?'EXECUTED_PASS':'EXECUTED_FAIL',
      usage:require('../../scripts/autonomous/capture').usage(receipts)};
    runs.push({...row,kind,engine,capture,covered:['check'],findings:entries});
    scores.push({blind,source:'review:'+j,findingsHash:sha256Value(entries),
      matches:findings.filter(id=>id!=='extra').map(id=>({finding:id,label:id}))});
  }
  return {kind,
    offline:bind({command:'node --test',exit:0,passed:2,failed:0,source:'suite.log:1',
      implementation:'fixture change',engineeringMinutes:5,
      fixtures:c.fixtures.map(id=>({id,verdict:'PASS',source:'suite.log:2'}))}),
    labels:bind({method:c.matching,rubric:c.rubric,evaluator:'judge',groundTruth:c.groundTruth,scores}),
    assurance:bind({regressionSource:'checks.log:2',unresolvedCritical:[],engineeringMinutes:8,
      checks:c.obligations.map(id=>({id,status:'PASS',source:'checks.log:1'}))}),
    measurement:bind({schedule:sha256Value(schedule),holdout:c.holdout,rows}),traces:bind({runs})};
}
function product(experiment,b0,best=b0) {
  return {experiment:String(experiment),opportunity:'O05',type:'TOKEN_EFFICIENCY',b0,best,
    name:'Fixture',problem:'Repeated context',value:'fewer tokens',cause:'duplication',
    implementation:'skip repeated text',acceptance:'retain all obligations',noise:'separate pilot variance',
    retry:'bounded',maxAttempts:3,done:'all controls observed',limitations:'fixture only',next:'stop',
    evidence:'sample:1',unit:'tokens',oracleSource:'independent-case-list',releasePath:'two reviewers',
    missing:'INCONCLUSIVE',alternative:'existing',pricing:'fixture tariff',paths:['src/web/public/app.js'],
    engineeringMinutes:10,mvpTokens:11000,pilotTokens:1000};
}
const program=()=>({source:'test only',tokens:100000,priorTokens:1000,engineeringMinutes:500,
  minimum:{tokens:0.05,taskCompletion:0.1,acceptance:0.1}});
module.exports={contract,evidence,tree,product,program};
