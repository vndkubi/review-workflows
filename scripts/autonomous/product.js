'use strict';
// Product constraints on the existing v2 contract. No scheduler or registry here.
const {sha256Value}=require('../../src/lib/util');
const {check}=require('./store');

const types={
  REVIEW_QUALITY:['precision','recall','meaningfulCoverage','evidenceValidity'],
  BUSINESS_CORRECTNESS:['businessCorrectness','recall','precision'],
  NEW_FEATURE:['acceptance','taskCompletion','usefulness'],
  UI_UX:['taskCompletion','userErrors','decisionMs','steps'],
  PERFORMANCE:['latency','throughput','resourceUsage'],
  TOKEN_EFFICIENCY:['tokens','cost'],
  RELIABILITY:['completion','stability','evidenceValidity','recoverySuccess'],
  ARCHITECTURE:['conformance','acceptance'],
  MAINTAINABILITY:['taskCompletion','decisionMs','acceptance'],
  EVALUATION_INFRASTRUCTURE:['oracleAccuracy','acceptance','evidenceValidity']
};
const observations={
  meaningfulCoverage:'rate',evidenceValidity:'rate',businessCorrectness:'rate',
  acceptance:'rate',taskCompletion:'rate',usefulness:'rate',userErrors:'errorRate',
  decisionMs:'lower',steps:'lower',throughput:'higher',resourceUsage:'lower',
  recoverySuccess:'rate',conformance:'rate',oracleAccuracy:'rate'
};
const positive=n=>Number.isSafeInteger(n)&&n>0;
const known=s=>typeof s==='string' && !!s.trim() && !/^(unknown|tbd|pending|n\/a|none|not_measured)$/i.test(s.trim());
const terminal=new Set(['INVALIDATED','DISCARDED','INCONCLUSIVE','PARKED','BASELINE_PROMOTED']);
const active=state=>Object.values(state.records).filter(r=>!terminal.has(r.phase));
function validate(c) {
  const m=c.product;
  check(m && Object.hasOwn(types,m.type) && types[m.type].includes(c.primary),'G01_MVP_TYPE_OR_METRIC');
  check(/^O[0-9]{2,}$/.test(m.opportunity) && ['name','problem','value','cause','implementation','acceptance',
    'noise','retry','done','limitations','next','evidence','experiment','unit','oracleSource','releasePath']
    .every(k=>known(m[k])),'G01_PRODUCT_CONTRACT');
  check(m.missing==='INCONCLUSIVE' && ['existing','manual'].includes(m.alternative)
    && (m.alternative!=='manual'||(m.type==='NEW_FEATURE'&&Object.hasOwn(observations,c.primary))),
    'G01_MISSING_OR_CONTROL');
  check(Array.isArray(m.paths)&&m.paths.length&&new Set(m.paths).size===m.paths.length&&
    m.paths.every(x=>known(x)&&!/[\\\r\n]/.test(x)&&!x.startsWith('/')&&!x.split('/').some(p=>!p||p==='..'||p==='.')),
    'G20_ALLOWED_PATHS');
  check(positive(m.engineeringMinutes)&&positive(m.mvpTokens)&&positive(m.maxAttempts)&&
    Number.isSafeInteger(m.pilotTokens)&&m.pilotTokens>=0&&c.budget<=m.mvpTokens-m.pilotTokens,
    'G15_MVP_BUDGET');
  if(c.primary==='cost'||c.costBudgetMicros!==undefined) check(known(m.pricing),'G15_PRICE_SOURCE');
  check(c.cases.length>=c.minCases && (c.policy.cluster!=='repo'||new Set(c.cases.map(x=>x.repo)).size>=c.policy.minClusters),
    'G13_SAMPLE');
  if (m.type==='UI_UX') check(c.obligations.includes('UI_UX'),'G10_UI_REQUIRED');
}
function program(p,model) {
  const unlimited=p?.tokens==='unlimited';
  if(unlimited) check(model==='gpt-6-luna','G06_LUNA_REQUIRED');
  check(p && known(p.source)&&(unlimited||positive(p.tokens))&&positive(p.engineeringMinutes)&&
    Number.isSafeInteger(p.priorTokens)&&p.priorTokens>=0&&(unlimited||p.priorTokens<=p.tokens)&&
    p.minimum&&typeof p.minimum==='object'&&Object.keys(p.minimum).length&&
    Object.entries(p.minimum).every(([k,v])=>Object.values(types).some(xs=>xs.includes(k))&&
      Number.isFinite(v)&&v>0&&v<=1),'G15_PROGRAM_POLICY');
}
function canFund(balance,amount) {
  return Number.isSafeInteger(amount) && amount>=0 &&
    (balance.tokens==='unlimited'||(Number.isSafeInteger(balance.tokens)&&balance.tokens>=amount));
}
function balance(state) {
  if(!state.program) return {tokens:null,engineeringMinutes:null};
  program(state.program,state.model);
  const {tokens,priorTokens}=state.program;
  let consumed=0,reserved=0,minutes=state.program.engineeringMinutes;
  for(const r of Object.values(state.records)){
    const b=r.budget;
    check([b.consumed,b.reserved].every(n=>Number.isSafeInteger(n)&&n>=0),'G15_PROGRAM_ACCOUNTING');
    consumed+=b.consumed;
    reserved+=b.reserved;
    minutes-=r.contract.product?.engineeringMinutes||0;
  }
  const allocated=priorTokens+consumed+reserved;
  check(Number.isSafeInteger(allocated),'G15_PROGRAM_ACCOUNTING');
  if(tokens==='unlimited') return {tokens,priorTokens,consumed,reserved,engineeringMinutes:minutes};
  return {tokens:tokens-allocated,engineeringMinutes:minutes};
}
function policy(state,c,i) {
  validate(c);
  check(state.program,'PROGRAM_BUDGET_MISSING');
  program(state.program,state.model);
  // Distinct prior pilots must fit the reconciled opening balance.
  const pilots=new Map();
  for(const contract of [...Object.values(state.records).map(r=>r.contract),c]) {
    if(contract.product) pilots.set(contract.pilot.hash,contract.product.pilotTokens);
  }
  check([...pilots.values()].reduce((sum,n)=>sum+n,0)<=state.program.priorTokens,'G15_PILOT_UNRECONCILED');
  check(i.policy===sha256Value(state.program)&&i.id===c.product.experiment&&
    c.product.b0===i.b0&&c.product.best===i.best,'G02_BASELINE_OR_POLICY');
  check(Object.hasOwn(state.program.minimum,c.primary)&&c.minimum>=state.program.minimum[c.primary],
    'G12_PRIMARY_NOT_AUTHORIZED');
  check(state.mode!=='live'||c.model==='gpt-6-luna','G06_LUNA_REQUIRED');
}
function paths(git,r) {
  const changed=git.changedPaths(r.parent,r.identity.candidate);
  check(changed.length && changed.every(f=>r.contract.product.paths.includes(f)),'G20_ALLOWED_PATHS');
}
function readiness(state,git) {
  const blockers=[];
  if(git.knowledge) {
    try { git.knowledge(); } catch(e) { blockers.push(e.message); }
  }
  if(!state) blockers.push('INIT_REQUIRED');
  const budget=state?balance(state):{tokens:null,engineeringMinutes:null};
  if(!state?.program) blockers.push('PROGRAM_BUDGET_MISSING');
  else if(!canFund(budget,1)) blockers.push('PROGRAM_BUDGET_EXHAUSTED');
  if(budget.engineeringMinutes===0) blockers.push('ENGINEERING_ALLOCATION_EXHAUSTED');
  if(state?.mode!=='live') blockers.push('NO_LIVE_POLICY');
  const current=state?active(state):[];
  if(current.length>1) blockers.push('MULTIPLE_ACTIVE_MVPS');
  const last=state?.history.at(-1);
  return {mode:state?.mode||null,model:state?.model||null,active:current.map(r=>r.identity.id),
    latest:last||null,budget,blockers,dispatchAuthorized:false,eligibility:blockers.length?'BLOCKED':'NOT_ASSESSED',next:!state?
      'Reconcile trusted baseline, policy and grant before live initialization':
      current.length?'resume '+current[0].identity.id:'Check opportunity, policy and remaining grant'};
}
function summary(r,state) {
  const {identity,contract,phase}=r;
  const next=({REGISTERED:'freeze',CANDIDATE_FROZEN:r.offline?'plan':'offline',
    MEASUREMENT_PENDING:'reconcile receipts with measure',EVALUATED:'report',REPORT_READY:'gate',
    COMMIT_PENDING:'resume',COMMITTED:'gate',PUSH_PENDING:'verify-remote'})[phase]||'review knowledge and history';
  return {identity,phase,opportunity:contract.product?.opportunity||null,hypothesis:contract.hypothesis,
    decision:r.decision||null,blockers:r.blocker?[r.blocker]:r.reasons||[],
    completed:state.history.filter(x=>x.id===identity.id).map(x=>x.reason),
    evidence:{pilot:contract.pilot,oracle:contract.oracle,offline:r.offline,data:r.data,
      report:r.report?'reports/'+identity.id+'.md':null},budget:r.budget,remaining:balance(state),next,
    dispatchAuthorized:false};
}
function observation(c,row,score) {
  const x=score?.outcome, kind=observations[c.primary];
  if(!kind || !['best','candidate'].includes(row.task.arm)) return null;
  // One independently observed task per scheduled row. No baseline imputation.
  if(!x||!known(x.source)||!known(x.id)||x.metric!==c.primary||x.unit!==c.product.unit||
    x.revision!==row.task.revision||x.blind!==row.blind||
    x.workflow!==(row.task.arm==='best'?c.product.alternative:'candidate')||
    !Number.isFinite(x.value)||x.value<0) return null;
  if((kind==='rate'||kind==='errorRate')&&![0,1].includes(x.value)) return null;
  if(['decisionMs','throughput'].includes(c.primary)&&x.value===0) return null;
  if(c.primary==='steps'&&!Number.isSafeInteger(x.value)) return null;
  if(c.product.type==='UI_UX' && (x.method!=='human-task'||!known(x.viewport))) return null;
  return x.value;
}
module.exports={types,observations,active,validate,program,canFund,balance,policy,paths,readiness,observation,summary};
