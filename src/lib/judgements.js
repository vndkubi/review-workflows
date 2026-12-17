'use strict';
// Human feedback is local to the review. Nothing here approves or suppresses a finding.
const fs = require('node:fs');
const path = require('node:path');
const {RUNS} = require('./runs');
const {sha256,readJson,readJsonIfExists,writeJsonAtomic} = require('./util');
const labels = ['valid','false_positive','duplicate','missing_evidence','out_of_scope','unsure'];
const hash = x => sha256(JSON.stringify(x));
const file = dir => path.join(dir,'judgements.json');
const history = dir => readJsonIfExists(file(dir),[]);
function locked(target,fn) {
  fs.mkdirSync(path.dirname(target),{recursive:true});
  const lock = target+'.lock';
  const fd = fs.openSync(lock,'wx');
  try { return fn(); } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}

function view(dir,contextId,byId) {
  const hashes = Object.fromEntries([...byId].map(([id,f])=>[id,hash(f)]));
  const entries = history(dir).map(e=>({...e,stale:e.context_id!==contextId || hashes[e.finding_id]!==e.finding_hash}));
  return {context_id:contextId,hashes,labels,entries,version:entries.length};
}

function list(dir) {
  const {contextId,byId}=require('./feedback').currentFindings(dir);
  return view(dir,contextId,byId);
}

function record(dir,input,source) {
  return require('./review-owner').withOwner(dir, 'judgement', () => locked(file(dir),()=>{
    const {run,validation,byId,contextId,source:revision}=require('./feedback').currentFindings(dir);
    const f=byId.get(input.finding_id);
    if (!f || !labels.includes(input.label) || typeof input.reason!=='string' ||
        !input.reason.trim() || input.reason.length>500) throw Error('Expected current finding, valid label and reason (1-500 characters)');
    const entries=history(dir);
    if (!revision?.head_sha || !revision.base_sha || validation.drift?.length || input.context_id!==contextId || input.finding_hash!==hash(f)) throw Error('Stale review or finding');
    const prev=entries.findLast(e=>e.finding_id===f.id && e.context_id===contextId);
    if (prev?.finding_hash===hash(f) && prev.label===input.label && prev.reason===input.reason.trim()) return prev;
    if (input.version!==entries.length) throw Error('Stale feedback version');
    const row={version:entries.length+1,at:new Date().toISOString(),source,repo:run.identity.repo,pr:run.identity.pr,
      context_id:contextId,base:revision.base_sha,head:revision.head_sha,finding_id:f.id,finding_hash:hash(f),
      evidence_hash:hash(f.evidence),label:input.label,reason:input.reason.trim(),
      hypotheses:(validation.hypotheses||[]).filter(o=>o.finding_ids?.includes(f.id)).map(o=>({id:o.id,rule:o.rule}))};
    writeJsonAtomic(file(dir),[...entries,row]);
    return row;
  }));
}

// Only primary review runs are eligible. Eval directories and blind judgements are never mined.
function proposals(min=2,root=RUNS) {
  if (!Number.isInteger(min) || min<2) throw Error('At least two independent reviews required');
  const groups=new Map();
  const base=path.join(root,'prs');
  if (!fs.existsSync(base)) return [];
  for (const d of fs.readdirSync(base,{withFileTypes:true})) {
    if (!d.isDirectory()) continue;
    const dir=path.join(base,d.name);
    if (!fs.existsSync(file(dir))) continue;
    const latest=new Map(list(dir).entries.filter(x=>!x.stale).map(x=>[x.finding_id,x]));
    for (const e of latest.values()) {
      if (!['valid','missing_evidence','false_positive'].includes(e.label)) continue;
      for (const {rule} of e.hypotheses) {
        const key=JSON.stringify([e.repo,rule,e.label]);
        if (!groups.has(key)) groups.set(key,new Map());
        groups.get(key).set(e.pr,e);
      }
    }
  }
  return [...groups].map(([key,g])=>({rule:JSON.parse(key)[1],rows:[...g.values()].sort((a,b)=>a.head.localeCompare(b.head))}))
    .filter(({rows})=>new Set(rows.map(e=>e.head)).size>=min)
    .map(({rule,rows})=>({id:hash([rule,rows]).slice(0,16),repo:rows[0].repo,rule,rows}));
}

function snapshot(env) {
  const name=env.ARW_FEEDBACK_HINTS_FILE;
  if (!name || !path.isAbsolute(name)) throw Error('Expected absolute ARW_FEEDBACK_HINTS_FILE');
  const {digest,hints}=readJson(name);
  if (!Array.isArray(hints) || digest!==hash(hints) || hints.some(h=>!h.approved_at || !h.scope ||
      !/^H0[123]$/.test(h.rule) || typeof h.text!=='string' || !h.text.trim() || Buffer.byteLength(h.text)>200 ||
      !Array.isArray(h.sources) || new Set(h.sources.map(s=>s.head)).size<2 ||
      h.sources.some(s=>!s.repo || !s.pr || !s.base || !s.head || !s.at || s.at>h.approved_at)))
    throw Error('Invalid approved hint snapshot or checksum');
  return {digest,hints};
}

function eligible(identity,env,digest) {
  const snap=snapshot(env);
  if (snap.digest!==digest) throw Error('Hint snapshot changed');
  const repo=env.ARW_EVAL_SOURCE_REPO || identity.repo;
  const pr=env.ARW_EVAL_SOURCE_PR || identity.pr;
  return snap.hints.filter(h=>!h.disabled && (h.scope==='*' || h.scope===repo) &&
    h.sources.every(s=>!(s.repo===repo && String(s.pr)===String(pr)) &&
      ![identity.head_sha,identity.base_sha].some(sha=>sha===s.head || sha===s.base)));
}

function update(cmd,id,args,env=process.env) {
  const target=env.ARW_FEEDBACK_HINTS_FILE || path.join(RUNS,'memory','approved-hints.json');
  if (!path.isAbsolute(target)) throw Error('Use an absolute hint file path');
  return locked(target,()=>{
    const hints=fs.existsSync(target) ? snapshot({ARW_FEEDBACK_HINTS_FILE:target}).hints : [];
    const old=hints.find(h=>h.id===id);
    if (cmd==='disable') {
      if (!old) throw Error('Unknown hint');
      old.disabled=true;
    } else {
      const p=proposals().find(p=>p.id===id);
      const text=String(args.text||'').trim();
      if (old || !p || !text || /[\r\n]/.test(text) || Buffer.byteLength(text)>200)
        throw Error('Expected new proposal and one reviewed reminder of up to 200 UTF-8 bytes');
      hints.push({id,rule:p.rule,text,scope:args.global===true?'*':p.repo,approved_at:new Date().toISOString(),
        sources:p.rows.map(({repo,pr,base,head,at})=>({repo,pr,base,head,at}))});
    }
    writeJsonAtomic(target,{hints,digest:hash(hints)});
    return {target,id};
  });
}

function command(args,runDirFrom) {
  const [cmd,id]=args._;
  if (cmd==='propose') return proposals(Number(args.minRuns??2));
  if (cmd==='approve' || cmd==='disable') return update(cmd,id,args);
  if (cmd==='hints') return snapshot({ARW_FEEDBACK_HINTS_FILE:process.env.ARW_FEEDBACK_HINTS_FILE || path.join(RUNS,'memory','approved-hints.json')});
  const dir=runDirFrom(args);
  const current=list(dir);
  if (cmd==='list') return current;
  if (cmd!=='record') throw Error('Unknown feedback command');
  return record(dir,{context_id:current.context_id,version:current.version,finding_id:args.finding,
    finding_hash:current.hashes[args.finding],label:args.label,reason:args.reason},'cli');
}
module.exports={list,view,record,command,snapshot,eligible,proposals};
