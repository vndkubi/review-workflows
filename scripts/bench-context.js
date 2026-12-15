'use strict';
// Offline. Reads only current revision prompt files and ticket work dirs.
// No source snippets, prompts, or paths are emitted.
const fs = require('node:fs');
const path = require('node:path');
const {measure,settings} = require('../src/lib/context-budget');
const root = process.env.ARW_RUNS_DIR || path.resolve(__dirname,'../runs');
const dirs = p => fs.existsSync(p) ? fs.readdirSync(p,{withFileTypes:true}).filter(e=>e.isDirectory() || (e.isSymbolicLink() && fs.existsSync(path.join(p,e.name)) && fs.statSync(path.join(p,e.name)).isDirectory())).map(e=>path.join(p,e.name)) : [];
const read = p => fs.existsSync(p) ? JSON.parse(fs.readFileSync(p,'utf8')) : null;
const groups = new Map();
// Approximate attribution by rendered paragraph heading, not tokenizer traces.
function components(prompt,out) {
  for (const part of prompt.split(/\r?\n\r?\n/)) {
    const key=/^JSON SCHEMA/.test(part)?'schema':
      /^DIFF ANCHORS|^diff --git/.test(part)?'diff':
      /^(INPUT (requirements|review-items|spec)|REQUIREMENTS)/.test(part)?'requirements':
      /^(IMPACT|CALLER)/.test(part)?'callers':
      /^(FLOW|GRAPH|EVIDENCE GRAPH)/.test(part)?'graph':
      /^(UNIT DOSSIER|PRE-FETCHED|DOSSIER)/.test(part)?'dossier':
      /REJECTED|^REPAIR/.test(part)?'repair':
      /^JAVA EXECUTION EVIDENCE/.test(part)?'java':'instructions_or_other';
    out[key]=(out[key]||0)+Buffer.byteLength(part);
  }
}
function sample(group,prompt) {
  if (!groups.has(group)) groups.set(group,{count:0,max_bytes:0,chars:0,input:0,metadata_max:0,times:[],section_bytes:{},semantic:0,compact:0,hybrid:0});
  const g = groups.get(group);
  const start = performance.now();
  const info = measure(prompt,{config:settings({})});
  g.times.push(performance.now()-start);
  g.count++;
  g.max_bytes=Math.max(g.max_bytes,info.prompt_bytes);
  g.chars+=prompt.length;
  g.input+=info.estimated_input_tokens;
  g.metadata_max=Math.max(g.metadata_max,Buffer.byteLength(JSON.stringify(info)));
  if (!group.startsWith('synthetic-')) components(prompt,g.section_bytes);
  const match = prompt.match(/^Static Java paths [^\n]*\n(\[.*\])$/m);
  if (match) {
    let facts;
    try { facts=JSON.parse(match[1]); } catch { return; }
    if (!Array.isArray(facts) || !facts.every(f=>f && typeof f==='object')) return;
    const {compact,hybrid}=require('../src/lib/context-compaction');
    const initial=measure(match[1]).estimated_input_tokens;
    const small=Math.min(initial,measure(compact(facts)).estimated_input_tokens);
    g.semantic+=initial;
    g.compact+=small;
    g.hybrid+=Math.min(small,measure(hybrid(facts)).estimated_input_tokens);
  }
}
function attempts(group,dir) {
  for (const d of dirs(path.join(dir,'attempts'))) {
    const p=path.join(d,'prompt.txt');
    if (fs.existsSync(p)) sample(group,fs.readFileSync(p,'utf8'));
  }
}
for (const pr of dirs(path.join(root,'prs'))) {
  const id=read(path.join(pr,'review/context.json'))?.context_id;
  if (!/^[0-9a-f]{16}$/.test(id)) continue;
  const dir=path.join(pr,'review/revisions',id);
  const context=read(path.join(dir,'context.json'));
  if (!context) continue;
  const group=context.inputs.some(i=>i.id==='spec'||i.kind==='requirement')?'PR+SPEC':'PR-diff';
  attempts(group,dir);
  attempts(group+'-planning',path.join(pr,'plan-work'));
}
for (const ticket of dirs(path.join(root,'tickets'))) attempts('ticket',path.join(ticket,'work'));
for (const n of [32000,128000,256000,1000000,3000000]) {
  const prompt='abc'.repeat(n);
  for (let i=0;i<30;i++) sample('synthetic-'+n,prompt);
}
for (const [group,{times,...g}] of groups) {
  times.sort((a,b)=>a-b);
  const percentile = q => +times[Math.ceil(q*times.length)-1].toFixed(3);
  console.log(JSON.stringify({group,...g,p95_ms:percentile(.95),p99_ms:percentile(.99)}));
}

// Deterministic stress fixture. These are rendered Java sections only, not
// provider requests. Never treat an assignment check as a completed review.
const {prefreeze,expand}=require('../src/lib/context-split');
const {compact,hybrid}=require('../src/lib/context-compaction');
const {check}=require('../src/lib/coverage-ledger');
const files=Array.from({length:8},(_,i)=>'src/workflow/PaymentService'+i+'.java');
const semantic=Array.from({length:12000},(_,i)=>({id:'fact'+i,file:files[i%8],line:i+1,
  kind:'WRITE',operation:'updateTransaction'+i,execution:'UNKNOWN',resolution:'CANDIDATE',
  laterSourceReads:Array.from({length:30},(_,j)=>i+j+2),origins:[[files[i%8],5,'Transaction']]}));
const unit={id:'T1',kind:'technical',roles:['technical'],required:true,depends_on:[],
  covers:files.map(p=>'file:'+p),java_review:{ids:[],links:[],semantic}};
const config=settings({ARW_CONTEXT_GUARD:'enforce',ARW_CONTEXT_MAX_INPUT_TOKENS:'128000',ARW_CONTEXT_SPLIT:'auto'});
const size=s=>measure(s,{config}).estimated_input_tokens;
const raw=JSON.stringify(semantic);
const start=performance.now();
const small=compact(semantic), mixed=hybrid(semantic);
const review={units:[unit]};
const {cuts,data}=prefreeze(review,'',[],config);
const split=expand(review,data,config,cuts);
check({...split,context_data:data});
const leaves=split.units.filter(u=>u.kind!=='seam');
const sizes=leaves.map(u=>Math.min(size(compact(u.java_review.semantic)),size(hybrid(u.java_review.semantic))));
console.log(JSON.stringify({group:'semantic-stress',estimator:'utf8-bytes/3',facts:semantic.length,
  baseline:size(raw),observe:measure(raw,{config:settings({})}).estimated_input_tokens,
  compact:size(small),hybrid:Math.min(size(small),size(mixed)),split_leaves:leaves.length,
  seams:split.units.length-leaves.length,largest_leaf:Math.max(...sizes),oversized_leaves:sizes.filter(n=>n>config.context_max_input_tokens).length,
  elapsed_ms:Math.round(performance.now()-start),process_peak_rss_kib:process.resourceUsage().maxRSS}));
