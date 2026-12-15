'use strict';
const {sha256,sha256Value}=require('../src/lib/util');
const {settings,measure}=require('../src/lib/context-budget');
const split=require('../src/lib/context-split');
const {prepare}=require('../src/lib/context-recovery');
const {pair}=require('./context-lab');

function fixture(n=12000) {
  const files=Array.from({length:8},(_,i)=>'src/workflow/PaymentService'+i+'.java');
  const semantic=Array.from({length:n},(_,i)=>({id:'fact'+i,file:files[i%8],line:i+1,
    kind:'WRITE',operation:'updateTransaction'+i,execution:'UNKNOWN',resolution:'CANDIDATE',
    laterSourceReads:Array.from({length:30},(_,j)=>i+j+2),origins:[[files[i%8],5,'Transaction']]}));
  return {units:[{id:'T1',kind:'technical',roles:['technical'],required:true,depends_on:[],
    covers:files.map(p=>'file:'+p),java_review:{ids:[],links:[],semantic}}]};
}

function planning(review,cap,hybrid,mode,batching='off') {
  const cfg=settings({ARW_CONTEXT_GUARD:'enforce',ARW_CONTEXT_MAX_INPUT_TOKENS:String(cap),
    ARW_CONTEXT_SPLIT:'auto',ARW_SEMANTIC_DELIVERY:hybrid?'hybrid':'inline',ARW_SPLIT_PLANNER:mode,
    ARW_SEAM_BATCHING:batching});
  const {cuts,data}=split.prefreeze(review,'',[],cfg);
  const javaSize=u=>{
    const raw=require('../src/lib/java-business').prompt(u);
    const options={config:cfg,hybrid};
    return measure(prepare(raw,u,options)?.prompt||raw,options).estimated_input_tokens;
  };
  // Include the 80% leaf target also used after freeze. Only Java sections
  // are available in this synthetic fixture, not the full execution prompt.
  const result=split.plan(review,data,cfg,u=>javaSize(u)>cap*(u.context_parent ? .8 : 1),cuts);
  require('../src/lib/coverage-ledger').check({...result,context_data:data});
  const leaves=result.units.filter(u=>u.kind!=='seam');
  const sizes=leaves.map(javaSize);
  const ids=units=>units.flatMap(u=>u.java_review.semantic.map(f=>f.id)).sort();
  const preserved=sha256Value(ids(leaves))===sha256Value(ids(review.units));
  if (!preserved) throw Error('semantic assignment mismatch');
  return {jobs:result.units.length,leaves:leaves.length,seams:result.units.length-leaves.length,
    max_java:Math.max(...sizes),oversized:sizes.filter(n=>n>cap).length,preserved};
}

function lookups(n) {
  const {reader}=require('../src/lib/semantic-index');
  const raw=JSON.stringify(Array.from({length:n},(_,i)=>({id:String(i),file:'path/'+(i%100),method:'m'+(i%50)})));
  const digest=sha256(raw), get=mode=>reader(digest,mode);
  const queries=Array.from({length:64},(_,i)=>({id:String((i*359)%n)}));
  const scan=get('off'),indexed=get('lazy');
  for(const q of [...queries,{symbol:'m1'},{file:'path/2'}])
    if (sha256Value(scan(raw,q))!==sha256Value(indexed(raw,q))) throw Error('index mismatch');
  const cold=pair(()=>get('off')(raw,queries[0]),()=>get('lazy')(raw,queries[0]));
  const warm={};
  for(const count of [1,4,16,64]) {
    const run=lookup=>{for(let i=0;i<count;i++) lookup(raw,queries[i]);};
    warm[count]=pair(()=>run(scan),()=>run(indexed));
  }
  return {n,bytes:Buffer.byteLength(raw),digest,cold,warm};
}

function runB() {
  const review=fixture(),plans=[];
  for (const [cap,hybrid] of [[128000,false],[128000,true],[256000,true],[512000,true]]) {
    const variants=['legacy','delivery'].map(mode=>planning(review,cap,hybrid,mode));
    plans.push({cap,hybrid,before:variants[0],after:variants[1]});
  }
  const cases=['class A { int x=1; }','const x: number = 42;',JSON.stringify({name:'雪'}),'SELECT * FROM t','## Review','Tiếng Việt','🍀'];
  const model=process.env.ARW_LAB_MODEL||'gpt-6-luna';
  const calibration=cases.map(s=>({legacy:measure(s).estimated_input_tokens,
    ...require('../src/lib/context-forecast').estimate(s,model)}));
  return {plans,fixture:sha256Value(review),calibration,model,lookup:[1000,12000,50000].map(lookups)};
}
module.exports={fixture,planning,lookups,runB};
